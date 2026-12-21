'use strict';
/**
 * BulkDownloader 启停控制单测（不触网、不下载）：
 * - start() 前置校验：无目录 / 已在运行 / mv 模式无反盗版记录
 * - range / scan / mv 三种模式的 total、from、to、phase
 * - stop() 置 stopping 并中止在途 AbortController；未运行时返回错误
 * - 重启后 _loadState 把 running/stopRequested/current 复位（断点续跑靠 done 等计数）
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { BulkDownloader } = require('../src/bulk');

function makeEnv(t, catalogCount = 3) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'md-bulkctl-'));
  const dataDir = path.join(root, 'data');
  const bulkDir = path.join(root, 'mv');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(bulkDir, { recursive: true });
  if (catalogCount > 0) {
    const lines = [];
    for (let i = 1; i <= catalogCount; i++) {
      lines.push(JSON.stringify({ file: `${1000 + i}.ls`, no: String(1000 + i), title: `歌${i}`, singer: `歌手${i}` }));
    }
    fs.writeFileSync(path.join(dataDir, 'bulk-catalog.json'), lines.join('\n') + '\n');
  }
  const dl = new BulkDownloader(dataDir, bulkDir);
  // 不真正启动下载 worker：记录调用次数并返回永不结束的 Promise（模拟后台运行中）
  dl._runCalls = 0;
  dl._run = () => { dl._runCalls += 1; return new Promise(() => {}); };
  t.after(() => {
    if (dl._stopTimer) clearTimeout(dl._stopTimer);
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, dataDir, bulkDir, dl };
}

test('bulk.start: 无目录、未运行 stop、mv 无记录时返回明确错误', (t) => {
  const empty = makeEnv(t, 0);
  const r1 = empty.dl.start();
  assert.equal(r1.ok, false);
  assert.match(r1.error, /尚未导入 muse\.db 曲库/);
  assert.equal(empty.dl.status().running, false);
  assert.equal(empty.dl._runCalls, 0);

  const s0 = empty.dl.stop();
  assert.equal(s0.ok, false);
  assert.match(s0.error, /没有进行中的批量下载/);

  const env = makeEnv(t, 2);
  const r2 = env.dl.start({ mode: 'mv' });
  assert.equal(r2.ok, false);
  assert.match(r2.error, /反盗版编号记录为空/);
  assert.equal(env.dl.state.running, false);
});

test('bulk.start: range 模式按 from/to/limit 计算，重复 start 被拒', (t) => {
  const env = makeEnv(t, 3);
  const r = env.dl.start({ from: 2, to: 3 });
  assert.equal(r.ok, true);
  assert.equal(r.mode, 'range');
  assert.equal(r.total, 2);
  assert.equal(r.from, 2);
  assert.equal(r.to, 3);
  assert.equal(env.dl._runCalls, 1);
  assert.equal(env.dl.status().running, true);
  assert.equal(env.dl.status().stopping, false);
  assert.equal(env.dl.status().total, 2);
  assert.ok(fs.existsSync(path.join(env.bulkDir)));

  const again = env.dl.start();
  assert.equal(again.ok, false);
  assert.match(again.error, /已在进行中/);
  assert.equal(env.dl._runCalls, 1);

  const state = JSON.parse(fs.readFileSync(env.dl.statePath, 'utf8'));
  assert.equal(state.running, true);
  assert.equal(state.total, 2);
  assert.equal(state.from, 2);
  assert.equal(state.to, 3);
  assert.equal(state.mode, 'range');

  // limit 模式：不给 to 时只下前 limit 首
  env.dl.state.running = false;
  const r2 = env.dl.start({ limit: 2 });
  assert.equal(r2.ok, true);
  assert.equal(r2.total, 2);
  assert.equal(r2.from, 1);
  assert.equal(r2.to, 2);
});

test('bulk.start: scan 覆盖全库且 phase=scan；mv 只处理反盗版记录', (t) => {
  const env = makeEnv(t, 3);
  const scan = env.dl.start({ mode: 'scan', from: 2, to: 2 });
  assert.equal(scan.ok, true);
  assert.equal(scan.mode, 'scan');
  assert.equal(scan.total, 3);
  assert.equal(scan.from, 1);
  assert.equal(scan.to, 3);
  assert.equal(env.dl.status().phase, 'scan');
  assert.equal(env.dl.status().scanTotal, 3);

  env.dl.state.running = false;
  env.dl._recordAntipiracy(env.dl.entryByNo('1002'), '测试原因');
  const mv = env.dl.start({ mode: 'mv' });
  assert.equal(mv.ok, true);
  assert.equal(mv.mode, 'mv');
  assert.equal(mv.total, env.dl.antipiracyCount());
  assert.equal(mv.total, 1);
  assert.equal(env.dl.status().phase, 'download');
});

test('bulk.stop: 置 stopping、abort 在途 AbortController，再次 start 仍被拒', (t) => {
  const env = makeEnv(t, 2);
  env.dl.start({ limit: 2 });
  let aborted = false;
  env.dl._abort = { abort() { aborted = true; } };
  const r = env.dl.stop();
  assert.equal(r.ok, true);
  assert.equal(env.dl.state.stopRequested, true);
  assert.equal(env.dl.status().stopping, true);
  assert.equal(aborted, true);
  assert.ok(env.dl._stopTimer, '应设置 45s 看门狗兜底');
  assert.equal(env.dl.start().ok, false, 'stopping 期间 running 仍为 true，重复 start 被拒');
  clearTimeout(env.dl._stopTimer);
  env.dl._stopTimer = null;
});

test('bulk._loadState: 重启后 running/stopRequested/current 复位，进度计数保留', (t) => {
  const env = makeEnv(t, 2);
  // 模拟上一个进程在运行中写入的状态
  fs.writeFileSync(env.dl.statePath, JSON.stringify({
    running: true, stopRequested: true, current: '歌手1 - 歌1',
    total: 2, done: 1, failed: 0, mode: 'range', from: 1, to: 2,
  }));
  const dl2 = new BulkDownloader(env.dataDir, env.bulkDir);
  assert.equal(dl2.state.running, false);
  assert.equal(dl2.state.stopRequested, false);
  assert.equal(dl2.state.current, '');
  assert.equal(dl2.state.total, 2);
  assert.equal(dl2.state.done, 1);
  assert.equal(dl2.status().running, false);
  assert.equal(dl2.status().stopping, false);
});
