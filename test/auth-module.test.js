'use strict';
/**
 * src/auth.js 纯函数回归测试：cookie 生成/解析、token 取值优先级、回环判定、登录页表单。
 * HTTP 层的登录流程由 test/auth-login.test.js 覆盖。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const auth = require('../src/auth');

test('auth: cookie 在无 HTTPS 时不带 Secure，在 HTTPS 时带 Secure', () => {
  assert.equal(
    auth.buildCookieValue('tok en', false),
    'md_token=tok%20en; Path=/; Max-Age=2592000; HttpOnly; SameSite=Lax',
  );
  assert.match(auth.buildCookieValue('t', true), /; Secure$/);
});

test('auth: isSecureRequest 认 X-Forwarded-Proto 和 socket.encrypted', () => {
  assert.equal(auth.isSecureRequest({ headers: {}, socket: {} }), false);
  assert.equal(auth.isSecureRequest({ headers: { 'x-forwarded-proto': 'https, http' }, socket: {} }), true);
  assert.equal(auth.isSecureRequest({ headers: {}, socket: { encrypted: true } }), true);
});

test('auth: readCookieToken 解析并解码 md_token', () => {
  assert.equal(auth.readCookieToken({ headers: { cookie: 'a=1; md_token=tok%20en; b=2' } }), 'tok en');
  assert.equal(auth.readCookieToken({ headers: {} }), '');
  assert.equal(auth.readCookieToken({ headers: { cookie: 'md_token=%ZZ' } }), '');
});

test('auth: suppliedToken 全局与 LX 导入的优先级不同', () => {
  const req = { headers: { 'x-access-token': 'H', cookie: 'md_token=C' } };
  const url = new URL('http://x/?token=Q');
  assert.equal(auth.suppliedToken(req, url), 'Q');                            // query > header > cookie
  assert.equal(auth.suppliedToken(req, url, { preferQuery: false }), 'H');    // header > cookie > query
  assert.equal(auth.suppliedToken({ headers: { cookie: 'md_token=C' } }, url, { preferQuery: false }), 'C');
});

test('auth: isLoopback 只认本机回环地址', () => {
  assert.equal(auth.isLoopback({ socket: { remoteAddress: '127.0.0.1' } }), true);
  assert.equal(auth.isLoopback({ socket: { remoteAddress: '::ffff:127.0.0.1' } }), true);
  assert.equal(auth.isLoopback({ socket: { remoteAddress: '192.168.1.10' } }), false);
});

test('auth: 回环地址带代理转发头时不豁免（同机反代绕过防护）', () => {
  const base = { socket: { remoteAddress: '127.0.0.1' } };
  assert.equal(auth.isLoopback({ ...base, headers: { 'x-forwarded-for': '203.0.113.9' } }), false);
  assert.equal(auth.isLoopback({ ...base, headers: { 'x-real-ip': '203.0.113.9' } }), false);
  assert.equal(auth.isLoopback({ ...base, headers: { forwarded: 'for=203.0.113.9' } }), false);
  // 直连（无转发头）仍豁免，局域网设备照样免 token。
  assert.equal(auth.isLoopback({ ...base, headers: {} }), true);
});

test('auth: loginHtml 含表单与错误信息', () => {
  assert.match(auth.loginHtml(), /<form method="post" action="\/login">/);
  assert.match(auth.loginHtml('<b>x</b>'), /<p class="err"><b>x<\/b><\/p>/);
});
