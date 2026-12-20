'use strict';
/**
 * 逐字歌词解析单测：LRC 降级均分、QRC 精确逐字、YRC 逐字、元信息与错误输入。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseLyrics, parseQrcLine, parseYrcLine, parseTime, lrcLineTime } = require('../web-tv/assets/lyric');

test('parseTime: 秒数小数与百分秒兼容', () => {
  assert.equal(parseTime('1', '2', '5'), 62.5);      // .5 秒
  assert.equal(parseTime('1', '2', '34'), 62.34);    // 百分秒
  assert.equal(parseTime('0', '03', ''), 3);
});

test('parseQrcLine: <起始,时长> 逐字时间轴', () => {
  const words = parseQrcLine('<0,300>我<300,500>爱你');
  assert.deepEqual(words.map((w) => w.text), ['我', '爱你']);
  assert.equal(words[0].t, 0);
  assert.equal(words[0].end, 0.3);
  assert.equal(words[1].t, 0.3);
});

test('parseYrcLine: 00:12.34[字] 逐字时间轴', () => {
  const words = parseYrcLine('00:12.34[我]00:12.80[爱]00:13.20[你]');
  assert.deepEqual(words.map((w) => w.text), ['我', '爱', '你']);
  assert.equal(words[0].t, 12.34);
  assert.equal(words[0].end, 12.80);
  assert.equal(words[1].end, 13.20);
});

test('parseLyrics: 普通 LRC 降级为按字数均分的逐字扫描', () => {
  const raw = [
    '[ti:测试歌]',
    '[ar:歌手]',
    '[00:10.00]我爱你',
    '[00:12.00]中国',
  ].join('\n');
  const { lines, hasWordTimings } = parseLyrics(raw);
  assert.equal(hasWordTimings, false);
  assert.equal(lines.length, 2);
  assert.equal(lines[0].text, '我爱你');
  assert.equal(lines[0].t, 10);
  assert.equal(lines[0].end, 12);
  assert.deepEqual(lines[0].words.map((w) => w.text), ['我', '爱', '你']);
  assert.ok(Math.abs(lines[0].words[0].t - 10) < 1e-6);
  assert.ok(Math.abs(lines[0].words[2].end - 12) < 1e-6);
});

test('parseLyrics: 内嵌 QRC 标签使用精确逐字时间', () => {
  const raw = '[00:05.00]<0,300>我<300,500>爱你\n[00:08.00]结束';
  const { lines, hasWordTimings } = parseLyrics(raw);
  assert.equal(hasWordTimings, true);
  assert.equal(lines[0].text, '我爱你');
  assert.equal(lines[0].words[0].end, 5.3); // 5.00 + 0.300
  assert.equal(lines[0].words[1].t, 5.3);
});

test('parseLyrics: 空输入与无时间戳文本返回空', () => {
  assert.deepEqual(parseLyrics('').lines, []);
  assert.deepEqual(parseLyrics('纯文本没有时间轴').lines, []);
  assert.equal(lrcLineTime('[00:12.34]x'), 12.34);
  assert.equal(lrcLineTime('没有时间戳'), null);
});
