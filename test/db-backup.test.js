'use strict';
/**
 * db-backup 单测：SQLite WAL 模式下的一致性快照。
 * 核心断言：主库文件还留着未 checkpoint 的数据时，普通 copyFile 会漏，
 * 而 backupSqliteFile（VACUUM INTO）能把 WAL 里的数据一起写进快照。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { backupSqliteFile, hasWalSibling } = require('../src/db-backup');

function countRows(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try { return db.prepare('SELECT count(*) AS c FROM t').get().c; } catch (_) { return null; } finally { db.close(); }
}

test('backupSqliteFile: WAL 未 checkpoint 时快照含最新数据（VACUUM INTO）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbbak-'));
  const src = path.join(dir, 'src.db');
  const dst = path.join(dir, 'dst.db');
  const db = new DatabaseSync(src);
  db.exec('PRAGMA journal_mode=WAL');
  db.exec('CREATE TABLE t(x INTEGER)');
  for (let i = 0; i < 50; i++) db.exec(`INSERT INTO t VALUES (${i})`);
  // 不 checkpoint：此时 -wal 存在且持有大部分数据
  assert.equal(hasWalSibling(src), true, '前置条件：WAL 文件存在');
  assert.equal(countRows(src), 50);

  const mode = backupSqliteFile(src, dst);
  assert.equal(mode, 'vacuum', '应走一致性快照路径');
  assert.equal(countRows(dst), 50, '快照必须含 WAL 里的数据');
  assert.equal(hasWalSibling(dst), false, '快照是单文件、无 WAL 残留');
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('backupSqliteFile: 对比普通 copyFile 会漏数据（回归动机）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbbak-'));
  const src = path.join(dir, 'src.db');
  const plain = path.join(dir, 'plain.db');
  const db = new DatabaseSync(src);
  db.exec('PRAGMA journal_mode=WAL');
  db.exec('CREATE TABLE t(x INTEGER)');
  for (let i = 0; i < 50; i++) db.exec(`INSERT INTO t VALUES (${i})`);
  fs.copyFileSync(src, plain);
  // 证明动机：普通拷贝在 WAL 未 checkpoint 时读不到建表/数据（null=表都不存在，或行数偏少）
  const plainCount = countRows(plain);
  assert.ok(plainCount === null || plainCount < 50, '普通拷贝应漏掉 WAL 中的数据，凸显修复必要性');
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('backupSqliteFile: 非 SQLite 文件回退普通拷贝', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbbak-'));
  const src = path.join(dir, 'not-sqlite.db');
  const dst = path.join(dir, 'dst.db');
  fs.writeFileSync(src, 'this is not a sqlite database');
  const mode = backupSqliteFile(src, dst);
  assert.equal(mode, 'copy', '非 SQLite 应回退 copy');
  assert.equal(fs.readFileSync(dst, 'utf8'), 'this is not a sqlite database');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('backupSqliteFile: 目标已存在时覆盖，不留旧快照', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbbak-'));
  const src = path.join(dir, 'src.db');
  const dst = path.join(dir, 'dst.db');
  const db = new DatabaseSync(src);
  db.exec('CREATE TABLE t(x INTEGER)');
  db.exec('INSERT INTO t VALUES (1)');
  db.close();
  fs.writeFileSync(dst, 'stale content');

  backupSqliteFile(src, dst);
  assert.equal(countRows(dst), 1, '旧内容应被新快照覆盖');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('backupSqliteFile: 路径含单引号时 SQL 转义正确', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbbak-'));
  const src = path.join(dir, 'src.db');
  const dst = path.join(dir, "o'brien.db");
  const db = new DatabaseSync(src);
  db.exec('CREATE TABLE t(x INTEGER)');
  db.exec('INSERT INTO t VALUES (7)');
  db.close();

  const mode = backupSqliteFile(src, dst);
  assert.equal(mode, 'vacuum');
  const db2 = new DatabaseSync(dst, { readOnly: true });
  assert.equal(db2.prepare('SELECT x FROM t').get().x, 7);
  db2.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('hasWalSibling: 正确识别 WAL 文件存在与否', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbbak-'));
  const dbPath = path.join(dir, 'x.db');
  assert.equal(hasWalSibling(dbPath), false);
  fs.writeFileSync(dbPath + '-wal', 'x');
  assert.equal(hasWalSibling(dbPath), true);
  fs.rmSync(dir, { recursive: true, force: true });
});
