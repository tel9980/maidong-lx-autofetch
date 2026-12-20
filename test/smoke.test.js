'use strict';
/**
 * 端到端冒烟测试：真实起一个 server.js 子进程（临时 DATA_DIR / MUSIC_DIR，不连外网），
 * 走一遍 health / ready / library / library/ts / live/channels / metrics / Prometheus。
 * 目的是保证「服务能启动、核心接口不 5xx、响应结构稳定」，纯函数单测覆盖不到这些。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');

const ROOT = path.resolve(__dirname, '..');

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

async function waitFor(url, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok || res.status === 503) return res;
      lastErr = new Error('HTTP ' + res.status);
    } catch (e) {
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw lastErr || new Error('server 未就绪');
}

test('smoke: 服务能启动，核心接口正常', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'maidong-smoke-'));
  const dataDir = path.join(tmp, 'data');
  const musicDir = path.join(tmp, 'music');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(musicDir, { recursive: true });

  const port = await freePort();
  const discoveryPort = await freePort();
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      DISCOVERY_PORT: String(discoveryPort),
      DATA_DIR: dataDir,
      MUSIC_DIR: musicDir,
      HLS_DIR: path.join(dataDir, 'hls'),
      // 启动密钥必填（P0-2）；测试给一个固定随机串即可
      LIVE_PROXY_SECRET: 'smoke-test-secret-not-for-production',
      // 不连外网：直播源指向一个必然拒绝的本地端口，LX 远程音源不配置
      LIVE_SOURCE_URL: 'http://127.0.0.1:9/live.m3u',
      LX_SOURCE_URL: '',
      LX_REFRESH_HOURS: '0',
      BACKUP_ENABLED: '0',
      SLOW_LOG_MS: '0',
      ALERT_WEBHOOK: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d; });
  child.stderr.on('data', (d) => { logs += d; });
  t.after(() => {
    try { child.kill('SIGTERM'); } catch (_) {}
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
  });

  const base = `http://127.0.0.1:${port}`;
  const healthRes = await waitFor(`${base}/api/v1/health`);
  const health = await healthRes.json();
  assert.equal(health.app, 'maidong-ktv-server');
  assert.ok(health.version, 'health 应带 version');
  assert.ok(health.checks && health.checks.disk && health.checks.ffmpeg && health.checks.lx,
    'health 应带 checks（disk/ffmpeg/lx/kw）');
  assert.equal(typeof health.checks.disk.freeMB, 'number');

  const liveRes = await fetch(`${base}/api/v1/health/live`);
  assert.equal(liveRes.status, 200);
  const live = await liveRes.json();
  assert.equal(typeof live.ok, 'boolean', 'health/live.ok 应为布尔值（不假定恒 true）');
  assert.equal(live.ok, false, '无直播源时 ok 应为 false');

  const importNoToken = await fetch(`${base}/api/v1/lx/import`, {
    method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: 'x'.repeat(64),
  });
  assert.ok([401, 503].includes(importNoToken.status), '无 token 导入应返回 401/503');

  const readyRes = await fetch(`${base}/api/v1/health/ready`);
  assert.ok(readyRes.status === 200 || readyRes.status === 503, 'ready 只应返回 200/503');
  const ready = await readyRes.json();
  assert.ok(ready.checks, 'ready 应带 checks');

  const libRes = await fetch(`${base}/api/v1/library`);
  assert.equal(libRes.status, 200);
  const lib = await libRes.json();
  assert.ok(Array.isArray(lib.songs), 'library.songs 应为数组');

  // 手机端 /m 页面来自上游固定 commit（本仓库不补丁），冒烟测试守住服务端路由不断裂
  const mobileRes = await fetch(`${base}/m`);
  assert.equal(mobileRes.status, 200, 'GET /m 应返回 200（手机端页面来自上游固定 commit）');
  assert.match(await mobileRes.text(), /麦动KTV/, '/m 应返回手机端点歌页');

  const tsRes = await fetch(`${base}/api/v1/library/ts`);
  assert.equal(tsRes.status, 200);
  const ts = await tsRes.json();
  assert.ok(Array.isArray(ts.songs) && typeof ts.total === 'number', 'library/ts 应返回 songs/total');

  const liveChRes = await fetch(`${base}/api/v1/live/channels`);
  assert.equal(liveChRes.status, 200);
  const liveCh = await liveChRes.json();
  assert.ok(Array.isArray(liveCh.channels), 'live/channels.channels 应为数组');

  const metricsRes = await fetch(`${base}/api/v1/metrics`);
  assert.equal(metricsRes.status, 200);
  const metrics = await metricsRes.json();
  assert.ok(metrics.downloads && metrics.songCache, 'metrics 应含 downloads/songCache');

  const promRes = await fetch(`${base}/metrics`);
  assert.equal(promRes.status, 200);
  const prom = await promRes.text();
  assert.match(prom, /maidong_requests_total \d+/);
  assert.match(prom, /maidong_download_active \d+/);

  // 未知 API 应是 404 而不是 5xx
  const notFound = await fetch(`${base}/api/v1/does-not-exist`);
  assert.equal(notFound.status, 404);
});
