'use strict';
/**
 * Dockerfile 依赖校验：
 * 从 server.js 出发沿相对 require 求闭包，断言每个运行时文件都被 Dockerfile 的 COPY 覆盖
 * （本地 COPY 显式文件/目录，或 `COPY --from=upstream ...` 带入的 src/、web/ 目录）。
 *
 * 为什么需要：单测在源码目录直接跑时缺文件问题看不出来，只有镜像构建/启动才暴露
 * （例：server.js require('./package.json') 但 Dockerfile 漏了 COPY package.json）。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const DOCKERFILE = fs.readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8');

function normPosix(p) {
  return path.posix.normalize(String(p).replace(/^\.\//, '').replace(/^\//, ''));
}

function parseCopyLines() {
  const entries = [];
  for (const raw of DOCKERFILE.split('\n')) {
    const line = raw.trim();
    if (!line.startsWith('COPY ')) continue;
    const tokens = line.split(/\s+/).slice(1);
    let from = null;
    const args = [];
    for (const t of tokens) {
      if (t.startsWith('--from=')) from = t.slice('--from='.length);
      else if (t.startsWith('--')) continue;
      else args.push(t);
    }
    if (args.length < 2) continue;
    entries.push({ from, sources: args.slice(0, -1), target: args[args.length - 1] });
  }
  return entries;
}

function buildCoverage() {
  const exact = new Set();
  const dirs = [];
  for (const c of parseCopyLines()) {
    for (const srcToken of c.sources) {
      const rel = c.from === 'upstream' ? srcToken.replace(/^\/upstream\//, '') : srcToken;
      const localPath = path.join(ROOT, rel);
      let isDir = rel.endsWith('/');
      try { isDir = isDir || fs.statSync(localPath).isDirectory(); } catch (_) { /* 上游路径本地可能不存在 */ }
      if (!isDir) {
        const dest = c.target.endsWith('/') ? c.target + path.basename(rel) : c.target;
        exact.add(normPosix(dest));
      } else {
        const dst = normPosix(c.target);
        dirs.push(dst.endsWith('/') ? dst : dst + '/');
      }
    }
  }
  return { exact, dirs };
}

function isCovered(rel, cov) {
  if (cov.exact.has(rel)) return true;
  return cov.dirs.some((d) => rel === d.slice(0, -1) || rel.startsWith(d));
}

function resolveRequire(fromRel, spec) {
  const base = normPosix(path.posix.join(path.posix.dirname(fromRel), spec));
  for (const cand of [base, base + '.js', base + '.json', base + '/index.js']) {
    const abs = path.join(ROOT, cand);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) return cand;
  }
  return null;
}

function runtimeClosure() {
  const seen = new Set();
  const queue = ['server.js'];
  const missing = [];
  while (queue.length) {
    const rel = queue.shift();
    if (seen.has(rel)) continue;
    seen.add(rel);
    if (!rel.endsWith('.js')) continue;
    // 去掉注释再扫：文件头用法示例里可能写着 require('./src/xxx')
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|\s)\/\/.*$/gm, '$1');
    const re = /require\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g;
    let m;
    while ((m = re.exec(src))) {
      const dep = resolveRequire(rel, m[1]);
      if (!dep) { missing.push(`${rel} -> ${m[1]}`); continue; }
      if (!seen.has(dep)) queue.push(dep);
    }
  }
  return { files: [...seen], missing };
}

test('Dockerfile: server.js 运行时 require 闭包中每个文件都被 COPY 覆盖', () => {
  const cov = buildCoverage();
  const { files, missing } = runtimeClosure();
  assert.deepEqual(missing, [], `存在无法解析的相对 require: ${missing.join('; ')}`);
  const uncovered = files.filter((f) => !isCovered(f, cov));
  assert.deepEqual(uncovered, [], `这些运行时文件没有出现在 Dockerfile COPY 里: ${uncovered.join(', ')}`);
});

test('Dockerfile: package.json 必须本地 COPY（上游目录不含它，server.js 运行时读取 version）', () => {
  const cov = buildCoverage();
  assert.ok(cov.exact.has('package.json'), 'Dockerfile 缺少 COPY package.json ./package.json');
  const { files } = runtimeClosure();
  assert.ok(files.includes('package.json'), 'server.js 应通过 require("./package.json") 读取版本号');
});

test('Dockerfile: 每个本地 COPY 源文件都存在且目标为非空路径', () => {
  for (const c of parseCopyLines()) {
    if (c.from) continue;
    for (const s of c.sources) {
      assert.ok(fs.existsSync(path.join(ROOT, s)), `COPY 源文件不存在: ${s}`);
    }
    assert.ok(c.target && c.target !== '.', `COPY 缺少目标路径: ${c.sources.join(' ')}`);
  }
});
