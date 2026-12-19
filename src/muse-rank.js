/**
 * muse.db 排行榜（与安卓端同源）
 * ================================
 * 复刻 maidong app MuseDatabase.kt 的排行查询：
 *   - 排行榜歌单: playlists(type=2, deleted_at IS NULL)
 *   - 歌单歌曲  : songs ⋈ playlist_songs，按 ps.sort_no 排序
 * muse.db 只读打开；文件缺失时 available()=false，接口安全返回空。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const SONG_SELECT =
  "SELECT s.id, s.name, s.filename, s.lang, " +
  "COALESCE(NULLIF(s.singer_names,''), " +
  "(SELECT group_concat(sg.name,'、') FROM song_singer_relations ssr " +
  "INNER JOIN singers sg ON sg.id=ssr.singer_id WHERE ssr.song_id=s.id), '') AS singer_names " +
  "FROM songs s ";

class MuseRank {
  constructor(dataDir, musicDir, opts = {}) {
    this.dbPath = path.join(dataDir, 'muse.db');
    this.tsDir = path.join(musicDir, 'ts');
    this.bulkDir = opts.bulkDir || this.tsDir;   // 批量下载的 MV 目录（可能单独挂载 /mv）
    this._dirSig = null;
    this._dirFiles = null;
    this._db = null;
    this._dbSig = null;
    this._countCache = new Map(); // `${dbSig}|${playlistId}` -> total（排行榜页数不重复 COUNT）
  }

  /** tsDir + bulkDir 的文件名集合（按两个目录 mtime 缓存），cached 判断不再逐首 existsSync。 */
  _files() {
    const sigOf = (d) => {
      try { const st = fs.statSync(d); return `${st.mtimeMs}:${st.size}`; } catch (_) { return 'missing'; }
    };
    const sig = `${sigOf(this.tsDir)}|${sigOf(this.bulkDir)}`;
    if (this._dirFiles && this._dirSig === sig) return this._dirFiles;
    const set = new Set();
    for (const d of [this.tsDir, this.bulkDir]) {
      try {
        for (const f of fs.readdirSync(d)) set.add(f);
      } catch (_) { /* ignore */ }
    }
    this._dirSig = sig;
    this._dirFiles = set;
    return set;
  }

  /** 数据库文件签名：文件被替换 / 更新后句柄自动重开，不用重启服务。 */
  _sig() {
    try {
      const st = fs.statSync(this.dbPath);
      return `${st.ino}:${st.mtimeMs}:${st.size}`;
    } catch (_) {
      return null;
    }
  }

  available() { return this._sig() !== null; }

  _open() {
    const sig = this._sig();
    if (!sig) { this.close(); return null; }
    if (this._db && this._dbSig === sig) return this._db;
    this.close();
    try {
      this._db = new DatabaseSync(this.dbPath, { readOnly: true });
      this._dbSig = sig;
      this._countCache.clear();
    } catch (e) {
      console.error('[muse-rank] 打开 muse.db 失败:', e.message);
      this._db = null;
      this._dbSig = null;
      return null;
    }
    return this._db;
  }

  close() {
    try { this._db && this._db.close(); } catch (_) {}
    this._db = null;
    this._dbSig = null;
  }

  /** 排行榜歌单：[{id, name, rankType, songCount}] */
  rankPlaylists() {
    const db = this._open();
    if (!db) return [];
    const rows = db.prepare(
      "SELECT id, name, rank_type, song_count FROM playlists " +
      "WHERE deleted_at IS NULL AND type=2 " +
      "ORDER BY CASE WHEN rank_type IS NULL THEN 1 ELSE 0 END, rank_type ASC, rec_score DESC"
    );
    const out = [];
    for (const r of rows.iterate()) {
      out.push({
        id: String(r.id),
        name: r.name || '',
        rankType: r.rank_type == null ? null : Number(r.rank_type),
        songCount: r.song_count == null ? 0 : Number(r.song_count),
      });
    }
    return out;
  }

  /** 歌单歌曲（分页）：[{no, file, title, singer, cached}] */
  rankSongs(playlistId, page = 1, pageSize = 30) {
    const db = this._open();
    if (!db) return { songs: [], total: 0 };
    const cacheKey = `${this._dbSig}|${playlistId}`;
    let total = this._countCache.get(cacheKey);
    if (total === undefined) {
      const totalRow = db.prepare(
        "SELECT COUNT(*) AS c FROM playlist_songs ps INNER JOIN songs s ON s.id=ps.song_id " +
        "WHERE ps.playlist_id=? AND s.deleted_at IS NULL"
      ).get(String(playlistId));
      total = totalRow ? Number(totalRow.c) : 0;
      this._countCache.set(cacheKey, total);
      if (this._countCache.size > 500) {
        this._countCache.delete(this._countCache.keys().next().value);
      }
    }
    const offset = (Math.max(1, page) - 1) * pageSize;
    const rows = db.prepare(
      SONG_SELECT +
      "INNER JOIN playlist_songs ps ON s.id=ps.song_id " +
      "WHERE ps.playlist_id=? AND s.deleted_at IS NULL " +
      "ORDER BY ps.sort_no ASC LIMIT ? OFFSET ?"
    );
    const songs = [];
    const files = this._files();
    for (const r of rows.iterate(String(playlistId), String(pageSize), String(offset))) {
      const file = r.filename || '';
      const no = file.replace(/\.(ls|ts)$/i, '');
      songs.push({
        no,
        file,
        title: r.name || no,
        singer: r.singer_names || '',
        cached: file ? files.has(file) : false,
      });
    }
    return { songs, total };
  }
}

module.exports = { MuseRank };
