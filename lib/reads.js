/**
 * 读取历史：记住解析过的 UP主投稿 / 收藏夹 / 合集 / 稍后再看。
 *
 * 列表页是「一次读取一份快照」，关掉窗口后只剩页面里那一份。有了这份记录：
 *   - 下次点「重新读取」就按同一个地址重新读一遍，不用再粘链接；
 *   - 读的时候和上一次的快照比一下，多出来的条目就是这段时间新投稿 / 新加进列表的内容，
 *     页面上标成「新」并自动勾选，已经下过的不会重复下载；
 *   - 不想重新联网读时，还能把上次那份名单直接调出来接着下。
 *
 * 存在插件数据目录的 reads.json；磁盘上的内容一律当不可信输入：地址只认 B站的域名，
 * 条目走下载模块的 sanitizeItem。太久没碰的记录自动丢掉，别一直堆在文件里。
 */

'use strict';

const fs = require('fs');
const path = require('path');

const FILE = 'reads.json';
const MAX_ENTRIES = 30;
const MAX_ITEMS = 2000;
const KEEP_DAYS = 365;

const SOURCE_FIELDS = ['typeName', 'title', 'owner', 'folder'];
/** 图片只认 B站自己的图床（封面） */
const IMAGE_HOST = /^https:\/\/[A-Za-z0-9._-]*(?:bilibili\.com|hdslb\.com|biliimg\.com)\//;
/** 原页地址只认 B站站点 */
const PAGE_HOST = /^https:\/\/[A-Za-z0-9._-]*bilibili\.com\//;

function text(value, max) {
  const s = String(value === undefined || value === null ? '' : value).trim();
  return max ? s.slice(0, max) : s;
}

function number(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

/**
 * @param {object} app 底座应用（用它的 dataDir）
 * @param {object} options { sanitizeItem(raw) => item | null }
 */
function createReads(app, options) {
  const o = options || {};
  const file = app && app.dataDir ? path.join(app.dataDir, FILE) : '';
  const sanitizeItem = typeof o.sanitizeItem === 'function'
    ? o.sanitizeItem
    : (raw) => (raw && typeof raw === 'object' ? raw : null);

  let entries = null;
  let dirty = false;

  /** 页面上的一个列表来源 → 干净的、能落盘的版本；不是可重读的列表就返回 null */
  function cleanEntry(raw) {
    if (!raw || typeof raw !== 'object' || raw.kind !== 'list') return null;
    const key = text(raw.key, 120);
    const url = typeof raw.url === 'string' && PAGE_HOST.test(raw.url) ? text(raw.url, 500) : '';
    if (!key || !url) return null; // 没有能重新读取的原页地址，记下来也用不上
    const items = [];
    for (const entry of Array.isArray(raw.items) ? raw.items : []) {
      if (items.length >= MAX_ITEMS) break;
      const item = sanitizeItem(entry);
      if (!item) continue;
      if (entry.unavailable) item.unavailable = true;
      if (entry.badge) item.badge = text(entry.badge, 40);
      items.push(item);
    }
    if (!items.length) return null;
    const out = {
      key, kind: 'list', title: text(raw.title, 300) || key, items,
      url,
      cover: typeof raw.cover === 'string' && IMAGE_HOST.test(raw.cover) ? text(raw.cover, 500) : '',
      total: number(raw.total) || items.length,
      truncated: raw.truncated === true,
      readAt: 0,
      newCount: 0
    };
    for (const field of SOURCE_FIELDS) out[field] = text(raw[field], field === 'folder' ? 120 : 200);
    out.readAt = number(raw.readAt) || Date.now();
    out.newCount = number(raw.newCount) || 0;
    return out;
  }

  function load() {
    if (entries) return entries;
    entries = [];
    if (!file) return entries;
    let doc = null;
    try {
      doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      return entries; // 第一次用、文件损坏：当空记录，下次记录时重建
    }
    const now = Date.now();
    for (const raw of Array.isArray(doc && doc.entries) ? doc.entries : []) {
      if (entries.length >= MAX_ENTRIES) break;
      const entry = cleanEntry(raw);
      if (!entry) continue;
      // 太旧的、时间在一天以后的（改过系统时间 / 文件被别的程序写过）都不要
      if (now - entry.readAt > KEEP_DAYS * 86400000 || entry.readAt - now > 86400000) continue;
      entries.push(entry);
    }
    entries.sort((a, b) => b.readAt - a.readAt);
    return entries;
  }

  function summaryOf(entry) {
    const out = {};
    for (const key of ['key', 'typeName', 'title', 'owner', 'folder', 'url', 'cover', 'total', 'truncated', 'readAt', 'newCount']) {
      out[key] = entry[key];
    }
    out.count = entry.items.length;
    return out;
  }

  function find(key) {
    const k = text(key, 120);
    if (!k) return -1;
    return load().findIndex((e) => e.key === k);
  }

  return {
    /** 列表页用：每条记录只返回摘要（不含几百个条目），打开页面时不用把整份 JSON 传给页面 */
    summary() {
      return load().map(summaryOf);
    },

    /** 上次读到的条目 id；没读过返回 null（用来判断哪些是这次多出来的） */
    idsFor(key) {
      const i = find(key);
      return i < 0 ? null : load()[i].items.map((it) => it.id);
    },

    /**
     * 和上次的快照比：known=false 表示第一次读这个列表；
     * fresh 是这次才出现的条目（新投稿 / 新加进收藏夹的）。
     */
    diff(key, items) {
      const prev = this.idsFor(key);
      const list = Array.isArray(items) ? items : [];
      if (!prev) return { known: false, fresh: list.slice() };
      const seen = new Set(prev);
      return { known: true, fresh: list.filter((it) => it && !seen.has(it.id)) };
    },

    /** 「查看名单」：调出上次读到的完整名单 */
    view(key) {
      const i = find(key);
      if (i < 0) return null;
      const entry = load()[i];
      return {
        source: {
          key: entry.key, kind: 'list', typeName: entry.typeName, title: entry.title, owner: entry.owner,
          folder: entry.folder, url: entry.url, cover: entry.cover, total: entry.total,
          truncated: entry.truncated, items: entry.items.map((it) => Object.assign({}, it))
        },
        readAt: entry.readAt,
        newCount: entry.newCount
      };
    },

    /** 记下一次读取（同一地址覆盖上一条） */
    record(source, newCount) {
      const entry = cleanEntry(source);
      if (!entry) return null;
      entry.readAt = Date.now();
      entry.newCount = number(newCount) || 0;
      if (!entries) load();
      const i = find(entry.key);
      if (i >= 0) entries.splice(i, 1);
      entries.unshift(entry);
      while (entries.length > MAX_ENTRIES) entries.pop();
      dirty = true;
      return summaryOf(entry);
    },

    remove(key) {
      const i = find(key);
      if (i < 0) return false;
      entries.splice(i, 1);
      dirty = true;
      return true;
    },

    count() {
      return load().length;
    },

    /** 落盘（一次解析可能记好几条，最后统一写一次） */
    flush() {
      if (!dirty || !file) {
        dirty = false;
        return { entries: entries ? entries.length : 0 };
      }
      dirty = false;
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const tmp = `${file}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify({ version: 1, updatedAt: Date.now(), entries: load() }), 'utf8');
        fs.renameSync(tmp, file);
      } catch (e) {
        return { entries: 0, error: e.message };
      }
      return { entries: entries ? entries.length : 0 };
    },

    file
  };
}

module.exports = { createReads, FILE, MAX_ENTRIES, MAX_ITEMS, KEEP_DAYS };
