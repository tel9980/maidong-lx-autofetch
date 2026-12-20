'use strict';
/** 伴奏切换增益矩阵单测：原唱直通 / 伴奏 L-R 抵消中置人声。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { vocalGains } = require('../web-tv/assets/vocal');

test('原唱模式：L→L、R→R 直通，无串扰', () => {
  const g = vocalGains(true);
  assert.deepEqual(g, { gLL: 1, gRL: 0, gLR: 0, gRR: 1 });
});

test('伴奏模式：左右输出均为 L-R，抵消居中人声', () => {
  const g = vocalGains(false);
  assert.deepEqual(g, { gLL: 1, gRL: -1, gLR: 1, gRR: -1 });
  // L = AL + V, R = AR + V
  const AL = 0.6, AR = -0.3, V = 0.4;
  const L = AL + V, R = AR + V;
  const outL = g.gLL * L + g.gRL * R;
  const outR = g.gLR * L + g.gRR * R;
  assert.ok(Math.abs(outL - (AL - AR)) < 1e-9, '左声道人声被抵消');
  assert.ok(Math.abs(outR - (AL - AR)) < 1e-9, '右声道人声被抵消');
});
