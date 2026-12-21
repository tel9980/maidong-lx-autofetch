'use strict';
/**
 * 系统域路由：健康检查 / 运行指标 / 音源信息 / LX 音源脚本 / 收藏偏好 / SSE 事件。
 * 依赖通过 ctx 显式注入（由 server.js 装配）；可变状态一律传对象引用。
 */
function createSystemRoutes(ctx) {
  const {
    sendJson, readBody, corsHeaders,
    auth, ACCESS_TOKEN, VERSION,
    sandbox, liveSource, cache, queue, kw,
    healthChecks, readSyncStatus, importLxScript, clearPersistedLx,
    museUrlCache, kwUrlCache, stats,
    metrics, dlBudget, hlsSem, bulk, diskState, cacheUsage, backupState,
    prefs, prefsState, cleanPrefsMap, savePrefsSoon,
    sseClients,
  } = ctx;

  /**
   * 客人限时邀请：仅管理员令牌可签发；生成 HMAC 短期 token，手机端访问 /m?token= 自动种 guest cookie。
   * 客人只能搜索/点歌（白名单见 src/auth.js），敏感管理接口始终要求管理员令牌。
   */
  function handleGuestInvite(req, res, url) {
    if (url.pathname !== '/api/v1/guest/invite') return false;
    if (req.method === 'POST') {
      if (!ACCESS_TOKEN) { sendJson(res, 503, { ok: false, error: '必须先设置 ACCESS_TOKEN 才能生成客人邀请' }); return true; }
      if (!auth.safeEqual(auth.suppliedToken(req, url, { preferQuery: false }), ACCESS_TOKEN)) {
        sendJson(res, 401, { ok: false, error: 'unauthorized' }); return true;
      }
      let minutes = Number(new URLSearchParams(url.search).get('minutes') || auth.GUEST_DEFAULT_MINUTES);
      if (!Number.isFinite(minutes)) minutes = auth.GUEST_DEFAULT_MINUTES;
      minutes = Math.min(auth.GUEST_MAX_MINUTES, Math.max(auth.GUEST_MIN_MINUTES, Math.round(minutes)));
      const expiry = Date.now() + minutes * 60_000;
      const token = auth.signGuestToken(expiry);
      const inviteUrl = `${url.protocol}//${url.host}/m?token=${encodeURIComponent(token)}`;
      sendJson(res, 200, { ok: true, token, url: inviteUrl, expiresAt: expiry, minutes });
      return true;
    }
    if (req.method === 'GET') {
      const token = url.searchParams.get('token') || '';
      if (!auth.verifyGuestToken(token)) { sendJson(res, 401, { ok: false, error: 'invalid or expired invite' }); return true; }
      sendJson(res, 200, { ok: true, expiresAt: auth.guestExpiry(token), remainingMs: Math.max(0, auth.guestExpiry(token) - Date.now()) });
      return true;
    }
    return false;
  }

  return async function handleSystem(req, res, url) {
    const p = url.pathname;
    const q = url.searchParams;

    if (handleGuestInvite(req, res, url)) return true;

    // ----- 健康 -----
    if (p === '/api/v1/health/ready' && req.method === 'GET') {
      const checks = await healthChecks();
      const ready = checks.disk.ok && (checks.lx.ok || checks.kw.ok) && checks.ffmpeg.ok;
      if (!checks.ffmpeg.ok) console.warn('[ready] ffmpeg 不可用，readiness 置为未就绪');
      if (!checks.live.ok) console.warn(`[ready] 直播源暂不可用（channels=${checks.live.channels}），不影响 ready`);
      sendJson(res, ready ? 200 : 503, { ok: ready, ready, checks });
      return true;
    }
    if (p === '/api/v1/health' && req.method === 'GET') {
      const rate = (h, m) => (h + m > 0) ? Number((h / (h + m)).toFixed(3)) : null;
      const checks = await healthChecks();
      sendJson(res, 200, {
        app: 'maidong-ktv-server', version: VERSION, ready: sandbox.ready,
        live: { channels: liveSource.channels.length, fetchedAt: liveSource.meta.fetchedAt, error: liveSource.meta.error },
        lx: sandbox.currentInfo(),
        sync: readSyncStatus(),
        uptime: Math.floor(process.uptime()),
        caches: {
          museUrl: { entries: museUrlCache.size, hitRate: rate(stats.museHit, stats.museMiss) },
          kwUrl: { entries: kwUrlCache.size, hitRate: rate(stats.kwHit, stats.kwMiss) },
          songFiles: cache.status().cached,
          queue: (queue.list && queue.list().length) || 0,
        },
        checks,
        disk: diskState,
        backup: backupState,
        auth: ACCESS_TOKEN ? 'on' : 'off',
      });
      return true;
    }
    if (p === '/api/v1/metrics' && req.method === 'GET') {
      sendJson(res, 200, {
        ...metrics,
        uptime: Math.floor(process.uptime()),
        downloads: dlBudget.stats(),
        hls: hlsSem.stats(),
        songCache: { pending: cache.pending.length, active: cache.active },
        bulk: { running: !!bulk.state.running, done: bulk.state.done, failed: bulk.state.failed },
        disk: diskState,
        cache: cacheUsage,
        backup: backupState,
        checks: await healthChecks(),
      });
      return true;
    }
    if (p === '/api/v1/sources' && req.method === 'GET') {
      sendJson(res, 200, {
        kw: { id: kw.ID, name: kw.NAME, actions: ['search', 'lyric', 'board'] },
        lx: sandbox.currentInfo(),
      });
      return true;
    }

    // ----- LX 音源脚本管理 -----
    if (p === '/api/v1/lx/import' && req.method === 'POST') {
      // 导入脚本会改变沙箱执行内容，必须显式鉴权；未配置 ACCESS_TOKEN 时直接拒绝。
      if (!ACCESS_TOKEN) { sendJson(res, 503, { ok: false, error: '必须先设置 ACCESS_TOKEN 才能导入脚本' }); return true; }
      const supplied = auth.suppliedToken(req, url, { preferQuery: false });
      const authenticated = auth.safeEqual(supplied, ACCESS_TOKEN);
      console.log(JSON.stringify({ at: new Date().toISOString(), event: 'lx/import', ip: req.socket.remoteAddress || 'unknown', bytes: Number(req.headers['content-length'] || 0), authenticated }));
      if (!authenticated) { sendJson(res, 401, { ok: false, error: 'unauthorized' }); return true; }
      const body = await readBody(req);
      let script = null;
      const contentType = String(req.headers['content-type'] || '');
      if (contentType.includes('application/json')) {
        try { script = JSON.parse(body.toString('utf8')).script; } catch (_) { /* ignore */ }
      }
      if (script == null) script = body.toString('utf8');
      if (!script || script.length < 32) { sendJson(res, 400, { ok: false, error: '脚本内容为空' }); return true; }
      const result = await importLxScript(script);
      sendJson(res, result.ok ? 200 : 400, result);
      return true;
    }
    if (p === '/api/v1/lx/current' && req.method === 'GET') {
      sendJson(res, 200, sandbox.currentInfo());
      return true;
    }
    if (p === '/api/v1/lx/current' && req.method === 'DELETE') {
      clearPersistedLx();
      await sandbox.load('// cleared');
      sandbox.ready = false;
      sendJson(res, 200, { ok: true });
      return true;
    }

    // ----- 收藏 / 播放次数（服务端持久化，多设备共享） -----
    if (p === '/api/v1/prefs' && req.method === 'GET') {
      sendJson(res, 200, { ...prefs, updatedAt: prefsState.updatedAt });
      return true;
    }
    if (p === '/api/v1/prefs' && req.method === 'POST') {
      const body = await readBody(req);
      let data;
      try { data = JSON.parse(body.toString('utf8')); } catch (_) { sendJson(res, 400, { error: 'JSON 解析失败' }); return true; }
      if (!data || typeof data !== 'object') { sendJson(res, 400, { error: '参数无效' }); return true; }
      if (data.baseUpdatedAt && data.baseUpdatedAt !== prefsState.updatedAt) {
        sendJson(res, 409, { error: 'prefs 已被其他设备更新，请重试', updatedAt: prefsState.updatedAt, prefs: { ...prefs, updatedAt: prefsState.updatedAt } });
        return true;
      }
      if (data.favs && typeof data.favs === 'object') prefs.favs = cleanPrefsMap(data.favs, 2000);
      if (data.playCounts && typeof data.playCounts === 'object') prefs.playCounts = cleanPrefsMap(data.playCounts, 5000);
      prefsState.updatedAt = new Date().toISOString();
      savePrefsSoon();
      sendJson(res, 200, { ok: true, updatedAt: prefsState.updatedAt });
      return true;
    }

    // ----- 队列实时推送（SSE）：电视端用 EventSource 订阅，比 5 秒轮询更及时也更省 -----
    if (p === '/api/v1/events' && req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        ...corsHeaders(),
      });
      res.write('retry: 3000\n\n');
      const send = (ev, payload) => {
        try { res.write(`event: ${ev}\ndata: ${JSON.stringify(payload)}\n\n`); } catch (_) { /* ignore */ }
      };
      send('queue', { items: queue.list(), current: queue.current() });
      sseClients.add(res);
      const hb = setInterval(() => {
        try { res.write(': ping\n\n'); } catch (_) { /* ignore */ }
      }, 25_000);
      if (hb.unref) hb.unref();
      req.on('close', () => { clearInterval(hb); sseClients.delete(res); });
      return true;
    }

    return false;
  };
}

module.exports = { createSystemRoutes };
