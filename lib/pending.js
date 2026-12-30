/**
 * 没下完的清单。
 *
 * 客户端的任务队列只在内存里：退出客户端后，排队中、下载中的任务全部消失，用户回来
 * 只看到一张空的任务页，只能重新粘链接、重新解析、重新勾选。这里把「已经排上队但还没
 * 下完」的条目写到插件数据目录的 pending.json：下好一条删一条，所以文件里剩下的就是
 * 下次打开还该接着下的那些（包含上次失败的）。
 *
 * 只记条目本身（再下时需要的信息）和当时用的模式 / 目标文件夹 / 补零位数，不记下载地址：
 * 地址有时效，重新下的时候由主进程重新向接口要。
 */

'use strict';

const fs = require('fs');
const path = require('path');

const FILE = 'pending.json';
const MAX_ITEMS = 5000;
// 超过这么久没动的条目不再自动带出来并自动从磁盘清理：超过 7 天没动的旧任务多半已过期或不再需要（反馈 #344）
const KEEP_DAYS = 7;
const SAVE_DELAY_MS = 400;
const STATES = new Set(['pending', 'error']);

function text(value, max) {
  const s = String(value === undefined || value === null ? '' : value).trim();
  return max ? s.slice(0, max) : s;
}

/**
 * @param {object} app 底座应用（用它的 dataDir）
 * @param {object} options { sanitizeItem(raw) => item | null } 校验条目用的（页面传来的东西不可信）
 */
function createPending(app, options) {
  const o = options || {};
  const file = app && app.dataDir ? path.join(app.dataDir, FILE) : '';
  const sanitizeItem = typeof o.sanitizeItem === 'function'
    ? o.sanitizeItem
    : (raw) => (raw && typeof raw === 'object' ? raw : null);

  let list = null;
  let timer = null;
  let dirty = false;

  /** 磁盘 / 内存里的一条记录 → 干净的条目；不合法（或太旧）返回 null */
  function normalize(raw, now) {
    if (!raw || typeof raw !== 'object') return null;
    const item = sanitizeItem(raw.item);
    if (!item) return null;
    const key = text(raw.key, 120);
    if (!key) return null;
    const at = Number(raw.at) || 0;
    // 太旧的不要；时间在一天以后的（改过系统时间 / 文件被别的程序写过）也不要
    if (!at || now - at > KEEP_DAYS * 86400000 || at - now > 86400000) return null;
    const pad = Math.round(Number(raw.numberPad) || 0);
    return {
      key,
      mode: raw.mode === 'audio' ? 'audio' : 'video',
      item,
      folder: text(raw.folder, 120),
      numberPad: Math.min(6, Math.max(0, pad)),
      state: STATES.has(raw.state) ? raw.state : 'pending',
      error: text(raw.error, 300),
      at
    };
  }

  function load() {
    if (list) return list;
    list = [];
    if (!file) return list;
    let doc = null;
    try {
      doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      return list; // 第一次用、文件损坏：当空清单，下次写入时重建
    }
    const now = Date.now();
    const rawItems = Array.isArray(doc && doc.items) ? doc.items : [];
    for (const raw of rawItems) {
      if (list.length >= MAX_ITEMS) break;
      const entry = normalize(raw, now);
      if (entry && !list.some((x) => x.key === entry.key)) list.push(entry);
    }
    // 启动加载时若淘汰了超过 KEEP_DAYS 的旧残留或损坏条目，立刻回写磁盘，避免每次重开仍留在 pending.json（反馈 #344）
    if (list.length !== rawItems.length) {
      dirty = true;
      save();
    }
    return list;
  }

  function save() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (!file || !dirty) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, updatedAt: Date.now(), items: load() }), 'utf8');
      fs.renameSync(tmp, file);
      dirty = false;
    } catch (e) {
      // 写不进去不影响下载，下次再试
    }
  }

  function later() {
    dirty = true;
    if (timer) return;
    timer = setTimeout(save, SAVE_DELAY_MS);
    if (timer.unref) timer.unref();
  }

  function drop(key) {
    const items = load();
    const i = items.findIndex((x) => x.key === key);
    if (i < 0) return false;
    items.splice(i, 1);
    later();
    return true;
  }

  return {
    /** 排上队的条目记下来：{key, mode, item, folder, numberPad}[] */
    add(entries) {
      const items = load();
      const now = Date.now();
      for (const raw of entries || []) {
        const at = (raw && raw.preserveAt && Number(raw.at) > 0) ? Number(raw.at) : now;
        const entry = normalize(Object.assign({}, raw, { state: 'pending', error: '', at }), now);
        if (!entry) continue;
        const i = items.findIndex((x) => x.key === entry.key);
        if (i >= 0) items.splice(i, 1);
        items.push(entry);
      }
      while (items.length > MAX_ITEMS) items.shift();
      later();
      return items.length;
    },
    /** 下好了一条就从清单里去掉 */
    done(key) {
      return drop(key);
    },
    /** 失败了先留着：下次打开还能接着下 */
    fail(key, message) {
      const entry = load().find((x) => x.key === key);
      if (!entry) return false;
      entry.state = 'error';
      entry.error = text(message, 300);
      if (!entry.at) entry.at = Date.now();
      later();
      return true;
    },
    drop,
    /** 已经不存在的条目（比如别处已经下好了）批量去掉 */
    dropMany(keys) {
      const items = load();
      const set = keys instanceof Set ? keys : new Set(keys || []);
      if (!set.size) return 0;
      const before = items.length;
      for (let i = items.length - 1; i >= 0; i--) {
        if (set.has(items[i].key)) items.splice(i, 1);
      }
      const removed = before - items.length;
      if (removed) later();
      return removed;
    },
    clear() {
      const items = load();
      if (!items.length) return 0;
      const n = items.length;
      items.length = 0;
      dirty = true;
      save();
      return n;
    },
    /** 清单快照（按键去重后的数组） */
    all() {
      return load().map((x) => Object.assign({}, x));
    },
    count() {
      return load().length;
    },
    failedCount() {
      return load().filter((x) => x.state === 'error').length;
    },
    flush: save,
    file
  };
}

module.exports = { createPending, FILE, MAX_ITEMS, KEEP_DAYS };
