'use strict';
/**
 * 直播源健壮性单测：整体替换前的健全性校验（数量骤降 / 域名突变 / 首次宽松 / 正常小变动）。
 * 被拒时必须保留旧频道、写入 meta.error、且不改写缓存文件。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { LiveSource, looksCorrupt, parseM3U } = require('../src/live-source');

function makeChannels(n, host = 'a.com', group = '测试') {
  return Array.from({ length: n }, (_, i) => ({
    name: `频道${i}`, group, id: '', logo: '', url: `http://${host}/live/${i}.ts`,
  }));
}

function makeM3U(channels) {
  return '#EXTM3U\n' + channels.map((c) => `#EXTINF:-1,${c.name}\n${c.url}`).join('\n') + '\n';
}

test('looksCorrupt: 数量骤降被拒（新频道数 < 旧的 60%）', () => {
  const old = makeChannels(100);
  const dropped = makeChannels(50);
  const reason = looksCorrupt(dropped, old);
  assert.match(String(reason), /频道数骤降/);
  // 恰好 60% 不拦（严格小于才拒）
  assert.equal(looksCorrupt(makeChannels(60), old), null);
});

test('looksCorrupt: 域名集合突变被拒（host 几乎完全不同）', () => {
  const old = makeChannels(100, 'a.com');
  const hijacked = makeChannels(100, 'evil.com');
  assert.match(String(looksCorrupt(hijacked, old)), /域名集合突变/);
  // 多数域名保留、少量新增：Jaccard 0.5，应放行
  const mixed = [...makeChannels(80, 'a.com'), ...makeChannels(20, 'b.com')];
  assert.equal(looksCorrupt(mixed, old), null);
});

test('looksCorrupt: 首次拉取（无旧数据）宽松，10 条即接受；配置了白名单则仍生效', () => {
  assert.equal(looksCorrupt(makeChannels(10, 'any-host.com'), []), null);
  assert.equal(looksCorrupt(makeChannels(10, 'any-host.com'), null), null);
  // 显式白名单策略与基线无关
  assert.match(String(looksCorrupt(makeChannels(10, 'evil.com'), [], { trustedHosts: 'good.com' })), /非白名单域名/);
  assert.equal(looksCorrupt(makeChannels(10, 'good.com'), [], { trustedHosts: ['good.com'] }), null);
});

test('looksCorrupt: 正常小变动接受（数量与 host 都接近）', () => {
  const old = makeChannels(100, 'a.com');
  const next = [...makeChannels(95, 'a.com'), ...makeChannels(5, 'b.com')];
  assert.equal(looksCorrupt(next, old), null);
});

test('looksCorrupt: 非法输入与非 http(s) URL 不抛异常', () => {
  assert.equal(looksCorrupt(null, null), null);
  assert.equal(looksCorrupt([], []), null);
  assert.match(String(looksCorrupt([{ url: 'ftp://x/y' }], makeChannels(10))), /无有效 host|频道数骤降/);
});

test('_doRefresh: 数量骤降被拒时保留旧频道/groups、写 meta.error、缓存文件不变', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-live-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const cachePath = path.join(tmp, 'channels.json');
  const sourcePath = path.join(tmp, 'live.m3u');
  const old = makeChannels(100, 'a.com');
  fs.writeFileSync(cachePath, JSON.stringify({ channels: old, meta: { source: 'old', count: old.length } }));
  const cacheBefore = fs.readFileSync(cachePath, 'utf8');
  // 只给 20 条（旧 100 的 20%），同时触发数量骤降
  fs.writeFileSync(sourcePath, makeM3U(makeChannels(20, 'a.com')));

  const prevEnv = process.env.LIVE_SOURCE_URL;
  process.env.LIVE_SOURCE_URL = 'file://' + sourcePath;
  process.env.LIVE_CACHE_PATH = cachePath;
  t.after(() => {
    if (prevEnv == null) delete process.env.LIVE_SOURCE_URL; else process.env.LIVE_SOURCE_URL = prevEnv;
    delete process.env.LIVE_CACHE_PATH;
  });
  const src = new LiveSource();
  assert.equal(await src.loadFromCache(), true);
  assert.equal(await src.refresh(), false);
  assert.equal(src.channels.length, 100, '旧频道应保留');
  assert.equal(src.groups.length, 1, '旧分组应保留');
  assert.match(String(src.meta.error), /频道数骤降/);
  assert.equal(fs.readFileSync(cachePath, 'utf8'), cacheBefore, '被拒时不得清空/改写缓存');
  if (src._retryTimer) clearTimeout(src._retryTimer); // 清理退避定时器，避免测试进程挂住
});

test('parseM3U: 正常解析仍可用（回归）', () => {
  const channels = parseM3U('#EXTM3U\n#EXTINF:-1,tvg-logo="http://x/l.png",央视\nhttp://a.com/1.ts\n');
  assert.equal(channels.length, 1);
  assert.equal(channels[0].name, '央视');
  assert.equal(channels[0].url, 'http://a.com/1.ts');
});
