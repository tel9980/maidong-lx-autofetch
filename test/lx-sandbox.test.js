'use strict';
/**
 * lx-sandbox 单测：沙箱加载契约、source 选择、音质降级、crypto/zlib 能力。
 * 用最小 LX 源脚本走真实 vm 沙箱，不依赖外部音源与网络。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { LxSandbox, httpRequest, EVENT_NAMES } = require('../src/lx-sandbox');

const VALID_SCRIPT = `
// @name 测试音源
// @description 单测用
// @version 9.9.9
// @author tester
lx.on('request', function(params) {
  return 'https://example.com/' + params.info.type + '.m4a';
});
lx.send('inited', {
  status: 1,
  sources: {
    test: { name: '测试源', type: 'music', actions: ['musicUrl'], qualitys: ['128k', '320k'] },
    other: { name: '另一个源', type: 'music', actions: ['musicUrl'] }
  }
});
`;

async function loadValid() {
  const sb = new LxSandbox();
  const result = await sb.load(VALID_SCRIPT);
  assert.equal(result.ok, true, `加载失败: ${result.error}`);
  return sb;
}

test('EVENT_NAMES 与lx-music-desktop 契约一致', () => {
  assert.deepEqual(EVENT_NAMES, { inited: 'inited', request: 'request', updateAlert: 'updateAlert' });
});

test('load: 有效脚本 → ok=true，解析 meta 与 sources', async () => {
  const sb = await loadValid();
  const info = sb.currentInfo();
  assert.equal(info.ready, true);
  assert.equal(info.name, '测试音源');
  assert.equal(info.version, '9.9.9');
  assert.equal(info.author, 'tester');
  assert.match(info.hash, /^[0-9a-f]{32}$/);
  assert.equal(info.sources.test.name, '测试源');
  assert.deepEqual(Array.from(info.sources.test.qualitys), ['128k', '320k']);
  assert.deepEqual(Array.from(info.sources.other.qualitys), ['128k', '320k'], '缺省 qualitys 补默认值');
});

test('load: 脚本抛异常 → ok=false 且带错误说明', async () => {
  const sb = new LxSandbox();
  const r = await sb.load('throw new Error("boom")');
  assert.equal(r.ok, false);
  assert.match(r.error, /脚本执行失败: boom/);
});

test('load: status=false → ok=false 带脚本 message', async () => {
  const sb = new LxSandbox();
  const r = await sb.load("lx.on('request',()=>{}); lx.send('inited',{status:false,message:'服务不可用'});");
  assert.equal(r.ok, false);
  assert.match(r.error, /服务不可用/);
});

test('load: sources 为空 → ok=false', async () => {
  const sb = new LxSandbox();
  const r = await sb.load("lx.on('request',()=>{}); lx.send('inited',{status:1,sources:{}});");
  assert.equal(r.ok, false);
  assert.match(r.error, /sources 为空/);
});

test('load: 未注册 request → ok=false', async () => {
  const sb = new LxSandbox();
  const r = await sb.load("lx.send('inited',{status:1,sources:{x:{name:'x'}}});");
  assert.equal(r.ok, false);
  assert.match(r.error, /未注册 request/);
});

test('pickSourceKey: 优先脚本声明的 source，否则第一个源', async () => {
  const sb = await loadValid();
  assert.equal(sb.pickSourceKey({ source: 'other' }), 'other');
  assert.equal(sb.pickSourceKey({ source: '不存在的源' }), 'test');
  assert.equal(sb.pickSourceKey({}), 'test');
});

test('resolveMusicUrl: 按 preferQuality → declared 顺序，先命中先返回', async () => {
  const sb = await loadValid();
  const tried = [];
  sb.requestHandler = async (params) => {
    tried.push(params.info.type);
    if (params.info.type === '320k') return 'https://example.com/320.m4a';
    return null;
  };
  const url = await sb.resolveMusicUrl({ source: 'test' }, '320k');
  assert.equal(url, 'https://example.com/320.m4a');
  assert.deepEqual(tried, ['320k']);
});

test('resolveMusicUrl: 质量降级尝试下一个，非 http(s) URL 不算命中', async () => {
  const sb = await loadValid();
  const tried = [];
  sb.requestHandler = async (params) => {
    tried.push(params.info.type);
    if (params.info.type === '128k') return 'ftp://example.com/x';
    return null;
  };
  const url = await sb.resolveMusicUrl({ source: 'test' }, '320k');
  assert.equal(url, null);
  assert.deepEqual(tried, ['320k', '128k']);
});

test('resolveMusicUrl: requestHandler 抛异常时降级不中断', async () => {
  const sb = await loadValid();
  let n = 0;
  sb.requestHandler = async () => {
    n++;
    if (n === 1) throw new Error('boom');
    return 'https://example.com/ok.m4a';
  };
  const url = await sb.resolveMusicUrl({ source: 'test' }, '320k');
  assert.equal(url, 'https://example.com/ok.m4a');
  assert.equal(n, 2);
});

test('resolveMusicUrl: 无 requestHandler → null', async () => {
  const sb = new LxSandbox();
  assert.equal(await sb.resolveMusicUrl({}), null);
});

test('沙箱内 crypto/zlib/buffer 能力可用且对齐 Node', async () => {
  const sb = new LxSandbox();
  const r = await sb.load(`
    var crypto = lx.utils.crypto, zlib = lx.utils.zlib, buffer = lx.utils.buffer;
    var md5ok = crypto.md5('abc') === '${require('crypto').createHash('md5').update('abc').digest('hex')}';
    var aesKey = '0123456789abcdef';
    var enc = crypto.aesEncrypt('hello', 'aes-128-cbc', aesKey, aesKey);
    var dec = crypto.aesDecrypt(enc, 'aes-128-cbc', aesKey, aesKey);
    var aesok = buffer.bufToString(dec) === 'hello';
    zlib.deflate(buffer.from('hello')).then(function(c){ zlib.inflate(c).then(function(d){
      lx.send('inited', { status: md5ok && aesok && buffer.bufToString(d) === 'hello' ? 1 : false,
        message: 'md5=' + md5ok + ' aes=' + aesok,
        sources: { test: { name: 't' } } });
    }); });
    lx.on('request', function() { return null; });
  `);
  assert.equal(r.ok, true, `沙箱 crypto/zlib 能力自检失败: ${r.error}`);
});

test('httpRequest: 非法 URL 与非 http(s) 协议回调 error', async () => {
  const call = (url) => new Promise((resolve) => httpRequest({ url }, (err) => resolve(err)));
  assert.match((await call('not-a-url')).message, /invalid url/);
  assert.match((await call('file:///etc/passwd')).message, /Unsupported URL/);
});
