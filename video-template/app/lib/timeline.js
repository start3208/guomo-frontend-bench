'use strict';
// 按 BGM 的小节把整期切成段。下面是各段的目标秒数，实际会就近取整到整小节（默认配乐 134 BPM，一小节约 1.79 秒）。
const PAGE = { title: 4, lineup: 6, overview: 6, radar: 10, outro: 6 };
// 每道题：题目页 / 主角单独展示 / 对比 A / 对比 B / 本题得分
const QDEF = { qtitle: 4, single: 8, cmpA: 9, cmpB: 9, score: 4 };
// 代码视频与动画这类题要讲完一段剧情，作品画面放得更久
const LONG_DEMO = { single: 11, cmpA: 11, cmpB: 11 };
const QMOD = { motion: LONG_DEMO, game: LONG_DEMO };

function barsFor(sec, bar) { return Math.max(1, Math.round(sec / bar)); }

// 覆盖顺序：默认 → 模块 → 整期 timing → 单题 timing；timing 里可写 qtitle / single / cmp / score（秒）
function qTargets(mod, epTiming, qTiming) {
  const t = Object.assign({}, QDEF, QMOD[mod] || {});
  for (const src of [epTiming, qTiming]) {
    if (!src) continue;
    for (const k of ['qtitle', 'single', 'score']) if (Number(src[k]) > 0) t[k] = Number(src[k]);
    if (Number(src.cmp) > 0) { t.cmpA = Number(src.cmp); t.cmpB = Number(src.cmp); }
  }
  return t;
}

function buildTimeline({ questions, bpm, timing }) {
  const beat = 60 / bpm, bar = beat * 4;
  let t = 0;
  const segments = [];
  const add = (type) => { const d = barsFor(PAGE[type], bar) * bar; segments.push({ type, start: t, end: t + d }); t += d; };
  add('title'); add('lineup'); add('overview');
  questions.forEach((q, i) => {
    const tg = qTargets(q.module, timing, q.timing);
    const s0 = t, phases = {};
    for (const k of ['qtitle', 'single', 'cmpA', 'cmpB', 'score']) { const d = barsFor(tg[k], bar) * bar; phases[k] = [t, t + d]; t += d; }
    segments.push({ type: 'question', qi: i, start: s0, end: t, phases });
  });
  add('radar'); add('outro');
  return { bpm, beat, bar, duration: t, segments };
}

// 转场音效的时间点，和 template/engine.js 里的动画时间对齐
// extra.typing：[{ t, n, cps }]，打字机每打一个字一声很轻的按键音
function sfxEvents(tl, extra) {
  const ev = [], segs = tl.segments, b = tl.beat;
  for (let i = 1; i < segs.length; i++) ev.push({ t: segs[i].start + 0.06, type: 'whoosh', gain: 0.8 });
  for (const s of segs) {
    if (s.type === 'title') ev.push({ t: s.start + 0.62, type: 'impact', gain: 0.9 });
    if (s.type === 'lineup') [0.3, 0.55, 0.72].forEach((d) => ev.push({ t: s.start + d, type: 'pop', gain: 0.6 }));
    if (s.type === 'overview') ev.push({ t: s.start + 0.55, type: 'swoosh_small', gain: 0.6 });
    if (s.type === 'question') {
      const p = s.phases;
      ev.push({ t: p.single[0] + 0.22, type: 'impact', gain: 0.75 });
      for (let k = 0; k < 3; k++) ev.push({ t: p.single[0] + 0.12 + k * 0.16 + 0.06, type: 'swoosh_small', gain: 0.45 });
      ev.push({ t: p.cmpA[0] + 0.05, type: 'swoosh_small', gain: 0.7 });
      ev.push({ t: p.cmpB[0] + 0.1, type: 'swoosh_small', gain: 0.7 });
      for (let k = 0; k < 8; k++) ev.push({ t: p.score[0] + 0.02 + k * 0.11, type: 'tick', gain: 0.35 });
      ev.push({ t: p.score[0] + 0.95, type: 'pop', gain: 0.6 });
    }
    if (s.type === 'radar') {
      ev.push({ t: s.start, type: 'riser', gain: 0.5 });
      ev.push({ t: s.start + 2 * b + 0.1, type: 'pop', gain: 0.5 });
      ev.push({ t: s.start + 3 * b + 0.1, type: 'pop', gain: 0.5 });
      ev.push({ t: s.start + 4 * b + 0.35, type: 'impact', gain: 0.8 });
    }
    if (s.type === 'outro') [0.62, 0.78, 0.94].forEach((d) => ev.push({ t: s.start + d, type: 'pop', gain: 0.55 }));
  }
  for (const tp of (extra && extra.typing) || []) {
    for (let k = 0; k < tp.n; k++) ev.push({ t: tp.t + k / tp.cps, type: 'tick', gain: 0.12 + 0.04 * ((k * 7) % 3) / 2 });
  }
  return ev.filter((e) => e.t >= 0 && e.t < tl.duration).sort((x, y) => x.t - y.t);
}

module.exports = { buildTimeline, sfxEvents, PAGE, QDEF, QMOD };
