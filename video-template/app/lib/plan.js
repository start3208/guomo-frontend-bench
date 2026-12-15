'use strict';
// 分数、自动点评、雷达数据
const ROLES = ['main', 'a', 'b'];

function num(v) { if (v === '' || v == null) return null; const n = Number(v); return Number.isFinite(n) ? Math.max(0, Math.min(10, n)) : null; }
function r1(v) { return v == null ? null : Math.round(v * 10) / 10; }

// 本题得分 = 各维度分 × 模块权重 / 100；有维度没打分时，按已打分维度的权重重新归一
function scoreQuestion(q, mod, dims) {
  const weights = dims.filter((d) => (mod.weights[d.id] || 0) > 0).map((d) => ({ id: d.id, name: d.name, en: d.en, w: mod.weights[d.id] }));
  const totals = {};
  for (const role of ROLES) {
    const sc = (q.scores && q.scores[role]) || {};
    let sw = 0, acc = 0;
    for (const w of weights) { const v = num(sc[w.id]); if (v != null) { acc += v * w.w; sw += w.w; } }
    totals[role] = sw > 0 ? r1(acc / sw) : null;
  }
  const order = ROLES.slice().sort((x, y) => (totals[y] == null ? -1 : totals[y]) - (totals[x] == null ? -1 : totals[x]));
  const ranks = {};
  order.forEach((r, i) => { ranks[r] = i + 1; });
  const ms = (q.scores && q.scores.main) || {};
  const md = weights.map((w) => ({ id: w.id, name: w.name, v: num(ms[w.id]) })).filter((x) => x.v != null);
  let best = null, worst = null;
  if (md.length) { best = md.reduce((a, b) => (b.v > a.v ? b : a)); worst = md.reduce((a, b) => (b.v < a.v ? b : a)); }
  return { weights, totals, order, ranks, best, worst };
}

// 点评留空时按分差写一句
function autoComment(q, weights, models, opp) {
  const ms = (q.scores && q.scores.main) || {}, os = (q.scores && q.scores[opp]) || {};
  const diffs = weights.map((w) => ({ name: w.name, d: num(ms[w.id]) - num(os[w.id]), ok: num(ms[w.id]) != null && num(os[w.id]) != null })).filter((x) => x.ok);
  const mn = models.main.name, on = models[opp].name;
  if (!diffs.length) return mn + ' 对比 ' + on;
  const best = diffs.reduce((a, b) => (b.d > a.d ? b : a)), worst = diffs.reduce((a, b) => (b.d < a.d ? b : a));
  if (best.d >= 0.1 && worst.d <= -0.1) return mn + ' 赢在' + best.name + '，' + on + ' 的' + worst.name + '更好';
  if (best.d >= 0.1) return mn + ' 全面领先，' + best.name + '差距最大';
  if (worst.d <= -0.1) return on + ' 这题更强，' + worst.name + '高出 ' + (-worst.d).toFixed(1) + ' 分';
  return '两边表现很接近';
}

// 雷达：每个维度取「这一期里考了这个维度的题」的平均分
function radar(questions, bank) {
  const dims = bank.dimensions, values = {}, avg = {};
  for (const role of ROLES) {
    values[role] = dims.map((d) => {
      const vals = [];
      for (const q of questions) {
        if ((q._mod.weights[d.id] || 0) > 0) { const v = num(q.scores && q.scores[role] && q.scores[role][d.id]); if (v != null) vals.push(v); }
      }
      return vals.length ? r1(vals.reduce((a, b) => a + b, 0) / vals.length) : null;
    });
    const ts = questions.map((q) => q._calc.totals[role]).filter((v) => v != null);
    avg[role] = ts.length ? r1(ts.reduce((a, b) => a + b, 0) / ts.length) : null;
  }
  const mv = dims.map((d, i) => ({ id: d.id, name: d.name, v: values.main[i] })).filter((x) => x.v != null);
  const best = mv.length ? mv.reduce((a, b) => (b.v > a.v ? b : a)) : null;
  const worst = mv.length ? mv.reduce((a, b) => (b.v < a.v ? b : a)) : null;
  // 雷达中心的分数：分数都挤在高分段时，从低一点的整数起算，差别才看得出来（画面上会标出刻度）
  const all = [].concat(values.main, values.a, values.b).filter((v) => v != null);
  const floor = all.length ? Math.max(0, Math.min(6, Math.floor(Math.min.apply(null, all)) - 2)) : 0;
  return { dims, values, avg, best, worst: worst && best && worst.id !== best.id ? worst : null, floor };
}

function deriveTile(name) {
  const s = String(name || '').trim();
  const latin = s.match(/^[A-Za-z]+/);
  if (latin) return latin[0].slice(0, 3).toUpperCase();
  return Array.from(s.replace(/\s+/g, '')).slice(0, 2).join('');
}

module.exports = { ROLES, num, scoreQuestion, autoComment, radar, deriveTile };
