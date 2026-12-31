/**
 * 下载流程：取播放地址 → 通过客户端下载中心下载音视频流 → ffmpeg 合并 → 封面 / 弹幕 / 字幕。
 *
 * 依赖都从外面传进来：app（底座 PluginApp：downloadAll / downloadFile / media / requireTools / downloadDir）、
 * client（BiliClient）、util（底座 util：sanitizeFilename / uniquePath）。测试里可以换成假的。
 */

'use strict';

const fs = require('fs');
const path = require('path');
const naming = require('./naming');
const streams = require('./streams');
const subtitle = require('./subtitle');
const danmaku = require('./danmaku');

const MEDIA_REFERER = 'https://www.bilibili.com/';
// 电视端（云视听）的 CDN 只认电视端 UA：带网页 Referer 或是浏览器 UA 一律 403
const TV_UA = 'Mozilla/5.0 BiliDroid/6.12.0 (bbcallen@gmail.com) os/android model/MIBOX4K mobi_app/android_tv_yst build/106500';
const BV_EXACT = /^BV1[0-9A-Za-z]{9}$/;

function toInt(value, max) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n) || n <= 0) return 0;
  return max ? Math.min(n, max) : n;
}

function text(value, max) {
  return typeof value === 'string' ? value.slice(0, max || 200) : '';
}

function invalid(message) {
  return Object.assign(new Error(message), { code: 'INVALID' });
}

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 下载中间文件的命名；客户端遇到重名会加「 (1)」，所以统一用正则认 */
function tempMatcher(stem) {
  const s = escapeRe(stem);
  const dup = '(?: \\(\\d+\\))?';
  return new RegExp(
    `^${s}${dup}\\.(?:video|audio)\\.m4s$`
    + `|^${s}${dup}\\.part\\d+\\.(?:mp4|flv|m4s)$`
    + `|^${s}${dup}\\.concat\\.txt$`, 'i'
  );
}

/**
 * 删临时文件：Windows 上刚下载完的文件偶尔还被下载中心占用（EBUSY / EPERM），
 * 单次删除失败就会把 .m4s 留在下载目录里，所以重试几次。
 */
async function removeQuiet(file) {
  if (!file) return true;
  for (let i = 0; i < 4; i++) {
    try {
      await fs.promises.rm(file, { force: true });
      return true;
    } catch (e) {
      await new Promise((r) => setTimeout(r, 60 * (i + 1)));
    }
  }
  return false;
}

/**
 * 清掉一个分P 的下载中间文件：显式记录过的路径 + 目录里符合临时命名的残留。
 * 下载失败、换备用地址重试、换源重下都可能留下上一轮的 .m4s，只删返回值里的路径删不干净。
 */
async function cleanupTemp(dir, stem, list, sweep) {
  const files = new Set((list || []).filter(Boolean));
  if (sweep) {
    try {
      const re = tempMatcher(stem);
      for (const name of await fs.promises.readdir(dir)) {
        if (re.test(name)) files.add(path.join(dir, name));
      }
    } catch (e) { /* 目录读不到就不用扫了 */ }
  }
  await Promise.all(Array.from(files).map((f) => removeQuiet(f)));
}

/**
 * 清理下载失败后留下的空目录，最多回退到 stopAt 之前（绝不删下载根目录本身，也不碰非空目录）。
 */
async function removeEmptyDirs(dir, stopAt) {
  const root = path.resolve(String(stopAt || ''));
  let cur = path.resolve(String(dir || ''));
  const rootCmp = process.platform === 'win32' ? root.toLowerCase() : root;
  const prefix = rootCmp.endsWith(path.sep) ? rootCmp : `${rootCmp}${path.sep}`;
  while (root && cur) {
    const curCmp = process.platform === 'win32' ? cur.toLowerCase() : cur;
    if (curCmp === rootCmp || !curCmp.startsWith(prefix)) break;
    try {
      const entries = await fs.promises.readdir(cur);
      if (entries.length > 0) break;
      await fs.promises.rmdir(cur);
    } catch (e) {
      break;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
}

function moveFileSync(src, dest) {
  try {
    fs.renameSync(src, dest);
  } catch (err) {
    if (err && err.code === 'EXDEV') {
      fs.copyFileSync(src, dest);
      fs.unlinkSync(src);
      return;
    }
    throw err;
  }
}

async function removeDirQuiet(dir) {
  if (!dir) return true;
  for (let i = 0; i < 4; i++) {
    try {
      await fs.promises.rm(dir, { recursive: true, force: true });
      return true;
    } catch (e) {
      await new Promise((r) => setTimeout(r, 60 * (i + 1)));
    }
  }
  return false;
}

/**
 * 自底向上清理下载目录下的空子文件夹（不创建目录、绝不删根目录、不碰非空目录）。
 */
async function removeEmptySubdirs(rootDir, maxDepth = 4) {
  const root = path.resolve(String(rootDir || ''));
  if (!root) return 0;
  try {
    const st = await fs.promises.stat(root);
    if (!st.isDirectory()) return 0;
  } catch (e) {
    return 0;
  }
  let removed = 0;
  const walk = async (dir, depth) => {
    if (depth > maxDepth) return false;
    let entries;
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch (e) {
      return false;
    }
    let hasRemaining = false;
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        const childRemoved = await walk(full, depth + 1);
        if (!childRemoved) hasRemaining = true;
      } else {
        hasRemaining = true;
      }
    }
    if (!hasRemaining && depth > 0) {
      try {
        await fs.promises.rmdir(dir);
        removed += 1;
        return true;
      } catch (e) {
        return false;
      }
    }
    return false;
  };
  await walk(root, 0);
  return removed;
}

function fileSize(file) {
  try { return fs.statSync(file).size; } catch (e) { return 0; }
}

const DONE_FILE = 'done.json';
// 底座历史记录最多留 historyMax 条（本插件是 1000），1280 集的番剧会把最早那批挤出去，
// 「已下载」就认不出来了。这里再存一份只记 key → 文件路径的索引，专门给重复下载判断用。
const DONE_MAX = 5000;

/**
 * 已下载索引。写入合并成 1 秒一次（1280 集逐条写盘太频繁）；
 * 查询时顺手把文件已经被删掉的条目清掉。
 */
function createDoneIndex(app) {
  const file = app && app.dataDir ? path.join(app.dataDir, DONE_FILE) : '';
  let map = null;
  let dirty = false;
  let timer = null;

  const load = () => {
    if (map) return map;
    map = new Map();
    if (!file) return map;
    try {
      const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
      const items = Array.isArray(doc && doc.items) ? doc.items : [];
      for (const it of items) {
        if (!it || typeof it.key !== 'string' || typeof it.path !== 'string' || !it.path) continue;
        map.set(it.key, it.path);
      }
    } catch (e) { /* 第一次用或文件损坏：当空索引，下次写入时重建 */ }
    return map;
  };

  const save = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    if (!file || !dirty) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      let items = Array.from(load(), ([key, p]) => ({ key, path: p }));
      if (items.length > DONE_MAX) items = items.slice(items.length - DONE_MAX);
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ items }), 'utf8');
      fs.renameSync(tmp, file);
      dirty = false;
    } catch (e) { /* 写不进去不影响下载，下次再试 */ }
  };

  const later = () => {
    dirty = true;
    if (timer) return;
    timer = setTimeout(save, 1000);
    if (timer.unref) timer.unref();
  };

  return {
    /** 记一条；同一个 key 只留最新的一版（移到末尾） */
    remember(key, filePath) {
      if (!key || !filePath) return;
      const m = load();
      m.delete(String(key));
      m.set(String(key), String(filePath));
      for (const k of m.keys()) {
        if (m.size <= DONE_MAX) break;
        m.delete(k);
      }
      later();
    },
    /** 从索引里挑出这些 key 里文件还在的，顺手清掉文件已删除的条目 */
    existing(keys) {
      const out = new Map();
      const m = load();
      let removed = false;
      for (const key of keys || []) {
        const p = m.get(key);
        if (!p) continue;
        if (fs.existsSync(p)) out.set(key, p);
        else {
          m.delete(key);
          removed = true;
        }
      }
      if (removed) later();
      return out;
    },
    /** 文件被改名（整理文件名）后，把索引里的旧路径换成新路径 */
    migrate(from, to) {
      if (!from || !to || from === to) return;
      const m = load();
      let hit = false;
      for (const [key, p] of m) {
        if (p === from) {
          m.set(key, String(to));
          hit = true;
        }
      }
      if (hit) later();
    },
    flush: save,
    size: () => load().size
  };
}

function bytesText(n) {
  const v = Math.max(0, Number(n) || 0);
  if (v >= 1024 * 1024 * 1024) return `${(v / 1073741824).toFixed(2)} GB`;
  if (v >= 1024 * 1024) return `${(v / 1048576).toFixed(1)} MB`;
  if (v >= 1024) return `${Math.round(v / 1024)} KB`;
  return `${Math.round(v)} B`;
}

/** 用码率 × 时长估算一个流的大小：有的 CDN 不给 Content-Length，靠它算进度 */
function estimateSize(stream, duration) {
  const bps = Number(stream && stream.bandwidth) || 0;
  const secs = Number(duration) || 0;
  return bps > 0 && secs > 0 ? Math.round((bps * secs) / 8) : 0;
}

/** 设置 → 本次下载用的偏好（任务开始时定下来，中途改设置不影响已排队的任务） */
function prefsFrom(settings) {
  const s = settings || {};
  return {
    qn: Number(s.quality) || 80,
    codec: ['avc', 'hevc', 'av1'].includes(s.codec) ? s.codec : 'avc',
    audio: Number(s.audioQuality) || 30280,
    mode: s.mode === 'audio' ? 'audio' : 'video',
    container: s.container === 'mkv' ? 'mkv' : 'mp4',
    nameTemplate: String(s.nameTemplate || '').trim() || '{title}',
    pageTemplate: String(s.pageTemplate || '').trim() || 'P{page} {part}',
    saveCover: !!s.saveCover,
    saveDanmaku: !!s.saveDanmaku,
    danmakuFormat: ['xml', 'ass', 'both'].includes(s.danmakuFormat) ? s.danmakuFormat : 'xml',
    danmakuArea: danmaku.clampArea(s.danmakuArea),
    burnDanmaku: !!s.burnDanmaku,
    danmakuFps: Number(s.danmakuFps) === 120 ? 120 : 60,
    danmakuKeepOriginal: s.danmakuKeepOriginal !== false,
    saveSubtitle: !!s.saveSubtitle,
    subtitleFormat: subtitle.FORMATS.includes(s.subtitleFormat) ? s.subtitleFormat : 'srt',
    allPages: s.allPages !== false,
    listSubdir: s.listSubdir !== false,
    // 集数 / 分P 序号补到几位：按这一批的条数算，让文件在资源管理器里按顺序排（0 = 不补）
    numberPad: Math.min(6, Math.max(0, Number(s.numberPad) || 0))
  };
}

/** 重复下载判断用的键：同一个分P 同一种模式（视频 / 音频）算一份 */
function historyKey(item, mode) {
  const id = item.pgc ? `ep${item.epId}` : (item.bvid || `av${item.aid}`);
  return `bili:${id}:p${item.pgc ? 1 : (item.page || 1)}:${mode === 'audio' ? 'audio' : 'video'}`;
}

function itemTitle(item) {
  if (item.pgc) return item.multi ? `${item.title} · ${item.part}` : item.title;
  if (item.multi && !item.expand) return `${item.title} · P${item.page} ${item.part}`.trim();
  return item.title;
}

function itemUrl(item) {
  if (item.pgc) return `https://www.bilibili.com/bangumi/play/ep${item.epId}`;
  const id = item.bvid || `av${item.aid}`;
  return `https://www.bilibili.com/video/${id}${item.page > 1 ? `?p=${item.page}` : ''}`;
}

function createDownloader(deps) {
  const { app, client, util } = deps;
  const ua = deps.ua || '';
  /** 正在下载的 目录+文件名：同名并发时别把别人正在写的分片当成残留清掉 */
  const active = new Map();
  /** 正在下载的目录：有并发任务共享目录时不提前删空目录 */
  const activeDirs = new Map();
  const sanitize = (name, fallback) => util.sanitizeFilename(name, fallback || 'video');
  // 取播放地址由外面决定（可以在网页接口前先试无水印的电视端接口）；返回 { play, source }
  const getPlay = typeof deps.playurl === 'function'
    ? deps.playurl
    : async (unit, signal) => ({ play: await client.playurl(unit, signal), source: 'web' });

  /** 下载流用的请求头：电视端的流不认网页 Referer，必须用电视端 UA 且不带 Referer */
  function mediaHeaders(source) {
    if (source === 'tv') return { 'User-Agent': TV_UA };
    const h = { Referer: MEDIA_REFERER };
    if (ua) h['User-Agent'] = ua;
    return h;
  }

  /**
   * 下载一组分片，自己汇总进度。
   *
   * 客户端下载中心只有拿到服务端 Content-Length 时才知道总大小；B站的 PCDN（mcdn）等节点
   * 用分块传输、不给长度，这时下载中心报 total = 0，套件的 downloadAll 会因为「有一个分片
   * 不知道总大小」把进度一直压成 0%——表现就是有网速、进度不动。这里改用已知的码率和时长
   * 估算总大小（真实长度到了就用真实的），进度只增不减。
   */
  async function downloadTogether(job, specs, options) {
    const o = options || {};
    const from = Number(o.from) || 0;
    const to = o.to === undefined ? 100 : Number(o.to);
    const baseText = o.text || (specs.length > 1 ? `下载中（${specs.length} 个文件）` : '下载中');
    const state = specs.map((s) => ({ received: 0, total: Number(s.estimate) || 0, speed: 0 }));
    const ids = [];
    /** 下载中心给每个任务写的 .<id>.part：下载失败时它不会自己删，记下来事后清掉 */
    const parts = [];
    let percent = from;
    const report = () => {
      const received = state.reduce((s, x) => s + x.received, 0);
      const total = state.reduce((s, x) => s + (x.total || 0), 0);
      const speed = state.reduce((s, x) => s + x.speed, 0);
      if (total > 0) percent = Math.max(percent, from + (to - from) * Math.min(1, received / total));
      // 连估算都没有（码率缺失）：按已下载字节缓慢推进，别让进度条一直卡在起点
      else if (received > 0) percent = Math.max(percent, from + (to - from) * 0.9 * (1 - Math.exp(-received / (50 * 1024 * 1024))));
      job.update({
        percent,
        received,
        total,
        speed,
        text: total > 0 ? baseText : `${baseText} · 已下载 ${bytesText(received)}`
      });
    };
    try {
      const paths = await Promise.all(specs.map((spec, i) => app.downloadFile({
        url: spec.url, filename: spec.filename, dir: spec.dir, headers: spec.headers
      }, {
        onStart: (id) => {
          ids.push(id);
          parts.push({ id: String(id), dir: spec.dir });
          if (job.downloadIds) job.downloadIds.add(id);
          if (job.signal && job.signal.aborted) app.cancelDownload(id);
        },
        onProgress: (task) => {
          const t = state[i];
          const received = Number(task && task.received);
          if (Number.isFinite(received) && received >= 0) t.received = received;
          const total = Number(task && task.total);
          if (Number.isFinite(total) && total > 0) t.total = total;
          t.speed = Number(task && task.speed) || 0;
          report();
        }
      }).then((r) => r.path)));
      job.update({ percent: Math.max(percent, to) });
      return paths;
    } catch (err) {
      // 等待 cancelDownload 完成后再退出，确保宿主下载中心立刻将失败任务标记为 cancelled 并从持久化队列移除，
      // 防止下次启动客户端时下载中心恢复旧失败任务并反复创建空文件夹（反馈 #344）
      await Promise.all(ids.map((id) => (
        typeof app.cancelDownload === 'function'
          ? Promise.resolve(app.cancelDownload(id)).catch(() => {})
          : Promise.resolve()
      )));
      // 下载中心失败时不会删自己的 .part，这里顺手清掉，免得下载目录里多出看不见的垃圾文件
      await Promise.all(parts.map((p) => removeQuiet(path.join(p.dir, `.${p.id}.part`))));
      throw err;
    }
  }

  /** 按优先级尝试各个地址；主地址下载失败时换备用地址再试（最多 3 个不同节点） */
  async function downloadParts(job, specs, options) {
    const attempts = Math.max(...specs.map((s) => Math.min(3, s.urls.length)));
    let lastError = null;
    for (let attempt = 0; attempt < Math.max(1, attempts); attempt++) {
      job.throwIfCanceled();
      const parts = specs.map((s) => ({
        url: s.urls[Math.min(attempt, s.urls.length - 1)],
        filename: s.filename,
        dir: s.dir,
        headers: s.headers || mediaHeaders(),
        estimate: Number(s.estimate) || 0
      }));
      try {
        if (typeof app.downloadFile === 'function') return await downloadTogether(job, parts, options);
        return await app.downloadAll(job, parts, options);
      } catch (err) {
        if (err && err.code === 'ABORTED') throw err;
        lastError = err;
      }
    }
    throw lastError;
  }

  /** 页面传来的条目只保留已知字段并校验；下载地址一律由主进程重新向接口要，不信任页面 */
  function sanitizeItem(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const bvid = typeof raw.bvid === 'string' && BV_EXACT.test(raw.bvid) ? raw.bvid : '';
    const aid = toInt(raw.aid);
    const cid = toInt(raw.cid);
    const epId = toInt(raw.epId);
    const pgc = !!raw.pgc && epId > 0;
    if (pgc ? !cid : (!bvid && !aid)) return null;
    const cover = typeof raw.cover === 'string' && client.isAssetUrl(raw.cover) ? raw.cover : '';
    return {
      id: text(raw.id, 64) || (pgc ? `ep${epId}` : bvid || `av${aid}`),
      pgc,
      epId,
      bvid,
      aid,
      cid,
      page: toInt(raw.page, 100000) || 1,
      part: text(raw.part),
      title: text(raw.title) || '未命名视频',
      owner: text(raw.owner, 80),
      duration: toInt(raw.duration),
      pubdate: toInt(raw.pubdate),
      index: toInt(raw.index, 100000),
      cover,
      multi: !!raw.multi,
      expand: !pgc && (!!raw.expand || !cid)
    };
  }

  async function runFfmpeg(job, args, output, range, label, duration) {
    job.update({ text: label, percent: range.from });
    try {
      await app.media.ffmpeg(args.concat([output]), {
        duration,
        signal: job.signal,
        onProgress: (p) => job.update({ percent: range.from + (range.to - range.from) * ((p.percent || 0) / 100), text: label })
      });
    } catch (err) {
      // ffmpeg 中途失败会留下半个文件：删掉，免得重试时被当成「重名」改名成 xxx (1)
      if (err && err.code !== 'ABORTED') {
        try { await fs.promises.rm(output, { force: true }); } catch (e) { /* ignore */ }
      }
      throw err;
    }
  }

  function mp4Flags(picked) {
    const flags = [];
    if (picked.video && picked.video.codecid === 12) flags.push('-tag:v', 'hvc1');
    if (picked.qn === 126) flags.push('-strict', 'unofficial');
    flags.push('-movflags', '+faststart');
    return flags;
  }

  /** 把一个分P 的音视频保存成最终文件，返回 { path, size, note } */
  async function saveMedia(job, picked, prefs, t) {
    const span = t.to - t.from;
    const activeKey = `${t.dir}\n${t.stem}`;
    const dirKey = path.resolve(t.dir);
    active.set(activeKey, (active.get(activeKey) || 0) + 1);
    activeDirs.set(dirKey, (activeDirs.get(dirKey) || 0) + 1);
    const dl = { from: t.from, to: t.from + span * 0.88 };
    const mux = { from: dl.to, to: t.to };
    const temp = [];
    const label = (s) => `${t.prefix}${t.source === 'tv' ? '无水印 · ' : ''}${s}`;
    // 电视端的流要配电视端的请求头，网页端的流要带 Referer
    const headers = mediaHeaders(t.source);
    // 原始流先暂存到插件内部 tmp 目录，待下载成功拿到实际文件后才创建目标标题文件夹（反馈 #344），
    // 彻底避免下载中心在目标目录建空壳、或在失败后持久化目标目录导致下次重启反复刷出空文件夹。
    const useStage = typeof app.tmpDir === 'function';
    const stageDir = useStage
      ? path.join(app.tmpDir(), `bili-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`)
      : t.dir;
    const ensureTargetDir = () => fs.mkdirSync(t.dir, { recursive: true });
    try {
      if (picked.type === 'durl') {
        const simple = picked.segments.length === 1 && picked.format === 'mp4' && prefs.mode === 'video';
        if (!simple) app.requireTools(['ffmpeg']);
        const specs = picked.segments.map((s, i) => ({
          urls: s.urls, dir: stageDir, filename: `${t.stem}.part${i + 1}.${picked.format}`, estimate: s.size, headers
        }));
        const paths = await downloadParts(job, specs, Object.assign({ text: label(`下载中 · ${picked.qualityName}`) }, dl));
        temp.push(...paths);
        ensureTargetDir();
        if (simple) {
          const output = util.uniquePath(t.dir, `${t.stem}.mp4`);
          moveFileSync(paths[0], output);
          temp.length = 0;
          return { path: output, size: fileSize(output) };
        }
        let input = ['-i', paths[0]];
        if (paths.length > 1) {
          const list = path.join(stageDir, `${t.stem}.concat.txt`);
          fs.writeFileSync(list, paths.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join('\n'), 'utf8');
          temp.push(list);
          input = ['-f', 'concat', '-safe', '0', '-i', list];
        }
        if (prefs.mode === 'audio') {
          const output = util.uniquePath(t.dir, `${t.stem}.m4a`);
          await runFfmpeg(job, input.concat(['-vn', '-c:a', 'copy', '-movflags', '+faststart']), output, mux, label('提取音频'), picked.duration);
          return { path: output, size: fileSize(output) };
        }
        const container = prefs.container;
        const output = util.uniquePath(t.dir, `${t.stem}.${container}`);
        const flags = container === 'mp4' ? ['-movflags', '+faststart'] : [];
        await runFfmpeg(job, input.concat(['-c', 'copy'], flags), output, mux, label('合并视频分段'), picked.duration);
        return { path: output, size: fileSize(output) };
      }

      if (prefs.mode === 'audio') {
        if (!picked.audio) throw invalid('这个视频没有单独的音轨，请用视频模式下载');
        const codec = picked.audio.codec;
        if (codec !== 'aac') app.requireTools(['ffmpeg']);
        const [audioPath] = await downloadParts(job, [{
          urls: picked.audio.urls, dir: stageDir, filename: `${t.stem}.audio.m4s`,
          estimate: estimateSize(picked.audio, picked.duration), headers
        }], Object.assign({ text: label(`下载音频 · ${picked.audioName}`) }, dl));
        temp.push(audioPath);
        ensureTargetDir();
        const ext = codec === 'flac' ? 'flac' : codec === 'eac3' ? 'mp4' : 'm4a';
        const output = util.uniquePath(t.dir, `${t.stem}.${ext}`);
        if (codec === 'aac' && !app.media.has('ffmpeg')) {
          // 没有 ffmpeg 时 AAC 音轨直接改名：分片 MP4 主流播放器都能播
          moveFileSync(audioPath, output);
          temp.length = 0;
          return { path: output, size: fileSize(output) };
        }
        const flags = ext === 'flac' ? [] : ['-movflags', '+faststart'];
        await runFfmpeg(job, ['-i', audioPath, '-vn', '-c:a', 'copy'].concat(flags), output, mux, label('整理音频'), picked.duration);
        return { path: output, size: fileSize(output) };
      }

      app.requireTools(['ffmpeg']);
      let container = prefs.container;
      let note = '';
      if (container === 'mp4' && picked.audio && picked.audio.codec === 'flac') {
        container = 'mkv';
        note = '无损音轨已封装为 mkv';
      }
      const specs = [{
        urls: picked.video.urls, dir: stageDir, filename: `${t.stem}.video.m4s`,
        estimate: estimateSize(picked.video, picked.duration), headers
      }];
      if (picked.audio) {
        specs.push({
          urls: picked.audio.urls, dir: stageDir, filename: `${t.stem}.audio.m4s`,
          estimate: estimateSize(picked.audio, picked.duration), headers
        });
      }
      const paths = await downloadParts(job, specs, Object.assign({ text: label(`下载中 · ${picked.qualityName}`) }, dl));
      temp.push(...paths);
      ensureTargetDir();
      const output = util.uniquePath(t.dir, `${t.stem}.${container}`);
      const flags = container === 'mp4' ? mp4Flags(picked) : [];
      if (paths.length > 1) {
        await runFfmpeg(job, ['-i', paths[0], '-i', paths[1], '-map', '0:v:0', '-map', '1:a:0', '-c', 'copy'].concat(flags),
          output, mux, label('合并音视频'), picked.duration);
      } else {
        await runFfmpeg(job, ['-i', paths[0], '-map', '0:v:0', '-c', 'copy'].concat(flags), output, mux, label('封装视频'), picked.duration);
      }
      return { path: output, size: fileSize(output), note };
    } finally {
      const left = (active.get(activeKey) || 1) - 1;
      if (left > 0) active.set(activeKey, left);
      else active.delete(activeKey);
      // 还有同名下载在跑时只删自己记录过的文件，免得清掉别人正在写的分片
      await cleanupTemp(t.dir, t.stem, temp, left === 0);
      if (useStage) await removeDirQuiet(stageDir);
      const dirLeft = (activeDirs.get(dirKey) || 1) - 1;
      if (dirLeft > 0) activeDirs.set(dirKey, dirLeft);
      else {
        activeDirs.delete(dirKey);
        await removeEmptyDirs(t.dir, app.downloadDir());
      }
    }
  }

  /** 封面 / 弹幕 / 字幕。失败只记入 warnings，不影响主文件 */
  async function saveExtras(job, unit, prefs, t, warnings) {
    const files = [];
    let size = 0;
    const keep = (file) => {
      files.push(file);
      size += fileSize(file);
    };
    const soft = (label, err) => {
      if (err && err.code === 'ABORTED') throw err;
      warnings.push(`${label}：${(err && err.message) || err}`);
    };
    if (prefs.saveCover && t.withCover && unit.cover && client.isAssetUrl(unit.cover)) {
      let coverId = '';
      const useStage = typeof app.tmpDir === 'function';
      const coverStageDir = useStage
        ? path.join(app.tmpDir(), `bili-cov-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`)
        : t.coverDir;
      try {
        const ext = ((unit.cover.split('?')[0].match(/\.(jpe?g|png|webp|avif|gif)$/i) || [])[1] || 'jpg').toLowerCase();
        const r = await app.downloadFile(
          { url: unit.cover, filename: `${t.coverStem}.${ext}`, dir: coverStageDir, headers: mediaHeaders() },
          { onStart: (id) => { coverId = String(id); job.downloadIds.add(id); } }
        );
        if (useStage) {
          fs.mkdirSync(t.coverDir, { recursive: true });
          const dest = util.uniquePath(t.coverDir, `${t.coverStem}.${ext}`);
          moveFileSync(r.path, dest);
          keep(dest);
        } else {
          keep(r.path);
        }
      } catch (err) {
        if (coverId && typeof app.cancelDownload === 'function') {
          await Promise.resolve(app.cancelDownload(coverId)).catch(() => {});
        }
        soft('封面', err);
      } finally {
        if (useStage) await removeDirQuiet(coverStageDir);
      }
    }
    if ((prefs.saveDanmaku || prefs.burnDanmaku) && unit.cid) {
      try {
        job.update({ text: `${t.prefix}保存弹幕` });
        const xml = await client.danmakuXml(unit.cid, job.signal);
        fs.mkdirSync(t.dir, { recursive: true });
        if (prefs.saveDanmaku && (prefs.danmakuFormat === 'xml' || prefs.danmakuFormat === 'both')) {
          const file = util.uniquePath(t.dir, `${t.stem}.xml`);
          fs.writeFileSync(file, xml, 'utf8');
          keep(file);
        }
        let assFile = '';
        if ((prefs.saveDanmaku && (prefs.danmakuFormat === 'ass' || prefs.danmakuFormat === 'both')) || prefs.burnDanmaku) {
          const conv = danmaku.xmlToAss(xml, {
            area: prefs.danmakuArea,
            title: unit.title || t.stem
          });
          assFile = util.uniquePath(t.dir, `${t.stem}.danmaku.ass`);
          fs.writeFileSync(assFile, conv.ass, 'utf8');
          if (prefs.saveDanmaku && (prefs.danmakuFormat === 'ass' || prefs.danmakuFormat === 'both')) {
            keep(assFile);
          }
        }
        if (prefs.burnDanmaku && prefs.mode === 'video' && t.videoPath && assFile) {
          if (danmaku.isHdrQuality(t.qualityId)) {
            warnings.push('弹幕硬烧录：HDR / 杜比视界视频不支持烧录，已保留原视频');
          } else {
            const burnedOut = util.uniquePath(t.dir, `${t.stem} [弹幕版].mp4`);
            const burnArgs = danmaku.buildBurnFfmpegArgs({
              videoPath: t.videoPath,
              assPath: assFile,
              outputPath: burnedOut,
              fps: prefs.danmakuFps,
              qualityId: t.qualityId
            });
            // buildBurnFfmpegArgs 末尾含 outputPath，交给 runFfmpeg 前拆出避免重复拼接
            await runFfmpeg(job, burnArgs.slice(0, -1), burnedOut, { from: 95, to: 99 }, `${t.prefix}烧录弹幕 (${prefs.danmakuFps}fps)`, t.duration || 0);
            if (fs.existsSync(burnedOut) && fs.statSync(burnedOut).size > 0) {
              keep(burnedOut);
              if (!prefs.danmakuKeepOriginal) {
                await removeQuiet(t.videoPath);
              }
            }
          }
          if (!prefs.saveDanmaku || prefs.danmakuFormat === 'xml') {
            await removeQuiet(assFile);
          }
        }
      } catch (err) {
        soft('弹幕', err);
      }
    }
    if (prefs.saveSubtitle && unit.cid && (unit.bvid || unit.aid)) {
      try {
        job.update({ text: `${t.prefix}保存字幕` });
        const subs = await client.subtitles(unit, job.signal);
        if (!subs.length) warnings.push('字幕：这个视频没有可用的字幕（AI 字幕通常要登录后才能获取）');
        for (const s of subs.slice(0, 4)) {
          const body = await client.subtitleBody(s.url, job.signal);
          const out = subtitle.convert(body, prefs.subtitleFormat);
          fs.mkdirSync(t.dir, { recursive: true });
          const file = util.uniquePath(t.dir, `${t.stem}.${s.lan || 'sub'}.${out.ext}`);
          fs.writeFileSync(file, out.text, 'utf8');
          keep(file);
        }
      } catch (err) {
        soft('字幕', err);
      }
    }
    return { files, size };
  }

  /**
   * 一个分P 的保存位置。多P视频：命名模板生成文件夹（groupDir），分P模板生成文件名；
   * 多集番剧：剧名文件夹 + 「第N话 标题」；单P视频和电影直接按命名模板。
   */
  function unitTarget(unit, prefs, multi, baseDir, quality) {
    const vars = naming.itemVars(unit, { quality });
    const pad = (stem) => (multi && prefs.numberPad >= 2 ? naming.padStem(stem, prefs.numberPad) : stem);
    let group = [];
    let file;
    if (unit.pgc) {
      if (multi) {
        group = [sanitize(unit.title)];
        file = [pad(sanitize(unit.part || `第${unit.page}集`))];
      } else {
        file = [sanitize(unit.title)];
      }
    } else if (multi) {
      group = naming.buildSegments(prefs.nameTemplate, vars, sanitize, unit.title);
      file = naming.buildSegments(prefs.pageTemplate, vars, sanitize, `P${unit.page}`);
      file[file.length - 1] = pad(file[file.length - 1]);
    } else {
      file = naming.buildSegments(prefs.nameTemplate, vars, sanitize, unit.title);
    }
    return {
      dir: path.join(baseDir, ...group, ...file.slice(0, -1)),
      stem: file[file.length - 1],
      groupDir: multi ? path.join(baseDir, ...group) : ''
    };
  }

  /**
   * 下载一个条目（一个分P、一集，或列表里的一个视频——按设置可能展开成多个分P）。
   * @param {Job} job
   * @param {object} item sanitizeItem 之后的条目
   * @param {object} options { prefs, folder }
   */
  async function runItem(job, item, options) {
    const o = options || {};
    const prefs = o.prefs || prefsFrom({});
    job.throwIfCanceled();
    let units = [item];
    let multi = !!item.multi;
    if (item.expand) {
      job.update({ text: '获取分P信息', percent: 1 });
      const expanded = await client.expand(item, job.signal);
      if (!expanded.items.length) throw invalid('这个视频没有可下载的分P');
      const first = expanded.items[0];
      if (first.pgc) {
        units = [first];
        multi = !!first.multi;
      } else {
        units = prefs.allPages ? expanded.items : [first];
        multi = units.length > 1;
      }
      units = units.map((u) => Object.assign({}, u, { index: item.index || u.index }));
      if (units.length > 1) job.update({ text: `共 ${units.length} 个分P` });
    }
    const folder = o.folder && prefs.listSubdir ? sanitize(o.folder, 'list') : '';
    const baseDir = folder ? path.join(app.downloadDir(), folder) : app.downloadDir();
    // 一个视频展开成很多分P 时，序号位数按分P数量再放宽（P99 之后还有 P100）
    const maxPage = units.reduce((max, u) => Math.max(max, u.page || 0), units.length);
    const runPrefs = prefs.numberPad >= 2
      ? Object.assign({}, prefs, { numberPad: Math.max(prefs.numberPad, String(maxPage).length) })
      : prefs;
    const files = [];
    const warnings = [];
    const notes = new Set();
    let size = 0;
    let firstPath = '';
    let groupDir = '';
    let quality = '';
    for (let i = 0; i < units.length; i++) {
      const unit = units[i];
      const span = 100 / units.length;
      const from = i * span;
      const to = from + span;
      const prefix = units.length > 1 ? `P${unit.page} ` : '';
      job.throwIfCanceled();
      job.update({ text: `${prefix}获取播放地址`, percent: Math.max(from, 1) });
      const fetched = await getPlay(unit, job.signal);
      let picked = streams.pickStreams(fetched.play, prefs);
      if (fetched.source === 'tv') notes.add('无水印源（云视听电视端）');
      else if (fetched.tvNote) notes.add(fetched.tvNote);
      if (!quality) quality = prefs.mode === 'audio' ? (picked.audioName || '') : picked.qualityName;
      let target = unitTarget(unit, runPrefs, multi, baseDir, picked.qualityName);
      let saved;
      try {
        saved = await saveMedia(job, picked, prefs, { dir: target.dir, stem: target.stem, from, to: from + span * 0.95, prefix, source: fetched.source });
      } catch (err) {
        // 电视端的流有时会被 CDN 拒绝（常见于只给了带水印的版本或部分网络下电视端 CDN 不可达），退回网页端再下一次
        if (!err || err.code === 'ABORTED' || err.code === 'TOOL_MISSING' || fetched.source !== 'tv' || typeof deps.fallbackPlayurl !== 'function') throw err;
        job.throwIfCanceled();
        job.update({ text: `${prefix}无水印源不可用，改用网页端`, percent: Math.max(from, 1) });
        const web = await deps.fallbackPlayurl(unit, job.signal);
        const webPlay = web && web.play ? web.play : web;
        picked = streams.pickStreams(webPlay, prefs);
        notes.delete('无水印源（云视听电视端）');
        notes.add('电视端流下载失败，已改用网页端（可能有水印）');
        quality = prefs.mode === 'audio' ? (picked.audioName || '') : picked.qualityName;
        target = unitTarget(unit, runPrefs, multi, baseDir, picked.qualityName);
        saved = await saveMedia(job, picked, prefs, { dir: target.dir, stem: target.stem, from, to: from + span * 0.95, prefix, source: 'web' });
      }
      if (saved.note) notes.add(saved.note);
      files.push(saved.path);
      size += saved.size;
      if (!firstPath) firstPath = saved.path;
      if (multi && !groupDir) groupDir = target.groupDir || target.dir;
      const extras = await saveExtras(job, unit, prefs, {
        dir: target.dir,
        stem: target.stem,
        prefix,
        withCover: i === 0,
        coverDir: multi ? (target.groupDir || target.dir) : target.dir,
        coverStem: multi ? 'cover' : target.stem,
        videoPath: saved.path,
        qualityId: (picked.video && picked.video.id) || 0,
        duration: picked.duration || 0
      }, warnings);
      files.push(...extras.files);
      size += extras.size;
      job.update({ percent: to });
    }
    const result = { path: firstPath, size, files, quality };
    if (units.length > 1 && groupDir) result.dir = groupDir;
    if (warnings.length) result.warnings = warnings.slice(0, 20);
    if (notes.size) result.notes = Array.from(notes);
    return result;
  }

  return { sanitizeItem, runItem, saveMedia, saveExtras, unitTarget, downloadParts };
}

module.exports = { createDownloader, createDoneIndex, prefsFrom, historyKey, itemTitle, itemUrl, removeEmptySubdirs, TV_UA };
