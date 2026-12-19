#!/usr/bin/env python3
"""幂等给 tv.html 打直播入口补丁：首页卡片 + CSS + 直播页 JS。"""
import sys, pathlib

p = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else 'tv.html')
s = p.read_text(encoding='utf-8')

def ins(anchor, addition, tag, before=False):
    global s
    if tag in s:
        print(f'skip: {tag}'); return
    if anchor not in s:
        print(f'ERROR anchor not found: {tag} :: {anchor[:70]!r}'); sys.exit(2)
    s = s.replace(anchor, (addition + anchor) if before else (anchor + addition), 1)
    print(f'ok: {tag}')

# 1) CSS
anchor = "</style>"
css = """
  /* ====== 直播页 ====== */
  .card-live { background-image: linear-gradient(135deg,#3a1c5c,#12294a); }
  #liveVideo { position:absolute; inset:0; width:100%; height:100%; object-fit:contain; background:#000; z-index:0; }
  #liveEmpty { position:absolute; inset:0; z-index:1; display:flex; align-items:center; justify-content:center;
    color:rgba(255,255,255,.5); font-size:15px; }
  #liveCats { flex-wrap:wrap; align-content:flex-start; height:auto; max-height:88px; padding-bottom:6px; }
  .live-cat {
    padding:5px 12px; border-radius:16px; font-size:13px; background:rgba(255,255,255,.07);
    border:1px solid rgba(255,255,255,.12); color:rgba(255,255,255,.8); cursor:pointer;
  }
  .live-cat.on { color:var(--accent); border-color:var(--accent); background:rgba(39,204,164,.12); }
  .live-row {
    display:flex; align-items:center; gap:10px; padding:9px 12px; border-bottom:1px solid rgba(255,255,255,.06);
    cursor:pointer; border-radius:6px;
  }
  .live-row.on { background:rgba(39,204,164,.16); }
  .live-row .idx { width:34px; color:rgba(255,255,255,.45); font-size:13px; }
  .live-row .nm { flex:1; font-size:16px; color:var(--orange); }
  .live-row .gp { font-size:12px; color:rgba(255,255,255,.45); }
  #livePager { display:none; align-items:center; gap:12px; margin-top:8px; font-size:14px; }
  #livePager .pager { flex:1; text-align:center; }
"""
ins(anchor, css, 'live-css', before=True)

# 2) 首页卡片
anchor = """    <div class="card card-cat focusable" data-go="cat" style="background-image:url(/tv/assets/home_card_category.webp)" data-page-node-id="aIyGHcIxaV4CJknpn36AwA">分类</div>
"""
ins(anchor, """    <div class="card card-live focusable" data-go="live">📺 直播</div>
""", 'live-card')

# 3) subPlayer 内加直播 video + 空态
anchor = """      <div id="subNp" data-page-node-id="rCNPcCzH13Ef0aN5DxWlep">"""
ins(anchor, """      <video id="liveVideo" playsinline style="display:none"></video>
      <div id="liveEmpty" style="display:none">📺 选一个频道开始观看</div>
""", 'live-video', before=True)

# 4) 直播分组条 + 列表 + 分页
anchor = """    <div id="subCats" data-page-node-id="6p9BlxOoxADuWiyoe02ONK"></div>
"""
ins(anchor, """    <div id="liveCats" style="display:none;margin-top:10px"></div>
    <div id="liveList" style="display:none;flex:1;margin-top:8px;overflow-y:auto;padding:6px 10px;background:rgba(10,8,26,.45);border-radius:6px"></div>
    <div id="livePager">
      <div class="pager focusable" id="livePrev">上一页</div>
      <div id="livePageInfo">1 / 1</div>
      <div class="pager focusable" id="liveNext" style="margin-left:auto">下一页</div>
    </div>
""", 'live-list-html')

# 5) 变量
anchor = "let subPage = null, subTitle = '';\n"
ins(anchor, """let liveChannels = [], liveGroups = [], liveMeta = {};
let liveGroup = '全部', liveKeyword = '', livePage = 1, livePlaying = null;
const LIVE_PAGE_SIZE = 20;
let liveHls = null;
""", 'live-vars')

# 6) showHome：离开直播页时停播（在 subPage = null 之前插入）
anchor = """function showHome() {
"""
ins(anchor, """  stopLivePlayback();
""", 'showhome-stop')

# 7) showSub：直播专用显隐（插在 enterPage(name) 之前）
anchor = """  enterPage(name);
}
function enterPage(name) {
"""
addition = """  const live = (name === 'live');
  $('#liveCats').style.display = live ? 'flex' : 'none';
  $('#liveList').style.display = live ? 'block' : 'none';
  $('#livePager').style.display = live ? 'flex' : 'none';
  $('#liveVideo').style.display = 'none';
  $('#liveEmpty').style.display = live ? 'flex' : 'none';
"""
ins(anchor, addition, 'showsub-live', before=True)

# 8) enterPage：直播分支（插在 cat 分支之后，保留原闭合括号）
anchor = """  else if (name === 'cat') renderCatRoot();
"""
ins(anchor, """  else if (name === 'live') loadLiveChannels();
""", 'enterpage-live')

# 9) 首页卡片点击
anchor = """    else if (g === 'cat') showSub('cat', '分类');
"""
ins(anchor, """    else if (g === 'live') showSub('live', '电视直播');
""", 'card-click-live')

# 10) 直播页 JS 实现（插在启动注释前）
anchor = "// ---------- 启动 ----------"
js = r"""
// ---------- 电视直播 ----------
function stopLivePlayback() {
  if (liveHls) { try { liveHls.destroy(); } catch (e) {} liveHls = null; }
  const v = $('#liveVideo'); try { v.pause(); } catch (e) {}
  v.removeAttribute('src'); v.style.display = 'none';
  if ($('#liveEmpty')) $('#liveEmpty').style.display = 'flex';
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
    liveGroup = '全部'; livePage = 1;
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
  let list = liveChannels;
  if (liveGroup !== '全部') list = list.filter((c) => c.group === liveGroup);
  const pages = Math.max(1, Math.ceil(list.length / LIVE_PAGE_SIZE));
  if (livePage > pages) livePage = pages;
  const slice = list.slice((livePage - 1) * LIVE_PAGE_SIZE, livePage * LIVE_PAGE_SIZE);
  $('#livePageInfo').textContent = livePage + ' / ' + pages;
  const box = $('#liveList'); box.innerHTML = '';
  slice.forEach((c, i) => {
    const row = document.createElement('div');
    row.className = 'live-row focusable' + (livePlaying === c.url ? ' on' : '');
    row.tabIndex = 0;
    row._chUrl = c.url; // 记录频道 URL，播放时只更新 class 不重建列表（保住遥控器焦点）
    const idx = document.createElement('span'); idx.className = 'idx';
    idx.textContent = String((livePage - 1) * LIVE_PAGE_SIZE + i + 1).padStart(2, '0');
    const nm = document.createElement('span'); nm.className = 'nm'; nm.textContent = c.name;
    const gp = document.createElement('span'); gp.className = 'gp'; gp.textContent = c.group;
    row.appendChild(idx); row.appendChild(nm); row.appendChild(gp);
    row.addEventListener('click', () => playLive(c));
    box.appendChild(row);
  });
  if (!slice.length) box.innerHTML = '<div class="empty">该分组暂无频道</div>';
}
function playLive(ch) {
  $('#audio').pause();
  stopLivePlayback();
  livePlaying = ch.url;
  const v = $('#liveVideo');
  $('#liveEmpty').style.display = 'none';
  v.style.display = 'block';
  $('#subNp .t').textContent = ch.name;
  $('#subNp .s').textContent = ch.group + ' · 直播';
  const src = '/live/hls?url=' + encodeURIComponent(ch.url);
  if (window.Hls && Hls.isSupported()) {
    liveHls = new Hls({ manifestLoadingTimeOut: 30000, manifestLoadingMaxRetry: 2 });
    liveHls.loadSource(src); liveHls.attachMedia(v);
    liveHls.on(Hls.Events.ERROR, (_, data) => {
      if (data.fatal) toast('频道加载失败，换一个试试');
    });
  } else {
    v.src = src;
  }
  v.play().catch(() => {});
  // 只切换高亮，不重建列表——否则刚按 Enter 选中的行会被销毁、焦点掉回 body
  document.querySelectorAll('.live-row').forEach((r) => r.classList.toggle('on', r._chUrl === ch.url));
}
$('#livePrev').addEventListener('click', () => { if (livePage > 1) { livePage--; renderLiveList(); } });
$('#liveNext').addEventListener('click', () => { livePage++; renderLiveList(); });

"""
ins(anchor, js, 'live-js', before=True)

p.write_text(s, encoding='utf-8')
print('written', p)
