'use strict';
/**
 * LX 音源自动拉取（可选模块，零依赖，只用 Node 内置模块）。
 *
 * 环境变量：
 *   LX_SOURCE_URL     在线 lx.js 地址，多个用英文逗号分隔（按顺序回退）；留空 = 不启用
 *   LX_REFRESH_HOURS  定时刷新间隔（小时），默认 24；0 = 仅启动拉一次
 *   LX_FETCH_TIMEOUT  单次拉取超时（毫秒），默认 30000
 *   LX_FETCH_MAXBYTES 脚本大小上限（字节），默认 8 MiB
 *   LX_RETRY_MAX      拉取失败后的指数退避重试次数，默认 4（30s→1m→2m→4m）
 *
 * 接入 server.js：
 *   const { startLxAutoFetch } = require('./src/lx-autofetch');
 *   startLxAutoFetch({ sandbox, LX_DIR, persistLx });
 *
 * 行为：先按 URL 顺序拉取 → 校验（sandbox.load 成功）→ 写入 /data/lx/script.js + meta.json；
 *       拉不到或校验不过就保留现有脚本（回退本地 script.js），绝不把能用的音源弄丢。
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');

function fetchText(urlStr, { timeout = 30000, maxBytes = 8 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    let target;
    try { target = new URL(urlStr); } catch (e) { return reject(new Error('URL 非法: ' + e.message)); }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
      return reject(new Error('不支持的协议: ' + target.protocol));
    }
    const lib = target.protocol === 'https:' ? https : http;
    const req = lib.get(target, {
      timeout,
      headers: { 'User-Agent': 'maidong-ktv-lx-autofetch/1.0', Accept: 'application/javascript,text/plain,*/*' },
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        let next;
        try { next = new URL(res.headers.location, target).toString(); } catch (_) { return reject(new Error('bad redirect')); }
        return fetchText(next, { timeout, maxBytes }).then(resolve, reject);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      const chunks = [];
      let size = 0;
      let tooBig = false;
      res.on('data', (c) => {
        size += c.length;
        if (size > maxBytes) { tooBig = true; req.destroy(new Error('脚本超过大小上限')); return; }
        chunks.push(c);
      });
      res.on('end', () => { if (!tooBig) resolve(Buffer.concat(chunks).toString('utf8')); });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('拉取超时')));
    req.on('error', reject);
  });
}

function looksLikeLxScript(text) {
  return typeof text === 'string' && text.length >= 32 &&
    /EVENT_NAMES|__lx_agg|lx\.on\s*\(|@name/i.test(text);
}

async function fetchFromAny(urls, opts) {
  let lastErr;
  for (const u of urls) {
    try {
      return { text: await fetchText(u, opts), url: u };
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('没有可用的 LX_SOURCE_URL');
}

async function loadLocal(sandbox, LX_DIR, log) {
  const p = path.join(LX_DIR, 'script.js');
  if (!fs.existsSync(p)) return false;
  try {
    const text = fs.readFileSync(p, 'utf8');
    const r = await sandbox.load(text);
    log(`[lx] 恢复本地音源脚本: ${r.ok ? '成功 ' + (r.name || '') : '失败 ' + r.error}`);
    return r.ok;
  } catch (e) {
    log('[lx] 恢复本地音源脚本异常:', e.message);
    return false;
  }
}

/**
 * 启动音源：远程优先 → 本地回退；并按 LX_REFRESH_HOURS 定时刷新。
 * resolve 时 sandbox.ready 反映最终是否有可用音源。
 */
function startLxAutoFetch({ sandbox, LX_DIR, persistLx, log = console }) {
  const urls = (process.env.LX_SOURCE_URL || '').split(',').map((s) => s.trim()).filter(Boolean);
  const refreshHours = Math.max(0, Number(process.env.LX_REFRESH_HOURS || 24) || 0);
  const timeout = Math.max(1000, Number(process.env.LX_FETCH_TIMEOUT || 30000) || 30000);
  const maxBytes = Math.max(1024, Number(process.env.LX_FETCH_MAXBYTES || 8 * 1024 * 1024) || 8 * 1024 * 1024);
  const statePath = path.join(LX_DIR, 'autofetch.json');
  const warn = (...a) => (log.warn ? log.warn(...a) : log(...a));
  const retryMax = Math.max(0, Number(process.env.LX_RETRY_MAX || 4) || 0);
  let retryTimer = null;
  let fails = 0;
  let inflight = null;

  /** 并发去重：定时器、重试、启动加载撞在一起时复用同一个 in-flight Promise */
  function refresh() {
    if (inflight) return inflight;
    inflight = doRefresh().finally(() => { inflight = null; });
    return inflight;
  }

  async function doRefresh() {
    if (!urls.length) return;
    try {
      const { text, url } = await fetchFromAny(urls, { timeout, maxBytes });
      if (!looksLikeLxScript(text)) throw new Error('拉取内容不像 LX 音源脚本');
      const r = await sandbox.load(text);
      if (!r.ok) throw new Error('脚本校验失败: ' + r.error);
      persistLx(text);
      fs.writeFileSync(statePath, JSON.stringify({
        sourceUrl: url,
        fetchedAt: new Date().toISOString(),
        bytes: Buffer.byteLength(text),
        name: r.name,
        sources: Object.keys(r.sources || {}),
      }, null, 2), 'utf8');
      log(`[lx-autofetch] 已更新音源: ${r.name || ''} (${Object.keys(r.sources || {}).length} 源, ${(Buffer.byteLength(text) / 1024).toFixed(0)}KB) ← ${url}`);
      fails = 0; // 成功后重置退避
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; } // 成功后清掉残留的重试定时器
    } catch (e) {
      fails++;
      warn(`[lx-autofetch] 拉取/校验失败，保留现有音源 (${fails} 次):`, e.message);
      scheduleRetry();
    }
  }

  function scheduleRetry() {
    if (fails > retryMax) return;
    const delay = Math.min(30 * 1000 * Math.pow(2, fails - 1), 8 * 60 * 1000);
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = setTimeout(() => { retryTimer = null; refresh(); }, delay);
    if (retryTimer.unref) retryTimer.unref();
    log(`[lx-autofetch] ${Math.round(delay / 1000)}s 后重试 (第 ${fails}/${retryMax} 次)`);
  }

  return (async () => {
    if (urls.length) await refresh();
    if (!sandbox.ready) await loadLocal(sandbox, LX_DIR, log);
    if (urls.length && refreshHours > 0) {
      setInterval(refresh, refreshHours * 3600 * 1000).unref?.();
      log(`[lx-autofetch] 每 ${refreshHours} 小时自动刷新；URL: ${urls.join(', ')}`);
    }
  })();
}

module.exports = { startLxAutoFetch, fetchText, looksLikeLxScript };
