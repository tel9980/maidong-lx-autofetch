'use strict';
/**
 * src/cache.js 单测：
 * - 索引登记 / 查询 / 移除 / 落盘持久化（flush → 新实例 _load）
 * - 队列状态与 waitUntilCached 三态（cached / idle / busy→超时）
 * - 下载失败计数、退避重试计数、解析失败不重试、最多 3 次重试
 * 不访问网络：_download 全部用测试替身替换。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { LibraryCache, sanitizeName, urlExtension } = require('../src/cache');

function mkEnv(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'maidong-cache-'));
  const dataDir = path.join(tmp, 'data');
  const musicDir = path.join(tmp, 'music');
  fs.mkdirSync(dataDir, { recursive: true });
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  return { tmp, dataDir, musicDir };
}

function mkCache(dataDir, musicDir, overrides = {}) {
  return new LibraryCache(dataDir, musicDir, {
    resolveMusicUrl: async () => null,
    fetchLyric: async () => '',
    ...overrides,
  });
}

async function waitUntil(fn, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return false;
}

test('cache: sanitizeName / urlExtension', () => {
  assert.equal(sanitizeName('a/b:c*d?e"f<g>h|i'), 'a_b_c_d_e_f_g_h_i');
  assert.equal(sanitizeName('  hello   world  '), 'hello world');
  assert.equal(sanitizeName(null), '');
  assert.ok(sanitizeName('x'.repeat(300)).length <= 120);
  assert.equal(urlExtension('http://x/a/b.flac?token=1'), 'flac');
  assert.equal(urlExtension('http://x/a/b.unknown'), 'mp3');
  assert.equal(urlExtension('not a url'), 'mp3');
});

test('cache: registerFile 登记、has/list/findByFile、持久化到新实例、remove 删文件', async (t) => {
  const { dataDir, musicDir } = mkEnv(t);
  fs.mkdirSync(musicDir, { recursive: true });
  const file = '周杰伦 - 晴天.mp3';
  fs.writeFileSync(path.join(musicDir, file), Buffer.alloc(16, 1));
  const c = mkCache(dataDir, musicDir);
  c.registerFile({ songId: '1001', title: '晴天', singer: '周杰伦' }, file, '[00:00]歌词');
  assert.equal(c.has('1001'), true);
  assert.equal(c.status().cached, 1);
  assert.equal(c.list().length, 1);
  assert.equal(c.findByFile(file).songId, '1001');
  assert.ok(fs.existsSync(path.join(musicDir, '周杰伦 - 晴天.lrc')));
  await c.flush();

  const c2 = mkCache(dataDir, musicDir);
  assert.equal(c2.has('1001'), true);
  assert.equal(c2.list()[0].file, file);

  c2.remove('1001');
  assert.equal(c2.has('1001'), false);
  assert.equal(fs.existsSync(path.join(musicDir, file)), false);
  await c2.flush();

  const c3 = mkCache(dataDir, musicDir);
  assert.equal(c3.has('1001'), false);
  assert.equal(c3.status().cached, 0);
});

test('cache: waitUntilCached 返回 cached / idle', async (t) => {
  const { dataDir, musicDir } = mkEnv(t);
  const c = mkCache(dataDir, musicDir);
  assert.equal(await c.waitUntilCached('none', 50), 'idle');

  // _download 成功落盘并登记 → waitUntilCached 等到 'cached'
  c._download = async (song) => {
    await new Promise((r) => setTimeout(r, 20));
    const file = 'A - B.mp3';
    fs.writeFileSync(path.join(musicDir, file), Buffer.alloc(4));
    c.registerFile(song, file);
  };
  c.autoCache({ songId: 's1', title: 'B', singer: 'A' });
  assert.equal(await c.waitUntilCached('s1', 1000), 'cached');
  assert.equal(c.has('s1'), true);
  await c.close();
});

test('cache: 下载失败计入 counters 并排期退避重试；解析失败不重试', async (t) => {
  const { dataDir, musicDir } = mkEnv(t);
  const c = mkCache(dataDir, musicDir);
  c._download = async () => { throw new Error('下载不完整（应 10 字节，实收 3 字节）'); };
  c.autoCache({ songId: 'f1', title: 'x', singer: 'y' });
  assert.ok(await waitUntil(() => c.status().downloadFailures === 1 && c.status().retriesScheduled === 1), '应记录 1 次失败并排期 1 次重试');
  const st = c.status();
  assert.equal(st.failedCount, 1);
  assert.match(st.recentFailed[0].reason, /下载不完整/);
  assert.equal(c._retryTimers.has('f1'), true);
  assert.equal(c._retryCount.get('f1'), 1);
  await c.close();
  assert.equal(c._retryTimers.size, 0);

  // 解析失败（无音源链接）不重试、不计重试次数
  const c2 = mkCache(dataDir, musicDir);
  c2._download = async () => { throw new Error('解析失败：无可用音源链接'); };
  c2.autoCache({ songId: 'f2', title: 'x', singer: 'y' });
  assert.ok(await waitUntil(() => c2.status().downloadFailures === 1), '应记录失败');
  await new Promise((r) => setTimeout(r, 30));
  const st2 = c2.status();
  assert.equal(st2.retriesScheduled, 0);
  assert.equal(c2._retryTimers.has('f2'), false);
  assert.match(st2.recentFailed.slice(-1)[0].reason, /解析失败/);
  await c2.close();
});

test('cache: _scheduleRetry 最多排期 3 次，超过不再计时', async (t) => {
  const { dataDir, musicDir } = mkEnv(t);
  const c = mkCache(dataDir, musicDir);
  const job = { songId: 'r1', title: 'x', singer: 'y' };
  const scheduled = () => c.status().retriesScheduled;
  for (let i = 0; i < 3; i++) {
    // 每次先清掉上一次的 timer（等价于 timer 已到点触发、再从队列里失败），验证次数上限本身
    const t = c._retryTimers.get('r1');
    if (t) { clearTimeout(t); c._retryTimers.delete('r1'); }
    c._scheduleRetry(job, '网络超时');
    assert.equal(scheduled(), i + 1);
  }
  assert.equal(c._retryTimers.has('r1'), true);
  assert.equal(c._retryCount.get('r1'), 3);
  // 同一 songId 已有 timer 时不重复排期
  c._scheduleRetry(job, '网络超时');
  assert.equal(scheduled(), 3);
  // 模拟 timer 触发后立即再次失败：超过 3 次上限后不再排期
  clearTimeout(c._retryTimers.get('r1'));
  c._retryTimers.delete('r1');
  c._scheduleRetry(job, '网络超时');
  assert.equal(scheduled(), 3);
  assert.equal(c._retryTimers.has('r1'), false);
  await c.close();
});
