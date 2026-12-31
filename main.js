/**
 * B站下载：视频（含多P）、番剧 / 电影 / 纪录片、UP主投稿、收藏夹、合集与视频列表、稍后再看。
 *
 * 下载走客户端下载中心，音视频合并用组件市场的 ffmpeg；登录态可以用保持器里的 B站账号，
 * 也可以在插件里单独登录。画质与内容权限以登录账号本身的权限为准。
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { createApp } = require('./kit/main/app');
const util = require('./kit/main/util');
const { UA } = require('./kit/main/http');
const bili = require('./lib/bili');
const streams = require('./lib/streams');
const naming = require('./lib/naming');
const { createDownloader, createDoneIndex, prefsFrom, historyKey, itemTitle, itemUrl, removeEmptySubdirs } = require('./lib/download');
const { createPending } = require('./lib/pending');
const { createSession } = require('./lib/session');
const { createReads } = require('./lib/reads');

const SETTINGS = {
  quality: 80,
  codec: 'avc',
  audioQuality: 30280,
  mode: 'video',
  container: 'mp4',
  nameTemplate: '{title}',
  pageTemplate: 'P{page} {part}',
  saveCover: false,
  saveDanmaku: false,
  danmakuFormat: 'xml',
  danmakuArea: 0.75,
  burnDanmaku: false,
  danmakuFps: 60,
  danmakuKeepOriginal: true,
  saveSubtitle: false,
  subtitleFormat: 'srt',
  allPages: true,
  listSubdir: true,
  concurrency: 2,
  maxListItems: 300,
  skipDownloaded: true,
  watchClipboard: true,
  noWatermark: true
};

const MAX_TARGETS = 30;

/** 仅供自动化测试：把接口指到本机的模拟服务，只接受本机 http 地址 */
function testApiBase() {
  const raw = String(process.env.ZCODE_BILIBILI_API_BASE || '').trim();
  if (!raw) return '';
  try {
    const u = new URL(raw);
    if (u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')) {
      return raw.replace(/\/+$/, '');
    }
  } catch (e) { /* ignore */ }
  return '';
}

function clamp(value, min, max, fallback) {
  const n = Math.round(Number(value));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

const state = {
  client: null,
  downloader: null,
  limiter: null,
  limiterSize: 0,
  index: null,
  pending: null,
  session: null,
  reads: null
};

function client(app) {
  if (!state.client) {
    const testBase = testApiBase();
    state.client = new bili.BiliClient({
      http: app.http,
      apiBase: testBase || undefined,
      credentials: () => app.credentials('https://www.bilibili.com/'),
      minGap: testBase ? 0 : undefined,
      pageGap: testBase ? 0 : undefined
    });
  }
  return state.client;
}

function limit(app, fn) {
  const n = clamp(app.settings.get('concurrency'), 1, 5, 2);
  if (!state.limiter || n !== state.limiterSize) {
    state.limiter = util.createLimiter(n);
    state.limiterSize = n;
  }
  return state.limiter(fn);
}

function currentMode(app) {
  return app.settings.get('mode') === 'audio' ? 'audio' : 'video';
}

/**
 * 取播放地址。开启「无水印优先」时先问云视听（电视端）接口：同一个稿件在电视端是另外一份
 * 转码，不带网页端烧录的 UP主昵称 / 版权水印。电视端拿不到流（番剧未登录、内容没有电视端版本
 * 等）时，静默回落到网页接口。
 */
async function playOf(app, item, signal) {
  const c = client(app);
  let tvNote = '';
  if (app.settings.get('noWatermark') !== false) {
    try {
      const tv = await c.tvPlayurl(item, signal);
      const clean = streams.removeWatermarked(tv);
      if (streams.tvUsable(clean, tv, item.duration)) return { play: clean, source: 'tv' };
      // 会员番剧的电视端只给 3 分钟试看：别把试看当正片下载，改用网页端
      if (Number(tv && tv.is_preview) === 1 || (Number(tv && tv.error_code) || 0) === -10403) {
        tvNote = '电视端只给试看片段（会员番剧要电视端会员），已改用网页端（画面带水印）';
      }
    } catch (err) {
      if (err && err.code === 'ABORTED') throw err;
      // 电视端不可用就继续用网页接口，不打扰用户
    }
  }
  return { play: await c.playurl(item, signal), source: 'web', tvNote };
}

/** 历史里已下载、且文件还在的条目：key → 路径 */
function downloadedMap(app, items, mode) {
  const m = mode === 'audio' ? 'audio' : (mode || currentMode(app));
  const keys = (items || []).map((it) => historyKey(it, m));
  const map = new Map();
  for (const entry of app.history.list({ limit: 1000 })) {
    if (!entry.key || !entry.path || map.has(entry.key)) continue;
    if (fs.existsSync(entry.path)) map.set(entry.key, entry.path);
  }
  // 历史记录有上限（1000 条），超大列表（比如 1280 集的番剧）靠 done.json 这一份索引补上
  if (state.index) {
    for (const [key, p] of state.index.existing(keys)) {
      if (!map.has(key)) map.set(key, p);
    }
  }
  return map;
}

function markDownloaded(app, sources) {
  const mode = currentMode(app);
  for (const source of sources) {
    const done = downloadedMap(app, source.items, mode);
    for (const item of source.items) {
      if (done.has(historyKey(item, mode))) item.downloaded = true;
    }
  }
}

async function parse(app, payload) {
  const input = String((payload && payload.text) || '').slice(0, 20000);
  const { targets, unknown } = bili.parseInput(input);
  if (!targets.length) {
    throw util.userError(unknown.length
      ? '没有识别到 B站链接。支持视频、番剧 / 电影、UP主空间、收藏夹、合集与视频列表、稍后再看，以及 b23.tv 短链接。'
      : '请先粘贴 B站链接、BV 号或分享文案');
  }
  const c = client(app);
  const maxItems = clamp(app.settings.get('maxListItems'), 20, 2000, 300);
  const sources = [];
  const errors = unknown.slice(0, 20).map((u) => ({ input: u, message: '不是 B站链接' }));
  for (const target of targets.slice(0, MAX_TARGETS)) {
    try {
      const source = await c.resolve(target, {
        maxItems,
        onProgress: (p) => app.emit('parse-progress', { input: target.input, loaded: p.loaded, total: p.total })
      });
      // 列表（UP主投稿 / 收藏夹 / 合集 / 稍后再看）跟上次读取的快照比一下：
      // 这次才出现的条目标成「新」，页面只勾选它们，已经下过的不会被重复下载
      if (source && source.kind === 'list' && state.reads) {
        const d = state.reads.diff(source.key, source.items);
        source.firstRead = !d.known;
        source.newCount = d.known ? d.fresh.length : 0;
        if (d.known) for (const it of d.fresh) it.fresh = true;
        state.reads.record(source, source.newCount);
      }
      sources.push(source);
    } catch (err) {
      if (err && err.code === 'ABORTED') throw err;
      if (!err || err.code !== 'INVALID') console.warn(`[bilibili] 解析失败 ${target.input}：${err && err.message}`);
      errors.push({ input: target.input, message: (err && err.message) || String(err) });
    }
  }
  if (targets.length > MAX_TARGETS) {
    errors.push({ input: '', message: `一次最多解析 ${MAX_TARGETS} 个链接，其余 ${targets.length - MAX_TARGETS} 个请分批粘贴` });
  }
  if (state.reads) state.reads.flush();
  markDownloaded(app, sources);
  return { sources, errors };
}

async function qualities(app, payload) {
  const item = state.downloader.sanitizeItem(payload && payload.item);
  if (!item) throw util.userError('条目无效');
  const c = client(app);
  const unit = item.expand ? (await c.expand(item)).items[0] : item;
  if (!unit) throw util.userError('这个视频没有可下载的分P');
  const { play, source } = await playOf(app, unit);
  const info = streams.describe(play);
  let picked = null;
  try {
    const p = streams.pickStreams(play, prefsFrom(app.settings.all()));
    picked = { qn: p.qn, name: p.qualityName, codec: p.codec || '', audio: p.audioName || '' };
  } catch (e) {
    picked = null;
  }
  // 走的是电视端（无水印）时，再问一次网页端：告诉用户关掉「无水印」能换到哪些更高的档位
  let web = null;
  if (source === 'tv') {
    try {
      const wi = streams.describe(await c.playurl(unit));
      const avail = wi.qualities.filter((q) => q.available);
      web = { qualities: wi.qualities, codecs: wi.codecs, top: avail[0] || null };
    } catch (e) {
      web = null; // 网页端拿不到就算了，别影响画质检测本身
    }
  }
  return Object.assign(info, { picked, source, web });
}

const RETRY_DELAY_MS = 1500;

/** 值得再试一次的错误：风控、超时、网络、服务端 5xx；取消、参数错、没流、缺工具不重试 */
function retryable(err) {
  if (!err) return false;
  const code = String(err.code || '');
  if (code === 'ABORTED' || code === 'INVALID' || code === 'NO_STREAM' || code === 'TOOL_MISSING') return false;
  const msg = String(err.message || '');
  return code === 'TIMEOUT' || code === 'NETWORK' || /超时|网络|风控|繁忙|请求太频繁|-412|-352|HTTP 5\d\d/.test(msg);
}

function sleep(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    if (t.unref) t.unref();
  });
}

/**
 * 下载一个条目。批量下几百集时，个别请求会被 B站风控或网络抖动打断，
 * 这类错误自动再试一次，免得列表里莫名其妙少几集。
 */
async function downloadItem(job, item, opts) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      const res = await state.downloader.runItem(job, item, opts);
      if (opts.key && res && res.path && state.index) state.index.remember(opts.key, res.path);
      return res;
    } catch (err) {
      if (attempt >= 1 || !retryable(err) || (job.signal && job.signal.aborted)) throw err;
      job.update({ text: '连接不稳，1.5 秒后自动重试', percent: 0 });
      await sleep(RETRY_DELAY_MS);
      if (job.signal && job.signal.aborted) throw Object.assign(new Error('已取消'), { code: 'ABORTED' });
    }
  }
}

/**
 * 把条目排进任务队列。
 *
 * 排上队就先记进「没下完」清单（pending.json），下好一条删一条：退出客户端时任务队列
 * 只在内存里，这份清单是下次打开还能接着下的唯一依据。用户自己取消的不留（他不想下了），
 * 失败 / 中途退出的留着。
 */
function enqueue(app, items, opts) {
  const o = opts || {};
  const prefs = o.prefs;
  const folder = typeof o.folder === 'string' ? o.folder.slice(0, 120) : '';
  const force = o.force === true;
  if (prefs.mode === 'video') app.requireTools(['ffmpeg']);
  const done = force || !app.settings.get('skipDownloaded') ? new Map() : downloadedMap(app, items, prefs.mode);
  const seen = o.seenKeys instanceof Set ? o.seenKeys : new Set();
  const queued = [];
  const skipped = [];
  const duplicates = [];
  for (const item of items) {
    const key = historyKey(item, prefs.mode);
    if (seen.has(key)) {
      duplicates.push({ item, title: itemTitle(item) });
      continue;
    }
    seen.add(key);
    if (done.has(key)) {
      skipped.push({ item, title: itemTitle(item), path: done.get(key) });
      continue;
    }
    queued.push({ key, item });
  }
  if (state.pending && queued.length) {
    const keepAt = o.preserveAtByKey instanceof Map ? o.preserveAtByKey : null;
    state.pending.add(queued.map((q) => {
      const prevAt = keepAt ? keepAt.get(q.key) : 0;
      return prevAt
        ? { key: q.key, mode: prefs.mode, item: q.item, folder, numberPad: prefs.numberPad, at: prevAt, preserveAt: true }
        : { key: q.key, mode: prefs.mode, item: q.item, folder, numberPad: prefs.numberPad };
    }));
  }
  for (const q of queued) {
    app.jobs.start({
      title: itemTitle(q.item),
      kind: prefs.mode === 'audio' ? 'audio' : 'video',
      source: 'bilibili',
      cover: q.item.cover,
      meta: { key: q.key, url: itemUrl(q.item) },
      retry: { name: 'download', payload: { items: [q.item], folder, force: true, numberPad: prefs.numberPad } }
    }, async (job) => {
      try {
        const res = await limit(app, () => downloadItem(job, q.item, { prefs, folder, key: q.key }));
        if (state.pending) state.pending.done(q.key);
        return res;
      } catch (err) {
        if (state.pending) {
          const canceled = !!err && (err.code === 'ABORTED' || (job.signal && job.signal.aborted));
          if (canceled) state.pending.drop(q.key);
          else state.pending.fail(q.key, (err && err.message) || String(err));
        }
        throw err;
      }
    });
  }
  return { started: queued.length, skipped, duplicates };
}

function startDownloads(app, payload) {
  const p = payload || {};
  const raw = Array.isArray(p.items) ? p.items.slice(0, 2000) : [];
  const items = raw.map((x) => state.downloader.sanitizeItem(x)).filter(Boolean);
  if (!items.length) throw util.userError('请先勾选要下载的内容');
  const prefs = prefsFrom(app.settings.all());
  // 这一批最多到第几集 / 第几P，序号就补到几位，下载出来的文件按名字排就是顺序
  const maxIndex = items.reduce((max, it) => Math.max(max, it.index || it.page || 0), 0);
  prefs.numberPad = clamp(p.numberPad, 2, 6, 0) || Math.min(6, Math.max(2, String(maxIndex).length));
  return enqueue(app, items, { prefs, folder: p.folder, force: p.force === true });
}

/** 多链接一键批量下载：按各自目标文件夹分组，跨来源去重后统一入队 */
function startBatchDownloads(app, payload) {
  const p = payload || {};
  const rawGroups = Array.isArray(p.groups) ? p.groups.slice(0, 100) : [];
  const force = p.force === true;
  const prefs = prefsFrom(app.settings.all());
  if (prefs.mode === 'video') app.requireTools(['ffmpeg']);
  const seenKeys = new Set();
  let started = 0;
  const skipped = [];
  const duplicates = [];
  let totalItems = 0;
  for (const g of rawGroups) {
    const folder = typeof (g && g.folder) === 'string' ? g.folder.slice(0, 120) : '';
    const raw = Array.isArray(g && g.items) ? g.items.slice(0, 2000) : [];
    const items = raw.map((x) => state.downloader.sanitizeItem(x)).filter(Boolean);
    if (!items.length) continue;
    totalItems += items.length;
    const groupPrefs = Object.assign({}, prefs);
    const maxIndex = items.reduce((max, it) => Math.max(max, it.index || it.page || 0), 0);
    groupPrefs.numberPad = clamp(g.numberPad, 2, 6, 0) || Math.min(6, Math.max(2, String(maxIndex).length));
    const res = enqueue(app, items, { prefs: groupPrefs, folder, force, seenKeys });
    started += res.started;
    for (const s of res.skipped) skipped.push(Object.assign({}, s, { folder }));
    for (const d of (res.duplicates || [])) duplicates.push(Object.assign({}, d, { folder }));
  }
  if (!totalItems) throw util.userError('请先勾选要下载的内容');
  return { started, skipped, duplicates };
}

/** 继续上次没下完的：按当时的目标文件夹 / 补零位数分批排回队列 */
function resumePending(app) {
  if (!state.pending) return { started: 0, skipped: 0 };
  const entries = state.pending.all();
  if (!entries.length) return { started: 0, skipped: 0 };
  const settings = app.settings.all();
  const groups = new Map();
  for (const e of entries) {
    const id = `${e.mode}\n${e.folder}\n${e.numberPad}`;
    if (!groups.has(id)) groups.set(id, { mode: e.mode, folder: e.folder, numberPad: e.numberPad, items: [], atByKey: new Map() });
    const g = groups.get(id);
    g.items.push(e.item);
    if (e.at) g.atByKey.set(e.key, e.at);
  }
  let started = 0;
  let skipped = 0;
  for (const g of groups.values()) {
    const prefs = prefsFrom(Object.assign({}, settings, { mode: g.mode, numberPad: g.numberPad }));
    const res = enqueue(app, g.items, { prefs, folder: g.folder, force: false, preserveAtByKey: g.atByKey });
    started += res.started;
    skipped += res.skipped.length;
    // 已经下好的那些从清单里去掉，别一直挂着
    for (const s of res.skipped) if (state.pending) state.pending.drop(historyKey(s.item, g.mode));
  }
  return { started, skipped };
}

/**
 * 读取客户端下载中心里仍处于失败/暂停状态且指向本插件目录或 B站流的残留任务数（仅使用声明的 downloads:read 权限）。
 * 用于提示用户无需卸载重装，清理下载中心旧失败记录即可彻底停止重启时重建空文件夹（反馈 #344）。
 */
async function countHostStaleTasks(app) {
  try {
    const host = app && app.ctx && app.ctx.host;
    if (!host || !host.downloads || typeof host.downloads.list !== 'function') return 0;
    if (typeof host.supports === 'function' && !host.supports('downloads:read')) return 0;
    const list = await Promise.resolve(host.downloads.list());
    if (!Array.isArray(list)) return 0;
    const rawRoot = typeof app.downloadDir === 'function' ? String(app.downloadDir() || '') : '';
    const root = rawRoot ? path.resolve(rawRoot) : '';
    const rootCmp = process.platform === 'win32' ? root.toLowerCase() : root;
    return list.filter((t) => {
      if (!t || (t.status !== 'error' && t.status !== 'paused' && t.status !== 'interrupted')) return false;
      const dir = t.dir ? path.resolve(String(t.dir)) : '';
      const dirCmp = process.platform === 'win32' ? dir.toLowerCase() : dir;
      const inRoot = !!(dirCmp && rootCmp && (dirCmp === rootCmp || dirCmp.startsWith(rootCmp + path.sep)));
      const fromBili = /bilivideo|bilibili|hdslb/i.test(String(t.url || ''));
      return inRoot || fromBili;
    }).length;
  } catch (e) {
    return 0;
  }
}

/**
 * 启动时清理「没下完」清单：已经下好的（历史 / done.json 里有且文件还在）去掉，只留真正没下完的。
 * 绝不自动恢复下载、绝不向下载目录创建任何文件夹（反馈 #344）。
 */
function prunePending(app) {
  if (!state.pending) return 0;
  const entries = state.pending.all();
  if (!entries.length) return 0;
  const before = state.pending.count();
  for (const mode of ['video', 'audio']) {
    const subset = entries.filter((e) => e.mode === mode);
    if (!subset.length) continue;
    const done = downloadedMap(app, subset.map((e) => e.item), mode);
    state.pending.dropMany(subset.filter((e) => done.has(e.key)).map((e) => e.key));
  }
  const left = state.pending.count();
  if (left !== before) state.pending.flush();
  return left;
}

function namingPreview(app, payload) {
  const p = payload || {};
  const settings = app.settings.all();
  const prefs = prefsFrom(Object.assign({}, settings, {
    nameTemplate: typeof p.nameTemplate === 'string' ? p.nameTemplate : settings.nameTemplate,
    pageTemplate: typeof p.pageTemplate === 'string' ? p.pageTemplate : settings.pageTemplate
  }));
  const sample = {
    title: '【演示】城市夜景延时摄影', part: '外滩篇', page: 2, index: 5, owner: '示例UP主',
    pubdate: 1714521600, bvid: 'BV1xx411c7mD', aid: 170001, cid: 279786
  };
  const vars = naming.itemVars(sample, { quality: '1080P 高清' });
  const sanitize = (name, fallback) => util.sanitizeFilename(name, fallback || 'video');
  const ext = prefs.mode === 'audio' ? 'm4a' : prefs.container;
  const single = naming.buildSegments(prefs.nameTemplate, vars, sanitize, sample.title);
  const multi = naming.buildSegments(prefs.nameTemplate, vars, sanitize, sample.title)
    .concat(naming.buildSegments(prefs.pageTemplate, vars, sanitize, 'P2'));
  return {
    variables: naming.VARIABLES,
    single: `${single.join('/')}.${ext}`,
    multi: `${multi.join('/')}.${ext}`,
    unknown: Array.from(new Set(naming.unknownVariables(prefs.nameTemplate).concat(naming.unknownVariables(prefs.pageTemplate))))
  };
}

/**
 * 整理已下载的文件名：把「第12话」「P2」这类序号补成统一位数，资源管理器里就按顺序排。
 * 只改名字不动内容；目标名已存在（或正被下载占用）就跳过；改完把已下载索引里的旧路径换掉。
 */
function organize(app) {
  const root = app.downloadDir();
  const TEMP = /\.(part|tmp|m4s|ts|ytdl)$/i;
  const groups = new Map();
  const walk = (dir, depth) => {
    if (depth > 4) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full, depth + 1);
      else if (ent.isFile() && !TEMP.test(ent.name)) {
        if (!groups.has(dir)) groups.set(dir, []);
        groups.get(dir).push(ent.name);
      }
    }
  };
  walk(root, 0);
  let renamed = 0;
  let skipped = 0;
  for (const [dir, names] of groups) {
    const width = Math.min(6, Math.max(2, String(naming.maxNumber(names.map((n) => n.replace(/\.[^.]+$/, '')))).length));
    for (const name of names) {
      const ext = path.extname(name);
      const stem = name.slice(0, name.length - ext.length);
      const next = naming.padStem(stem, width);
      if (!next || next === stem || next.length > 180) continue;
      const from = path.join(dir, name);
      const to = path.join(dir, next + ext);
      if (fs.existsSync(to)) {
        skipped++;
        continue;
      }
      try {
        fs.renameSync(from, to);
        renamed++;
        if (state.index) state.index.migrate(from, to);
      } catch (e) {
        skipped++;
      }
    }
  }
  if (state.index) state.index.flush();
  return { renamed, skipped, dir: root };
}

module.exports = createApp({
  title: 'B站下载',
  hosts: ['bilibili.com'],
  tools: ['ffmpeg'],
  historyMax: 1000,
  settings: SETTINGS,
  login: {
    url: 'https://passport.bilibili.com/login',
    cookieUrl: 'https://www.bilibili.com/',
    doneMatch: '^https://www\\.bilibili\\.com/?(\\?[^#]*)?(#.*)?$',
    width: 980,
    height: 720,
    async check(app, cookie) {
      const me = await client(app).nav({ cookie });
      return { loggedIn: me.loggedIn, name: me.loggedIn ? `${me.name}${me.vip ? `（${me.vipLabel}）` : ''}` : '' };
    }
  },
  setup(app) {
    state.index = createDoneIndex(app);
    state.downloader = createDownloader({
      app,
      client: client(app),
      util,
      ua: UA.desktop,
      playurl: (unit, signal) => playOf(app, unit, signal),
      fallbackPlayurl: async (unit, signal) => ({ play: await client(app).playurl(unit, signal), source: 'web' })
    });
    state.pending = createPending(app, { sanitizeItem: (raw) => state.downloader.sanitizeItem(raw) });
    state.session = createSession(app, { sanitizeItem: (raw) => state.downloader.sanitizeItem(raw) });
    state.reads = createReads(app, { sanitizeItem: (raw) => state.downloader.sanitizeItem(raw) });
    // 上次退出时没下完的：把已经下好的清掉，剩下的等用户在任务页点「继续下载」
    prunePending(app);

    app.handle('whoami', async () => {
      const source = String(app.settings.get('accountSource') || 'none');
      try {
        return Object.assign({ source }, await client(app).nav());
      } catch (err) {
        return { source, loggedIn: false, name: '', vip: false, error: (err && err.message) || String(err) };
      }
    });
    app.handle('parse', (p) => parse(app, p));
    app.handle('qualities', (p) => qualities(app, p));
    app.handle('download', (p) => startDownloads(app, p));
    app.handle('download.batch', (p) => startBatchDownloads(app, p));
    app.handle('downloaded', (p) => {
      const list = Array.isArray(p && p.items) ? p.items.slice(0, 2000) : [];
      const mode = currentMode(app);
      const items = list.map((x) => state.downloader.sanitizeItem(x)).filter(Boolean);
      const done = downloadedMap(app, items, mode);
      return items.filter((it) => done.has(historyKey(it, mode))).map((it) => it.id);
    });
    app.handle('namingPreview', (p) => namingPreview(app, p));
    app.handle('organize', () => organize(app));
    // 上次没下完的（排队中 / 下载中退出 / 失败）：任务页提示 + 一键继续 / 一键清理残留
    app.handle('pending', async () => ({
      count: state.pending.count(),
      failed: state.pending.failedCount(),
      hostStaleCount: await countHostStaleTasks(app)
    }));
    app.handle('pending.resume', () => resumePending(app));
    app.handle('pending.clear', () => {
      state.pending.clear();
      return { count: 0 };
    });
    app.handle('cleanup.residuals', async () => {
      const clearedPending = state.pending ? state.pending.clear() : 0;
      const clearedJobs = app.jobs && typeof app.jobs.clearFinished === 'function' ? (Number(app.jobs.clearFinished()) || 0) : 0;
      const targetDir = typeof app.downloadDir === 'function' ? String(app.downloadDir() || '') : '';
      const removedEmptyDirs = targetDir && fs.existsSync(targetDir) ? await removeEmptySubdirs(targetDir) : 0;
      const hostStaleCount = await countHostStaleTasks(app);
      return { clearedPending, clearedJobs, removedEmptyDirs, hostStaleCount };
    });
    // 解析列表存盘：关窗 / 退出再打开不用重新解析
    app.handle('session.save', (p) => state.session.save(p && p.sources));
    app.handle('session.load', () => {
      const r = state.session.load();
      // 磁盘上的「已下载」可能是旧的（文件被删了、整理过名字），按现在的情况重新算
      for (const source of r.sources) for (const item of source.items) item.downloaded = false;
      if (r.sources.length) markDownloaded(app, r.sources);
      return r;
    });
    // 读取历史：UP主投稿 / 收藏夹 / 合集等列表记下来，可以重复读取找新内容
    app.handle('reads.list', () => ({ entries: state.reads.summary() }));
    app.handle('reads.view', (p) => state.reads.view(p && p.key));
    app.handle('reads.remove', (p) => {
      const removed = state.reads.remove(p && p.key);
      if (removed) state.reads.flush();
      return { removed };
    });
  },
  teardown() {
    if (state.index) state.index.flush();
    if (state.pending) state.pending.flush();
    if (state.reads) state.reads.flush();
    state.index = null;
    state.pending = null;
    state.session = null;
    state.reads = null;
    state.client = null;
    state.downloader = null;
    state.limiter = null;
    state.limiterSize = 0;
  }
});
