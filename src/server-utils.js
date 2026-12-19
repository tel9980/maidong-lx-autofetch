'use strict';
/**
 * 服务端通用小工具（纯函数，便于单测）
 *   - createSemaphore：带超时的并发信号量
 *   - pruneUrlCache / capMap：直链缓存清理与容量上限
 *   - etagFor：响应体 ETag（轮询接口 304 用）
 *   - rewriteLivePlaylist：直播 m3u8 相对地址改写为代理地址
 *   - freeBytes / checkFreeSpace：落盘前磁盘余量检查
 */

const crypto = require('crypto');
const fs = require('fs');

/** 带超时的并发信号量：acquire(timeoutMs) 超时 reject，release() 名额转交下一个等待者。 */
function createSemaphore(max) {
  max = Math.max(1, Math.floor(Number(max) || 1));
  let active = 0;
  const waiters = [];
  return {
    acquire(timeoutMs = 0) {
      if (active < max) { active++; return Promise.resolve(); }
      return new Promise((resolve, reject) => {
        const waiter = { resolve, reject, timer: null };
        if (timeoutMs > 0) {
          waiter.timer = setTimeout(() => {
            const i = waiters.indexOf(waiter);
            if (i >= 0) { waiters.splice(i, 1); reject(new Error('下载队列繁忙，请稍后重试')); }
          }, timeoutMs);
          if (waiter.timer.unref) waiter.timer.unref();
        }
        waiters.push(waiter);
      });
    },
    release() {
      const next = waiters.shift();
      if (next) {
        if (next.timer) clearTimeout(next.timer);
        next.resolve(); // 名额直接转交，active 不变
      } else {
        active = Math.max(0, active - 1);
      }
    },
    stats() { return { active, waiting: waiters.length, max }; },
  };
}

/** 删除 map 中超过 ttl 的过期条目（只删成功缓存；inflight 的 Promise 不碰）。 */
function pruneUrlCache(map, ttl) {
  const now = Date.now();
  let n = 0;
  for (const [k, v] of map) {
    if (now - v.at >= ttl) { map.delete(k); n++; }
  }
  return n;
}

/** 限制 Map 容量：超出时按插入顺序删最旧的条目（防长时间运行缓存无界增长）。 */
function capMap(map, max) {
  max = Math.max(1, Math.floor(Number(max) || 1));
  while (map.size > max) {
    const k = map.keys().next().value;
    if (k === undefined) break;
    map.delete(k);
  }
  return map.size;
}

/** 响应体 ETag：内容哈希，相同内容返回同一个值。 */
function etagFor(body) {
  return '"' + crypto.createHash('md5').update(body).digest('hex') + '"';
}

/**
 * 把 m3u8 里的相对 URI（分片 / KEY / MAP / 子 playlist）改写成代理 URL。
 * @param {string} text       m3u8 原文
 * @param {string} baseUrl    上游 URL（解析相对地址用）
 * @param {(absUrl:string)=>string} makeProxyUrl  绝对地址 → 代理地址
 */
function rewriteLivePlaylist(text, baseUrl, makeProxyUrl) {
  return String(text).replace(/\r/g, '').split('\n').map((line) => {
    const t = line.trim();
    if (!t || t.startsWith('#')) {
      // #EXT-X-KEY:METHOD=AES-128,URI="key.key" / #EXT-X-MAP:URI="init.mp4" / #EXT-X-PART:URI="..."
      if (/^#EXT-X-(KEY|MAP|PART):/.test(t)) {
        return line.replace(/URI="([^"]+)"/g, (m, val) => {
          let abs;
          try { abs = new URL(val, baseUrl).toString(); } catch (e) { return m; }
          return 'URI="' + makeProxyUrl(abs) + '"';
        });
      }
      return line;
    }
    let abs;
    try { abs = new URL(t, baseUrl).toString(); } catch (e) { return line; }
    if (!/^https?:\/\//.test(abs)) return line;
    return makeProxyUrl(abs);
  }).join('\n');
}

/** 目录所在分区的可用字节数；拿不到返回 null（不阻塞业务）。 */
async function freeBytes(dir) {
  try {
    const st = await fs.promises.statfs(dir);
    const bavail = Number(st.bavail);
    const bsize = Number(st.bsize);
    if (!Number.isFinite(bavail) || !Number.isFinite(bsize)) return null;
    return bavail * bsize;
  } catch (_) {
    return null;
  }
}

/** 落盘前磁盘余量检查：剩余字节 < minFreeBytes 时 ok=false。 */
async function checkFreeSpace(dir, minFreeBytes) {
  const free = await freeBytes(dir);
  if (free === null) return { ok: true, free: null };
  return { ok: free >= minFreeBytes, free };
}

module.exports = { createSemaphore, pruneUrlCache, capMap, etagFor, rewriteLivePlaylist, freeBytes, checkFreeSpace };
