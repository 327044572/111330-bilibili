'use strict';

/**
 * B站弹幕 XML -> ASS 外挂字幕转换器（纯函数、零外部依赖）。
 *
 * 支持：
 *   - 滚动弹幕（mode 1/2/3）、顶部固定（mode 5）、底部固定（mode 4）
 *   - 彩色弹幕（RGB -> ASS &H00BBGGRR&）
 *   - 显示范围控制（area: 0.1 / 0.25 / 0.5 / 0.75 / 1.0），防止弹幕铺满遮挡画面或字幕
 *   - 防重叠轨道分配，超出指定范围的弹幕优雅丢弃
 */

const PLAY_RES_X = 1920;
const PLAY_RES_Y = 1080;
const MARGIN_TOP = 16;
const MARGIN_BOTTOM = 20;
const SCROLL_DURATION = 8.0;
const FIXED_DURATION = 4.0;

function decodeXmlEntities(s) {
  return String(s || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n) || 32))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16) || 32))
    .replace(/&amp;/g, '&');
}

function escapeAssText(s) {
  return String(s || '')
    .replace(/\\/g, '＼')
    .replace(/\{/g, '｛')
    .replace(/\}/g, '｝')
    .replace(/\r?\n/g, ' ');
}

function assTime(seconds) {
  const cs = Math.max(0, Math.round((Number(seconds) || 0) * 100));
  const c = cs % 100;
  const s = Math.floor(cs / 100) % 60;
  const m = Math.floor(cs / 6000) % 60;
  const h = Math.floor(cs / 360000);
  const pad = (v) => String(v).padStart(2, '0');
  return `${h}:${pad(m)}:${pad(s)}.${pad(c)}`;
}

function rgbToAssColor(colorInt) {
  const n = Math.max(0, Math.min(0xFFFFFF, Math.floor(Number(colorInt) || 0xFFFFFF)));
  const r = (n >> 16) & 0xFF;
  const g = (n >> 8) & 0xFF;
  const b = n & 0xFF;
  const hex = (v) => v.toString(16).toUpperCase().padStart(2, '0');
  return `&H00${hex(b)}${hex(g)}${hex(r)}`;
}

function clampArea(area) {
  const n = Number(area);
  if (!Number.isFinite(n) || n <= 0) return 0.75;
  return Math.max(0.1, Math.min(1.0, n));
}

function escapeFfmpegFilterPath(filePath) {
  return String(filePath || '')
    .replace(/\\/g, '/')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\\\'")
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]')
    .replace(/,/g, '\\,')
    .replace(/;/g, '\\;');
}

function isHdrQuality(qualityId) {
  const q = Number(qualityId) || 0;
  return q === 125 || q === 126;
}

/**
 * 构建 FFmpeg 弹幕硬烧录参数（60 / 120fps，音频无损直拷）。
 * HDR / 杜比视界（125 / 126）抛 HDR_SKIPPED 交由调用方保留原视频。
 */
function buildBurnFfmpegArgs(options) {
  const o = options || {};
  if (isHdrQuality(o.qualityId)) {
    const err = new Error('HDR / 杜比视界视频不支持弹幕硬烧录，已保留原视频');
    err.code = 'HDR_SKIPPED';
    throw err;
  }
  const videoPath = String(o.videoPath || '').trim();
  const assPath = String(o.assPath || '').trim();
  const outputPath = String(o.outputPath || '').trim();
  if (!videoPath || !assPath || !outputPath) {
    throw new Error('缺少视频、ASS 弹幕或输出路径');
  }
  const fps = Number(o.fps) === 120 ? 120 : 60;
  const escaped = escapeFfmpegFilterPath(assPath);
  return [
    '-i', videoPath,
    '-vf', `ass='${escaped}'`,
    '-r', String(fps),
    '-c:v', 'libx264',
    '-preset', 'veryfast',
    '-crf', '20',
    '-pix_fmt', 'yuv420p',
    '-c:a', 'copy',
    '-movflags', '+faststart',
    outputPath
  ];
}

function parseDanmakuXml(xmlText) {
  const src = String(xmlText || '');
  const list = [];
  const re = /<d\s+[^>]*p="([^"]+)"[^>]*>([\s\S]*?)<\/d>/gi;
  let m;
  while ((m = re.exec(src))) {
    const parts = m[1].split(',');
    const time = parseFloat(parts[0]);
    const mode = parseInt(parts[1], 10);
    const fontSize = parseInt(parts[2], 10) || 25;
    const color = parseInt(parts[3], 10);
    const text = decodeXmlEntities(m[2]).replace(/\r?\n/g, ' ').trim();
    if (!Number.isFinite(time) || time < 0 || !text) continue;
    if (![1, 2, 3, 4, 5].includes(mode)) continue;
    list.push({
      time,
      mode,
      fontSize: Math.max(16, Math.min(64, fontSize)),
      color: Number.isFinite(color) ? color : 0xFFFFFF,
      text
    });
  }
  list.sort((a, b) => a.time - b.time);
  return list;
}

function estimateTextWidth(text, size) {
  let units = 0;
  for (const ch of String(text || '')) {
    units += ch.charCodeAt(0) > 127 ? 1.0 : 0.56;
  }
  return Math.ceil(units * size);
}

/**
 * 将 B站弹幕 XML 转换为 ASS 文本。
 * @param {string} xmlText
 * @param {object} [options] { area: 0.75, fontName: 'Microsoft YaHei', fontSize: 42, alpha: 0.85, title: '' }
 * @returns {{ ass: string, total: number, kept: number, dropped: number, area: number, lanes: number }}
 */
function xmlToAss(xmlText, options) {
  const o = options || {};
  const area = clampArea(o.area);
  const fontName = String(o.fontName || 'Microsoft YaHei').replace(/[,{}]/g, '');
  const baseFont = Math.max(24, Math.min(64, Number(o.fontSize) || 42));
  const rowHeight = Math.round(baseFont * 1.24);
  const usableHeight = Math.max(rowHeight, Math.floor((PLAY_RES_Y - MARGIN_TOP - MARGIN_BOTTOM) * area));
  const maxLanes = Math.max(1, Math.floor(usableHeight / rowHeight));
  const alphaVal = Math.max(0, Math.min(255, Math.round((1 - (o.alpha === undefined ? 0.88 : Math.max(0.2, Math.min(1, Number(o.alpha))))) * 255)));
  const alphaHex = alphaVal.toString(16).toUpperCase().padStart(2, '0');

  const items = parseDanmakuXml(xmlText);
  const scrollLanes = new Array(maxLanes).fill(0);
  const topLanes = new Array(maxLanes).fill(0);
  const botLanes = new Array(maxLanes).fill(0);

  const events = [];
  let dropped = 0;

  for (const it of items) {
    const scale = it.fontSize <= 18 ? 0.82 : (it.fontSize >= 36 ? 1.22 : 1.0);
    const sz = Math.round(baseFont * scale);
    const textEsc = escapeAssText(it.text);
    const colorTag = it.color !== 0xFFFFFF ? `\\c${rgbToAssColor(it.color)}` : '';
    const sizeTag = sz !== baseFont ? `\\fs${sz}` : '';

    if (it.mode === 5) {
      // 顶部固定
      const lane = topLanes.findIndex((endT) => endT <= it.time);
      if (lane < 0) { dropped++; continue; }
      topLanes[lane] = it.time + FIXED_DURATION;
      const y = MARGIN_TOP + lane * rowHeight;
      events.push(`Dialogue: 1,${assTime(it.time)},${assTime(it.time + FIXED_DURATION)},Danmaku,,0,0,0,,{\\an8\\pos(${PLAY_RES_X / 2},${y})${colorTag}${sizeTag}}${textEsc}`);
    } else if (it.mode === 4) {
      // 底部固定（行数同样随显示范围等比收窄）
      const lane = botLanes.findIndex((endT) => endT <= it.time);
      if (lane < 0) { dropped++; continue; }
      botLanes[lane] = it.time + FIXED_DURATION;
      const y = PLAY_RES_Y - MARGIN_BOTTOM - lane * rowHeight;
      events.push(`Dialogue: 1,${assTime(it.time)},${assTime(it.time + FIXED_DURATION)},Danmaku,,0,0,0,,{\\an2\\pos(${PLAY_RES_X / 2},${y})${colorTag}${sizeTag}}${textEsc}`);
    } else {
      // 滚动弹幕
      const w = estimateTextWidth(it.text, sz);
      const totalDist = PLAY_RES_X + w;
      const speed = totalDist / SCROLL_DURATION;
      const enterClearTime = (w + 48) / speed;
      const lane = scrollLanes.findIndex((readyT) => readyT <= it.time);
      if (lane < 0) { dropped++; continue; }
      // 确保后一条不会追尾前一条的尾部
      scrollLanes[lane] = it.time + Math.max(enterClearTime, 0.8);
      const y = MARGIN_TOP + lane * rowHeight;
      const xStart = PLAY_RES_X + Math.ceil(w / 2);
      const xEnd = -Math.ceil(w / 2);
      events.push(`Dialogue: 0,${assTime(it.time)},${assTime(it.time + SCROLL_DURATION)},Danmaku,,0,0,0,,{\\move(${xStart},${y},${xEnd},${y})${colorTag}${sizeTag}}${textEsc}`);
    }
  }

  const header = [
    '[Script Info]',
    `Title: ${String(o.title || 'Bilibili Danmaku').replace(/[\r\n]+/g, ' ')}`,
    'ScriptType: v4.00+',
    'WrapStyle: 2',
    'ScaledBorderAndShadow: yes',
    `PlayResX: ${PLAY_RES_X}`,
    `PlayResY: ${PLAY_RES_Y}`,
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Danmaku,${fontName},${baseFont},&H${alphaHex}FFFFFF,&H${alphaHex}FFFFFF,&H${alphaHex}000000,&H64000000,1,0,0,0,100,100,0,0,1,2,0,8,0,0,0,1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text'
  ];

  return {
    ass: header.concat(events).join('\n') + '\n',
    total: items.length,
    kept: events.length,
    dropped,
    area,
    lanes: maxLanes
  };
}

module.exports = {
  parseDanmakuXml,
  xmlToAss,
  assTime,
  rgbToAssColor,
  clampArea,
  escapeFfmpegFilterPath,
  isHdrQuality,
  buildBurnFfmpegArgs
};
