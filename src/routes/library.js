'use strict';
/**
 * 曲库域路由：搜索 / 榜单 / 歌词 / 直链解析 / 缓存曲库 / 批量下载 / muse 换链。
 * 依赖通过 ctx 显式注入（由 server.js 装配）。
 *
 * 注意匹配顺序：所有精确路径必须排在 `/api/v1/library/:id` DELETE 正则之前，
 * 否则 `/library/status` 之类的路径会被正则当作 id。
 */
function createLibraryRoutes(ctx) {
  const {
    sendJson, sendJsonCached, readBody,
    kw, kwCached, cache, bulk, bulkStatusCached, museRank,
    buildSongFromQuery, resolveSongUrl, resolveMuseUrl,
    tsLibraryAll, statSize, TS_DIR, path,
  } = ctx;

  return async function handleLibrary(req, res, url) {
    const p = url.pathname;
    const q = url.searchParams;

    // ----- 搜索 / 榜单 / 歌词 -----
    if (p === '/api/v1/search' && req.method === 'GET') {
      const keyword = (q.get('keyword') || '').trim();
      if (!keyword) { sendJson(res, 400, { error: '缺少 keyword' }); return true; }
      const page = Number(q.get('page') || 1);
      const limit = Math.min(Number(q.get('limit') || 30), 50);
      try {
        const songs = await kwCached('search|' + keyword + '|' + page + '|' + limit, 60_000, () => kw.search(keyword, page, limit));
        sendJson(res, 200, { keyword, page, limit, songs: songs.map((s) => ({ ...s, cached: cache.has(s.songId) })) });
      } catch (e) {
        sendJson(res, 502, { error: e.message });
      }
      return true;
    }
    if (p === '/api/v1/board' && req.method === 'GET') {
      sendJson(res, 200, { boards: kw.BOARDS });
      return true;
    }

    // ----- muse.db 排行榜（与安卓端同源） -----
    if (p === '/api/v1/muse/rank' && req.method === 'GET') {
      sendJson(res, 200, { available: museRank.available(), boards: museRank.rankPlaylists() });
      return true;
    }
    if (p === '/api/v1/muse/rank/songs' && req.method === 'GET') {
      const id = q.get('id') || '';
      if (!id) { sendJson(res, 400, { error: '缺少 id' }); return true; }
      const page = Math.max(1, Number(q.get('page') || 1));
      const pageSize = Math.min(Math.max(1, Number(q.get('pageSize') || 30)), 100);
      const r = museRank.rankSongs(id, page, pageSize);
      sendJson(res, 200, { songs: r.songs, total: r.total, page, pageSize });
      return true;
    }
    if (p === '/api/v1/board/songs' && req.method === 'GET') {
      const id = q.get('id') || '';
      const board = kw.BOARDS.find((b) => b.id === id);
      if (!board) { sendJson(res, 400, { error: '未知榜单 id' }); return true; }
      try {
        const songs = await kwCached('board|' + board.bangId + '|' + q.get('page') + '|' + q.get('limit'), 300_000,
          () => kw.boardSongs(board.bangId, Number(q.get('page') || 1), Math.min(Number(q.get('limit') || 100), 100)));
        sendJson(res, 200, { board: board.name, songs: songs.map((s) => ({ ...s, cached: cache.has(s.songId) })) });
      } catch (e) {
        sendJson(res, 502, { error: e.message });
      }
      return true;
    }
    if (p === '/api/v1/lyric' && req.method === 'GET') {
      const songId = q.get('songId') || '';
      if (!songId) { sendJson(res, 400, { error: '缺少 songId' }); return true; }
      try {
        sendJson(res, 200, { songId, lyric: await kwCached('lyric|' + songId, 6 * 3600_000, () => kw.lyric(songId)) });
      } catch (e) {
        sendJson(res, 404, { error: e.message });
      }
      return true;
    }

    // ----- 解析播放地址（播放时自动入 NAS 曲库） -----
    if (p === '/api/v1/song/url' && req.method === 'GET') {
      const song = buildSongFromQuery(q);
      if (!song) { sendJson(res, 400, { error: '缺少 songId' }); return true; }
      const playUrl = await resolveSongUrl(song);
      if (!playUrl) { sendJson(res, 502, { error: '解析失败：无可用播放地址（内置酷我与 LX 脚本均未命中）' }); return true; }
      cache.autoCache(song);
      sendJson(res, 200, { songId: song.songId, quality: song.quality, url: playUrl, cached: cache.has(song.songId) });
      return true;
    }

    // ----- 曲库（NAS 缓存） -----
    if (p === '/api/v1/library' && req.method === 'GET') {
      sendJson(res, 200, { songs: cache.list(), status: cache.status() });
      return true;
    }
    // 安卓端点播缓存探测：按 muse 原文件名查（内部映射「歌手 - 歌名.ts」落盘名）
    if (p === '/api/v1/library/ts/check' && req.method === 'GET') {
      const file = q.get('file') || '';
      if (!/^[\w\u4e00-\u9fa5\-. ]+\.(ts|ls)$/i.test(file)) { sendJson(res, 400, { error: '非法文件名' }); return true; }
      const orig = path.join(TS_DIR, file);
      if (await statSize(orig) > 0) { sendJson(res, 200, { exists: true, file }); return true; }
      const friendly = bulk.findExistingByMuseFile(file);
      if (friendly) { sendJson(res, 200, { exists: true, file: path.basename(friendly) }); return true; }
      sendJson(res, 200, { exists: false });
      return true;
    }
    // 安卓端点播换链：服务端调官方接口拿 CDN 直链，返回 NAS /ts 代理地址（未缓存会代下载并入库）
    if (p === '/api/v1/muse/url' && req.method === 'GET') {
      const no = (q.get('no') || '').trim();
      if (!/^\d{4,12}$/.test(no)) { sendJson(res, 400, { ok: false, error: '非法编号' }); return true; }
      const pathU = await resolveMuseUrl(no);
      if (!pathU) { sendJson(res, 502, { ok: false, error: '换链失败' }); return true; }
      sendJson(res, 200, { ok: true, path: pathU });
      return true;
    }
    // muse.db 原生曲库（bulk 批量下载的 .ts / MV），服务器分页浏览
    if (p === '/api/v1/library/ts' && req.method === 'GET') {
      const page = Math.max(1, Number(q.get('page') || 1));
      const pageSize = Math.min(Math.max(1, Number(q.get('pageSize') || 30)), 100);
      const keyword = (q.get('keyword') || '').trim().toLowerCase();
      const all = await tsLibraryAll();
      const filtered = keyword
        ? all.filter((e) => ((e.title || '') + ' ' + (e.singer || '')).toLowerCase().includes(keyword))
        : all;
      const from = (page - 1) * pageSize;
      sendJson(res, 200, {
        songs: filtered.slice(from, from + pageSize),
        total: filtered.length,
        page,
        pageSize,
      });
      return true;
    }
    if (p === '/api/v1/library/cache' && req.method === 'POST') {
      const body = await readBody(req);
      let payload;
      try { payload = JSON.parse(body.toString('utf8')); } catch (_) { sendJson(res, 400, { error: 'JSON 解析失败' }); return true; }
      const songs = Array.isArray(payload) ? payload : (payload.songs || [payload]);
      const added = cache.batchCache(songs);
      sendJson(res, 200, { ok: true, added, status: cache.status() });
      return true;
    }
    if (p === '/api/v1/library/status' && req.method === 'GET') {
      sendJsonCached(req, res, cache.status());
      return true;
    }
    if (p === '/api/v1/library/status/clear-failed' && req.method === 'POST') {
      cache.failed = {};
      sendJson(res, 200, cache.status());
      return true;
    }

    // ----- muse.db 全库批量下载（最常唱优先） -----
    if (p === '/api/v1/bulk/status' && req.method === 'GET') {
      sendJsonCached(req, res, bulkStatusCached());
      return true;
    }
    if (p === '/api/v1/bulk/import' && req.method === 'POST') {
      try {
        const n = await bulk.importCatalog();
        sendJson(res, 200, { ok: true, catalog: n });
      } catch (e) { sendJson(res, 500, { error: e.message }); }
      return true;
    }
    if (p === '/api/v1/bulk/start' && req.method === 'POST') {
      const body = await readBody(req);
      let opts = {};
      try { opts = JSON.parse(body.toString('utf8') || '{}') || {}; } catch (_) {}
      const r = bulk.start(opts);
      sendJson(res, r.ok ? 200 : 409, r);
      return true;
    }
    if (p === '/api/v1/bulk/stop' && req.method === 'POST') {
      sendJson(res, 200, bulk.stop());
      return true;
    }
    // 扫库补缺：全库扫描已下载文件，缺失/损坏（ts 校验不过）的自动补下
    if (p === '/api/v1/bulk/scan' && req.method === 'POST') {
      const body = await readBody(req);
      let opts = {};
      try { opts = JSON.parse(body.toString('utf8') || '{}') || {}; } catch (_) {}
      const r = bulk.start({ mode: 'scan', verify: opts.verify !== false });
      sendJson(res, r.ok ? 200 : 409, r);
      return true;
    }
    // 编号MV补下：读取反盗版记录文件（bulk-antipiracy.txt），设备轮询换真链补下，成功移出记录
    if (p === '/api/v1/bulk/mv' && req.method === 'POST') {
      const r = bulk.start({ mode: 'mv' });
      sendJson(res, r.ok ? 200 : 409, r);
      return true;
    }
    const libRemove = p.match(/^\/api\/v1\/library\/([^/]+)$/);
    if (libRemove && req.method === 'DELETE') {
      const ok = cache.remove(decodeURIComponent(libRemove[1]));
      sendJson(res, ok ? 200 : 404, { ok });
      return true;
    }

    return false;
  };
}

module.exports = { createLibraryRoutes };
