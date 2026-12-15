'use strict';
/**
 * app/audio/beat.js —— 测 BGM 的速度、节拍网格和第一个小节强拍。
 *
 * 命令行：node app/audio/beat.js <音频文件>      → 打印 JSON
 * 导出：  detectBeats(file) -> Promise<{ bpm, offset, confidence, duration, details }>
 *   bpm        四分音符每分钟拍数（按 4/4 拍理解），70–180 内估计，偏好 90–140
 *   offset     第一个 ≥0 的小节强拍时间（秒）。曲子开头若有静音，取声音出现之后的第一个强拍
 *   confidence 0–1，综合“节拍清晰度 + 全曲网格稳定度 + 强拍区分度”
 *   duration   音频时长（秒）
 *   details    分析细节（稳定度、漂移、强拍得分等），选曲和排查用
 *
 * 做法：
 *   1. ffmpeg 解码成单声道 float32、22050Hz
 *   2. STFT（1024 点 Hann 窗，hop 256 ≈ 11.6ms）→ 对数间隔频带（每倍频程 4 带）→ 对数压缩
 *      → 半波整流的频谱通量，减去 0.5 秒滑动平均 = 起音包络
 *   3. （全频 + 低频）起音包络自相关；在 70–180 BPM 内按 1/2/3/4 倍周期做梳状打分，再乘“偏好 90–140”的先验
 *      → 候选速度（倍频、半频本身就在候选里，由先验折算到偏好区间）；
 *      对得分接近的候选再做“折叠验证”：按候选拍长折叠 1ms 起音函数，峰越尖越像真正的拍子
 *      （切分贝斯造成的 2/3 倍速度这类错误，折叠后峰会分散）。最终取 自相关得分 × 折叠尖锐度 最高者
 *   4. 在粗速度 ±2% 内，用整曲傅里叶幅度（基频 + 2、4 次谐波）精搜速度；再在 ±0.05 BPM 内按
 *      “1ms 起音函数整曲折叠后峰值最尖”精修到 0.001 BPM
 *   5. 节拍相位：1ms 分辨率的“后窗/前窗能量比”起音函数（低频 <150Hz 为主、全频为辅，即以底鼓为准）
 *      按节拍周期折叠，取最强处；折叠不清楚时退回傅里叶相位。再做低频检查：网格落在反拍上就挪半拍
 *   6. 在 ±1/16 拍内把全曲所有拍叠加，亚毫秒精修相位
 *   7. 每 8 小节测一次局部相位偏差 → 稳定度、漂移；有线性漂移就据此修正 BPM
 *   8. 比较 4 个相位上的低频能量（43–150Hz，底鼓），辅以拍间频谱变化（和弦多在小节头换），定小节强拍
 *   9. offset = 第一个 ≥0（允许 10ms 测量误差）、且在声音出现之后的小节强拍
 */
const { decodeMono, round } = require('./util');

const SR = 22050;
const NFFT = 1024;
const HOP = 256;
const FPS = SR / HOP;
const BPM_MIN = 70;
const BPM_MAX = 180;
const PREF_LO = 90;
const PREF_HI = 140;
// 起音包络 o[n] 是第 n-1、n 帧的差，对应时间 = n/FPS + T_OFF
const T_OFF = (NFFT / 2 - HOP / 2) / SR;

const mod = (a, m) => ((a % m) + m) % m;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

function makeFFT(n) {
  const levels = Math.round(Math.log2(n));
  const cos = new Float64Array(n / 2);
  const sin = new Float64Array(n / 2);
  for (let i = 0; i < n / 2; i++) {
    cos[i] = Math.cos((2 * Math.PI * i) / n);
    sin[i] = Math.sin((2 * Math.PI * i) / n);
  }
  const rev = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    let r = 0;
    let x = i;
    for (let j = 0; j < levels; j++) { r = (r << 1) | (x & 1); x >>= 1; }
    rev[i] = r;
  }
  // 原地复数 FFT：X[k] = Σ x[n]·e^{-2πikn/N}
  return function fft(re, im) {
    for (let i = 0; i < n; i++) {
      const j = rev[i];
      if (j > i) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1;
      const step = n / size;
      for (let i = 0; i < n; i += size) {
        for (let j = i, k = 0; j < i + half; j++, k += step) {
          const l = j + half;
          const tr = re[l] * cos[k] + im[l] * sin[k];
          const ti = im[l] * cos[k] - re[l] * sin[k];
          re[l] = re[j] - tr; im[l] = im[j] - ti;
          re[j] += tr; im[j] += ti;
        }
      }
    }
  };
}

function hann(n) {
  const w = new Float64Array(n);
  for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n);
  return w;
}

/** 对数间隔频带（30Hz 起每倍频程 4 带），每带至少 1 个 bin。返回 [[k0,k1),...] */
function makeBands() {
  const binHz = SR / NFFT;
  const nBins = NFFT / 2 + 1;
  const ks = [];
  for (let i = 0; ; i++) {
    const f = 30 * Math.pow(2, i / 4);
    let k = Math.max(1, Math.round(f / binHz));
    if (f >= SR / 2) k = nBins;
    if (ks.length && k <= ks[ks.length - 1]) k = ks[ks.length - 1] + 1;
    ks.push(Math.min(k, nBins));
    if (k >= nBins) break;
  }
  const bands = [];
  for (let i = 0; i + 1 < ks.length; i++) if (ks[i + 1] > ks[i]) bands.push([ks[i], ks[i + 1]]);
  return bands;
}

/** STFT → 每帧各频带功率、低频（43–150Hz）功率。两帧并成一次复数 FFT。 */
function spectralFeatures(x) {
  const nFrames = x.length >= NFFT ? 1 + Math.floor((x.length - NFFT) / HOP) : 0;
  const bands = makeBands();
  const nb = bands.length;
  const nBins = NFFT / 2 + 1;
  const bandPow = new Float32Array(nFrames * nb);
  const lowPow = new Float32Array(nFrames);
  const fft = makeFFT(NFFT);
  const w = hann(NFFT);
  const re = new Float64Array(NFFT);
  const im = new Float64Array(NFFT);
  const pa = new Float64Array(nBins);
  const pb = new Float64Array(nBins);
  const norm = 1 / ((NFFT / 4) * (NFFT / 4)); // 满幅正弦 ≈ 1
  const kLo = Math.max(1, Math.round(43 / (SR / NFFT)));
  const kHi = Math.round(150 / (SR / NFFT));
  const store = (fr, p) => {
    const base = fr * nb;
    for (let b = 0; b < nb; b++) {
      let s = 0;
      for (let k = bands[b][0]; k < bands[b][1]; k++) s += p[k];
      bandPow[base + b] = s;
    }
    let lp = 0;
    for (let k = kLo; k <= kHi; k++) lp += p[k];
    lowPow[fr] = lp;
  };
  for (let f = 0; f < nFrames; f += 2) {
    const s0 = f * HOP;
    const has1 = f + 1 < nFrames;
    const s1 = (f + 1) * HOP;
    for (let i = 0; i < NFFT; i++) {
      re[i] = x[s0 + i] * w[i];
      im[i] = has1 ? x[s1 + i] * w[i] : 0;
    }
    fft(re, im);
    for (let k = 0; k < nBins; k++) {
      const j = (NFFT - k) & (NFFT - 1);
      const ar = 0.5 * (re[k] + re[j]);
      const ai = 0.5 * (im[k] - im[j]);
      const br = 0.5 * (im[k] + im[j]);
      const bi = -0.5 * (re[k] - re[j]);
      pa[k] = (ar * ar + ai * ai) * norm;
      pb[k] = (br * br + bi * bi) * norm;
    }
    store(f, pa);
    if (has1) store(f + 1, pb);
  }
  return { nFrames, nb, bands, bandPow, lowPow };
}

function movingAverage(a, half) {
  const n = a.length;
  const c = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) c[i + 1] = c[i] + a[i];
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const lo = Math.max(0, i - half);
    const hi = Math.min(n, i + half + 1);
    out[i] = (c[hi] - c[lo]) / (hi - lo);
  }
  return out;
}

function onsetEnvelope(flux) {
  const avg = movingAverage(flux, Math.round(0.25 * FPS));
  const o = new Float64Array(flux.length);
  for (let i = 0; i < flux.length; i++) o[i] = Math.max(0, flux[i] - avg[i]);
  return o;
}

function autocorr(o, maxLag) {
  const n = o.length;
  let mu = 0;
  for (let i = 0; i < n; i++) mu += o[i];
  mu /= n || 1;
  const c = new Float64Array(n);
  for (let i = 0; i < n; i++) c[i] = o[i] - mu;
  const r = new Float64Array(maxLag + 1);
  for (let l = 0; l <= maxLag && l < n; l++) {
    let s = 0;
    for (let i = 0; i + l < n; i++) s += c[i] * c[i + l];
    r[l] = s / (n - l);
  }
  const r0 = r[0] || 1;
  for (let l = 0; l <= maxLag; l++) r[l] /= r0;
  return r;
}

function interp(a, x) {
  const i = Math.floor(x);
  if (i < 0 || i + 1 >= a.length) return 0;
  const f = x - i;
  return a[i] * (1 - f) + a[i + 1] * f;
}

/** 速度先验：90–140 内为 1，区间外按对数距离（σ=0.35 倍频程）衰减 */
function tempoPrior(bpm) {
  if (bpm >= PREF_LO && bpm <= PREF_HI) return 1;
  const edge = bpm < PREF_LO ? PREF_LO : PREF_HI;
  const z = Math.log2(bpm / edge) / 0.35;
  return Math.exp(-0.5 * z * z);
}

/** F(f) = Σ o[n]·e^{-2πi·f·n/FPS}（用旋转递推，免去逐点三角函数） */
function fourier(o, freqHz) {
  const w = (-2 * Math.PI * freqHz) / FPS;
  const cr = Math.cos(w);
  const ci = Math.sin(w);
  let zr = 1;
  let zi = 0;
  let sr = 0;
  let si = 0;
  for (let n = 0; n < o.length; n++) {
    const v = o[n];
    if (v !== 0) { sr += v * zr; si += v * zi; }
    const nr = zr * cr - zi * ci;
    zi = zr * ci + zi * cr;
    zr = nr;
  }
  return [sr, si];
}
const mag = (c) => Math.hypot(c[0], c[1]);

function harmonicScore(o, bpm) {
  const f = bpm / 60;
  return mag(fourier(o, f)) + 0.5 * mag(fourier(o, 2 * f)) + 0.25 * mag(fourier(o, 4 * f));
}

/** 1ms 分辨率起音函数：d(t) = max(0, 10·log10(E[t,t+W) / E[t-W,t)))，阶跃起音的峰值正好落在起音时刻 */
function fineOnset(x, step, win) {
  const n = x.length;
  const c = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) c[i + 1] = c[i] + x[i] * x[i];
  const eps = (1e-3 * c[n]) / Math.max(1, n) + 1e-12;
  const m = Math.floor(n / step);
  const d = new Float64Array(m);
  for (let j = 0; j < m; j++) {
    const i = j * step;
    if (i - win < 0 || i + win > n) continue;
    const ef = (c[i + win] - c[i]) / win;
    const ep = (c[i] - c[i - win]) / win;
    const v = 10 * Math.log10((ef + eps) / (ep + eps));
    d[j] = v > 0 ? v : 0;
  }
  return d;
}

/** 两级一阶低通（用来取底鼓频段） */
function lowpass(x, fc) {
  const a = Math.exp((-2 * Math.PI * fc) / SR);
  const y = new Float32Array(x.length);
  let s1 = 0;
  let s2 = 0;
  for (let i = 0; i < x.length; i++) {
    s1 = a * s1 + (1 - a) * x[i];
    s2 = a * s2 + (1 - a) * s1;
    y[i] = s2;
  }
  return y;
}

/** 以底鼓为主的 1ms 起音函数：低频（<150Hz）起音 + 0.5 × 全频起音（各自按均值归一） */
function beatOnset(x, step, win) {
  const dFull = fineOnset(x, step, win);
  const dLow = fineOnset(lowpass(x, 150), step, win);
  let mf = 0;
  let ml = 0;
  for (let j = 0; j < dFull.length; j++) { mf += dFull[j]; ml += dLow[j]; }
  mf = mf / dFull.length || 1;
  ml = ml / dLow.length || 1;
  const d = new Float64Array(dFull.length);
  for (let j = 0; j < d.length; j++) d[j] = dLow[j] / ml + (0.5 * dFull[j]) / mf;
  return d;
}

/** 把 [tStart,tEnd] 内每一拍附近 ±range 的起音函数叠加，返回峰值相对网格的偏移 */
function foldPeak(d, stepSec, phase, P, tStart, tEnd, range) {
  const nb = Math.max(1, Math.round(range / stepSec));
  const acc = new Float64Array(2 * nb + 1);
  let count = 0;
  for (let k = Math.ceil((tStart - phase) / P); ; k++) {
    const tb = phase + k * P;
    if (tb > tEnd) break;
    const c = tb / stepSec;
    if (c - nb < 0 || c + nb + 1 >= d.length) continue;
    for (let j = -nb; j <= nb; j++) acc[j + nb] += interp(d, c + j);
    count++;
  }
  if (!count) return null;
  const sm = new Float64Array(acc.length);
  for (let i = 0; i < acc.length; i++) {
    sm[i] = (acc[Math.max(0, i - 1)] + 2 * acc[i] + acc[Math.min(acc.length - 1, i + 1)]) / 4;
  }
  let bi = 0;
  let mean = 0;
  for (let i = 0; i < sm.length; i++) { mean += sm[i]; if (sm[i] > sm[bi]) bi = i; }
  mean /= sm.length;
  let frac = 0;
  if (bi > 0 && bi < sm.length - 1) {
    const a = sm[bi - 1];
    const b = sm[bi];
    const cc = sm[bi + 1];
    const den = a - 2 * b + cc;
    if (den < 0) frac = (0.5 * (a - cc)) / den;
  }
  return {
    delta: (bi - nb + frac) * stepSec,
    peak: sm[bi] / count,
    contrast: sm[bi] / (mean + 1e-12),
    count,
    edge: bi === 0 || bi === sm.length - 1,
  };
}

/**
 * 把整首的起音函数按周期 P 折叠（2ms 一格，环形平滑），返回最强起音所在的相位。
 * 比傅里叶相位（相当于所有起音的圆周平均）更不容易被切分音、反拍拉偏。
 */
function foldFull(d, stepSec, P) {
  const bins = Math.max(16, Math.round(P / 0.002));
  const acc = new Float64Array(bins);
  const cnt = new Float64Array(bins);
  for (let j = 0; j < d.length; j++) {
    const b = Math.floor((mod(j * stepSec, P) / P) * bins) % bins;
    acc[b] += d[j];
    cnt[b]++;
  }
  for (let b = 0; b < bins; b++) acc[b] /= cnt[b] || 1;
  const sm = new Float64Array(bins);
  const kern = [1, 2, 3, 2, 1];
  for (let b = 0; b < bins; b++) {
    let s = 0;
    for (let q = -2; q <= 2; q++) s += kern[q + 2] * acc[(b + q + bins) % bins];
    sm[b] = s / 9;
  }
  let bi = 0;
  let mean = 0;
  for (let b = 0; b < bins; b++) { mean += sm[b]; if (sm[b] > sm[bi]) bi = b; }
  mean /= bins;
  const a = sm[(bi - 1 + bins) % bins];
  const c = sm[(bi + 1) % bins];
  const den = a - 2 * sm[bi] + c;
  const frac = den < 0 ? (0.5 * (a - c)) / den : 0;
  return { phase: mod(((bi + frac + 0.5) / bins) * P, P), contrast: sm[bi] / (mean + 1e-12) };
}

/** 每 winBeats 拍一段，测局部相位偏差（秒） */
function windowDeviations(d, stepSec, phase, P, duration, winBeats) {
  const wins = [];
  const span = winBeats * P;
  for (let ws = phase; ws + span <= duration + 1e-9; ws += span) {
    const g = foldPeak(d, stepSec, phase, P, ws, ws + span - 1e-6, Math.min(0.08, P / 8));
    if (g && g.contrast > 1.3 && !g.edge) wins.push({ t: ws + span / 2, delta: g.delta, w: g.peak });
  }
  const total = Math.max(1, Math.floor((duration - phase) / span));
  return { wins, total };
}

function audibleStart(x) {
  const hop = Math.round(0.02 * SR);
  const win = Math.round(0.05 * SR);
  const rms = [];
  for (let i = 0; i + win <= x.length; i += hop) {
    let s = 0;
    for (let j = i; j < i + win; j++) s += x[j] * x[j];
    rms.push(Math.sqrt(s / win));
  }
  if (!rms.length) return 0;
  const sorted = rms.slice().sort((a, b) => a - b);
  const ref = sorted[Math.floor(0.95 * (sorted.length - 1))];
  const thr = Math.max(ref * Math.pow(10, -35 / 20), Math.pow(10, -60 / 20));
  for (let i = 0; i < rms.length; i++) if (rms[i] >= thr) return (i * hop) / SR;
  return 0;
}

/** 对 22050Hz 单声道样本做完整分析（selftest 也可直接调用） */
function analyzeSamples(samples) {
  const n = samples.length;
  const duration = n / SR;
  let mu = 0;
  for (let i = 0; i < n; i++) mu += samples[i];
  mu /= n || 1;
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = samples[i] - mu;

  const fallback = (why) => ({
    bpm: 120, offset: 0, confidence: 0, duration: round(duration, 3),
    details: { error: why },
  });
  if (duration < 4) return fallback('音频太短（<4 秒），无法测拍');

  // ---- 2. 起音包络 ----
  const sf = spectralFeatures(x);
  const { nFrames, nb, bands, bandPow, lowPow } = sf;
  let meanPow = 0;
  for (let i = 0; i < bandPow.length; i++) meanPow += bandPow[i];
  meanPow /= bandPow.length || 1;
  if (!(meanPow > 1e-14)) return fallback('几乎是静音，无法测拍');
  const gamma = 1000 / meanPow;
  const L = new Float32Array(bandPow.length);
  for (let i = 0; i < bandPow.length; i++) L[i] = Math.log1p(gamma * bandPow[i]);
  let nLowBands = 0;
  while (nLowBands < nb && bands[nLowBands][1] <= 8) nLowBands++;
  const flux = new Float64Array(nFrames);
  const lowFlux = new Float64Array(nFrames);
  for (let f = 1; f < nFrames; f++) {
    let s = 0;
    let sl = 0;
    const a = f * nb;
    const p = (f - 1) * nb;
    for (let b = 0; b < nb; b++) {
      const dlt = L[a + b] - L[p + b];
      if (dlt > 0) { s += dlt; if (b < nLowBands) sl += dlt; }
    }
    flux[f] = s;
    lowFlux[f] = sl;
  }
  const o = onsetEnvelope(flux);
  const lowO = onsetEnvelope(lowFlux);
  let oSum = 0;
  for (let i = 0; i < o.length; i++) oSum += o[i];
  if (!(oSum > 0)) return fallback('找不到起音');

  // ---- 3. 粗速度：自相关 + 梳状打分 + 先验 ----
  // 用“全频起音 + 低频（底鼓）起音”各自归一后相加的包络做自相关：只看全频时，切分的贝斯/打击乐
  // （附点四分音符周期 = 1.5 拍）会让 2/3 倍速度（如 134→89）的得分反超；底鼓的周期只在真正的拍子上。
  let lowSum = 0;
  for (let i = 0; i < lowO.length; i++) lowSum += lowO[i];
  const oT = new Float64Array(o.length);
  for (let i = 0; i < o.length; i++) oT[i] = o[i] / oSum + (lowSum > 0 ? lowO[i] / lowSum : 0);
  const maxLag = Math.ceil((4 * 60 * FPS) / BPM_MIN) + 2;
  const r = autocorr(oT, maxLag);
  const scan = [];
  for (let i = 0; ; i++) {
    const b = BPM_MIN + i * 0.1;
    if (b > BPM_MAX + 1e-9) break;
    const lag = (60 * FPS) / b;
    let s = 0;
    for (let m = 1; m <= 4; m++) s += interp(r, m * lag) / m;
    scan.push({ bpm: b, raw: s, score: Math.max(0, s) * tempoPrior(b) });
  }
  const peaks = [];
  for (let i = 0; i < scan.length; i++) {
    const v = scan[i].score;
    if (v <= 0) continue;
    if ((i === 0 || v >= scan[i - 1].score) && (i === scan.length - 1 || v > scan[i + 1].score)) peaks.push(scan[i]);
  }
  peaks.sort((a, b) => b.score - a.score);
  if (!peaks.length) return fallback('自相关没有峰');

  // ---- 3b. 候选验证：对得分接近的前几个候选，各自精修速度后把 1ms 起音函数按拍长折叠，
  //          真实拍长下每拍的底鼓都落在同一相位（峰尖），3:2 之类的错误拍长会把峰摊到几个相位上 ----
  const step = 22;
  const stepSec = step / SR;
  const d = beatOnset(x, step, Math.round(0.02 * SR));
  const cands = peaks.filter((p) => p.score >= 0.6 * peaks[0].score).slice(0, 4).map((p) => {
    const lo0 = p.bpm * 0.985;
    const n0 = Math.round((p.bpm * 0.03) / 0.02) + 1;
    let bk = 0;
    let bv = -1;
    const sv = new Float64Array(n0);
    for (let i = 0; i < n0; i++) { sv[i] = harmonicScore(o, lo0 + i * 0.02); if (sv[i] > bv) { bv = sv[i]; bk = i; } }
    let fk = 0;
    if (bk > 0 && bk < n0 - 1) { const den = sv[bk - 1] - 2 * sv[bk] + sv[bk + 1]; if (den < 0) fk = (0.5 * (sv[bk - 1] - sv[bk + 1])) / den; }
    const fine = lo0 + (bk + fk) * 0.02;
    const contrast = foldFull(d, stepSec, 60 / fine).contrast;
    return { bpm: p.bpm, fine, score: p.score, contrast, total: p.score * contrast };
  });
  cands.sort((p, q) => q.total - p.total);
  const bpm0 = cands[0].bpm;

  // ---- 4. 精搜速度：整曲傅里叶幅度（基频 + 谐波） ----
  const lo = bpm0 * 0.98;
  const hi = bpm0 * 1.02;
  const stepB = 0.01;
  const nS = Math.round((hi - lo) / stepB) + 1;
  const hs = new Float64Array(nS);
  let bi = 0;
  for (let i = 0; i < nS; i++) {
    hs[i] = harmonicScore(o, lo + i * stepB);
    if (hs[i] > hs[bi]) bi = i;
  }
  let frac = 0;
  if (bi > 0 && bi < nS - 1) {
    const den = hs[bi - 1] - 2 * hs[bi] + hs[bi + 1];
    if (den < 0) frac = (0.5 * (hs[bi - 1] - hs[bi + 1])) / den;
  }
  let bpm = lo + (bi + frac) * stepB;
  let P = 60 / bpm;
  const F = fourier(o, bpm / 60);
  const coherence = mag(F) / oSum;
  const fourierPhase = mod((-Math.atan2(F[1], F[0]) / (2 * Math.PI)) * P + T_OFF, P);

  // ---- 4b. 整曲折叠峰值精修 BPM：±0.05 内步长 0.001，取 1ms 起音函数折叠峰最尖的速度（比帧级傅里叶更准） ----
  let ff = foldFull(d, stepSec, P);
  if (ff.contrast >= 1.5) {
    const span = 0.05;
    const stepP = 0.001;
    const nP = Math.round((2 * span) / stepP) + 1;
    const sc = new Float64Array(nP);
    let bj = 0;
    for (let i = 0; i < nP; i++) {
      sc[i] = foldFull(d, stepSec, 60 / (bpm - span + i * stepP)).contrast;
      if (sc[i] > sc[bj]) bj = i;
    }
    let fr = 0;
    if (bj > 0 && bj < nP - 1) {
      const den = sc[bj - 1] - 2 * sc[bj] + sc[bj + 1];
      if (den < 0) fr = (0.5 * (sc[bj - 1] - sc[bj + 1])) / den;
    }
    if (bj > 0 && bj < nP - 1) {
      bpm = bpm - span + (bj + fr) * stepP;
      P = 60 / bpm;
      ff = foldFull(d, stepSec, P);
    }
  }
  // ---- 5. 节拍相位：1ms 起音函数按周期折叠，取最强起音处；折叠不清楚时退回傅里叶相位 ----
  let phase = ff.contrast >= 1.5 ? ff.phase : fourierPhase;

  // ---- 5b. 反拍检查（底鼓应在拍上） ----
  const atFrame = (arr, t) => interp(arr, (t - T_OFF) * FPS);
  let lowOn = 0;
  let lowOff = 0;
  let fullOn = 0;
  let fullOff = 0;
  for (let t = phase; t < duration; t += P) {
    lowOn += atFrame(lowO, t); lowOff += atFrame(lowO, t + P / 2);
    fullOn += atFrame(o, t); fullOff += atFrame(o, t + P / 2);
  }
  let offbeatFlip = false;
  if (lowOff > 1.5 * lowOn && fullOff > 0.6 * fullOn) {
    phase = mod(phase + P / 2, P);
    offbeatFlip = true;
  }

  // ---- 6. 局部精修相位（亚毫秒） ----
  const g = foldPeak(d, stepSec, phase, P, 0, duration, Math.min(0.02, P / 16));
  if (g && !g.edge && g.contrast > 1.15) phase = mod(phase + g.delta, P);

  // ---- 7. 分段稳定度；线性漂移 → 修正 BPM ----
  const WIN_BEATS = 32;
  let dev = windowDeviations(d, stepSec, phase, P, duration, WIN_BEATS);
  let driftCorrected = false;
  if (dev.wins.length >= 3) {
    let sw = 0; let st = 0; let sd = 0;
    for (const w of dev.wins) { sw += w.w; st += w.w * w.t; sd += w.w * w.delta; }
    const tm = st / sw;
    const dm = sd / sw;
    let sxx = 0; let sxy = 0;
    for (const w of dev.wins) { sxx += w.w * (w.t - tm) ** 2; sxy += w.w * (w.t - tm) * (w.delta - dm); }
    const slope = sxx > 0 ? sxy / sxx : 0;
    let res = 0;
    for (const w of dev.wins) res += w.w * (w.delta - dm - slope * (w.t - tm)) ** 2;
    res = Math.sqrt(res / sw);
    const spanT = dev.wins[dev.wins.length - 1].t - dev.wins[0].t;
    if (Math.abs(slope * spanT) > 0.004 && res < 0.012 && Math.abs(slope) < 0.01) {
      const kMid = Math.round((tm - phase) / P);
      const anchor = phase + kMid * P + dm;
      P *= 1 + slope;
      bpm = 60 / P;
      phase = mod(anchor - kMid * P, P);
      const g2 = foldPeak(d, stepSec, phase, P, 0, duration, Math.min(0.02, P / 16));
      if (g2 && !g2.edge && g2.contrast > 1.15) phase = mod(phase + g2.delta, P);
      dev = windowDeviations(d, stepSec, phase, P, duration, WIN_BEATS);
      driftCorrected = true;
    }
  }
  let sw = 0; let s2 = 0; let inTol = 0; let maxDev = 0;
  for (const w of dev.wins) {
    sw += w.w; s2 += w.w * w.delta * w.delta;
    if (Math.abs(w.delta) <= 0.02) inTol += w.w;
    maxDev = Math.max(maxDev, Math.abs(w.delta));
  }
  const stability = sw > 0 ? inTol / sw : 0;
  const rmsDev = sw > 0 ? Math.sqrt(s2 / sw) : null;
  const coverage = dev.total > 0 ? Math.min(1, dev.wins.length / dev.total) : 0;

  // ---- 8. 小节强拍：4 个相位的低频能量 + 拍间频谱变化 ----
  const b0 = mod(phase, P);
  const nBeats = Math.floor((duration - b0) / P) + 1;
  const frameOf = (t) => (t * SR - NFFT / 2) / HOP; // 帧中心时间 → 帧号
  const lowE = new Float64Array(nBeats);
  const nov = new Float64Array(nBeats);
  let prevV = null;
  const V = new Float64Array(nb);
  for (let k = 0; k < nBeats; k++) {
    const tb = b0 + k * P;
    const f0 = Math.max(0, Math.ceil(frameOf(tb - 0.02)));
    const f1 = Math.min(nFrames - 1, Math.floor(frameOf(tb + 0.1)));
    let s = 0; let c = 0;
    for (let f = f0; f <= f1; f++) { s += lowPow[f]; c++; }
    lowE[k] = c ? s / c : 0;
    const g0 = Math.max(0, Math.ceil(frameOf(tb)));
    const g1 = Math.min(nFrames - 1, Math.floor(frameOf(tb + P) - 1e-9));
    V.fill(0);
    let cv = 0;
    for (let f = g0; f <= g1; f++) { for (let b = 0; b < nb; b++) V[b] += L[f * nb + b]; cv++; }
    if (cv) for (let b = 0; b < nb; b++) V[b] /= cv;
    if (prevV && cv) { let dsum = 0; for (let b = 0; b < nb; b++) dsum += Math.abs(V[b] - prevV[b]); nov[k] = dsum; }
    prevV = cv ? Float64Array.from(V) : prevV;
  }
  const M = [0, 0, 0, 0]; const N = [0, 0, 0, 0]; const cM = [0, 0, 0, 0]; const cN = [0, 0, 0, 0];
  for (let k = 0; k < nBeats; k++) {
    const j = k % 4;
    M[j] += lowE[k]; cM[j]++;
    if (k >= 1) { N[j] += nov[k]; cN[j]++; }
  }
  for (let j = 0; j < 4; j++) { M[j] = cM[j] ? M[j] / cM[j] : 0; N[j] = cN[j] ? N[j] / cN[j] : 0; }
  const mM = (M[0] + M[1] + M[2] + M[3]) / 4 || 1e-12;
  const mN = (N[0] + N[1] + N[2] + N[3]) / 4 || 1e-12;
  const scores = M.map((m, j) => (m / mM - 1) + 0.5 * (N[j] / mN - 1));
  const order = [0, 1, 2, 3].sort((a, b) => scores[b] - scores[a]);
  const jBest = order[0];
  const margin = scores[order[0]] - scores[order[1]];

  // ---- 9. offset ----
  const aStart = audibleStart(x);
  // 允许 10ms 的负容差：强拍实测在 -0.4ms 这种情况算作 0，而不是跳到下一小节
  const thr = Math.max(-0.01, aStart - 0.03);
  const bar = 4 * P;
  let offset = b0 + jBest * P;
  while (offset - bar >= thr - 1e-9) offset -= bar;
  while (offset < thr - 1e-9) offset += bar;
  offset = Math.max(0, offset);

  const confidence = 0.45 * clamp(coherence / 0.3, 0, 1)
    + 0.35 * stability * clamp(coverage / 0.5, 0, 1)
    + 0.2 * clamp(margin / 0.15, 0, 1);

  return {
    bpm: round(bpm, 3),
    offset: round(offset, 4),
    confidence: round(confidence, 3),
    duration: round(duration, 3),
    details: {
      firstBeat: round(b0, 4),
      beatPeriod: round(P, 5),
      barDuration: round(bar, 4),
      audibleStart: round(aStart, 3),
      coherence: round(coherence, 3),
      stability: round(stability, 3),
      coverage: round(coverage, 3),
      rmsDevMs: rmsDev == null ? null : round(rmsDev * 1000, 1),
      maxDevMs: round(maxDev * 1000, 1),
      windows: dev.wins.length,
      driftCorrected,
      offbeatFlip,
      phaseFoldContrast: round(ff.contrast, 2),
      phaseVsFourierMs: round((mod(phase - fourierPhase + P / 2, P) - P / 2) * 1000, 1),
      downbeatPhase: jBest,
      downbeatScores: scores.map((v) => round(v, 3)),
      downbeatMargin: round(margin, 3),
      lowEnergyByPhase: M.map((v) => round(v / mM, 3)),
      noveltyByPhase: N.map((v) => round(v / mN, 3)),
      bpmCoarse: round(bpm0, 2),
      bpmCandidates: cands.map((c) => ({ bpm: round(c.fine, 2), acf: round(c.score, 3), foldContrast: round(c.contrast, 2), total: round(c.total, 3) })),
    },
  };
}

/** 测一个音频文件。 */
async function detectBeats(file) {
  const x = await decodeMono(file, SR);
  return analyzeSamples(x);
}

module.exports = { detectBeats, analyzeSamples, SAMPLE_RATE: SR, internals: { spectralFeatures, makeBands, fineOnset, beatOnset, lowpass, foldFull, foldPeak, NFFT, HOP } };

if (require.main === module) {
  const file = process.argv[2];
  if (!file) {
    console.error('用法：node app/audio/beat.js <音频文件>');
    process.exit(2);
  }
  detectBeats(file)
    .then((r) => console.log(JSON.stringify(r, null, 2)))
    .catch((e) => { console.error(e.message || e); process.exit(1); });
}
