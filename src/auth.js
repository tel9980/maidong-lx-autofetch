'use strict';
/**
 * 访问鉴权（从 server.js 抽出，行为与原内联实现保持一致）。
 *
 * - ACCESS_TOKEN 默认关闭；开启后所有 HTTP 入口都要带 token（回环地址豁免）。
 * - 兼容 ?token= / X-Access-Token 头 / md_token cookie 三种传法。
 * - 一次性登录页 /login：GET 出表单，POST 校验后写 HttpOnly cookie 并 302 到 /tv。
 * - 带 ?token= 访问页面入口时，写 cookie 并 302 到去掉 token 的干净 URL。
 */
const ACCESS_TOKEN = process.env.ACCESS_TOKEN || '';

const COOKIE_NAME = 'md_token';
const COOKIE_MAX_AGE_SECONDS = 2592000; // 30 天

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
  const headerToken = req.headers['x-access-token'];
  const cookieToken = readCookieToken(req);
  return options.preferQuery === false
    ? (headerToken || cookieToken || qToken)
    : (qToken || headerToken || cookieToken);
}

function isLoopback(req) {
  const remote = req.socket.remoteAddress || '';
  return remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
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
 */
function handleLogin(req, res, url, readBody) {
  if (!ACCESS_TOKEN || url.pathname !== '/login') return false;
  const cookieValue = buildCookieValue(ACCESS_TOKEN, isSecureRequest(req));
  if (req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(loginHtml());
    return true;
  }
  if (req.method === 'POST') {
    Promise.resolve(readBody(req, 4096)).then((buf) => {
      const supplied = new URLSearchParams(buf.toString()).get('token') || '';
      if (supplied !== ACCESS_TOKEN) {
        res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(loginHtml('令牌不正确，请重试'));
        return;
      }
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
  if (!ACCESS_TOKEN) return true;
  const local = isLoopback(req);
  const qToken = url.searchParams.get('token');
  const supplied = suppliedToken(req, url);
  const cookieValue = buildCookieValue(ACCESS_TOKEN, isSecureRequest(req));
  if (qToken && qToken === ACCESS_TOKEN) {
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
  if (!local && supplied !== ACCESS_TOKEN) {
    res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'unauthorized', hint: '加 ?token= 或 X-Access-Token 头' }));
    return false;
  }
  return true;
}

module.exports = {
  ACCESS_TOKEN, loginHtml, isSecureRequest, buildCookieValue, readCookieToken,
  suppliedToken, isLoopback, handleLogin, authorize,
};
