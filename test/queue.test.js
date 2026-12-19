'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// 关掉自动落盘，只测显式 flush
process.env.QUEUE_SAVE_DEBOUNCE_MS = '60000';
const { SongQueue } = require('../src/queue.js');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'queue-test-'));
}

test('SongQueue: 同曲去重，move / toTop 调整顺序，越界返回 null', () => {
  const q = new SongQueue(tmpDir());
  const a = q.add({ songId: 'a', title: 'A' });
  assert.ok(a);
  assert.equal(q.add({ songId: 'a', title: 'A2' }), null); // 重复
  q.add({ songId: 'b', title: 'B' });
  q.add({ songId: 'c', title: 'C' });
  assert.deepEqual(q.list().map((s) => s.songId), ['a', 'b', 'c']);

  q.move(2, 0); // c 置顶
  assert.deepEqual(q.list().map((s) => s.songId), ['c', 'a', 'b']);
  q.toTop(2);   // b 置顶
  assert.deepEqual(q.list().map((s) => s.songId), ['b', 'c', 'a']);

  assert.equal(q.move(9, 0), null);
  assert.equal(q.move(-1, 0), null);
  assert.equal(q.move('x', 0), null);
  assert.equal(q.move(0, 99)?.songId, 'b'); // to 越界夹到末尾
  assert.deepEqual(q.list().map((s) => s.songId), ['c', 'a', 'b']);
});

test('SongQueue: flush 落盘，重新加载后顺序与历史都在', async () => {
  const dir = tmpDir();
  const q = new SongQueue(dir);
  q.add({ songId: 'a', title: 'A' });
  q.add({ songId: 'b', title: 'B' });
  q.add({ songId: 'c', title: 'C' });
  q.move(2, 0);
  const played = q.played(0);
  assert.equal(played.songId, 'c');
  await q.flush();

  const raw = JSON.parse(fs.readFileSync(path.join(dir, 'queue.json'), 'utf8'));
  assert.deepEqual(raw.items.map((s) => s.songId), ['a', 'b']);
  assert.equal(raw.history.length, 1);
  assert.equal(raw.history[0].songId, 'c');

  const q2 = new SongQueue(dir);
  assert.deepEqual(q2.list().map((s) => s.songId), ['a', 'b']);
  assert.equal(q2.current().songId, 'a');
});

test('SongQueue: clear 返回移除数量，flush 后落盘为空', async () => {
  const dir = tmpDir();
  const q = new SongQueue(dir);
  q.add({ songId: 'a' });
  q.add({ songId: 'b' });
  assert.equal(q.clear(), 2);
  await q.flush();
  const raw = JSON.parse(fs.readFileSync(path.join(dir, 'queue.json'), 'utf8'));
  assert.deepEqual(raw.items, []);
});
