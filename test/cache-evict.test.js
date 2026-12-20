'use strict';
// node --test test/*.test.js
// 端到端：本地缓存超过 CACHE_MAX_GB 时，按最久未使用淘汰本地文件（不碰云盘）
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const SERVER = path.join(__dirname, '..', 'server.js');

test('cache eviction: 超过上限的本地 .ts 会被淘汰，队列里的不动', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-evict-'));
  const dataDir = path.join(tmp, 'data');
  const musicDir = path.join(tmp, 'music');
  const tsDir = path.join(musicDir, 'ts');
  fs.mkdirSync(tsDir, { recursive: true });
  // 两个 2KB 的假 MV 分片；CACHE_MAX_GB 设成极小（约 1KB）触发淘汰
  const oldFile = path.join(tsDir, 'old.ts');
  const newFile = path.join(tsDir, 'new.ts');
  fs.writeFileSync(oldFile, Buffer.alloc(2048, 1));
  fs.writeFileSync(newFile, Buffer.alloc(2048, 2));
  const old = new Date(Date.now() - 3 * 86400_000);
  fs.utimesSync(oldFile, old, old);

  const child = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env,
      PORT: '0',
      DISCOVERY_PORT: '0',
      DATA_DIR: dataDir,
      MUSIC_DIR: musicDir,
      HLS_DIR: path.join(dataDir, 'hls'),
      LIVE_PROXY_SECRET: 'test-secret-'.repeat(3),
      LIVE_SOURCE_URL: 'http://127.0.0.1:9/live.m3u',
      LX_SOURCE_URL: '',
      LX_REFRESH_HOURS: '0',
      BACKUP_ENABLED: '0',
      SLOW_LOG_MS: '0',
      CACHE_MAX_GB: '0.0000028', // ≈3006 字节：两个 2KB 文件超限，删掉最旧的 1 个就够
      CACHE_EVICT_DELAY_MS: '150',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (c) => { log += c; });
  child.stderr.on('data', (c) => { log += c; });

  t.after(() => {
    child.kill('SIGTERM');
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (!fs.existsSync(oldFile)) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.equal(fs.existsSync(oldFile), false, `最久未用的 old.ts 应被淘汰；日志：\n${log.slice(-800)}`);
  assert.equal(fs.existsSync(newFile), true, '较新的 new.ts 应保留');

  // 淘汰结果要记进 data/evicted.json，云盘同步据此跳过（否则明晚又拉回来）
  const evictedFile = path.join(dataDir, 'evicted.json');
  const evDeadline = Date.now() + 5000;
  while (Date.now() < evDeadline && !fs.existsSync(evictedFile)) {
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(fs.existsSync(evictedFile), true, '应写出 evicted.json');
  const evicted = JSON.parse(fs.readFileSync(evictedFile, 'utf8')).files;
  assert.ok(evicted && evicted['ts/old.ts'], `evicted.json 应包含 ts/old.ts：${JSON.stringify(evicted)}`);
  assert.equal(evicted['ts/new.ts'], undefined, '保留的文件不应出现在淘汰记录里');
});
