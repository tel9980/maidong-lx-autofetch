'use strict';
/**
 * 客人限时邀请单测：HMAC token 签名/校验/过期/防篡改、白名单、cookie、authorize 分支。
 * 通过子进程注入 ACCESS_TOKEN 环境变量，因为 src/auth.js 在 require 时读取配置。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

test('guest token: 签发后可校验，到期后失效，篡改签名被拒', () => {
  const code = `
    const a = require('./src/auth');
    const t = a.signGuestToken(Date.now() + 60000, 'secret');
    const bad = t.slice(0, -1) + (t.endsWith('A') ? 'B' : 'A');
    console.log(JSON.stringify({
      valid: a.verifyGuestToken(t, Date.now(), 'secret'),
      expired: a.verifyGuestToken(t, Date.now() + 120000, 'secret'),
      tampered: a.verifyGuestToken(bad, Date.now(), 'secret'),
      wrongSecret: a.verifyGuestToken(t, Date.now(), 'other'),
      expiry: a.guestExpiry(t) > Date.now(),
      format: /^g\\.\\d{10,15}\\.[A-Za-z0-9_-]{22}$/.test(t),
    }));
  `;
  const r = spawnSync(process.execPath, ['-e', code], { cwd: process.cwd(), encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim());
  assert.deepEqual(out, { valid: true, expired: false, tampered: false, wrongSecret: false, expiry: true, format: true });
});

test('guest token: findGuestToken 只认有效 token，query/header/cookie 都能取', () => {
  const code = `
    const a = require('./src/auth');
    const t = a.signGuestToken(Date.now() + 60000, 'secret');
    const expired = a.signGuestToken(Date.now() - 1000, 'secret');
    process.env.GUEST_SECRET = 'secret';
    const url = new URL('http://x/?token=' + encodeURIComponent(t));
    const req = { headers: { cookie: 'md_guest=' + encodeURIComponent(t) } };
    const badReq = { headers: { cookie: 'md_guest=' + encodeURIComponent(expired) } };
    console.log(JSON.stringify({
      query: a.findGuestToken(req, url) === t,
      header: a.findGuestToken({ headers: { 'x-access-token': t } }, new URL('http://x/')) === t,
      cookie: a.findGuestToken(req, new URL('http://x/')) === t,
      expiredRejected: a.findGuestToken(badReq, new URL('http://x/')) === '',
    }));
  `;
  const r = spawnSync(process.execPath, ['-e', code], { cwd: process.cwd(), encoding: 'utf8', env: { ...process.env, GUEST_SECRET: 'secret' } });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout.trim()), { query: true, header: true, cookie: true, expiredRejected: true });
});

test('guest allowlist: 搜索/点歌放行，管理接口/流/删除一律拒绝', () => {
  const code = `
    const a = require('./src/auth');
    console.log(JSON.stringify({
      search: a.isGuestAllowed('/api/v1/search', 'GET'),
      queuePost: a.isGuestAllowed('/api/v1/queue', 'POST'),
      mobile: a.isGuestAllowed('/m'),
      lxImport: a.isGuestAllowed('/api/v1/lx/import', 'POST'),
      queueDelete: a.isGuestAllowed('/api/v1/queue/0', 'DELETE'),
      stream: a.isGuestAllowed('/stream', 'GET'),
      guestInvite: a.isGuestAllowed('/api/v1/guest/invite', 'POST'),
    }));
  `;
  const r = spawnSync(process.execPath, ['-e', code], { cwd: process.cwd(), encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout.trim()), {
    search: true, queuePost: true, mobile: true,
    lxImport: false, queueDelete: false, stream: false, guestInvite: false,
  });
});

test('guest cookie: HttpOnly + SameSite + Max-Age，Secure 视请求而定', () => {
  const code = `const a = require('./src/auth'); console.log(JSON.stringify({
    plain: a.buildGuestCookieValue('g.1.abc', false, 300),
    secure: a.buildGuestCookieValue('g.1.abc', true, 300),
  }));`;
  const r = spawnSync(process.execPath, ['-e', code], { cwd: process.cwd(), encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim());
  assert.match(out.plain, /^md_guest=g\.1\.abc; Path=\/; Max-Age=300; HttpOnly; SameSite=Lax$/);
  assert.match(out.secure, /; Secure$/);
});

test('authorize: 客人 token 访问白名单放行，访问管理接口 403，管理员 token 仍全通', () => {
  const code = `
    const a = require('./src/auth');
    function res() { return { headers: {}, writeHead(code, h) { this.status = code; this.h = h; }, end() { this.done = true; } }; }
    const guest = a.signGuestToken(Date.now() + 60000, 'secret');
    const mk = (path, method, token) => ({
      req: { method, headers: { 'x-access-token': token }, socket: { remoteAddress: '1.2.3.4' } },
      res: res(),
      url: new URL('http://x' + path),
    });
    const c1 = mk('/api/v1/search', 'GET', guest);
    const c2 = mk('/api/v1/lx/import', 'POST', guest);
    const c3 = mk('/api/v1/lx/import', 'POST', 'ADMIN');
    const c4 = mk('/api/v1/search', 'GET', 'garbage');
    console.log(JSON.stringify({
      guestSearch: a.authorize(c1.req, c1.res, c1.url),
      lxStatus: (a.authorize(c2.req, c2.res, c2.url), c2.res.status),
      guestLx: c2.req.mdRole,
      adminLx: a.authorize(c3.req, c3.res, c3.url),
      badStatus: (a.authorize(c4.req, c4.res, c4.url), c4.res.status),
    }));
  `;
  const r = spawnSync(process.execPath, ['-e', code], {
    cwd: process.cwd(), encoding: 'utf8',
    env: { ...process.env, ACCESS_TOKEN: 'ADMIN', GUEST_SECRET: 'secret' },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout.trim()), {
    guestSearch: true, guestLx: 'guest', lxStatus: 403, adminLx: true, badStatus: 401,
  });
});
