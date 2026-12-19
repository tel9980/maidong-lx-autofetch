'use strict';
// 全局下载预算：优先级（interactive > normal > bulk）与 bulk 预留名额
process.env.DOWNLOAD_BUDGET = '2';
process.env.DOWNLOAD_RESERVED = '1';
const test = require('node:test');
const assert = require('node:assert/strict');
const dl = require('../src/dl-budget');

test('dl-budget: 点播优先于排队中的批量，且批量不能占满预留名额', async () => {
  // bulkMax = 2 - 1 = 1
  await dl.acquire(1000, 'bulk');            // active=1, activeBulk=1
  await dl.acquire(1000, 'interactive');     // active=2（满）
  const order = [];
  const pBulk = dl.acquire(2000, 'bulk').then(() => order.push('bulk'));
  const pInt = dl.acquire(2000, 'interactive').then(() => order.push('interactive'));
  // 释放一个名额：等待者里 interactive 优先级更高，先拿到
  dl.release('interactive');
  await pInt;
  assert.deepEqual(order, ['interactive']);
  // 批量名额仍被占着，pBulk 不能立刻拿到；再释放一次后才轮到 bulk
  dl.release('bulk');
  await pBulk;
  assert.deepEqual(order, ['interactive', 'bulk']);
  dl.release('bulk');        // pBulk 拿到名额，占的是 bulk 名额
  dl.release('interactive'); // pInt 拿到名额，占的是 interactive 名额
  assert.equal(dl.stats().active, 0);
});

test('dl-budget: 等不到名额时超时 reject，不泄漏计数', async () => {
  process.env.DOWNLOAD_BUDGET = '2';
  await dl.acquire(1000, 'interactive');
  await dl.acquire(1000, 'interactive');
  await assert.rejects(dl.acquire(50, 'interactive'), /队列繁忙/);
  dl.release('interactive');
  dl.release('interactive');
  assert.equal(dl.stats().active, 0);
  assert.equal(dl.stats().waiting, 0);
});
