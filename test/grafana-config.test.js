'use strict';
/**
 * Grafana/Prometheus 配置一致性测试：
 * 1) dashboard.json / alerts.yml 语法合法；
 * 2) 看板与告警里引用的每个 maidong_* 指标，都必须由 server.js 的 /metrics 真正暴露；
 * 3) README 的指标表与 /metrics 暴露集合一致（防止文档漂移）。
 *
 * 用静态解析 server.js 源码而非启动真实服务，测试零依赖、毫秒级。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const DASH = path.join(ROOT, 'docs/grafana/dashboard.json');
const ALERTS = path.join(ROOT, 'docs/grafana/alerts.yml');
const README = path.join(ROOT, 'docs/grafana/README.md');
const SERVER = path.join(ROOT, 'server.js');

/** 从 server.js 的 sendPrometheus 函数体里抽出所有 `maidong_xxx` 指标名。 */
function exposedMetrics() {
  const src = fs.readFileSync(SERVER, 'utf8');
  const fn = src.match(/function sendPrometheus\(req, res\)[\s\S]*?\n}/);
  assert.ok(fn, '未找到 sendPrometheus 函数');
  const names = new Set();
  // 匹配模板字符串与字符串里的 maidong_xxx（指标名由字母数字下划线组成）
  for (const m of fn[0].matchAll(/maidong_[a-z0-9_]+/g)) names.add(m[0]);
  return names;
}

/** 从任意文本里抽出 promql 表达式中引用的 maidong_* 指标名。 */
function referencedMetrics(text) {
  return new Set([...text.matchAll(/maidong_[a-z0-9_]+/g)].map((m) => m[0]));
}

test('dashboard.json 是合法 JSON 且含面板与数据源模板', () => {
  const dash = JSON.parse(fs.readFileSync(DASH, 'utf8'));
  assert.ok(Array.isArray(dash.panels) && dash.panels.length > 0, 'dashboard 应有 panels');
  assert.ok(dash.templating && Array.isArray(dash.templating.list), 'dashboard 应有 templating.list');
  assert.ok(dash.title, 'dashboard 应有 title');
});

test('alerts.yml 结构与关键字段合法', () => {
  const text = fs.readFileSync(ALERTS, 'utf8');
  assert.ok(/^groups:/m.test(text), '应有 groups 顶层键');
  assert.ok(/^\s+- alert:/m.test(text), '应至少有一条 alert');
  assert.ok(/^\s+expr:/m.test(text), 'alert 应有 expr');
  assert.ok(!/\t/.test(text), 'YAML 不应含 tab 缩进');
});

test('看板引用的所有指标都由 /metrics 暴露', () => {
  const dash = JSON.parse(fs.readFileSync(DASH, 'utf8'));
  const exprs = [];
  const walk = (panels) => {
    for (const p of panels || []) {
      for (const t of p.targets || []) if (t.expr) exprs.push(t.expr);
      walk(p.panels);
    }
  };
  walk(dash.panels);
  assert.ok(exprs.length > 0, '应至少解析出一个查询表达式');
  const exposed = exposedMetrics();
  const refs = referencedMetrics(exprs.join('\n'));
  for (const name of refs) {
    assert.ok(exposed.has(name), `看板引用了 /metrics 未暴露的指标: ${name}`);
  }
});

test('告警引用的所有指标都由 /metrics 暴露', () => {
  const text = fs.readFileSync(ALERTS, 'utf8');
  const exposed = exposedMetrics();
  const refs = referencedMetrics(text);
  for (const name of refs) {
    assert.ok(exposed.has(name), `告警引用了 /metrics 未暴露的指标: ${name}`);
  }
});

test('README 指标表列出的指标都由 /metrics 暴露', () => {
  const text = fs.readFileSync(README, 'utf8');
  const exposed = exposedMetrics();
  const refs = referencedMetrics(text);
  refs.delete('maidong_xxx'); // 文档里的格式占位符，非真实指标
  // README 里也会提到 promql 片段，均应在暴露集合内
  for (const name of refs) {
    assert.ok(exposed.has(name), `README 指标表列出了未暴露的指标: ${name}`);
  }
});

test('/metrics 暴露的指标在看板/README 至少一处被记录（无孤儿指标）', () => {
  const exposed = [...exposedMetrics()];
  const dash = fs.readFileSync(DASH, 'utf8');
  const readme = fs.readFileSync(README, 'utf8');
  const alerts = fs.readFileSync(ALERTS, 'utf8');
  const documented = referencedMetrics(dash + '\n' + readme + '\n' + alerts);
  // 条件指标（磁盘/缓存）允许只在 README 提及，这里只要求大多数被引用
  const orphans = exposed.filter((m) => !documented.has(m));
  assert.deepEqual(orphans, [], `有指标未被任何文档/看板记录: ${orphans.join(', ')}`);
});
