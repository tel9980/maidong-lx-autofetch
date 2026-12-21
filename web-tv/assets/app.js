'use strict';
const $ = (s) => document.querySelector(s);
// 访问鉴权：若页面地址带 ?token=，后续所有请求自动带上（localStorage 记住）
const URL_TOKEN = new URLSearchParams(location.search).get('token');
if (URL_TOKEN) { try { localStorage.setItem('md_access_token', URL_TOKEN); } catch (_) {} }
const ACCESS_TOKEN = URL_TOKEN || (() => { try { return localStorage.getItem('md_access_token') || ''; } catch (_) { return ''; } })();
const withToken = (u) => {
  if (!ACCESS_TOKEN) return u;
  return u + (u.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(ACCESS_TOKEN);
};
const api = (p, opt = {}) => fetchTimeout(withToken(p), opt).then(async (r) => {
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
  return j;
});
// 统一请求超时：NAS 卡住时不要让「加载中」永久停留（老人以为死机）。
// 老电视 WebView 可能没有 AbortController / Promise.finally，做能力检测降级，不让整个 app 崩。
const REQUEST_TIMEOUT_MS = 8000;
function fetchTimeout(url, opt = {}) {
  const canAbort = typeof AbortController !== 'undefined';
  const ctrl = canAbort ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS) : null;
  const finalOpts = Object.assign({}, opt, ctrl ? { signal: opt.signal || ctrl.signal } : {});
  const p = fetch(url, finalOpts);
  const clear = () => { if (timer) clearTimeout(timer); };
  return typeof p.finally === 'function' ? p.finally(clear) : p.then(
    (r) => { clear(); return r; },
    (e) => { clear(); throw e; },
  );
}
// 带 ETag 的轮询请求：服务端返回 304 时直接用上次的数据，省流量也省服务端序列化
const apiCache = new Map();
async function apiCached(p) {
  const prev = apiCache.get(p);
  const headers = {};
  if (prev && prev.etag) headers['If-None-Match'] = prev.etag;
  const r = await fetchTimeout(withToken(p), { headers });
  if (r.status === 304 && prev) return prev.data;
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
  apiCache.set(p, { etag: r.headers.get('etag') || '', data: j });
  return j;
}
const esc = (v) => String(v || '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

let currentSong = null, lyricLines = [], vocalOn = true, lyricCurTime = 0;
let subPage = null, subTitle = '';
let modalOpen = false; // 弹窗（二维码/调音/已点）是否打开：返回键第一优先级是关弹窗
let liveChannels = [], liveGroups = [], liveMeta = {};
let liveGroup = '全部', liveKeyword = '', livePage = 1, livePlaying = null;
let liveFocusPending = false; // 开机进直播时，频道表首次渲染后把焦点落到第一个频道
const LIVE_PAGE_SIZE = 20;
let liveHls = null;
let libSongs = [], libPage = 1, libTotal = 1;
const PAGE_SIZE = 30;
let playCounts = {};
try { playCounts = JSON.parse(localStorage.getItem('md_playcounts') || '{}'); } catch (_) {}
let favs = {};
try { favs = JSON.parse(localStorage.getItem('md_favs') || '{}'); } catch (_) {}
const favKey = (s) => s.songId + '|' + (s.title || '') + '|' + (s.singer || '');

function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.style.display = 'block';
  clearTimeout(t._h); t._h = setTimeout(() => { t.style.display = 'none'; }, 2200);
}

// ---------- 页面切换 ----------
function showHome() {
  closeModals();
  stopLivePlayback();
  subPage = null;
  $('#home').classList.add('show'); $('#subpage').classList.remove('show');
  notifyPageState('home');
}
// 把当前页面状态同步给 APK 壳（遥控器返回键据此判断回首页还是退出）。
function notifyPageState(name) {
  try { if (window.mdBridge && window.mdBridge.onPage) window.mdBridge.onPage(name); } catch (_) {}
}
// 弹窗状态同步给 APK：APK 返回键据此先关弹窗、不切页。
function notifyModalState(open) {
  modalOpen = open;
  try { if (window.mdBridge && window.mdBridge.onModal) window.mdBridge.onModal(open); } catch (_) {}
}
function openModal(sel) {
  $('#mask').classList.add('show');
  $(sel).classList.add('show');
  notifyModalState(true);
  const first = $(sel).querySelector('.focusable, button, input, [tabindex]');
  if (first) first.focus();
}
function showSub(name, title) {
  closeModals();
  if (batchMode) { batchMode = false; batchSel.clear(); setBatchUI(false); }
  subPage = name; subTitle = title;
  $('#home').classList.remove('show'); $('#subpage').classList.add('show');
  $('#crumbCur').textContent = '‹ ' + title;
  $('#kbArea').style.display = (name === 'song' || name === 'singer') ? 'flex' : 'none';
  $('#subCats').classList.remove('show'); $('#subCats').innerHTML = '';
  $('#songList').style.display = 'none'; $('#songList').innerHTML = '';
  $('#gridWrap').style.display = 'none'; $('#grid').innerHTML = '';
  $('#pager').style.display = 'none';
  const live = (name === 'live');
  $('#liveCats').style.display = live ? 'flex' : 'none';
  $('#liveSearch').style.display = live ? 'block' : 'none';
  $('#liveList').style.display = live ? 'block' : 'none';
  $('#livePager').style.display = live ? 'flex' : 'none';
  $('#liveVideo').style.display = 'none';
  $('#liveEmpty').style.display = live ? 'flex' : 'none';
  enterPage(name);
  notifyPageState(name);
}
function enterPage(name) {
  if (name === 'rank') renderBoards();
  else if (name === 'song' || name === 'singer') { $('#songList').style.display = 'block'; $('#songList').innerHTML = '<div class="empty">用左侧键盘输入并按「搜索」</div>'; }
  else if (name === 'local') { loadLibrary(1); }
  else if (name === 'chang') renderChang();
  else if (name === 'fav') renderFavs();
  else if (name === 'cat') renderCatRoot();
  else if (name === 'live') loadLiveChannels();
}
document.querySelectorAll('#home .card').forEach((c) => {
  c.addEventListener('click', () => {
    const g = c.dataset.go;
    if (g === 'rank') showSub('rank', '排行榜');
    else if (g === 'song') showSub('song', '歌名');
    else if (g === 'singer') showSub('singer', '歌星');
    else if (g === 'local') showSub('local', '本地曲库');
    else if (g === 'chang') showSub('chang', '常唱');
    else if (g === 'fav') showSub('fav', '收藏');
    else if (g === 'cat') showSub('cat', '分类');
    else if (g === 'live') showSub('live', '电视直播');
  });
});
$('#crumbHome').addEventListener('click', showHome);
$('#btnBack').addEventListener('click', showHome);
$('#btnSearchTop').addEventListener('click', () => showSub('song', '歌名'));
$('#btnBatch').addEventListener('click', enterBatch);
$('#btnSelAll').addEventListener('click', () => {
  if (batchSel.size >= lastSongs.length) batchSel.clear();
  else lastSongs.forEach((s) => batchSel.set(selKey(s), s));
  renderSongs(lastSongs);
});
$('#btnBatchOk').addEventListener('click', batchDownload);
$('#btnBatchCancel').addEventListener('click', exitBatch);

// ---------- 全库批量下载（muse.db + 最常唱优先） ----------
let bulkPollTimer = null;
function renderBulk(st) {
  const info = $('#bulkInfo'), detail = $('#bulkDetail'), bar = $('#bulkBar');
  if (!st.muse && !st.catalog) {
    info.innerHTML = '⚠ 未找到 muse.db —— 请先把手机上的 <b>/storage/emulated/0/MaidongKTV/database/muse.db</b><br>拷贝到服务器 <b>data</b> 目录，然后点「导入 muse.db」';
    detail.textContent = '';
    bar.style.width = '0';
    return;
  }
  const rangeTxt = (st.from && st.to) ? ` · 区间 第 ${st.from} ~ ${st.to} 首` : '';
  info.innerHTML = `曲库目录：<b>${st.catalog}</b> 首（已按最常唱排序）` + rangeTxt +
    (st.stopping ? ' · <span style="color:#ffb54d">停止中…（正在中断在途下载）</span>'
      : st.running ? ' · <span style="color:var(--accent)">下载中…</span>' : (st.total ? ' · 已停止' : ''));
  let phaseTxt = '';
  if (st.phase === 'scan') {
    phaseTxt = ` · <span style="color:var(--accent)">扫库中 ${st.scanned}/${st.scanTotal}（在库 ${st.have} · 损坏 ${st.invalid}）</span>`;
    bar.style.width = (st.scanTotal ? Math.round(st.scanned / st.scanTotal * 100) : 0) + '%';
    detail.innerHTML = `正在扫描下载目录、删除无用文件并校验完整性，扫完自动补下缺失/损坏的歌曲…`;
    return;
  }
  if (st.mode === 'scan' && st.scanTotal) {
    phaseTxt = ` · 扫库结果：在库 <b>${st.have}</b> · 损坏 <b>${st.invalid}</b> · 已删无用 <b>${st.removed || 0}</b>${st.etsStripped ? ` · 剥头修复 <b>${st.etsStripped}</b>` : ''} · 待补 <b>${st.total}</b>`;
  }
  if (st.mode === 'mv') {
    phaseTxt = ` · MV补下：成功 <b>${st.done}</b> · 跳过反盗版 <b>${st.stubbed || 0}</b> · 失败 <b>${st.failed}</b>` +
      (st.running ? ' · <span style="color:var(--accent)">补下中…</span>' : ' · 已结束');
  }
  if (st.antipiracy) phaseTxt += ` · 反盗版记录 <b>${st.antipiracy}</b> 首`;
  if (st.failedLog) phaseTxt += ` · 失败记录 <b>${st.failedLog}</b> 首`;
  phaseTxt += '<span style="opacity:.55;font-size:11px">（记录：data/bulk-antipiracy.txt · data/bulk-failed.txt，每行 编号|歌手 - 歌名|原因）</span>';
  info.innerHTML += phaseTxt;
  const pct = st.total ? Math.round((st.done + st.failed) / st.total * 100) : 0;
  bar.style.width = pct + '%';
  const errs = st.failed ? ` · <span style="color:var(--badge-red)">失败 ${st.failed}</span>` : '';
  detail.innerHTML = st.total
    ? `进度 ${st.done} / ${st.total}（${pct}%）${errs}${st.current ? '<br>当前：' + esc(st.current) : ''}${st.lastError && st.failed ? '<br>最近错误：' + esc(st.lastError) : ''}`
    : '';
}
async function pollBulk() {
  try { renderBulk(await apiCached('/api/v1/bulk/status')); } catch (_) {}
}
function startBulkPoll() {
  if (bulkPollTimer) return;
  bulkPollTimer = setInterval(pollBulk, 5000);
  pollBulk();
}
function stopBulkPoll() { clearInterval(bulkPollTimer); bulkPollTimer = null; }
$('#btnBulk').addEventListener('click', () => {
  openModal('#bulkModal');
  startBulkPoll();
});
$('#bulkClose').addEventListener('click', () => { stopBulkPoll(); closeModals(); });
$('#bulkImport').addEventListener('click', async () => {
  $('#bulkImport').textContent = '导入中…';
  try {
    const r = await api('/api/v1/bulk/import', { method: 'POST' });
    toast(`曲库目录导入完成：${r.catalog} 首`);
  } catch (e) { toast('导入失败：' + e.message); }
  $('#bulkImport').textContent = '① 导入 muse.db';
  pollBulk();
});
$('#bulkStart').addEventListener('click', async () => {
  const from = Math.max(1, parseInt($('#bulkFrom').value, 10) || 1);
  const to = Math.max(from, parseInt($('#bulkTo').value, 10) || (from + 9999));
  try {
    const r = await api('/api/v1/bulk/start', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ from, to }) });
    if (!r.ok) toast(r.error || '启动失败'); else toast(`批量下载已启动：第 ${r.from} ~ ${r.to} 首，共 ${r.total} 首（最常唱优先）`);
  } catch (e) { toast('启动失败：' + e.message); }
  pollBulk();
});
$('#bulkStop').addEventListener('click', async () => {
  try { await api('/api/v1/bulk/stop', { method: 'POST' }); toast('已请求停止，正在收尾…'); } catch (_) {}
  pollBulk();
});
$('#bulkScan').addEventListener('click', async () => {
  const verify = $('#bulkVerify').checked;
  try {
    const r = await api('/api/v1/bulk/scan', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ verify }) });
    if (!r.ok) toast(r.error || '启动失败');
    else toast(`扫库补缺已启动（共 ${r.total} 首${verify ? '，含完整性校验' : ''}）：扫完后自动补下缺失/损坏的歌曲`);
  } catch (e) { toast('启动失败：' + e.message); }
  pollBulk();
});
$('#bulkMv').addEventListener('click', async () => {
  try {
    const r = await api('/api/v1/bulk/mv', { method: 'POST' });
    if (!r.ok) toast(r.error || '启动失败');
    else toast(`编号MV补下已启动（记录 ${r.total} 首）：设备轮询换真链，成功自动移出记录`);
  } catch (e) { toast('启动失败：' + e.message); }
  pollBulk();
});

// ---------- 排行榜 ----------
let boardCache = {};
async function renderBoards() {
  $('#gridWrap').style.display = 'block';
  $('#grid').innerHTML = '<div class="empty" style="grid-column:1/-1">加载榜单中…</div>';
  try {
    const { available, boards } = await api('/api/v1/muse/rank');
    $('#grid').innerHTML = '';
    if (!available) {
      $('#grid').innerHTML = '<div class="empty" style="grid-column:1/-1">未找到 muse.db<br>请把它放到服务器 data 目录后重启服务</div>';
      return;
    }
    boards.forEach((b) => {
      const c = document.createElement('div');
      c.className = 'bcard focusable'; c.tabIndex = 0;
      c.innerHTML = `${esc(b.name)}<small>${b.songCount || 0} 首</small>`;
      c.addEventListener('click', () => openBoard(b));
      $('#grid').appendChild(c);
    });
  } catch (e) { $('#grid').innerHTML = `<div class="empty" style="grid-column:1/-1">加载失败：${esc(e.message)}</div>`; }
}
async function openBoard(b) {
  $('#crumbCur').textContent = '‹ 排行榜 / ' + b.name;
  $('#gridWrap').style.display = 'none';
  $('#songList').style.display = 'block';
  $('#songList').innerHTML = '<div class="empty">加载中…</div>';
  try {
    if (!boardCache[b.id]) {
      const acc = [];
      const pageSize = 100;
      const first = await api(`/api/v1/muse/rank/songs?id=${encodeURIComponent(b.id)}&page=1&pageSize=${pageSize}`);
      acc.push(...first.songs);
      const pages = Math.ceil(first.total / pageSize);
      for (let p = 2; p <= Math.min(pages, 10); p++) {
        const r = await api(`/api/v1/muse/rank/songs?id=${encodeURIComponent(b.id)}&page=${p}&pageSize=${pageSize}`);
        acc.push(...r.songs);
      }
      boardCache[b.id] = acc;
    }
    renderSongs(boardCache[b.id].map((s) => ({ songId: 'mus_' + s.no, title: s.title, singer: s.singer, cached: s.cached, museNo: s.no })));
  } catch (e) { $('#songList').innerHTML = `<div class="empty">加载失败：${esc(e.message)}</div>`; }
}

// ---------- 歌曲列表 ----------
let lastSongs = [];
let batchMode = false;
const batchSel = new Map(); // key -> song
const selKey = (s) => s.songId + '|' + (s.title || '');

function songRow(s, i) {
  const div = document.createElement('div');
  div.className = 'srow focusable' + (batchMode ? ' batching' : ''); div.tabIndex = 0;
  div.dataset.fkey = selKey(s); // 列表重渲染后按此身份恢复焦点
  const fav = favs[favKey(s)] ? ' on' : '';
  div.innerHTML = (batchMode ? `<div class="chk${batchSel.has(selKey(s)) ? ' on' : ''}">✓</div>` : '') +
    `<div class="idx">${i + 1}</div>` +
    (s.pic ? `<img class="pic" src="${esc(s.pic)}" onerror="this.style.visibility='hidden'">` : '') +
    `<div class="meta"><div class="t">${esc(s.title)}${s.cached ? '<span class="cached-tag">已缓存</span>' : ''}</div><div class="s">${esc(s.singer || '')}</div></div>` +
    `<div class="fav${fav}">♥</div><div class="ord">点唱</div>`;
  if (batchMode) {
    const toggle = () => {
      const k = selKey(s);
      if (batchSel.has(k)) batchSel.delete(k); else batchSel.set(k, s);
      const chk = div.querySelector('.chk');
      chk.classList.toggle('on', batchSel.has(k));
      updateBatchBtns();
    };
    div.addEventListener('click', toggle);
    return div;
  }
  div.querySelector('.ord').addEventListener('click', (e) => { e.stopPropagation(); orderSong(s); });
  div.querySelector('.fav').addEventListener('click', (e) => {
    e.stopPropagation();
    const k = favKey(s);
    if (favs[k]) { delete favs[k]; e.target.classList.remove('on'); toast('已取消收藏'); }
    else { favs[k] = { songId: s.songId, title: s.title, singer: s.singer, pic: s.pic }; e.target.classList.add('on'); toast('已收藏'); }
    localStorage.setItem('md_favs', JSON.stringify(favs));
    pushPrefs();
  });
  div.addEventListener('click', () => orderSong(s));
  return div;
}
function renderSongs(songs) {
  withFocusRestore('#songList', () => {
    lastSongs = songs || [];
    const list = $('#songList');
    list.innerHTML = '';
    $('#gridWrap').style.display = 'none';
    $('#songList').style.display = 'block';
    if (!lastSongs.length) { list.innerHTML = '<div class="empty">没有结果</div>'; updateBatchBtns(); return; }
    lastSongs.forEach((s, i) => list.appendChild(songRow(s, i)));
    updateBatchBtns();
  });
}

// ---------- 批量下载 ----------
function setBatchUI(on) {
  $('#btnBatch').style.display = on ? 'none' : 'flex';
  ['btnSelAll', 'btnBatchOk', 'btnBatchCancel'].forEach((id) => { $(`#${id}`).style.display = on ? 'flex' : 'none'; });
}
function updateBatchBtns() {
  if (batchMode) $('#btnBatchOk').textContent = `下载(${batchSel.size})`;
}
function enterBatch() {
  if (!lastSongs.length) { toast('当前列表没有可下载的歌曲'); return; }
  batchMode = true; batchSel.clear();
  setBatchUI(true); renderSongs(lastSongs);
  toast('勾选要缓存到 NAS 的歌曲');
}
function exitBatch() {
  batchMode = false; batchSel.clear();
  setBatchUI(false);
  if ($('#songList').style.display !== 'none') renderSongs(lastSongs);
}
async function batchDownload() {
  const songs = [...batchSel.values()];
  if (!songs.length) { toast('先勾选歌曲'); return; }
  try {
    const r = await api('/api/v1/library/cache', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ songs: songs.map((s) => ({ songId: s.songId, title: s.title, singer: s.singer, quality: '320k' })) }),
    });
    toast(`已加入下载队列 ${r.added} 首${songs.length - r.added > 0 ? `（跳过已缓存 ${songs.length - r.added} 首）` : ''}`);
    exitBatch();
    startDlPoll();
  } catch (e) { toast('批量下载失败：' + e.message); }
}
let dlPollTimer = null, dlHadPending = false;
function startDlPoll() {
  if (dlPollTimer) return;
  dlPollTimer = setInterval(async () => {
    try {
      const st = await apiCached('/api/v1/library/status');
      const n = (st.pending || 0) + (st.active || 0);
      if (n > 0) {
        dlHadPending = true;
        $('#dlChip').classList.add('show');
        $('#dlChipNum').textContent = n;
      } else {
        $('#dlChip').classList.remove('show');
        if (dlHadPending) { dlHadPending = false; toast('批量下载完成，歌曲已入 NAS 曲库'); }
        clearInterval(dlPollTimer); dlPollTimer = null;
      }
      if (st.failedCount > 0 && dlHadPending && n === 0) toast(`有 ${st.failedCount} 首下载失败（详见手机端 /m 曲库页）`);
    } catch (_) {}
  }, 5000);
}

// ---------- 搜索（屏上键盘） ----------
const KB_ABC = ['ABCDEFG','HIJKLMN','OPQRSTU','VWXYZ⌫'];
const KB_123 = ['1234567','89 0.-\'','清空 搜索'];
let kbMode = 'abc';
function buildKb() {
  const g = $('#kbGrid'); g.innerHTML = '';
  const rows = kbMode === 'abc' ? KB_ABC : KB_123;
  rows.forEach((row) => {
    [...row].forEach((ch) => {
      const k = document.createElement('div');
      const isFn = ch === '⌫' || ch === '清空' || ch === '搜索';
      k.className = 'key focusable' + (isFn ? ' fn' : ''); k.tabIndex = 0;
      k.textContent = ch === ' ' ? '空格' : ch;
      if (ch === '清空' || ch === '搜索') k.style.gridColumn = 'span 2';
      k.addEventListener('click', () => kbPress(ch));
      g.appendChild(k);
    });
  });
}
function kbPress(ch) {
  const inp = $('#kbInput');
  if (ch === '⌫') inp.value = inp.value.slice(0, -1);
  else if (ch === '清空') inp.value = '';
  else if (ch === '搜索') { doSearch(); return; }
  else inp.value += ch;
}
$('#modeAbc').addEventListener('click', () => { kbMode = 'abc'; $('#modeAbc').classList.add('on'); $('#mode123').classList.remove('on'); buildKb(); });
$('#mode123').addEventListener('click', () => { kbMode = '123'; $('#mode123').classList.add('on'); $('#modeAbc').classList.remove('on'); buildKb(); });
$('#keyBackspace').addEventListener('click', () => kbPress('⌫'));
$('#keyClear').addEventListener('click', () => kbPress('清空'));
$('#kbInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') doSearch(); });
async function doSearch() {
  const kwv = $('#kbInput').value.trim();
  if (!kwv) return;
  $('#songList').style.display = 'block';
  $('#songList').innerHTML = '<div class="empty">搜索中…</div>';
  try {
    const { songs } = await api(`/api/v1/search?keyword=${encodeURIComponent(kwv)}&limit=30`);
    renderSongs(songs);
  } catch (e) { $('#songList').innerHTML = `<div class="empty">搜索失败：${esc(e.message)}</div>`; }
}

// ---------- 服务器曲库（muse.db 原生 MV 曲库，服务器分页） ----------
async function loadLibrary(page) {
  $('#songList').style.display = 'block';
  $('#songList').innerHTML = '<div class="empty">加载曲库中…</div>';
  try {
    const r = await api(`/api/v1/library/ts?page=${page}&pageSize=${PAGE_SIZE}`);
    libTotal = Math.max(1, Math.ceil(r.total / PAGE_SIZE));
    libPage = Math.min(Math.max(1, page), libTotal);
    lastSongs = r.songs.map((s) => ({ songId: 'ts_' + s.no, title: s.title, singer: s.singer, cached: true, tsOnly: true }));
    const list = $('#songList'); list.innerHTML = '';
    if (!lastSongs.length) { list.innerHTML = '<div class="empty">服务器曲库还是空的<br>先在「全库下载」导入 muse.db 并批量下载</div>'; updateBatchBtns(); return; }
    lastSongs.forEach((s, i) => list.appendChild(songRow(s, i)));
    updateBatchBtns();
    $('#pager').style.display = 'flex';
    $('#pageInfo').textContent = `${libPage} / ${libTotal}（共 ${r.total} 首）`;
  } catch (e) { $('#songList').innerHTML = `<div class="empty">加载失败：${esc(e.message)}</div>`; }
}
$('#btnPrev').addEventListener('click', () => loadLibrary(libPage - 1));
$('#btnNextPg').addEventListener('click', () => loadLibrary(libPage + 1));

// ---------- 常唱（本机播放统计） ----------
function renderChang() {
  const entries = Object.entries(playCounts).sort((a, b) => b[1] - a[1]).slice(0, 50).map(([, v]) => v);
  $('#songList').style.display = 'block';
  if (!entries.length) { $('#songList').innerHTML = '<div class="empty">还没有常唱记录<br>点唱过的歌曲会按点唱次数排列在这里</div>'; return; }
  renderSongs(entries);
}
// ---------- 收藏 ----------
function renderFavs() {
  const arr = Object.values(favs);
  $('#songList').style.display = 'block';
  if (!arr.length) { $('#songList').innerHTML = '<div class="empty">还没有收藏<br>在歌曲列表点 ♥ 收藏喜欢的歌</div>'; return; }
  renderSongs(arr.map((s) => ({ ...s })));
}
// ---------- 分类 ----------
async function renderCatRoot() {
  await ensureLib();
  $('#gridWrap').style.display = 'block';
  const initials = [...new Set(libSongs.map((s) => firstChar(s.singer)).filter(Boolean))].sort();
  $('#grid').innerHTML = '';
  initials.forEach((ch) => {
    const c = document.createElement('div');
    c.className = 'bcard focusable'; c.tabIndex = 0;
    c.innerHTML = `${esc(ch)}<small>歌手</small>`;
    c.addEventListener('click', () => {
      $('#crumbCur').textContent = '‹ 分类 / ' + ch;
      $('#gridWrap').style.display = 'none';
      renderSongs(libSongs.filter((s) => firstChar(s.singer) === ch).map((s) => ({ ...s, cached: true })));
    });
    $('#grid').appendChild(c);
  });
}
function firstChar(v) { return (v || '').trim().charAt(0).toUpperCase() || null; }
async function ensureLib() {
  if (!libSongs.length) { try { libSongs = (await api('/api/v1/library')).songs; } catch (_) {} }
}

// ---------- 点歌 / 播放 ----------
async function orderSong(s) {
  // muse.db 榜单/服务器曲库条目：统一走 by-no —— 服务端有缓存 → MV(HLS)视频条目，没有 → 自动匹配在线版
  if (String(s.songId || '').startsWith('ts_') || String(s.songId || '').startsWith('mus_')) {
    const no = s.museNo || String(s.songId).replace(/^(ts_|mus_)/, '');
    try {
      await api('/api/v1/queue/by-no', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ no, title: s.title, singer: s.singer }),
      });
      toast(`已点「${s.title}」`);
      refreshQueue();
      if (!currentSong) playNext();
    } catch (e) { toast('点歌失败：' + e.message); }
    return;
  }
  try {
    await api('/api/v1/queue', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ songId: s.songId, title: s.title, singer: s.singer, album: s.album, pic: s.pic, musicInfo: s.musicInfo }),
    });
    toast(`已点「${s.title}」`);
    refreshQueue();
    if (!currentSong) playNext();
  } catch (e) { toast('点歌失败：' + e.message); }
}
let hlsInstance = null;
function destroyHls() {
  if (hlsInstance) { try { hlsInstance.destroy(); } catch (e) {} hlsInstance = null; }
}
/** 服务器 MV（HLS）：<video> + hls.js 播放；歌词面板照常叠加。 */
function playVideo(song) {
  $('#audio').pause();
  const v = $('#video');
  $('#vizHome').style.display = 'none';
  v.style.display = 'block';
  destroyHls();
  const videoSrc = withToken(song.videoUrl);
  if (window.Hls && Hls.isSupported()) {
    hlsInstance = new Hls({ manifestLoadingTimeOut: 30000, manifestLoadingMaxRetry: 3 });
    hlsInstance.loadSource(videoSrc);
    hlsInstance.attachMedia(v);
    hlsInstance.on(Hls.Events.ERROR, (_, data) => {
      if (data.fatal) { toast('MV 加载失败'); songEnded(); }
    });
  } else {
    v.src = videoSrc;   // Safari / 部分电视内核原生支持 HLS
  }
  v.play().catch(() => {});
}
async function playNext() {
  try {
    const { items } = await api('/api/v1/queue');
    if (!items.length) { stopPlayback('等待点歌…'); return; }
    const song = items[0];
    currentSong = song;
    const t = song.title || '未知', sg = song.singer || '';
    $('#npTitle').textContent = t;
    $('#npSinger').textContent = sg;
    $('#subNp .t').textContent = t;
    $('#subNp .s').textContent = sg;
    if (song.videoUrl) {
      playVideo(song);
    } else {
      const v = $('#video');
      v.pause(); v.style.display = 'none'; v.removeAttribute('src');
      destroyHls();
      $('#vizHome').style.display = '';
      $('#audio').src = withToken(`/stream?songId=${encodeURIComponent(song.songId)}&title=${encodeURIComponent(t)}&singer=${encodeURIComponent(sg)}&quality=128k`);
      $('#audio').play().catch(() => {});
    }
    $('#btnPause').textContent = '暂停';
    loadLyric(song.songId);
    const k = favKey(song);
    playCounts[k] = playCounts[k] || { songId: song.songId, title: t, singer: sg, pic: song.pic, n: 0 };
    playCounts[k].n++;
    localStorage.setItem('md_playcounts', JSON.stringify(playCounts));
    pushPrefs();
    refreshQueue();
  } catch (_) {}
}
function stopPlayback(msg) {
  currentSong = null;
  lyricLines = []; lyricCurTime = 0;
  $('#audio').pause(); $('#audio').removeAttribute('src');
  const v = $('#video');
  v.pause(); destroyHls(); v.removeAttribute('src'); v.load(); v.style.display = 'none';
  $('#vizHome').style.display = '';
  $('#npTitle').textContent = '未播放';
  $('#npSinger').textContent = msg || '';
  $('#subNp .t').textContent = '未播放';
  $('#subNp .s').textContent = '';
  $('#npTop').textContent = '当前：未播放\u00a0\u00a0\u00a0下一首：无';
  $('#lyricHomeInner').innerHTML = ''; $('#subLyricInner').innerHTML = '';
}
async function songEnded() {
  if (currentSong) { try { await api('/api/v1/queue/played'); } catch (_) {} }
  playNext();
}
async function refreshQueue() {
  try {
    const { items } = await api('/api/v1/queue');
    $('#orderBadge').textContent = items.length;
    $('#npTop').innerHTML = `当前：${esc(currentSong ? currentSong.title : '未播放')}&nbsp;&nbsp;&nbsp;下一首：${esc(items[1] ? items[1].title : '无')}`;
    const q = $('#queueItems'); q.innerHTML = '';
    if (!items.length) { q.innerHTML = '<div class="empty">还没有人点歌</div>'; return; }
    items.forEach((s, i) => {
      const div = document.createElement('div');
      div.className = 'qrow focusable'; div.tabIndex = 0;
      div.innerHTML = `<div class="t">${i === 0 ? '<span class="playing">▶</span>' : ''}${esc(s.title)}</div><div class="s">${esc(s.singer || '')}</div><div class="del">删除</div>`;
      div.querySelector('.del').addEventListener('click', async (e) => {
        e.stopPropagation();
        if (i === 0) { await api('/api/v1/queue/played'); playNext(); }
        else { await api(`/api/v1/queue/${i}`, { method: 'DELETE' }); refreshQueue(); }
      });
      div.addEventListener('click', () => {
        if (i === 0) return;
        (async () => { // 置顶播放：队列内直接挪到首位
          try {
            await api('/api/v1/queue/move', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ from: i, to: 0 }),
            });
          } catch (_) {}
          refreshQueue();
        })();
      });
      q.appendChild(div);
    });
  } catch (_) {}
}

// ---------- 歌词 ----------
/**
 * 逐字歌词渲染：服务端只返回原始 LRC 文本，前端用 lyric.js 解析为逐字时间轴。
 * 有 QRC/YRC 标签时按字精确高亮；普通 LRC 按行内字数均分时间做近似扫描（不伪造逐字源数据）。
 */
async function loadLyric(songId) {
  lyricLines = [];
  $('#lyricHomeInner').innerHTML = ''; $('#subLyricInner').innerHTML = '';
  try {
    const { lyric } = await api(`/api/v1/lyric?songId=${encodeURIComponent(songId)}`);
    const parsed = (window.LyricParser && window.LyricParser.parseLyrics)
      ? window.LyricParser.parseLyrics(lyric)
      : (() => { // lyric.js 未加载时的兜底：退化成原逐行逻辑
        const lines = lyric.split(/\r?\n/).map((line) => {
          const m = line.match(/^\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?\](.*)$/);
          return m ? { t: (+m[1]) * 60 + (+m[2]) + (+((m[3] || '0').padEnd(3, '0')) / 1000), text: m[4].trim() } : null;
        }).filter(Boolean);
        return { lines: lines.map((l) => ({ ...l, end: l.t, words: Array.from(l.text).map((c) => ({ t: l.t, end: l.t, text: c })) })), hasWordTimings: false };
      })();
    lyricLines = parsed.lines;
    lyricCurTime = 0; // 切歌后重置，避免沿用上一首的时间轴
    $('#lyricHomeInner')._activeEl = null; $('#subLyricInner')._activeEl = null;
    const html = lyricLines.map((l, i) => `<div class="lrc-line${parsed.hasWordTimings ? ' karaoke' : ''}" data-i="${i}">${esc(l.text || ' ')}</div>`).join('');
    $('#lyricHomeInner').innerHTML = html;
    $('#subLyricInner').innerHTML = html;
  } catch (_) {}
}
/** 给一行渲染逐字进度：已唱到的字用高亮色，未到的字保持暗色。 */
function paintKaraokeLine(lineEl, words, cur) {
  if (!words || !words.length) return;
  let html = '';
  for (const w of words) {
    const sung = w.t <= cur;
    html += sung ? `<span class="sung">${esc(w.text)}</span>` : esc(w.text);
  }
  if (lineEl._lastHtml !== html) { lineEl.innerHTML = html; lineEl._lastHtml = html; }
}
const audio = $('#audio');
// 逐字歌词每帧重绘：timeupdate 在电视浏览器可低至 4Hz，用 rAF 把扫描线画顺滑。
function paintLyrics() {
  if (lyricLines.length) {
    const cur = lyricCurTime + 0.2;
    let idx = -1;
    for (let i = 0; i < lyricLines.length; i++) if (lyricLines[i].t <= cur) idx = i;
    [['#lyricHomeInner', '#lyricsHome'], ['#subLyricInner', '#subLyrics']].forEach(([innerSel, boxSel]) => {
      const inner = $(innerSel); if (!inner) return;
      const el = inner.querySelector(`.lrc-line[data-i="${idx}"]`);
      if (el && el !== inner._activeEl) {
        inner.querySelectorAll('.lrc-line').forEach((x) => x.classList.remove('active'));
        el.classList.add('active');
        inner._activeEl = el;
        const offset = el.offsetTop - $(boxSel).clientHeight / 2 + el.clientHeight / 2;
        inner.style.transform = `translateY(${-Math.max(offset, 0)}px)`;
      }
      if (el && el.classList.contains('karaoke') && lyricLines[idx]) paintKaraokeLine(el, lyricLines[idx].words, cur);
    });
  }
  requestAnimationFrame(paintLyrics);
}
requestAnimationFrame(paintLyrics);
audio.addEventListener('timeupdate', () => {
  lyricCurTime = audio.currentTime;
  drawViz();
});
audio.addEventListener('ended', songEnded);
$('#video').addEventListener('ended', songEnded);
/** 当前应控制的媒体元素：MV 视频模式 → video，普通歌 → audio。 */
function activeMedia() {
  return $('#video').style.display === 'block' ? $('#video') : audio;
}

// ---------- 播放窗背景律动（无 MV 时的可视化） ----------
function setupViz(canvas) {
  const ctx = canvas.getContext('2d');
  return () => {
    const w = canvas.width = canvas.clientWidth, h = canvas.height = canvas.clientHeight;
    ctx.clearRect(0, 0, w, h);
    if (audio.paused) return;
    const bars = 48, gap = 3, bw = w / bars - gap;
    for (let i = 0; i < bars; i++) {
      const v = Math.abs(Math.sin(Date.now() / (240 + i * 13) + i)) * (0.25 + 0.75 * Math.abs(Math.sin(i * 0.6)));
      const bh = 8 + v * (h * 0.55);
      ctx.fillStyle = `rgba(39,204,164,${0.10 + v * 0.25})`;
      ctx.fillRect(i * (bw + gap), h - bh, bw, bh);
    }
  };
}
const drawHomeViz = setupViz($('#vizHome'));
const drawSubViz = setupViz($('#vizSub'));
function drawViz() { drawHomeViz(); drawSubViz(); requestAnimationFrame(drawViz); }
requestAnimationFrame(drawViz);

// ---------- 顶栏控制 ----------
$('#btnPause').addEventListener('click', () => {
  const m = activeMedia();
  if (!m.src && m === audio) { playNext(); return; }
  if (m.paused) { m.play(); $('#btnPause').textContent = '暂停'; }
  else { m.pause(); $('#btnPause').textContent = '继续'; }
});
$('#btnNext').addEventListener('click', songEnded);
$('#btnReplay').addEventListener('click', () => {
  if (currentSong) { const m = activeMedia(); m.currentTime = 0; lyricCurTime = 0; m.play(); toast('重唱当前歌曲'); }
});
// ---------- 原唱 / 伴奏即时切换（WebAudio 中置消除，零预处理） ----------
/**
 * 原理：人声通常居中 panning，L=A_L+V、R=A_R+V，L-R 抵消人声 A_L-A_R。
 * 用 ChannelSplitter + 4 个 GainNode + ChannelMerger 搭增益矩阵，切换时只改 gain。
 * 仅对同源 <audio> 生效（MV 是 HLS/独立音轨，中置消除无意义，明确拒绝）。
 */
let vocalGraph = null; // { element, ctx, source, gains, master }
function ensureVocalGraph(el) {
  if (vocalGraph && vocalGraph.element === el && vocalGraph.ctx.state !== 'closed') return vocalGraph;
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return null;
  try {
    const ctx = new Ctx();
    const source = ctx.createMediaElementSource(el);
    // 单声道音轨上混为立体声，保证 splitter 两路都有信号
    if ('channelCountMode' in source) { source.channelCountMode = 'explicit'; source.channelCount = 2; source.channelInterpretation = 'speakers'; }
    const splitter = ctx.createChannelSplitter(2);
    const merger = ctx.createChannelMerger(2);
    const master = ctx.createGain();
    master.gain.value = Number($('#volSlider').value) / 100;
    const g = ({ gLL: ctx.createGain(), gRL: ctx.createGain(), gLR: ctx.createGain(), gRR: ctx.createGain() });
    source.connect(splitter);
    splitter.connect(g.gLL, 0); g.gLL.connect(merger, 0, 0); // L→左
    splitter.connect(g.gLR, 0); g.gLR.connect(merger, 0, 1); // L→右
    splitter.connect(g.gRL, 1); g.gRL.connect(merger, 0, 0); // R→左
    splitter.connect(g.gRR, 1); g.gRR.connect(merger, 0, 1); // R→右
    merger.connect(master); master.connect(ctx.destination);
    vocalGraph = { element: el, ctx, source, gains: g, master };
    applyVocalMode();
    return vocalGraph;
  } catch (_) { return null; }
}
function applyVocalMode() {
  if (!vocalGraph) return;
  const g = (window.VocalKaraoke && window.VocalKaraoke.vocalGains)
    ? window.VocalKaraoke.vocalGains(vocalOn)
    : (vocalOn ? { gLL: 1, gRL: 0, gLR: 0, gRR: 1 } : { gLL: 1, gRL: -1, gLR: 1, gRR: -1 });
  const now = vocalGraph.ctx.currentTime;
  ['gLL', 'gRL', 'gLR', 'gRR'].forEach((k) => vocalGraph.gains[k].gain.setTargetAtTime(g[k], now, 0.02));
}
$('#btnVocal').addEventListener('click', () => {
  if ($('#video').style.display === 'block') { toast('MV 为独立音轨，暂不支持伴奏切换'); return; }
  const graph = ensureVocalGraph(audio);
  if (!graph) { toast('当前浏览器不支持伴奏切换'); return; }
  if (graph.ctx.state === 'suspended') graph.ctx.resume().catch(() => {});
  vocalOn = !vocalOn;
  $('#btnVocal').textContent = vocalOn ? '原唱' : '伴唱';
  applyVocalMode();
  toast(vocalOn ? '原唱模式' : '伴唱模式（中置消除人声）');
});
$('#btnTone').addEventListener('click', () => openModal('#toneModal'));
$('#volSlider').addEventListener('input', () => {
  const v = $('#volSlider').value / 100;
  if (vocalGraph) vocalGraph.master.gain.setTargetAtTime(v, vocalGraph.ctx.currentTime, 0.02);
  audio.volume = v; $('#video').volume = v;
});
$('#btnOrder').addEventListener('click', () => { refreshQueue(); openModal('#queueModal'); });
$('#mask').addEventListener('click', closeModals);
document.querySelectorAll('.modal').forEach((m) => m.addEventListener('click', (e) => e.stopPropagation()));
function closeModals() {
  $('#mask').classList.remove('show');
  document.querySelectorAll('.modal').forEach((m) => m.classList.remove('show'));
  notifyModalState(false);
}
// 返回键/WebView 统一入口：有弹窗先关弹窗（返回 true 表示已消费），否则由调用方决定是否切页。
window.mdBack = function () {
  if (modalOpen) { closeModals(); return true; }
  if (subPage != null) { showHome(); return true; }
  return false;
};
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { e.preventDefault(); window.mdBack(); }
});

// ---------- 扫码点歌 ----------
document.querySelectorAll('.glass-btn').forEach(() => {});
$('#qrClose').addEventListener('click', closeModals);
(function initQrBtn() {
  const btn = document.createElement('div');
  btn.className = 'glass-btn focusable'; btn.tabIndex = 0; btn.id = 'btnQr';
  btn.textContent = '▣ 扫码点歌';
  btn.addEventListener('click', () => {
    const url = location.origin + '/m' + (ACCESS_TOKEN ? '?token=' + encodeURIComponent(ACCESS_TOKEN) : '');
    $('#qrUrl').textContent = url;
    const box = $('#qrImg');
    if (box && window.QRCodeGen) box.innerHTML = QRCodeGen.svg(url, { size: 220 });
    openModal('#qrModal');
  });
  $('#bottombar').appendChild(btn);
  const btnSet = document.createElement('div');
  btnSet.className = 'glass-btn focusable'; btnSet.tabIndex = 0;
  btnSet.textContent = '⚙ 设置';
  btnSet.addEventListener('click', async () => {
    try { const h = await api('/api/v1/health'); toast(`服务正常 · NAS 曲库 ${libSongs.length || '…'} 首`); }
    catch (_) { toast('服务连接异常'); }
  });
  $('#bottombar').appendChild(btnSet);
  const btnExit = document.createElement('div');
  btnExit.className = 'glass-btn focusable'; btnExit.tabIndex = 0;
  btnExit.textContent = '↩ 退出';
  btnExit.addEventListener('click', () => toast('网页端无需退出，直接关闭页面即可'));
  $('#bottombar').appendChild(btnExit);
})();

// ---------- 客人限时邀请（仅管理员令牌可用） ----------
$('#btnGuestInvite').addEventListener('click', async () => {
  const minutes = $('#guestMinutes').value;
  const result = $('#guestInviteResult');
  result.textContent = '生成中…';
  $('#guestInviteQr').innerHTML = '';
  try {
    const r = await api(`/api/v1/guest/invite?minutes=${encodeURIComponent(minutes)}`, { method: 'POST' });
    const expire = new Date(r.expiresAt).toLocaleString('zh-CN', { hour12: false });
    result.innerHTML = `邀请链接（${esc(String(r.minutes))} 分钟后失效，${esc(expire)}）：<br>${esc(r.url)}`;
    if (window.QRCodeGen) $('#guestInviteQr').innerHTML = QRCodeGen.svg(r.url, { size: 200 });
  } catch (e) {
    result.textContent = '生成失败：' + (e.message || '需要管理员令牌');
  }
});

// ---------- 健康状态 ----------
async function refreshStatus() {
  try {
    const h = await api('/api/v1/health');
    $('#wifi').className = h.ready !== undefined ? 'ok' : 'ok';
    $('#wifi').textContent = '📶';
  } catch (_) { $('#wifi').className = 'bad'; $('#wifi').textContent = '⚠'; }
}

// ---------- 遥控器焦点工具 ----------
// 可见性判断：offsetParent 对 position:fixed 元素恒为 null，会误判为不可见，
// 故改用 getBoundingClientRect + computed style，覆盖固定定位元素。
function isVisible(el) {
  if (!el || el.disabled) return false;
  const r = el.getBoundingClientRect();
  if (r.width === 0 || r.height === 0) return false;
  const st = getComputedStyle(el);
  return st.visibility !== 'hidden' && st.display !== 'none';
}
// 列表重渲染时保住焦点：用 data-fkey 记录身份，重建后聚焦同一条；
// 若原条目已不在（被筛掉/翻页），退而求其次聚焦同容器第一条可见行。
function withFocusRestore(containerSel, fn) {
  const container = $(containerSel);
  const active = document.activeElement;
  const key = active && container && container.contains(active) ? (active.dataset.fkey || null) : null;
  fn();
  if (!key || !container) return;
  const rows = [...container.querySelectorAll('[data-fkey]')].filter(isVisible);
  const match = rows.find((e) => e.dataset.fkey === key);
  const target = match || rows[0] || null;
  if (target) target.focus(); // 不用 ?. 可选链，兼容老电视 WebView（Chrome <80）
}

// ---------- 遥控器方向键：几何最近邻导航 ----------
document.addEventListener('keydown', (e) => {
  const keys = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'];
  if (!keys.includes(e.key)) return;
  e.preventDefault();
  const focusable = [...document.querySelectorAll('.focusable, .card, .srow, .bcard, .key, .topbar-btn, .glass-btn, .pager, .qrow, .cat-chip, #kbInput')]
    .filter(isVisible);
  if (!focusable.length) return;
  const cur = document.activeElement;
  let idx = focusable.indexOf(cur);
  if (idx < 0 || !cur) { focusable[0].focus(); return; }
  const r = cur.getBoundingClientRect();
  const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
  let best = null, bestScore = Infinity;
  focusable.forEach((el, i) => {
    if (el === cur) return;
    const b = el.getBoundingClientRect();
    const ex = b.left + b.width / 2, ey = b.top + b.height / 2;
    const dx = ex - cx, dy = ey - cy;
    let ok = false, primary = 0;
    if (e.key === 'ArrowDown') { ok = dy > 4; primary = dy; }
    if (e.key === 'ArrowUp') { ok = dy < -4; primary = -dy; }
    if (e.key === 'ArrowRight') { ok = dx > 4; primary = dx; }
    if (e.key === 'ArrowLeft') { ok = dx < -4; primary = -dx; }
    if (!ok) return;
    const cross = (e.key === 'ArrowUp' || e.key === 'ArrowDown') ? Math.abs(dx) : Math.abs(dy);
    const score = primary + cross * 2;
    if (score < bestScore) { bestScore = score; best = el; }
  });
  if (best) best.focus();
  else if (e.key === 'ArrowDown' && idx < focusable.length - 1) focusable[idx + 1].focus();
  else if (e.key === 'ArrowUp' && idx > 0) focusable[idx - 1].focus();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && document.activeElement && document.activeElement.click) {
    const tag = document.activeElement.tagName;
    if (tag !== 'INPUT') { e.preventDefault(); document.activeElement.click(); }
  }
});


// ---------- 电视直播 ----------
function stopLivePlayback() {
  if (liveHls) { try { liveHls.destroy(); } catch (e) {} liveHls = null; }
  const v = $('#liveVideo'); try { v.pause(); } catch (e) {}
  v.removeAttribute('src'); v.style.display = 'none';
  if ($('#liveEmpty')) $('#liveEmpty').style.display = 'flex';
  setLiveStatus('');
  document.querySelectorAll('.live-row').forEach((r) => r.classList.remove('on'));
  livePlaying = null;
}
async function loadLiveChannels() {
  $('#liveList').innerHTML = '<div class="empty">加载频道表…</div>';
  try {
    const data = await api('/api/v1/live/channels');
    liveChannels = data.channels || [];
    liveGroups = data.groups || [];
    liveMeta = data.meta || {};
    liveGroup = '全部'; liveKeyword = ''; livePage = 1;
    $('#liveKeywordInput').value = '';
    renderLiveCats(); renderLiveList();
  } catch (e) {
    $('#liveList').innerHTML = '<div class="empty">频道表加载失败：' + esc(e.message) + '</div>';
  }
}
function renderLiveCats() {
  const box = $('#liveCats'); box.innerHTML = '';
  const all = document.createElement('div');
  all.className = 'live-cat focusable' + (liveGroup === '全部' ? ' on' : '');
  all.textContent = '全部'; all.tabIndex = 0;
  all.addEventListener('click', () => { liveGroup = '全部'; livePage = 1; renderLiveCats(); renderLiveList(); });
  box.appendChild(all);
  liveGroups.forEach((g) => {
    const el = document.createElement('div');
    el.className = 'live-cat focusable' + (liveGroup === g.name ? ' on' : '');
    el.textContent = g.name + '(' + g.count + ')'; el.tabIndex = 0;
    el.addEventListener('click', () => { liveGroup = g.name; livePage = 1; renderLiveCats(); renderLiveList(); });
    box.appendChild(el);
  });
}
function renderLiveList() {
  withFocusRestore('#liveList', () => {
    let list = liveChannels;
    if (liveGroup !== '全部') list = list.filter((c) => c.group === liveGroup);
    const kw = liveKeyword.trim().toLowerCase();
    if (kw) list = list.filter((c) => (c.name || '').toLowerCase().includes(kw) || (c.group || '').toLowerCase().includes(kw));
    const pages = Math.max(1, Math.ceil(list.length / LIVE_PAGE_SIZE));
    if (livePage > pages) livePage = pages;
    const slice = list.slice((livePage - 1) * LIVE_PAGE_SIZE, livePage * LIVE_PAGE_SIZE);
    $('#livePageInfo').textContent = livePage + ' / ' + pages;
    const box = $('#liveList'); box.innerHTML = '';
    slice.forEach((c, i) => {
      const row = document.createElement('div');
      row.className = 'live-row focusable' + (livePlaying === c.url ? ' on' : '');
      row.tabIndex = 0;
      row.dataset.fkey = c.url; // 列表重渲染后按频道 URL 恢复焦点
      row._chUrl = c.url; // 记录频道 URL，播放时只更新 class 不重建列表（保住遥控器焦点）
      const idx = document.createElement('span'); idx.className = 'idx';
      idx.textContent = String((livePage - 1) * LIVE_PAGE_SIZE + i + 1).padStart(2, '0');
      const nm = document.createElement('span'); nm.className = 'nm'; nm.textContent = c.name;
      const gp = document.createElement('span'); gp.className = 'gp'; gp.textContent = c.group;
      row.appendChild(idx); row.appendChild(nm); row.appendChild(gp);
      row.addEventListener('click', () => playLive(c, false));
      box.appendChild(row);
    });
    if (!slice.length) box.innerHTML = '<div class="empty">' + (kw ? '没有匹配的频道' : '该分组暂无频道') + '</div>';
    // 开机默认进直播时，频道行异步渲染完把焦点落到第一个频道，老人按确定键即播放。
    // 仅首次加载生效，避免打字筛选/翻页时抢走搜索框焦点。
    if (liveFocusPending && slice.length) {
      liveFocusPending = false;
      const first = box.querySelector('.live-row');
      if (first) first.focus();
    }
  });
}
// 直播频道筛选：输入防抖，避免每敲一个字就重排列表（保住遥控器焦点）
let liveFilterTimer = null;
$('#liveKeywordInput').addEventListener('input', (e) => {
  liveKeyword = e.target.value;
  clearTimeout(liveFilterTimer);
  liveFilterTimer = setTimeout(() => { livePage = 1; renderLiveList(); }, 200);
});
function setLiveStatus(msg) {
  const el = $('#liveStatus');
  if (!el) return;
  if (!msg) { el.style.display = 'none'; el.textContent = ''; return; }
  el.textContent = msg;
  el.style.display = 'block';
}
function playLive(ch, isAuto) {
  if (!isAuto) liveAutoTried = 0; // 手动选台重置自动换台计数
  $('#audio').pause();
  stopLivePlayback();
  livePlaying = ch.url;
  const v = $('#liveVideo');
  $('#liveEmpty').style.display = 'none';
  setLiveStatus('⏳ 缓冲中，请稍候…');
  v.style.display = 'block';
  $('#subNp .t').textContent = ch.name;
  $('#subNp .s').textContent = ch.group + ' · 直播';
  const src = withToken('/live/hls?url=' + encodeURIComponent(ch.url));
  v.addEventListener('playing', () => setLiveStatus(''), { once: true });
  v.addEventListener('canplay', () => setLiveStatus(''), { once: true });
  if (window.Hls && Hls.isSupported()) {
    liveHls = new Hls({ manifestLoadingTimeOut: 30000, manifestLoadingMaxRetry: 2 });
    liveHls.on(Hls.Events.ERROR, (_, data) => {
      if (data.fatal) {
        if (liveAutoTried < 3) { setLiveStatus('⚠ 频道加载失败，自动换台中…'); toast('频道加载失败，自动换台…'); liveAutoNext(); }
        else { setLiveStatus('❌ 暂无法播放，请手动换一个频道'); toast('暂无法播放，请手动换一个'); }
      }
    });
    liveHls.loadSource(src); liveHls.attachMedia(v);
  } else {
    v.src = src;
  }
  v.play().catch(() => {});
  // 只切换高亮，不重建列表——否则刚按 Enter 选中的行会被销毁、焦点掉回 body
  document.querySelectorAll('.live-row').forEach((r) => r.classList.toggle('on', r._chUrl === ch.url));
}
// 播放失败自动换台：在当前筛选列表里顺延，最多自动换 3 次，避免全列表失败时无限跳
let liveAutoTried = 0;
function liveAutoNext() {
  let list = liveChannels;
  if (liveGroup !== '全部') list = list.filter((c) => c.group === liveGroup);
  const kw = liveKeyword.trim().toLowerCase();
  if (kw) list = list.filter((c) => (c.name || '').toLowerCase().includes(kw) || (c.group || '').toLowerCase().includes(kw));
  const idx = list.findIndex((c) => c.url === livePlaying);
  if (idx < 0 || idx >= list.length - 1) {
    toast('暂无法播放该频道，请手动换一个');
    return;
  }
  liveAutoTried++;
  playLive(list[idx + 1], true);
}
$('#livePrev').addEventListener('click', () => { if (livePage > 1) { livePage--; renderLiveList(); } });
$('#liveNext').addEventListener('click', () => { livePage++; renderLiveList(); });

// ---------- 收藏/播放次数：服务端同步（多设备共享） ----------
let prefsTimer = null;
function pushPrefs() {
  if (prefsTimer) clearTimeout(prefsTimer);
  prefsTimer = setTimeout(() => {
    prefsTimer = null;
    api('/api/v1/prefs', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ favs, playCounts }),
    }).catch(() => {});
  }, 400);
}
async function syncPrefs() {
  try {
    const remote = await api('/api/v1/prefs');
    if (remote && typeof remote === 'object') {
      if (remote.favs && typeof remote.favs === 'object') favs = { ...remote.favs, ...favs };
      if (remote.playCounts && typeof remote.playCounts === 'object') {
        const merged = { ...remote.playCounts };
        for (const [k, v] of Object.entries(playCounts)) {
          const r = merged[k];
          merged[k] = r && (r.n || 0) >= (v.n || 0) ? r : v;
        }
        playCounts = merged;
      }
      try {
        localStorage.setItem('md_favs', JSON.stringify(favs));
        localStorage.setItem('md_playcounts', JSON.stringify(playCounts));
      } catch (_) {}
      pushPrefs();
    }
  } catch (_) { /* 服务端不可用时继续用本地 localStorage */ }
}

// ---------- 队列实时推送（SSE），断线自动退回 5 秒轮询 ----------
function startQueueEvents() {
  if (!window.EventSource) { setInterval(refreshQueue, 5000); return; }
  let fallbackTimer = null;
  const startFallback = () => { if (!fallbackTimer) fallbackTimer = setInterval(refreshQueue, 5000); };
  try {
    const es = new EventSource(withToken('/api/v1/events'));
    es.addEventListener('queue', () => { refreshQueue(); });
    es.onopen = () => { if (fallbackTimer) { clearInterval(fallbackTimer); fallbackTimer = null; } };
    es.onerror = () => { startFallback(); };  // 浏览器会自动重连，期间用轮询兜底
  } catch (_) { startFallback(); }
}

// ---------- 启动 ----------
// 电视端 WebView 遥控器快捷键入口：APK 通过 evaluateJavascript 调用 mdGo('live') / mdGo('song') 一键直达。
// 也便于在地址后加 #live / #song 直接进对应页面（老电视没有专用键时的兜底）。
window.mdGo = function (page) {
  if (page === 'home') { showHome(); return true; }
  const titles = {
    live: '电视直播', song: '歌名', singer: '歌星', local: '本地曲库',
    chang: '常唱', fav: '收藏', cat: '分类', rank: '排行榜'
  };
  if (Object.prototype.hasOwnProperty.call(titles, page)) { showSub(page, titles[page]); return true; }
  return false;
};
// 遥控器返回键 window.mdBack 定义在弹窗辅助区（关弹窗优先于切页）。
// 首页数字键快捷：1 = K歌(歌名搜索)，2 = 直播。仅首页生效，搜索页/输入框照常接受数字。
document.addEventListener('keydown', (e) => {
  if (!$('#home').classList.contains('show')) return;
  if (e.key === '1') { e.preventDefault(); window.mdGo('song'); }
  else if (e.key === '2') { e.preventDefault(); window.mdGo('live'); }
});
// 地址栏 hash 直达：/tv#live 进直播、/tv#song 进歌名搜索（没有专用键的电视/浏览器兜底）
const initialHash = (location.hash || '').replace(/^#/, '');
if (initialHash) window.mdGo(initialHash);
else {
  // 开机默认直接进电视直播（老人最常用：看电视）。频道表异步加载，
  // 置位后由 renderLiveList 在首个频道渲染出来时把焦点落到它上面（按确定键即播放）。
  liveFocusPending = true;
  window.mdGo('live');
}
buildKb();
refreshStatus();
setInterval(refreshStatus, 15000);
refreshQueue();
startQueueEvents();
syncPrefs();
audio.volume = 0.8;
