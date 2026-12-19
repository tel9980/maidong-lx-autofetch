'use strict';
// node --test test/  （零依赖，Node 18+ 内置 test runner）
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  createSemaphore, pruneUrlCache, capMap, etagFor, rewriteLivePlaylist, checkFreeSpace,
} = require('../src/server-utils');

test('createSemaphore: 限制并发，release 把名额转交给等待者', async () => {
  const sem = createSemaphore(2);
  await sem.acquire();
  await sem.acquire();
  assert.deepEqual(sem.stats(), { active: 2, waiting: 0, max: 2 });
  let thirdDone = false;
  const third = sem.acquire().then(() => { thirdDone = true; });
  assert.equal(sem.stats().waiting, 1);
  assert.equal(thirdDone, false);
  sem.release();
  await third;
  assert.equal(thirdDone, true);
  assert.equal(sem.stats().active, 2);
  sem.release(); sem.release();
  assert.equal(sem.stats().active, 0);
});

test('createSemaphore: 等待超时 reject，且不占名额', async () => {
  const sem = createSemaphore(1);
  await sem.acquire();
  await assert.rejects(sem.acquire(20), /下载队列繁忙/);
  assert.deepEqual(sem.stats(), { active: 1, waiting: 0, max: 1 });
  sem.release();
  assert.equal(sem.stats().active, 0);
});

test('pruneUrlCache: 只删过期条目', () => {
  const now = Date.now();
  const m = new Map([
    ['old', { url: 'a', at: now - 10_000 }],
    ['fresh', { url: 'b', at: now }],
  ]);
  assert.equal(pruneUrlCache(m, 5_000), 1);
  assert.deepEqual([...m.keys()], ['fresh']);
});

test('capMap: 超容量时按插入顺序删最旧', () => {
  const m = new Map([['a', 1], ['b', 2], ['c', 3]]);
  capMap(m, 2);
  assert.deepEqual([...m.keys()], ['b', 'c']);
});

test('etagFor: 内容相同 etag 相同，内容不同 etag 不同', () => {
  assert.equal(etagFor('{"a":1}'), etagFor('{"a":1}'));
  assert.notEqual(etagFor('{"a":1}'), etagFor('{"a":2}'));
  assert.match(etagFor('x'), /^"[0-9a-f]{32}"$/);
});

test('rewriteLivePlaylist: 相对分片/KEY/MAP 改写成代理地址，注释行保留', () => {
  const m3u = [
    '#EXTM3U',
    '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"',
    '#EXT-X-MAP:URI="init.mp4"',
    '#EXTINF:4.0,',
    'seg0.ts',
    '/abs/seg1.ts',
    'https://cdn.example.com/seg2.ts',
    '',
  ].join('\n');
  const out = rewriteLivePlaylist(m3u, 'https://live.example.com/hls/index.m3u8', (u) => 'P(' + u + ')');
  const lines = out.split('\n');
  assert.equal(lines[0], '#EXTM3U');
  assert.equal(lines[1], '#EXT-X-KEY:METHOD=AES-128,URI="P(https://live.example.com/hls/key.bin)"');
  assert.equal(lines[2], '#EXT-X-MAP:URI="P(https://live.example.com/hls/init.mp4)"');
  assert.equal(lines[3], '#EXTINF:4.0,');
  assert.equal(lines[4], 'P(https://live.example.com/hls/seg0.ts)');
  assert.equal(lines[5], 'P(https://live.example.com/abs/seg1.ts)');
  assert.equal(lines[6], 'P(https://cdn.example.com/seg2.ts)');
});

test('checkFreeSpace: 目录可读时返回 ok', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-fs-'));
  const r = await checkFreeSpace(dir, 0);
  assert.equal(r.ok, true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('LibraryCache: 目录集合缓存 + 落盘登记后 has/list 生效', async () => {
  const { LibraryCache } = require('../src/cache');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'md-cache-'));
  const dataDir = path.join(root, 'data');
  const musicDir = path.join(root, 'music');
  fs.mkdirSync(dataDir, { recursive: true });
  const cache = new LibraryCache(dataDir, musicDir, {
    resolveMusicUrl: async () => null,
    fetchLyric: async () => null,
  });
  const song = { songId: 's1', title: 'T', singer: 'S', quality: '128k' };
  fs.writeFileSync(path.join(musicDir, 'S - T.mp3'), 'abc');
  cache.registerFile(song, 'S - T.mp3', null);
  assert.equal(cache.has('s1'), true);
  assert.equal(cache.list().length, 1);
  // 外部删除文件后（目录 mtime 变化）has 变 false
  await new Promise((r) => setTimeout(r, 20));
  fs.unlinkSync(path.join(musicDir, 'S - T.mp3'));
  assert.equal(cache.has('s1'), false);
  fs.rmSync(root, { recursive: true, force: true });
});
