'use strict';
/**
 * maidong-ktv-server —— 麦动 KTV 服务端（独立部署版）
 *
 * 三层架构（对齐 junyao/ktv-home 部署模式）：
 *   服务端（本工程，docker 部署到 NAS）+ 电视端（/tv 或安卓 APK）+ 手机端（/m）
 * 音源：内置酷我搜索/歌词/榜单 + LX 沙箱脚本解析 musicUrl
 * 曲库：全量缓存到 NAS 卷 /music，索引在 /data
 *
 * 零 npm 依赖，Node >= 18 即可运行。
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const dgram = require('dgram');
const os = require('os');
const zlib = require('zlib');

// 进程级兜底：单条流/单个请求的异常不允许把整个服务带崩（只记录，继续服务）。
// 10 分钟内超过 5 次则主动退出，让 Docker 重启而不是带病长期运行。
const FATAL_WINDOW_MS = 10 * 60 * 1000;
const FATAL_MAX = 5;
let fatalEvents = [];
function onFatal(type, e) {
  const now = Date.now();
  fatalEvents = fatalEvents.filter((t) => now - t <= FATAL_WINDOW_MS);
  fatalEvents.push(now);
  console.error(`[${type}]`, e);
  if (fatalEvents.length > FATAL_MAX) {
    console.error(`[fatal] 10 分钟内 ${type} 等未捕获异常 ${fatalEvents.length} 次（>${FATAL_MAX}），进程退出以便重启恢复`);
    process.exit(1);
  }
}
process.on('uncaughtException', (e) => onFatal('uncaughtException', e));
process.on('unhandledRejection', (e) => onFatal('unhandledRejection', e));

const { assertPublicUrl, MAX_REDIRECTS } = require('./src/url-safety');
const { planEviction } = require('./src/cache-lru');
const { EvictedStore } = require('./src/evicted');

// 直播/代下载仅允许公网地址；内网直播源可显式设 LIVE_ALLOW_PRIVATE_HOSTS=true。
const LIVE_ALLOW_PRIVATE_HOSTS = /^(1|true|yes|on)$/i.test(String(process.env.LIVE_ALLOW_PRIVATE_HOSTS || ''));
const LIVE_PROXY_SECRET = process.env.LIVE_PROXY_SECRET || '';
if (!LIVE_PROXY_SECRET || LIVE_PROXY_SECRET === 'change-me-to-a-random-hex') {
  console.error('❌ LIVE_PROXY_SECRET 未设置或仍是默认占位值，拒绝启动。');
  console.error('   请生成一个随机串并写入 .env / docker-compose.yml，例如：openssl rand -hex 16');
  process.exit(1);
}
function liveSign(u) {
  return require('crypto').createHmac('sha256', LIVE_PROXY_SECRET).update(u).digest('hex').slice(0, 32);
}

// CORS：默认不返回通配头；配置 CORS_ALLOW_ORIGIN 时回显该 origin（同源请求无需 CORS）。
const CORS_ALLOW_ORIGIN = process.env.CORS_ALLOW_ORIGIN || '';
function corsHeaders() {
  return CORS_ALLOW_ORIGIN ? { 'Access-Control-Allow-Origin': CORS_ALLOW_ORIGIN } : {};
}

const { LxSandbox } = require('./src/lx-sandbox');
const kw = require('./src/kw');
const kwUrl = require('./src/kw-url');
const { LibraryCache } = require('./src/cache');
const { BulkDownloader } = require('./src/bulk');
const { SongQueue } = require('./src/queue');
const { MuseRank } = require('./src/muse-rank');
const { KtvApi } = require('./src/vendor-ktv-api');
const dlBudget = require('./src/dl-budget');
const {
  createSemaphore, pruneUrlCache, capMap, etagFor, rewriteLivePlaylist, checkFreeSpace, freeBytes,
} = require('./src/server-utils');

// ----- muse 云曲库换链（和音元官方接口，仅在服务端调用） -----
// 客户端通过 /api/v1/muse/url 间接换链，本机设备不接触 kk456/ac16/cherryonline 域名，
// 官方的免费版提示/设备识别全部发生在 NAS 这台"新设备"上。
const museApi = new KtvApi({ debug: false });
const museUrlCache = new Map();   // no -> { url, at }（CDN 签名会过期，缓存 5 分钟）
const museUrlInflight = new Map();
const MUSE_URL_TTL = 5 * 60 * 1000;
const KW_URL_TTL = 3 * 60 * 1000;

// ----- 可选访问鉴权（默认关闭；设置 ACCESS_TOKEN 后，HTTP 入口都要带 token） -----
// 局域网通常不用；放公网或共享网络时建议开启。token 走 query 参数 ?token= 或 header X-Access-Token。
const ACCESS_TOKEN = process.env.ACCESS_TOKEN || '';

// 轻量命中率计数（只统计本进程内的直链解析命中，重启归零）
const stats = { museHit: 0, museMiss: 0, kwHit: 0, kwMiss: 0 };

// 慢请求日志阈值（毫秒）；>= 该值或 5xx 的请求会打一行日志
const SLOW_LOG_MS = Number(process.env.SLOW_LOG_MS || 2000);

// ----- 磁盘水位监控（曲库 / 数据卷；低于阈值告警，webhook 走 ALERT_WEBHOOK） -----
const DISK_WARN_MB = Math.max(0, Number(process.env.DISK_WARN_MB || 2048) || 2048);
const DISK_CHECK_INTERVAL_MS = Math.max(60_000, Number(process.env.DISK_CHECK_INTERVAL_MS || 300_000) || 300_000);
const DISK_ALERT_INTERVAL_MS = Math.max(60_000, Number(process.env.DISK_ALERT_INTERVAL_MS || 6 * 3600_000) || 6 * 3600_000);
const diskState = { checkedAt: 0, freeMB: null, warn: false, warnAt: 0 };

// ----- ffmpeg 可用性（启动时探测一次，供 /health 展示） -----
const ffmpegBin = process.env.FFMPEG_BIN || 'ffmpeg';
let ffmpegOk = false;
try {
  const r = require('child_process').spawnSync(ffmpegBin, ['-version'], { timeout: 5000, stdio: 'ignore' });
  ffmpegOk = r.status === 0;
} catch (_) { ffmpegOk = false; }

// ----- 数据备份（library-index.json / queue.json / muse.db / lx / live） -----
const BACKUP_ENABLED = process.env.BACKUP_ENABLED !== '0';
const BACKUP_INTERVAL_MS = Math.max(3600_000, Number(process.env.BACKUP_INTERVAL_HOURS || 24) * 3600_000);
const BACKUP_KEEP = Math.max(1, Number(process.env.BACKUP_KEEP || 3));
const BACKUP_DEST = process.env.BACKUP_DEST || '';
const backupState = { lastAt: 0, ok: null, error: null, lastDir: null };

// ----- 直播分片短 TTL 缓存（同一频道多设备看同一分片不重复回源） -----
const LIVE_SEG_TTL_MS = Math.max(0, Number(process.env.LIVE_SEG_TTL_MS ?? 5000));
const LIVE_SEG_MAX_BYTES = 2 * 1024 * 1024;
const LIVE_SEG_CACHE_MAX = 256;
const liveSegCache = new Map(); // url -> { buf, ct, at }
function liveSegGet(url) {
  if (LIVE_SEG_TTL_MS <= 0) return null;
  const hit = liveSegCache.get(url);
  if (!hit) return null;
  if (Date.now() - hit.at > LIVE_SEG_TTL_MS) { liveSegCache.delete(url); return null; }
  return hit;
}
function liveSegSet(url, buf, ct) {
  if (LIVE_SEG_TTL_MS <= 0 || !buf || buf.length > LIVE_SEG_MAX_BYTES) return;
  liveSegCache.set(url, { buf, ct, at: Date.now() });
  while (liveSegCache.size > LIVE_SEG_CACHE_MAX) liveSegCache.delete(liveSegCache.keys().next().value);
}

// ----- metrics 持久化（重启不归零）：DATA_DIR/metrics.json，60s 落一次盘 -----
function loadPersistedMetrics() {
  try {
    const saved = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'metrics.json'), 'utf8'));
    if (saved && typeof saved === 'object') {
      for (const k of ['requests', 'errors5xx', 'slow']) {
        if (Number.isFinite(saved[k])) metrics[k] = saved[k];
      }
    }
  } catch (_) { /* 首次启动没有文件 */ }
}
async function persistMetrics() {
  try {
    const tmp = path.join(DATA_DIR, 'metrics.json.tmp');
    await fs.promises.writeFile(tmp, JSON.stringify({ requests: metrics.requests, errors5xx: metrics.errors5xx, slow: metrics.slow }), 'utf8');
    await fs.promises.rename(tmp, path.join(DATA_DIR, 'metrics.json'));
  } catch (_) { /* 落盘失败不影响服务 */ }
}

// 上游并发控制：避免多台电视同时点歌把 CDN / 磁盘 / ffmpeg 打满
// 全局下载预算：server 代理缓存、cache 自动缓存、bulk 批量下载共用同一个上限（DOWNLOAD_BUDGET）
const downloadSem = {
  acquire: (timeoutMs) => dlBudget.acquire(timeoutMs || 30000, 'interactive'),
  release: () => dlBudget.release('interactive'),
  stats: () => dlBudget.stats(),
};
const hlsSem = createSemaphore(Math.max(1, Number(process.env.MAX_CONCURRENT_HLS || 2)));

// 运行指标（/api/v1/metrics 暴露；进程重启归零）
const metrics = {
  requests: 0, errors5xx: 0, slow: 0, liveActive: 0, startedAt: Date.now(),
};
let lastAlertAt = 0;
function alertWebhook(text) {
  const url = process.env.ALERT_WEBHOOK;
  if (!url) return;
  const now = Date.now();
  if (now - lastAlertAt < 60 * 1000) return; // 最多 1 条/分钟，防刷屏
  lastAlertAt = now;
  try {
    const u = new URL(url);
    const lib = u.protocol === 'https:' ? require('https') : require('http');
    const req = lib.request({
      hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search, method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    }, (res) => res.resume());
    req.on('error', () => {});
    req.end(JSON.stringify({ text, at: new Date().toISOString() }));
  } catch (_) { /* 告警失败不影响业务 */ }
}

function resolveMuseUrl(no) {
  const hit = museUrlCache.get(no);
  if (hit && Date.now() - hit.at < MUSE_URL_TTL) { stats.museHit++; return Promise.resolve(hit.url); }
  stats.museMiss++;
  if (museUrlInflight.has(no)) return museUrlInflight.get(no);
  const job = (async () => {
    try {
      const cdn = await museApi.getSongUrl(no, '720', false);
      if (!cdn) return null;
      const path = '/ts/' + encodeURIComponent(no + '.ts') + '?src=' + encodeURIComponent(cdn);
      museUrlCache.set(no, { url: path, at: Date.now() });
      capMap(museUrlCache, 1000);
      return path;
    } finally {
      museUrlInflight.delete(no);
    }
  })();
  museUrlInflight.set(no, job);
  return job;
}

const VERSION = '1.4.5';
const PORT = Number(process.env.PORT || 8080);
const DISCOVERY_PORT = Number(process.env.DISCOVERY_PORT || 18888);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const MUSIC_DIR = process.env.MUSIC_DIR || path.join(__dirname, 'music');
const WEB_DIR = path.join(__dirname, 'web');
const LX_DIR = path.join(DATA_DIR, 'lx');

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(MUSIC_DIR, { recursive: true });
fs.mkdirSync(LX_DIR, { recursive: true });
fs.mkdirSync(path.join(MUSIC_DIR, 'ts'), { recursive: true });

// 云盘同步（cloud189-sync）写进 DATA_DIR/sync-status.json 的结果，供 /api/v1/health 展示
function readSyncStatus() {
  try {
    const p = path.join(DATA_DIR, 'sync-status.json');
    const st = fs.statSync(p);
    const data = JSON.parse(fs.readFileSync(p, 'utf8'));
    const ageMin = Math.floor((Date.now() - st.mtimeMs) / 60000);
    const sync = { ...data, ageMinutes: ageMin, stale: ageMin > 30 * 60 };
    if (sync.ok === false) console.error('[health] 云盘同步检查未通过，请检查 data/sync-status.json 与同步容器日志');
    return sync;
  } catch (_) {
    return null; // 没跑过同步 / 文件损坏都当没有
  }
}

// ---------- LX 沙箱 + 脚本持久化 ----------

const sandbox = new LxSandbox();

function persistLx(scriptText) {
  const metaObj = sandbox.currentInfo();
  const scriptPath = path.join(LX_DIR, 'script.js');
  const metaPath = path.join(LX_DIR, 'meta.json');
  const tmpScript = scriptPath + '.tmp';
  const tmpMeta = metaPath + '.tmp';
  try {
    fs.writeFileSync(tmpScript, scriptText, 'utf8');
    fs.writeFileSync(tmpMeta, JSON.stringify(metaObj, null, 2), 'utf8');
    fs.renameSync(tmpScript, scriptPath);
    fs.renameSync(tmpMeta, metaPath);
  } catch (e) {
    // 失败时保留旧版本：清掉本次临时文件，不覆盖已存在的 script.js / meta.json
    try { fs.unlinkSync(tmpScript); } catch (_) { /* ignore */ }
    try { fs.unlinkSync(tmpMeta); } catch (_) { /* ignore */ }
    throw e;
  }
}

// ---------- 直播源（拉取 live.m3u + 定时刷新 + HLS 反代） ----------
const { LiveSource } = require('./src/live-source');
const liveSource = new LiveSource({ dataDir: DATA_DIR });
liveSource.start();

function clearPersistedLx() {
  ['script.js', 'meta.json'].forEach((f) => {
    try { fs.unlinkSync(path.join(LX_DIR, f)); } catch (_) { /* ignore */ }
  });
}

async function importLxScript(scriptText) {
  const result = await sandbox.load(scriptText);
  if (!result.ok) return result;
  persistLx(scriptText);
  return result;
}

// 启动时恢复音源：配置了 LX_SOURCE_URL 就先远程拉取（失败自动回退本地 script.js），并按间隔定时刷新
const { startLxAutoFetch } = require('./src/lx-autofetch');
startLxAutoFetch({ sandbox, LX_DIR, persistLx }).catch((e) => {
  console.error('[lx] 音源初始化异常:', e.message);
});

// ---------- 统一直链解析：内置酷我优先（免 LX 脚本），失败回退 LX ----------

// 酷我直链缓存：CDN 签名有有效期，缓存 3 分钟；inflight 去重避免同歌并发重复打接口
const kwUrlCache = new Map();   // `${songId}|${quality}` -> { url, at }
const kwUrlInflight = new Map();

function songIdOf(song) {
  return String(song && (song.songId || song.musicId || song.songmid || song.id) || '').replace(/^MUSIC_/i, '');
}

async function resolveKwUrlCached(songId, quality) {
  const key = songId + '|' + (quality || '128k');
  const hit = kwUrlCache.get(key);
  if (hit && Date.now() - hit.at < KW_URL_TTL) { stats.kwHit++; return hit.url; }
  stats.kwMiss++;
  if (kwUrlInflight.has(key)) return kwUrlInflight.get(key);
  const job = (async () => {
    try {
      const url = await kwUrl.resolveKwUrl(songId, quality);
      // 只缓存成功结果；失败(接口风控/变动)不缓存，下次点歌可重试
      if (url) { kwUrlCache.set(key, { url, at: Date.now() }); capMap(kwUrlCache, 1000); stats.kwLastOkAt = Date.now(); }
      return url;
    } finally {
      kwUrlInflight.delete(key);
    }
  })();
  kwUrlInflight.set(key, job);
  return job;
}

async function resolveSongUrl(song) {
  const viaKw = await resolveKwUrlCached(songIdOf(song), song && song.quality);
  if (viaKw) return viaKw;
  if (sandbox.ready) return sandbox.resolveMusicUrl(song && song.musicInfo, (song && song.quality) || '128k');
  return null;
}

// ---------- 曲库缓存 + 点歌队列 ----------

const cache = new LibraryCache(DATA_DIR, MUSIC_DIR, {
  resolveMusicUrl: (musicInfo, quality) => resolveSongUrl({ ...musicInfo, quality }),
  fetchLyric: (songId) => kw.lyric(songId),
});

const queue = new SongQueue(DATA_DIR);

// ----- 收藏 / 播放次数（服务端持久化，多设备共享；替代只存在浏览器 localStorage） -----
const PREFS_FILE = path.join(DATA_DIR, 'prefs.json');
const prefs = { favs: {}, playCounts: {} };
try {
  const raw = JSON.parse(fs.readFileSync(PREFS_FILE, 'utf8'));
  if (raw && typeof raw === 'object') {
    if (raw.favs && typeof raw.favs === 'object') prefs.favs = raw.favs;
    if (raw.playCounts && typeof raw.playCounts === 'object') prefs.playCounts = raw.playCounts;
  }
} catch (_) { /* 没有就空 */ }
let prefsTimer = null;
let prefsDirty = false;
// 字段级并发控制：客户端带 baseUpdatedAt 时与服务端不一致则 409，让客户端重取再提交。
let prefsUpdatedAt = (() => {
  try {
    const raw = JSON.parse(fs.readFileSync(PREFS_FILE, 'utf8'));
    return raw && typeof raw.updatedAt === 'string' ? raw.updatedAt : '';
  } catch (_) { return ''; }
})();
function cleanPrefsMap(obj, max) {
  const out = {};
  let n = 0;
  for (const k of Object.keys(obj)) {
    if (n++ >= max) break;
    const v = obj[k];
    if (v === null || typeof v !== 'object') continue;
    out[k] = v;
  }
  return out;
}
function savePrefsSoon() {
  prefsDirty = true;
  if (prefsTimer) return;
  prefsTimer = setTimeout(() => {
    prefsTimer = null;
    flushPrefs().catch(() => {});
  }, 500);
  if (prefsTimer.unref) prefsTimer.unref();
}
async function flushPrefs() {
  if (!prefsDirty) return;
  prefsDirty = false;
  try {
    const tmp = PREFS_FILE + '.tmp';
    const payload = { ...prefs, updatedAt: prefsUpdatedAt };
    await fs.promises.writeFile(tmp, JSON.stringify(payload), 'utf8');
    await fs.promises.rename(tmp, PREFS_FILE);
  } catch (e) {
    prefsDirty = true;
    console.error('[prefs] 落盘失败:', e.message);
  }
}

// ----- 队列变更推送（SSE）：电视端订阅后不用每 5 秒轮询 -----
const sseClients = new Set();
function sseBroadcast(event, data) {
  if (!sseClients.size) return;
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const client of sseClients) {
    try { client.write(payload); } catch (_) { sseClients.delete(client); }
  }
}
function queueChanged() {
  sseBroadcast('queue', { items: queue.list(), current: queue.current() });
}

// ----- 酷我查询结果 TTL 缓存（搜索/榜单/歌词；同一关键词多设备重复点歌不再打上游） -----
const KW_CACHE_TTL_MS = Math.max(0, Number(process.env.KW_CACHE_TTL_MS ?? 60000));
const kwCache = new Map();
const kwInflight = new Map();
async function kwCached(key, ttlMs, fn) {
  const ttl = Math.max(0, Number(ttlMs) || 0);
  if (KW_CACHE_TTL_MS <= 0 || ttl <= 0) return fn();
  const hit = kwCache.get(key);
  if (hit && Date.now() - hit.at < ttl) return hit.value;
  const inflight = kwInflight.get(key);
  if (inflight) return inflight;
  const job = (async () => {
    try {
      const value = await fn();
      kwCache.set(key, { at: Date.now(), value });
      if (kwCache.size > 500) kwCache.delete(kwCache.keys().next().value);
      return value;
    } finally {
      kwInflight.delete(key);
    }
  })();
  kwInflight.set(key, job);
  return job;
}

// muse.db 全库批量下载（最常唱优先；MV 落盘目录可用 BULK_DIR 指定，如挂载的 /mv）
const BULK_DIR = process.env.BULK_DIR || path.join(MUSIC_DIR, 'ts');
const bulk = new BulkDownloader(DATA_DIR, BULK_DIR);

// MV → HLS 转封装缓存（网页端 <video>+hls.js 播放；骏耀同思路，-c copy 秒级）
const { HlsCache } = require('./src/hls');
const ets = require('./src/ets');
const hlsCache = new HlsCache(process.env.HLS_DIR || path.join(DATA_DIR, 'hls'));

// 启动清理：上次异常退出（kill -9 / 断电 / OOM）遗留的 .part 半截文件，否则磁盘只增不减
const PART_TTL_HOURS = Number(process.env.PART_TTL_HOURS || 6);
async function cleanupStaleParts(rootDirs, maxAgeMs, skip = new Set()) {
  let removed = 0;
  const walk = async (dir, depth) => {
    if (depth > 4) return;
    let entries;
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const ent of entries) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) { await walk(p, depth + 1); continue; }
      if (!ent.name.endsWith('.part')) continue;
      if (skip.has(path.resolve(p))) continue; // 在途下载，绝不能删
      try {
        const st = await fs.promises.stat(p);
        if (Date.now() - st.mtimeMs > maxAgeMs) { await fs.promises.unlink(p); removed++; }
      } catch (_) { /* ignore */ }
    }
  };
  for (const d of rootDirs.filter(Boolean)) await walk(d, 0);
  if (removed) console.log(`[housekeeping] 清理遗留 .part 文件: ${removed} 个`);
  return removed;
}
const activeDownloads = new Set(); // 在途 .part 绝对路径，清理时跳过
const PART_DIRS = [MUSIC_DIR, BULK_DIR, process.env.HLS_DIR || path.join(DATA_DIR, 'hls')];
cleanupStaleParts(PART_DIRS, PART_TTL_HOURS * 3600 * 1000, activeDownloads).catch(() => {});   // 后台跑，不阻塞启动

/** 按 muse 编号找 MV 源文件：先查原编号名缓存（music/ts），再查批量下载的「歌手 - 歌名.ts」。 */
async function findMvSource(no) {
  const entry = bulk.entryByNo(no);
  if (!entry) return null;
  const orig = path.join(TS_DIR, entry.file);
  if (await statSize(orig) > 0) return orig;
  return bulk.findExistingByMuseFile(entry.file);
}

// muse.db 排行榜（与安卓端同源，只读）
const museRank = new MuseRank(DATA_DIR, MUSIC_DIR, { bulkDir: BULK_DIR });

// ---------- 工具 ----------

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

// JSON 响应：客户端支持 gzip 且体积 > 1KB 时压缩（曲库/榜单这类大 JSON 能省 80% 带宽）。
const GZIP_MIN_BYTES = 1024;
function acceptsGzip(req) {
  return !!(req && req.headers && /\bgzip\b/.test(String(req.headers['accept-encoding'] || '')));
}
function sendJson(res, code, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  const req = res.req;
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    ...corsHeaders(),
    Vary: 'Accept-Encoding',
  };
  if (body.length >= GZIP_MIN_BYTES && acceptsGzip(req)) {
    const gz = zlib.gzipSync(body);
    headers['Content-Encoding'] = 'gzip';
    headers['Content-Length'] = gz.length;
    res.writeHead(code, headers);
    return res.end(gz);
  }
  headers['Content-Length'] = body.length;
  res.writeHead(code, headers);
  res.end(body);
}

/** 带 ETag/304 的 JSON 响应（轮询接口用：内容没变回 304，不带 body）。 */
function sendJsonCached(req, res, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  const etag = etagFor(body.toString('utf8'));
  if (req && req.headers && req.headers['if-none-match'] === etag) {
    res.writeHead(304, { ETag: etag, 'Cache-Control': 'no-cache', ...corsHeaders() });
    return res.end();
  }
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    ETag: etag,
    'Cache-Control': 'no-cache',
    ...corsHeaders(),
    Vary: 'Accept-Encoding',
  };
  if (body.length >= GZIP_MIN_BYTES && acceptsGzip(req)) {
    const gz = zlib.gzipSync(body);
    headers['Content-Encoding'] = 'gzip';
    headers['Content-Length'] = gz.length;
    res.writeHead(200, headers);
    return res.end(gz);
  }
  headers['Content-Length'] = body.length;
  res.writeHead(200, headers);
  res.end(body);
}

// bulk.status() 结果缓存 1 秒：电视端轮询 /bulk/status 时不重复扫记录文件
let bulkStatusCache = { at: 0, value: null };
function bulkStatusCached() {
  const now = Date.now();
  if (bulkStatusCache.value && now - bulkStatusCache.at < 1000) return bulkStatusCache.value;
  bulkStatusCache = { at: now, value: bulk.status() };
  return bulkStatusCache.value;
}

function readBody(req, limit = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// 一次性登录页：通过 POST 提交 token 换 cookie，避免 token 出现在 URL / 浏览器历史 / 代理日志 / Referer
function loginHtml(error = '') {
  const msg = error ? `<p class="err">${error}</p>` : '';
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>麦动 KTV 登录</title>
<style>
  body{font-family:system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;background:#12141a;color:#e8eaf0;
       display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}
  .card{background:#1d2029;border:1px solid #2d3240;border-radius:12px;padding:32px;width:min(92vw,360px)}
  h1{font-size:20px;margin:0 0 8px} p{color:#9aa3b5;font-size:13px;margin:0 0 20px}
  input{width:100%;box-sizing:border-box;padding:10px 12px;border-radius:8px;border:1px solid #3a4050;
        background:#10121a;color:#e8eaf0;font-size:14px;margin-bottom:14px}
  button{width:100%;padding:10px;border:0;border-radius:8px;background:#4f8cff;color:#fff;font-size:14px;cursor:pointer}
  .err{color:#ff8080;margin:0 0 12px}
</style></head><body><div class="card">
<h1>麦动 KTV</h1><p>输入访问令牌后自动进入电视端，令牌只写入 HttpOnly cookie。</p>
${msg}
<form method="post" action="/login">
  <input type="password" name="token" placeholder="访问令牌" autocomplete="current-password" required autofocus>
  <button type="submit">登录</button>
</form></div></body></html>`;
}

/** 把读流接到响应：读流出错只结束当前连接，不抛出未捕获异常；客户端断开时销毁读流释放 fd。 */
function pipeStreamToRes(stream, res) {
  stream.on('error', (e) => {
    console.error('[static] 读取失败:', e.message);
    if (!res.destroyed) res.destroy();
  });
  res.on('close', () => { if (!stream.destroyed) stream.destroy(); });
  stream.pipe(res);
}

/** 异步取文件大小（不存在/不是文件返回 0），避免在请求路径里用 existsSync/statSync 阻塞事件循环。 */
async function statSize(p) {
  try {
    const st = await fs.promises.stat(p);
    return st.isFile() ? st.size : 0;
  } catch (_) {
    return 0;
  }
}

const COMPRESSIBLE_EXT = new Set(['.html', '.js', '.css', '.json', '.svg', '.txt', '.map']);

/** 静态缓冲响应：>1KB 且客户端支持 gzip 时压缩后发出。 */
function sendStaticBuffer(req, res, buf, ext, common) {
  const headers = { ...common, 'Content-Type': MIME[ext] || 'application/octet-stream' };
  let body = buf;
  if (buf.length >= GZIP_MIN_BYTES && acceptsGzip(req)) {
    body = zlib.gzipSync(buf);
    headers['Content-Encoding'] = 'gzip';
  }
  headers['Content-Length'] = body.length;
  res.writeHead(200, headers);
  res.end(body);
}

function serveFile(req, res, filePath, headers = {}) {
  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    const etag = `"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
    const isHtml = ext === '.html';
    const common = {
      'Accept-Ranges': 'bytes',
      ETag: etag,
      'Cache-Control': isHtml ? 'no-cache' : 'public, max-age=3600',
      Vary: 'Accept-Encoding',
      ...headers,
    };
    if (req && req.headers && req.headers['if-none-match'] === etag) {
      res.writeHead(304, common);
      res.end();
      return;
    }
    // HTML 在服务端把 __V__ 换成当前版本号：页面引用的 JS/CSS 带 ?v= 后缀 → 升级后不吃旧缓存
    if (isHtml) {
      fs.readFile(filePath, 'utf8', (rErr, html) => {
        if (rErr) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Not Found'); return; }
        const body = Buffer.from(html.replace(/__V__/g, VERSION), 'utf8');
        sendStaticBuffer(req, res, body, ext, common);
      });
      return;
    }
    // 文本类静态资源支持 gzip（JS/CSS 压缩率很高，电视端加载更快）
    if (COMPRESSIBLE_EXT.has(ext) && acceptsGzip(req) && stat.size <= 4 * 1024 * 1024) {
      fs.readFile(filePath, (rErr, buf) => {
        if (rErr) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Not Found'); return; }
        sendStaticBuffer(req, res, buf, ext, common);
      });
      return;
    }
    res.writeHead(200, {
      'Content-Length': stat.size,
      ...common,
      'Content-Type': MIME[ext] || 'application/octet-stream',
    });
    pipeStreamToRes(fs.createReadStream(filePath), res);
  });
}

/** 带Range支持的媒体文件播放（电视端拖动进度/断点续传必需）。 */
function serveMediaFile(req, res, filePath, filename, contentType = 'audio/mpeg') {
  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    const range = req.headers.range;
    const baseHeaders = {
      'Accept-Ranges': 'bytes',
      'Content-Type': contentType,
      'Cache-Control': 'no-cache',
      ...corsHeaders(),
    };
    if (filename) baseHeaders['Content-Disposition'] = `inline; filename*=UTF-8''${encodeURIComponent(filename)}`;
    if (!range) {
      res.writeHead(200, { ...baseHeaders, 'Content-Length': stat.size });
      pipeStreamToRes(fs.createReadStream(filePath), res);
      return;
    }
    const m = String(range).match(/bytes=(\d*)-(\d*)/);
    let start = m && m[1] ? parseInt(m[1], 10) : 0;
    let end = m && m[2] ? parseInt(m[2], 10) : stat.size - 1;
    if (isNaN(start) || start < 0) start = 0;
    if (isNaN(end) || end >= stat.size) end = stat.size - 1;
    if (start > end) {
      res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
      res.end();
      return;
    }
    res.writeHead(206, {
      ...baseHeaders,
      'Content-Range': `bytes ${start}-${end}/${stat.size}`,
      'Content-Length': end - start + 1,
    });
    pipeStreamToRes(fs.createReadStream(filePath, { start, end }), res);
  });
}

// ---------- 播放/解析 ----------

function buildSongFromQuery(query) {
  const songId = String(query.get('songId') || '');
  if (!songId) return null;
  const title = query.get('title') || '';
  const singer = query.get('singer') || '';
  return {
    songId,
    title,
    singer,
    album: query.get('album') || '',
    pic: query.get('pic') || '',
    quality: query.get('quality') || '128k',
    musicInfo: kw.musicInfo(songId, title, singer),
  };
}

// ---------- 路由 ----------

async function handleApi(req, res, url) {
  const p = url.pathname;
  const q = url.searchParams;

  // ----- 直播频道表 -----
  if (p === '/api/v1/live/channels' && req.method === 'GET') {
    return sendJson(res, 200, liveSource.list({
      group: q.get('group'), keyword: q.get('keyword'),
      limit: Math.min(Math.max(1, Number(q.get('limit') || 3000)), 5000),
    }));
  }
  if (p === '/api/v1/live/refresh' && req.method === 'POST') {
    const ok = await liveSource.refresh();
    return sendJson(res, ok ? 200 : 502, { ok, meta: liveSource.meta });
  }

  // ----- 健康 / 音源 -----
  if (p === '/api/v1/health/live' && req.method === 'GET') {
    const meta = liveSource.meta || {};
    const refreshMs = Math.max(1, Number(process.env.LIVE_REFRESH_HOURS || 24)) * 3600 * 1000;
    const ageMs = meta.fetchedAt ? Date.now() - new Date(meta.fetchedAt).getTime() : Infinity;
    const channels = liveSource.channels.length;
    const ok = !!meta.fetchedAt && ageMs < 2 * refreshMs && channels > 0;
    const reason = !meta.fetchedAt ? '直播频道表从未拉取'
      : !(ageMs < 2 * refreshMs) ? '直播频道表已超过 2×刷新周期未更新'
      : channels <= 0 ? '直播频道数为 0' : undefined;
    return sendJson(res, 200, { ok, reason, uptime: Math.floor(process.uptime()), fetchedAt: meta.fetchedAt, channels, refreshMs });
  }
  if (p === '/api/v1/health/ready' && req.method === 'GET') {
    const checks = await healthChecks();
    const ready = checks.disk.ok && (checks.lx.ok || checks.kw.ok) && checks.ffmpeg.ok;
    if (!checks.ffmpeg.ok) console.warn('[ready] ffmpeg 不可用，readiness 置为未就绪');
    if (!checks.live.ok) console.warn(`[ready] 直播源暂不可用（channels=${checks.live.channels}），不影响 ready`);
    return sendJson(res, ready ? 200 : 503, { ok: ready, ready, checks });
  }
  if (p === '/api/v1/health' && req.method === 'GET') {
    const rate = (h, m) => (h + m > 0) ? Number((h / (h + m)).toFixed(3)) : null;
    const checks = await healthChecks();
    return sendJson(res, 200, {
      app: 'maidong-ktv-server', version: VERSION, ready: sandbox.ready,
      live: { channels: liveSource.channels.length, fetchedAt: liveSource.meta.fetchedAt, error: liveSource.meta.error },
      lx: sandbox.currentInfo(),
      sync: readSyncStatus(),
      uptime: Math.floor(process.uptime()),
      caches: {
        museUrl: { entries: museUrlCache.size, hitRate: rate(stats.museHit, stats.museMiss) },
        kwUrl: { entries: kwUrlCache.size, hitRate: rate(stats.kwHit, stats.kwMiss) },
        songFiles: cache.status().cached,
        queue: (queue.list && queue.list().length) || 0,
      },
      checks,
      disk: diskState,
      backup: backupState,
      auth: ACCESS_TOKEN ? 'on' : 'off',
    });
  }
  if (p === '/api/v1/metrics' && req.method === 'GET') {
    return sendJson(res, 200, {
      ...metrics,
      uptime: Math.floor(process.uptime()),
      downloads: dlBudget.stats(),
      hls: hlsSem.stats(),
      songCache: { pending: cache.pending.length, active: cache.active },
      bulk: { running: !!bulk.state.running, done: bulk.state.done, failed: bulk.state.failed },
      disk: diskState,
      cache: cacheUsage,
      backup: backupState,
      checks: await healthChecks(),
    });
  }
  if (p === '/api/v1/sources' && req.method === 'GET') {
    return sendJson(res, 200, {
      kw: { id: kw.ID, name: kw.NAME, actions: ['search', 'lyric', 'board'] },
      lx: sandbox.currentInfo(),
    });
  }

  // ----- LX 音源脚本管理 -----
  if (p === '/api/v1/lx/import' && req.method === 'POST') {
    // 导入脚本会改变沙箱执行内容，必须显式鉴权；未配置 ACCESS_TOKEN 时直接拒绝。
    if (!ACCESS_TOKEN) return sendJson(res, 503, { ok: false, error: '必须先设置 ACCESS_TOKEN 才能导入脚本' });
    const cookieToken = (() => {
      const raw = req.headers.cookie || '';
      const m = raw.match(/(?:^|;\s*)md_token=([^;]+)/);
      try { return m ? decodeURIComponent(m[1]) : ''; } catch (_) { return ''; }
    })();
    const supplied = req.headers['x-access-token'] || cookieToken || q.get('token');
    const authenticated = supplied === ACCESS_TOKEN;
    console.log(JSON.stringify({ at: new Date().toISOString(), event: 'lx/import', ip: req.socket.remoteAddress || 'unknown', bytes: Number(req.headers['content-length'] || 0), authenticated }));
    if (!authenticated) return sendJson(res, 401, { ok: false, error: 'unauthorized' });
    const body = await readBody(req);
    let script = null;
    const contentType = String(req.headers['content-type'] || '');
    if (contentType.includes('application/json')) {
      try { script = JSON.parse(body.toString('utf8')).script; } catch (_) { /* ignore */ }
    }
    if (script == null) script = body.toString('utf8');
    if (!script || script.length < 32) return sendJson(res, 400, { ok: false, error: '脚本内容为空' });
    const result = await importLxScript(script);
    return sendJson(res, result.ok ? 200 : 400, result);
  }
  if (p === '/api/v1/lx/current' && req.method === 'GET') {
    return sendJson(res, 200, sandbox.currentInfo());
  }
  if (p === '/api/v1/lx/current' && req.method === 'DELETE') {
    clearPersistedLx();
    await sandbox.load('// cleared');
    sandbox.ready = false;
    return sendJson(res, 200, { ok: true });
  }

  // ----- 搜索 / 榜单 / 歌词 -----
  if (p === '/api/v1/search' && req.method === 'GET') {
    const keyword = (q.get('keyword') || '').trim();
    if (!keyword) return sendJson(res, 400, { error: '缺少 keyword' });
    const page = Number(q.get('page') || 1);
    const limit = Math.min(Number(q.get('limit') || 30), 50);
    try {
      const songs = await kwCached('search|' + keyword + '|' + page + '|' + limit, 60_000, () => kw.search(keyword, page, limit));
      return sendJson(res, 200, { keyword, page, limit, songs: songs.map((s) => ({ ...s, cached: cache.has(s.songId) })) });
    } catch (e) {
      return sendJson(res, 502, { error: e.message });
    }
  }
  if (p === '/api/v1/board' && req.method === 'GET') {
    return sendJson(res, 200, { boards: kw.BOARDS });
  }

  // ----- muse.db 排行榜（与安卓端同源） -----
  if (p === '/api/v1/muse/rank' && req.method === 'GET') {
    return sendJson(res, 200, { available: museRank.available(), boards: museRank.rankPlaylists() });
  }
  if (p === '/api/v1/muse/rank/songs' && req.method === 'GET') {
    const id = q.get('id') || '';
    if (!id) return sendJson(res, 400, { error: '缺少 id' });
    const page = Math.max(1, Number(q.get('page') || 1));
    const pageSize = Math.min(Math.max(1, Number(q.get('pageSize') || 30)), 100);
    const r = museRank.rankSongs(id, page, pageSize);
    return sendJson(res, 200, { songs: r.songs, total: r.total, page, pageSize });
  }
  if (p === '/api/v1/board/songs' && req.method === 'GET') {
    const id = q.get('id') || '';
    const board = kw.BOARDS.find((b) => b.id === id);
    if (!board) return sendJson(res, 400, { error: '未知榜单 id' });
    try {
      const songs = await kwCached('board|' + board.bangId + '|' + q.get('page') + '|' + q.get('limit'), 300_000,
        () => kw.boardSongs(board.bangId, Number(q.get('page') || 1), Math.min(Number(q.get('limit') || 100), 100)));
      return sendJson(res, 200, { board: board.name, songs: songs.map((s) => ({ ...s, cached: cache.has(s.songId) })) });
    } catch (e) {
      return sendJson(res, 502, { error: e.message });
    }
  }
  if (p === '/api/v1/lyric' && req.method === 'GET') {
    const songId = q.get('songId') || '';
    if (!songId) return sendJson(res, 400, { error: '缺少 songId' });
    try {
      return sendJson(res, 200, { songId, lyric: await kwCached('lyric|' + songId, 6 * 3600_000, () => kw.lyric(songId)) });
    } catch (e) {
      return sendJson(res, 404, { error: e.message });
    }
  }

  // ----- 解析播放地址（播放时自动入 NAS 曲库） -----
  if (p === '/api/v1/song/url' && req.method === 'GET') {
    const song = buildSongFromQuery(q);
    if (!song) return sendJson(res, 400, { error: '缺少 songId' });
    const url = await resolveSongUrl(song);
    if (!url) return sendJson(res, 502, { error: '解析失败：无可用播放地址（内置酷我与 LX 脚本均未命中）' });
    cache.autoCache(song);
    return sendJson(res, 200, { songId: song.songId, quality: song.quality, url, cached: cache.has(song.songId) });
  }

  // ----- 曲库（NAS 缓存） -----
  if (p === '/api/v1/library' && req.method === 'GET') {
    return sendJson(res, 200, { songs: cache.list(), status: cache.status() });
  }
  // 安卓端点播缓存探测：按 muse 原文件名查（内部映射「歌手 - 歌名.ts」落盘名）
  if (p === '/api/v1/library/ts/check' && req.method === 'GET') {
    const file = q.get('file') || '';
    if (!/^[\w\u4e00-\u9fa5\-. ]+\.(ts|ls)$/i.test(file)) return sendJson(res, 400, { error: '非法文件名' });
    const orig = path.join(TS_DIR, file);
    if (await statSize(orig) > 0) return sendJson(res, 200, { exists: true, file });
    const friendly = bulk.findExistingByMuseFile(file);
    if (friendly) return sendJson(res, 200, { exists: true, file: path.basename(friendly) });
    return sendJson(res, 200, { exists: false });
  }
  // 安卓端点播换链：服务端调官方接口拿 CDN 直链，返回 NAS /ts 代理地址（未缓存会代下载并入库）
  if (p === '/api/v1/muse/url' && req.method === 'GET') {
    const no = (q.get('no') || '').trim();
    if (!/^\d{4,12}$/.test(no)) return sendJson(res, 400, { ok: false, error: '非法编号' });
    const pathU = await resolveMuseUrl(no);
    if (!pathU) return sendJson(res, 502, { ok: false, error: '换链失败' });
    return sendJson(res, 200, { ok: true, path: pathU });
  }
  // muse.db 原生曲库（bulk 批量下载的 .ts / MV），服务器分页浏览
  if (p === '/api/v1/library/ts' && req.method === 'GET') {
    const page = Math.max(1, Number(q.get('page') || 1));
    const pageSize = Math.min(Math.max(1, Number(q.get('pageSize') || 30)), 100);
    const keyword = (q.get('keyword') || '').trim().toLowerCase();
    const all = await tsLibraryAll();
    const filtered = keyword
      ? all.filter((e) => ((e.title || '') + ' ' + (e.singer || '')).toLowerCase().includes(keyword))
      : all;
    const from = (page - 1) * pageSize;
    return sendJson(res, 200, {
      songs: filtered.slice(from, from + pageSize),
      total: filtered.length,
      page,
      pageSize,
    });
  }
  if (p === '/api/v1/library/cache' && req.method === 'POST') {
    const body = await readBody(req);
    let payload;
    try { payload = JSON.parse(body.toString('utf8')); } catch (_) { return sendJson(res, 400, { error: 'JSON 解析失败' }); }
    const songs = Array.isArray(payload) ? payload : (payload.songs || [payload]);
    const added = cache.batchCache(songs);
    return sendJson(res, 200, { ok: true, added, status: cache.status() });
  }
  if (p === '/api/v1/library/status' && req.method === 'GET') {
    return sendJsonCached(req, res, cache.status());
  }
  if (p === '/api/v1/library/status/clear-failed' && req.method === 'POST') {
    cache.failed = {};
    return sendJson(res, 200, cache.status());
  }

  // ----- muse.db 全库批量下载（最常唱优先） -----
  if (p === '/api/v1/bulk/status' && req.method === 'GET') {
    return sendJsonCached(req, res, bulkStatusCached());
  }
  if (p === '/api/v1/bulk/import' && req.method === 'POST') {
    try {
      const n = await bulk.importCatalog();
      return sendJson(res, 200, { ok: true, catalog: n });
    } catch (e) { return sendJson(res, 500, { error: e.message }); }
  }
  if (p === '/api/v1/bulk/start' && req.method === 'POST') {
    const body = await readBody(req);
    let opts = {};
    try { opts = JSON.parse(body.toString('utf8') || '{}') || {}; } catch (_) {}
    const r = bulk.start(opts);
    return sendJson(res, r.ok ? 200 : 409, r);
  }
  if (p === '/api/v1/bulk/stop' && req.method === 'POST') {
    return sendJson(res, 200, bulk.stop());
  }
  // 扫库补缺：全库扫描已下载文件，缺失/损坏（ts 校验不过）的自动补下
  if (p === '/api/v1/bulk/scan' && req.method === 'POST') {
    const body = await readBody(req);
    let opts = {};
    try { opts = JSON.parse(body.toString('utf8') || '{}') || {}; } catch (_) {}
    const r = bulk.start({ mode: 'scan', verify: opts.verify !== false });
    return sendJson(res, r.ok ? 200 : 409, r);
  }
  // 编号MV补下：读取反盗版记录文件（bulk-antipiracy.txt），设备轮询换真链补下，成功移出记录
  if (p === '/api/v1/bulk/mv' && req.method === 'POST') {
    const r = bulk.start({ mode: 'mv' });
    return sendJson(res, r.ok ? 200 : 409, r);
  }
  const libRemove = p.match(/^\/api\/v1\/library\/([^/]+)$/);
  if (libRemove && req.method === 'DELETE') {
    const ok = cache.remove(decodeURIComponent(libRemove[1]));
    return sendJson(res, ok ? 200 : 404, { ok });
  }

  // ----- 点歌队列 -----
  if (p === '/api/v1/queue' && req.method === 'GET') {
    return sendJson(res, 200, { items: queue.list(), history: queue.getHistory(), current: queue.current() });
  }
  if (p === '/api/v1/queue' && req.method === 'POST') {
    const body = await readBody(req);
    let song;
    try { song = JSON.parse(body.toString('utf8')); } catch (_) { return sendJson(res, 400, { error: 'JSON 解析失败' }); }
    if (!song.songId) return sendJson(res, 400, { error: '缺少 songId' });
    if (!song.musicInfo) song.musicInfo = kw.musicInfo(song.songId, song.title || '', song.singer || '');
    const item = queue.add(song);
    if (!item) return sendJson(res, 200, { ok: false, error: '歌曲已在队列中' });
    queueChanged();
    return sendJson(res, 200, { ok: true, item, items: queue.list() });
  }
  // 按曲库条目（muse.db 榜单/曲库）点唱：自动按「歌名 歌手」搜酷我并加入队列
  if (p === '/api/v1/queue/by-no' && req.method === 'POST') {
    const body = await readBody(req);
    let entry;
    try { entry = JSON.parse(body.toString('utf8')); } catch (_) { return sendJson(res, 400, { error: 'JSON 解析失败' }); }
    const no = String(entry.no || '').trim();
    if (!no) return sendJson(res, 400, { error: '缺少 no' });
    const title = String(entry.title || '');
    const singer = String(entry.singer || '');
    // 服务器已缓存该 MV → 直接入队视频条目（网页端 hls.js 播放，天然支持进度/切歌）；
    // 同时按「歌名 歌手」搜酷我拿 songId/musicInfo，歌词面板照常工作。
    const mvSrc = await findMvSource(no);
    if (mvSrc) {
      const museEntry = bulk.entryByNo(no) || {};
      const base = {
        songId: 'mv_' + no,
        title: museEntry.title || title,
        singer: museEntry.singer || singer,
        videoUrl: '/hls/' + no + '/index.m3u8',
      };
      try {
        const songs = await kw.search([base.title, base.singer].filter(Boolean).join(' '), 1, 1);
        const pick = songs.find((s) => s && s.songId);
        if (pick) {
          base.songId = pick.songId;
          base.musicInfo = pick.musicInfo || kw.musicInfo(pick.songId, base.title, base.singer);
        }
      } catch (_) { /* 歌词匹配失败不影响视频播放 */ }
      const item = queue.add(base);
      if (!item) return sendJson(res, 200, { ok: false, error: '歌曲已在队列中' });
      queueChanged();
      return sendJson(res, 200, { ok: true, item, items: queue.list() });
    }
    try {
      const keyword = [title, singer].filter(Boolean).join(' ');
      const songs = await kw.search(keyword, 1, 5);
      const pick = songs.find((s) => s && s.songId);
      if (!pick) return sendJson(res, 404, { error: '未找到可点唱的在线版本：' + title });
      pick.title = pick.title || title;
      pick.singer = pick.singer || singer;
      if (!pick.musicInfo) pick.musicInfo = kw.musicInfo(pick.songId, pick.title, pick.singer);
      const item = queue.add(pick);
      if (!item) return sendJson(res, 200, { ok: false, error: '歌曲已在队列中' });
      queueChanged();
      return sendJson(res, 200, { ok: true, item, items: queue.list() });
    } catch (e) {
      return sendJson(res, 502, { error: e.message });
    }
  }
  if (p === '/api/v1/queue/played' && req.method === 'POST') {
    const item = queue.played(Number(q.get('index') || 0));
    if (item) queueChanged();
    return sendJson(res, 200, { ok: !!item, items: queue.list() });
  }
  const queueRemove = p.match(/^\/api\/v1\/queue\/(\d+)$/);
  if (queueRemove && req.method === 'DELETE') {
    const item = queue.remove(queueRemove[1]);
    if (item) queueChanged();
    return sendJson(res, item ? 200 : 404, { ok: !!item, items: queue.list() });
  }
  if (p === '/api/v1/queue/clear' && req.method === 'POST') {
    const removed = queue.clear();
    queueChanged();
    return sendJson(res, 200, { ok: true, removed });
  }
  // 队列内调序（置顶=move 到 0）：电视端「置顶播放」不再删了重加
  if (p === '/api/v1/queue/move' && req.method === 'POST') {
    const body = await readBody(req);
    let data;
    try { data = JSON.parse(body.toString('utf8')); } catch (_) { return sendJson(res, 400, { error: 'JSON 解析失败' }); }
    const item = queue.move(Number(data.from), Number(data.to));
    if (!item) return sendJson(res, 400, { error: '索引越界或参数无效' });
    queueChanged();
    return sendJson(res, 200, { ok: true, item, items: queue.list() });
  }

  // ----- 收藏 / 播放次数（服务端持久化，多设备共享） -----
  if (p === '/api/v1/prefs' && req.method === 'GET') {
    return sendJson(res, 200, { ...prefs, updatedAt: prefsUpdatedAt });
  }
  if (p === '/api/v1/prefs' && req.method === 'POST') {
    const body = await readBody(req);
    let data;
    try { data = JSON.parse(body.toString('utf8')); } catch (_) { return sendJson(res, 400, { error: 'JSON 解析失败' }); }
    if (!data || typeof data !== 'object') return sendJson(res, 400, { error: '参数无效' });
    if (data.baseUpdatedAt && data.baseUpdatedAt !== prefsUpdatedAt) {
      return sendJson(res, 409, { error: 'prefs 已被其他设备更新，请重试', updatedAt: prefsUpdatedAt, prefs: { ...prefs, updatedAt: prefsUpdatedAt } });
    }
    if (data.favs && typeof data.favs === 'object') prefs.favs = cleanPrefsMap(data.favs, 2000);
    if (data.playCounts && typeof data.playCounts === 'object') prefs.playCounts = cleanPrefsMap(data.playCounts, 5000);
    prefsUpdatedAt = new Date().toISOString();
    savePrefsSoon();
    return sendJson(res, 200, { ok: true, updatedAt: prefsUpdatedAt });
  }

  // ----- 队列实时推送（SSE）：电视端用 EventSource 订阅，比 5 秒轮询更及时也更省 -----
  if (p === '/api/v1/events' && req.method === 'GET') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      ...corsHeaders(),
    });
    res.write('retry: 3000\n\n');
    const send = (ev, payload) => {
      try { res.write(`event: ${ev}\ndata: ${JSON.stringify(payload)}\n\n`); } catch (_) { /* ignore */ }
    };
    send('queue', { items: queue.list(), current: queue.current() });
    sseClients.add(res);
    const hb = setInterval(() => {
      try { res.write(': ping\n\n'); } catch (_) { /* ignore */ }
    }, 25_000);
    if (hb.unref) hb.unref();
    req.on('close', () => { clearInterval(hb); sseClients.delete(res); });
    return null;
  }

  return null; // 未匹配
}

function handleStream(req, res, url) {
  const song = buildSongFromQuery(url.searchParams);
  if (!song) return sendJson(res, 400, { error: '缺少 songId' });

  (async () => {
    // 1) 曲库缓存命中 → 直接播 NAS 上的文件（支持 Range）
    const serve = () => {
      const cached = cache.songs[song.songId];
      if (cached && cache.has(song.songId)) {
        cache.touch(song.songId); // 记录「最近唱过」，供 CACHE_MAX_GB 的 LRU 淘汰排序
        evicted.unmark(cached.file); // 文件又回来了，告诉云盘同步可以继续管它
        serveMediaFile(req, res, path.join(MUSIC_DIR, cached.file), path.basename(cached.file));
        return true;
      }
      return false;
    };
    if (serve()) return;

    // 2.5) 客户端带 Range 但歌曲还没缓存：先把下载排上，等落盘后用本地文件 206 响应。
    //      边播边存的上游代理无法随机访问，直接回 200 会让播放器拖动失败。
    if (req.headers.range) {
      cache.autoCache(song);
      const waitMs = Math.max(1000, Number(process.env.RANGE_WAIT_MS || 60_000));
      const waited = await cache.waitUntilCached(song.songId, waitMs);
      if (waited === 'cached' && serve()) return;
      res.writeHead(503, {
        'Retry-After': '5',
        'Content-Type': 'application/json; charset=utf-8',
        ...corsHeaders(),
      });
      res.end(JSON.stringify({ error: '歌曲正在缓存，暂不支持拖动进度，请稍后重试' }));
      return;
    }

    // 2) 该曲已在下载中 → 等它落盘后直接从缓存服务（避免并发重复下载）
    const state = await cache.waitUntilCached(song.songId, 120_000);
    if (state === 'cached' && serve()) return;
    if (state === 'busy') return sendJson(res, 503, { error: 'NAS 正在缓存该歌曲，请稍后重试' });

    // 3) 未缓存 → 解析直链 → NAS 边代下载给客户端、边落盘入曲库（首次稍慢，之后走局域网）
    const remoteUrl = await resolveSongUrl(song);
    if (!remoteUrl) return sendJson(res, 502, { error: '解析失败：无可用播放地址' });
    const { file } = cache.targetsFor(song, remoteUrl);
    const target = path.join(MUSIC_DIR, file);
    const lrcPromise = kw.lyric(song.songId).catch(() => null); // 歌词尽力而为，与下载并行
    cache.activeSongs.add(song.songId); // 代理缓存期间，阻止 autoCache 重复下载同一文件
    try {
      await proxyAndCache(remoteUrl, res, { targetPath: target, contentType: 'audio/mpeg' });
      const lrcText = await lrcPromise;
      cache.registerFile(song, file, lrcText);
      evicted.unmark(file); // 重新缓存了：云盘同步不用再跳过它
    } catch (e) {
      console.error('[stream] 代理缓存失败:', e.message);
      const busy = /队列繁忙/.test(e.message || '');
      if (!res.headersSent) sendJson(res, busy ? 503 : 502, { error: '拉取失败: ' + e.message });
      else if (!res.destroyed) res.end();
    } finally {
      cache.activeSongs.delete(song.songId);
    }
  })().catch((e) => {
    console.error('[stream]', e);
    if (!res.headersSent) sendJson(res, 500, { error: e.message });
  });
}

/**
 * 代理并缓存：从 remoteUrl 拉流，转发给客户端的同时写入 targetPath(.part)，
 * 完成后原子改名。客户端中途断开（切歌）不中断后台落盘。
 * 并发上限由 downloadSem 控制，超出的请求最多排队 DOWNLOAD_QUEUE_TIMEOUT 毫秒。
 */
async function proxyAndCache(remoteUrl, res, opts = {}) {
  const queueTimeout = Math.max(0, Number(process.env.DOWNLOAD_QUEUE_TIMEOUT || 30_000));
  if (opts.targetPath) {
    const minFree = Math.max(0, Number(process.env.MIN_FREE_DISK_MB || 512) || 512);
    const space = await checkFreeSpace(path.dirname(opts.targetPath), minFree * 1024 * 1024);
    if (!space.ok) {
      throw new Error(`磁盘空间不足（剩余 ${Math.floor((space.free || 0) / 1048576)}MB，要求至少 ${minFree}MB）`);
    }
  }
  await downloadSem.acquire(queueTimeout);
  try {
    // 每一跳（包括入口）都做公网校验，跳转后不复查私网是典型 SSRF 绕过。
    await assertPublicUrl(remoteUrl, { allowPrivate: LIVE_ALLOW_PRIVATE_HOSTS });
    return await proxyAndCacheInner(remoteUrl, res, opts);
  } finally {
    downloadSem.release();
  }
}

function proxyAndCacheInner(remoteUrl, res, opts = {}) {
  return new Promise((resolve, reject) => {
    const targetPath = opts.targetPath;
    const doGet = async (u, redirectsLeft) => {
      let target_;
      // URL 语法/协议先行校验；公网校验在 proxyAndCache 入口与每次跳转前做（异步）
      try { target_ = new URL(u); } catch (e) { return reject(new Error('invalid url')); }
      if (target_.protocol !== 'http:' && target_.protocol !== 'https:') return reject(new Error('unsupported protocol'));
      // 每一跳都重新解析 DNS 并检查私网，防 DNS rebinding / 跳转到内网
      try { await assertPublicUrl(u, { allowPrivate: LIVE_ALLOW_PRIVATE_HOSTS }); } catch (e) { return reject(e); }
      const lib = target_.protocol === 'https:' ? https : http;
      const partPath = targetPath ? `${targetPath}.part` : null;
      if (partPath) activeDownloads.add(path.resolve(partPath));
      const removeActive = () => { if (partPath) activeDownloads.delete(path.resolve(partPath)); };
      const up = lib.request({
        hostname: target_.hostname,
        port: target_.port || (target_.protocol === 'https:' ? 443 : 80),
        path: target_.pathname + target_.search,
        method: 'GET',
        headers: { 'User-Agent': opts.ua || 'MaidongKTV/1.0', Referer: target_.origin },
        timeout: 30_000,
      }, (upRes) => {
        try {
        if (upRes.statusCode >= 300 && upRes.statusCode < 400 && upRes.headers.location && redirectsLeft > 0) {
          upRes.resume();
          removeActive();
          let next;
          try { next = new URL(upRes.headers.location, target_).toString(); } catch (_) { return reject(new Error('bad redirect')); }
          return doGet(next, redirectsLeft - 1).catch(reject);
        }
        if (upRes.statusCode >= 300 && upRes.statusCode < 400 && upRes.headers.location) {
          upRes.resume();
          removeActive();
          return reject(new Error('重定向次数过多'));
        }
        if (upRes.statusCode !== 200) {
          upRes.resume();
          removeActive();
          return reject(new Error(`上游 HTTP ${upRes.statusCode}`));
        }
        const out = targetPath ? fs.createWriteStream(`${targetPath}.part`) : null;
        if (!res.headersSent) {
          const headers = {
            'Accept-Ranges': 'bytes',
            'Content-Type': opts.contentType || 'application/octet-stream',
            'Cache-Control': 'no-cache',
            ...corsHeaders(),
          };
          const len = parseInt(upRes.headers['content-length'] || '', 10);
          if (Number.isFinite(len) && len > 0) headers['Content-Length'] = len;
          res.writeHead(200, headers);
        }
        let clientGone = false;
        let settled = false;   // finish() 只允许进入一次
        let writeDone = false; // afterWrite() 只允许进入一次
        let backOut = false, backRes = false, upstreamPaused = false;
        const pauseUp = () => { if (!upstreamPaused) { upstreamPaused = true; upRes.pause(); } };
        const maybeResume = () => { if (upstreamPaused && !backOut && !backRes) { upstreamPaused = false; upRes.resume(); } };
        res.on('close', () => { clientGone = true; backRes = false; maybeResume(); });
        upRes.on('data', (chunk) => {
          // 背压：写盘或写客户端跟不上就暂停上游，避免内存堆积
          if (out && !out.destroyed && !out.write(chunk)) {
            backOut = true; pauseUp();
            out.once('drain', () => { backOut = false; maybeResume(); });
          }
          if (!clientGone && !res.destroyed && !res.write(chunk)) {
            backRes = true; pauseUp();
            res.once('drain', () => { backRes = false; maybeResume(); });
          }
        });
        if (out) {
          out.on('error', (e) => {
            console.error('[proxy] 写盘失败:', e.message);
            try { upRes.destroy(); } catch (_) { /* ignore */ }
            if (settled) afterWrite(e); else finish(e);
          });
        }
        upRes.on('error', finish);
        upRes.on('end', () => finish(null));

        function finish(err) {
          if (settled) return;
          settled = true;
          if (out && !out.destroyed && !out.writableEnded) {
            out.end(() => afterWrite(err));
          } else {
            afterWrite(err);
          }
        }

        function afterWrite(err) {
          if (writeDone) return;
          writeDone = true;
          removeActive();
          if (err) {
            if (out) { try { fs.unlinkSync(`${targetPath}.part`); } catch (_) { /* ignore */ } }
            if (!clientGone && !res.destroyed) { try { res.destroy(); } catch (_) { /* ignore */ } }
            return reject(err);
          }
          if (targetPath) {
            (async () => {
              try {
                if (opts.normalize) {
                  // 官方 E/ts（私有头 / AES 分段加密）→ 标准 TS，缓存里只存标准格式
                  try { await ets.normalizeFile(`${targetPath}.part`); }
                  catch (ne) { console.error('[ets] 规范化失败，保留原始缓存:', ne.message); }
                }
                fs.renameSync(`${targetPath}.part`, targetPath);
              } catch (e) {
                try { fs.unlinkSync(`${targetPath}.part`); } catch (_) { /* ignore */ }
                return reject(e);
              }
              resolve();
              if (!clientGone && !res.destroyed) res.end();
            })();
            return;
          }
          resolve();
          if (!clientGone && !res.destroyed) res.end();
        }
        } catch (err) {
          try { upRes.destroy(); } catch (_) { /* ignore */ }
          reject(err);
        }
      });
      up.on('timeout', () => up.destroy(new Error('上游超时')));
      up.on('error', (e) => { removeActive(); reject(e); });
      up.end();
    };
    doGet(remoteUrl, MAX_REDIRECTS).catch(reject);
  });
}

// ---------- /ts/<filename>：muse.db 原生曲库 .ts 缓存（与 muse.db 条目同名对应） ----------

const TS_DIR = path.join(MUSIC_DIR, 'ts');

// ---------- 本地缓存上限（CACHE_MAX_GB）：超出就按「最久没唱」淘汰，只删本地副本 ----------
// 小主机只把本地当缓存：删掉的只是本地文件 + 索引条目，云盘原件/在线音源不受影响，下次点歌会重新缓存。
const CACHE_MAX_GB = Math.max(0, Number(process.env.CACHE_MAX_GB || 0) || 0);
const CACHE_MAX_BYTES = Math.floor(CACHE_MAX_GB * 1024 * 1024 * 1024);
const cacheUsage = { totalBytes: 0, maxBytes: CACHE_MAX_BYTES, lastRunAt: 0, lastRemoved: 0, lastFreed: 0 };

// 被 LRU 淘汰的文件记在 data/evicted.json：云盘同步（cloud189-sync）看到就跳过，
// 否则今晚删、明晚 sync 又拉回来，白折腾。再次点歌落盘后会从记录里去掉。
const evicted = new EvictedStore(path.join(DATA_DIR, 'evicted.json'));

/** MV 文件的「最近使用」= mtime：播过一次就更新一下（10 分钟内最多一次，避免频繁写盘）。 */
const _mvTouchAt = new Map();
function touchMvFile(p) {
  if (!p) return;
  evicted.unmark(path.relative(MUSIC_DIR, p).split(path.sep).join('/')); // 文件已重新落盘
  const now = Date.now();
  if (now - (_mvTouchAt.get(p) || 0) < 10 * 60 * 1000) return;
  _mvTouchAt.set(p, now);
  if (_mvTouchAt.size > 5000) _mvTouchAt.clear();
  fs.promises.utimes(p, new Date(now), new Date(now)).catch(() => {});
}

/**
 * 统计本地缓存占用（歌曲 + MV），超出 CACHE_MAX_GB 就按最久未使用淘汰。
 * 队列里 / 正在下载的条目会被保护；MV 目前只按 mtime 排序，不做保护。
 */
async function evictCacheIfNeeded() {
  const protectedIds = new Set();
  try { for (const it of queue.list()) if (it && it.songId) protectedIds.add(it.songId); } catch (_) {}
  try { const cur = queue.current(); if (cur && cur.songId) protectedIds.add(cur.songId); } catch (_) {}
  for (const id of cache.activeSongs) protectedIds.add(id);

  const entries = [];
  for (const s of cache.list()) {
    entries.push({
      kind: 'song',
      id: s.songId,
      file: s.file,
      size: Number(s.size) || 0,
      at: Date.parse(s.lastAccessAt || s.cachedAt || 0) || 0,
      protected: protectedIds.has(s.songId),
    });
  }
  for (const dir of new Set([TS_DIR, BULK_DIR])) {
    let names = [];
    try { names = await fs.promises.readdir(dir); } catch (_) { continue; }
    for (const n of names) {
      if (!/\.(ts|ls)$/i.test(n)) continue;
      const p = path.join(dir, n);
      try {
        const st = await fs.promises.stat(p);
        entries.push({ kind: 'mv', path: p, size: st.size, at: st.mtimeMs, protected: false });
      } catch (_) { /* 并发删除，忽略 */ }
    }
  }
  const plan = planEviction(entries, CACHE_MAX_BYTES);
  cacheUsage.totalBytes = plan.total;
  cacheUsage.lastRunAt = Date.now();
  if (!plan.over) return;

  let removed = 0;
  let freed = 0;
  for (const i of plan.remove) {
    const e = entries[i];
    try {
      if (e.kind === 'song') {
        if (cache.remove(e.id)) {
          removed += 1; freed += e.size;
          if (e.file) evicted.mark(e.file); // 相对 MUSIC_DIR，云盘同步按这个路径跳过
        }
      } else {
        await fs.promises.unlink(e.path);
        removed += 1;
        freed += e.size;
        evicted.mark(path.relative(MUSIC_DIR, e.path).split(path.sep).join('/'));
      }
    } catch (_) { /* 已被删/占用，跳过 */ }
  }
  cacheUsage.lastRemoved = removed;
  cacheUsage.lastFreed = freed;
  cacheUsage.totalBytes = Math.max(0, plan.total - freed);
  if (removed) {
    console.log(`[cache] 超出上限 ${CACHE_MAX_GB}GB，按最久未播放淘汰 ${removed} 个文件，释放 ${Math.round(freed / 1048576)}MB`);
  }
  if (plan.stillOver) {
    console.log(`[cache] 仍有 ${Math.round((plan.total - freed) / 1048576)}MB 超出上限（在队列/播放中的文件已跳过）`);
  }
}
const tsInflight = new Map(); // filename -> Promise

// /api/v1/library/ts 的目录扫描结果按目录 mtime 缓存：上万首时避免每次翻页都同步 readdir
const tsLibCache = { sig: '', all: [] };
async function tsLibraryAll() {
  const dirs = [BULK_DIR, path.join(MUSIC_DIR, 'ts')];
  const entries = bulk.catalogEntries();
  let sig = '';
  for (const d of dirs) {
    try { sig += (await fs.promises.stat(d)).mtimeMs; } catch (_) { sig += '0'; }
    sig += '|';
  }
  sig += String(entries.length);
  if (tsLibCache.sig === sig) return tsLibCache.all;
  const onDisk = new Set();
  for (const dir of dirs) {
    try {
      for (const f of await fs.promises.readdir(dir)) {
        if (!f.endsWith('.part')) onDisk.add(f);
      }
    } catch (_) {}
  }
  // 目录条目 file=muse 原名；落盘名是「歌手 - 歌名.ts」→ 用候选名集合比对
  const all = entries.filter((e) => {
    if (onDisk.has(e.file)) return true;
    const base = `${bulk.safeName(e.singer || '未知歌手')} - ${bulk.safeName(e.title)}`;
    return [base, `${base} [${e.no}]`, `${base} [${e.no}]b2`, `${base} [${e.no}]b3`, `${base} [${e.no}]b4`, `${base} [${e.no}]b5`]
      .some((c) => onDisk.has(c + '.ts'));
  });
  tsLibCache.sig = sig;
  tsLibCache.all = all;
  return all;
}

/** 网页端 MV 播放：/hls/<no>/index.m3u8 与分片。首次访问触发 ffmpeg 转封装（copy，秒级）。 */
async function handleHls(req, res, no, file) {
  const src = await findMvSource(no);
  if (!src) return sendJson(res, 404, { error: '服务器未缓存该 MV' });
  touchMvFile(src);
  if (file === 'index.m3u8') {
    let playlist;
    await hlsSem.acquire(60_000);
    try {
      try {
        playlist = await hlsCache.ensure(src, no);
      } catch (e) {
        // 旧缓存可能是带头/加密的官方 E/ts：规范化后重试一次
        const norm = await ets.normalizeFile(src);
        if (!norm.changed) throw e;
        console.log(`[hls] 源文件已规范化(${norm.decrypted ? '解密' : '剥头'})，重试转封装: ${src}`);
        playlist = await hlsCache.ensure(src, no);
      }
    } finally {
      hlsSem.release();
    }
    return serveMediaFile(req, res, playlist, no + '.m3u8', 'application/vnd.apple.mpegurl');
  }
  const seg = hlsCache.segmentPath(no, file);
  if (!seg) return sendJson(res, 404, { error: '分片不存在' });
  return serveMediaFile(req, res, seg, file, 'video/mp2t');
}

function tsContentType(filename) {
  return /\.(ts|ls)$/i.test(filename) ? 'video/mp2t' : 'application/octet-stream';
}

async function handleTs(req, res, filename, query) {
  if (!/^[\w\u4e00-\u9fa5\-. ]+\.(ts|ls)$/i.test(filename)) {
    return sendJson(res, 400, { error: '非法文件名' });
  }
  const target = path.join(TS_DIR, filename);

  // 1) NAS 缓存命中 → 局域网直接服务（支持 Range 断点续传）
  //    优先查 muse.db 原名文件（app 点歌缓存），再回查「歌手 - 歌名.ts」（全库批量下载落盘名）
  if (await statSize(target) > 0) {
    touchMvFile(target);
    return serveMediaFile(req, res, target, filename, tsContentType(filename));
  }
  const friendly = bulk.findExistingByMuseFile(filename);
  if (friendly) {
    touchMvFile(friendly);
    return serveMediaFile(req, res, friendly, path.basename(friendly), tsContentType(filename));
  }

  // 2) 未命中 → 需要 src（app 解析好的 CDN 直链），NAS 代下载并缓存
  const src = query.get('src') || '';
  if (!/^https?:\/\//.test(src)) {
    return sendJson(res, 404, { error: 'NAS 未缓存该歌曲，且缺少 src 源地址' });
  }
  try { await assertPublicUrl(src, { allowPrivate: LIVE_ALLOW_PRIVATE_HOSTS }); }
  catch (e) { return sendJson(res, 403, { error: 'src 地址不被允许: ' + e.message }); }

  // 并发去重：同文件已在下载中 → 等它完成后从缓存服务
  const inflight = tsInflight.get(filename);
  if (inflight) {
    try { await inflight; } catch (_) { /* ignore */ }
    if (await statSize(target) > 0) {
      return serveMediaFile(req, res, target, filename, tsContentType(filename));
    }
    return sendJson(res, 502, { error: 'NAS 代下载失败，请重试' });
  }

  let done, fail;
  const promise = new Promise((r, j) => { done = r; fail = j; });
  tsInflight.set(filename, promise);
  try {
    console.log(`[ts] 缓存未命中，代下载: ${filename}`);
    await proxyAndCache(src, res, { targetPath: target, contentType: tsContentType(filename), normalize: true });
    const size = await statSize(target);
    console.log(`[ts] 已缓存: ${filename} (${(size / 1024 / 1024).toFixed(1)}MB)`);
    done();
  } catch (e) {
    fail(e);
    console.error(`[ts] 代下载失败: ${filename}`, e.message);
    const busy = /队列繁忙/.test(e.message || '');
    if (!res.headersSent) sendJson(res, busy ? 503 : 502, { error: '代下载失败: ' + e.message });
    else if (!res.destroyed) res.end();
  } finally {
    tsInflight.delete(filename);
  }
}

/** ---------- 直播 HLS 安全反代 ---------- */
function liveProxyUrl(u, host) {
  return 'http://' + host + '/live/hls?url=' + encodeURIComponent(u) + '&sig=' + liveSign(u);
}
/** 把 m3u8 里的相对 URI（分片 / KEY / MAP / 子 playlist）改写成带签名的绝对代理 URL。 */
function rewriteLivePlaylistForHost(text, baseUrl, host) {
  return rewriteLivePlaylist(text, baseUrl, (abs) => liveProxyUrl(abs, host));
}

// 单 IP 直播并发上限，防一个客户端开一堆流把上游/带宽打满
const LIVE_MAX_PER_IP = Math.max(1, Number(process.env.LIVE_MAX_PER_IP || 4));
const livePerIp = new Map();
function liveIpAcquire(ip) {
  const n = livePerIp.get(ip) || 0;
  if (n >= LIVE_MAX_PER_IP) return false;
  livePerIp.set(ip, n + 1);
  return true;
}
function liveIpRelease(ip) {
  const n = (livePerIp.get(ip) || 1) - 1;
  if (n <= 0) livePerIp.delete(ip); else livePerIp.set(ip, n);
}
/**
 * 直播反代：白名单 or 有效签名才放行；跟随 3xx；m3u8 改写相对分片为代理地址，TS 流式转发。
 */
async function handleLiveHls(req, res, upstreamInput, sig) {
  const ip = req.socket.remoteAddress || 'unknown';
  let upstream;
  try {
    upstream = String(upstreamInput || '');
    // 白名单/签名只校验首请求；每一跳（含首请求）都必须做公网校验
    await assertPublicUrl(upstream, { allowPrivate: LIVE_ALLOW_PRIVATE_HOSTS });
    if (!liveSource.isAllowed(upstream) && (!sig || sig !== liveSign(upstream))) {
      return sendJson(res, 403, { error: '频道不在允许的直播源列表内' });
    }
    upstream = new URL(upstream).toString();
  } catch (e) {
    return sendJson(res, 403, { error: '直播源地址不被允许: ' + e.message });
  }
  if (!liveIpAcquire(ip)) return sendJson(res, 429, { error: '直播并发过多，请稍后再试' });
  metrics.liveActive++;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    metrics.liveActive = Math.max(0, metrics.liveActive - 1);
    liveIpRelease(ip);
  };
  return new Promise((resolve, reject) => {
    let settled = false;
    let currentReq = null;
    let closed = false;
    const done = () => { if (settled) return; settled = true; release(); resolve(); };
    const fail = (e) => { if (settled) return; settled = true; release(); reject(e); };
    // 客户端断开 → 立刻销毁上游请求，别让上游连接空转
    res.on('close', () => {
      closed = true;
      try { if (currentReq) currentReq.destroy(); } catch (_) {}
      done();
    });
    let redirects = 0;
    const host = req.headers.host || 'localhost';
    const fetchUrl = async (target) => {
      if (closed) return done();
      let u;
      try { u = new URL(target); } catch (e) { return fail(new Error('invalid url')); }
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return fail(new Error('unsupported protocol'));
      // 每跳重新 DNS 解析并校验公网地址；跳过私网仅在 LIVE_ALLOW_PRIVATE_HOSTS=true 时生效
      try { await assertPublicUrl(u.toString(), { allowPrivate: LIVE_ALLOW_PRIVATE_HOSTS }); }
      catch (e) { return fail(new Error('直播源地址不被允许: ' + e.message)); }
      if (++redirects > MAX_REDIRECTS) return fail(new Error('重定向次数过多'));
      const isSeg = /\.(ts|m4s)$/i.test(u.pathname);
      if (isSeg) {
        const hit = liveSegGet(u.toString());
        if (hit) {
          if (closed) return done();
          res.writeHead(200, { ...corsHeaders(), 'Content-Type': hit.ct || 'video/mp2t', 'Cache-Control': 'no-cache' });
          res.end(hit.buf);
          return done();
        }
      }
      const lib = u.protocol === 'https:' ? https : http;
      const up = lib.request({
        hostname: u.hostname, port: u.port || undefined,
        path: u.pathname + u.search, method: 'GET',
        headers: { 'User-Agent': 'MaidongKTV-Live/1.0', Referer: u.origin },
        timeout: 20000,
      }, (upRes) => {
        if (closed) { upRes.resume(); return; }
        if (upRes.statusCode >= 300 && upRes.statusCode < 400 && upRes.headers.location) {
          upRes.resume();
          let next;
          try { next = new URL(upRes.headers.location, u).toString(); } catch (e) { return fail(new Error('bad redirect')); }
          return fetchUrl(next).catch(fail);
        }
        if (upRes.statusCode !== 200) { upRes.resume(); return fail(new Error('上游 HTTP ' + upRes.statusCode)); }
        const ct = String(upRes.headers['content-type'] || '');
        const isPlaylist = u.pathname.toLowerCase().endsWith('.m3u8') || ct.includes('mpegurl') || ct.includes('m3u8');
        const headers = { ...corsHeaders(), 'Cache-Control': 'no-cache' };
        if (isPlaylist) {
          const chunks = []; let size = 0;
          upRes.on('data', (c) => {
            size += c.length;
            if (size > 4 * 1024 * 1024) { up.destroy(new Error('playlist 过大')); return; }
            chunks.push(c);
          });
          upRes.on('end', () => {
            if (settled || closed) return;
            const body = Buffer.concat(chunks).toString('utf8');
            const out = rewriteLivePlaylistForHost(body, u.toString(), host);
            headers['Content-Type'] = 'application/vnd.apple.mpegurl; charset=utf-8';
            res.writeHead(200, headers);
            res.end(out);
            done();
          });
          upRes.on('error', fail);
        } else {
          headers['Content-Type'] = ct || 'video/mp2t';
          res.writeHead(200, headers);
          const collect = [];
          let collected = 0;
          let over = false;
          upRes.on('data', (c) => {
            if (res.destroyed) { upRes.destroy(); return; }
            if (!over && collected + c.length <= LIVE_SEG_MAX_BYTES) {
              collect.push(c); collected += c.length;
            } else {
              over = true;
            }
            if (!res.write(c)) { upRes.pause(); res.once('drain', () => upRes.resume()); }
          });
          upRes.on('end', () => {
            if (!over && isSeg) liveSegSet(u.toString(), Buffer.concat(collect), ct || 'video/mp2t');
            if (!res.destroyed) res.end();
            done();
          });
          upRes.on('error', fail);
        }
      });
      currentReq = up;
      up.on('timeout', () => up.destroy(new Error('上游超时')));
      up.on('error', fail);
      up.end();
    };
    fetchUrl(upstream).catch(fail);
  });
}

function handleStatic(req, res, url) {
  const p = url.pathname;
  if (p === '/' || p === '/tv') return serveFile(req, res, path.join(WEB_DIR, 'tv', 'index.html'));
  if (p === '/m') return serveFile(req, res, path.join(WEB_DIR, 'm', 'index.html'));
  if (p.startsWith('/tv/')) {
    const rel = p.slice('/tv/'.length).replace(/\.\./g, '');
    return serveFile(req, res, path.join(WEB_DIR, 'tv', rel));
  }
  if (p.startsWith('/m/')) {
    const rel = p.slice('/m/'.length).replace(/\.\./g, '');
    return serveFile(req, res, path.join(WEB_DIR, 'm', rel));
  }
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not Found');
}

const server = http.createServer((req, res) => {
  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  } catch (_) {
    res.writeHead(400); res.end(); return;
  }

  // 一次性登录页：POST token 换 cookie。必须在下面的鉴权块之前处理，否则未登录时会被 401 挡住。
  // 浏览器地址栏只有干净的 /login，token 不进历史 / 代理日志 / Referer。
  if (ACCESS_TOKEN && url.pathname === '/login') {
    const isSecure = /^https$/i.test(String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim()) ||
      !!(req.socket && req.socket.encrypted);
    const cookieValue = `md_token=${encodeURIComponent(ACCESS_TOKEN)}; Path=/; Max-Age=2592000; HttpOnly; SameSite=Lax${isSecure ? '; Secure' : ''}`;
    if (req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(loginHtml());
      return;
    }
    if (req.method === 'POST') {
      Promise.resolve(readBody(req, 4096)).then((buf) => {
        const supplied = new URLSearchParams(buf.toString()).get('token') || '';
        if (supplied !== ACCESS_TOKEN) {
          res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(loginHtml('令牌不正确，请重试'));
          return;
        }
        res.writeHead(302, {
          'Location': '/tv',
          'Set-Cookie': cookieValue,
          'Cache-Control': 'no-store',
        });
        res.end();
      }).catch(() => {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('bad request');
      });
      return;
    }
  }

  // 慢请求日志：超过 SLOW_LOG_MS（默认 2000ms）才打一行，方便发现卡顿来源
  const reqStart = Date.now();
  metrics.requests++;
  res.on('finish', () => {
    const ms = Date.now() - reqStart;
    if (res.statusCode >= 500) {
      metrics.errors5xx++;
      alertWebhook(`[maidong] ${req.method} ${url.pathname} ${res.statusCode} ${ms}ms`);
    }
    if (ms >= SLOW_LOG_MS) metrics.slow++;
    if (ms >= SLOW_LOG_MS || res.statusCode >= 500) {
      console.log(`[slow] ${req.method} ${url.pathname} ${ms}ms ${res.statusCode}`);
    }
  });

  // 访问鉴权：设置 ACCESS_TOKEN 后，所有 HTTP 入口（TV/手机/API/流）都要带 token。
  // 本地回环豁免（方便健康检查 / 本机调试）；局域网 UDP 发现不走 HTTP，不受影响。
  if (ACCESS_TOKEN) {
    const remote = req.socket.remoteAddress || '';
    const local = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
    const qToken = url.searchParams.get('token');
    const cookieToken = (() => {
      const raw = req.headers.cookie || '';
      const m = raw.match(/(?:^|;\s*)md_token=([^;]+)/);
      try { return m ? decodeURIComponent(m[1]) : ''; } catch (_) { return ''; }
    })();
    const isSecureRequest = /^https$/i.test(String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim()) ||
      (req.socket && req.socket.encrypted);
    const supplied = qToken || req.headers['x-access-token'] || cookieToken;
    const cookieValue = `md_token=${encodeURIComponent(ACCESS_TOKEN)}; Path=/; Max-Age=2592000; HttpOnly; SameSite=Lax${isSecureRequest ? '; Secure' : ''}`;
    // 兼容旧用法：带 ?token= 进入后写 cookie。页面入口再 302 到去掉 token 的干净 URL，
    // 避免 token 留在地址栏 / 历史 / Referer；API / 流等请求保持原样，不打断客户端调用。
    if (qToken && qToken === ACCESS_TOKEN) {
      if (['/', '/tv', '/m'].includes(url.pathname)) {
        const clean = new URL(url.toString());
        clean.searchParams.delete('token');
        res.writeHead(302, {
          'Location': clean.pathname + (clean.search || ''),
          'Set-Cookie': cookieValue,
          'Cache-Control': 'no-store',
        });
        res.end();
        return;
      }
      res.setHeader('Set-Cookie', cookieValue);
    }
    if (!local && supplied !== ACCESS_TOKEN) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'unauthorized', hint: '加 ?token= 或 X-Access-Token 头' }));
      return;
    }
  }

  // CORS 预检
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      ...corsHeaders(),
      'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type,X-Access-Token',
    });
    return res.end();
  }

  if (url.pathname === '/metrics' && req.method === 'GET') {
    return sendPrometheus(req, res);
  }
  if (url.pathname.startsWith('/api/')) {
    handleApi(req, res, url).then(() => {
      // 未匹配到任何路由：明确回 404，别让请求一直挂到超时
      if (!res.headersSent && !res.writableEnded) sendJson(res, 404, { error: '接口不存在' });
    }).catch((e) => {
      console.error('[api]', url.pathname, e);
      if (!res.headersSent) sendJson(res, 500, { error: e.message });
    });
    return;
  }
  if (url.pathname === '/stream') {
    handleStream(req, res, url);
    return;
  }
  const tsMatch = url.pathname.match(/^\/ts\/(.+)$/);
  if (tsMatch && req.method === 'GET') {
    handleTs(req, res, decodeURIComponent(tsMatch[1]), url.searchParams).catch((e) => {
      console.error('[ts]', e);
      if (!res.headersSent) sendJson(res, 500, { error: e.message });
    });
    return;
  }
  const hlsMatch = url.pathname.match(/^\/hls\/([\w-]+)(?:\/([\w.-]+))?$/);
  if (hlsMatch && req.method === 'GET') {
    handleHls(req, res, hlsMatch[1], hlsMatch[2] || 'index.m3u8').catch((e) => {
      console.error('[hls]', e);
      const busy = /队列繁忙/.test(e.message || '');
      if (!res.headersSent) sendJson(res, busy ? 503 : 500, { error: e.message });
    });
    return;
  }
  if (url.pathname === '/live/hls' && req.method === 'GET') {
    Promise.resolve(handleLiveHls(req, res, url.searchParams.get('url'), url.searchParams.get('sig'))).catch((e) => {
      console.error('[live/hls]', e);
      if (!res.headersSent) sendJson(res, 502, { error: e.message });
      else res.end();
    });
    return;
  }
  handleStatic(req, res, url);
});

// 连接保护：超时 + 最大连接数，防慢连接 / 异常客户端拖住进程
server.requestTimeout = Number(process.env.REQUEST_TIMEOUT_MS || 300000); // 5 分钟（大文件下载）
server.headersTimeout = Number(process.env.HEADERS_TIMEOUT_MS || 20000);
server.keepAliveTimeout = Number(process.env.KEEPALIVE_TIMEOUT_MS || 65000);
server.maxConnections = Number(process.env.MAX_CONNECTIONS || 500);

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[maidong-ktv-server] v${VERSION} listening on http://0.0.0.0:${PORT}`);
  console.log(`  电视端: http://<NAS_IP>:${PORT}/tv   手机端: http://<NAS_IP>:${PORT}/m`);
  console.log(`  曲库卷: ${MUSIC_DIR}   数据卷: ${DATA_DIR}`);
  if (ACCESS_TOKEN) console.log(`  访问鉴权: 已开启（推荐打开 /login 用表单登录；?token= 与 X-Access-Token 仍兼容）`);
  console.log(`  直播签名密钥: 已配置（请勿使用默认占位值）`);
});

// ---------- 健康检查细节 / 磁盘水位 / 备份 / Prometheus 指标 ----------
async function healthChecks() {
  const free = await freeBytes(MUSIC_DIR);
  const freeMB = free === null ? null : Math.floor(free / 1048576);
  const diskOk = freeMB === null || freeMB >= DISK_WARN_MB;
  const kwOk = !!stats.kwLastOkAt && (Date.now() - stats.kwLastOkAt) < 10 * 60 * 1000;
  let ffmpegOk = false;
  try {
    const { spawnSync } = require('child_process');
    const r = spawnSync(ffmpegBin, ['-version'], { timeout: 5000, stdio: 'ignore' });
    ffmpegOk = r.status === 0 && !r.error;
  } catch (_) { /* ffmpeg 不可用 → ready 仍可为 true（仅告警） */ }
  const liveMeta = liveSource.meta || {};
  const liveRefreshMs = Math.max(1, Number(process.env.LIVE_REFRESH_HOURS || 24)) * 3600 * 1000;
  const liveOk = !!liveMeta.fetchedAt && (Date.now() - new Date(liveMeta.fetchedAt).getTime()) < 2 * liveRefreshMs && liveSource.channels.length > 0;
  return {
    ffmpeg: { ok: ffmpegOk },
    live: { ok: liveOk, channels: liveSource.channels.length, fetchedAt: liveMeta.fetchedAt },
    disk: { ok: diskOk, freeMB, warnMB: DISK_WARN_MB },
    lx: { ok: !!sandbox.ready },
    kw: { ok: kwOk, lastOkAt: stats.kwLastOkAt ? new Date(stats.kwLastOkAt).toISOString() : null },
    dataDir: { ok: fs.existsSync(DATA_DIR) },
  };
}

async function checkDisk() {
  const free = await freeBytes(MUSIC_DIR);
  const freeMB = free === null ? null : Math.floor(free / 1048576);
  diskState.checkedAt = Date.now();
  diskState.freeMB = freeMB;
  const warn = freeMB !== null && freeMB < DISK_WARN_MB;
  diskState.warn = warn;
  if (warn && Date.now() - diskState.warnAt >= DISK_ALERT_INTERVAL_MS) {
    diskState.warnAt = Date.now();
    alertWebhook(`[maidong] 磁盘空间不足：${MUSIC_DIR} 剩余 ${freeMB}MB（阈值 ${DISK_WARN_MB}MB）`);
  }
  return diskState;
}

async function backupData() {
  if (!BACKUP_ENABLED) return;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const backupRoot = path.join(DATA_DIR, 'backup');
  const dir = path.join(backupRoot, stamp);
  const files = [
    ['library-index.json', 'library-index.json'],
    ['queue.json', 'queue.json'],
    ['muse.db', 'muse.db'],
    ['lx/script.js', 'lx-script.js'],
    ['lx/meta.json', 'lx-meta.json'],
    ['live/channels.json', 'live-channels.json'],
  ];
  try {
    await fs.promises.mkdir(dir, { recursive: true });
    for (const [srcRel, dstName] of files) {
      try {
        await fs.promises.copyFile(path.join(DATA_DIR, srcRel), path.join(dir, dstName));
      } catch (_) { /* 某个文件不存在就跳过 */ }
    }
    const dirs = (await fs.promises.readdir(backupRoot, { withFileTypes: true }))
      .filter((d) => d.isDirectory()).map((d) => d.name).sort();
    while (dirs.length > BACKUP_KEEP) {
      const old = dirs.shift();
      await fs.promises.rm(path.join(backupRoot, old), { recursive: true, force: true });
    }
    // 第二落点：BACKUP_DEST 指向另一块盘/同步目录时，同一份备份再写一遍（本机盘坏了还有一份）
    if (BACKUP_DEST) {
      const destRoot = path.join(BACKUP_DEST, stamp);
      await fs.promises.mkdir(destRoot, { recursive: true });
      for (const f of await fs.promises.readdir(dir)) {
        await fs.promises.copyFile(path.join(dir, f), path.join(destRoot, f));
      }
      const destDirs = (await fs.promises.readdir(BACKUP_DEST, { withFileTypes: true }))
        .filter((d) => d.isDirectory()).map((d) => d.name).sort();
      while (destDirs.length > BACKUP_KEEP) {
        const old = destDirs.shift();
        await fs.promises.rm(path.join(BACKUP_DEST, old), { recursive: true, force: true });
      }
    }
    backupState.lastAt = Date.now();
    backupState.ok = true;
    backupState.error = null;
    backupState.lastDir = dir;
  } catch (e) {
    backupState.lastAt = Date.now();
    backupState.ok = false;
    backupState.error = e.message;
    console.error('[backup] 失败:', e.message);
  }
}

function sendPrometheus(req, res) {
  const d = dlBudget.stats();
  const lines = [
    '# HELP maidong_requests_total Total HTTP requests',
    '# TYPE maidong_requests_total counter',
    `maidong_requests_total ${metrics.requests}`,
    '# TYPE maidong_errors_5xx_total counter',
    `maidong_errors_5xx_total ${metrics.errors5xx}`,
    '# TYPE maidong_slow_requests_total counter',
    `maidong_slow_requests_total ${metrics.slow}`,
    '# TYPE maidong_download_active gauge',
    `maidong_download_active ${d.active}`,
    '# TYPE maidong_download_waiting gauge',
    `maidong_download_waiting ${d.waiting}`,
    '# TYPE maidong_download_bulk_active gauge',
    `maidong_download_bulk_active ${d.activeBulk}`,
    '# TYPE maidong_song_cache_pending gauge',
    `maidong_song_cache_pending ${cache.pending.length}`,
    '# TYPE maidong_live_active gauge',
    `maidong_live_active ${metrics.liveActive}`,
    '# TYPE maidong_uptime_seconds gauge',
    `maidong_uptime_seconds ${Math.floor(process.uptime())}`,
  ];
  if (diskState.freeMB !== null) {
    lines.push('# TYPE maidong_disk_free_bytes gauge');
    lines.push(`maidong_disk_free_bytes ${diskState.freeMB * 1048576}`);
  }
  if (cacheUsage.maxBytes > 0) {
    lines.push('# TYPE maidong_cache_bytes gauge');
    lines.push(`maidong_cache_bytes ${cacheUsage.totalBytes}`);
    lines.push('# TYPE maidong_cache_max_bytes gauge');
    lines.push(`maidong_cache_max_bytes ${cacheUsage.maxBytes}`);
  }
  res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(lines.join('\n') + '\n');
}

// 启动后加载持久化计数、跑一次磁盘检查、启动备份与周期任务
loadPersistedMetrics();
if (CACHE_MAX_BYTES > 0) {
  const delay = Math.max(0, Number(process.env.CACHE_EVICT_DELAY_MS ?? 60_000) || 0);
  setTimeout(() => { evictCacheIfNeeded().catch(() => {}); }, delay).unref?.();
}
setInterval(() => { checkDisk().catch(() => {}); }, DISK_CHECK_INTERVAL_MS).unref?.();
checkDisk().catch(() => {});
setInterval(() => { persistMetrics().catch(() => {}); }, 60_000).unref?.();
if (BACKUP_ENABLED) {
  setTimeout(() => { backupData().catch(() => {}); }, 60_000).unref?.();
  setInterval(() => { backupData().catch(() => {}); }, BACKUP_INTERVAL_MS).unref?.();
}

// ---------- 定时清理过期的直链缓存 + 遗留 .part（避免长期运行内存/磁盘只增不减） ----------
// 只删过期的成功条目；inflight 里的在途 Promise 不碰（它们自己会 delete）。
setInterval(() => {
  const a = pruneUrlCache(museUrlCache, MUSE_URL_TTL);
  const b = pruneUrlCache(kwUrlCache, KW_URL_TTL);
  capMap(museUrlCache, 1000);
  capMap(kwUrlCache, 1000);
  if (a || b) console.log(`[housekeeping] 清理过期直链缓存: muse=${a} kw=${b}`);
  const now = Date.now();
  for (const [k, v] of liveSegCache) {
    if (now - v.at > LIVE_SEG_TTL_MS) liveSegCache.delete(k);
  }
  evictCacheIfNeeded().catch(() => {});
}, 10 * 60 * 1000).unref?.();

setInterval(() => {
  cleanupStaleParts(PART_DIRS, PART_TTL_HOURS * 3600 * 1000, activeDownloads).catch(() => {});
}, 60 * 60 * 1000).unref?.();

// ---------- 优雅退出：收到 SIGTERM/SIGINT 后停新连接、等在途请求收尾、清 .part ----------
let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[shutdown] 收到 ${signal}，开始优雅退出...`);
  try { udp.close(); } catch (_) {}
  // 关掉 SSE 长连接，否则 server.close 会一直等到超时
  for (const client of sseClients) { try { client.end(); } catch (_) { /* ignore */ } }
  sseClients.clear();
  try { if (bulk.state.running) bulk.stop(); } catch (_) {}
  const force = setTimeout(() => {
    console.warn('[shutdown] 等待超时，强制退出');
    process.exit(0);
  }, Number(process.env.SHUTDOWN_TIMEOUT_MS || 10000));
  if (force.unref) force.unref();
  server.close(async () => {
    try { await cleanupStaleParts(PART_DIRS, 0, activeDownloads); } catch (_) {}
    try { await queue.flush(); } catch (_) {}
    try { await flushPrefs(); } catch (_) {}
    try { await cache.close(); } catch (_) {}
    try { museRank.close(); } catch (_) {}
    try { await persistMetrics(); } catch (_) {}
    console.log('[shutdown] 已退出');
    process.exit(0);
  });
  // 空闲 keep-alive 连接直接关掉，不等
  if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// ---------- UDP 局域网发现（对齐 ktv-home：18888 广播 + 应答扫描） ----------

const DISCOVER_MSG = 'MAIDONG_DISCOVER';
const ANNOUNCE = JSON.stringify({ app: 'maidong-ktv', v: 1, port: PORT, name: os.hostname() });

const udp = dgram.createSocket({ type: 'udp4', reuseAddr: true });
udp.on('error', (e) => console.error('[discovery]', e.message));
udp.on('message', (msg, rinfo) => {
  if (msg.toString().trim() === DISCOVER_MSG) {
    udp.send(Buffer.from(ANNOUNCE), rinfo.port, rinfo.address);
  }
});
udp.bind(DISCOVERY_PORT, () => {
  udp.setBroadcast(true);
  setInterval(() => {
    ['255.255.255.255'].forEach((addr) => {
      try { udp.send(Buffer.from(ANNOUNCE), DISCOVERY_PORT, addr); } catch (_) { /* ignore */ }
    });
  }, 3000);
  console.log(`[discovery] UDP ${DISCOVERY_PORT} 广播/应答已启动`);
});
