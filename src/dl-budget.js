'use strict';
/**
 * 全局下载并发预算：server 代理缓存（点播）、cache 自动缓存、bulk 批量下载共享同一个上限，
 * 避免三套并发池各拉各的，把带宽 / 磁盘 / 上游同时打满。
 *
 * 三级优先级：interactive（点播） > normal（自动缓存） > bulk（批量）
 * 批量下载最多占用 MAX - DOWNLOAD_RESERVED 个名额，给点播留出余量，
 * 避免批量任务占满名额后电视点播一直排队直到超时。
 *
 * 环境变量：
 *   DOWNLOAD_BUDGET    全局同时进行的网络下载连接上限（默认 8）
 *   DOWNLOAD_RESERVED  给点播预留的名额（默认 2，最大 MAX-1）
 */

const PRIORITY_RANK = { interactive: 0, normal: 1, bulk: 2 };

const MAX = Math.max(1, Math.floor(Number(process.env.DOWNLOAD_BUDGET || 8) || 8));
const RESERVED = Math.min(MAX - 1, Math.max(0, Number(process.env.DOWNLOAD_RESERVED ?? 2)));
const BULK_MAX = Math.max(1, MAX - RESERVED);

let active = 0;
let activeBulk = 0;
const waiters = []; // { resolve, reject, timer, priority }

function normPriority(priority) {
  return PRIORITY_RANK[priority] !== undefined ? priority : 'normal';
}

function canGrant(priority) {
  if (active >= MAX) return false;
  if (priority === 'bulk' && activeBulk >= BULK_MAX) return false;
  return true;
}

function grant(waiter) {
  if (waiter.timer) clearTimeout(waiter.timer);
  active += 1;
  if (waiter.priority === 'bulk') activeBulk += 1;
  waiter.resolve();
}

/** 获取一个下载名额；默认最多等 120s，超时抛错（调用方自行回 503 / 跳过）。 */
function acquire(timeoutMs = 120000, priority = 'normal') {
  const p = normPriority(priority);
  if (canGrant(p)) {
    active += 1;
    if (p === 'bulk') activeBulk += 1;
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const waiter = { resolve, reject, timer: null, priority: p };
    if (timeoutMs > 0) {
      waiter.timer = setTimeout(() => {
        const i = waiters.indexOf(waiter);
        if (i >= 0) {
          waiters.splice(i, 1);
          reject(new Error('下载队列繁忙，请稍后重试'));
        }
      }, timeoutMs);
      if (waiter.timer.unref) waiter.timer.unref();
    }
    // 按优先级插入（同级 FIFO）
    const rank = PRIORITY_RANK[p];
    let idx = waiters.length;
    for (let i = 0; i < waiters.length; i++) {
      if (PRIORITY_RANK[waiters[i].priority] > rank) { idx = i; break; }
    }
    waiters.splice(idx, 0, waiter);
  });
}

function release(priority = 'normal') {
  const p = normPriority(priority);
  active = Math.max(0, active - 1);
  if (p === 'bulk') activeBulk = Math.max(0, activeBulk - 1);
  // 名额转交给最高优先级、且当前可授予的等待者
  for (let i = 0; i < waiters.length; i++) {
    const w = waiters[i];
    if (canGrant(w.priority)) {
      waiters.splice(i, 1);
      grant(w);
      break;
    }
  }
}

function stats() {
  return { active, waiting: waiters.length, max: MAX, activeBulk, bulkMax: BULK_MAX, reserved: RESERVED };
}

module.exports = { acquire, release, stats, MAX };
