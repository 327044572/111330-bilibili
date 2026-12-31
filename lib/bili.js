/**
 * B站接口：识别链接、WBI 签名、解析视频 / 番剧 / 各类列表、取播放地址。
 *
 * 不依赖 Electron 和底座：http 由调用方注入（底座的 app.http，或测试里的假实现）。
 * 只用公开的网页接口；需要登录、大会员或付费的内容按当前登录态本来的权限返回，不做任何绕过。
 */

'use strict';

const crypto = require('crypto');

const API_BASE = 'https://api.bilibili.com';
const OWN_UA = '111330Toolbox/1.0';
const WEB = 'https://www.bilibili.com';
const REFERER = 'https://www.bilibili.com/';

/**
 * 云视听（电视端）接口。同一个稿件在电视端会另外转码一份，这份流不带网页端烧录的
 * UP主昵称 / 版权方水印，所以「无水印」走的是这里。需要按 TV 端 appkey 签名，匿名也能取到流。
 */
const TV_BASE = 'https://api.snm0516.aisee.tv';
const TV_APPKEY = '4409e2ce8ffd12b8';
const TV_APPSEC = '59b43e04ad6965f34319062b478f83dd';

const BV_RE = /BV1[0-9A-Za-z]{9}/;
const SHORT_HOST_RE = /(^|\.)(b23\.tv|bili2233\.cn|bili22\.cn|bili23\.cn|bili33\.cn)$/i;
const BILI_HOST_RE = /(^|\.)bilibili\.com$/i;
const IMAGE_HOST_RE = /(^|\.)(hdslb\.com|biliimg\.com)$/i;

// WBI 签名的密钥重排表（网页端公开算法里的固定常量）
const MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
  33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61,
  26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36,
  20, 34, 44, 52
];

// UP主投稿列表要求带上的浏览器环境参数（网页端的默认值）
const DM_PARAMS = {
  dm_img_list: '[]',
  dm_img_str: 'V2ViR0wgMS4wIChPcGVuR0wgRVMgMi4wIENocm9taXVtKQ',
  dm_cover_img_str: 'QU5HTEUgKEludGVsLCBJbnRlbChSKSBVSEQgR3JhcGhpY3MgNjMwICgweDAwMDAzRTlCKSBEaXJlY3QzRDExIHZzXzVfMCBwc181XzAsIEQzRDExKUdvb2dsZSBJbmMuIChJbnRlbC',
  dm_img_inter: '{"ds":[],"wh":[0,0,0],"of":[0,0,0]}'
};

const SEASON_TYPES = { 1: '番剧', 2: '电影', 3: '纪录片', 4: '国创', 5: '电视剧', 7: '综艺' };

const LOGIN_HINT = '请在上方选择已登录的账号，或点「登录」在插件里登录';
const CODE_MESSAGES = {
  '-101': `需要登录：${LOGIN_HINT}`,
  '-352': 'B站风控校验未通过，请稍后再试，或登录后重试',
  '-400': '请求参数不对（链接可能不完整）',
  '-403': '没有访问权限（可能需要登录或大会员）',
  '-404': '内容不存在或已被删除',
  '-412': '请求太频繁，已被 B站拦截，请过几分钟再试',
  '-10403': '大会员专享、付费或地区限制的内容，当前登录态没有观看权限',
  6002003: '内容不存在或已下架',
  62002: '稿件不可见',
  62004: '稿件审核中',
  62012: '稿件仅 UP主自己可见',
  87007: '充电专属内容，需要先为 UP主充电',
  87008: '充电专属内容，需要先为 UP主充电',
  11010: '内容不存在，或收藏夹没有公开',
  '-7': '内容不存在，或没有公开'
};

// ---------------- 小工具 ----------------

function md5(text) {
  return crypto.createHash('md5').update(String(text), 'utf8').digest('hex');
}

function mixinKey(raw) {
  const s = String(raw || '');
  return MIXIN_KEY_ENC_TAB.map((i) => s[i] || '').join('').slice(0, 32);
}

/** 给参数加上 wts 与 w_rid，返回查询串 */
function signWbi(params, imgKey, subKey, wts) {
  const key = mixinKey(String(imgKey || '') + String(subKey || ''));
  const all = Object.assign({}, params || {}, { wts: wts === undefined ? Math.round(Date.now() / 1000) : wts });
  const query = Object.keys(all)
    .filter((k) => all[k] !== undefined && all[k] !== null)
    .sort()
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(String(all[k]).replace(/[!'()*]/g, ''))}`)
    .join('&');
  return `${query}&w_rid=${md5(query + key)}`;
}

/** 电视端接口签名：参数按名字排序拼成查询串，再接上 appsec 做 md5 */
function signTv(params, appsec) {
  const p = params || {};
  const query = Object.keys(p)
    .filter((k) => p[k] !== undefined && p[k] !== null && p[k] !== '')
    .sort()
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(String(p[k]))}`)
    .join('&');
  return `${query}&sign=${md5(query + String(appsec || TV_APPSEC))}`;
}

function queryString(params) {
  const p = params || {};
  return Object.keys(p)
    .filter((k) => p[k] !== undefined && p[k] !== null)
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(String(p[k]))}`)
    .join('&');
}

function keyFromUrl(url) {
  const name = String(url || '').split('?')[0].split('/').pop() || '';
  return name.split('.')[0];
}

/** 协议相对地址补 https；B站图片域名的 http 升级成 https */
function httpsUrl(url) {
  const s = String(url || '').trim();
  if (!s) return '';
  if (s.startsWith('//')) return `https:${s}`;
  if (/^http:\/\//i.test(s)) {
    try {
      if (IMAGE_HOST_RE.test(new URL(s).hostname)) return `https://${s.slice(7)}`;
    } catch (e) { /* ignore */ }
  }
  return s;
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", apos: "'", nbsp: ' ' };

/** 去掉搜索高亮之类的 HTML 标签与实体 */
function cleanText(text) {
  return String(text == null ? '' : text)
    .replace(/<[^>]*>/g, '')
    .replace(/&(amp|lt|gt|quot|#39|apos|nbsp);/g, (m, k) => ENTITIES[k])
    .trim();
}

/** '12:34' / '1:02:03' → 秒 */
function parseClock(text) {
  if (typeof text === 'number') return text;
  const parts = String(text || '').split(':').map((x) => Number(x));
  if (!parts.length || parts.some((x) => !Number.isFinite(x))) return 0;
  return parts.reduce((sum, x) => sum * 60 + x, 0);
}

function toInt(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function defaultSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(abortError());
      return;
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(0, ms));
    function onAbort() {
      clearTimeout(timer);
      reject(abortError());
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function abortError() {
  return Object.assign(new Error('已取消'), { code: 'ABORTED', name: 'AbortError' });
}

/** 接口返回的业务错误。登录 / 权限 / 不存在这类是预期内的，标成 INVALID 不写故障日志 */
function biliError(code, message) {
  const known = CODE_MESSAGES[String(code)];
  const text = known || cleanText(message) || '未知错误';
  const err = new Error(`${text}（B站返回 ${code}）`);
  err.code = known ? 'INVALID' : 'BILI_API';
  err.biliCode = Number(code);
  return err;
}

function invalid(message) {
  return Object.assign(new Error(message), { code: 'INVALID' });
}

function hasPlayableStream(play) {
  if (!play || typeof play !== 'object') return false;
  const dash = play.dash;
  if (dash && Array.isArray(dash.video) && dash.video.some((v) => {
    if (!v || v.bilidrm_uri || v.widevine_pssh) return false;
    const backup = v.backupUrl || v.backup_url;
    return !!(v.baseUrl || v.base_url || v.url || (Array.isArray(backup) && backup.length));
  })) return true;
  if (Array.isArray(play.durl) && play.durl.some((d) => d && !!(d.url || (Array.isArray(d.backup_url) && d.backup_url.length)))) {
    return true;
  }
  return false;
}

function extractHtmlPlayinfo(html) {
  const s = String(html || '');
  const m = s.match(/window\.__playinfo__\s*=\s*(\{[\s\S]*?\})\s*<\/script>/i);
  if (!m) return null;
  try {
    const parsed = JSON.parse(m[1]);
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.code !== undefined && Number(parsed.code) !== 0) return null;
    return parsed.data && typeof parsed.data === 'object' ? parsed.data : parsed;
  } catch (e) {
    return null;
  }
}

// ---------------- 链接识别 ----------------

/** 单个词里的编号：BV 号可以夹在任意文字里，av/ep/ss/md 号要独立成词，避免误识别 */
function idTarget(word) {
  const s = String(word || '');
  const bv = s.match(BV_RE);
  if (bv) return { type: 'video', bvid: bv[0] };
  const m = s.replace(/^[\s\[\]【】()（）<>《》"'“”]+|[\s\[\]【】()（）<>《》"'“”.,。，!！?？]+$/g, '')
    .match(/^(av|ep|ss|md)(\d{1,12})$/i);
  if (!m) return null;
  const kind = m[1].toLowerCase();
  if (kind === 'av') return { type: 'video', aid: m[2] };
  if (kind === 'ep') return { type: 'episode', epId: m[2] };
  if (kind === 'ss') return { type: 'season', seasonId: m[2] };
  return { type: 'media', mediaId: m[2] };
}

/** 识别一个链接。返回 target；不是 B站链接返回 null */
function parseUrl(raw) {
  let u;
  try {
    u = new URL(String(raw || '').trim());
  } catch (e) {
    return null;
  }
  if (!/^https?:$/.test(u.protocol)) return null;
  const host = u.hostname.toLowerCase();
  const p = u.pathname;
  const q = u.searchParams;
  const page = toInt(q.get('p'));

  if (SHORT_HOST_RE.test(host)) {
    const direct = idTarget(p.replace(/^\/+/, '').split('/')[0]);
    return direct || { type: 'short', url: u.href };
  }
  if (!BILI_HOST_RE.test(host)) return null;

  if (host === 'space.bilibili.com') {
    const mid = (p.match(/^\/(\d+)/) || [])[1];
    if (!mid) return null;
    if (/\/favlist/.test(p)) {
      const fid = q.get('fid');
      if (fid && /^\d+$/.test(fid)) return { type: 'fav', mediaId: fid, mid };
      return { type: 'unsupported', reason: '请先打开具体的收藏夹，再复制地址栏里的链接' };
    }
    const sid = q.get('sid');
    if (/\/channel\/collectiondetail/.test(p) && /^\d+$/.test(sid || '')) return { type: 'collection', mid, seasonId: sid };
    if (/\/channel\/seriesdetail/.test(p) && /^\d+$/.test(sid || '')) return { type: 'series', mid, seriesId: sid };
    const list = p.match(/^\/\d+\/lists\/(\d+)/);
    if (list) {
      return q.get('type') === 'series'
        ? { type: 'series', mid, seriesId: list[1] }
        : { type: 'collection', mid, seasonId: list[1] };
    }
    return { type: 'space', mid };
  }

  let m = p.match(/\/(?:medialist\/detail|list)\/ml(\d+)/i);
  if (m) return { type: 'fav', mediaId: m[1] };
  if (/^\/(watchlater|list\/watchlater)/i.test(p)) return { type: 'watchlater' };
  m = p.match(/\/bangumi\/play\/(ep|ss)(\d+)/i);
  if (m) return m[1].toLowerCase() === 'ep' ? { type: 'episode', epId: m[2] } : { type: 'season', seasonId: m[2] };
  m = p.match(/\/bangumi\/media\/md(\d+)/i);
  if (m) return { type: 'media', mediaId: m[1] };
  if (/^\/cheese\//i.test(p)) return { type: 'unsupported', reason: '暂不支持课程（课堂）内容' };
  if (/^\/audio\//i.test(p) || host === 'music.bilibili.com') return { type: 'unsupported', reason: '暂不支持音频区（au 号）内容' };
  if (host === 'live.bilibili.com') return { type: 'unsupported', reason: '直播间不在本插件的下载范围' };
  m = p.match(/\/video\/(BV1[0-9A-Za-z]{9})/);
  if (m) return { type: 'video', bvid: m[1], page };
  m = p.match(/\/video\/av(\d{1,12})/i);
  if (m) return { type: 'video', aid: m[1], page };
  const qb = q.get('bvid');
  if (qb && BV_RE.test(qb)) return { type: 'video', bvid: qb.match(BV_RE)[0], page };
  return null;
}

function targetKey(t) {
  switch (t.type) {
    case 'video': return `video:${t.bvid || `av${t.aid}`}:${t.page || 0}`;
    case 'episode': return `ep:${t.epId}`;
    case 'season': return `ss:${t.seasonId}`;
    case 'media': return `md:${t.mediaId}`;
    case 'space': return `space:${t.mid}`;
    case 'fav': return `fav:${t.mediaId}`;
    case 'collection': return `collection:${t.seasonId}`;
    case 'series': return `series:${t.seriesId}`;
    case 'short': return `short:${t.url}`;
    default: return `${t.type}:${t.url || t.reason || ''}`;
  }
}

/**
 * 从用户粘贴的一整段文字（可以是分享文案、多行多链接、裸 BV 号）里取出所有可解析的目标。
 * @returns {{ targets: object[], unknown: string[] }}
 */
function parseInput(text) {
  const source = String(text || '');
  const urlRe = /https?:\/\/[^\s"'<>，。！？、；：“”‘’（）【】《》]+/gi;
  const found = [];
  const unknown = [];
  for (const match of source.matchAll(urlRe)) {
    const url = match[0].replace(/[),.;!?]+$/, '');
    const t = parseUrl(url);
    if (t) found.push({ at: match.index, target: Object.assign(t, { input: url }) });
    else unknown.push(url);
  }
  const rest = source.replace(urlRe, (s) => ' '.repeat(s.length));
  const wordRe = /[^\s,，;；、|]+/g;
  for (const match of rest.matchAll(wordRe)) {
    const t = idTarget(match[0]);
    if (t) found.push({ at: match.index, target: Object.assign(t, { input: match[0] }) });
  }
  found.sort((a, b) => a.at - b.at);
  const seen = new Set();
  const targets = [];
  for (const { target } of found) {
    const key = targetKey(target);
    if (seen.has(key)) continue;
    seen.add(key);
    targets.push(target);
  }
  return { targets, unknown };
}

// ---------------- 数据整理 ----------------

function videoItems(view, selectPage) {
  const pages = Array.isArray(view.pages) && view.pages.length
    ? view.pages
    : [{ cid: view.cid, page: 1, part: view.title, duration: view.duration }];
  const multi = pages.length > 1;
  return pages.map((p) => ({
    id: `${view.bvid}:p${p.page}`,
    bvid: String(view.bvid || ''),
    aid: toInt(view.aid),
    cid: toInt(p.cid),
    page: toInt(p.page) || 1,
    part: cleanText(p.part),
    title: cleanText(view.title),
    duration: toInt(p.duration),
    cover: httpsUrl(view.pic),
    owner: cleanText(view.owner && view.owner.name),
    pubdate: toInt(view.pubdate),
    multi,
    selected: selectPage ? toInt(p.page) === selectPage : true
  }));
}

function videoSource(view, target) {
  const t = target || {};
  const items = videoItems(view, toInt(t.page));
  if (!items.some((it) => it.selected)) for (const it of items) it.selected = true;
  const source = {
    key: `video:${view.bvid}`,
    kind: 'video',
    typeName: items.length > 1 ? `视频 · ${items.length}P` : '视频',
    title: cleanText(view.title),
    cover: httpsUrl(view.pic),
    owner: cleanText(view.owner && view.owner.name),
    ownerMid: toInt(view.owner && view.owner.mid),
    url: `${WEB}/video/${view.bvid}`,
    desc: cleanText(view.desc).slice(0, 300),
    pubdate: toInt(view.pubdate),
    duration: toInt(view.duration),
    stat: view.stat ? {
      view: toInt(view.stat.view),
      like: toInt(view.stat.like),
      danmaku: toInt(view.stat.danmaku),
      favorite: toInt(view.stat.favorite),
      coin: toInt(view.stat.coin)
    } : null,
    total: items.length,
    items
  };
  if (view.rights && Number(view.rights.is_stein_gate) === 1) {
    source.note = '这是互动视频，只能下载开头的片段。';
  }
  const season = view.ugc_season;
  if (season && season.id && view.owner && view.owner.mid) {
    source.collection = {
      mid: String(view.owner.mid),
      seasonId: String(season.id),
      title: cleanText(season.title),
      count: toInt(season.ep_count)
    };
  }
  return source;
}

function episodeLabel(ep) {
  const index = cleanText(ep.title);
  const head = /^\d+(\.\d+)?$/.test(index) ? `第${index}话` : index;
  return [head, cleanText(ep.long_title)].filter(Boolean).join(' ');
}

function pgcSource(result, target) {
  const t = target || {};
  const eps = Array.isArray(result.episodes) ? result.episodes : [];
  const title = cleanText(result.season_title || result.title);
  const multi = eps.length > 1;
  const items = eps.map((ep, i) => ({
    id: `ep${ep.id}`,
    pgc: true,
    epId: toInt(ep.id),
    bvid: String(ep.bvid || ''),
    aid: toInt(ep.aid),
    cid: toInt(ep.cid),
    page: i + 1,
    part: episodeLabel(ep) || `第${i + 1}集`,
    title,
    duration: Math.round((Number(ep.duration) || 0) / 1000),
    cover: httpsUrl(ep.cover || result.cover),
    owner: cleanText(result.up_info && result.up_info.uname),
    pubdate: toInt(ep.pub_time),
    badge: cleanText((ep.badge_info && ep.badge_info.text) || ep.badge),
    multi,
    selected: t.epId ? String(ep.id) === String(t.epId) : true
  }));
  if (!items.some((it) => it.selected)) for (const it of items) it.selected = true;
  return {
    key: `season:${result.season_id}`,
    kind: 'bangumi',
    typeName: SEASON_TYPES[result.type] || '番剧',
    title,
    cover: httpsUrl(result.cover),
    owner: cleanText(result.up_info && result.up_info.uname),
    url: `${WEB}/bangumi/play/ss${result.season_id}`,
    desc: cleanText(result.evaluate).slice(0, 300),
    total: items.length,
    note: items.some((it) => it.badge)
      ? '带「会员」「付费」等标记的剧集需要当前登录的账号本身有观看权限才能下载。'
      : '',
    items
  };
}

/** 列表里的一个视频：分P数与 cid 往往未知，下载时再取 */
function listItem(v, index) {
  return {
    id: v.bvid ? String(v.bvid) : `av${toInt(v.aid)}`,
    bvid: String(v.bvid || ''),
    aid: toInt(v.aid),
    cid: toInt(v.cid),
    page: 1,
    part: '',
    title: cleanText(v.title) || '（无标题）',
    duration: parseClock(v.duration),
    cover: httpsUrl(v.cover),
    owner: cleanText(v.owner),
    pubdate: toInt(v.pubdate),
    pages: toInt(v.pages),
    index: index + 1,
    expand: true,
    badge: v.badge || '',
    unavailable: !!v.unavailable,
    selected: !v.unavailable
  };
}

// ---------------- 客户端 ----------------

class BiliClient {
  /**
   * @param {object} options
   *   http         底座 createHttp() 的实例（request / text / json / resolveRedirects）
   *   credentials  async () => ({ cookie, ua })，当前登录态；匿名时 cookie 为空
   *   apiBase      接口地址，默认 https://api.bilibili.com（测试时指向本机模拟服务）
   *   minGap       两次接口请求之间至少间隔的毫秒数，默认 250
   *   pageGap      列表翻页间隔，默认 500
   */
  constructor(options) {
    const o = options || {};
    if (!o.http) throw new Error('BiliClient 需要 http');
    this.http = o.http;
    this.credentials = typeof o.credentials === 'function' ? o.credentials : async () => ({ cookie: '', ua: '' });
    this.apiBase = String(o.apiBase || API_BASE).replace(/\/+$/, '');
    this.minGap = o.minGap === undefined ? 250 : Math.max(0, Number(o.minGap) || 0);
    this.pageGap = o.pageGap === undefined ? 500 : Math.max(0, Number(o.pageGap) || 0);
    this.now = o.now || Date.now;
    this.sleep = o.sleep || defaultSleep;
    this.wbi = null;
    this.buvid = null;
    this.buvidAt = 0;
    this.lastRequest = 0;
    this.gate = Promise.resolve();
    this.preferOwnUa = false;
    this.uaSettled = new Map();
    let apiHost = '';
    try { apiHost = new URL(this.apiBase).hostname; } catch (e) { apiHost = ''; }
    this.testHost = apiHost && !/(^|\.)bilibili\.com$/i.test(apiHost) ? apiHost : '';
    // 接口被指到本机模拟服务（自动化测试）时不走电视端接口，除非显式给了 tvBase
    this.tvBase = o.tvBase !== undefined
      ? String(o.tvBase || '').replace(/\/+$/, '')
      : (this.testHost ? '' : TV_BASE);
    this.webBase = o.webBase !== undefined
      ? String(o.webBase || '').replace(/\/+$/, '')
      : (this.testHost ? '' : WEB);
  }

  /** 只允许 B站图片 / 字幕域名（测试时加上模拟服务），页面传来的地址不能让主进程乱请求 */
  isAssetUrl(url) {
    try {
      const u = new URL(String(url || ''));
      if (this.testHost && u.hostname === this.testHost) return /^https?:$/.test(u.protocol);
      return u.protocol === 'https:' && IMAGE_HOST_RE.test(u.hostname);
    } catch (e) {
      return false;
    }
  }

  async throttle(signal) {
    const run = this.gate.then(async () => {
      const wait = this.lastRequest + this.minGap - this.now();
      if (wait > 0) await this.sleep(wait, signal);
      this.lastRequest = this.now();
    });
    this.gate = run.catch(() => {});
    return run;
  }

  async fetchJson(url, options) {
    const o = options || {};
    const cookieStr = String(o.cookie || '');
    const ua = o.ua || (this.preferOwnUa ? OWN_UA : undefined);
    const send = (reqUa) => this.http.request(url, {
      cookie: o.cookie || undefined,
      referer: o.referer || REFERER,
      ua: reqUa || undefined,
      signal: o.signal,
      responseType: 'text',
      timeout: o.timeout || 20000
    });
    let res = await send(ua);
    // 代理/海外出口偶发被 B站以 412 拦截（误判为异常浏览器请求）；
    // 对非匿名 /arc/search 接口按 10 分钟冷却单次切换自有 UA 重试，避免误伤限流。
    if (res.status === 412 && ua !== OWN_UA) {
      let host = '';
      let p = '';
      try {
        const u = new URL(url);
        host = u.hostname;
        p = u.pathname;
      } catch (e) { /* ignore */ }
      const kind = `${host}:${p}`;
      const now = this.now();
      const last = this.uaSettled.has(kind) ? this.uaSettled.get(kind) : -600000;
      const isAnonArcSearch = p.endsWith('/arc/search') && !/(?:^|;\s*)SESSDATA=/.test(cookieStr);
      if (!isAnonArcSearch && now - last >= 600000) {
        this.uaSettled.set(kind, now);
        res = await send(OWN_UA);
        if (res.status !== 412) {
          this.preferOwnUa = true;
        }
      }
    }
    if (res.status === 412) throw biliError(-412);
    if (!res.ok) {
      throw Object.assign(new Error(`B站接口返回 HTTP ${res.status}`), { code: 'HTTP_ERROR', status: res.status });
    }
    try {
      return JSON.parse(res.data);
    } catch (e) {
      throw Object.assign(new Error('B站接口返回了无法识别的内容'), { code: 'BAD_JSON' });
    }
  }

  /** 匿名请求也带上 buvid3，否则不少接口会触发风控 */
  async cookieHeader(userCookie, signal) {
    const base = String(userCookie || '').trim().replace(/;\s*$/, '');
    if (/(^|;\s*)buvid3=/.test(base)) return base;
    if (this.buvid === null || (!this.buvid && this.now() - this.buvidAt > 10 * 60 * 1000)) {
      this.buvidAt = this.now();
      try {
        const body = await this.fetchJson(`${this.apiBase}/x/frontend/finger/spi`, { signal });
        const d = body && body.data;
        this.buvid = d && d.b_3 ? `buvid3=${d.b_3}${d.b_4 ? `; buvid4=${d.b_4}` : ''}` : '';
      } catch (e) {
        if (e && e.code === 'ABORTED') throw e;
        this.buvid = '';
      }
    }
    return [base, this.buvid].filter(Boolean).join('; ');
  }

  async wbiKeys(signal) {
    if (this.wbi && this.now() - this.wbi.at < 30 * 60 * 1000) return [this.wbi.img, this.wbi.sub];
    const data = await this.get('/x/web-interface/nav', null, { allowCodes: [-101], signal });
    this.rememberWbi(data);
    if (!this.wbi) throw Object.assign(new Error('获取 B站签名参数失败'), { code: 'BILI_API' });
    return [this.wbi.img, this.wbi.sub];
  }

  rememberWbi(data) {
    const img = keyFromUrl(data && data.wbi_img && data.wbi_img.img_url);
    const sub = keyFromUrl(data && data.wbi_img && data.wbi_img.sub_url);
    if (img && sub) this.wbi = { img, sub, at: this.now() };
  }

  /**
   * GET 接口并检查 code。返回 data（番剧接口是 result）。
   * @param {object} [options] { wbi, referer, signal, allowCodes }
   */
  async get(apiPath, params, options) {
    const o = options || {};
    await this.throttle(o.signal);
    const cred = (await this.credentials()) || {};
    const query = o.wbi
      ? signWbi(params || {}, ...(await this.wbiKeys(o.signal)))
      : queryString(params);
    const cookie = await this.cookieHeader(cred.cookie, o.signal);
    const body = await this.fetchJson(`${this.apiBase}${apiPath}${query ? `?${query}` : ''}`, {
      cookie,
      ua: cred.ua,
      referer: o.referer,
      signal: o.signal
    });
    const code = Number(body && body.code);
    if (code !== 0 && !(o.allowCodes || []).includes(code)) throw biliError(code, body && body.message);
    if (body.data !== undefined && body.data !== null) return body.data;
    return body.result !== undefined ? body.result : null;
  }

  // ---------- 登录态 ----------

  /** 当前登录态对应的用户；可传入 cookie 取代 credentials（插件内登录检查用） */
  async nav(options) {
    const o = options || {};
    let data;
    if (o.cookie !== undefined) {
      await this.throttle(o.signal);
      const body = await this.fetchJson(`${this.apiBase}/x/web-interface/nav`, {
        cookie: await this.cookieHeader(o.cookie, o.signal),
        signal: o.signal
      });
      const code = Number(body && body.code);
      if (code !== 0 && code !== -101) throw biliError(code, body && body.message);
      data = body.data;
    } else {
      data = await this.get('/x/web-interface/nav', null, { allowCodes: [-101], signal: o.signal });
    }
    this.rememberWbi(data);
    const d = data || {};
    const vip = Number(d.vipStatus) === 1 || Number(d.vip && d.vip.status) === 1;
    return {
      loggedIn: !!d.isLogin,
      name: d.isLogin ? cleanText(d.uname) : '',
      mid: toInt(d.mid),
      vip: !!d.isLogin && vip,
      vipLabel: d.isLogin && vip ? cleanText((d.vip_label && d.vip_label.text) || '大会员') : ''
    };
  }

  // ---------- 视频 ----------

  view(target, signal) {
    const params = target.bvid ? { bvid: target.bvid } : { aid: target.aid };
    return this.get('/x/web-interface/view', params, {
      signal,
      referer: `${WEB}/video/${target.bvid || `av${target.aid}`}`
    });
  }

  async playurl(item, signal) {
    if (item.pgc) {
      return this.get('/pgc/player/web/playurl', {
        ep_id: item.epId, cid: item.cid, qn: 127, fnval: 4048, fnver: 0, fourk: 1
      }, { signal, referer: `${WEB}/bangumi/play/ep${item.epId}` });
    }
    const idParams = {
      bvid: item.bvid || undefined,
      avid: item.bvid ? undefined : item.aid,
      cid: item.cid
    };
    const referer = `${WEB}/video/${item.bvid || `av${item.aid}`}`;
    const cred = (await this.credentials()) || {};
    const loggedIn = /(?:^|;\s*)SESSDATA=/.test(String(cred.cookie || ''));
    const dashParams = Object.assign({}, idParams, {
      qn: 127,
      fnval: 4048,
      fnver: 0,
      fourk: 1
    }, loggedIn ? {} : { try_look: 1 });

    const wbiWasCached = !!this.wbi;
    let primary = null;
    let primaryErr = null;
    try {
      primary = await this.get('/x/player/wbi/playurl', dashParams, { wbi: true, signal, referer });
      if (hasPlayableStream(primary)) return primary;
    } catch (err) {
      if (err && err.code === 'ABORTED') throw err;
      // 明确的稿件不存在 / 无权查看 / 付费限制直接抛出，不做无效兜底
      if (err && [-404, 62002, 62004, 62012, 87007, 87008, -10403].includes(err.biliCode)) throw err;
      primaryErr = err;
    }

    // 兜底 1：若 WBI 签名密钥来自旧缓存，清空后刷新一次再试
    if (wbiWasCached) {
      this.wbi = null;
      try {
        const retried = await this.get('/x/player/wbi/playurl', dashParams, { wbi: true, signal, referer });
        if (hasPlayableStream(retried)) return retried;
        if (!primary) primary = retried;
      } catch (err) {
        if (err && err.code === 'ABORTED') throw err;
      }
    }

    // 兜底 2：非 WBI 播放接口（DASH）
    try {
      const legacyDash = await this.get('/x/player/playurl', dashParams, { signal, referer });
      if (hasPlayableStream(legacyDash)) return legacyDash;
    } catch (err) {
      if (err && err.code === 'ABORTED') throw err;
    }

    // 兜底 3：HTML5 整段 MP4（durl，访客无登录场景下通常可拿到 720P）
    try {
      const html5 = await this.get('/x/player/playurl', Object.assign({}, idParams, {
        qn: 80,
        fnval: 1,
        fnver: 0,
        platform: 'html5',
        high_quality: 1
      }), { signal, referer });
      if (hasPlayableStream(html5)) return html5;
    } catch (err) {
      if (err && err.code === 'ABORTED') throw err;
    }

    // 兜底 4：视频网页内嵌 window.__playinfo__
    if (this.webBase && (item.bvid || item.aid)) {
      try {
        await this.throttle(signal);
        const page = Number(item.page) > 1 ? `?p=${Math.floor(Number(item.page))}` : '';
        const pageUrl = `${this.webBase}/video/${item.bvid || `av${item.aid}`}${page}`;
        const cookie = await this.cookieHeader(cred.cookie, signal);
        const res = await this.http.request(pageUrl, {
          cookie,
          ua: cred.ua,
          referer: REFERER,
          signal,
          responseType: 'text',
          timeout: 20000
        });
        if (res && res.ok) {
          const info = extractHtmlPlayinfo(res.data);
          if (hasPlayableStream(info)) return info;
        }
      } catch (err) {
        if (err && err.code === 'ABORTED') throw err;
      }
    }

    if (primary !== null) return primary;
    throw primaryErr;
  }

  /**
   * 电视端播放地址。结构和网页端基本一致（dash / durl），但番剧接口是平铺返回的，
   * 视频接口把结果放在 data 里。
   */
  async tvGet(apiPath, params, options) {
    if (!this.tvBase) throw Object.assign(new Error('电视端接口不可用'), { code: 'TV_UNAVAILABLE' });
    const o = options || {};
    await this.throttle(o.signal);
    const cred = (await this.credentials()) || {};
    const query = signTv(Object.assign({
      appkey: TV_APPKEY,
      build: 106500,
      device: 'android',
      fnval: 4048,
      fnver: 0,
      fourk: 1,
      mid: 0,
      mobi_app: 'android_tv_yst',
      platform: 'android',
      ts: Math.round(this.now() / 1000)
    }, params));
    const body = await this.fetchJson(`${this.tvBase}${apiPath}?${query}`, {
      cookie: await this.cookieHeader(cred.cookie, o.signal),
      ua: cred.ua,
      referer: o.referer,
      signal: o.signal
    });
    const code = Number(body && body.code);
    if (code !== 0) throw biliError(code, body && body.message);
    return body;
  }

  /** 无水印流：走云视听（TV 端）接口；调用方取不到流时自己回落到 playurl() */
  async tvPlayurl(item, signal) {
    if (item.pgc) {
      return this.tvGet('/pgc/player/api/playurltv', {
        ep_id: item.epId, cid: item.cid, qn: 127
      }, { signal, referer: `${WEB}/bangumi/play/ep${item.epId}` });
    }
    if (!item.aid) throw Object.assign(new Error('电视端接口需要 av 号'), { code: 'TV_UNAVAILABLE' });
    const body = await this.tvGet('/x/tv/playurl', {
      object_id: item.aid, cid: item.cid, playurl_type: 1, qn: 127
    }, { signal, referer: `${WEB}/video/${item.bvid || `av${item.aid}`}` });
    return body.data && typeof body.data === 'object' ? body.data : body;
  }

  async subtitles(item, signal) {
    const data = await this.get('/x/player/wbi/v2', {
      bvid: item.bvid || undefined,
      aid: item.bvid ? undefined : item.aid,
      cid: item.cid
    }, { wbi: true, signal, referer: `${WEB}/video/${item.bvid || `av${item.aid}`}` });
    const list = (data && data.subtitle && Array.isArray(data.subtitle.subtitles)) ? data.subtitle.subtitles : [];
    return list
      .map((s) => ({ lan: String(s.lan || 'sub').replace(/[^\w-]/g, ''), name: cleanText(s.lan_doc), url: httpsUrl(s.subtitle_url) }))
      .filter((s) => s.url && this.isAssetUrl(s.url));
  }

  async subtitleBody(url, signal) {
    if (!this.isAssetUrl(url)) throw invalid('字幕地址不是 B站的域名');
    await this.throttle(signal);
    return this.fetchJson(url, { signal });
  }

  async danmakuXml(cid, signal) {
    await this.throttle(signal);
    const cred = (await this.credentials()) || {};
    const res = await this.http.request(`${this.apiBase}/x/v1/dm/list.so?oid=${toInt(cid)}`, {
      cookie: await this.cookieHeader(cred.cookie, signal),
      referer: REFERER,
      signal,
      responseType: 'text',
      timeout: 30000
    });
    if (!res.ok) throw Object.assign(new Error(`弹幕接口返回 HTTP ${res.status}`), { code: 'HTTP_ERROR' });
    const xml = String(res.data || '');
    if (!/<i>|<i\s|<d\s/.test(xml)) throw Object.assign(new Error('弹幕内容无法识别'), { code: 'BAD_DANMAKU' });
    return xml;
  }

  // ---------- 列表 ----------

  async collectPages(fetchPage, options) {
    const o = options || {};
    const max = Math.max(1, toInt(o.maxItems) || 300);
    const items = [];
    let total = 0;
    let truncated = false;
    for (let page = 1; page <= 200; page++) {
      if (page > 1) await this.sleep(this.pageGap, o.signal);
      const r = await fetchPage(page);
      total = r.total || total;
      for (const it of r.items) items.push(it);
      if (typeof o.onProgress === 'function') o.onProgress({ loaded: items.length, total });
      if (items.length >= max) {
        truncated = items.length > max || !!r.hasMore;
        break;
      }
      if (!r.items.length || !r.hasMore) break;
    }
    return {
      items: items.slice(0, max).map((v, i) => listItem(v, i)),
      total: Math.max(total, Math.min(items.length, max)),
      truncated
    };
  }

  async space(mid, options) {
    let name = '';
    let face = '';
    try {
      const card = await this.get('/x/web-interface/card', { mid }, { signal: options && options.signal });
      name = cleanText(card && card.card && card.card.name);
      face = httpsUrl(card && card.card && card.card.face);
    } catch (e) {
      if (e && e.code === 'ABORTED') throw e;
    }
    const ps = 40;
    let list;
    try {
      list = await this.collectPages(async (pn) => {
        const data = await this.get('/x/space/wbi/arc/search', Object.assign({
          mid, ps, pn, order: 'pubdate', platform: 'web', web_location: 1550101, order_avoided: 'true'
        }, DM_PARAMS), { wbi: true, signal: options && options.signal, referer: `https://space.bilibili.com/${mid}/video` });
        const vlist = (data && data.list && Array.isArray(data.list.vlist)) ? data.list.vlist : [];
        const count = toInt(data && data.page && data.page.count);
        if (!name && vlist[0]) name = cleanText(vlist[0].author);
        return {
          items: vlist.map((v) => ({
            bvid: v.bvid, aid: v.aid, title: v.title, cover: v.pic, duration: v.length, owner: v.author, pubdate: v.created
          })),
          total: count,
          hasMore: pn * ps < count
        };
      }, options);
    } catch (e) {
      if (e && (e.biliCode === -352 || e.biliCode === -412)) {
        throw Object.assign(invalid('B站风控拦截了 UP主投稿列表：未登录时基本都会被拦截，请在「账号」里选择已登录的 B站账号再试；已登录仍被拦截就过几分钟再试，或改用合集、系列、收藏夹或视频链接'), { biliCode: e.biliCode });
      }
      throw e;
    }
    return Object.assign({
      key: `space:${mid}`,
      kind: 'list',
      typeName: 'UP主投稿',
      title: `${name || `UP主 ${mid}`} 的投稿`,
      folder: `${name || mid}-投稿`,
      cover: face,
      owner: name,
      url: `https://space.bilibili.com/${mid}/video`
    }, list);
  }

  async favorites(mediaId, options) {
    let info = null;
    const ps = 20;
    const list = await this.collectPages(async (pn) => {
      const data = await this.get('/x/v3/fav/resource/list', {
        media_id: mediaId, pn, ps, keyword: '', order: 'mtime', type: 0, tid: 0, platform: 'web'
      }, { signal: options && options.signal, referer: `${WEB}/` });
      if (!info && data && data.info) info = data.info;
      const medias = (data && Array.isArray(data.medias)) ? data.medias : [];
      return {
        items: medias.filter((m) => Number(m.type) === 2).map((m) => {
          const gone = m.title === '已失效视频' || Number(m.attr) === 9 || Number(m.attr) === 1;
          return {
            bvid: m.bvid || m.bv_id,
            aid: m.id,
            cid: m.ugc && m.ugc.first_cid,
            title: m.title,
            cover: m.cover,
            duration: m.duration,
            owner: m.upper && m.upper.name,
            pubdate: m.pubtime,
            pages: m.page,
            badge: gone ? '已失效' : '',
            unavailable: gone
          };
        }),
        total: toInt(info && info.media_count),
        hasMore: !!(data && data.has_more)
      };
    }, options);
    const title = cleanText(info && info.title) || `收藏夹 ${mediaId}`;
    return Object.assign({
      key: `fav:${mediaId}`,
      kind: 'list',
      typeName: '收藏夹',
      title,
      folder: title,
      cover: httpsUrl(info && info.cover),
      owner: cleanText(info && info.upper && info.upper.name),
      url: `https://www.bilibili.com/medialist/detail/ml${mediaId}`
    }, list);
  }

  async collection(mid, seasonId, options) {
    let meta = null;
    const ps = 30;
    const list = await this.collectPages(async (pn) => {
      const data = await this.get('/x/polymer/web-space/seasons_archives_list', {
        mid, season_id: seasonId, sort_reverse: 'false', page_num: pn, page_size: ps
      }, { signal: options && options.signal, referer: `https://space.bilibili.com/${mid}` });
      if (!meta && data && data.meta) meta = data.meta;
      const archives = (data && Array.isArray(data.archives)) ? data.archives : [];
      const total = toInt(data && data.page && data.page.total) || toInt(meta && meta.total);
      return {
        items: archives.map((a) => ({ bvid: a.bvid, aid: a.aid, title: a.title, cover: a.pic, duration: a.duration, pubdate: a.pubdate })),
        total,
        hasMore: pn * ps < total
      };
    }, options);
    const title = cleanText(meta && meta.name) || `合集 ${seasonId}`;
    return Object.assign({
      key: `collection:${seasonId}`,
      kind: 'list',
      typeName: '合集',
      title,
      folder: title,
      cover: httpsUrl(meta && meta.cover),
      owner: '',
      url: `https://space.bilibili.com/${mid}/lists/${seasonId}?type=season`
    }, list);
  }

  async series(mid, seriesId, options) {
    let name = '';
    try {
      const data = await this.get('/x/series/series', { series_id: seriesId }, { signal: options && options.signal });
      name = cleanText(data && data.meta && data.meta.name);
    } catch (e) {
      if (e && e.code === 'ABORTED') throw e;
    }
    const ps = 30;
    const list = await this.collectPages(async (pn) => {
      const data = await this.get('/x/series/archives', {
        mid, series_id: seriesId, only_normal: 'true', sort: 'desc', pn, ps
      }, { signal: options && options.signal, referer: `https://space.bilibili.com/${mid}` });
      const archives = (data && Array.isArray(data.archives)) ? data.archives : [];
      const total = toInt(data && data.page && data.page.total);
      return {
        items: archives.map((a) => ({ bvid: a.bvid, aid: a.aid, title: a.title, cover: a.pic, duration: a.duration, pubdate: a.pubdate })),
        total,
        hasMore: pn * ps < total
      };
    }, options);
    const title = name || `视频列表 ${seriesId}`;
    return Object.assign({
      key: `series:${seriesId}`,
      kind: 'list',
      typeName: '视频列表',
      title,
      folder: title,
      cover: '',
      owner: '',
      url: `https://space.bilibili.com/${mid}/lists/${seriesId}?type=series`
    }, list);
  }

  async watchLater(options) {
    const data = await this.get('/x/v2/history/toview', null, { signal: options && options.signal });
    const all = (data && Array.isArray(data.list)) ? data.list : [];
    const max = Math.max(1, toInt(options && options.maxItems) || 300);
    const items = all.slice(0, max).map((v, i) => listItem({
      bvid: v.bvid, aid: v.aid, cid: v.cid, title: v.title, cover: v.pic, duration: v.duration,
      owner: v.owner && v.owner.name, pubdate: v.pubdate, pages: v.videos
    }, i));
    return {
      key: 'watchlater',
      kind: 'list',
      typeName: '稍后再看',
      title: '稍后再看',
      folder: '稍后再看',
      cover: '',
      owner: '',
      url: `${WEB}/watchlater/`,
      total: all.length,
      truncated: all.length > max,
      items
    };
  }

  // ---------- 统一入口 ----------

  /**
   * 把 parseInput 得到的一个目标解析成「来源」：{ key, kind, title, cover, owner, url, items[] … }
   * @param {object} [options] { maxItems, signal, onProgress }
   */
  async resolve(target, options) {
    const o = options || {};
    switch (target.type) {
      case 'short': {
        const finalUrl = await this.http.resolveRedirects(target.url, { signal: o.signal, timeout: 15000 });
        const next = parseUrl(finalUrl);
        if (!next || next.type === 'short') throw invalid('短链接没有跳转到可解析的 B站内容');
        return this.resolve(Object.assign(next, { input: target.input }), o);
      }
      case 'video': {
        const view = await this.view(target, o.signal);
        const redirect = String((view && view.redirect_url) || '').match(/\/bangumi\/play\/ep(\d+)/);
        if (redirect) return this.resolve({ type: 'episode', epId: redirect[1], input: target.input }, o);
        return videoSource(view, target);
      }
      case 'episode':
      case 'season': {
        const params = target.type === 'episode' ? { ep_id: target.epId } : { season_id: target.seasonId };
        const result = await this.get('/pgc/view/web/season', params, { signal: o.signal });
        if (!result || !Array.isArray(result.episodes)) throw invalid('没有找到这部剧的剧集列表');
        return pgcSource(result, target);
      }
      case 'media': {
        const data = await this.get('/pgc/review/user', { media_id: target.mediaId }, { signal: o.signal });
        const seasonId = data && data.media && data.media.season_id;
        if (!seasonId) throw invalid('没有找到这个影视条目对应的剧集');
        return this.resolve({ type: 'season', seasonId: String(seasonId), input: target.input }, o);
      }
      case 'space': return this.space(target.mid, o);
      case 'fav': return this.favorites(target.mediaId, o);
      case 'collection': return this.collection(target.mid, target.seasonId, o);
      case 'series': return this.series(target.mid, target.seriesId, o);
      case 'watchlater': return this.watchLater(o);
      case 'unsupported': throw invalid(target.reason || '暂不支持这类链接');
      default: throw invalid('无法识别的链接');
    }
  }

  /** 列表里的视频在下载前展开成分P */
  async expand(item, signal) {
    const view = await this.view(item, signal);
    const redirect = String((view && view.redirect_url) || '').match(/\/bangumi\/play\/ep(\d+)/);
    if (redirect) {
      const source = await this.resolve({ type: 'episode', epId: redirect[1] }, { signal });
      return { source, items: source.items.filter((it) => it.selected) };
    }
    const source = videoSource(view, {});
    return { source, items: source.items };
  }
}

module.exports = {
  API_BASE,
  TV_BASE,
  TV_APPKEY,
  TV_APPSEC,
  REFERER,
  BV_RE,
  SEASON_TYPES,
  CODE_MESSAGES,
  BiliClient,
  md5,
  mixinKey,
  signWbi,
  signTv,
  queryString,
  keyFromUrl,
  httpsUrl,
  cleanText,
  parseClock,
  idTarget,
  parseUrl,
  parseInput,
  targetKey,
  videoSource,
  pgcSource,
  listItem,
  biliError,
  hasPlayableStream,
  extractHtmlPlayinfo
};
