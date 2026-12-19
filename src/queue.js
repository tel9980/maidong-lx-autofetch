'use strict';
/**
 * 共享点歌队列 —— 手机端加歌、电视端播放。
 * 持久化到 dataDir/queue.json，服务重启不丢。
 *
 * 本文件覆盖上游同名模块（Dockerfile 里 COPY 进镜像），相对上游的改动：
 *   1) 落盘改为 debounce + 异步原子写（上游每次 add/remove 都 writeFileSync，点歌高峰会卡事件循环）
 *   2) 新增 move(from, to) / toTop(index)：支持队列内调序，电视端「置顶」不再删了重加
 *   3) flush()：优雅退出时把还没写的改动落盘，保证不丢最后一首
 */

const fs = require('fs');
const path = require('path');

const SAVE_DEBOUNCE_MS = Math.max(0, Number(process.env.QUEUE_SAVE_DEBOUNCE_MS ?? 300));

class SongQueue {
  constructor(dataDir) {
    this.filePath = path.join(dataDir, 'queue.json');
    this.items = [];
    this.history = [];
    this._saveTimer = null;
    this._writing = null;      // 正在进行的写盘 Promise
    this._dirty = false;       // 是否有未落盘的改动
    this._load();
  }

  _load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      this.items = Array.isArray(raw.items) ? raw.items : [];
      this.history = Array.isArray(raw.history) ? raw.history : [];
    } catch (_) { /* ignore */ }
  }

  /** 立即落盘（异步、串行化、临时文件+改名，保证不会写出半截 JSON）。 */
  async _writeNow() {
    // 有写入在飞：等它结束再写最新状态（合并中间态）
    if (this._writing) {
      try { await this._writing; } catch (_) { /* ignore */ }
    }
    if (!this._dirty) return;
    this._dirty = false;
    const payload = JSON.stringify({ items: this.items, history: this.history.slice(-100) });
    const tmp = this.filePath + '.tmp';
    this._writing = (async () => {
      try {
        await fs.promises.writeFile(tmp, payload, 'utf8');
        await fs.promises.rename(tmp, this.filePath);
      } catch (e) {
        // 写盘失败把 dirty 标回去，下次（或 flush）再试
        this._dirty = true;
        console.error('[queue] 落盘失败:', e.message);
      } finally {
        this._writing = null;
      }
    })();
    await this._writing;
  }

  /** 请求落盘：debounce，避免一次操作风暴里反复写文件。 */
  _save() {
    this._dirty = true;
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this._writeNow().catch(() => {});
    }, SAVE_DEBOUNCE_MS);
    if (this._saveTimer.unref) this._saveTimer.unref();
  }

  /** 立刻把待写改动落盘（SIGTERM / 测试用）。 */
  async flush() {
    if (this._saveTimer) { clearTimeout(this._saveTimer); this._saveTimer = null; }
    this._dirty = true;
    await this._writeNow();
  }

  add(song) {
    if (!song || !song.songId) return null;
    if (this.items.some((s) => s.songId === song.songId)) return null;
    const item = {
      songId: song.songId,
      title: song.title || '',
      singer: song.singer || '',
      album: song.album || '',
      pic: song.pic || '',
      quality: song.quality || '128k',
      musicInfo: song.musicInfo || null,
      videoUrl: song.videoUrl || null,   // 服务器 MV（HLS），网页端 hls.js 播放
      addedAt: new Date().toISOString(),
    };
    this.items.push(item);
    this._save();
    return item;
  }

  list() { return this.items; }
  getHistory() { return this.history; }

  current() { return this.items[0] || null; }

  /** 标记当前这首歌播放完成（电视端播完调用）。 */
  played(index = 0) {
    if (index !== 0) {
      const [item] = this.items.splice(index, 1);
      if (item) { this.history.push({ ...item, playedAt: new Date().toISOString() }); this._save(); }
      return item || null;
    }
    const item = this.items.shift();
    if (item) { this.history.push({ ...item, playedAt: new Date().toISOString() }); this._save(); }
    return item || null;
  }

  remove(index) {
    const [item] = this.items.splice(Number(index), 1);
    if (item) this._save();
    return item || null;
  }

  clear() {
    const n = this.items.length;
    this.items = [];
    this._save();
    return n;
  }

  /** 队列内移动：把 from 位置的歌挪到 to 位置（越界自动夹到两端）。返回被移动的条目或 null。 */
  move(from, to) {
    const len = this.items.length;
    const a = Number(from);
    let b = Number(to);
    if (!Number.isInteger(a) || a < 0 || a >= len) return null;
    if (!Number.isInteger(b)) b = 0;
    if (b < 0) b = 0;
    if (b >= len) b = len - 1;
    if (a === b) return this.items[a];
    const [item] = this.items.splice(a, 1);
    this.items.splice(b, 0, item);
    this._save();
    return item;
  }

  /** 置顶：等价于 move(index, 0)。 */
  toTop(index) { return this.move(index, 0); }
}

module.exports = { SongQueue };
