'use strict';
// 索引缓存 / 目录集合缓存 / 记录文件缓存 的单测（BulkDownloader 只做文件层操作，不触网）
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { BulkDownloader } = require('../src/bulk');

function makeEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'md-bulk-'));
  const dataDir = path.join(root, 'data');
  const bulkDir = path.join(root, 'mv');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(bulkDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'bulk-catalog.json'), [
    JSON.stringify({ file: '1001.ls', no: '1001', title: '歌一', singer: '歌手甲' }),
    JSON.stringify({ file: '1002.ls', no: '1002', title: '歌二', singer: '歌手乙' }),
  ].join('\n') + '\n');
  return { root, dataDir, bulkDir, dl: new BulkDownloader(dataDir, bulkDir) };
}

test('BulkDownloader: 目录索引按 mtime 失效，entryByNo / catalogCount 正确', () => {
  const { root, dataDir, dl } = makeEnv();
  assert.equal(dl.catalogCount(), 2);
  assert.equal(dl.entryByNo('1001').title, '歌一');
  assert.equal(dl.entryByNo('9999'), null);
  assert.equal(dl.catalogEntries().length, 2);
  // 目录文件新增一行（大小/mtime 变化）→ 索引重建
  fs.appendFileSync(path.join(dataDir, 'bulk-catalog.json'),
    JSON.stringify({ file: '1003.ls', no: '1003', title: '歌三', singer: '歌手丙' }) + '\n');
  assert.equal(dl.catalogCount(), 3);
  assert.equal(dl.entryByNo('1003').title, '歌三');
  fs.rmSync(root, { recursive: true, force: true });
});

test('BulkDownloader: existingName / findExistingByMuseFile 走目录集合缓存', () => {
  const { root, bulkDir, dl } = makeEnv();
  const item = dl.entryByNo('1001');
  assert.equal(dl.existingName(item), null);
  assert.equal(dl.findExistingByMuseFile('1001.ls'), null);
  fs.writeFileSync(path.join(bulkDir, '歌手甲 - 歌一.ts'), 'x');
  // 目录 mtime 已变化 → 缓存失效
  assert.equal(dl.existingName(item), '歌手甲 - 歌一.ts');
  assert.equal(dl.findExistingByMuseFile('1001.ls'), path.join(bulkDir, '歌手甲 - 歌一.ts'));
  fs.rmSync(root, { recursive: true, force: true });
});

test('BulkDownloader: 反盗版/失败记录按文件 mtime 缓存，写后仍一致', () => {
  const { root, dataDir, dl } = makeEnv();
  assert.equal(dl.antipiracyCount(), 0);
  dl._recordAntipiracy(dl.entryByNo('1002'), '测试原因');
  assert.equal(dl.antipiracyCount(), 1);
  assert.equal(dl._failedMap().size, 0);
  const content = fs.readFileSync(path.join(dataDir, 'bulk-antipiracy.txt'), 'utf8');
  assert.match(content, /1002\|歌手乙 - 歌二\|测试原因/);
  // 外部追加一条（模拟另一进程写入）→ mtime/size 变化 → 重新读取
  fs.appendFileSync(path.join(dataDir, 'bulk-antipiracy.txt'), '1001|歌手甲 - 歌一|外部\n');
  assert.equal(dl.antipiracyCount(), 2);
  fs.rmSync(root, { recursive: true, force: true });
});
