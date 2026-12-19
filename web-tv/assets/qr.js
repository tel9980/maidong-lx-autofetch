'use strict';
/**
 * 极简 QR 码生成器（byte 模式，ECC L，版本 1–10，零依赖，约 250 行）。
 * 仅用于电视端「扫码点歌」把手机地址画成二维码；URL 一般在 100 字节内，v10-L 可放 271 字节。
 * 算法按 ISO/IEC 18004 实现：GF(256) Reed-Solomon、掩码择优（N1–N4 罚分）。
 */
(function (global) {
  const EXP = new Uint8Array(512), LOG = new Uint8Array(256);
  (function () {
    let x = 1;
    for (let i = 0; i < 255; i++) { EXP[i] = x; LOG[x] = i; x <<= 1; if (x & 0x100) x ^= 0x11d; }
    for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
  })();
  const gmul = (a, b) => (a === 0 || b === 0) ? 0 : EXP[LOG[a] + LOG[b]];

  // RS 纠错块表（版本 1–10，ECC L）：[块数, 每块总码字, 每块数据码字]，可多组
  const RS = [null,
    [[1, 26, 19]], [[1, 44, 34]], [[1, 70, 55]], [[1, 100, 80]], [[1, 134, 108]],
    [[2, 86, 68]], [[2, 98, 78]], [[2, 121, 97]], [[2, 146, 116]], [[2, 86, 68], [2, 87, 69]],
  ];
  // 对齐图案中心坐标（版本 1–10）
  const ALIGN = [null, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];

  function polyMul(a, b) {
    const r = new Array(a.length + b.length - 1).fill(0);
    for (let i = 0; i < a.length; i++) for (let j = 0; j < b.length; j++) r[i + j] ^= gmul(a[i], b[j]);
    return r;
  }
  function genPoly(n) {
    let g = [1];
    for (let i = 0; i < n; i++) g = polyMul(g, [1, EXP[i]]);
    return g;
  }
  function rsEncode(data, n) {
    const g = genPoly(n);
    const res = new Uint8Array(data.length + n);
    res.set(data);
    for (let i = 0; i < data.length; i++) {
      const f = res[i];
      if (!f) continue;
      for (let j = 0; j < g.length; j++) res[i + j] ^= gmul(g[j], f);
    }
    return Array.from(res.slice(data.length));
  }
  function dataCapacity(version) {
    const total = RS[version].reduce((s, b) => s + b[0] * b[2], 0);
    return version <= 9 ? total - 2 : total - 3; // 4 位模式 + 8/16 位长度
  }
  function pickVersion(n) {
    for (let v = 1; v <= 10; v++) if (n <= dataCapacity(v)) return v;
    return 0;
  }
  function codewords(bytes, version) {
    const blocks = RS[version];
    const totalData = blocks.reduce((s, b) => s + b[0] * b[2], 0);
    const bits = [];
    const push = (val, len) => { for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1); };
    push(4, 4); // byte mode
    push(bytes.length, version <= 9 ? 8 : 16);
    for (const b of bytes) push(b, 8);
    for (let i = 0; i < 4 && bits.length < totalData * 8; i++) bits.push(0);
    while (bits.length % 8) bits.push(0);
    const data = [];
    for (let i = 0; i < bits.length; i += 8) { let v = 0; for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j]; data.push(v); }
    const pad = [0xec, 0x11];
    for (let i = 0; data.length < totalData; i++) data.push(pad[i % 2]);
    const dataBlocks = [], ecBlocks = [];
    let off = 0;
    for (const [cnt, total, d] of blocks) {
      for (let k = 0; k < cnt; k++) {
        const blk = data.slice(off, off + d); off += d;
        dataBlocks.push(blk);
        ecBlocks.push(rsEncode(blk, total - d));
      }
    }
    const out = [];
    const maxD = Math.max(...dataBlocks.map((b) => b.length));
    for (let i = 0; i < maxD; i++) dataBlocks.forEach((b) => { if (i < b.length) out.push(b[i]); });
    const maxE = Math.max(...ecBlocks.map((b) => b.length));
    for (let i = 0; i < maxE; i++) ecBlocks.forEach((b) => { if (i < b.length) out.push(b[i]); });
    return out;
  }
  function formatBits(mask) {
    const data = (1 << 3) | mask; // ECC L = 01
    let rem = data;
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    return ((data << 10) | rem) ^ 0x5412;
  }
  function versionBits(version) {
    let rem = version;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    return (version << 12) | rem;
  }
  const bitAt = (v, i) => (v >>> i) & 1;

  function buildMatrix(version, cw) {
    const size = version * 4 + 17;
    const m = Array.from({ length: size }, () => new Array(size).fill(0));
    const fn = Array.from({ length: size }, () => new Array(size).fill(false));
    const setFn = (x, y, v) => { m[y][x] = v ? 1 : 0; fn[y][x] = true; };
    // 定位图案（含分隔符）
    const finder = (x0, y0) => {
      for (let dy = -1; dy <= 7; dy++) for (let dx = -1; dx <= 7; dx++) {
        const x = x0 + dx, y = y0 + dy;
        if (x < 0 || x >= size || y < 0 || y >= size) continue;
        const inRing = dx >= 0 && dx <= 6 && dy >= 0 && dy <= 6 &&
          (dx === 0 || dx === 6 || dy === 0 || dy === 6 || (dx >= 2 && dx <= 4 && dy >= 2 && dy <= 4));
        setFn(x, y, inRing);
      }
    };
    finder(0, 0); finder(size - 7, 0); finder(0, size - 7);
    // 时序图案
    for (let i = 8; i < size - 8; i++) { setFn(6, i, i % 2 === 0); setFn(i, 6, i % 2 === 0); }
    // 对齐图案
    const pos = ALIGN[version];
    for (const cy of pos) for (const cx of pos) {
      if ((cx <= 8 && cy <= 8) || (cx <= 8 && cy >= size - 9) || (cx >= size - 9 && cy <= 8)) continue;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
        setFn(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
      }
    }
    // 版本信息（v7+）
    if (version >= 7) {
      const vb = versionBits(version);
      for (let i = 0; i < 18; i++) {
        const b = bitAt(vb, i);
        const a = size - 11 + (i % 3), c = Math.floor(i / 3);
        setFn(a, c, b); setFn(c, a, b);
      }
    }
    // 预留格式信息区
    for (let i = 0; i < 9; i++) { if (i !== 6) { setFn(8, i, 0); setFn(i, 8, 0); } }
    for (let i = 0; i < 8; i++) { setFn(size - 1 - i, 8, 0); setFn(8, size - 15 + i + 7, 0); }
    // 数据位（两列一组，从右下角蛇形）
    let bi = 0;
    const totalBits = cw.length * 8;
    let dir = -1;
    for (let col = size - 1; col > 0; col -= 2) {
      if (col === 6) col--;
      for (let row = dir < 0 ? size - 1 : 0; row >= 0 && row < size; row += dir) {
        for (let c = 0; c < 2; c++) {
          const x = col - c;
          if (fn[row][x]) continue;
          let b = 0;
          if (bi < totalBits) { b = bitAt(cw[bi >> 3], 7 - (bi & 7)); bi++; }
          m[row][x] = b;
        }
      }
      dir = -dir;
    }
    return { m, fn, size };
  }
  const MASKS = [
    (i, j) => (i + j) % 2 === 0,
    (i, j) => i % 2 === 0,
    (i, j) => j % 3 === 0,
    (i, j) => (i + j) % 3 === 0,
    (i, j) => (Math.floor(i / 2) + Math.floor(j / 3)) % 2 === 0,
    (i, j) => ((i * j) % 2) + ((i * j) % 3) === 0,
    (i, j) => (((i * j) % 2) + ((i * j) % 3)) % 2 === 0,
    (i, j) => (((i + j) % 2) + ((i * j) % 3)) % 2 === 0,
  ];
  function penalty(m) {
    const n = m.length;
    let p = 0, dark = 0;
    // N1 行/列连续同色
    for (let i = 0; i < n; i++) {
      let runR = 1, runC = 1;
      for (let j = 1; j < n; j++) {
        if (m[i][j] === m[i][j - 1]) runR++; else { if (runR >= 5) p += runR - 2; runR = 1; }
        if (m[j][i] === m[j - 1][i]) runC++; else { if (runC >= 5) p += runC - 2; runC = 1; }
      }
      if (runR >= 5) p += runR - 2;
      if (runC >= 5) p += runC - 2;
    }
    // N2 2x2 同色块
    for (let i = 0; i < n - 1; i++) for (let j = 0; j < n - 1; j++) {
      const v = m[i][j];
      if (m[i][j + 1] === v && m[i + 1][j] === v && m[i + 1][j + 1] === v) p += 3;
    }
    // N3 1:1:3:1:1 图案
    const pat = [1, 0, 1, 1, 1, 0, 1];
    const check = (get) => {
      for (let i = 0; i <= n - 7; i++) {
        let ok = true;
        for (let k = 0; k < 7; k++) if (get(i + k) !== pat[k]) { ok = false; break; }
        if (!ok) continue;
        const before = i >= 4 && !get(i - 1) && !get(i - 2) && !get(i - 3) && !get(i - 4);
        const after = i + 11 <= n && !get(i + 7) && !get(i + 8) && !get(i + 9) && !get(i + 10);
        if (before || after) p += 40;
      }
    };
    for (let i = 0; i < n; i++) {
      check((k) => m[i][k]);
      check((k) => m[k][i]);
    }
    // N4 暗模块比例
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) dark += m[i][j];
    const ratio = (dark * 100) / (n * n);
    p += Math.floor(Math.abs(ratio - 50) / 5) * 10;
    return p;
  }
  function render(text, opts = {}) {
    const bytes = Array.from(new TextEncoder().encode(String(text || '')));
    const version = pickVersion(bytes.length);
    if (!version) throw new Error('二维码内容过长');
    const cw = codewords(bytes, version);
    const { m, fn, size } = buildMatrix(version, cw);
    let best = null, bestP = Infinity, bestMask = 0;
    const masks = opts.mask != null ? [opts.mask] : [0,1,2,3,4,5,6,7];
    for (const mask of masks) {
      const cand = m.map((row) => row.slice());
      for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
        if (!fn[y][x] && MASKS[mask](y, x)) cand[y][x] ^= 1;
      }
      // 写入格式信息
      const bits = formatBits(mask);
      const put = (x, y, b) => { cand[y][x] = b; };
      for (let i = 0; i <= 5; i++) put(8, i, bitAt(bits, i));
      put(8, 7, bitAt(bits, 6)); put(8, 8, bitAt(bits, 7)); put(7, 8, bitAt(bits, 8));
      for (let i = 9; i < 15; i++) put(14 - i, 8, bitAt(bits, i));
      for (let i = 0; i < 8; i++) put(size - 1 - i, 8, bitAt(bits, i));
      for (let i = 8; i < 15; i++) put(8, size - 15 + i, bitAt(bits, i));
      put(8, size - 8, 1);
      const p = penalty(cand);
      if (p < bestP) { bestP = p; best = cand; bestMask = mask; }
    }
    return { size, modules: best, mask: bestMask };
  }
  /** 返回 SVG 字符串（可直接 innerHTML 进容器；白底黑码，四边留 4 模块静区）。 */
  function svg(text, opts = {}) {
    const { size, modules } = render(text);
    const quiet = opts.quiet == null ? 4 : opts.quiet;
    const total = size + quiet * 2;
    const px = opts.size || 260;
    const scale = px / total;
    let d = '';
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
      if (modules[y][x]) d += `M${x + quiet},${y + quiet}h1v1h-1z`;
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${px}" height="${px}" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges">` +
      `<rect width="${total}" height="${total}" fill="#fff"/>` +
      `<path d="${d}" fill="#000"/></svg>`;
  }
  global.QRCodeGen = { render, svg };
})(typeof window !== 'undefined' ? window : globalThis);
