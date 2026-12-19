'use strict';
/**
 * 直播源加载/解析/持久化模块 —— 从订阅地址拉取 live.m3u，解析成频道表，定时刷新。
 * 零 npm 依赖，Node >= 18（沿用全局 fetch）。供 server.js 调用。
 *
 * 环境变量：
 *   LIVE_SOURCE_URL   m3u 订阅地址（逗号分隔可多个回退），默认 https://hy.663.de5.net/live.m3u
 *                     也可 file:// 绝对路径指向本地 m3u（便于离线/调试）
 *   LIVE_REFRESH_HOURS 刷新间隔（小时），默认 24
 *   LIVE_FETCH_TIMEOUT 单次拉取超时毫秒，默认 30000
 *   LIVE_FETCH_MAXBYTES 单次拉取最大字节，默认 8MiB
 *   LIVE_CACHE_PATH   解析结果缓存路径，默认 <DATA_DIR>/live/channels.json
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');

const DEFAULT_URL = 'https://raw.githubusercontent.com/tel9980/LunaTV-config/main/live.m3u,https://hy.663.de5.net/live.m3u';

function parseM3U(text) {
  const lines = String(text).replace(/\r/g, '').split('\n');
  const channels = [];
  const seen = new Set(); // 按播放 URL 去重（订阅里常有同一 URL 多个名称）
  let pending = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    if (line.startsWith('#EXTINF:')) {
      const rest = line.slice(8);
      const comma = rest.lastIndexOf(',');
      const attrsPart = comma >= 0 ? rest.slice(0, comma) : rest;
      const name = (comma >= 0 ? rest.slice(comma + 1) : '').trim();
      const attrs = {};
      const re = /([\w-]+)="([^"]*)"/g;
      let m;
      while ((m = re.exec(attrsPart))) attrs[m[1]] = m[2];
      pending = {
        name: name || attrs['tvg-name'] || '未命名',
        group: attrs['group-title'] || '未分类',
        id: attrs['tvg-id'] || '',
        logo: attrs['tvg-logo'] || '',
        url: '',
      };
      continue;
    }
    if (line.startsWith('#')) continue; // #EXTM3U、#KODIPROP、#EXTGRP 等忽略
    if (pending) {
      if (/^https?:\/\//i.test(line)) {
        if (!seen.has(line)) {
          seen.add(line);
          channels.push({ ...pending, url: line });
        }
      }
      pending = null;
    }
  }
  return channels;
}

function fetchViaModule(url, timeout, maxBytes) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch (e) { return reject(e); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return reject(new Error('unsupported protocol'));
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request({
      hostname: u.hostname,
      port: u.port || undefined,
      path: u.pathname + u.search,
      method: 'GET',
      headers: { 'User-Agent': 'MaidongKTV-Live/1.0', Accept: 'text/plain,*/*' },
      timeout,
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        try { return resolve(fetchViaModule(new URL(res.headers.location, u).toString(), timeout, maxBytes)); }
        catch (e) { return reject(e); }
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('上游 HTTP ' + res.statusCode)); }
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > maxBytes) { req.destroy(new Error('订阅文件过大')); return; }
        chunks.push(c);
      });
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('拉取超时')));
    req.on('error', reject);
    req.end();
  });
}

async function fetchText(url, timeout, maxBytes) {
  if (url.startsWith('file://')) {
    return fs.promises.readFile(new URL(url).pathname, 'utf8');
  }
  return fetchViaModule(url, timeout, maxBytes);
}

class LiveSource {
  constructor(opts = {}) {
    this.dataDir = opts.dataDir || process.env.DATA_DIR || path.join(__dirname, '..', 'data');
    this.cachePath = process.env.LIVE_CACHE_PATH || path.join(this.dataDir, 'live', 'channels.json');
    this.urls = (process.env.LIVE_SOURCE_URL || DEFAULT_URL).split(',').map((s) => s.trim()).filter(Boolean);
    this.refreshMs = Math.max(1, Number(process.env.LIVE_REFRESH_HOURS || 24)) * 3600 * 1000;
    this.timeout = Number(process.env.LIVE_FETCH_TIMEOUT || 30000);
    this.maxBytes = Number(process.env.LIVE_FETCH_MAXBYTES || 8 * 1024 * 1024);
    this.channels = [];
    this.groups = [];
    this.meta = { source: '', fetchedAt: null, count: 0, error: null };
    this._timer = null;
    this._allowed = new Set(); // URL 白名单，反代 O(1) 校验
    this._byGroup = new Map(); // group → 频道数组，分组过滤 O(1)
  }

  _setChannels(channels) {
    // 预计算小写字段，避免每次 list() 过滤都 toLowerCase
    this.channels = channels.map((c) => ({
      ...c,
      _name: String(c.name || '').toLowerCase(),
      _group: String(c.group || '').toLowerCase(),
    }));
    this.groups = this._buildGroups(this.channels);
    this._allowed = new Set(this.channels.map((c) => c.url));
    this._byGroup = new Map();
    for (const c of this.channels) {
      const arr = this._byGroup.get(c.group);
      if (arr) arr.push(c); else this._byGroup.set(c.group, [c]);
    }
  }

  async loadFromCache() {
    try {
      const cached = JSON.parse(fs.readFileSync(this.cachePath, 'utf8'));
      if (Array.isArray(cached.channels)) {
        this._setChannels(cached.channels);
        this.meta = cached.meta || this.meta;
        console.log(`[live] 从缓存加载 ${this.channels.length} 个频道`);
        return true;
      }
    } catch (e) { /* 无缓存或缓存损坏 */ }
    return false;
  }

  _buildGroups(channels) {
    const counts = new Map();
    channels.forEach((c) => counts.set(c.group, (counts.get(c.group) || 0) + 1));
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([name, count]) => ({ name, count }));
  }

  /** 并发去重：定时器、启动加载、手动刷新撞在一起时复用同一个 in-flight Promise */
  refresh() {
    if (this._refreshing) return this._refreshing;
    this._refreshing = this._doRefresh().finally(() => { this._refreshing = null; });
    return this._refreshing;
  }

  /** 失败后的短周期退避重试（5min 起，最长 30min），避免刷新失败后要等满 24 小时 */
  _scheduleRetry() {
    if (this._retryTimer) return;
    const delay = Math.min(5 * 60 * 1000 * Math.pow(2, this._fails || 0), 30 * 60 * 1000);
    this._retryTimer = setTimeout(() => {
      this._retryTimer = null;
      this.refresh().catch(() => {});
    }, delay);
    if (this._retryTimer.unref) this._retryTimer.unref();
    console.warn(`[live] ${Math.round(delay / 1000)}s 后重试拉取`);
  }

  async _doRefresh() {
    let lastErr = null;
    for (const url of this.urls) {
      try {
        console.log(`[live] 拉取订阅: ${url}`);
        const text = await fetchText(url, this.timeout, this.maxBytes);
        const channels = parseM3U(text);
        if (channels.length < 10) throw new Error('解析出的频道数过少: ' + channels.length);
        this._setChannels(channels);
        this.meta = { source: url, fetchedAt: new Date().toISOString(), count: channels.length, error: null };
        fs.mkdirSync(path.dirname(this.cachePath), { recursive: true });
        // 原子写：先写临时文件再 rename，避免刷新途中被 kill 写坏缓存
        const tmp = this.cachePath + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify({ meta: this.meta, channels }), 'utf8');
        fs.renameSync(tmp, this.cachePath);
        console.log(`[live] 已更新 ${channels.length} 个频道，${this.groups.length} 个分组`);
        this._fails = 0;
        if (this._retryTimer) { clearTimeout(this._retryTimer); this._retryTimer = null; }
        return true;
      } catch (e) {
        lastErr = e;
        console.error(`[live] 拉取失败 ${url}:`, e.message);
      }
    }
    this.meta = { ...this.meta, error: lastErr ? lastErr.message : '未知错误', fetchedAt: this.meta.fetchedAt };
    this._fails = (this._fails || 0) + 1;
    this._scheduleRetry();
    return false;
  }

  /** 频道列表（可按分组/关键字过滤） */
  list({ group, keyword, limit = 3000 } = {}) {
    let list = this.channels;
    if (group && group !== '全部') list = this._byGroup.get(group) || [];
    if (keyword) {
      const kw = String(keyword).toLowerCase();
      list = list.filter((c) => c._name.includes(kw) || c._group.includes(kw));
    }
    return { channels: list.slice(0, limit), total: list.length, groups: this.groups, meta: this.meta };
  }

  /** 反代时校验 URL 是否在频道表内，防 SSRF（O(1)） */
  isAllowed(url) {
    return this._allowed.has(url);
  }

  start() {
    this.loadFromCache().then(() => this.refresh());
    this._timer = setInterval(() => this.refresh(), this.refreshMs);
    if (this._timer.unref) this._timer.unref();
  }
}

module.exports = { LiveSource, parseM3U };
