'use strict';
// node --test test/*.test.js
const test = require('node:test');
const assert = require('node:assert');

const { planEviction } = require('../src/cache-lru');

test('planEviction: 不设上限（0）或未超限时不淘汰', () => {
  const entries = [{ size: 100, at: 1 }, { size: 200, at: 2 }];
  assert.deepEqual(planEviction(entries, 0).remove, []);
  assert.equal(planEviction(entries, 0).over, false);
  const r = planEviction(entries, 1000);
  assert.deepEqual(r.remove, []);
  assert.equal(r.over, false);
  assert.equal(r.total, 300);
});

test('planEviction: 超限时先淘汰最久未使用的，淘汰到上限的 90%', () => {
  // 总量 300，上限 250 → 目标 225，需要释放 ≥75 → 删掉最旧的 100 就够
  const entries = [
    { size: 100, at: 1000 }, // 最旧
    { size: 200, at: 5000 },
  ];
  const r = planEviction(entries, 250);
  assert.deepEqual(r.remove, [0]);
  assert.equal(r.freed, 100);
  assert.equal(r.over, true);       // 淘汰前确实超限
  assert.equal(r.stillOver, false); // 删完回到上限内
});

test('planEviction: protected 条目不淘汰，跳过它继续删下一个', () => {
  const entries = [
    { size: 100, at: 1000, protected: true }, // 在播/在队列，跳过
    { size: 100, at: 2000 },
    { size: 100, at: 3000 },
  ];
  const r = planEviction(entries, 250);
  assert.deepEqual(r.remove, [1]);
  assert.equal(r.over, true);
  assert.equal(r.stillOver, false); // 删掉 100 后 200 ≤ 250，已回到上限内
});

test('planEviction: 全被保护时 stillOver 为 true（不假装已够）', () => {
  const entries = [{ size: 100, at: 1, protected: true }];
  const r = planEviction(entries, 50);
  assert.deepEqual(r.remove, []);
  assert.equal(r.over, true);
  assert.equal(r.stillOver, true);
});

test('planEviction: 同一时间戳时优先删体积小的（更快腾出空间）', () => {
  const entries = [
    { size: 10, at: 5 },
    { size: 500, at: 5 },
  ];
  const r = planEviction(entries, 400); // 总量 510 → 目标 360，删 10 不够，会再删 500
  assert.deepEqual(r.remove, [0, 1]);
  const r2 = planEviction([{ size: 10, at: 5 }, { size: 500, at: 5 }], 505); // 目标 454.5→454，删 10 后 500 仍超，再删 500
  assert.deepEqual(r2.remove, [0, 1]);
});

test('planEviction: 空数组 / 非法输入不抛异常', () => {
  assert.deepEqual(planEviction([], 100).remove, []);
  assert.deepEqual(planEviction(null, 100).remove, []);
  assert.deepEqual(planEviction([{ size: 'x', at: 'y' }], 100).total, 0);
});
