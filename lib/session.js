/**
 * 解析结果（页面上那张列表）。
 *
 * 列表只在页面里：关掉插件窗口、退出客户端就没了。一百多集的番剧重新解析要发几十次
 * 请求，还容易被风控，所以把解析出来的来源和条目（含勾选状态）存到插件数据目录的
 * session.json，下次打开原样恢复。久了（超过 KEEP_DAYS）自动作废，免得拿一份过期列表
 * 去下载。
 *
 * 磁盘上的内容一律当不可信输入：地址只认 B站的域名，条目走下载模块的 sanitizeItem。
 */

'use strict';

const fs = require('fs');
const path = require('path');

const FILE = 'session.json';
const KEEP_DAYS = 7;
const MAX_SOURCES = 30;
const MAX_ITEMS = 4000;

const KINDS = new Set(['video', 'bangumi', 'list']);
const FLAGS = ['selected', 'downloaded', 'unavailable'];
const SOURCE_FIELDS = ['typeName', 'title', 'owner', 'folder', 'note'];
const NUM_FIELDS = ['duration', 'pubdate', 'total'];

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

function stat(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const out = { view: number(raw.view), like: number(raw.like), danmaku: number(raw.danmaku) };
  return out.view || out.like || out.danmaku ? out : null;
}

function collection(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const out = { mid: number(raw.mid), seasonId: number(raw.seasonId), title: text(raw.title, 200), count: number(raw.count) };
  return out.mid && out.seasonId ? out : null;
}

/**
 * @param {object} app 底座应用（用它的 dataDir）
 * @param {object} options { sanitizeItem(raw) => item | null }
 */
function createSession(app, options) {
  const o = options || {};
  const file = app && app.dataDir ? path.join(app.dataDir, FILE) : '';
  const sanitizeItem = typeof o.sanitizeItem === 'function'
    ? o.sanitizeItem
    : (raw) => (raw && typeof raw === 'object' ? raw : null);

  /** 页面上的一个来源（含条目）→ 干净的、能落盘的版本；没条目就返回 null */
  function cleanSource(raw, budget) {
    if (!raw || typeof raw !== 'object') return null;
    const kind = KINDS.has(raw.kind) ? raw.kind : '';
    const title = text(raw.title, 300);
    if (!kind || !title) return null;
    const items = [];
    for (const entry of Array.isArray(raw.items) ? raw.items : []) {
      if (items.length >= budget) break;
      const item = sanitizeItem(entry);
      if (!item) continue;
      for (const flag of FLAGS) if (entry[flag]) item[flag] = true;
      if (entry.badge) item.badge = text(entry.badge, 40);
      items.push(item);
    }
    if (!items.length) return null;
    const out = { key: text(raw.key, 200), kind, items };
    for (const field of SOURCE_FIELDS) {
      if (raw[field] === undefined || raw[field] === null) continue;
      if (field === 'note' || field === 'folder') out[field] = text(raw[field], field === 'note' ? 300 : 120);
      else out[field] = text(raw[field], 200) || undefined;
    }
    for (const field of NUM_FIELDS) if (raw[field] !== undefined) out[field] = number(raw[field]);
    if (raw.truncated) out.truncated = true;
    out.cover = typeof raw.cover === 'string' && IMAGE_HOST.test(raw.cover) ? raw.cover.slice(0, 500) : '';
    out.url = typeof raw.url === 'string' && PAGE_HOST.test(raw.url) ? raw.url.slice(0, 500) : '';
    out.stat = stat(raw.stat) || undefined;
    out.collection = collection(raw.collection) || undefined;
    return out;
  }

  return {
    /** 存一份页面上的列表；返回写进去的来源 / 条目数 */
    save(sources) {
      const list = Array.isArray(sources) ? sources.slice(0, MAX_SOURCES) : [];
      const out = [];
      let budget = MAX_ITEMS;
      for (const raw of list) {
        if (budget <= 0) break;
        const source = cleanSource(raw, budget);
        if (!source) continue;
        budget -= source.items.length;
        out.push(source);
      }
      if (!file) return { sources: 0, items: 0 };
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const tmp = `${file}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify({ version: 1, savedAt: Date.now(), sources: out }), 'utf8');
        fs.renameSync(tmp, file);
      } catch (e) {
        return { sources: 0, items: 0, error: e.message };
      }
      return { sources: out.length, items: out.reduce((n, s) => n + s.items.length, 0) };
    },

    /** 读回来；过期、损坏、空列表都返回空数组 */
    load() {
      if (!file) return { sources: [], savedAt: 0 };
      let doc = null;
      try {
        doc = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch (e) {
        return { sources: [], savedAt: 0 };
      }
      const savedAt = Number(doc && doc.savedAt) || 0;
      if (!savedAt) return { sources: [], savedAt: 0 };
      const age = Date.now() - savedAt;
      if (age > KEEP_DAYS * 86400000 || age < -86400000) return { sources: [], savedAt: 0 };
      const sources = [];
      let budget = MAX_ITEMS;
      for (const raw of Array.isArray(doc.sources) ? doc.sources.slice(0, MAX_SOURCES) : []) {
        if (budget <= 0) break;
        const source = cleanSource(raw, budget);
        if (!source) continue;
        budget -= source.items.length;
        sources.push(source);
      }
      return { sources, savedAt };
    },

    clear() {
      if (!file) return false;
      try {
        fs.unlinkSync(file);
        return true;
      } catch (e) {
        return false;
      }
    },

    file
  };
}

module.exports = { createSession, FILE, KEEP_DAYS, MAX_SOURCES, MAX_ITEMS };
