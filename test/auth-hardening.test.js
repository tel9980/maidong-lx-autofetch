'use strict';
/**
 * 访问鉴权加固回归测试：
 * - safeEqual 常量时间比较（长度不同/非字符串/同值/异值）
 * - Authorization: Bearer 解析与 suppliedToken 优先级
 * - 登录失败限速器（纯函数：窗口内达上限即拒绝、成功清零、窗口过期恢复）
 * - handleLogin 未达上限正常、达到上限 429 + Retry-After（可注入 limiter 与时钟）
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const TOKEN = 'hardening-test-token-0123456789abcdef';
process.env.ACCESS_TOKEN = TOKEN;
const auth = require('../src/auth');

test('auth.safeEqual: 相同/不同/长度不同/非字符串', () => {
  assert.equal(auth.safeEqual(TOKEN, TOKEN), true);
  assert.equal(auth.safeEqual(TOKEN, 'x'.repeat(TOKEN.length)), false);
  assert.equal(auth.safeEqual(TOKEN, TOKEN.slice(0, -1)), false);
  assert.equal(auth.safeEqual(TOKEN, TOKEN + 'x'), false);
  assert.equal(auth.safeEqual('', ''), false);
  assert.equal(auth.safeEqual(null, TOKEN), false);
  assert.equal(auth.safeEqual(undefined, undefined), false);
  assert.equal(auth.safeEqual(123, '123'), false);
});

test('auth.bearerToken: 大小写、空白、非 Bearer', () => {
  const h = (authorization) => ({ headers: { authorization } });
  assert.equal(auth.bearerToken(h(`Bearer ${TOKEN}`)), TOKEN);
  assert.equal(auth.bearerToken(h(`bearer   ${TOKEN}  `)), TOKEN);
  assert.equal(auth.bearerToken(h(`BEARER ${TOKEN}`)), TOKEN);
  assert.equal(auth.bearerToken(h(`Basic ${TOKEN}`)), '');
  assert.equal(auth.bearerToken(h('Bearer')), '');
  assert.equal(auth.bearerToken(h('')), '');
  assert.equal(auth.bearerToken({ headers: {} }), '');
  assert.equal(auth.bearerToken(null), '');
});

test('auth: Authorization: Bearer 可作为 token，且优先级 query > header(含 Bearer) > cookie', () => {
  const req = { headers: { authorization: `Bearer B`, cookie: 'md_token=C' } };
  const url = new URL('http://x/?token=Q');
  assert.equal(auth.suppliedToken(req, url), 'Q');
  assert.equal(auth.suppliedToken(req, url, { preferQuery: false }), 'B');
  assert.equal(auth.suppliedToken({ headers: { authorization: `Bearer B` } }, new URL('http://x/')), 'B');
  // 老 X-Access-Token 头仍兼容，排在 Bearer 之后、cookie/query 之前
  const both = { headers: { authorization: 'Bearer B', 'x-access-token': 'X' } };
  assert.equal(auth.suppliedToken(both, new URL('http://x/')), 'B');
  const xOnly = { headers: { 'x-access-token': 'X' } };
  assert.equal(auth.suppliedToken(xOnly, new URL('http://x/')), 'X');
});

test('auth: 非回环请求用 Authorization: Bearer 通过 authorize，缺 token 401 文案含 Bearer 提示', () => {
  const req = { headers: { authorization: `Bearer ${TOKEN}` }, socket: { remoteAddress: '10.0.0.5' } };
  let wrote = false;
  const res = { writeHead() { wrote = true; }, end() {}, setHeader() {} };
  assert.equal(auth.authorize(req, res, new URL('http://x/api/v1/library')), true);
  assert.equal(wrote, false);

  const badReq = { headers: {}, socket: { remoteAddress: '10.0.0.5' } };
  let out = '';
  const badRes = {
    writeHead() {}, setHeader() {},
    end(body) { out = String(body || ''); },
  };
  assert.equal(auth.authorize(badReq, badRes, new URL('http://x/api/v1/library')), false);
  assert.match(out, /unauthorized/);
  assert.match(out, /Authorization: Bearer/);
});

test('auth.createLoginLimiter: 达上限后 blocked，成功清零，窗口过期恢复', () => {
  const lim = auth.createLoginLimiter({ maxFails: 3, windowMs: 60000 });
  const ip = '10.0.0.9';
  const t0 = 1000000;
  assert.equal(lim.check(ip, t0).blocked, false);
  assert.equal(lim.fail(ip, t0), 1);
  assert.equal(lim.fail(ip, t0 + 1), 2);
  assert.equal(lim.check(ip, t0 + 2).blocked, false);
  assert.equal(lim.fail(ip, t0 + 2), 3);
  const g = lim.check(ip, t0 + 1000);
  assert.equal(g.blocked, true);
  assert.equal(g.retryAfterSec, 59); // ceil((60000-1000)/1000)
  // 窗口过期后自动恢复
  assert.equal(lim.check(ip, t0 + 60000).blocked, false);
  assert.equal(lim.fail(ip, t0 + 60000), 1);
  // 成功清零
  lim.succeed(ip);
  assert.equal(lim.check(ip, t0 + 60001).blocked, false);
  assert.equal(lim.fail(ip, t0 + 60002), 1);
  // 其他 IP 互不影响
  assert.equal(lim.fail('10.0.0.10', t0 + 3), 1);
  assert.equal(lim.check('10.0.0.10', t0 + 4).blocked, false);
  // maxFails 下限保护：传 0/非法走默认值而不是立刻封禁
  const lim2 = auth.createLoginLimiter({ maxFails: 0 });
  assert.equal(lim2.maxFails, auth.LOGIN_MAX_FAILS);

  // size 会随过期清理缩小
  assert.equal(lim2.size, 0);
});

/** 构造一个假的 req/res 调 handleLogin（同步部分），异步读 body 用立即 resolve 的 readBody。 */
function callLogin({ method = 'POST', body = '', ip = '10.0.0.5', limiter, onLimit } = {}) {
  const headers = {};
  let status = 0;
  let out = '';
  let resolveDone;
  const done = new Promise((r) => { resolveDone = r; });
  const req = {
    method,
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    socket: { remoteAddress: ip },
  };
  const res = {
    writeHead(code, hdrs) { status = code; Object.assign(headers, hdrs || {}); },
    end(b) { out = b == null ? '' : String(b); resolveDone(); },
    setHeader() {},
  };
  const url = new URL('http://x/login');
  const handled = auth.handleLogin(req, res, url, () => Buffer.from(body), { limiter, onLimit });
  return { handled, done, get status() { return status; }, headers, get body() { return out; } };
}

test('auth.handleLogin: 达失败上限后 429 + Retry-After，正确 token 也被限速；onLimit 收到告警', async () => {
  const limiter = auth.createLoginLimiter({ maxFails: 2, windowMs: 60000 });
  const limits = [];
  const onLimit = (ip, retry) => limits.push([ip, retry]);

  // 正确 token 先登录成功（清零）
  const ok = callLogin({ body: `token=${TOKEN}`, limiter, onLimit });
  assert.equal(ok.handled, true);
  await ok.done;
  assert.equal(ok.status, 302);
  assert.equal(ok.headers.Location, '/tv');
  assert.equal(limits.length, 0);

  // 两次错误 → 401；达到上限瞬间触发一次 onLimit
  const b1 = callLogin({ body: 'token=wrong', limiter, onLimit });
  await b1.done;
  assert.equal(b1.status, 401);
  assert.equal(limits.length, 0);
  const b2 = callLogin({ body: 'token=wrong2', limiter, onLimit });
  await b2.done;
  assert.equal(b2.status, 401);
  assert.equal(limits.length, 1);
  assert.equal(limits[0][0], '10.0.0.5');

  // 第 3 次即使给正确 token 也被 429 + Retry-After
  const blocked = callLogin({ body: `token=${TOKEN}`, limiter, onLimit });
  await blocked.done;
  assert.equal(blocked.status, 429);
  const retry = Number(blocked.headers['Retry-After']);
  assert.ok(Number.isFinite(retry) && retry > 0 && retry <= 60, `Retry-After=${blocked.headers['Retry-After']}`);
  assert.match(blocked.body, /尝试次数过多/);
  assert.equal(limits.length, 2);
  assert.equal(limits[1][1], 60);

  // 不同 IP 不受影响
  const other = callLogin({ body: `token=${TOKEN}`, ip: '10.0.0.6', limiter, onLimit });
  await other.done;
  assert.equal(other.status, 302);
});
