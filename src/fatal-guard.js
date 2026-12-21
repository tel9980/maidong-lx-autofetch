'use strict';
/**
 * 进程级异常兜底：记录未捕获异常 / 未处理拒绝，并在退出前尽力落盘关键状态。
 *
 * 行为（与原先 server.js 内联逻辑对齐并补上落盘）：
 * - 窗口期（默认 10 分钟）内计数；
 * - 每次异常都调用 flush()（带超时），避免崩溃瞬间丢掉 debounce 中的队列/索引；
 * - 窗口内超过阈值后，flush 完成（或超时）再以 exit(1) 退出，让 Docker 重启而不是带病运行。
 */

function withTimeout(promise, ms, log) {
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => {
      if (log) log('[fatal] 落盘超时，继续退出');
      resolve();
    }, ms);
    if (timer.unref) timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function createFatalHandler(options = {}) {
  const maxFatal = options.maxFatal ?? 5;
  const windowMs = options.windowMs ?? 10 * 60 * 1000;
  const flushTimeoutMs = options.flushTimeoutMs ?? 3000;
  const exit = options.exit || ((code) => process.exit(code));
  const log = options.log || console.error;
  const flush = options.flush || (() => {});
  const now = options.now || (() => Date.now());

  let events = [];
  let flushing = null;

  /** 并发触发时共用同一次落盘；每次调用都带超时，flush 卡死也不会挡住退出。 */
  function flushOnce() {
    if (!flushing) {
      flushing = Promise.resolve()
        .then(() => flush())
        .catch((e) => log('[fatal] 退出前落盘失败:', e && e.message ? e.message : e))
        .finally(() => { flushing = null; });
    }
    return withTimeout(flushing, flushTimeoutMs, log);
  }

  async function onFatal(type, e) {
    const t = now();
    events = events.filter((x) => t - x <= windowMs);
    events.push(t);
    log(`[${type}]`, e);
    await flushOnce();
    if (events.length > maxFatal) {
      log(`[fatal] 10 分钟内 ${type} 等未捕获异常 ${events.length} 次（>${maxFatal}），进程退出以便重启恢复`);
      exit(1);
    }
  }

  return {
    onFatal,
    flushOnce,
    get count() { return events.length; },
  };
}

module.exports = { createFatalHandler };
