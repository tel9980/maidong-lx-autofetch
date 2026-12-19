#!/usr/bin/env python3
"""幂等给 server.js 打直播支持补丁：require + 初始化 + API 路由 + HLS 安全反代。

反代要点：
  - 只放行「频道表内 URL」或「带本进程签名的 URL」（签名用于相对分片改写后的二次请求）
  - m3u8 playlist 里的相对分片/KEY/MAP/子 playlist URI 全部改写为带签名的绝对代理地址
  - 跟随上游 3xx（最多 5 次），相对路径按最终 URL 解析
"""
import sys, pathlib

p = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else 'server.js')
s = p.read_text(encoding='utf-8')

def insert_after(anchor, addition, tag, before=False):
    global s
    if tag in s:
        print(f'skip: {tag} already present')
        return
    if anchor not in s:
        print(f'ERROR: anchor not found: {anchor[:80]!r}')
        sys.exit(2)
    s = s.replace(anchor, (addition + anchor) if before else (anchor + addition), 1)
    print(f'ok: {tag}')

# 1) require + 初始化
anchor = """  fs.writeFileSync(path.join(LX_DIR, 'meta.json'), JSON.stringify(sandbox.currentInfo(), null, 2), 'utf8');
}

"""
addition = """// ---------- 直播源（拉取 live.m3u + 定时刷新 + HLS 反代） ----------
const { LiveSource } = require('./src/live-source');
const liveSource = new LiveSource({ dataDir: DATA_DIR });
liveSource.start();

"""
insert_after(anchor, addition, 'live-init')

# 2) /api/v1/live/* 路由
anchor = """async function handleApi(req, res, url) {
  const p = url.pathname;
  const q = url.searchParams;

"""
addition = """  // ----- 直播频道表 -----
  if (p === '/api/v1/live/channels' && req.method === 'GET') {
    return sendJson(res, 200, liveSource.list({
      group: q.get('group'), keyword: q.get('keyword'),
      limit: Math.min(Math.max(1, Number(q.get('limit') || 3000)), 5000),
    }));
  }
  if (p === '/api/v1/live/refresh' && req.method === 'POST') {
    const ok = await liveSource.refresh();
    return sendJson(res, ok ? 200 : 502, { ok, meta: liveSource.meta });
  }

"""
insert_after(anchor, addition, 'live-api')

# 3) /live/hls 路由（带 sig）
anchor = """  const hlsMatch = url.pathname.match(/^\\/hls\\/([\\w-]+)(?:\\/([\\w.-]+))?$/);
  if (hlsMatch && req.method === 'GET') {
    handleHls(req, res, hlsMatch[1], hlsMatch[2] || 'index.m3u8').catch((e) => {
      console.error('[hls]', e);
      if (!res.headersSent) sendJson(res, 500, { error: e.message });
    });
    return;
  }
"""
addition = """  if (url.pathname === '/live/hls' && req.method === 'GET') {
    Promise.resolve(handleLiveHls(req, res, url.searchParams.get('url'), url.searchParams.get('sig'))).catch((e) => {
      console.error('[live/hls]', e);
      if (!res.headersSent) sendJson(res, 502, { error: e.message });
      else res.end();
    });
    return;
  }
"""
insert_after(anchor, addition, 'live-route')

# 4) 反代实现（放在 handleStatic 之前）
anchor = """function handleStatic(req, res, url) {
"""
addition = r'''/** ---------- 直播 HLS 安全反代 ---------- */
const LIVE_PROXY_SECRET = process.env.LIVE_PROXY_SECRET || require('crypto').randomBytes(16).toString('hex');
function liveSign(u) {
  return require('crypto').createHmac('sha256', LIVE_PROXY_SECRET).update(u).digest('hex').slice(0, 32);
}
function liveProxyUrl(u, host) {
  return 'http://' + host + '/live/hls?url=' + encodeURIComponent(u) + '&sig=' + liveSign(u);
}
/** 把 m3u8 里的相对 URI（分片 / KEY / MAP / 子 playlist）改写成带签名的绝对代理 URL。 */
function rewriteLivePlaylist(text, baseUrl, host) {
  return String(text).replace(/\r/g, '').split('\n').map((line) => {
    const t = line.trim();
    if (!t || t.startsWith('#')) {
      // #EXT-X-KEY:METHOD=AES-128,URI="key.key" / #EXT-X-MAP:URI="init.mp4" / #EXT-X-PART:URI="..."
      if (/^#EXT-X-(KEY|MAP|PART):/.test(t)) {
        return line.replace(/URI="([^"]+)"/g, (m, val) => {
          let abs;
          try { abs = new URL(val, baseUrl).toString(); } catch (e) { return m; }
          return 'URI="' + liveProxyUrl(abs, host) + '"';
        });
      }
      return line;
    }
    let abs;
    try { abs = new URL(t, baseUrl).toString(); } catch (e) { return line; }
    if (!/^https?:\/\//.test(abs)) return line;
    return liveProxyUrl(abs, host);
  }).join('\n');
}
/**
 * 直播反代：白名单 or 有效签名才放行；跟随 3xx；m3u8 改写相对分片为代理地址，TS 流式转发。
 */
function handleLiveHls(req, res, upstream, sig) {
  if (!upstream || (!liveSource.isAllowed(upstream) && (!sig || sig !== liveSign(upstream)))) {
    return sendJson(res, 403, { error: '频道不在允许的直播源列表内' });
  }
  return new Promise((resolve, reject) => {
    let redirects = 0;
    const host = req.headers.host || 'localhost';
    const fetchUrl = (target) => {
      let u;
      try { u = new URL(target); } catch (e) { return reject(new Error('invalid url')); }
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return reject(new Error('unsupported protocol'));
      if (++redirects > 6) return reject(new Error('重定向次数过多'));
      const lib = u.protocol === 'https:' ? https : http;
      const up = lib.request({
        hostname: u.hostname, port: u.port || undefined,
        path: u.pathname + u.search, method: 'GET',
        headers: { 'User-Agent': 'MaidongKTV-Live/1.0', Referer: u.origin },
        timeout: 20000,
      }, (upRes) => {
        if (upRes.statusCode >= 300 && upRes.statusCode < 400 && upRes.headers.location) {
          upRes.resume();
          let next;
          try { next = new URL(upRes.headers.location, u).toString(); } catch (e) { return reject(new Error('bad redirect')); }
          return fetchUrl(next);
        }
        if (upRes.statusCode !== 200) { upRes.resume(); return reject(new Error('上游 HTTP ' + upRes.statusCode)); }
        const ct = String(upRes.headers['content-type'] || '');
        const isPlaylist = u.pathname.toLowerCase().endsWith('.m3u8') || ct.includes('mpegurl') || ct.includes('m3u8');
        const headers = { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-cache' };
        if (isPlaylist) {
          const chunks = []; let size = 0;
          upRes.on('data', (c) => {
            size += c.length;
            if (size > 4 * 1024 * 1024) { up.destroy(new Error('playlist 过大')); return; }
            chunks.push(c);
          });
          upRes.on('end', () => {
            const body = Buffer.concat(chunks).toString('utf8');
            const out = rewriteLivePlaylist(body, u.toString(), host);
            headers['Content-Type'] = 'application/vnd.apple.mpegurl; charset=utf-8';
            res.writeHead(200, headers);
            res.end(out);
            resolve();
          });
          upRes.on('error', reject);
        } else {
          headers['Content-Type'] = ct || 'video/mp2t';
          res.writeHead(200, headers);
          upRes.on('data', (c) => { if (!res.destroyed) res.write(c); });
          upRes.on('end', () => { res.end(); resolve(); });
          upRes.on('error', reject);
        }
      });
      up.on('timeout', () => up.destroy(new Error('上游超时')));
      up.on('error', reject);
      up.end();
    };
    fetchUrl(upstream);
  });
}

'''
insert_after(anchor, addition, 'live-hls-fn', before=True)

p.write_text(s, encoding='utf-8')
print('written', p)
