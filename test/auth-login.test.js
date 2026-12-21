'use strict';
/**
 * 访问鉴权回归测试：一次性登录页（POST /login 换 cookie）与 ?token= 兼容跳转。
 * 说明：鉴权中间件对 127.0.0.1 回环豁免（健康检查 / 本机调试用），所以这里不测「无 token 401」，
 * 只测登录页流程与 302 清洗——这两者分别位于鉴权块之前和鉴权块内部，回环下同样生效。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');

const ROOT = path.resolve(__dirname, '..');
const TOKEN = 'login-test-token-0123456789abcdef';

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

test('auth: 登录页 POST 换 cookie，?token= 跳干净 URL', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'maidong-auth-'));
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
      LIVE_PROXY_SECRET: 'auth-test-secret-not-for-production',
      ACCESS_TOKEN: TOKEN,
      LIVE_SOURCE_URL: 'http://127.0.0.1:9/live.m3u',
      LX_SOURCE_URL: '',
      LX_REFRESH_HOURS: '0',
      BACKUP_ENABLED: '0',
      SLOW_LOG_MS: '0',
      ALERT_WEBHOOK: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => {
    try { child.kill('SIGTERM'); } catch (_) {}
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
  });

  const base = `http://127.0.0.1:${port}`;
  await waitFor(`${base}/api/v1/health`);

  // 1. GET /login 返回表单，且禁止缓存
  const page = await fetch(`${base}/login`);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('cache-control'), 'no-store');
  assert.match(await page.text(), /name="token"/);

  // 2. POST 错误 token → 401，不写 cookie
  const bad = await fetch(`${base}/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'token=wrong',
    redirect: 'manual',
  });
  assert.equal(bad.status, 401);
  assert.equal(bad.headers.get('set-cookie'), null);

  // 3. POST 正确 token → 302 到 /tv + HttpOnly cookie
  const good = await fetch(`${base}/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `token=${TOKEN}`,
    redirect: 'manual',
  });
  assert.equal(good.status, 302);
  assert.equal(good.headers.get('location'), '/tv');
  const cookie = good.headers.get('set-cookie') || '';
  assert.match(cookie, /md_token=/);
  assert.match(cookie, /HttpOnly/);

  // 4. 旧用法 ?token= 访问页面 → 302 到去掉 token 的干净 URL，其他 query 保留
  const legacy = await fetch(`${base}/tv?token=${TOKEN}&foo=bar`, { redirect: 'manual' });
  assert.equal(legacy.status, 302);
  assert.equal(legacy.headers.get('location'), '/tv?foo=bar');
  assert.match(legacy.headers.get('set-cookie') || '', /md_token=/);

  // 5. 错误的 ?token= 不写 cookie、不跳转
  const wrong = await fetch(`${base}/tv?token=wrong`, { redirect: 'manual' });
  assert.equal(wrong.headers.get('set-cookie'), null);
  assert.notEqual(wrong.status, 302);

  // 6. /login 失败限速：连续 10 次错误后第 11 次被 429，即使这次给对了 token
  for (let i = 0; i < 10; i++) {
    const r = await fetch(`${base}/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'token=wrong',
      redirect: 'manual',
    });
    assert.equal(r.status, 401, `第 ${i + 1} 次错误应为 401`);
  }
  const limited = await fetch(`${base}/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `token=${TOKEN}`,
    redirect: 'manual',
  });
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('retry-after')) > 0);
  assert.equal(limited.headers.get('set-cookie'), null);
});
