'use strict';
/**
 * 直播域路由：频道表查询 / 刷新、直播源健康检查。
 * 依赖通过 ctx 显式注入（由 server.js 装配），本模块不持有可变状态。
 */
function createLiveRoutes(ctx) {
  const { sendJson, liveSource } = ctx;

  return async function handleLive(req, res, url) {
    const p = url.pathname;
    const q = url.searchParams;

    // ----- 直播频道表 -----
    if (p === '/api/v1/live/channels' && req.method === 'GET') {
      sendJson(res, 200, liveSource.list({
        group: q.get('group'), keyword: q.get('keyword'),
        limit: Math.min(Math.max(1, Number(q.get('limit') || 3000)), 5000),
      }));
      return true;
    }
    if (p === '/api/v1/live/refresh' && req.method === 'POST') {
      const ok = await liveSource.refresh();
      sendJson(res, ok ? 200 : 502, { ok, meta: liveSource.meta });
      return true;
    }

    // ----- 直播源健康 -----
    if (p === '/api/v1/health/live' && req.method === 'GET') {
      const meta = liveSource.meta || {};
      const refreshMs = Math.max(1, Number(process.env.LIVE_REFRESH_HOURS || 24)) * 3600 * 1000;
      const ageMs = meta.fetchedAt ? Date.now() - new Date(meta.fetchedAt).getTime() : Infinity;
      const channels = liveSource.channels.length;
      const ok = !!meta.fetchedAt && ageMs < 2 * refreshMs && channels > 0;
      const reason = !meta.fetchedAt ? '直播频道表从未拉取'
        : !(ageMs < 2 * refreshMs) ? '直播频道表已超过 2×刷新周期未更新'
        : channels <= 0 ? '直播频道数为 0' : undefined;
      sendJson(res, 200, { ok, reason, uptime: Math.floor(process.uptime()), fetchedAt: meta.fetchedAt, channels, refreshMs });
      return true;
    }

    return false;
  };
}

module.exports = { createLiveRoutes };
