'use strict';
/**
 * 「主动淘汰」记录 —— 让云盘同步知道哪些本地文件是被缓存上限删掉的，别再拉回来。
 *
 * 记录的是相对 MUSIC_DIR 的路径（如 `歌手 - 歌名.mp3`、`ts/xxx.ts`）。
 * 云盘同步（cloud189-sync/sync.py）会跳过这些路径；等你再次点歌、文件重新落盘后，
 * 这里会自动把它从记录里去掉（unmark），同步恢复正常。
 *
 * 落盘到 data/evicted.json（原子写、debounce），格式：
 *   { "version": 1, "files": { "相对路径": 淘汰时间戳 } }
 */

const fs = require('fs');
const path = require('path');

const SAVE_DEBOUNCE_MS = Math.max(0, Number(process.env.EVICTED_SAVE_DEBOUNCE_MS ?? 1000));
const DEFAULT_MAX = Math.max(100, Number(process.env.EVICTED_MAX || 20000) || 20000);

class EvictedStore {
  constructor(file, opts = {}) {
    this.file = file;
    this.max = Math.max(100, Number(opts.max || DEFAULT_MAX) || DEFAULT_MAX);
    this.map = new Map(); // rel -> 淘汰时间戳
    this._timer = null;
    this._dirty = false;
    this._load();
  }

  _load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      const files = raw && typeof raw === 'object' ? (raw.files || raw) : {};
      for (const [k, v] of Object.entries(files)) {
        if (typeof k === 'string' && k) this.map.set(k, Number(v) || 0);
      }
      this._trim();
    } catch (_) { /* 首次运行 / 文件损坏：当作空 */ }
  }

  /** 相对路径统一用正斜杠，Windows 与 Linux 下都能对上 */
  static norm(rel) {
    return String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '');
  }

  has(rel) {
    return this.map.has(EvictedStore.norm(rel));
  }

  mark(rel) {
    const key = EvictedStore.norm(rel);
    if (!key) return;
    this.map.set(key, Date.now());
    this._trim();
    this._schedule();
  }

  unmark(rel) {
    const key = EvictedStore.norm(rel);
    if (!key || !this.map.delete(key)) return;
    this._schedule();
  }

  _trim() {
    if (this.map.size <= this.max) return;
    // Map 按插入顺序迭代；删掉最旧的，保留最近淘汰的
    const over = this.map.size - this.max;
    let i = 0;
    for (const k of this.map.keys()) {
      if (i >= over) break;
      this.map.delete(k);
      i += 1;
    }
  }

  _schedule() {
    this._dirty = true;
    if (this._timer) return;
    this._timer = setTimeout(() => {
      this._timer = null;
      this.flush().catch((e) => console.error('[evicted] 落盘失败:', e.message));
    }, SAVE_DEBOUNCE_MS);
    if (this._timer.unref) this._timer.unref();
  }

  async flush() {
    if (this._timer) { clearTimeout(this._timer); this._timer = null; }
    if (!this._dirty) return;
    this._dirty = false;
    const payload = JSON.stringify({ version: 1, savedAt: new Date().toISOString(), files: Object.fromEntries(this.map) });
    const tmp = this.file + '.tmp';
    try {
      await fs.promises.mkdir(path.dirname(this.file), { recursive: true });
      await fs.promises.writeFile(tmp, payload, 'utf8');
      await fs.promises.rename(tmp, this.file);
    } catch (e) {
      this._dirty = true;
      throw e;
    }
  }

  get size() {
    return this.map.size;
  }

  list() {
    return Array.from(this.map.keys());
  }
}

module.exports = { EvictedStore };
