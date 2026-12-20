'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EvictedStore } = require('../src/evicted');

function tmpFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evicted-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'evicted.json');
}

test('mark 后落盘，重开能读回来', async (t) => {
  const file = tmpFile(t);
  const s = new EvictedStore(file, { max: 100 });
  s.mark('歌手 - 歌名.mp3');
  s.mark('ts/123.ts');
  await s.flush();
  const s2 = new EvictedStore(file, { max: 100 });
  assert.equal(s2.has('歌手 - 歌名.mp3'), true);
  assert.equal(s2.has('ts/123.ts'), true);
  assert.equal(s2.size, 2);
});

test('unmark 之后不再跳过', async (t) => {
  const file = tmpFile(t);
  const s = new EvictedStore(file, { max: 100 });
  s.mark('a.mp3');
  s.unmark('a.mp3');
  await s.flush();
  const s2 = new EvictedStore(file, { max: 100 });
  assert.equal(s2.has('a.mp3'), false);
});

test('路径归一化：反斜杠、前导斜杠都能命中', async (t) => {
  const file = tmpFile(t);
  const s = new EvictedStore(file, { max: 100 });
  s.mark('ts\\sub\\x.ts');
  assert.equal(s.has('ts/sub/x.ts'), true);
  assert.equal(s.has('/ts/sub/x.ts'), true);
  s.unmark('ts/sub/x.ts');
  assert.equal(s.has('ts\\sub\\x.ts'), false);
});

test('超过上限时丢最旧的记录', async (t) => {
  const file = tmpFile(t);
  const s = new EvictedStore(file, { max: 100 });
  for (let i = 0; i < 150; i += 1) s.mark(`f${i}.mp3`);
  assert.equal(s.size, 100);
  assert.equal(s.has('f0.mp3'), false);
  assert.equal(s.has('f149.mp3'), true);
});

test('文件不存在 / 内容损坏时当空记录', async (t) => {
  const file = tmpFile(t);
  fs.writeFileSync(file, 'not json');
  const s = new EvictedStore(file, { max: 100 });
  assert.equal(s.size, 0);
});
