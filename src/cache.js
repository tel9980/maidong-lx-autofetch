'use strict';
/**
 * 曲库缓存管理器 —— 把解析出的歌曲落地到 NAS 卷（/music），全量缓存。
 *
 * 对齐 maidong-ktv OnlineSongDownloader 的落盘命名：
 *   「歌手 - 歌名.ext」 + 同名 .lrc 歌词
 * 索引存 dataDir/library-index.json（原子写入），支持：
 *   - 播放时自动缓存（fire-and-forget）
 *   - 批量缓存（并发 2、可暂停、失败重试）
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const { URL } = require('url');
const dlBudget = require('./dl-budget');
const { checkFreeSpace } = require('./server-utils');
const { assertPublicUrl, MAX_REDIRECTS } = require('./url-safety');

const DOWNLOAD_CONCURRENCY = 2;
// 落盘前要求的最小磁盘余量（MB），不足则本次下载失败，避免把盘写满
const MIN_FREE_DISK_MB = Math.max(0, Number(process.env.MIN_FREE_DISK_MB || 512) || 512);
// 自动缓存失败后的退避重试间隔（最多重试 3 次）
const RETRY_DELAYS_MS = [30_000, 120_000, 300_000];
// 索引落盘 debounce（毫秒）：连续缓存多首歌时合并成一次写盘
const SAVE_DEBOUNCE_MS = Math.max(0, Number(process.env.CACHE_SAVE_DEBOUNCE_MS ?? 500));

function sanitizeName(value) {
  return String(value || '')
    .replace(/[\\/:*?"<>|\r\n]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

function urlExtension(url) {
  try {
    const pathname = new URL(url).pathname;
    const m = pathname.match(/\.([a-z0-9]{2,5})$/i);
    if (m) {
      const ext = m[1].toLowerCase();
      if (['mp3', 'flac', 'm4a', 'aac', 'ogg', 'wav', 'ape', 'wma', 'mp4', 'mkv'].includes(ext)) return ext;
    }
  } catch (_) { /* ignore */ }
  return 'mp3';
}

class LibraryCache {
  /**
   * @param dataDir   /data（索引、状态）
   * @param musicDir  /music（曲库文件）
   * @param deps      { resolveMusicUrl(musicInfo, quality) => Promise<url|null>, fetchLyric(songId) => Promise<string> }
   */
  constructor(dataDir, musicDir, deps) {
    this.dataDir = dataDir;
    this.musicDir = musicDir;
    this.resolveMusicUrl = deps.resolveMusicUrl;
    this.fetchLyric = deps.fetchLyric;
    this.indexPath = path.join(dataDir, 'library-index.json');
    this.songs = {};       // songId -> {songId,title,singer,quality,file,lrc,size,cachedAt}
    this.pending = [];     // 待缓存队列
    this.activeSongs = new Set(); // 正在下载中的 songId（防止与代理缓存并发重复落盘）
    this.active = 0;       // 当前并发
    this.failed = {};      // songId -> 最近失败原因
    this.stopped = false;
    this._dirSetCache = null;   // musicDir 文件名集合缓存（按目录 mtime 失效）
    this._dirSetMtime = -1;
    this._reservedFiles = new Set(); // 正在下载、尚未落盘的文件名（防并发同名）
    this._songCount = 0;
    this._waiters = new Map();  // songId -> Set<resolve>（waitUntilCached 事件通知）
    this._retryTimers = new Map();
    this._retryCount = new Map();
    this._saveTimer = null;
    this._saving = null;
    this._dirty = false;
    // 累计失败/重试计数（进程内，供 /metrics 观察缓存健康度）
    this.counters = { downloadFailures: 0, retriesScheduled: 0 };
    this._load();
    fs.mkdirSync(this.musicDir, { recursive: true });
  }

  /** musicDir 当前文件名集合；目录 mtime 不变时复用，避免每首歌都同步 readdir。 */
  _dirSet() {
    let mtime = -1;
    try { mtime = fs.statSync(this.musicDir).mtimeMs; } catch (_) { /* 目录不存在 */ }
    if (this._dirSetCache && this._dirSetMtime === mtime) return this._dirSetCache;
    const set = new Set();
    try {
      for (const f of fs.readdirSync(this.musicDir)) set.add(f);
    } catch (_) { /* ignore */ }
    this._dirSetCache = set;
    this._dirSetMtime = mtime;
    return set;
  }

  _invalidateDirSet() {
    this._dirSetCache = null;
    this._dirSetMtime = -1;
  }

  _load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.indexPath, 'utf8'));
      this.songs = raw.songs && typeof raw.songs === 'object' ? raw.songs : {};
    } catch (_) {
      this.songs = {};
    }
    this._songCount = Object.keys(this.songs).length;
  }

  /** 索引落盘：debounce 合并 + 异步写（避免每首歌都同步写整份 JSON 阻塞事件循环）。 */
  _save() {
    this._dirty = true;
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this.flush().catch((e) => console.error('[cache] 保存索引失败:', e.message));
    }, SAVE_DEBOUNCE_MS);
    if (this._saveTimer.unref) this._saveTimer.unref();
  }

  /** 立即把索引写盘（原子写）；返回 Promise，可 await 保证落盘。 */
  flush() {
    if (this._saveTimer) { clearTimeout(this._saveTimer); this._saveTimer = null; }
    if (this._saving) return this._saving.then(() => this.flush());
    if (!this._dirty) return Promise.resolve();
    this._dirty = false;
    const payload = JSON.stringify({ version: 1, savedAt: new Date().toISOString(), songs: this.songs }, null, 2);
    const tmp = this.indexPath + '.tmp';
    this._saving = (async () => {
      try {
        await fs.promises.writeFile(tmp, payload, 'utf8');
        await fs.promises.rename(tmp, this.indexPath);
      } catch (e) {
        this._dirty = true;
        throw e;
      } finally {
        this._saving = null;
      }
    })();
    return this._saving;
  }

  /** 关闭：清掉重试定时器并把索引刷盘（优雅退出时调用）。 */
  close() {
    for (const t of this._retryTimers.values()) clearTimeout(t);
    this._retryTimers.clear();
    if (this._saveTimer) { clearTimeout(this._saveTimer); this._saveTimer = null; }
    return this.flush().catch(() => {});
  }

  _notifyWaiters(songId) {
    const set = this._waiters.get(songId);
    if (!set) return;
    this._waiters.delete(songId);
    for (const resolve of set) resolve();
  }

  _clearRetry(songId) {
    const t = this._retryTimers.get(songId);
    if (t) { clearTimeout(t); this._retryTimers.delete(songId); }
    this._retryCount.delete(songId);
  }

  has(songId) {
    const song = this.songs[songId];
    if (!song) return false;
    return this._dirSet().has(song.file);
  }

  /**
   * 记录一次访问（本地缓存 LRU 淘汰的依据）。
   * 只在本地文件还在时更新；时间写入索引，重启后仍然有效。
   */
  touch(songId) {
    const song = this.songs[songId];
    if (!song) return;
    const now = new Date().toISOString();
    if (song.lastAccessAt === now) return;
    song.lastAccessAt = now;
    this._save();
  }

  list() {
    const dir = this._dirSet();
    return Object.values(this.songs)
      .filter((s) => dir.has(s.file))
      .sort((a, b) => (b.cachedAt || '').localeCompare(a.cachedAt || ''));
  }

  findByFile(file) {
    return Object.values(this.songs).find((s) => s.file === file) || null;
  }

  /**
   * 等待下载中的歌曲落盘，避免两条下载链路并发写同一文件。
   * 返回 'cached'（已入曲库）| 'idle'（没有在下载，可走代理解析）| 'busy'（等待超时）。
   */
  async waitUntilCached(songId, timeoutMs = 120_000) {
    const isInflight = () => this.activeSongs.has(songId) || this.pending.some((p) => p.songId === songId);
    const deadline = Date.now() + timeoutMs;
    while (isInflight()) {
      if (this.has(songId)) return 'cached';
      const remaining = deadline - Date.now();
      if (remaining <= 0) return 'busy';
      // 事件通知：下载结束（成功/失败）时立刻唤醒，不再每 500ms 轮询
      await new Promise((resolve) => {
        let set = this._waiters.get(songId);
        if (!set) { set = new Set(); this._waiters.set(songId, set); }
        let timer = null;
        const done = () => {
          if (timer) clearTimeout(timer);
          set.delete(done);
          resolve();
        };
        set.add(done);
        timer = setTimeout(done, remaining);
        if (timer.unref) timer.unref();
      });
    }
    return this.has(songId) ? 'cached' : 'idle';
  }

  /** 播放后自动缓存：已存在/正在下载/已在队列则跳过，失败静默（不影响播放）。 */
  autoCache(song) {
    if (!song || !song.songId) return;
    if (this.has(song.songId) || this.activeSongs.has(song.songId) ||
        this.pending.some((p) => p.songId === song.songId)) return;
    this.pending.push({ ...song, reason: 'auto' });
    this._pump();
  }

  /** 批量入队；返回实际新增数量。 */
  batchCache(songs) {
    let added = 0;
    (Array.isArray(songs) ? songs : [songs]).forEach((song) => {
      if (!song || !song.songId) return;
      if (this.has(song.songId) || this.activeSongs.has(song.songId) ||
          this.pending.some((p) => p.songId === song.songId)) return;
      this.pending.push({ ...song, reason: 'batch' });
      added += 1;
    });
    this._pump();
    return added;
  }

  clearPending() {
    const n = this.pending.length;
    this.pending = [];
    for (const t of this._retryTimers.values()) clearTimeout(t);
    this._retryTimers.clear();
    this._retryCount.clear();
    return n;
  }

  status() {
    return {
      cached: this._songCount,
      pending: this.pending.length,
      active: this.active,
      failedCount: Object.keys(this.failed).length,
      recentFailed: Object.entries(this.failed).slice(-5).map(([songId, reason]) => ({ songId, reason })),
      downloadFailures: this.counters.downloadFailures,
      retriesScheduled: this.counters.retriesScheduled,
    };
  }

  _pump() {
    while (this.active < DOWNLOAD_CONCURRENCY && this.pending.length > 0 && !this.stopped) {
      const job = this.pending.shift();
      this.active += 1;
      this.activeSongs.add(job.songId);
      this._download(job)
        .catch((err) => {
          const reason = String(err && err.message || err);
          this.failed[job.songId] = reason;
          this.counters.downloadFailures += 1;
          this._scheduleRetry(job, reason);
        })
        .finally(() => {
          this.active -= 1;
          this.activeSongs.delete(job.songId);
          this._notifyWaiters(job.songId);
          setImmediate(() => this._pump());
        });
    }
  }

  /** 失败退避重试：30s / 2min / 5min，最多 3 次；解析失败（无音源）不重试。 */
  _scheduleRetry(job, reason) {
    if (String(reason || '').includes('解析失败')) return;
    const tries = this._retryCount.get(job.songId) || 0;
    if (tries >= RETRY_DELAYS_MS.length) return;
    if (this._retryTimers.has(job.songId)) return;
    const delay = RETRY_DELAYS_MS[tries];
    this._retryCount.set(job.songId, tries + 1);
    this.counters.retriesScheduled += 1;
    const timer = setTimeout(() => {
      this._retryTimers.delete(job.songId);
      if (this.stopped || this.has(job.songId)) return;
      if (this.activeSongs.has(job.songId) || this.pending.some((p) => p.songId === job.songId)) return;
      this.pending.push({ ...job, retry: tries + 1 });
      this._pump();
    }, delay);
    if (timer.unref) timer.unref();
    this._retryTimers.set(job.songId, timer);
  }

  async _download(song) {
    const url = await this.resolveMusicUrl(song.musicInfo || song, song.quality || '128k');
    if (!url) throw new Error('解析失败：无可用音源链接');

    const base = `${sanitizeName(song.singer || '未知歌手')} - ${sanitizeName(song.title || song.songId)}`;
    const ext = urlExtension(url);
    const file = this._uniqueFile(`${base}.${ext}`);

    try {
    // 歌词尽力而为
    let lrcText = null;
    try { lrcText = await this.fetchLyric(song.songId); } catch (_) { /* ignore */ }

    await this._fetchToFile(url, path.join(this.musicDir, file));

    // 歌词走与音频一致的唯一文件名，避免同歌手/歌名的不同版本互相覆盖，并写入索引
    let lrcFile = null;
    if (lrcText) {
      const candidate = this._uniqueFile(`${base}.lrc`);
      try { fs.writeFileSync(path.join(this.musicDir, candidate), lrcText, 'utf8'); lrcFile = candidate; }
      catch (_) { this._reservedFiles.delete(candidate); }
    }

    const stat = fs.statSync(path.join(this.musicDir, file));
    this._invalidateDirSet();
    this._clearRetry(song.songId);
    if (!this.songs[song.songId]) this._songCount += 1;
    this.songs[song.songId] = {
      songId: song.songId,
      title: song.title || '',
      singer: song.singer || '',
      album: song.album || '',
      pic: song.pic || '',
      quality: song.quality || '128k',
      file,
      lrc: lrcFile,
      size: stat.size,
      cachedAt: new Date().toISOString(),
    };
    delete this.failed[song.songId];
    this._save();
    } finally {
      if (lrcFile) this._reservedFiles.delete(lrcFile);
      this._reservedFiles.delete(file);
    }
  }

  _uniqueFile(name) {
    let candidate = name;
    let i = 1;
    const dir = this._dirSet();
    while (dir.has(candidate) || this._reservedFiles.has(candidate)) {
      const ext = path.extname(name);
      const stem = name.slice(0, name.length - ext.length);
      candidate = `${stem} (${i})${ext}`;
      i += 1;
    }
    this._reservedFiles.add(candidate);
    return candidate;
  }

  /** 落盘前检查磁盘余量 + 占用全局下载预算，再走真正的下载。 */
  async _fetchToFile(url, target) {
    const space = await checkFreeSpace(this.musicDir, MIN_FREE_DISK_MB * 1024 * 1024);
    if (!space.ok) {
      throw new Error(`磁盘空间不足（剩余 ${Math.floor((space.free || 0) / 1048576)}MB，要求至少 ${MIN_FREE_DISK_MB}MB）`);
    }
    await dlBudget.acquire(120000, 'normal');
    try {
      return await this._fetchToFileInner(url, target);
    } finally {
      dlBudget.release('normal');
    }
  }

  _fetchToFileInner(url, target) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      };
      const doGet = async (targetUrl, redirectsLeft) => {
        let target_;
        try { target_ = new URL(targetUrl); } catch (e) { return fail(new Error('invalid url')); }
        if (target_.protocol !== 'http:' && target_.protocol !== 'https:') return fail(new Error('unsupported protocol'));
        // 每一跳都做 DNS 重解析与公网校验，5 跳上限
        try { await assertPublicUrl(targetUrl); } catch (e) { return fail(e); }
        const lib = target_.protocol === 'https:' ? https : http;
        const req = lib.request({
          hostname: target_.hostname,
          port: target_.port || (target_.protocol === 'https:' ? 443 : 80),
          path: target_.pathname + target_.search,
          method: 'GET',
          headers: {
            'User-Agent': 'MaidongKTV/1.0',
            ...(redirectsLeft < 5 ? { Referer: target_.origin } : {}),
          },
          timeout: 30_000,
        }, (res) => {
          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirectsLeft > 0) {
            res.resume();
            let next;
            try { next = new URL(res.headers.location, target_).toString(); } catch (_) { return fail(new Error('bad redirect')); }
            return doGet(next, redirectsLeft - 1).catch(fail);
          }
          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
            res.resume();
            return fail(new Error('重定向次数过多'));
          }
          if (res.statusCode !== 200) {
            res.resume();
            return fail(new Error(`下载 HTTP ${res.statusCode}`));
          }
          const partial = `${target}.part`;
          const expected = Number(res.headers['content-length']) || 0;
          let received = 0;
          const out = fs.createWriteStream(partial);
          const dropPartial = () => { try { fs.unlinkSync(partial); } catch (_) { /* ignore */ } };
          res.on('data', (chunk) => { received += chunk.length; });
          res.pipe(out);
          out.on('finish', () => {
            out.close(() => {
              if (settled) return;
              if (expected > 0 && received !== expected) {
                dropPartial();
                return fail(new Error(`下载不完整（应 ${expected} 字节，实收 ${received} 字节）`));
              }
              try {
                fs.renameSync(partial, target);
                settled = true;
                resolve();
              } catch (e) { fail(e); }
            });
          });
          out.on('error', (e) => { dropPartial(); fail(e); });
          res.on('error', (e) => { dropPartial(); fail(e); });
        });
        req.on('timeout', () => req.destroy(new Error('download timeout')));
        req.on('error', fail);
        req.end();
      };
      doGet(url, MAX_REDIRECTS).catch(fail);
    });
  }

  /** 依据歌曲元数据与直链，得出最终落盘文件名与歌词文件名。 */
  targetsFor(song, url) {
    const base = `${sanitizeName(song.singer || '未知歌手')} - ${sanitizeName(song.title || song.songId)}`;
    return { file: `${base}.${urlExtension(url)}`, lrcFile: `${base}.lrc` };
  }

  /** 代理缓存完成后登记索引（文件已由调用方落盘；lrcText 可选）。 */
  registerFile(song, file, lrcText) {
    try {
      if (lrcText) {
        try { fs.writeFileSync(path.join(this.musicDir, `${file.replace(/\.[^.]+$/, '')}.lrc`), lrcText, 'utf8'); } catch (_) { /* ignore */ }
      }
      const abs = path.join(this.musicDir, file);
      const stat = fs.statSync(abs);
      const lrcName = `${file.replace(/\.[^.]+$/, '')}.lrc`;
      if (!this.songs[song.songId]) this._songCount += 1;
      this.songs[song.songId] = {
        songId: song.songId,
        title: song.title || '',
        singer: song.singer || '',
        album: song.album || '',
        pic: song.pic || '',
        quality: song.quality || '128k',
        file,
        lrc: lrcText && fs.existsSync(path.join(this.musicDir, lrcName)) ? lrcName : null,
        size: stat.size,
        cachedAt: new Date().toISOString(),
        lastAccessAt: new Date().toISOString(),
      };
      delete this.failed[song.songId];
      this._invalidateDirSet();
      this._save();
    } catch (e) {
      console.error('[cache] registerFile 失败:', e.message);
    }
  }

  remove(songId) {
    const song = this.songs[songId];
    if (!song) return false;
    [song.file, song.lrc].forEach((f) => {
      if (!f) return;
      try { fs.unlinkSync(path.join(this.musicDir, f)); } catch (_) { /* ignore */ }
    });
    delete this.songs[songId];
    this._songCount = Math.max(0, this._songCount - 1);
    this._invalidateDirSet();
    this._save();
    return true;
  }
}

module.exports = { LibraryCache, sanitizeName, urlExtension };
