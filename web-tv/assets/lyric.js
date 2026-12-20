'use strict';
/**
 * 歌词解析：LRC / QRC / YRC → 逐字扫描时间轴。
 * 纯函数、零依赖，可在浏览器与 Node 里通用（test/lyric.test.js 直接 require）。
 *
 * 输入是酷我 newlyric.lrc 返回的原始 LRC 文本；若源里带 QRC(<n,n>) / YRC(word 时间)
 * 标签则精确按字时间轴渲染；否则把每行 LRC 按字数均分时间做「逐字扫描」近似，
 * 行与行之间、句子结束仍按原 LRC 时间轴——这是没有逐字源时的通用降级，不假装有逐字源数据。
 */

/** 把 [mm:ss.xx] / [mm:ss:xx] / <mm:ss.xx> 的时间串解析成秒。 */
function parseTime(m, s, frac) {
  const minute = Number(m) || 0;
  const second = Number(s) || 0;
  // 酷我有的返回 [00:12.345]，有的 [00:12:34]（百分秒）；统一按 10^(-len) 换算。
  const f = frac == null ? 0 : Number(frac) / Math.pow(10, String(frac).length);
  return minute * 60 + second + f;
}

const TAG_TIME = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
const QRC_TIME = /<(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?>/g;
// YRC: 00:12.34[字] 或 00:12.34[字]00:12.80[词]（逐字/词时间前缀）
const YRC_WORD = /(\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?)\[([^\]]+)\]/g;

/** 解析一个 QRC 行：`<0,120>逐<120,300>字` → [{t, end, text}, ...] */
function parseQrcLine(line) {
  // 先按 <start,duration> 切出片段
  const re = /<(\d+),(\d+)>/g;
  const marks = [];
  let m;
  while ((m = re.exec(line))) marks.push({ start: m.index, end: re.lastIndex, t: +m[1] / 1000, dur: +m[2] / 1000 });
  if (!marks.length) return null;
  const words = marks.map((mk, i) => ({
    text: line.slice(mk.end, i + 1 < marks.length ? marks[i + 1].start : line.length).trim(),
    t: mk.t,
    end: mk.t + mk.dur,
  })).filter((w) => w.text);
  return words.length ? words : null;
}

/** 解析一个 YRC 行：`00:12.34[我]00:12.80[爱]...` */
function parseYrcLine(line) {
  const words = [];
  let m;
  while ((m = YRC_WORD.exec(line))) {
    const parts = m[1].split(':');
    const t = parseTime(parts[0], parts[1], (parts[2] || '').replace(/^[.:]/, ''));
    words.push({ text: m[2], t, end: t });
  }
  YRC_WORD.lastIndex = 0;
  if (!words.length) return null;
  for (let i = 0; i < words.length - 1; i++) words[i].end = words[i + 1].t;
  if (!words[words.length - 1].end) words[words.length - 1].end = words[words.length - 1].t + 0.5;
  return words;
}

/** 解析任意一行（含时间戳的正文行），返回逐字数组；无法解析返回 null。 */
function parseEnhanced(line) {
  const qrc = parseQrcLine(line);
  if (qrc) return qrc;
  const yrc = parseYrcLine(line);
  if (yrc) return yrc;
  return null;
}

/** LRC 行的时间戳（取第一个），无时间戳返回 null。 */
function lrcLineTime(line) {
  TAG_TIME.lastIndex = 0;
  const m = TAG_TIME.exec(line);
  if (!m) return null;
  return parseTime(m[1], m[2], m[3]);
}

/**
 * 主入口：把原始歌词文本解析成结构化时间轴。
 * @returns {{ lines: Array<{t:number, end:number, text:string, words:Array<{t:number,end:number,text:string}>}>, hasWordTimings:boolean }}
 */
function parseLyrics(raw) {
  const lines = [];
  let hasWordTimings = false;
  const text = String(raw || '');
  const sourceLines = text.split(/\r?\n/);
  for (const line of sourceLines) {
    // 元信息行 [ar:...] [ti:...] 跳过
    if (/^\[(?:ar|ti|al|by|offset|length|re|ve):/i.test(line.trim())) continue;
    const t = lrcLineTime(line);
    if (t == null) continue;
    // 去掉所有 [xx:xx.xx] 时间戳后剩余的正文
    const body = line.replace(TAG_TIME, '').trim();
    if (!body) continue; // 空行（分隔用）不渲染
    let enhanced = parseEnhanced(body);
    if (enhanced) {
      hasWordTimings = true;
      // QRC <起始,时长> 是相对行首的毫秒偏移，叠加到该行的 LRC 时间戳上。
      // YRC 已在 parseYrcLine 里解析成绝对时间，不再叠加。
      const isQrc = /<\d+,\d+>/.test(body);
      if (isQrc) {
        enhanced = enhanced.map((w) => ({ ...w, t: t + w.t, end: t + w.end }));
      }
      lines.push({ t: enhanced[0].t, end: enhanced[enhanced.length - 1].end, text: enhanced.map((w) => w.text).join(''), words: enhanced });
    } else {
      // 普通 LRC：按字符数均分这一行的显示区间（下一行时间到来前）
      const chars = Array.from(body);
      lines.push({ t, end: t, text: body, words: chars.map((c) => ({ t, end: t, text: c })) });
    }
  }
  lines.sort((a, b) => a.t - b.t);
  // 补齐 end：用下一行起点作为本行的结束（逐字均分也依赖它）
  for (let i = 0; i < lines.length - 1; i++) {
    if (!lines[i].end || lines[i].end <= lines[i].t) lines[i].end = lines[i + 1].t;
  }
  if (lines.length && (!lines[lines.length - 1].end || lines[lines.length - 1].end <= lines[lines.length - 1].t)) {
    lines[lines.length - 1].end = lines[lines.length - 1].t + 4;
  }
  if (!hasWordTimings) {
    // LRC 降级：把每行的字符均匀铺在 [t, end) 区间
    for (const line of lines) {
      const span = Math.max(0, line.end - line.t);
      const chars = Array.from(line.text);
      chars.forEach((c, i) => {
        line.words[i].t = line.t + span * i / chars.length;
        line.words[i].end = line.t + span * (i + 1) / chars.length;
      });
    }
  }
  return { lines, hasWordTimings };
}

module.exports = { parseLyrics, parseTime, lrcLineTime, parseQrcLine, parseYrcLine };
