'use strict';
/**
 * 点歌队列域路由：队列增删改查、按 muse 编号点唱、播放/清空/调序。
 * 依赖通过 ctx 显式注入（由 server.js 装配）。
 */
function createQueueRoutes(ctx) {
  const {
    sendJson, readBody, kw, queue, queueChanged, findMvSource, bulk,
  } = ctx;

  return async function handleQueue(req, res, url) {
    const p = url.pathname;
    const q = url.searchParams;

    // ----- 点歌队列 -----
    if (p === '/api/v1/queue' && req.method === 'GET') {
      sendJson(res, 200, { items: queue.list(), history: queue.getHistory(), current: queue.current() });
      return true;
    }
    if (p === '/api/v1/queue' && req.method === 'POST') {
      const body = await readBody(req);
      let song;
      try { song = JSON.parse(body.toString('utf8')); } catch (_) { sendJson(res, 400, { error: 'JSON 解析失败' }); return true; }
      if (!song.songId) { sendJson(res, 400, { error: '缺少 songId' }); return true; }
      if (!song.musicInfo) song.musicInfo = kw.musicInfo(song.songId, song.title || '', song.singer || '');
      const item = queue.add(song);
      if (!item) { sendJson(res, 200, { ok: false, error: '歌曲已在队列中' }); return true; }
      queueChanged();
      sendJson(res, 200, { ok: true, item, items: queue.list() });
      return true;
    }
    // 按曲库条目（muse.db 榜单/曲库）点唱：自动按「歌名 歌手」搜酷我并加入队列
    if (p === '/api/v1/queue/by-no' && req.method === 'POST') {
      const body = await readBody(req);
      let entry;
      try { entry = JSON.parse(body.toString('utf8')); } catch (_) { sendJson(res, 400, { error: 'JSON 解析失败' }); return true; }
      const no = String(entry.no || '').trim();
      if (!no) { sendJson(res, 400, { error: '缺少 no' }); return true; }
      const title = String(entry.title || '');
      const singer = String(entry.singer || '');
      // 服务器已缓存该 MV → 直接入队视频条目（网页端 hls.js 播放，天然支持进度/切歌）；
      // 同时按「歌名 歌手」搜酷我拿 songId/musicInfo，歌词面板照常工作。
      const mvSrc = await findMvSource(no);
      if (mvSrc) {
        const museEntry = bulk.entryByNo(no) || {};
        const base = {
          songId: 'mv_' + no,
          title: museEntry.title || title,
          singer: museEntry.singer || singer,
          videoUrl: '/hls/' + no + '/index.m3u8',
        };
        try {
          const songs = await kw.search([base.title, base.singer].filter(Boolean).join(' '), 1, 1);
          const pick = songs.find((s) => s && s.songId);
          if (pick) {
            base.songId = pick.songId;
            base.musicInfo = pick.musicInfo || kw.musicInfo(pick.songId, base.title, base.singer);
          }
        } catch (_) { /* 歌词匹配失败不影响视频播放 */ }
        const item = queue.add(base);
        if (!item) { sendJson(res, 200, { ok: false, error: '歌曲已在队列中' }); return true; }
        queueChanged();
        sendJson(res, 200, { ok: true, item, items: queue.list() });
        return true;
      }
      try {
        const keyword = [title, singer].filter(Boolean).join(' ');
        const songs = await kw.search(keyword, 1, 5);
        const pick = songs.find((s) => s && s.songId);
        if (!pick) { sendJson(res, 404, { error: '未找到可点唱的在线版本：' + title }); return true; }
        pick.title = pick.title || title;
        pick.singer = pick.singer || singer;
        if (!pick.musicInfo) pick.musicInfo = kw.musicInfo(pick.songId, pick.title, pick.singer);
        const item = queue.add(pick);
        if (!item) { sendJson(res, 200, { ok: false, error: '歌曲已在队列中' }); return true; }
        queueChanged();
        sendJson(res, 200, { ok: true, item, items: queue.list() });
        return true;
      } catch (e) {
        sendJson(res, 502, { error: e.message });
        return true;
      }
    }
    if (p === '/api/v1/queue/played' && req.method === 'POST') {
      const item = queue.played(Number(q.get('index') || 0));
      if (item) queueChanged();
      sendJson(res, 200, { ok: !!item, items: queue.list() });
      return true;
    }
    const queueRemove = p.match(/^\/api\/v1\/queue\/(\d+)$/);
    if (queueRemove && req.method === 'DELETE') {
      const item = queue.remove(queueRemove[1]);
      if (item) queueChanged();
      sendJson(res, item ? 200 : 404, { ok: !!item, items: queue.list() });
      return true;
    }
    if (p === '/api/v1/queue/clear' && req.method === 'POST') {
      const removed = queue.clear();
      queueChanged();
      sendJson(res, 200, { ok: true, removed });
      return true;
    }
    // 队列内调序（置顶=move 到 0）：电视端「置顶播放」不再删了重加
    if (p === '/api/v1/queue/move' && req.method === 'POST') {
      const body = await readBody(req);
      let data;
      try { data = JSON.parse(body.toString('utf8')); } catch (_) { sendJson(res, 400, { error: 'JSON 解析失败' }); return true; }
      const item = queue.move(Number(data.from), Number(data.to));
      if (!item) { sendJson(res, 400, { error: '索引越界或参数无效' }); return true; }
      queueChanged();
      sendJson(res, 200, { ok: true, item, items: queue.list() });
      return true;
    }

    return false;
  };
}

module.exports = { createQueueRoutes };
