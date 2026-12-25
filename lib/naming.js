/**
 * 文件命名模板。模板里用 {变量} 引用信息，{变量:3} 把数字补零到 3 位，“/”分隔子文件夹。
 * 变量值里的斜杠会被替换，标题里带斜杠不会意外建出多级目录。
 */

'use strict';

const VARIABLES = [
  { name: 'title', desc: '视频标题（番剧为剧名）' },
  { name: 'part', desc: '分P标题（番剧为「第N话 标题」）' },
  { name: 'page', desc: '分P序号，可写 {page:2} 补零' },
  { name: 'index', desc: '在列表里的序号' },
  { name: 'owner', desc: 'UP主' },
  { name: 'date', desc: '发布日期，如 2024-05-01' },
  { name: 'bvid', desc: 'BV 号' },
  { name: 'aid', desc: 'av 号' },
  { name: 'cid', desc: '分P的 cid' },
  { name: 'quality', desc: '实际下载的画质' }
];

const MAX_DEPTH = 3;

function ymd(seconds) {
  const n = Number(seconds) || 0;
  if (!n) return '';
  const d = new Date(n * 1000);
  const pad = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function render(template, vars) {
  const v = vars || {};
  return String(template || '').replace(/\{([a-zA-Z]+)(?::(\d{1,2}))?\}/g, (m, name, width) => {
    if (!Object.prototype.hasOwnProperty.call(v, name)) return '';
    let value = v[name];
    if (value === undefined || value === null) return '';
    value = String(value);
    if (width && /^\d+$/.test(value)) value = value.padStart(Number(width), '0');
    return value.replace(/[\\/]+/g, '_');
  });
}

/**
 * 按模板生成相对路径的各段（文件夹……, 文件名主干）。
 * @param {string} template
 * @param {object} vars
 * @param {(name:string, fallback:string)=>string} sanitize  文件名清理函数（底座的 sanitizeFilename）
 * @param {string} fallback  模板渲染为空时用的名字
 * @returns {string[]} 至少一段
 */
function buildSegments(template, vars, sanitize, fallback) {
  const clean = typeof sanitize === 'function' ? sanitize : (s) => s;
  const segments = render(template, vars)
    .split('/')
    .map((s) => s.trim())
    .filter((s) => s && s !== '.' && s !== '..')
    .map((s) => clean(s, ''))
    .filter((s) => s && s !== '.' && s !== '..');
  const fb = clean(String(fallback || 'video'), 'video');
  if (!segments.length) return [fb];
  if (segments.length > MAX_DEPTH) {
    return segments.slice(0, MAX_DEPTH - 1).concat(segments.slice(MAX_DEPTH - 1).join(' '));
  }
  return segments;
}

/** 模板里用到了哪些未知变量（设置页提示用） */
function unknownVariables(template) {
  const known = new Set(VARIABLES.map((x) => x.name));
  const out = [];
  for (const m of String(template || '').matchAll(/\{([a-zA-Z]+)(?::\d{1,2})?\}/g)) {
    if (!known.has(m[1]) && !out.includes(m[1])) out.push(m[1]);
  }
  return out;
}

function itemVars(item, extra) {
  const it = item || {};
  return Object.assign({
    title: it.title || '',
    part: it.part || '',
    page: it.page || 1,
    index: it.index || it.page || 1,
    owner: it.owner || '',
    date: ymd(it.pubdate),
    bvid: it.bvid || '',
    aid: it.aid || '',
    cid: it.cid || ''
  }, extra || {});
}

/**
 * 文件名里的序号补零，让资源管理器按顺序排（第9话 → 第009话，P2 → P002）。
 * 只在明确的序号位置动手：第N话 / 第N集 / 第N期 / 第N回 / 第N章，以及单独的 P+数字。
 * @param {string} stem  文件名主干（不含扩展名）
 * @param {number} width 补到几位，2–6
 */
function padStem(stem, width) {
  const w = Math.min(6, Math.max(2, Math.round(Number(width)) || 2));
  let out = String(stem || '');
  out = out.replace(/第(\d{1,6})(话|集|期|回|章)/g, (m, num, unit) => `第${num.padStart(w, '0')}${unit}`);
  out = out.replace(/(^|[\s_\-[（(])P(\d{1,6})(?=$|[\s_\-.\])）])/g, (m, pre, num) => `${pre}P${num.padStart(w, '0')}`);
  return out;
}

/** 文件主干里最大的序号（第N话 / P N），整理时用来自动决定补几位 */
function maxNumber(stems) {
  let max = 0;
  for (const stem of stems || []) {
    const s = String(stem || '');
    for (const m of s.matchAll(/第(\d{1,6})(?:话|集|期|回|章)/g)) max = Math.max(max, Number(m[1]));
    const p = s.match(/(?:^|[\s_\-[（(])P(\d{1,6})(?=$|[\s_\-.\])）])/);
    if (p) max = Math.max(max, Number(p[1]));
  }
  return max;
}

module.exports = { VARIABLES, render, buildSegments, unknownVariables, itemVars, ymd, padStem, maxNumber };
