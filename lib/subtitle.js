/**
 * B站字幕（JSON）转成常见格式。
 */

'use strict';

const FORMATS = ['srt', 'lrc', 'txt'];

function lines(json) {
  const body = json && Array.isArray(json.body) ? json.body : [];
  return body
    .map((x) => ({
      from: Math.max(0, Number(x && x.from) || 0),
      to: Math.max(0, Number(x && x.to) || 0),
      text: String((x && x.content) || '').replace(/\r\n?/g, '\n').trim()
    }))
    .filter((x) => x.text)
    .sort((a, b) => a.from - b.from);
}

function srtTime(seconds) {
  const total = Math.round(Math.max(0, seconds) * 1000);
  const ms = total % 1000;
  const s = Math.floor(total / 1000) % 60;
  const m = Math.floor(total / 60000) % 60;
  const h = Math.floor(total / 3600000);
  const p = (v, n) => String(v).padStart(n || 2, '0');
  return `${p(h)}:${p(m)}:${p(s)},${p(ms, 3)}`;
}

function lrcTime(seconds) {
  const cs = Math.round(Math.max(0, seconds) * 100);
  const m = Math.floor(cs / 6000);
  const s = Math.floor(cs / 100) % 60;
  const p = (v) => String(v).padStart(2, '0');
  return `${p(m)}:${p(s)}.${p(cs % 100)}`;
}

function toSrt(json) {
  return lines(json)
    .map((x, i) => `${i + 1}\n${srtTime(x.from)} --> ${srtTime(Math.max(x.to, x.from))}\n${x.text}\n`)
    .join('\n');
}

function toLrc(json) {
  return lines(json).map((x) => `[${lrcTime(x.from)}]${x.text.replace(/\n/g, ' ')}`).join('\n') + '\n';
}

function toTxt(json) {
  return lines(json).map((x) => x.text).join('\n') + '\n';
}

/** format: srt | lrc | txt；未知格式按 srt */
function convert(json, format) {
  const f = FORMATS.includes(format) ? format : 'srt';
  if (f === 'lrc') return { ext: 'lrc', text: toLrc(json) };
  if (f === 'txt') return { ext: 'txt', text: toTxt(json) };
  return { ext: 'srt', text: toSrt(json) };
}

module.exports = { FORMATS, lines, srtTime, lrcTime, toSrt, toLrc, toTxt, convert };
