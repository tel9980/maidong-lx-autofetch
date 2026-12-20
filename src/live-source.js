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
 *   LIVE_TRUSTED_HOSTS 可选的可信域名白名单（逗号分隔）；未配置时只做新旧相对比较
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const { assertPublicUrl, fetchWithSafeRedirects, MAX_REDIRECTS } = require('./url-safety');

const DEFAULT_URL = 'https://raw.githubusercontent.com/tel9980/LunaTV-config/main/live.m3u,https://hy.663.de5.net/live.m3u';
const MIN_COUNT_RATIO = 0.6;        // 新频道数低于旧数据的 60% 视为数量骤降
const MIN_HOST_OVERLAP_RATIO = 0.2; // 新旧 host 集合 Jaccard 重合度低于 20% 视为域名突变

function hostOf(url) {
  try {
    const u = new URL(String(url));
    return (u.hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
  } catch (_) {
    return '';
  }
}

function hostSet(channels) {
  const set = new Set();
  for (const c of Array.isArray(channels) ? channels : []) {
    const h = hostOf(c && c.url);
    if (h) set.add(h);
  }
  return set;
}

function normalizeTrustedHosts(value) {
  if (value == null) return new Set();
  if (value instanceof Set) return new Set([...value].map((s) => String(s).trim().toLowerCase()).filter(Boolean));
  const arr = Array.isArray(value) ? value : String(value).split(',');
  return new Set(arr.map((s) => String(s).trim().toLowerCase()).filter(Boolean));
}

/**
 * 纯判定：订阅结果是否疑似被劫持/污染。返回 null 表示正常，否则返回中文拒绝原因。
 * 无旧数据（首次拉取）时跳过基于基线的相对判断；不硬编码任何公网白名单。
 * opts.trustedHosts 可选：逗号分隔字符串 / 数组 / Set，显式配置后名单外 host 一律拒绝。
 */
function looksCorrupt(newChannels, oldChannels, opts = {}) {
  const next = Array.isArray(newChannels) ? newChannels : [];
  const prev = Array.isArray(oldChannels) ? oldChannels : [];
  const newHosts = hostSet(next);

  // 白名单是显式策略，与是否有基线无关，优先检查
  const allow = normalizeTrustedHosts(opts.trustedHosts);
  if (allow.size) {
    const bad = [...newHosts].filter((h) => !allow.has(h));
    if (bad.length) return '出现非白名单域名：' + bad.slice(0, 5).join(', ');
  }

  if (!prev.length) return null; // 首次拉取：只由调用方的 >= 10 条门槛把关

  if (next.length < prev.length * MIN_COUNT_RATIO) {
    return `频道数骤降：${prev.length} → ${next.length}（低于 ${Math.round(MIN_COUNT_RATIO * 100)}%）`;
  }

  const oldHosts = hostSet(prev);
  if (!newHosts.size) return '新频道 URL 无有效 host';
  if (!oldHosts.size) return null; // 旧数据没有可解析 host，无从做相对比较

  let overlap = 0;
  for (const h of newHosts) if (oldHosts.has(h)) overlap++;
  const union = new Set([...oldHosts, ...newHosts]).size;
  const ratio = union ? overlap / union : 0;
  if (ratio < MIN_HOST_OVERLAP_RATIO) {
    return `域名集合突变：新旧 host 重合度 ${(ratio * 100).toFixed(1)}%（低于 ${Math.round(MIN_HOST_OVERLAP_RATIO * 100)}%）`;
  }
  return null;
}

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

async function fetchViaModule(url, timeout, maxBytes) {
  // LIVE_SOURCE_URL 常是用户自建内网订阅：默认允许私网（但仍禁 169.254.169.254），
  // 每跳协议校验 + 5 跳上限 + 公网/私网检查统一由 url-safety 处理。
  const allowPrivate = !/^(0|false|no|off)$/i.test(String(process.env.LIVE_ALLOW_PRIVATE_HOSTS || ''));
  const r = await fetchWithSafeRedirects(url, {
    timeout, maxBytes, maxRedirects: MAX_REDIRECTS, allowPrivate,
    headers: { 'User-Agent': 'MaidongKTV-Live/1.0', Accept: 'text/plain,*/*' },
  });
  if (r.statusCode !== 200) throw new Error('上游 HTTP ' + r.statusCode);
  return r.buffer.toString('utf8');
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
    this.trustedHosts = normalizeTrustedHosts(process.env.LIVE_TRUSTED_HOSTS); // 可选可信域名白名单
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
        // 整体替换前做健全性校验：被拒时抛错走统一 catch，保留旧 channels/groups 且不写缓存
        const corruptReason = looksCorrupt(channels, this.channels, { trustedHosts: this.trustedHosts });
        if (corruptReason) throw new Error('订阅内容疑似异常，已保留旧数据：' + corruptReason);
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

module.exports = { LiveSource, parseM3U, looksCorrupt };
