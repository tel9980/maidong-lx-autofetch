'use strict';
/**
 * 全局下载并发预算：server 代理缓存、cache 自动缓存、bulk 批量下载共享同一个上限，
 * 避免三套并发池各拉各的，把带宽 / 磁盘 / 上游同时打满。
 *
 * 环境变量：DOWNLOAD_BUDGET 全局同时进行的网络下载连接上限（默认 8）。
 */

const { createSemaphore } = require('./server-utils');

const MAX = Math.max(1, Math.floor(Number(process.env.DOWNLOAD_BUDGET || 8) || 8));
const sem = createSemaphore(MAX);

/** 获取一个下载名额；默认最多等 120s，超时抛错（调用方自行回 503 / 跳过）。 */
function acquire(timeoutMs = 120000) {
  return sem.acquire(timeoutMs);
}

function release() { sem.release(); }

function stats() { return sem.stats(); }

module.exports = { acquire, release, stats, MAX };
