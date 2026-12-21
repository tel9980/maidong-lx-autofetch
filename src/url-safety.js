'use strict';
/**
 * URL 安全校验：直播反代 / 音源自拉 / 曲库下载都要防 SSRF。
 * 默认禁私网、环回、链路本地、IPv6 ULA/link-local 与云元数据地址；
 * 只有显式设置 LIVE_ALLOW_PRIVATE_HOSTS=true 才放开私网（仍禁 169.254.169.254）。
 */
const net = require('net');
const dns = require('dns').promises;

const METADATA_HOST = '169.254.169.254';
const MAX_REDIRECTS = 5;

function envFlag(name, fallback) {
  const v = process.env[name];
  if (v == null || v === '') return fallback;
  return /^(1|true|yes|on)$/i.test(String(v));
}

function ipVersion(ip) {
  const v = net.isIP(ip);
  return v === 4 ? 4 : v === 6 ? 6 : 0;
}

/** 判定单个 IP 是否可访问（false = 需要拦截）。 */
function isForbiddenIp(ip) {
  const version = ipVersion(ip);
  if (!version) return true;
  if (ip === METADATA_HOST || ip.toLowerCase() === '::ffff:169.254.169.254') return true;
  if (version === 4) {
    const parts = ip.split('.').map(Number);
    if (parts[0] === 10 || parts[0] === 127 || parts[0] === 0) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true; // CGNAT
    if (parts[0] === 192 && parts[1] === 0 && parts[2] === 0) return true; // IETF protocol assignments
    if (parts[0] === 198 && (parts[1] === 18 || parts[1] === 19)) return true; // benchmarking
    if (parts[0] === 224 && parts[1] >= 0) return true; // multicast (224/4)
    if (parts[0] >= 224) return true; // 224-255 multicast/reserved
    return false;
  }
  // IPv6：ULA fc00::/7、link-local fe80::/10、环回 ::1、未指定 ::、IPv4-mapped
  const lower = ip.toLowerCase();
  if (lower === '::1' || lower === '::' || lower === '::ffff:0:0') return true;
  const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isForbiddenIp(mapped[1]);
  const first = parseInt(lower.split(':')[0] || '0', 16);
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10
  if ((first & 0xff00) === 0xff00) return true; // multicast ff00::/8
  return false;
}

/**
 * 断言 URL 可安全访问，返回 { url, addresses }（addresses = 已校验过的 IP）。
 * allowPrivate=true 时只放开私网（给内网直播源），169.254.169.254 元数据地址始终拦截。
 */
async function assertPublicUrlDetailed(urlStr, { allowPrivate = false } = {}) {
  let u;
  try { u = new URL(String(urlStr)); } catch (_) { throw new Error('URL 非法'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('不支持的 URL 协议: ' + u.protocol);
  const host = u.hostname.replace(/^\[|\]$/g, '');
  let addresses = [];
  if (net.isIP(host)) {
    addresses = [host];
    // allowPrivate=true 时私网 IP 仍可访问；元数据地址始终拦截（见下方）
    if (!allowPrivate && isForbiddenIp(host)) throw new Error('禁止访问私网/环回/链路本地地址: ' + host);
  } else {
    try {
      const result = await dns.lookup(host, { all: true, verbatim: true });
      addresses = result.map((r) => r.address);
    } catch (e) {
      throw new Error('DNS 解析失败: ' + e.message);
    }
    if (!addresses.length) throw new Error('DNS 解析失败: 无地址');
  }
  // 元数据地址 + 回环地址任何时候都拦（即使 allowPrivate=true）
  if (addresses.some(isMetadataOrLoopback)) throw new Error('禁止访问云元数据或本地地址');
  if (!allowPrivate && addresses.some((ip) => isForbiddenIp(ip))) {
    throw new Error('禁止访问私网/环回/链路本地地址: ' + host);
  }
  return { url: u, addresses };
}

/** 兼容旧调用：只返回 URL。 */
async function assertPublicUrl(urlStr, opts = {}) {
  return (await assertPublicUrlDetailed(urlStr, opts)).url;
}

/**
 * 校验 URL 并生成「钉死已校验 IP」的 lookup 回调，供 http(s).request 使用。
 *
 * 为什么需要：assertPublicUrl 用 dns.lookup 解析并校验 IP，但 lib.request({ hostname })
 * 会再解析一次 DNS。两次解析之间域名可重绑定到私网 IP，校验就白做了（DNS rebinding）。
 * 把校验得到的地址通过 lookup 回调固定下来，连接阶段不再二次解析，堵住这个 TOCTOU 窗口。
 * hostname 仍保留原域名，HTTPS 的 SNI / Host 头因此不受影响。
 */
async function safeRequestTarget(urlStr, opts = {}) {
  const { url, addresses } = await assertPublicUrlDetailed(urlStr, opts);
  const addrs = addresses.slice();
  const lookup = (hostname, options, callback) => {
    const all = !!(options && options.all);
    let chosen = addrs;
    if (options && options.family) {
      const matched = addrs.filter((a) => net.isIP(a) === options.family);
      if (matched.length) chosen = matched;
    }
    if (!chosen.length) return callback(new Error('无已校验的 IP 地址'));
    if (all) {
      return callback(null, chosen.map((a) => ({ address: a, family: net.isIP(a) })));
    }
    return callback(null, chosen[0], net.isIP(chosen[0]));
  };
  return { url, addresses: addrs, lookup };
}

function isLoopbackOrPrivateV4(ip) {
  const parts = ip.split('.').map(Number);
  return parts[0] === 10 || parts[0] === 127 || parts[0] === 0 ||
    (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) ||
    (parts[0] === 192 && parts[1] === 168) ||
    (parts[0] === 169 && parts[1] === 254);
}

function isMetadataOrLoopback(ip) {
  if (ip === METADATA_HOST || ip.toLowerCase() === '::ffff:169.254.169.254' ||
      ip.toLowerCase() === '::1' || ip.toLowerCase() === '::') return true;
  if (ipVersion(ip) !== 4) return false;
  const parts = ip.split('.').map(Number);
  return parts[0] === 127 || parts[0] === 0;
}

/**
 * 跟随重定向的通用 fetch：每跳校验协议与公网地址，跳数上限 5。
 * 用 http/https 模块而非 global fetch，避免上层重复实现 SSRF 校验。
 */
function fetchWithSafeRedirects(urlStr, opts = {}) {
  const http = require('http');
  const https = require('https');
  const {
    timeout = 30000, maxBytes = 8 * 1024 * 1024, headers = {},
    allowPrivate = false, maxRedirects = MAX_REDIRECTS, method = 'GET', body = null,
  } = opts;
  return new Promise((resolve, reject) => {
    let current = String(urlStr);
    let hops = 0;
    let activeReq = null;
    const next = async () => {
      let u, lookup;
      try {
        ({ url: u, lookup } = await safeRequestTarget(current, { allowPrivate }));
      } catch (e) { return reject(e); }
      const lib = u.protocol === 'https:' ? https : http;
      const req = lib.request({
        hostname: u.hostname, port: u.port || undefined,
        lookup, // 钉死已校验的 IP，杜绝校验与连接之间的 DNS rebinding
        path: u.pathname + u.search, method,
        headers: { 'User-Agent': 'MaidongKTV/1.0', ...headers },
        timeout,
      }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          if (hops >= maxRedirects) return reject(new Error('重定向次数过多'));
          hops += 1;
          try { current = new URL(res.headers.location, u).toString(); } catch (_) { return reject(new Error('bad redirect')); }
          return next();
        }
        const chunks = [];
        let size = 0;
        let tooBig = false;
        res.on('data', (c) => {
          size += c.length;
          if (size > maxBytes) { tooBig = true; activeReq.destroy(new Error('响应超过大小上限')); return; }
          chunks.push(c);
        });
        res.on('end', () => {
          if (tooBig) return reject(new Error('响应超过大小上限'));
          resolve({ statusCode: res.statusCode, headers: res.headers, buffer: Buffer.concat(chunks), url: u.toString() });
        });
        res.on('error', reject);
      });
      activeReq = req;
      req.on('timeout', () => req.destroy(new Error('请求超时')));
      req.on('error', reject);
      if (body) req.write(body);
      req.end();
    };
    next();
  });
}

module.exports = {
  assertPublicUrl, assertPublicUrlDetailed, safeRequestTarget,
  fetchWithSafeRedirects, isForbiddenIp, MAX_REDIRECTS,
};
