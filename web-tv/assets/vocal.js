(function (global) {
  'use strict';
  /**
   * 原唱/伴奏即时切换——增益矩阵（纯函数，便于单测）。
   *
   * 原理：绝大多数流行音轨的人声是居中 panning 的，即
   *   L = A_L + V,  R = A_R + V   （V 为居中人声，A 为左右声道伴奏）
   * 把左右声道相减即可抵消人声：
   *   L - R = A_L - A_R
   * 这就是无需预处理、零算力的「中置消除」伴奏方案。
   *
   * 增益矩阵四个量：
   *   gLL: L → 输出左   gRL: R → 输出左
   *   gLR: L → 输出右   gRR: R → 输出右
   * 原唱：L/R 直通（gLL=1,gRR=1，其余 0）。
   * 伴奏：左右输出均为 L-R（中置人声抵消）。
   */
  function vocalGains(on) {
    return on
      ? { gLL: 1, gRL: 0, gLR: 0, gRR: 1 }
      : { gLL: 1, gRL: -1, gLR: 1, gRR: -1 };
  }

  const api = { vocalGains };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (global) global.VocalKaraoke = api;
})(typeof window !== 'undefined' ? window : globalThis);
