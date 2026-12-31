/**
 * 从播放地址接口的返回里挑选要下载的音视频流。纯函数，不发请求。
 */

'use strict';

const QUALITY_NAMES = {
  127: '8K 超高清',
  126: '杜比视界',
  125: 'HDR 真彩',
  120: '4K 超清',
  116: '1080P 60帧',
  112: '1080P 高码率',
  100: '智能修复',
  80: '1080P 高清',
  74: '720P 60帧',
  64: '720P 高清',
  32: '480P 清晰',
  16: '360P 流畅',
  6: '240P 极速'
};

const AUDIO_NAMES = {
  30251: 'Hi-Res 无损',
  30250: '杜比全景声',
  30280: '192K',
  30232: '132K',
  30216: '64K'
};

const CODEC_IDS = { avc: 7, hevc: 12, av1: 13 };
const CODEC_NAMES = { 7: 'AVC', 12: 'HEVC', 13: 'AV1' };

function toHttps(url) {
  const s = String(url || '').trim();
  return s.startsWith('//') ? `https:${s}` : s;
}

/**
 * 地址优先级：普通 CDN（upos / cn-xx 节点）优先，PCDN（mcdn、szbdyd、带端口的地址）放最后，
 * PCDN 在很多网络下又慢又容易断。
 */
function urlRank(url) {
  try {
    const u = new URL(url);
    if (/mcdn\.bilivideo|szbdyd\.com|\.mountaintoys\.cn/i.test(u.hostname) || u.port) return 2;
    if (/^upos-|^cn-|\.bilivideo\.(com|cn)$|akamaized\.net$/i.test(u.hostname)) return 0;
    return 1;
  } catch (e) {
    return 3;
  }
}

function hostOfUrl(url) {
  try {
    return new URL(url).host.toLowerCase();
  } catch (e) {
    return '';
  }
}

/** 一个流的所有地址（主地址 + 备用），按优先级排好；同优先级内先排不同主机，避免重试撞同一个故障节点 */
function streamUrls(s) {
  const list = [s.baseUrl || s.base_url || s.url]
    .concat(s.backupUrl || s.backup_url || [])
    .map(toHttps)
    .filter((u) => /^https?:\/\//i.test(u));
  const unique = Array.from(new Set(list));
  const ranked = unique
    .map((u, i) => ({ u, i, r: urlRank(u), h: hostOfUrl(u), dup: 0 }))
    .sort((a, b) => a.r - b.r || a.i - b.i);
  const seenHost = new Set();
  for (const item of ranked) {
    const key = `${item.r}:${item.h}`;
    if (item.h && seenHost.has(key)) item.dup = 1;
    else if (item.h) seenHost.add(key);
  }
  return ranked
    .sort((a, b) => a.r - b.r || a.dup - b.dup || a.i - b.i)
    .map((x) => x.u);
}

function normVideo(s) {
  const urls = streamUrls(s);
  return {
    id: Number(s.id) || 0,
    url: urls[0] || '',
    urls,
    bandwidth: Number(s.bandwidth) || 0,
    codecid: Number(s.codecid) || 0,
    codecs: String(s.codecs || ''),
    width: Number(s.width) || 0,
    height: Number(s.height) || 0,
    frameRate: String(s.frameRate || s.frame_rate || ''),
    // 电视端偶尔会给出 DRM 保护的档位，下载器解不开，选流时跳过
    drm: !!(s.bilidrm_uri || s.widevine_pssh)
  };
}

function normAudio(s) {
  const urls = streamUrls(s);
  const codecs = String(s.codecs || '').toLowerCase();
  let codec = 'aac';
  if (codecs.startsWith('ec-3') || codecs.startsWith('ac-3')) codec = 'eac3';
  else if (codecs.startsWith('flac')) codec = 'flac';
  return {
    id: Number(s.id) || 0,
    url: urls[0] || '',
    urls,
    bandwidth: Number(s.bandwidth) || 0,
    codecs: String(s.codecs || ''),
    codec,
    drm: !!(s.bilidrm_uri || s.widevine_pssh)
  };
}

/**
 * B站带水印的流在文件名里有 _da1 / _da2 这类标记（电视端有时只给这一份，而且匿名访问还会 403）。
 * 文件名里的 _x1 不是水印标记，那是干净的那一份。
 */
function isWatermarked(url) {
  const name = String(url || '').split('?')[0].split('/').pop();
  return /_da\d/i.test(name) || /_da\d/i.test(String(url || '').split('?')[0]);
}

/** 去掉带水印标记的流，返回新的播放地址结果（不改原对象） */
function removeWatermarked(play) {
  const p = play || {};
  if (!p.dash) {
    if (!Array.isArray(p.durl)) return p;
    return Object.assign({}, p, { durl: p.durl.filter((d) => !isWatermarked(d.url)) });
  }
  const dash = p.dash;
  const pick = (list) => (Array.isArray(list) ? list.filter((s) => !isWatermarked(s.baseUrl || s.base_url || s.url)) : list);
  return Object.assign({}, p, {
    dash: Object.assign({}, dash, { video: pick(dash.video), audio: pick(dash.audio) })
  });
}

/** 播放结果实际时长（秒）：dash 的 duration、durl 各段 length 之和，最后才用 timelength */
function mediaSeconds(play) {
  const p = play || {};
  const dashSec = Number(p.dash && p.dash.duration);
  if (dashSec > 0) return dashSec;
  const durl = Array.isArray(p.durl) ? p.durl : [];
  const sum = durl.reduce((n, d) => n + (Number(d && d.length) || 0), 0) / 1000;
  if (sum > 0) return sum;
  return Math.round((Number(p.timelength) || 0) / 1000);
}

/**
 * 电视端的播放结果能不能拿来下载。
 *
 * 番剧的会员剧集在电视端属于另一套会员（云视听）：网页端大会员能看，电视端只给
 * is_preview=1、error_code=-10403 的 3 分钟试看片段。这种流下下来就是「只能下载 3 分钟」，
 * 必须让调用方回落到网页端。另外电视端只给 _da 水印流（被筛空）也不算可用。
 */
function tvUsable(clean, raw, expectedSeconds) {
  const body = raw || {};
  if (Number(body.is_preview) === 1) return false;
  if ((Number(body.error_code) || 0) !== 0) return false;
  const expected = Number(expectedSeconds) || 0;
  const actual = mediaSeconds(clean);
  if (expected > 0 && actual > 0 && actual < expected * 0.9) return false;
  const dash = clean && clean.dash;
  if (!dash) return !!(clean && Array.isArray(clean.durl) && clean.durl.length);
  const before = raw && raw.dash ? raw.dash : {};
  const count = (x) => (Array.isArray(x) ? x.length : 0);
  if (!count(dash.video)) return false;
  if (!dash.video.some((v) => { const nv = normVideo(v); return !!nv.url && !nv.drm; })) return false;
  if (count(before.audio) && !count(dash.audio)) return false;
  if (count(before.dolby && before.dolby.audio) && !count(dash.dolby && dash.dolby.audio)) return false;
  return true;
}

function codecOrder(pref) {
  const first = CODEC_IDS[String(pref || '').toLowerCase()] || CODEC_IDS.avc;
  return [first].concat([7, 12, 13].filter((x) => x !== first));
}

function qualityName(qn) {
  return QUALITY_NAMES[qn] || (qn ? `画质 ${qn}` : '未知画质');
}

/**
 * 概览一个播放地址结果：当前登录态能下载的画质、视频本身有但需要更高权限的画质、可选编码与音质。
 */
function describe(play) {
  const p = play || {};
  const dash = p.dash || null;
  const videos = dash && Array.isArray(dash.video) ? dash.video.map(normVideo) : [];
  const available = new Set(videos.map((v) => v.id));
  if (!videos.length && p.quality) available.add(Number(p.quality));
  const all = new Set(available);
  for (const q of Array.isArray(p.accept_quality) ? p.accept_quality : []) all.add(Number(q));
  const qualities = Array.from(all)
    .filter((q) => q > 0)
    .sort((a, b) => b - a)
    .map((qn) => ({ qn, name: qualityName(qn), available: available.has(qn) }));
  const codecs = {};
  for (const v of videos) {
    const name = CODEC_NAMES[v.codecid];
    if (!name) continue;
    (codecs[v.id] = codecs[v.id] || []).includes(name) || codecs[v.id].push(name);
  }
  const audios = [];
  if (dash) {
    for (const a of (Array.isArray(dash.audio) ? dash.audio : [])) audios.push(Number(a.id));
    if (dash.dolby && Array.isArray(dash.dolby.audio) && dash.dolby.audio.length) audios.push(30250);
    if (dash.flac && dash.flac.audio) audios.push(30251);
  }
  return {
    qualities,
    codecs,
    audios: Array.from(new Set(audios)).sort((a, b) => b - a).map((id) => ({ id, name: AUDIO_NAMES[id] || String(id) })),
    duration: Number((dash && dash.duration) || Math.round((Number(p.timelength) || 0) / 1000)) || 0
  };
}

/**
 * 按偏好挑流。
 * @param {object} play  播放地址接口的 data / result
 * @param {object} prefs { qn: 首选画质, codec: 'avc'|'hevc'|'av1', audio: 首选音质 id }
 * @returns dash: { type:'dash', video, audio, qn, qualityName, codec, audioName, duration }
 *          durl: { type:'durl', segments:[{url, urls, size, seconds}], qn, qualityName, format, duration }
 */
function pickStreams(play, prefs) {
  const p = Object.assign({ qn: 80, codec: 'avc', audio: 30280 }, prefs || {});
  const wantQn = Number(p.qn) || 80;
  const wantAudio = Number(p.audio) || 30280;
  const data = play || {};
  const dash = data.dash;

  if (!dash || !Array.isArray(dash.video) || !dash.video.length) {
    const durl = Array.isArray(data.durl) ? data.durl : [];
    const segments = durl
      .map((d) => {
        const urls = streamUrls({ url: d.url, backup_url: d.backup_url });
        return { url: urls[0] || '', urls, size: Number(d.size) || 0, seconds: (Number(d.length) || 0) / 1000 };
      })
      .filter((s) => s.url);
    if (!segments.length) {
      const msg = data && data.v_voucher
        ? 'B站风控要求校验（v_voucher），请在上方登录 B站账号后重试'
        : '没有拿到可下载的视频流（可能需要登录或大会员）';
      throw Object.assign(new Error(msg), { code: 'NO_STREAM' });
    }
    const qn = Number(data.quality) || 0;
    return {
      type: 'durl',
      segments,
      qn,
      qualityName: qualityName(qn),
      format: /mp4/i.test(String(data.format || '')) ? 'mp4' : 'flv',
      duration: Math.round((Number(data.timelength) || 0) / 1000)
    };
  }

  const videos = dash.video.map(normVideo).filter((v) => v.url && !v.drm);
  if (!videos.length) throw Object.assign(new Error('视频流地址为空'), { code: 'NO_STREAM' });
  const qns = Array.from(new Set(videos.map((v) => v.id))).sort((a, b) => b - a);
  const targetQn = qns.find((q) => q <= wantQn) || qns[qns.length - 1];
  const order = codecOrder(p.codec);
  const rank = (v) => {
    const i = order.indexOf(v.codecid);
    return i < 0 ? 99 : i;
  };
  const candidates = videos.filter((v) => v.id === targetQn).sort((a, b) => rank(a) - rank(b) || b.bandwidth - a.bandwidth);
  const video = candidates[0];

  const normal = (Array.isArray(dash.audio) ? dash.audio : []).map(normAudio).filter((a) => a.url && !a.drm).sort((a, b) => b.id - a.id);
  const dolby = (dash.dolby && Array.isArray(dash.dolby.audio) ? dash.dolby.audio : []).map(normAudio).filter((a) => a.url && !a.drm);
  const flac = dash.flac && dash.flac.audio ? [normAudio(dash.flac.audio)].filter((a) => a.url && !a.drm) : [];
  let audio = null;
  if (wantAudio === 30251 && flac.length) audio = Object.assign(flac[0], { id: 30251, codec: 'flac' });
  else if (wantAudio === 30250 && dolby.length) audio = Object.assign(dolby[0], { id: 30250, codec: 'eac3' });
  if (!audio && normal.length) {
    const cap = wantAudio === 30251 || wantAudio === 30250 ? 30280 : wantAudio;
    audio = normal.find((a) => a.id <= cap) || normal[normal.length - 1];
  }

  return {
    type: 'dash',
    video,
    audio,
    qn: video.id,
    qualityName: qualityName(video.id),
    codec: CODEC_NAMES[video.codecid] || video.codecs || '',
    audioName: audio ? (AUDIO_NAMES[audio.id] || '') : '',
    duration: Number(dash.duration) || Math.round((Number(data.timelength) || 0) / 1000)
  };
}

module.exports = {
  QUALITY_NAMES,
  AUDIO_NAMES,
  CODEC_IDS,
  CODEC_NAMES,
  urlRank,
  streamUrls,
  isWatermarked,
  removeWatermarked,
  mediaSeconds,
  tvUsable,
  normVideo,
  normAudio,
  codecOrder,
  qualityName,
  describe,
  pickStreams
};
