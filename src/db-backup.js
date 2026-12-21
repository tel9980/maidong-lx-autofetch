'use strict';
/**
 * SQLite 一致性备份工具。
 *
 * 背景：muse.db 可能处于 WAL 模式，直接 copyFile 只拷主库文件，
 * 未 checkpoint 的事务在 -wal 里，备份会拿到过期/不一致的快照。
 * 用 SQLite 的 VACUUM INTO 生成一致性快照（把 WAL 合并进目标文件），失败时回退普通拷贝。
 */
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');

/**
 * 把 src 的 SQLite 一致性快照写到 dst。
 * @returns {'vacuum'|'copy'} 实际采用的方式
 */
function backupSqliteFile(src, dst) {
  // 目标文件若已存在，VACUUM INTO 会拒绝覆盖，先删掉
  try { fs.unlinkSync(dst); } catch (_) { /* 不存在 */ }
  let db;
  try {
    db = new DatabaseSync(src, { readOnly: true });
    // 转义单引号，防路径注入进 SQL 字面量
    const safeDst = String(dst).replace(/'/g, "''");
    db.exec(`VACUUM INTO '${safeDst}'`);
    return 'vacuum';
  } catch (_) {
    // 不是合法 SQLite / 版本不支持 VACUUM INTO / 被锁：回退普通拷贝
    try { fs.unlinkSync(dst); } catch (_) {}
    fs.copyFileSync(src, dst);
    return 'copy';
  } finally {
    if (db) { try { db.close(); } catch (_) {} }
  }
}

/** 是否存在 WAL 文件（用于诊断/日志：有 WAL 时普通拷贝尤其不可靠）。 */
function hasWalSibling(src) {
  return fs.existsSync(src + '-wal');
}

module.exports = { backupSqliteFile, hasWalSibling };
