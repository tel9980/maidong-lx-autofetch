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

  available() { return fs.existsSync(this.dbPath); }

  _open() {
    if (this._db) return this._db;
    if (!this.available()) return null;
    this._db = new DatabaseSync(this.dbPath, { readOnly: true });
    return this._db;
  }

  close() { try { this._db && this._db.close(); } catch (_) {} this._db = null; }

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
    const totalRow = db.prepare(
      "SELECT COUNT(*) AS c FROM playlist_songs ps INNER JOIN songs s ON s.id=ps.song_id " +
      "WHERE ps.playlist_id=? AND s.deleted_at IS NULL"
    ).get(String(playlistId));
    const total = totalRow ? Number(totalRow.c) : 0;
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
