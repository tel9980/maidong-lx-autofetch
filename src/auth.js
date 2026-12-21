'use strict';
/**
 * 访问鉴权（从 server.js 抽出，行为与原内联实现保持一致）。
 *
 * - ACCESS_TOKEN 默认关闭；开启后所有 HTTP 入口都要带 token（回环地址豁免）。
 * - 兼容 ?token= / X-Access-Token 头 / md_token cookie 三种传法。
 * - 一次性登录页 /login：GET 出表单，POST 校验后写 HttpOnly cookie 并 302 到 /tv。
 * - 带 ?token= 访问页面入口时，写 cookie 并 302 到去掉 token 的干净 URL。
 * - 客人限时邀请：HMAC 签名的短期 token（g.<expiryMs>.<sig>），只允许搜索/点歌，
 *   走独立 md_guest cookie；敏感管理接口与管理 token 不可混用。
 */
const crypto = require('node:crypto');
const ACCESS_TOKEN = process.env.ACCESS_TOKEN || '';

const COOKIE_NAME = 'md_token';
const COOKIE_MAX_AGE_SECONDS = 2592000; // 30 天
const GUEST_COOKIE_NAME = 'md_guest';
const GUEST_SECRET = process.env.GUEST_SECRET || ACCESS_TOKEN; // 管理员轮换 token 后旧邀请自动失效
const GUEST_DEFAULT_MINUTES = 120;
const GUEST_MIN_MINUTES = 5;
const GUEST_MAX_MINUTES = 1440;

// 登录失败限速（per-IP）：窗口内失败达到上限即暂时拒绝，防止局域网/公网被慢慢试 token
const LOGIN_MAX_FAILS = 10;
const LOGIN_WINDOW_MS = 5 * 60 * 1000;

/**
 * 常量时间比较两个 token（长度不同直接判不等；长度相同走 timingSafeEqual）。
 * 用于替代 `supplied === ACCESS_TOKEN` / `!==`，避免比较耗时随前缀长度变化。
 */
function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const x = Buffer.from(a, 'utf8');
  const y = Buffer.from(b, 'utf8');
  if (x.length !== y.length) return false;
  return x.length > 0 && crypto.timingSafeEqual(x, y);
}

/** 从 Authorization: Bearer <token> 头取出 token（Prometheus/脚本客户端推荐方式，token 不进 URL）。 */
function bearerToken(req) {
  const raw = String((req && req.headers && req.headers.authorization) || '');
  const m = /^Bearer\s+(\S+)\s*$/i.exec(raw);
  return m ? m[1] : '';
}

/** 取请求来源 IP（用于登录失败计数）。 */
function clientIp(req) {
  return (req && req.socket && req.socket.remoteAddress) || 'unknown';
}

/**
 * 登录失败限速器（按 IP 计数，固定窗口）。
 * 单进程内存实现即可：限速目标是挡暴力尝试，不要求跨实例一致。
 */
function createLoginLimiter(options = {}) {
  const maxFails = Math.max(1, Number(options.maxFails) || LOGIN_MAX_FAILS);
  const windowMs = Math.max(1000, Number(options.windowMs) || LOGIN_WINDOW_MS);
  const maxEntries = Math.max(10, Number(options.maxEntries) || 1000);
  const buckets = new Map(); // ip -> { fails, resetAt }
  function prune(now) {
    for (const [ip, b] of buckets) if (b.resetAt <= now) buckets.delete(ip);
  }
  return {
    maxFails,
    windowMs,
    /** @returns {{ blocked: boolean, retryAfterSec: number }} */
    check(ip, now = Date.now()) {
      const b = buckets.get(ip);
      if (!b) return { blocked: false, retryAfterSec: 0 };
      if (b.resetAt <= now) { buckets.delete(ip); return { blocked: false, retryAfterSec: 0 }; }
      if (b.fails >= maxFails) return { blocked: true, retryAfterSec: Math.max(1, Math.ceil((b.resetAt - now) / 1000)) };
      return { blocked: false, retryAfterSec: 0 };
    },
    /** 记一次失败，返回当前窗口内的失败次数。 */
    fail(ip, now = Date.now()) {
      let b = buckets.get(ip);
      if (!b || b.resetAt <= now) {
        if (buckets.size >= maxEntries) prune(now);
        b = { fails: 0, resetAt: now + windowMs };
        buckets.set(ip, b);
      }
      b.fails += 1;
      return b.fails;
    },
    /** 登录成功：清掉该 IP 的失败计数。 */
    succeed(ip) { buckets.delete(ip); },
    reset() { buckets.clear(); },
    get size() { return buckets.size; },
  };
}

const loginLimiter = createLoginLimiter();

// 客人只读 + 点歌白名单；新增接口默认对客人关闭（白名单优于黑名单）。
const GUEST_API_ALLOW = new Set([
  'GET /api/v1/health',
  'GET /api/v1/search',
  'GET /api/v1/board',
  'GET /api/v1/board/songs',
  'GET /api/v1/lyric',
  'GET /api/v1/library',
  'GET /api/v1/queue',
  'POST /api/v1/queue',
  'POST /api/v1/queue/by-no',
]);

function isGuestAllowed(pathname, method = 'GET') {
  if (pathname === '/m' || pathname.startsWith('/m/')) return true;
  return GUEST_API_ALLOW.has(`${method} ${pathname}`);
}

/** 生成客人限时 token：g.<到期毫秒>.<HMAC-SHA256 前 16 字节的 base64url>。 */
function signGuestToken(expiryMs, secret = GUEST_SECRET) {
  const exp = Math.floor(Number(expiryMs));
  if (!Number.isFinite(exp) || exp <= 0) throw new Error('invalid expiry');
  const sig = crypto.createHmac('sha256', secret).update(`guest|${exp}`).digest('base64url').slice(0, 22);
  return `g.${exp}.${sig}`;
}

/** 校验客人 token：格式、未过期、签名常量时间比对。 */
function verifyGuestToken(token, now = Date.now(), secret = GUEST_SECRET) {
  if (typeof token !== 'string') return false;
  const m = /^g\.(\d{10,15})\.([A-Za-z0-9_-]{22})$/.exec(token);
  if (!m) return false;
  const exp = Number(m[1]);
  if (!Number.isFinite(exp) || exp <= now) return false;
  const expected = signGuestToken(exp, secret).split('.')[2];
  const a = Buffer.from(m[2]);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function guestExpiry(token) {
  const m = /^g\.(\d{10,15})\./.exec(String(token || ''));
  return m ? Number(m[1]) : 0;
}

/** 从 query / header / md_guest cookie 中找出一个有效客人 token。 */
function findGuestToken(req, url) {
  const candidates = [
    url.searchParams.get('token'),
    bearerToken(req),
    req.headers['x-access-token'],
    readGuestCookieToken(req),
  ];
  for (const t of candidates) {
    if (t && verifyGuestToken(t)) return t;
  }
  return '';
}

function buildGuestCookieValue(token, isSecure, maxAgeSeconds) {
  const age = Math.max(1, Math.floor(Number(maxAgeSeconds) || 1));
  return `${GUEST_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; Max-Age=${age}; HttpOnly; SameSite=Lax${isSecure ? '; Secure' : ''}`;
}

function readGuestCookieToken(req) {
  const raw = req.headers.cookie || '';
  const m = raw.match(/(?:^|;\s*)md_guest=([^;]+)/);
  try { return m ? decodeURIComponent(m[1]) : ''; } catch (_) { return ''; }
}

function isSecureRequest(req) {
  const forwarded = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  return /^https$/i.test(forwarded) || !!(req.socket && req.socket.encrypted);
}

function buildCookieValue(token, isSecure) {
  return `${COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; Max-Age=${COOKIE_MAX_AGE_SECONDS}; HttpOnly; SameSite=Lax${isSecure ? '; Secure' : ''}`;
}

function readCookieToken(req) {
  const raw = req.headers.cookie || '';
  const m = raw.match(/(?:^|;\s*)md_token=([^;]+)/);
  try { return m ? decodeURIComponent(m[1]) : ''; } catch (_) { return ''; }
}

/**
 * 取调用方提供的 token。全局鉴权：query > header > cookie（历史行为）；
 * LX 导入路径传 { preferQuery: false } 用 header > cookie > query。
 */
function suppliedToken(req, url, options = {}) {
  const qToken = url.searchParams.get('token');
  const headerToken = bearerToken(req) || req.headers['x-access-token'];
  const cookieToken = readCookieToken(req);
  return options.preferQuery === false
    ? (headerToken || cookieToken || qToken)
    : (qToken || headerToken || cookieToken);
}

function isLoopback(req) {
  const remote = (req.socket && req.socket.remoteAddress) || '';
  const isLocalAddr = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
  if (!isLocalAddr) return false;
  // host 网络 + 同机反代（nginx/caddy → 127.0.0.1:8080）时，remoteAddress 也是回环，
  // 但请求实际来自公网。只要带代理转发头就视为非直连，不豁免 token（fail-closed：
  // 攻击者伪造该头只会让自己也需要 token，不会放宽权限）。
  const headers = req.headers || {};
  const forwarded = headers['x-forwarded-for'] || headers['x-real-ip'] || headers['forwarded'];
  return !forwarded;
}

function loginHtml(error = '') {
  const msg = error ? `<p class="err">${error}</p>` : '';
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>麦动 KTV 登录</title>
<style>
  body{font-family:system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;background:#12141a;color:#e8eaf0;
       display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}
  .card{background:#1d2029;border:1px solid #2d3240;border-radius:12px;padding:32px;width:min(92vw,360px)}
  h1{font-size:20px;margin:0 0 8px} p{color:#9aa3b5;font-size:13px;margin:0 0 20px}
  input{width:100%;box-sizing:border-box;padding:10px 12px;border-radius:8px;border:1px solid #3a4050;
        background:#10121a;color:#e8eaf0;font-size:14px;margin-bottom:14px}
  button{width:100%;padding:10px;border:0;border-radius:8px;background:#4f8cff;color:#fff;font-size:14px;cursor:pointer}
  .err{color:#ff8080;margin:0 0 12px}
</style></head><body><div class="card">
<h1>麦动 KTV</h1><p>输入访问令牌后自动进入电视端，令牌只写入 HttpOnly cookie。</p>
${msg}
<form method="post" action="/login">
  <input type="password" name="token" placeholder="访问令牌" autocomplete="current-password" required autofocus>
  <button type="submit">登录</button>
</form></div></body></html>`;
}

/**
 * 处理 /login 路由。返回 true = 已写响应、调用方应直接 return；false = 未处理。
 * options: { limiter?: 登录限速器, onLimit?: (ip, retryAfterSec) => void }（onLimit 用于接告警）。
 */
function handleLogin(req, res, url, readBody, options = {}) {
  if (!ACCESS_TOKEN || url.pathname !== '/login') return false;
  const cookieValue = buildCookieValue(ACCESS_TOKEN, isSecureRequest(req));
  if (req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(loginHtml());
    return true;
  }
  if (req.method === 'POST') {
    const limiter = options.limiter || loginLimiter;
    const ip = clientIp(req);
    const gate = limiter.check(ip);
    if (gate.blocked) {
      res.writeHead(429, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Retry-After': String(gate.retryAfterSec),
      });
      res.end(loginHtml('尝试次数过多，请稍后再试'));
      if (typeof options.onLimit === 'function') {
        try { options.onLimit(ip, gate.retryAfterSec); } catch (_) { /* 告警失败不影响响应 */ }
      }
      return true;
    }
    Promise.resolve(readBody(req, 4096)).then((buf) => {
      const supplied = new URLSearchParams(buf.toString()).get('token') || '';
      if (!safeEqual(supplied, ACCESS_TOKEN)) {
        const fails = limiter.fail(ip);
        if (fails === limiter.maxFails && typeof options.onLimit === 'function') {
          try { options.onLimit(ip, Math.ceil(limiter.windowMs / 1000)); } catch (_) { /* ignore */ }
        }
        res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(loginHtml('令牌不正确，请重试'));
        return;
      }
      limiter.succeed(ip);
      res.writeHead(302, {
        'Location': '/tv',
        'Set-Cookie': cookieValue,
        'Cache-Control': 'no-store',
      });
      res.end();
    }).catch(() => {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('bad request');
    });
    return true;
  }
  return false;
}

/**
 * 全局鉴权。返回 true = 放行；false = 已写 401/302 响应、调用方应直接 return。
 */
function authorize(req, res, url) {
  req.mdRole = 'admin'; // 默认：未启用鉴权 / 回环 / 管理员；客人分支会改写为 guest
  if (!ACCESS_TOKEN) return true;
  const local = isLoopback(req);
  const qToken = url.searchParams.get('token');
  const supplied = suppliedToken(req, url);
  const isSecure = isSecureRequest(req);
  const cookieValue = buildCookieValue(ACCESS_TOKEN, isSecure);
  if (qToken && safeEqual(qToken, ACCESS_TOKEN)) {
    if (['/', '/tv', '/m'].includes(url.pathname)) {
      const clean = new URL(url.toString());
      clean.searchParams.delete('token');
      res.writeHead(302, {
        'Location': clean.pathname + (clean.search || ''),
        'Set-Cookie': cookieValue,
        'Cache-Control': 'no-store',
      });
      res.end();
      return false;
    }
    res.setHeader('Set-Cookie', cookieValue);
  }
  if (safeEqual(supplied, ACCESS_TOKEN)) return true;
  if (local) return true; // 回环请求已过 ?token= 洗白，跳过 guest 判定与 401

  // 客人限时 token：仅白名单接口放行；页面入口走 302 种 md_guest cookie（手机端零改动）。
  const guestToken = findGuestToken(req, url);
  if (guestToken) {
    req.mdRole = 'guest';
    if (qToken && safeEqual(qToken, guestToken) && ['/', '/tv', '/m'].includes(url.pathname)) {
      const clean = new URL(url.toString());
      clean.searchParams.delete('token');
      const remaining = Math.max(1, Math.floor((guestExpiry(guestToken) - Date.now()) / 1000));
      res.writeHead(302, {
        'Location': clean.pathname + (clean.search || ''),
        'Set-Cookie': buildGuestCookieValue(guestToken, isSecure, remaining),
        'Cache-Control': 'no-store',
      });
      res.end();
      return false;
    }
    if (!isGuestAllowed(url.pathname, req.method)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'guest_forbidden', hint: '客人仅可搜索与点歌' }));
      return false;
    }
    return true;
  }

  res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ error: 'unauthorized', hint: '加 ?token= 或 X-Access-Token / Authorization: Bearer 头' }));
  return false;
}

module.exports = {
  ACCESS_TOKEN, loginHtml, isSecureRequest, buildCookieValue, readCookieToken,
  suppliedToken, isLoopback, handleLogin, authorize,
  signGuestToken, verifyGuestToken, guestExpiry, findGuestToken,
  buildGuestCookieValue, readGuestCookieToken, isGuestAllowed,
  GUEST_DEFAULT_MINUTES, GUEST_MIN_MINUTES, GUEST_MAX_MINUTES,
  safeEqual, bearerToken, clientIp, createLoginLimiter, loginLimiter,
  LOGIN_MAX_FAILS, LOGIN_WINDOW_MS,
};
