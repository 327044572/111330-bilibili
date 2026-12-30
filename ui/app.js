/* B站下载 · 页面 */
(function () {
  'use strict';

  const { h, $, $$, clear, invoke, on, toast, modal, busy, handleError, formatDuration, formatCount } = Kit;
  const Batch = window.BiliBatch;

  const QUALITY_OPTIONS = [
    [127, '8K 超高清'], [126, '杜比视界'], [125, 'HDR 真彩'], [120, '4K 超清'],
    [116, '1080P 60帧'], [112, '1080P 高码率'], [80, '1080P 高清'], [64, '720P 高清'],
    [32, '480P 清晰'], [16, '360P 流畅']
  ];
  const AUDIO_OPTIONS = [
    [30251, 'Hi-Res 无损（有则用）'], [30250, '杜比全景声（有则用）'],
    [30280, '192K'], [30232, '132K'], [30216, '64K']
  ];
  const LINK_HINT = /bilibili\.com|b23\.tv|bili2233\.cn|BV1[0-9A-Za-z]{9}/;
  const ITEM_FIELDS = ['id', 'pgc', 'epId', 'bvid', 'aid', 'cid', 'page', 'part', 'title', 'owner',
    'duration', 'pubdate', 'index', 'cover', 'multi', 'expand'];

  const state = {
    sources: [],
    settings: {},
    lastClip: '',
    ignoredClip: '',
    jobs: null,
    history: null,
    settingsCtl: null,
    showView: null,
    me: null,
    switchAfterLogin: false,
    loginClosedFor: '',
    anonWarned: false,
    qualityChecked: new Set(),
    retryInputs: [],
    failedJobs: new Map(),
    pendingCount: 0,
    reads: [],
    // 恢复上次列表时最多自动检测几个单集的画质：别一打开窗口就发一串请求
    autoCheckBudget: Infinity
  };

  // ---------------- 小工具 ----------------

  function fillSelect(select, options) {
    for (const [value, text] of options) select.append(h('option', { value: String(value) }, text));
  }

  function pickItem(item) {
    const out = {};
    for (const key of ITEM_FIELDS) if (item[key] !== undefined) out[key] = item[key];
    return out;
  }

  function formatDate(seconds) {
    const n = Number(seconds) || 0;
    if (!n) return '';
    const d = new Date(n * 1000);
    const pad = (x) => String(x).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  /** 读取记录用的时间（毫秒时间戳，带时分） */
  function formatTime(ms) {
    const n = Number(ms) || 0;
    if (!n) return '';
    const d = new Date(n);
    const pad = (x) => String(x).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function selectable(item) {
    return !item.unavailable;
  }

  function itemName(source, item) {
    if (source.kind === 'bangumi') return item.part || item.title;
    if (source.kind === 'video') return item.multi ? `P${item.page} ${item.part}` : item.title;
    return item.title;
  }

  // ---------------- 登录状态 ----------------

  async function refreshWhoami() {
    const el = $('#whoami');
    try {
      const me = await invoke('whoami');
      state.me = me;
      el.className = `kit-badge ${me.loggedIn ? 'ok' : 'warn'}`;
      if (me.loggedIn) {
        el.textContent = `${me.name}${me.vip ? ` · ${me.vipLabel || '大会员'}` : ''}`;
        el.title = '画质与内容权限按这个账号获取，点击可以更换账号';
      } else {
        el.textContent = '未登录（匿名）';
        el.title = me.error
          ? `读取登录状态失败：${me.error}`
          : '匿名只能下载较低画质，点击选择已登录的账号或在插件里登录';
      }
      renderLoginBanner(me);
      return me;
    } catch (err) {
      el.className = 'kit-badge';
      el.textContent = '登录状态未知';
      el.title = err.message || '';
      return null;
    }
  }

  function anonymous() {
    return !!state.me && !state.me.loggedIn && !state.me.error;
  }

  function loginTip(source) {
    if (source === 'plugin') return '插件里的 B站登录已经失效或还没登录，现在按匿名下载，点右边的按钮重新登录。';
    if (source && source !== 'none') {
      return '保持器里这个 B站账号的登录已经失效，现在按匿名下载；请在保持器里重新登录这个账号，或点右边的按钮在插件里登录。';
    }
    return '可以在下方「账号」里选择保持器里已登录的 B站账号，或点右边的按钮在插件里登录，登录后会自动改用插件内登录。';
  }

  function renderLoginBanner(me) {
    const source = (me && me.source) || 'none';
    const visible = anonymous() && state.loginClosedFor !== source;
    if (visible) {
      $('#login-text').textContent = '不登录只能拿到较低画质（一般最高 720P），1080P 要登录，'
        + `1080P 高码率 / 60 帧、4K、HDR、杜比视界、8K 还要大会员。${loginTip(source)}`;
    }
    $('#login-banner').classList.toggle('kit-hidden', !visible);
  }

  function openLogin(button) {
    state.switchAfterLogin = true;
    return busy(button, () => invoke('kit:login.open'));
  }

  /** 从横幅或画质提示里登录成功后，原来是匿名的就自动改用插件内登录 */
  async function maybeSwitchToPlugin() {
    if (!state.switchAfterLogin) return;
    try {
      const st = await invoke('kit:accounts.state');
      if (st && st.login && st.login.loggedIn) {
        state.switchAfterLogin = false;
        if ((st.source || 'none') === 'none') {
          await state.settingsCtl.save({ accountSource: 'plugin' });
          toast('已改用插件内登录的 B站账号', 'ok');
        }
      }
    } catch (e) { /* ignore */ }
  }

  // ---------------- 解析 ----------------

  function setStatus(text) {
    $('#parse-status').textContent = text || '';
  }

  // 解析出来的列表存一份：关掉窗口、退出客户端再回来就不用重新解析（一百多集要发几十次请求）
  let saveTimer = null;
  function persistSessionNow() {
    clearTimeout(saveTimer);
    saveTimer = null;
    return invoke('session.save', { sources: state.sources }).catch(() => {});
  }
  // 勾选、已下载这类零碎改动攒一下再存；解析、移除、清空这些大改动立刻存（存完再返回，免得刚解析完就退出丢了）
  function persistSessionSoon() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(persistSessionNow, 600);
  }
  window.addEventListener('pagehide', () => {
    if (saveTimer) persistSessionNow();
  });

  /** 上次的解析列表 */
  async function restoreSession() {
    let saved = null;
    try {
      saved = await invoke('session.load');
    } catch (e) {
      saved = null;
    }
    const sources = (saved && saved.sources) || [];
    if (!sources.length) {
      renderResults();
      return;
    }
    state.sources = sources;
    state.autoCheckBudget = 3;
    renderResults();
    const total = sources.reduce((n, s) => n + s.items.length, 0);
    setStatus(`已恢复上次的解析列表：${sources.length} 个来源，共 ${total} 项（不想留着就点「清空结果」）`);
  }

  async function parse(text) {
    const input = $('#input');
    const value = String(text !== undefined ? text : input.value).trim();
    if (!value) {
      toast('请先粘贴链接', 'warn');
      input.focus();
      return;
    }
    setStatus('解析中…');
    const result = await busy($('#btn-parse'), () => invoke('parse', { text: value }));
    if (!result) {
      setStatus('');
      return;
    }
    const incoming = result.sources || [];
    // 上次读过的列表：只勾选这次新出现的条目，已经读过的交给「只选未下载」
    const rereads = incoming.filter((s) => s.kind === 'list' && s.firstRead === false);
    let freshTotal = 0;
    for (const source of rereads) {
      freshTotal += Number(source.newCount) || 0;
      for (const it of source.items) it.selected = !!it.fresh && selectable(it);
    }
    state.sources = incoming.concat(state.sources.filter((s) => !incoming.some((x) => x.key === s.key)));
    renderErrors(result.errors || []);
    renderResults();
    const total = incoming.reduce((sum, s) => sum + s.items.length, 0);
    await persistSessionNow();
    await refreshReads();
    let status = incoming.length ? `解析完成：${incoming.length} 个来源，共 ${total} 项` : '';
    if (rereads.length) {
      const names = rereads.map((s) => s.owner || s.title).filter(Boolean).join('、');
      if (freshTotal) {
        status += `，发现 ${freshTotal} 条新内容（已自动勾选）`;
        toast(`「${names}」发现 ${freshTotal} 条新投稿，已自动勾选，点「下载选中」就行`, 'ok', 6000);
      } else {
        status += '，没有新内容';
        toast(`「${names}」没有新投稿（已经下载过的会自动跳过）`, 'ok');
      }
    }
    setStatus(status);
  }

  // 这些报错基本都是「没登录被拦」，UP主主页 / 收藏夹 / 稍后再看最常见
  const NEED_LOGIN = /需要登录|登录后|风控|权限|-101|-352|-412/;

  function renderErrors(errors) {
    const box = clear($('#errors'));
    if (!errors.length) return;
    const needLogin = errors.filter((e) => e.input && NEED_LOGIN.test(e.message || ''));
    if (needLogin.length && anonymous()) {
      // 登录成功后自动把这些链接再解析一遍
      state.retryInputs = needLogin.map((e) => e.input).filter(Boolean);
      const btn = h('button', { class: 'kit-btn sm primary' }, '去登录');
      btn.addEventListener('click', () => openLogin(btn));
      box.append(h('div', { class: 'kit-banner warn' },
        h('div', { class: 'kit-grow' },
          h('strong', null, `${needLogin.length} 条内容要登录才能解析`),
          h('div', { class: 'login-text' }, 'UP主主页、收藏夹、稍后再看这些内容 B站不给匿名访问，现在直接报风控或需要登录。可以点上方的「账号」选保持器里已登录的 B站账号，或点右边在这里登录，登录后会自动把这些链接重新解析一遍。')),
        h('div', { class: 'kit-row nowrap' }, btn)));
    }
    box.append(h('div', { class: 'kit-banner danger' },
      h('div', { class: 'kit-grow' },
        h('strong', null, `${errors.length} 条没有解析成功`),
        h('ul', { class: 'error-list' }, errors.slice(0, 10).map((e) => h('li', null,
          e.input ? h('span', { class: 'kit-mono' }, e.input.length > 60 ? `${e.input.slice(0, 60)}…` : e.input) : null,
          e.input ? '：' : '', e.message)))),
      h('button', {
        class: 'kit-btn sm ghost',
        onClick: () => { state.retryInputs = []; clear(box); }
      }, '关闭')));
  }

  /** 登录后把刚才因为没登录失败的链接重新解析一次 */
  async function retryPending(me) {
    const list = (state.retryInputs || []).filter(Boolean);
    state.retryInputs = [];
    if (!list.length || !me || !me.loggedIn) return;
    toast(`已登录，重新解析 ${list.length} 条链接`, 'ok', 4000);
    await parse(list.join('\n'));
  }

  // ---------------- 结果 ----------------

  let cardSyncers = [];
  let batchBarEls = null;

  function ensureBatchBar() {
    const bar = $('#batch-bar');
    if (!bar) return null;
    if (batchBarEls) return batchBarEls;
    const summaryEl = h('div', { class: 'batch-summary' });
    const onlyNewBtn = h('button', {
      class: 'kit-btn sm ghost kit-hidden',
      onClick: () => applyGlobalSelection((it) => !it.downloaded)
    }, '只选未下载');
    const countEl = h('span', { class: 'count' });
    const batchDlBtn = h('button', {
      class: 'kit-btn primary',
      id: 'btn-batch-download'
    }, '一键批量下载选中 ', countEl);
    batchDlBtn.addEventListener('click', () => startBatchDownload(batchDlBtn));
    const inner = h('div', { class: 'batch-bar-inner' },
      summaryEl,
      h('button', { class: 'kit-btn sm ghost', onClick: () => applyGlobalSelection(() => true) }, '全选'),
      h('button', { class: 'kit-btn sm ghost', onClick: () => applyGlobalSelection(() => false) }, '全不选'),
      h('button', { class: 'kit-btn sm ghost', onClick: () => applyGlobalSelection((it) => !it.selected) }, '反选'),
      onlyNewBtn,
      h('span', { class: 'kit-spacer' }),
      batchDlBtn);
    clear(bar);
    bar.append(inner);
    batchBarEls = { bar, summaryEl, onlyNewBtn, countEl, batchDlBtn };
    return batchBarEls;
  }

  function applyGlobalSelection(predicate) {
    Batch.applyBatchSelection(state.sources, predicate);
    syncAllSelectionUi();
    persistSessionSoon();
  }

  function syncBatchBar() {
    const els = ensureBatchBar();
    if (!els) return;
    if (state.sources.length < 2) {
      els.bar.classList.add('kit-hidden');
      return;
    }
    els.bar.classList.remove('kit-hidden');
    const s = Batch.summarizeSelection(state.sources);
    clear(els.summaryEl);
    els.summaryEl.append(
      `已解析 ${s.sourceCount} 个链接 · 已选中 ${s.selectedCount} / ${s.totalSelectable} 项`,
      s.selectedDownloaded ? h('span', { class: 'kit-muted' }, `（含 ${s.selectedDownloaded} 个已下载，将自动跳过）`) : null
    );
    els.onlyNewBtn.classList.toggle('kit-hidden', !s.anyDownloaded);
    els.countEl.textContent = `(${s.selectedCount})`;
    els.batchDlBtn.disabled = s.selectedCount === 0;
  }

  function syncAllSelectionUi() {
    for (const fn of cardSyncers) fn();
    syncBatchBar();
  }

  function renderResults() {
    const box = clear($('#results'));
    cardSyncers = [];
    $('#parse-empty').classList.toggle('kit-hidden', state.sources.length > 0);
    for (const source of state.sources) box.append(sourceCard(source));
    syncBatchBar();
  }

  function metaLine(source) {
    const parts = [];
    if (source.owner) parts.push(source.owner);
    if (source.kind === 'list') {
      parts.push(source.truncated
        ? `共 ${source.total} 个，已读取前 ${source.items.length} 个（可在设置里调大上限）`
        : `共 ${source.items.length} 个`);
    } else if (source.items.length > 1) {
      parts.push(`${source.items.length} ${source.kind === 'bangumi' ? '集' : '个分P'}`);
    }
    if (source.duration) parts.push(formatDuration(source.duration));
    if (source.stat) parts.push(`播放 ${formatCount(source.stat.view)} · 点赞 ${formatCount(source.stat.like)} · 弹幕 ${formatCount(source.stat.danmaku)}`);
    if (source.pubdate) parts.push(formatDate(source.pubdate));
    return parts.join(' · ');
  }

  function sourceCard(source) {
    const checks = new Map();
    const countEl = h('span', { class: 'count' });
    const dlBtn = h('button', { class: 'kit-btn primary' }, '下载选中 ', countEl);
    const sourceCb = h('input', {
      type: 'checkbox',
      class: 'source-check',
      title: '全选或取消本链接的全部条目',
      'aria-label': '选择本链接全部'
    });
    const selectedItems = () => source.items.filter((it) => it.selected && selectable(it));
    const updateCount = () => {
      const n = selectedItems().length;
      countEl.textContent = `(${n})`;
      dlBtn.disabled = n === 0;
      const st = Batch.sourceSelectionState(source);
      sourceCb.checked = st.checked;
      sourceCb.indeterminate = st.indeterminate;
      sourceCb.disabled = st.total === 0;
      for (const it of source.items) {
        const cb = checks.get(it);
        if (cb) cb.checked = !!it.selected && selectable(it);
      }
    };
    const setAll = (fn) => {
      for (const it of source.items) {
        if (!selectable(it)) continue;
        it.selected = !!fn(it);
      }
      updateCount();
      syncBatchBar();
      persistSessionSoon();
    };
    sourceCb.addEventListener('change', () => setAll(() => sourceCb.checked));
    cardSyncers.push(updateCount);
    dlBtn.addEventListener('click', () => startDownload(source, selectedItems(), dlBtn, false));

    const rows = source.items.map((it) => {
      const cb = h('input', { type: 'checkbox', 'aria-label': '选择' });
      cb.checked = !!it.selected && selectable(it);
      cb.disabled = !selectable(it);
      cb.addEventListener('change', () => {
        it.selected = cb.checked;
        updateCount();
        syncBatchBar();
        persistSessionSoon();
      });
      checks.set(it, cb);
      const name = itemName(source, it);
      const sub = source.kind === 'list'
        ? [it.owner, formatDate(it.pubdate)].filter(Boolean).join(' · ')
        : '';
      const badges = [];
      if (it.badge) badges.push(h('span', { class: `kit-badge ${it.unavailable ? 'danger' : 'warn'}` }, it.badge));
      if (it.fresh) badges.push(h('span', { class: 'kit-badge info', title: '上次读取之后新出现的投稿' }, '新'));
      if (it.downloaded) badges.push(h('span', { class: 'kit-badge ok' }, '已下载'));
      const tr = h('tr', { class: selectable(it) ? '' : 'disabled' },
        h('td', { class: 'col-check' }, cb),
        h('td', { class: 'col-index kit-muted' }, String(source.kind === 'list' ? it.index : it.page)),
        h('td', { class: 'col-title' },
          h('div', { class: 'kit-ellipsis item-title', title: name }, name),
          sub ? h('div', { class: 'kit-muted item-sub kit-ellipsis' }, sub) : null),
        h('td', { class: 'col-badges' }, badges),
        h('td', { class: 'num kit-muted col-duration' }, it.duration ? formatDuration(it.duration) : ''));
      tr.addEventListener('click', (e) => {
        if (e.target === cb || cb.disabled) return;
        cb.checked = !cb.checked;
        it.selected = cb.checked;
        updateCount();
        syncBatchBar();
        persistSessionSoon();
      });
      return tr;
    });

    const qualityBox = h('div', { class: 'kit-row quality-box kit-hidden' });
    const checkBtn = h('button', { class: 'kit-btn sm' }, '检测可用画质');
    checkBtn.addEventListener('click', () => busy(checkBtn, () => checkQualities(source, qualityBox)));

    const toolbar = h('div', { class: 'kit-row source-tools' },
      h('button', { class: 'kit-btn sm ghost', onClick: () => setAll(() => true) }, '全选'),
      h('button', { class: 'kit-btn sm ghost', onClick: () => setAll(() => false) }, '全不选'),
      h('button', { class: 'kit-btn sm ghost', onClick: () => setAll((it) => !it.selected) }, '反选'),
      source.items.some((it) => it.downloaded)
        ? h('button', { class: 'kit-btn sm ghost', onClick: () => setAll((it) => !it.downloaded) }, '只选未下载')
        : null,
      source.kind === 'list' && source.url
        ? h('button', {
          class: 'kit-btn sm ghost',
          title: '按同一个地址再读一遍，找出这段时间的新投稿（已下载的不会重复下载）',
          onClick: (e) => busy(e.currentTarget, () => parse(source.url))
        }, '重新读取')
        : null,
      checkBtn,
      source.collection
        ? h('button', {
          class: 'kit-btn sm ghost',
          title: '这个视频属于 UP主的合集，可以整个合集一起解析',
          onClick: () => parse(`https://space.bilibili.com/${source.collection.mid}/lists/${source.collection.seasonId}?type=season`)
        }, `解析整个合集「${source.collection.title}」${source.collection.count ? `（${source.collection.count}）` : ''}`)
        : null,
      h('span', { class: 'kit-spacer' }),
      dlBtn);

    const cover = source.cover
      ? h('img', { class: 'source-cover', src: source.cover, referrerpolicy: 'no-referrer', alt: '' })
      : h('div', { class: 'source-cover placeholder' }, '📺');
    const card = h('div', { class: 'kit-card source', dataset: { key: source.key } },
      h('div', { class: 'kit-card-header source-head' },
        sourceCb,
        cover,
        h('div', { class: 'kit-grow source-meta' },
          h('div', { class: 'source-title', title: source.title },
            h('span', { class: 'kit-badge brand' }, source.typeName || '视频'), ' ', source.title),
          h('div', { class: 'kit-muted source-sub' }, metaLine(source))),
        h('div', { class: 'kit-row nowrap' },
          source.url ? h('button', { class: 'kit-btn sm ghost', onClick: () => busy(null, () => invoke('kit:open.external', { url: source.url })) }, '打开原页') : null,
          h('button', {
            class: 'kit-btn sm ghost', title: '从结果里移除',
            onClick: () => {
              state.sources = state.sources.filter((s) => s !== source);
              renderResults();
              persistSessionNow();
            }
          }, '移除'))),
      source.note ? h('div', { class: 'kit-banner warn source-note' }, h('span', { class: 'kit-grow' }, source.note)) : null,
      h('div', { class: 'kit-card-body source-body' }, toolbar, qualityBox),
      h('div', { class: 'kit-card-body flush items-wrap' },
        h('table', { class: 'kit-table items' }, h('tbody', null, rows))));
    updateCount();
    // 单个视频自动检测一次画质：不用点按钮就能看到「无水印 · 720P 高清」这类结果
    const autoKey = source.key;
    if (source.kind === 'video' && source.items.length === 1
      && !state.qualityChecked.has(autoKey) && state.autoCheckBudget > 0) {
      state.qualityChecked.add(autoKey);
      state.autoCheckBudget -= 1;
      checkQualities(source, qualityBox).catch(() => state.qualityChecked.delete(autoKey));
    }
    return card;
  }

  const QUALITY_ORDER = QUALITY_OPTIONS.map(([qn]) => qn); // 已经是高 → 低

  /** 设置里的画质是固定档位：不在列表里的（电视端偶尔给别的 qn）退到不超过它的一档 */
  function settleQuality(qn) {
    const n = Number(qn) || 0;
    return QUALITY_ORDER.find((q) => q <= n) || QUALITY_ORDER[QUALITY_ORDER.length - 1];
  }

  /** 点了画质块：把这一档写进设置，再重新检测一次，让「将下载」跟着变 */
  async function applyQuality(button, box, source, patch, message) {
    const ok = await busy(button, async () => {
      await state.settingsCtl.save(patch);
      state.settings = Object.assign({}, state.settings, patch);
      return true;
    });
    if (!ok) return;
    toast(message, 'ok');
    await checkQualities(source, box).catch(() => {});
  }

  async function checkQualities(source, box) {
    const item = source.items.find((it) => it.selected && selectable(it)) || source.items.find(selectable);
    if (!item) return;
    const r = await invoke('qualities', { item: pickItem(item) });
    const tv = r.source === 'tv';
    clear(box);
    box.classList.remove('kit-hidden');
    box.append(h('span', { class: 'kit-muted' }, `「${itemName(source, item)}」当前可下载：`));
    if (tv) {
      const q = (r.picked && r.picked.name) || '';
      box.append(h('span', {
        class: 'kit-badge ok wm',
        title: '云视听电视端的流，B站没在上面烧水印。电视端档位比网页端低，最高一般到 720P。'
      }, q ? `无水印 · ${q}` : '无水印源'));
    } else {
      box.append(h('span', {
        class: 'kit-badge warn wm',
        title: '网页端的流，B站把 UP主昵称和 bilibili 标志烧进了画面。想要无水印请在设置里勾选「无水印（约 720P）」。'
      }, '有水印'));
    }
    // 画质块：点一下就按这一档下载。电视端只列它真给得起的档位，网页端带上登录 / 大会员锁
    for (const q of r.qualities || []) {
      if (tv && !q.available) continue;
      const codecs = (r.codecs && r.codecs[q.qn]) || [];
      if (!q.available) {
        box.append(h('span', { class: 'kit-chip locked', title: '需要登录或大会员' }, `🔒 ${q.name}`));
        continue;
      }
      const current = !!r.picked && r.picked.qn === q.qn;
      const chip = h('span', {
        class: `kit-chip pick${current ? ' active' : ''}`,
        title: current
          ? '当前就是这一档'
          : `点一下改用 ${q.name} 下载${codecs.length ? `（${codecs.join(' / ')}）` : ''}${tv ? '，仍然是无水印的流' : ''}`
      }, q.name);
      if (!current) {
        chip.addEventListener('click', () => applyQuality(chip, box, source, { quality: settleQuality(q.qn) },
          `下载画质已设为 ${q.name}${tv ? '（无水印）' : ''}`));
      }
      box.append(chip);
    }
    if (r.picked) {
      box.append(h('span', { class: 'kit-muted picked' },
        `按当前设置将下载：${r.picked.name}${r.picked.codec ? ` · ${r.picked.codec}` : ''}${r.picked.audio ? ` · 音质 ${r.picked.audio}` : ''}${tv ? '（无水印）' : '（带水印）'}`));
    }
    // 电视端档位低：网页端有更高的档位时直接给个切换入口，不用自己去设置里翻
    if (tv && r.web && r.web.top && (!r.picked || r.web.top.qn > r.picked.qn)) {
      const btn = h('button', { class: 'kit-btn sm' }, `改用网页端（${r.web.top.name}）`);
      btn.addEventListener('click', () => applyQuality(btn, box, source,
        { noWatermark: false, quality: settleQuality(r.web.top.qn) },
        `已改用网页端：${r.web.top.name}，画面会带 UP主水印`));
      box.append(h('div', { class: 'lock-tip' },
        h('span', { class: 'kit-badge' }, '画质'),
        h('span', null, `电视端（无水印）最高到 ${(r.picked && r.picked.name) || '720P'}，网页端能到更高的 ${r.web.top.name}，代价是画面里有 UP主昵称和 bilibili 标志。`),
        btn));
    }
    // 电视端列表里的高档位是它本来就不给，不是登录锁，所以只对网页端提示登录
    const locked = tv ? [] : (r.qualities || []).filter((q) => !q.available);
    if (!locked.length) return;
    if (anonymous()) {
      const btn = h('button', { class: 'kit-btn sm primary' }, '去登录');
      btn.addEventListener('click', () => openLogin(btn));
      box.append(h('div', { class: 'lock-tip' },
        h('span', { class: 'kit-badge warn' }, '未登录'),
        h('span', null, `带 🔒 的 ${locked.length} 档画质要登录后才能下载（部分还要大会员），登录后重新点「检测可用画质」。`),
        btn));
    } else if (state.me && state.me.loggedIn && !state.me.vip) {
      box.append(h('div', { class: 'lock-tip kit-muted' }, '带 🔒 的画质需要大会员，下载时会自动降到当前账号能下载的最高一档。'));
    }
  }

  async function startDownload(source, items, button, force) {
    if (!items.length) {
      toast('请先勾选要下载的内容', 'warn');
      return;
    }
    const folder = source.kind === 'list' ? (source.folder || source.title || '') : '';
    const r = await busy(button, () => invoke('download', { items: items.map(pickItem), folder, force: !!force }));
    if (!r) return;
    const duplicateCount = (r.duplicates && r.duplicates.length) || 0;
    const skippedCount = (r.skipped && r.skipped.length) || 0;
    if (r.started && anonymous() && state.settings.mode !== 'audio' && !state.anonWarned) {
      state.anonWarned = true;
      toast(Batch.batchSummaryText({ started: r.started, skippedCount, duplicateCount, anonymousWarn: true }), 'warn', 6000);
    } else if (r.started || duplicateCount) {
      toast(Batch.batchSummaryText({ started: r.started, skippedCount, duplicateCount }), r.started ? 'ok' : 'warn');
    }
    if (r.skipped && r.skipped.length) {
      const again = await modal({
        title: `${r.skipped.length} 个已经下载过`,
        body: h('div', null,
          h('p', { style: { marginTop: 0 } }, '这些内容之前已经下载过，文件也还在，所以跳过了：'),
          h('ul', { class: 'skip-list' }, r.skipped.slice(0, 8).map((s) => h('li', { class: 'kit-ellipsis', title: s.path }, s.title))),
          r.skipped.length > 8 ? h('div', { class: 'kit-muted' }, `……另有 ${r.skipped.length - 8} 个`) : null),
        actions: [
          { text: '知道了', value: false },
          { text: '仍然重新下载', kind: 'primary', value: true }
        ]
      });
      if (again) {
        const r2 = await busy(null, () => invoke('download', { items: r.skipped.map((s) => s.item), folder, force: true }));
        if (r2 && r2.started) toast(`已加入 ${r2.started} 个下载任务`, 'ok');
      }
    }
  }

  async function startBatchDownload(button) {
    const plan = Batch.buildBatchGroups(state.sources, state.settings.mode, pickItem);
    if (!plan.groups.length) {
      toast('请先勾选要下载的内容', 'warn');
      return;
    }
    const r = await busy(button, () => invoke('download.batch', { groups: plan.groups, force: false }));
    if (!r) return;
    const duplicateCount = plan.duplicateCount + ((r.duplicates && r.duplicates.length) || 0);
    const skippedCount = (r.skipped && r.skipped.length) || 0;
    const anonWarn = r.started > 0 && anonymous() && state.settings.mode !== 'audio' && !state.anonWarned;
    if (anonWarn) state.anonWarned = true;
    const msg = Batch.batchSummaryText({ started: r.started, skippedCount, duplicateCount, anonymousWarn: anonWarn });
    toast(msg, r.started > 0 && !anonWarn ? 'ok' : 'warn', anonWarn || skippedCount || duplicateCount ? 6000 : 3500);
    if (r.skipped && r.skipped.length) {
      const again = await modal({
        title: `${r.skipped.length} 个已经下载过`,
        body: h('div', null,
          h('p', { style: { marginTop: 0 } }, '这些内容之前已经下载过，文件也还在，所以跳过了：'),
          h('ul', { class: 'skip-list' }, r.skipped.slice(0, 8).map((s) => h('li', { class: 'kit-ellipsis', title: s.path }, s.title))),
          r.skipped.length > 8 ? h('div', { class: 'kit-muted' }, `……另有 ${r.skipped.length - 8} 个`) : null),
        actions: [
          { text: '知道了', value: false },
          { text: '仍然重新下载', kind: 'primary', value: true }
        ]
      });
      if (again) {
        const redoGroups = Batch.groupSkippedByFolder(r.skipped);
        const r2 = await busy(null, () => invoke('download.batch', { groups: redoGroups, force: true }));
        if (r2 && r2.started) {
          toast(Batch.batchSummaryText({
            started: r2.started,
            duplicateCount: (r2.duplicates && r2.duplicates.length) || 0
          }), 'ok');
        }
      }
    }
  }

  let marksTimer = null;
  function refreshMarksSoon() {
    clearTimeout(marksTimer);
    marksTimer = setTimeout(() => refreshMarks().catch(() => {}), 400);
  }

  async function refreshMarks() {
    const all = [];
    for (const s of state.sources) for (const it of s.items) all.push(it);
    if (!all.length) return;
    const ids = new Set(await invoke('downloaded', { items: all.map(pickItem) }));
    let changed = false;
    for (const it of all) {
      const next = ids.has(it.id);
      if (!!it.downloaded !== next) {
        it.downloaded = next;
        changed = true;
      }
    }
    if (changed) {
      renderResults();
      persistSessionSoon();
    }
  }

  // ---------------- 最近读取 ----------------

  async function refreshReads() {
    try {
      const r = await invoke('reads.list');
      state.reads = (r && r.entries) || [];
    } catch (e) {
      state.reads = []; // 记录读不到就先当空，不影响解析和下载
    }
    renderReads();
  }

  function renderReads() {
    const box = clear($('#reads'));
    const all = $('#btn-reads-all');
    if (all) all.disabled = !state.reads.length;
    if (!state.reads.length) {
      box.append(h('div', { class: 'reads-empty kit-muted' },
        '还没有读取记录。解析过的 UP主投稿、收藏夹、合集会记在这里，下次点「重新读取」就能找回新投稿，已经下过的不会重复下载。'));
      return;
    }
    for (const entry of state.reads) box.append(readRow(entry));
  }

  function readRow(entry) {
    const re = h('button', { class: 'kit-btn sm', title: '按同一个地址再读一遍，找出这段时间的新内容' }, '重新读取');
    re.addEventListener('click', () => busy(re, () => parse(entry.url)));
    const view = h('button', { class: 'kit-btn sm ghost', title: '直接调出上次读取的名单，不重新联网' }, '查看名单');
    view.addEventListener('click', () => openStored(entry, view));
    const del = h('button', { class: 'kit-btn sm ghost danger', title: '不再记这一条' }, '移除');
    del.addEventListener('click', () => removeRead(entry));
    const bits = [`共 ${entry.count} 个`];
    if (entry.truncated) bits.push('受读取上限限制');
    if (entry.readAt) bits.push(`上次读取 ${formatTime(entry.readAt)}`);
    const cover = entry.cover
      ? h('img', { class: 'read-cover', src: entry.cover, referrerpolicy: 'no-referrer', alt: '' })
      : h('div', { class: 'read-cover placeholder' }, '📺');
    return h('div', { class: 'read-item', dataset: { key: entry.key } },
      cover,
      h('div', { class: 'read-main' },
        h('div', { class: 'read-title kit-ellipsis', title: entry.title },
          h('span', { class: 'kit-badge brand' }, entry.typeName || '列表'), ' ', entry.title),
        h('div', { class: 'read-sub kit-ellipsis' }, bits.join(' · '))),
      entry.newCount ? h('span', { class: 'kit-badge ok' }, `上次新增 ${entry.newCount}`) : null,
      h('div', { class: 'read-actions' }, re, view, del));
  }

  /** 查看名单：直接用上次读到的快照，不重新联网；只勾选还没下载过的 */
  async function openStored(entry, button) {
    const r = await busy(button, () => invoke('reads.view', { key: entry.key }));
    if (!r || !r.source) {
      toast('这条读取记录已经过期了，点「重新读取」重新读一遍', 'warn');
      await refreshReads();
      return;
    }
    const source = r.source;
    const ids = new Set(await invoke('downloaded', { items: source.items.map(pickItem) }));
    for (const it of source.items) {
      it.downloaded = ids.has(it.id);
      it.selected = !it.downloaded && selectable(it);
    }
    state.sources = [source].concat(state.sources.filter((s) => s.key !== source.key));
    renderResults();
    await persistSessionNow();
    const left = source.items.filter((it) => it.selected).length;
    setStatus(left
      ? `已调出上次读取的「${source.title}」：共 ${source.items.length} 个，已勾选还没下载的 ${left} 个（想找新投稿就点「重新读取」）`
      : `已调出上次读取的「${source.title}」：共 ${source.items.length} 个，都已经下载过了`);
  }

  async function removeRead(entry) {
    const yes = await modal({
      title: '移除这条读取记录？',
      body: h('div', null,
        h('p', { style: { marginTop: 0 } }, `「${entry.title}」会从「最近读取」里去掉，页面上的列表不受影响。之后还想读它，重新粘贴链接解析一次就行。`)),
      actions: [{ text: '取消', value: false }, { text: '移除', kind: 'danger', value: true }]
    });
    if (!yes) return;
    await invoke('reads.remove', { key: entry.key }).catch(() => {});
    await refreshReads();
  }

  // ---------------- 失败的任务 ----------------

  /** 任务页顶部：有一批任务失败时给个一键重试，省得在几百行里一个个找 */
  function renderJobFailed() {
    const box = $('#job-failed');
    if (!box) return;
    const list = Array.from(state.failedJobs.values());
    if (!list.length) {
      box.classList.add('kit-hidden');
      clear(box);
      return;
    }
    box.classList.remove('kit-hidden');
    clear(box);
    box.append(
      h('span', { class: 'login-text' }, `${list.length} 个任务失败（批量下载时常见于 B站风控或网络抖动），可以一键重试。`),
      h('button', { class: 'kit-btn sm primary', onClick: (e) => retryFailed(e.currentTarget) }, '重试失败的'),
      h('button', {
        class: 'kit-btn sm ghost',
        onClick: () => { state.failedJobs.clear(); renderJobFailed(); }
      }, '忽略')
    );
  }

  async function retryFailed(button) {
    // 事件里的任务对象只保证有基本字段，重试要用的 payload 以任务列表为准
    const shown = new Set(Array.from(state.failedJobs.keys()));
    let jobs = [];
    try {
      jobs = (await invoke('kit:jobs.list')) || [];
    } catch (err) {
      handleError(err);
      return;
    }
    jobs = jobs.filter((j) => j && (shown.size ? shown.has(j.id) : j.state === 'error'));
    const items = [];
    for (const job of jobs) {
      const payload = (job.retry && job.retry.payload) || {};
      const list = Array.isArray(payload.items) ? payload.items : payload.item ? [payload.item] : [];
      for (const it of list) if (it) items.push(pickItem(it));
    }
    if (!items.length) {
      toast('这些任务没有可重试的内容', 'warn');
      return;
    }
    const r = await busy(button, () => invoke('download', { items, force: true }));
    if (!r) return;
    if (!r.started) {
      toast('没能重新加入任务，可以到解析页再下载一次', 'warn');
      return;
    }
    for (const job of jobs) state.failedJobs.delete(job.id);
    renderJobFailed();
    toast(`已重新加入 ${r.started} 个任务`, 'ok');
  }

  // ---------------- 上次没下完的 ----------------

  let pendingTimer = null;
  function refreshPendingSoon() {
    clearTimeout(pendingTimer);
    pendingTimer = setTimeout(() => refreshPending().catch(() => {}), 500);
  }

  /** 任务页顶部：上次退出时还没下完的条目（不会自动开下或建空目录），一键接着下或彻底清理 */
  async function refreshPending() {
    const box = $('#job-pending');
    if (!box) return;
    let info = null;
    try {
      info = await invoke('pending');
    } catch (e) {
      return;
    }
    const n = Number(info && info.count) || 0;
    const hostStaleCount = Number(info && info.hostStaleCount) || 0;
    state.pendingCount = n;
    clear(box);
    if (!n && !hostStaleCount) {
      box.classList.add('kit-hidden');
      return;
    }
    const failed = Number(info.failed) || 0;
    box.classList.remove('kit-hidden');
    const titleText = n
      ? `上次还有 ${n} 个未完成任务${failed ? `（其中 ${failed} 个上次失败了）` : ''}`
      : `检测到客户端「下载中心」仍有 ${hostStaleCount} 条旧版残留失败记录`;
    const descParts = [];
    if (n) {
      descParts.push('启动软件不会自动恢复这些旧任务，也不会自动新建空文件夹（超过 7 天会自动清除）。需要接着下就点「继续下载」，不需要直接点「一键清理残留」即可，无需卸载重装。');
    }
    if (hostStaleCount) {
      descParts.push(`另外，客户端左下角「下载中心」里还有 ${hostStaleCount} 条更新前遗留的失败/暂停记录——请在下载中心点一次「清除/删除」，即可彻底停止重启时重新建出旧空文件夹（无需卸载软件）。`);
    }
    const actions = [];
    if (n) {
      actions.push(h('button', { class: 'kit-btn sm primary', onClick: (e) => resumePending(e.currentTarget) }, '继续下载'));
    }
    actions.push(h('button', { class: 'kit-btn sm ghost', onClick: (e) => cleanupResiduals(e.currentTarget) }, '一键清理残留'));
    box.append(
      h('span', { class: 'kit-grow' },
        h('strong', null, titleText),
        h('div', { class: 'login-text' }, descParts.join(' '))),
      h('div', { class: 'kit-row nowrap' }, ...actions));
  }

  async function cleanupResiduals(button) {
    const r = await busy(button, () => invoke('cleanup.residuals'));
    if (!r) return;
    state.failedJobs.clear();
    renderJobFailed();
    if (state.jobs && typeof state.jobs.refresh === 'function') {
      await state.jobs.refresh().catch(() => {});
    }
    await refreshPending();
    const parts = [];
    if (r.clearedPending) parts.push(`清理 ${r.clearedPending} 条未完成队列`);
    if (r.clearedJobs) parts.push(`清除 ${r.clearedJobs} 条已结束/失败任务`);
    if (r.removedEmptyDirs) parts.push(`删除 ${r.removedEmptyDirs} 个空白文件夹`);
    if (r.hostStaleCount) {
      toast(`${parts.length ? `${parts.join('，')}；` : ''}客户端左下角「下载中心」仍有 ${r.hostStaleCount} 条旧版失败记录，请在下载中心点「清除」即可彻底停刷空目录（无需卸载软件）`, 'warn', 8000);
      return;
    }
    toast(parts.length ? `已清理：${parts.join('，')}` : '当前没有残留任务或空白文件夹', 'ok', 4500);
  }

  async function resumePending(button) {
    const r = await busy(button, () => invoke('pending.resume'));
    if (!r) return;
    if (r.started) toast(`已重新加入 ${r.started} 个下载任务`, 'ok');
    else if (r.skipped) toast('这些内容都已经下载好了', 'ok');
    else toast('没有可以继续的下载', 'warn');
    await refreshPending();
  }

  // ---------------- 整理文件名 ----------------

  /** 已下载文件里的「第N话 / PN」补成统一位数，资源管理器里按集数排 */
  async function organizeFiles() {
    const yes = await modal({
      title: '整理文件名，按集数排序',
      body: h('div', null,
        h('p', { style: { marginTop: 0 } }, '把保存目录里已经下载好的文件改名：「第12话」补成「第012话」，「P2」补成「P02」，资源管理器里就按集数排。'),
        h('p', { class: 'kit-muted' }, '补几位按这个目录里最大的集数算（1280 集就是「第0001话」「P0002」）。只改名字，不动文件内容；目标名字已经存在（比如同一集正在下载）的会跳过。其他文件不受影响。')),
      actions: [{ text: '取消', value: false }, { text: '开始整理', kind: 'primary', value: true }]
    });
    if (!yes) return;
    const r = await busy(null, () => invoke('organize', {}));
    if (!r) return;
    if (!r.renamed) {
      toast(r.skipped ? `${r.skipped} 个文件的目标名已存在，没有改名` : '没有需要整理的文件', 'warn');
      return;
    }
    toast(`整理完成：改名 ${r.renamed} 个${r.skipped ? `，跳过 ${r.skipped} 个` : ''}`, 'ok');
  }

  // ---------------- 剪贴板 ----------------

  async function checkClipboard() {
    if (!state.settings.watchClipboard) return;
    let text = '';
    try {
      text = String(await invoke('kit:clipboard.read') || '').trim();
    } catch (e) {
      return;
    }
    if (!text || text.length > 5000 || !LINK_HINT.test(text)) return;
    if (text === state.lastClip || text === state.ignoredClip) return;
    if ($('#input').value.includes(text)) return;
    state.lastClip = text;
    $('#clip-text').textContent = `剪贴板里有 B站链接：${text.length > 80 ? `${text.slice(0, 80)}…` : text}`;
    $('#clip-banner').classList.remove('kit-hidden');
  }

  // ---------------- 设置页 ----------------

  let lastTemplateInput = null;
  let previewTimer = null;

  function updatePreviewSoon() {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(() => updatePreview().catch(() => {}), 200);
  }

  async function updatePreview() {
    const r = await invoke('namingPreview', { nameTemplate: $('#tpl-name').value, pageTemplate: $('#tpl-page').value });
    $('#preview-single').textContent = r.single;
    $('#preview-multi').textContent = r.multi;
    const warn = $('#tpl-warn');
    warn.classList.toggle('kit-hidden', !r.unknown.length);
    warn.textContent = r.unknown.length ? `模板里有不认识的变量：${r.unknown.map((x) => `{${x}}`).join('、')}，会被当作空白` : '';
    const vars = $('#tpl-vars');
    if (!vars.childElementCount) {
      for (const v of r.variables) {
        vars.append(h('button', {
          class: 'kit-chip', type: 'button', title: v.desc,
          onClick: () => insertVariable(`{${v.name}}`)
        }, `{${v.name}} ${v.desc}`));
      }
    }
  }

  function insertVariable(token) {
    const input = lastTemplateInput || $('#tpl-name');
    const start = input.selectionStart == null ? input.value.length : input.selectionStart;
    const end = input.selectionEnd == null ? input.value.length : input.selectionEnd;
    input.value = input.value.slice(0, start) + token + input.value.slice(end);
    input.focus();
    input.setSelectionRange(start + token.length, start + token.length);
    input.dispatchEvent(new Event('change'));
    updatePreviewSoon();
  }

  // ---------------- 启动 ----------------

  async function main() {
    fillSelect($('#opt-quality'), QUALITY_OPTIONS);
    fillSelect($('#opt-audio'), AUDIO_OPTIONS);
    await Kit.init();
    Kit.tabs(document, (view) => {
      if (view === 'history' && state.history) state.history.refresh().catch(() => {});
      if (view === 'settings') updatePreviewSoon();
    });

    state.settingsCtl = await Kit.bindSettings(document);
    state.settings = state.settingsCtl.get();
    on('settings', (s) => {
      const prev = state.settings;
      state.settings = s;
      if (prev.accountSource !== s.accountSource) refreshWhoami();
      if (prev.mode !== s.mode) refreshMarksSoon();
      if (prev.noWatermark !== s.noWatermark) {
        state.qualityChecked.clear();
        renderResults();
      }
    });
    on('accounts', async () => {
      const me = await refreshWhoami();
      await maybeSwitchToPlugin();
      await retryPending(me);
    });
    on('parse-progress', (p) => {
      if (p && p.loaded) setStatus(`正在读取列表… 已读取 ${p.loaded}${p.total ? ` / ${p.total}` : ''}`);
    });
    on('job', (job) => {
      if (!job || !job.id) return;
      if (job.state === 'error') state.failedJobs.set(job.id, job);
      else if (job.state === 'queued' || job.state === 'running' || job.state === 'done') state.failedJobs.delete(job.id);
      renderJobFailed();
      if (job.state === 'done') refreshMarksSoon();
      refreshPendingSoon();
    });

    await Kit.mountAccountPicker($('#account'));
    state.jobs = await Kit.mountJobs($('#jobs'), {
      emptyText: '在「解析下载」页勾选内容并点「下载选中」后，进度会显示在这里。',
      onChange: (c) => {
        const el = $('#job-count');
        el.textContent = c.active ? String(c.active) : '';
        el.classList.toggle('kit-hidden', !c.active);
      }
    });
    state.history = await Kit.mountHistory($('#history'), { emptyText: '下载完成的视频会记在这里，也用来判断是否重复下载。' });
    await Kit.mountTools($('#tools'));
    // 窗口重开时把已经失败的任务也带出来，方便直接重试
    try {
      const prev = await invoke('kit:jobs.list');
      for (const job of prev || []) if (job && job.state === 'error') state.failedJobs.set(job.id, job);
      renderJobFailed();
    } catch (e) { /* 列表拿不到就算了 */ }

    $('#btn-parse').addEventListener('click', () => parse());
    $('#input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) parse();
    });
    $('#btn-paste').addEventListener('click', () => busy($('#btn-paste'), async () => {
      const text = String(await invoke('kit:clipboard.read') || '').trim();
      if (!text) {
        toast('剪贴板是空的', 'warn');
        return;
      }
      $('#input').value = text;
      await parse(text);
    }));
    $('#btn-clear').addEventListener('click', () => {
      state.sources = [];
      state.autoCheckBudget = Infinity;
      renderErrors([]);
      renderResults();
      setStatus('');
      persistSessionNow();
    });
    $('#whoami').addEventListener('click', () => {
      if (state.showView) state.showView('parse');
      $('#account').scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
    $('#login-open').addEventListener('click', () => openLogin($('#login-open')));
    $('#login-close').addEventListener('click', () => {
      state.loginClosedFor = (state.me && state.me.source) || 'none';
      $('#login-banner').classList.add('kit-hidden');
    });
    $('#btn-clear-jobs').addEventListener('click', () => busy(null, () => state.jobs.clearFinished()));
    const btnCleanJobs = $('#btn-cleanup-residuals');
    if (btnCleanJobs) btnCleanJobs.addEventListener('click', () => cleanupResiduals(btnCleanJobs));
    const btnCleanSettings = $('#btn-cleanup-residuals-settings');
    if (btnCleanSettings) btnCleanSettings.addEventListener('click', () => cleanupResiduals(btnCleanSettings));
    $('#btn-reset-dir').addEventListener('click', () => busy(null, () => state.settingsCtl.save({ downloadDir: '' })));
    $('#btn-organize').addEventListener('click', () => organizeFiles());
    // 全部重新读取：把所有记录过的列表按原地址重读一遍，一次找出所有新投稿
    $('#btn-reads-all').addEventListener('click', (e) => busy(e.currentTarget, () => {
      const urls = state.reads.map((x) => x.url).filter(Boolean);
      if (!urls.length) {
        toast('还没有可以重新读取的记录', 'warn');
        return undefined;
      }
      return parse(urls.join('\n'));
    }));
    $('#clip-parse').addEventListener('click', () => {
      $('#clip-banner').classList.add('kit-hidden');
      $('#input').value = state.lastClip;
      parse(state.lastClip);
    });
    $('#clip-ignore').addEventListener('click', () => {
      state.ignoredClip = state.lastClip;
      $('#clip-banner').classList.add('kit-hidden');
    });
    for (const input of $$('.tpl')) {
      input.addEventListener('focus', () => { lastTemplateInput = input; });
      input.addEventListener('input', updatePreviewSoon);
    }
    window.addEventListener('focus', () => checkClipboard());

    await Promise.all([refreshWhoami(), updatePreview().catch(() => {})]);
    await restoreSession();
    await refreshReads();
    // 上次退出时还有没下完的：进任务页就能接着下，这里先提一句
    await refreshPending().catch(() => {});
    if (state.pendingCount) {
      toast(`上次还有 ${state.pendingCount} 个没下完，在「任务」页点「继续下载」可以接着下`, 'warn', 7000);
    }
    checkClipboard();
    window.__biliReady = true;
  }

  main().catch((err) => {
    handleError(err);
    window.__biliReady = true;
  });
})();
