'use strict';
/**
 * 路由模块单测：不启动 server.js，直接构造上下文调用 src/routes/* 的 handler。
 * 这是把 handleApi 按域拆分的直接收益——路由逻辑可以独立 mock、独立断言。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { createLiveRoutes } = require('../src/routes/live');
const { createSystemRoutes } = require('../src/routes/system');
const { createLibraryRoutes } = require('../src/routes/library');
const { createQueueRoutes } = require('../src/routes/queue');

function makeRes() {
  return { statusCode: 0, body: null, headersSent: false, writableEnded: false };
}

function makeCtx(overrides = {}) {
  const ctx = {
    path,
    sendJson: (res, code, obj) => {
      res.statusCode = code;
      res.body = obj;
      res.headersSent = true;
      res.writableEnded = true;
    },
    sendJsonCached: (req, res, obj) => {
      res.statusCode = 200;
      res.body = obj;
      res.headersSent = true;
      res.writableEnded = true;
    },
    readBody: async (req) => Buffer.from(JSON.stringify(req._json ?? {})),
    corsHeaders: () => ({}),
    ...overrides,
  };
  return ctx;
}

test('live routes: /api/v1/live/channels 匹配并按 limit 上限截断', async () => {
  let received = null;
  const ctx = makeCtx({
    liveSource: {
      list: (opts) => { received = opts; return [{ id: 1 }]; },
      channels: [],
      meta: {},
    },
  });
  const handle = createLiveRoutes(ctx);
  const res = makeRes();
  const url = new URL('http://x/api/v1/live/channels?group=央视&keyword=cctv&limit=999999');
  const matched = await handle({ method: 'GET', headers: {} }, res, url);
  assert.equal(matched, true);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, [{ id: 1 }]);
  assert.equal(received.group, '央视');
  assert.equal(received.keyword, 'cctv');
  assert.equal(received.limit, 5000, 'limit 上限应被钳制在 5000');
});

test('system routes: /api/v1/sources 返回酷我与 LX 信息', async () => {
  const ctx = makeCtx({
    kw: { ID: 'kw', NAME: '酷我' },
    sandbox: { currentInfo: () => ({ name: 'lx', ready: true }) },
  });
  const handle = createSystemRoutes(ctx);
  const res = makeRes();
  const matched = await handle({ method: 'GET', headers: {} }, res, new URL('http://x/api/v1/sources'));
  assert.equal(matched, true);
  assert.equal(res.body.kw.id, 'kw');
  assert.deepEqual(res.body.lx, { name: 'lx', ready: true });
});

test('system routes: prefs 带过期 baseUpdatedAt 返回 409，不带则更新并落盘', async () => {
  let saved = 0;
  const prefs = { favs: {}, playCounts: {} };
  const prefsState = { updatedAt: 'T-OLD' };
  const ctx = makeCtx({
    prefs,
    prefsState,
    cleanPrefsMap: (obj) => obj,
    savePrefsSoon: () => { saved++; },
  });
  const handle = createSystemRoutes(ctx);

  const res1 = makeRes();
  const req1 = { method: 'POST', headers: {}, _json: { baseUpdatedAt: 'T-STALE', favs: { a: {} } } };
  await handle(req1, res1, new URL('http://x/api/v1/prefs'));
  assert.equal(res1.statusCode, 409);
  assert.equal(prefsState.updatedAt, 'T-OLD', '冲突时不应改动 updatedAt');

  const res2 = makeRes();
  const req2 = { method: 'POST', headers: {}, _json: { baseUpdatedAt: 'T-OLD', favs: { a: { title: '歌' } } } };
  await handle(req2, res2, new URL('http://x/api/v1/prefs'));
  assert.equal(res2.statusCode, 200);
  assert.notEqual(prefsState.updatedAt, 'T-OLD');
  assert.deepEqual(prefs.favs, { a: { title: '歌' } });
  assert.equal(saved, 1);
});

test('system routes: lx/import 在未配置 ACCESS_TOKEN 时直接拒绝（503）', async () => {
  const ctx = makeCtx({
    ACCESS_TOKEN: '',
    auth: { suppliedToken: () => '' },
    sandbox: {},
    importLxScript: async () => ({ ok: true }),
  });
  const handle = createSystemRoutes(ctx);
  const res = makeRes();
  const matched = await handle({ method: 'POST', headers: {}, _json: { script: 'x'.repeat(99) } }, res, new URL('http://x/api/v1/lx/import'));
  assert.equal(matched, true);
  assert.equal(res.statusCode, 503);
});

test('library routes: 精确路径优先，DELETE /api/v1/library/:id 仍可删除', async () => {
  const removed = [];
  const ctx = makeCtx({
    kw: { BOARDS: [], search: async () => [], boardSongs: async () => [], lyric: async () => '', musicInfo: () => ({}) },
    kwCached: async (key, ttl, fn) => fn(),
    cache: {
      status: () => ({ cached: 3 }),
      has: () => true,
      list: () => [],
      remove: (id) => { removed.push(id); return true; },
      pending: [], active: 0,
    },
    bulk: { start: () => ({ ok: true }), stop: () => ({}), entryByNo: () => null },
    bulkStatusCached: () => ({ running: false }),
    museRank: { available: () => true, rankPlaylists: () => [] },
    buildSongFromQuery: () => null,
    resolveSongUrl: async () => null,
    resolveMuseUrl: async () => null,
    tsLibraryAll: async () => [],
    statSize: async () => 0,
    TS_DIR: '/tmp/ts',
  });
  const handle = createLibraryRoutes(ctx);

  const res1 = makeRes();
  await handle({ method: 'GET', headers: {} }, res1, new URL('http://x/api/v1/library/status'));
  assert.deepEqual(res1.body, { cached: 3 }, 'GET /library/status 应走精确路由');

  const res2 = makeRes();
  const matched = await handle({ method: 'DELETE', headers: {} }, res2, new URL('http://x/api/v1/library/%E6%AD%8C%E6%9B%B2id'));
  assert.equal(matched, true);
  assert.equal(res2.statusCode, 200);
  assert.deepEqual(removed, ['歌曲id'], '路径参数应被 decodeURIComponent 解码');
});

test('queue routes: GET /api/v1/queue 返回当前队列与历史', async () => {
  const ctx = makeCtx({
    kw: { musicInfo: () => ({}) },
    queue: { list: () => [{ songId: '1' }], getHistory: () => [], current: () => null },
    queueChanged: () => {},
    findMvSource: async () => null,
    bulk: {},
  });
  const handle = createQueueRoutes(ctx);
  const res = makeRes();
  const matched = await handle({ method: 'GET', headers: {} }, res, new URL('http://x/api/v1/queue'));
  assert.equal(matched, true);
  assert.deepEqual(res.body.items, [{ songId: '1' }]);
  assert.equal(res.body.current, null);
});

test('四个域路由对未知路径统一返回 false（交给上层 404）', async () => {
  const handlers = [
    createLiveRoutes(makeCtx({ liveSource: { list: () => [], channels: [], meta: {} } })),
    createSystemRoutes(makeCtx({})),
    createLibraryRoutes(makeCtx({})),
    createQueueRoutes(makeCtx({})),
  ];
  for (const h of handlers) {
    const res = makeRes();
    const matched = await h({ method: 'GET', headers: {} }, res, new URL('http://x/api/v1/definitely-not-a-route'));
    assert.equal(matched, false);
    assert.equal(res.headersSent, false, '未匹配时不应写响应');
  }
});
