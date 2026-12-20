'use strict';
/**
 * 本地缓存 LRU 淘汰的纯逻辑（不碰磁盘，便于单测）。
 *
 * 目标：小主机只把本地当「缓存」，超出上限就删「最久没唱」的文件；
 * 删的永远是本地副本，云盘原件与在线音源不受影响，下次点歌会重新缓存。
 *
 * 条目形如 { size, at, protected? }：
 *   size     文件字节数
 *   at       最近一次使用时间（毫秒时间戳；歌曲取 lastAccessAt||cachedAt，MV 取文件 mtime）
 *   protected 正在队列里/正在下载/正在播放，本次不淘汰
 */

/**
 * @param {Array<{size?:number, at?:number, protected?:boolean}>} entries
 * @param {number} maxBytes 0 或非正数表示不限制
 * @param {{targetRatio?: number}} [opts] 淘汰到上限的多少比例（默认 0.9，留出缓冲避免刚删完又超）
 * @returns {{total:number, remove:number[], freed:number, over:boolean, stillOver:boolean}}
 *   over = 淘汰前是否超限（需要动手）；stillOver = 按计划删完后是否仍超限（说明保护条目太多）
 */
function planEviction(entries, maxBytes, opts = {}) {
  const list = Array.isArray(entries) ? entries : [];
  const total = list.reduce((n, e) => n + Math.max(0, Number(e && e.size) || 0), 0);
  const limit = Number(maxBytes) || 0;
  if (limit <= 0 || total <= limit) {
    return { total, remove: [], freed: 0, over: false, stillOver: false };
  }
  const ratio = Number(opts.targetRatio);
  const target = Math.max(0, Math.floor(limit * (Number.isFinite(ratio) && ratio > 0 ? ratio : 0.9)));
  // 最久没用的排前面；at 相同则按体积小的先删（更快腾出空间）
  const order = list
    .map((e, i) => i)
    .sort((a, b) => {
      const da = Number(list[a] && list[a].at) || 0;
      const db = Number(list[b] && list[b].at) || 0;
      if (da !== db) return da - db;
      return (Number(list[a] && list[a].size) || 0) - (Number(list[b] && list[b].size) || 0);
    });
  const remove = [];
  let cur = total;
  let freed = 0;
  for (const i of order) {
    if (cur <= target) break;
    const e = list[i];
    if (!e || e.protected) continue;
    remove.push(i);
    const sz = Math.max(0, Number(e.size) || 0);
    cur -= sz;
    freed += sz;
  }
  return { total, remove, freed, over: true, stillOver: cur > limit };
}

module.exports = { planEviction };
