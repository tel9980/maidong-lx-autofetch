'use strict';
/**
 * url-safety 单测：SSRF 信任边界的纯函数与行为断言。
 * 重点覆盖 isForbiddenIp 的 IPv4/IPv6 边界、assertPublicUrl 的协议/私网/元数据拦截，
 * 以及 safeRequestTarget 的「钉住已校验 IP」——后者是 DNS rebinding 修复的回归测试。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const dns = require('node:dns').promises;

const {
  assertPublicUrl, assertPublicUrlDetailed, safeRequestTarget,
  isForbiddenIp, MAX_REDIRECTS,
} = require('../src/url-safety');

// ---- isForbiddenIp：IPv4 边界 ----
test('isForbiddenIp: 私网/环回/链路本地/元数据/CGNAT/组播/保留段全部拦截', () => {
  const blocked = [
    '10.0.0.1', '10.255.255.255',
    '127.0.0.1', '127.255.255.255',
    '0.0.0.0', '0.1.2.3',
    '172.16.0.1', '172.31.255.255',
    '192.168.1.1',
    '169.254.169.254', '169.254.1.1',
    '100.64.0.1', '100.127.255.255', // CGNAT
    '192.0.0.1', '192.0.0.9',        // IETF protocol assignments
    '198.18.0.1', '198.19.255.255',  // benchmarking
    '224.0.0.1', '239.255.255.250', '240.0.0.1', '255.255.255.255',
    'not-an-ip', '',
  ];
  for (const ip of blocked) {
    assert.equal(isForbiddenIp(ip), true, `应拦截: ${ip}`);
  }
});

test('isForbiddenIp: 公网 IPv4 放行', () => {
  const allowed = ['1.1.1.1', '8.8.8.8', '93.184.216.34', '172.15.255.255', '172.32.0.1', '100.63.0.1', '100.128.0.1', '192.0.2.1', '198.51.100.1', '203.0.113.1'];
  for (const ip of allowed) {
    assert.equal(isForbiddenIp(ip), false, `应放行: ${ip}`);
  }
});

test('isForbiddenIp: IPv6 ULA/link-local/环回/组播/mapped 拦截，公网放行', () => {
  const blocked = [
    '::1', '::', '::ffff:0:0',
    'fc00::1', 'fd12:3456::1',       // ULA fc00::/7
    'fe80::1', 'febf::1',            // link-local fe80::/10
    'ff02::1',                       // multicast ff00::/8
    '::ffff:127.0.0.1', '::ffff:10.1.1.1', '::ffff:169.254.169.254',
  ];
  for (const ip of blocked) {
    assert.equal(isForbiddenIp(ip), true, `应拦截: ${ip}`);
  }
  const allowed = ['2001:4860:4860::8888', '2606:4700:4700::1111', '::ffff:8.8.8.8'];
  for (const ip of allowed) {
    assert.equal(isForbiddenIp(ip), false, `应放行: ${ip}`);
  }
});

// ---- assertPublicUrl：协议/字面量 IP ----
test('assertPublicUrl: 非法 URL 与非 http(s) 协议被拒', async () => {
  await assert.rejects(() => assertPublicUrl('not a url'), /URL 非法|不支持的 URL 协议/);
  await assert.rejects(() => assertPublicUrl('file:///etc/passwd'), /不支持的 URL 协议/);
  await assert.rejects(() => assertPublicUrl('ftp://example.com/x'), /不支持的 URL 协议/);
  await assert.rejects(() => assertPublicUrl('gopher://example.com'), /不支持的 URL 协议/);
});

test('assertPublicUrl: 字面量私网/元数据 IP 被拒，公网放行', async () => {
  await assert.rejects(() => assertPublicUrl('http://127.0.0.1/x'), /禁止访问/);
  await assert.rejects(() => assertPublicUrl('http://169.254.169.254/latest/meta-data'), /禁止访问|元数据/);
  await assert.rejects(() => assertPublicUrl('http://10.0.0.5/x'), /禁止访问/);
  await assert.rejects(() => assertPublicUrl('https://[::1]/x'), /禁止访问|元数据/);
  const u = await assertPublicUrl('https://8.8.8.8/dns-query');
  assert.equal(u.hostname, '8.8.8.8');
});

test('assertPublicUrl: allowPrivate=true 放开私网，但元数据与环回始终拦', async () => {
  const u = await assertPublicUrl('http://192.168.1.10:8080/x', { allowPrivate: true });
  assert.equal(u.hostname, '192.168.1.10');
  await assert.rejects(
    () => assertPublicUrl('http://169.254.169.254/x', { allowPrivate: true }),
    /元数据/,
  );
  await assert.rejects(
    () => assertPublicUrl('http://127.0.0.1/x', { allowPrivate: true }),
    /元数据|本地/,
  );
});

// ---- assertPublicUrl：域名解析路径（mock dns.lookup） ----
test('assertPublicUrl: 域名解析到私网 IP 被拒，解析到公网放行', async () => {
  const original = dns.lookup;
  try {
    dns.lookup = async () => [{ address: '10.1.2.3', family: 4 }];
    await assert.rejects(() => assertPublicUrl('http://internal.example.com/x'), /禁止访问/);

    dns.lookup = async () => [{ address: '93.184.216.34', family: 4 }];
    const u = await assertPublicUrl('http://example.com/x');
    assert.equal(u.hostname, 'example.com');

    dns.lookup = async () => [];
    await assert.rejects(() => assertPublicUrl('http://empty.example.com/x'), /无地址/);

    dns.lookup = async () => { throw new Error('ENOTFOUND'); };
    await assert.rejects(() => assertPublicUrl('http://bad.example.com/x'), /DNS 解析失败/);
  } finally {
    dns.lookup = original;
  }
});

// ---- assertPublicUrlDetailed：返回已校验地址 ----
test('assertPublicUrlDetailed: 返回 URL 与已校验的 addresses', async () => {
  const original = dns.lookup;
  try {
    dns.lookup = async () => [{ address: '1.1.1.1', family: 4 }, { address: '1.0.0.1', family: 4 }];
    const { url, addresses } = await assertPublicUrlDetailed('http://dns.example.com/x');
    assert.equal(url.hostname, 'dns.example.com');
    assert.deepEqual(addresses, ['1.1.1.1', '1.0.0.1']);
  } finally {
    dns.lookup = original;
  }
});

// ---- safeRequestTarget：DNS rebinding 回归测试 ----
test('safeRequestTarget: lookup 钉死已校验 IP，不再二次解析 DNS', async () => {
  const original = dns.lookup;
  let lookupCalls = 0;
  try {
    dns.lookup = async () => {
      lookupCalls++;
      return [{ address: '93.184.216.34', family: 4 }];
    };
    const { url, addresses, lookup } = await safeRequestTarget('http://example.com/x');
    assert.equal(url.hostname, 'example.com');
    assert.deepEqual(addresses, ['93.184.216.34']);
    assert.equal(lookupCalls, 1, '校验阶段只解析一次');

    // 模拟 http.request 调用 lookup：必须返回已校验的 IP，且不触发新的 DNS 解析
    await new Promise((resolve, reject) => {
      lookup('example.com', {}, (err, address, family) => {
        if (err) return reject(err);
        assert.equal(address, '93.184.216.34', '连接必须走已校验 IP');
        assert.equal(family, 4);
        resolve();
      });
    });
    assert.equal(lookupCalls, 1, '连接阶段不得再次调用 dns.lookup（否则可被 rebinding）');
  } finally {
    dns.lookup = original;
  }
});

test('safeRequestTarget: lookup 遵守 family 与 all 选项', async () => {
  const original = dns.lookup;
  try {
    dns.lookup = async () => [
      { address: '2001:4860:4860::8888', family: 6 },
      { address: '8.8.8.8', family: 4 },
    ];
    const { lookup } = await safeRequestTarget('http://dual.example.com/x');

    await new Promise((resolve, reject) => {
      lookup('dual.example.com', { family: 4 }, (err, address, family) => {
        if (err) return reject(err);
        assert.equal(address, '8.8.8.8');
        assert.equal(family, 4);
        resolve();
      });
    });

    await new Promise((resolve, reject) => {
      lookup('dual.example.com', { all: true }, (err, list) => {
        if (err) return reject(err);
        assert.equal(list.length, 2);
        assert.deepEqual(list.map((r) => r.address), ['2001:4860:4860::8888', '8.8.8.8']);
        resolve();
      });
    });
  } finally {
    dns.lookup = original;
  }
});

test('safeRequestTarget: 私网目标直接拒绝（不产生可用 lookup）', async () => {
  await assert.rejects(() => safeRequestTarget('http://10.0.0.1/x'), /禁止访问/);
});

test('MAX_REDIRECTS 为 5', () => {
  assert.equal(MAX_REDIRECTS, 5);
});
