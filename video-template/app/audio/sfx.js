'use strict';
/**
 * app/audio/sfx.js —— 合成转场音效，输出立体声 16 位 WAV（纯 JS，不依赖 ffmpeg）。
 *
 * 导出：renderSfx({ events, duration, out, sampleRate = 48000, bpm? })
 *        -> Promise<{ out, duration, sampleRate, rendered, skipped, peakDb, limitDb }>
 *
 * events 每项 { t, type, gain?, gainDb?, dur? }：
 *   whoosh        约 0.42 秒的噪声扫频（左→右），在 t 结束 —— 整页切换
 *   riser         约 1 小节的上扬（噪声 + 音调同时上扬），在 t 结束；
 *                 长度 = dur ?? (bpm ? 240/bpm : 2) 秒
 *   impact        t 时刻起：低沉的“咚”（下滑正弦）+ 短促瞬态 + 尾音（共约 1.6 秒）
 *   pop           t 时刻起：短促的 UI 弹出声（约 0.14 秒，音高快速上滑）
 *   tick          t 时刻起：极短的点击声（约 0.035 秒），用于数字滚动；每次音高略有变化，连续触发不发“机关枪”声
 *   swoosh_small  t 时刻起：约 0.2 秒的小扫过声
 *   gain 是线性倍数（默认 1），也可以用 gainDb（分贝）。未知 type 会跳过并在返回值 skipped 里列出。
 *
 * 电平：每种音效先按自己的设计峰值归一化（impact -3dBFS、whoosh -6、riser -8、pop -10、
 * swoosh_small -12、tick -16），乘 gain 后叠加；叠加结果峰值若超过 -1dBFS，整体等比例压到 -1dBFS
 * （只降不升），保证不破音。同样的输入每次输出完全相同（噪声用固定种子）。
 *
 * 命令行试听：node app/audio/sfx.js <输出.wav>   生成一段包含全部 6 种音效的示例
 */
const { mulberry32, writeWav, round } = require('./util');

const TYPES = ['whoosh', 'riser', 'impact', 'pop', 'tick', 'swoosh_small'];
const DESIGN_PEAK_DB = { impact: -3, whoosh: -6, riser: -8, pop: -10, swoosh_small: -12, tick: -16 };
const CEILING = Math.pow(10, -1 / 20);

/** 零延迟反馈状态变量滤波器（Simper TPT SVF），截止频率可以逐样本变化而不炸 */
class SVF {
  constructor() { this.ic1 = 0; this.ic2 = 0; this.lp = 0; this.bp = 0; this.hp = 0; }
  run(v0, fc, q, sr) {
    const g = Math.tan((Math.PI * Math.min(fc, sr * 0.45)) / sr);
    const k = 1 / q;
    const a1 = 1 / (1 + g * (g + k));
    const a2 = g * a1;
    const a3 = g * a2;
    const v3 = v0 - this.ic2;
    const v1 = a1 * this.ic1 + a2 * v3;
    const v2 = this.ic2 + a2 * this.ic1 + a3 * v3;
    this.ic1 = 2 * v1 - this.ic1;
    this.ic2 = 2 * v2 - this.ic2;
    this.lp = v2;
    this.bp = v1 * k; // 归一化：中心频率处增益 1
    this.hp = v0 - k * v1 - v2;
    return this;
  }
}

/** 粉红噪声（Paul Kellet 经济版） */
function pinkNoise(rnd) {
  let b0 = 0; let b1 = 0; let b2 = 0;
  return () => {
    const w = rnd() * 2 - 1;
    b0 = 0.99765 * b0 + w * 0.099046;
    b1 = 0.963 * b1 + w * 0.2965164;
    b2 = 0.57 * b2 + w * 1.0526913;
    return (b0 + b1 + b2 + w * 0.1848) * 0.25;
  };
}

const panL = (p) => Math.cos(((p + 1) * Math.PI) / 4);
const panR = (p) => Math.sin(((p + 1) * Math.PI) / 4);

function genWhoosh(sr, rnd) {
  const n = Math.round(0.42 * sr);
  const L = new Float32Array(n);
  const R = new Float32Array(n);
  const noise = pinkNoise(rnd);
  const f1 = new SVF();
  const f2 = new SVF();
  for (let i = 0; i < n; i++) {
    const x = i / (n - 1);
    const s = noise();
    const fc = 350 * Math.pow(5200 / 350, Math.pow(x, 1.3));
    const v = f1.run(s, fc, 1 + 0.8 * x, sr).bp + 0.5 * f2.run(s, fc * 0.45, 0.8, sr).bp;
    const env = x < 0.85 ? Math.pow(x / 0.85, 2.2) : 0.5 * (1 + Math.cos((Math.PI * (x - 0.85)) / 0.15));
    const p = -0.6 + 1.2 * x;
    L[i] = v * env * panL(p);
    R[i] = v * env * panR(p);
  }
  return { L, R, anchor: n };
}

function genRiser(sr, rnd, dur) {
  const n = Math.max(2, Math.round(dur * sr));
  const L = new Float32Array(n);
  const R = new Float32Array(n);
  const nl = pinkNoise(rnd);
  const nr = pinkNoise(rnd);
  const fl = new SVF();
  const fr = new SVF();
  const tone = new SVF();
  const fadeN = Math.max(1, Math.round(0.02 * sr));
  let ph = 0;
  for (let i = 0; i < n; i++) {
    const x = i / (n - 1);
    const fc = 300 * Math.pow(8000 / 300, Math.pow(x, 1.6));
    const q = 1.5 + 2.5 * x * x;
    const a = fl.run(nl(), fc, q, sr).bp;
    const b = fr.run(nr(), fc, q, sr).bp;
    const f = 220 * Math.pow(4, Math.pow(x, 1.4));
    ph += (2 * Math.PI * f) / sr;
    // 柔和的类锯齿音，再低通一下，干净不刺耳
    const raw = Math.sin(ph) + 0.25 * Math.sin(2 * ph) + 0.12 * Math.sin(3 * ph);
    const tn = tone.run(raw, 2500, 0.7, sr).lp;
    let env = x * x;
    const tenv = Math.pow(x, 1.5) * 0.35;
    if (i >= n - fadeN) env *= (n - 1 - i) / fadeN;
    const te = i >= n - fadeN ? tenv * ((n - 1 - i) / fadeN) : tenv;
    L[i] = env * a + te * tn;
    R[i] = env * b + te * tn;
  }
  return { L, R, anchor: n };
}

function genImpact(sr, rnd) {
  const n = Math.round(1.6 * sr);
  const L = new Float32Array(n);
  const R = new Float32Array(n);
  const click = new SVF();
  const body = new SVF();
  const tl = new SVF();
  const tr = new SVF();
  const nl = pinkNoise(rnd);
  const nr = pinkNoise(rnd);
  const sat = Math.tanh(1.6);
  let ph = 0;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const f = 42 + (110 - 42) * Math.exp(-t / 0.05);
    ph += (2 * Math.PI * f) / sr;
    const benv = Math.min(1, t / 0.002) * Math.exp(-t / 0.38);
    const boom = Math.tanh(1.6 * benv * Math.sin(ph)) / sat;
    const w = rnd() * 2 - 1;
    const c = click.run(w, 3000, 0.7, sr).lp * Math.exp(-t / 0.006) * 0.6;
    const bd = body.run(w, 180, 1.2, sr).bp * Math.exp(-t / 0.09) * 1.2;
    const tenv = (1 - Math.exp(-t / 0.03)) * Math.exp(-t / 0.45) * 0.5;
    const a = tl.run(nl(), 900, 0.7, sr).lp * tenv;
    const b = tr.run(nr(), 900, 0.7, sr).lp * tenv;
    const m = boom + c + bd;
    L[i] = m + a;
    R[i] = m + b;
  }
  return { L, R, anchor: 0 };
}

function genPop(sr, rnd) {
  const n = Math.round(0.14 * sr);
  const L = new Float32Array(n);
  const R = new Float32Array(n);
  const hp = new SVF();
  let p1 = 0;
  let p2 = 0;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const f = 520 * Math.pow(2, Math.min(1, t / 0.025));
    p1 += (2 * Math.PI * f) / sr;
    p2 += (2 * Math.PI * f * 2.76) / sr;
    const env = Math.min(1, t / 0.0015) * Math.exp(-t / 0.035);
    const v = Math.sin(p1) * env + 0.15 * Math.sin(p2) * Math.exp(-t / 0.012) * Math.min(1, t / 0.001);
    const c = hp.run(rnd() * 2 - 1, 4000, 0.7, sr).hp * Math.exp(-t / 0.0015) * 0.15;
    L[i] = v + c;
    R[i] = v + c;
  }
  return { L, R, anchor: 0 };
}

function genTick(sr, rnd) {
  const n = Math.round(0.035 * sr);
  const L = new Float32Array(n);
  const R = new Float32Array(n);
  const bp = new SVF();
  const f0 = 3100 * (1 + 0.06 * (rnd() - 0.5));
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const env = Math.min(1, t / 0.0003) * Math.exp(-t / 0.004);
    const v = Math.sin(2 * Math.PI * f0 * t) * env + bp.run(rnd() * 2 - 1, 6500, 2, sr).bp * Math.exp(-t / 0.0018) * 0.5;
    L[i] = v;
    R[i] = v;
  }
  return { L, R, anchor: 0 };
}

function genSwooshSmall(sr, rnd) {
  const n = Math.round(0.2 * sr);
  const L = new Float32Array(n);
  const R = new Float32Array(n);
  const noise = pinkNoise(rnd);
  const f = new SVF();
  for (let i = 0; i < n; i++) {
    const x = i / (n - 1);
    const v = f.run(noise(), 1200 * Math.pow(6500 / 1200, x), 1.4, sr).bp;
    const env = x < 0.35 ? Math.pow(x / 0.35, 1.5) : 0.5 * (1 + Math.cos((Math.PI * (x - 0.35)) / 0.65));
    const p = -0.3 + 0.6 * x;
    L[i] = v * env * panL(p);
    R[i] = v * env * panR(p);
  }
  return { L, R, anchor: 0 };
}

function generate(type, sr, rnd, ev, bpm) {
  switch (type) {
    case 'whoosh': return genWhoosh(sr, rnd);
    case 'riser': {
      let dur = Number(ev.dur);
      if (!(dur > 0)) dur = bpm > 0 ? 240 / bpm : 2;
      return genRiser(sr, rnd, Math.min(dur, 8));
    }
    case 'impact': return genImpact(sr, rnd);
    case 'pop': return genPop(sr, rnd);
    case 'tick': return genTick(sr, rnd);
    case 'swoosh_small': return genSwooshSmall(sr, rnd);
    default: return null;
  }
}

/**
 * 渲染音效轨。
 * @param {{events: Array<{t:number,type:string,gain?:number,gainDb?:number,dur?:number}>, duration:number, out:string, sampleRate?:number, bpm?:number}} opts
 */
async function renderSfx({ events = [], duration, out, sampleRate = 48000, bpm } = {}) {
  if (!(duration > 0)) throw new Error('renderSfx：duration 必须是正数（秒）');
  if (!out) throw new Error('renderSfx：缺少 out（输出 WAV 路径）');
  const sr = Math.round(sampleRate);
  const N = Math.round(duration * sr);
  const L = new Float32Array(N);
  const R = new Float32Array(N);
  const skipped = [];
  let rendered = 0;
  (events || []).forEach((ev, idx) => {
    const t = Number(ev && ev.t);
    const type = ev && ev.type;
    if (!isFinite(t) || !TYPES.includes(type)) {
      skipped.push({ index: idx, type, t: ev && ev.t, reason: !isFinite(t) ? 't 不是数字' : '未知 type' });
      return;
    }
    let gain = ev.gain != null ? Number(ev.gain) : 1;
    if (ev.gainDb != null) gain *= Math.pow(10, Number(ev.gainDb) / 20);
    if (!(gain > 0)) { skipped.push({ index: idx, type, t, reason: 'gain ≤ 0' }); return; }
    const rnd = mulberry32(((idx + 1) * 2654435761) ^ Math.round(t * 1000) ^ (TYPES.indexOf(type) * 7919));
    const s = generate(type, sr, rnd, ev, bpm);
    if (s.anchor === 0) {
      // 从 t 开始的音效：末尾 20ms 余弦淡出，避免截断处的咔声
      const fn = Math.min(Math.round(0.02 * sr), Math.floor(s.L.length / 10));
      for (let i = 0; i < fn; i++) {
        const g = 0.5 - 0.5 * Math.cos((Math.PI * i) / fn);
        const j = s.L.length - 1 - i;
        s.L[j] *= g;
        s.R[j] *= g;
      }
    }
    let peak = 0;
    for (let i = 0; i < s.L.length; i++) peak = Math.max(peak, Math.abs(s.L[i]), Math.abs(s.R[i]));
    if (!(peak > 0)) return;
    const k = (Math.pow(10, DESIGN_PEAK_DB[type] / 20) * gain) / peak;
    const start = Math.round(t * sr) - s.anchor;
    const i0 = Math.max(0, -start);
    const i1 = Math.min(s.L.length, N - start);
    for (let i = i0; i < i1; i++) {
      L[start + i] += s.L[i] * k;
      R[start + i] += s.R[i] * k;
    }
    rendered++;
  });
  // 15Hz 隔直（“咚”声的衰减正弦会带一点直流）
  const rc = Math.exp((-2 * Math.PI * 15) / sr);
  for (const ch of [L, R]) {
    let px = 0;
    let py = 0;
    for (let i = 0; i < N; i++) {
      const y = ch[i] - px + rc * py;
      px = ch[i];
      py = y;
      ch[i] = y;
    }
  }
  let peak = 0;
  for (let i = 0; i < N; i++) peak = Math.max(peak, Math.abs(L[i]), Math.abs(R[i]));
  let limitDb = 0;
  if (peak > CEILING) {
    const k = CEILING / peak;
    for (let i = 0; i < N; i++) { L[i] *= k; R[i] *= k; }
    limitDb = 20 * Math.log10(k);
    peak = CEILING;
  }
  writeWav(out, [L, R], sr, 16);
  return {
    out,
    duration: round(N / sr, 4),
    sampleRate: sr,
    rendered,
    skipped,
    peakDb: peak > 0 ? round(20 * Math.log10(peak), 2) : null,
    limitDb: round(limitDb, 2),
  };
}

module.exports = { renderSfx, SFX_TYPES: TYPES };

if (require.main === module) {
  const out = process.argv[2] || 'sfx_demo.wav';
  const events = [
    { t: 0.5, type: 'pop' }, { t: 1.0, type: 'swoosh_small' },
    { t: 1.6, type: 'tick' }, { t: 1.7, type: 'tick' }, { t: 1.8, type: 'tick' }, { t: 1.9, type: 'tick' },
    { t: 3.0, type: 'whoosh' }, { t: 5.0, type: 'riser' }, { t: 5.0, type: 'impact' },
  ];
  renderSfx({ events, duration: 7, out, bpm: 120 })
    .then((r) => console.log(JSON.stringify(r, null, 2)))
    .catch((e) => { console.error(e.message || e); process.exit(1); });
}
