'use strict';
/**
 * vendor-ktv-api 单测：MD5 实现（与 Node crypto 对齐）、demo URL 识别、JSON 容错解析、配置契约。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { md5, isDemoUrl, parseJsonBody, KtvApi, CONFIG } = require('../src/vendor-ktv-api');

test('md5: 与 Node crypto 一致（ASCII/中文/空串/长串）', () => {
  const inputs = ['', 'abc', 'hello world', '中文测试', 'a'.repeat(1000),
    'appid=d4ee&mac=a_b&time=123&ver=2&vn=4.1.3secret'];
  for (const s of inputs) {
    const expected = crypto.createHash('md5').update(s, 'utf8').digest('hex');
    assert.equal(md5(s), expected, `md5 不一致: ${s.slice(0, 30)}`);
  }
});

test('md5: 输出 32 位小写十六进制', () => {
  assert.match(md5('abc'), /^[0-9a-f]{32}$/);
});

test('isDemoUrl: wb66/demo 关键字', () => {
  assert.equal(isDemoUrl('http://x.com/wb66/123.ts'), true);
  assert.equal(isDemoUrl('http://x.com/DEMO/123.ts'), true);
  assert.equal(isDemoUrl('http://x.com/real/123.ts', '123'), false);
});

test('isDemoUrl: 裸 IPv4 主机', () => {
  assert.equal(isDemoUrl('http://154.222.26.244:656/722.ts'), true);
  assert.equal(isDemoUrl('https://1.2.3.4/song.m4a'), true);
  assert.equal(isDemoUrl('http://example.com/722.ts', '722'), false);
});

test('isDemoUrl: R2 demo bucket', () => {
  assert.equal(isDemoUrl('https://pub-abc123.r2.dev/ss/123.ts'), true);
  assert.equal(isDemoUrl('https://pub-abc123.r2.dev/music/123.ts'), false);
});

test('isDemoUrl: 文件名短数字与 musicno 不匹配', () => {
  assert.equal(isDemoUrl('http://x.com/722.ts', '7678785'), true);
  assert.equal(isDemoUrl('http://x.com/?id=722.ts', '7678785'), false);
  assert.equal(isDemoUrl('http://x.com/123456.ts?sign=abc', '999'), true);
  assert.equal(isDemoUrl('http://x.com/1234567.ts', '1234567'), false, '7 位数不匹配该规则');
  assert.equal(isDemoUrl('http://x.com/abc.ts', '7678785'), false);
});

test('parseJsonBody: 跳过 PHP Deprecated HTML 前缀', () => {
  const body = '<br><b>Deprecated</b>: something\n{"code":200,"data":"ok"}';
  assert.deepEqual(parseJsonBody(body), { code: 200, data: 'ok' });
});

test('parseJsonBody: 纯 JSON 与无 JSON 报错', () => {
  assert.deepEqual(parseJsonBody('{"a":1}'), { a: 1 });
  assert.throws(() => parseJsonBody('no json here'), /JSON object not found/);
});

test('CONFIG: 关键字段与线路契约', () => {
  assert.match(CONFIG.APP_ID, /^[0-9a-f]{32}$/);
  assert.match(CONFIG.APP_KEY, /^[0-9a-f]{32}$/);
  assert.match(CONFIG.SDK_KEY, /^[0-9a-f]{32}$/);
  assert.ok(Array.isArray(CONFIG.HOSTS) && CONFIG.HOSTS.length >= 1);
  assert.equal(CONFIG.HOSTS[0], 'http://mm.kk456.top', '主节点');
  assert.equal(CONFIG.HOST, CONFIG.HOSTS[0]);
  assert.equal(CONFIG.MWS, 'https://mws.cherryonline.cn');
});

test('KtvApi: 默认参数与 token 缓存', async () => {
  const api = new KtvApi();
  assert.match(api.mac, /^[0-9a-f]{16}$/);
  assert.match(api.sn, /^[0-9a-f]{16}$/);
  assert.equal(api.maxDeviceRetries, 3);
  assert.equal(api.token, '');

  api.tokens['http://h'] = 'cached-token';
  const token = await api.getToken('http://h');
  assert.equal(token, 'cached-token');
  assert.equal(api.token, 'cached-token');

  api.clearToken('http://h');
  assert.equal(api.tokens['http://h'], undefined);
  assert.equal(api.token, '');
});

test('KtvApi: regenerateDevice 换设备并清 token', () => {
  const api = new KtvApi({ mac: 'old', sn: 'oldsn' });
  api.tokens['http://h'] = 't';
  api.token = 't';
  api.regenerateDevice();
  assert.notEqual(api.mac, 'old');
  assert.deepEqual(api.tokens, {});
  assert.equal(api.token, '');
});

test('KtvApi: init 恒为 true（token 按请求获取，不提前绑定节点）', async () => {
  assert.equal(await new KtvApi().init(), true);
});
