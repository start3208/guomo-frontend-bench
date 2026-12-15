'use strict';
/**
 * app/audio/mix.js —— 混音：BGM（强拍对齐 t=0、按整小节循环、压低、淡出）+ 作品原声片段 + 音效轨，
 * 最后两遍 loudnorm 把整体响度归一到约 -14 LUFS、真峰值 ≤ -1 dBTP。
 *
 * 导出：
 *   mixAudio({
 *     duration,                                   // 输出时长（秒），输出样本数正好是 round(duration*48000)
 *     bgm:   { file, offset?, bpm?, gainDb?, fadeIn? }, // offset/bpm 省略时自动测（beat.js）；fadeIn 默认 0.005 秒防咔声
 *     duck:  [{ start, end, gainDb }],            // 区间内 BGM 压到 gainDb（负数），前后各 0.25 秒余弦过渡
 *     clips: [{ file, srcStart?, dur?, at, gainDb? }], // 作品原声：源文件 srcStart 起 dur 秒，放在视频 at 秒，
 *                                                 //   前后各 0.15 秒淡入淡出；没有音轨的文件直接跳过
 *     sfx:   { file, gainDb? },                   // sfx.js 输出的音效轨（从 t=0 对齐）
 *     out,                                        // .m4a → AAC 192k / 48kHz / 立体声；.wav → 16 位 PCM / 48kHz / 立体声
 *                                                 //   （m4a 容器时长精确等于 duration；AAC 按 1024 样本成帧，ffmpeg 解码时
 *                                                 //    末尾可能多出不到 1024 个补零样本，复用进视频时以容器时长为准）
 *     // 可选：targetLufs(-14) truePeakCeiling(-1) fadeOut(3) duckRamp(0.25) clipFade(0.15) onLog(fn)
 *   }) -> Promise<{ out, duration, lufs, truePeak, lra, normalization, bgm, clips, ... }>
 *
 * BGM 循环：曲子从 offset 起剩余长度不够时，循环段 = 从第一个强拍（offset）起的整数个小节
 *   （优先 4 小节的倍数，并避开曲尾已经变弱的小节），在循环点的小节线处接回第一个强拍，
 *   用 acrossfade 交叉淡化约 1 拍（两段都踩在同一拍网格上，所以拍子不会错位）。
 * 响度：第一遍测量；如果直接加增益会让真峰值超标，先在 4 倍过采样下限幅；
 *   第二遍用测得的数据做线性 loudnorm（等于纯增益，不改动态）。编码后再测一次，真峰值超标就自动重做。
 *
 * 命令行：node app/audio/mix.js <配置.json>   （配置就是 mixAudio 的参数对象）
 */
const fs = require('fs');
const path = require('path');
const { ffmpeg, audioInfo, decodeMono, measureLoudness, round } = require('./util');
const { detectBeats } = require('./beat');

const SR = 48000;

const num = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
/** 数字转成 ffmpeg 好解析的定点小数字符串（不会出现 1e-7 这种写法） */
function f6(v) {
  let s = Number(v).toFixed(6);
  if (s.includes('.')) s = s.replace(/0+$/, '').replace(/\.$/, '');
  return s === '-0' ? '0' : s;
}

function rms(x, a, b) {
  a = Math.max(0, a); b = Math.min(x.length, b);
  let s = 0;
  for (let i = a; i < b; i++) s += x[i] * x[i];
  return b > a ? Math.sqrt(s / (b - a)) : 0;
}

/** 规划 BGM：要不要循环、循环几个小节、分几段 */
async function planBgm(bgm, duration) {
  const file = bgm.file;
  const info = await audioInfo(file);
  if (!info.hasAudio) throw new Error('BGM 文件没有音轨：' + file);
  let bpm = Number(bgm.bpm);
  let offset = Number(bgm.offset);
  let detected = null;
  if (!(bpm > 0) || !(offset >= 0)) {
    detected = await detectBeats(file);
    if (!(bpm > 0)) bpm = detected.bpm;
    if (!(offset >= 0)) offset = detected.offset;
  }
  const beat = 60 / bpm;
  const bar = 4 * beat;
  const xf = Math.min(1, Math.max(0.2, num(bgm.crossfade, beat)));
  const plan = { file, bpm, offset, gainDb: num(bgm.gainDb, 0), detected: !!detected, beat, bar, crossfade: xf, loop: null };
  let srcDur = info.duration;
  if (srcDur - offset >= duration + 0.1) {
    plan.segments = [{ start: offset, len: duration }];
    return plan;
  }
  // 解码看真实长度和每小节能量
  const rate = 11025;
  const x = await decodeMono(file, rate);
  srcDur = x.length / rate;
  if (offset >= srcDur - 0.05) throw new Error('BGM 的 offset（' + offset + ' 秒）超出了曲子长度');
  if (srcDur - offset >= duration + 0.01) {
    plan.segments = [{ start: offset, len: duration }];
    return plan;
  }
  const at = (t) => Math.round(t * rate);
  const maxBars = Math.floor((srcDur - offset - xf - 0.02) / bar);
  if (maxBars < 1) {
    // 曲子比一小节还短：只能整段硬循环（不再保证小节对齐）
    const len = Math.max(0.2, srcDur - offset - xf - 0.02);
    plan.loop = { bars: 0, seconds: len, note: 'BGM 短于一小节，无法按小节循环' };
  } else {
    const barRms = [];
    for (let m = 0; m < maxBars; m++) barRms.push(rms(x, at(offset + m * bar), at(offset + (m + 1) * bar)));
    const sorted = barRms.slice().sort((p, q) => p - q);
    const thr = sorted[Math.floor(sorted.length / 2)] * Math.pow(10, -6 / 20);
    const tailRms = (m) => rms(x, at(offset + m * bar), at(offset + m * bar + xf));
    let M = maxBars;
    while (M > 1 && !(barRms[M - 1] >= thr && tailRms(M) >= thr)) M--;
    if (M >= 8) M -= M % 4;
    plan.loop = { bars: M, seconds: M * bar };
  }
  const loopS = Math.round(plan.loop.seconds * SR);
  const xfS = Math.round(xf * SR);
  const N = Math.round(duration * SR);
  const nSeg = Math.ceil(N / loopS - 1e-9);
  const availS = Math.floor((srcDur - offset) * SR);
  plan.segments = [];
  for (let i = 0; i < nSeg; i++) {
    const lenS = i < nSeg - 1 ? loopS + xfS : Math.min(availS, Math.max(N - (nSeg - 1) * loopS, xfS) + Math.round(0.05 * SR));
    plan.segments.push({ start: offset, len: lenS / SR, startSample: Math.round(offset * SR), lenSamples: lenS });
  }
  plan.loop.count = nSeg - 1;
  plan.loop.points = Array.from({ length: nSeg - 1 }, (_, i) => round(((i + 1) * loopS) / SR, 4));
  plan.loop.crossfadeSamples = xfS;
  return plan;
}

/** 压低 BGM 的增益表达式（ffmpeg volume 滤镜，eval=frame，t 为帧起始时间） */
function duckExpression(duck, ramp) {
  const parts = [];
  for (const d of duck || []) {
    const s = Number(d && d.start);
    const e = Number(d && d.end);
    const g = num(d && d.gainDb, -12);
    if (!Number.isFinite(s) || !Number.isFinite(e) || !(e > s) || !(g < 0)) continue;
    const attack = Math.max(.01, num(d.attack, ramp));
    const release = Math.max(.01, num(d.release, ramp));
    const S0 = s - attack, E1 = e + release;
    const depth = 'if(lt(t,(' + f6(S0) + ')),0,if(lt(t,(' + f6(s) + ')),0.5-0.5*cos(PI*(t-(' + f6(S0) + '))/' + f6(attack) +
      '),if(lte(t,(' + f6(e) + ')),1,if(lte(t,(' + f6(E1) + ')),0.5+0.5*cos(PI*(t-(' + f6(e) + '))/' + f6(release) + '),0))))';
    if (d.equalPower) {
      const powerDrop = 1 - Math.pow(10, g / 10);
      parts.push('10*log(1-' + f6(powerDrop) + '*(' + depth + '))/log(10)');
    } else {
      parts.push('(' + f6(g) + ')*' + depth);
    }
  }
  if (!parts.length) return null;
  let m = parts[0];
  for (let i = 1; i < parts.length; i++) m = 'min(' + m + ',' + parts[i] + ')';
  return { expr: 'pow(10,(' + m + ')/20)', count: parts.length };
}

function parseLoudnormJson(stderr) {
  const s = String(stderr);
  const i = s.lastIndexOf('"input_i"');
  if (i < 0) throw new Error('没读到 loudnorm 的测量结果：' + s.slice(-800));
  const a = s.lastIndexOf('{', i);
  const b = s.indexOf('}', i);
  const j = JSON.parse(s.slice(a, b + 1));
  const f = (k) => { const v = parseFloat(j[k]); return Number.isFinite(v) ? v : (String(j[k]).includes('-inf') ? -Infinity : NaN); };
  return {
    input_i: f('input_i'), input_tp: f('input_tp'), input_lra: f('input_lra'), input_thresh: f('input_thresh'),
    output_i: f('output_i'), output_tp: f('output_tp'), target_offset: f('target_offset'),
    normalization_type: j.normalization_type,
  };
}

const clampTo = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

async function mixAudio(opts = {}) {
  const t0 = Date.now();
  const duration = Number(opts.duration);
  if (!(duration > 0)) throw new Error('mixAudio：duration 必须是正数（秒）');
  const out = opts.out;
  if (!out) throw new Error('mixAudio：缺少 out');
  const ext = path.extname(out).toLowerCase();
  const isWav = ext === '.wav';
  if (!isWav && !['.m4a', '.mp4', '.aac'].includes(ext)) throw new Error('mixAudio：out 只支持 .m4a 或 .wav');
  const log = typeof opts.onLog === 'function' ? opts.onLog : () => {};
  const N = Math.round(duration * SR);
  const targetI = num(opts.targetLufs, -14);
  const tpCeiling = num(opts.truePeakCeiling, -1);
  let tpTarget = Math.min(tpCeiling - 0.5, num(opts.truePeakTarget, isWav ? -1.5 : -2));
  const fadeOut = Math.max(0, Math.min(num(opts.fadeOut, 3), duration / 2));
  const duckRamp = Math.max(0.01, num(opts.duckRamp, 0.25));
  const clipFade = Math.max(0, num(opts.clipFade, 0.15));

  const inputs = [];
  const filters = [];
  const mixLabels = [];
  const report = { out, requestedDuration: duration };
  const fmt = 'aresample=' + SR + ',aformat=sample_fmts=fltp:channel_layouts=stereo';

  // ---- BGM ----
  if (opts.bgm && opts.bgm.file) {
    const plan = await planBgm(opts.bgm, duration);
    const segLabels = [];
    plan.segments.forEach((sg, i) => {
      const idx = inputs.length;
      inputs.push(['-i', plan.file]);
      const s0 = sg.startSample != null ? sg.startSample : Math.round(sg.start * SR);
      const s1 = s0 + (sg.lenSamples != null ? sg.lenSamples : Math.round(sg.len * SR));
      filters.push('[' + idx + ':a:0]' + fmt + ',atrim=start_sample=' + s0 + ':end_sample=' + s1 + ',asetpts=N/SR/TB[bs' + i + ']');
      segLabels.push('bs' + i);
    });
    let cur = segLabels[0];
    for (let i = 1; i < segLabels.length; i++) {
      filters.push('[' + cur + '][' + segLabels[i] + ']acrossfade=ns=' + plan.loop.crossfadeSamples + ':o=1:c1=hsin:c2=hsin[bx' + i + ']');
      cur = 'bx' + i;
    }
    let chain = '[' + cur + ']apad=whole_len=' + N + ',atrim=end_sample=' + N + ',asetpts=N/SR/TB';
    // 起点通常切在一首歌中间（比如 drop），开头 5ms 淡入防止硬切的咔声，不影响强拍的冲击感
    const bgmFadeIn = Math.max(0, num(opts.bgm.fadeIn, 0.005));
    if (bgmFadeIn > 0) chain += ',afade=t=in:st=0:d=' + f6(bgmFadeIn);
    if (plan.gainDb) chain += ',volume=' + f6(plan.gainDb) + 'dB';
    const dk = duckExpression(opts.duck, duckRamp);
    if (dk) chain += ",asetnsamples=n=128:p=0,volume=volume='" + dk.expr + "':eval=frame";
    filters.push(chain + '[bgm]');
    mixLabels.push('bgm');
    report.bgm = {
      file: plan.file, bpm: plan.bpm, offset: plan.offset, gainDb: plan.gainDb, autoDetected: plan.detected,
      loop: plan.loop ? { bars: plan.loop.bars, seconds: round(plan.loop.seconds, 4), count: plan.loop.count,
        points: plan.loop.points, crossfade: round(plan.crossfade, 3), note: plan.loop.note } : null,
      ducks: dk ? dk.count : 0,
    };
  } else {
    filters.push('anullsrc=r=' + SR + ':cl=stereo,atrim=end_sample=' + N + ',asetpts=N/SR/TB[base]');
    mixLabels.push('base');
    report.bgm = null;
  }

  // ---- 作品原声片段 ----
  const used = [];
  const skipped = [];
  const clips = Array.isArray(opts.clips) ? opts.clips : [];
  for (let ci = 0; ci < clips.length; ci++) {
    const c = clips[ci] || {};
    const file = c.file;
    let info;
    try {
      if (!file) throw new Error('缺少 file');
      info = await audioInfo(file);
    } catch (e) {
      skipped.push({ index: ci, file, reason: e.message });
      continue;
    }
    if (!info.hasAudio) { skipped.push({ index: ci, file, reason: '没有音轨' }); continue; }
    let at = num(c.at, 0);
    let src = Math.max(0, num(c.srcStart, 0));
    let dur = num(c.dur, info.duration - src);
    if (at < 0) { src -= at; dur += at; at = 0; }
    dur = Math.min(dur, info.duration - src, duration - at);
    if (!(dur > 0.05)) { skipped.push({ index: ci, file, reason: '有效长度不足 0.05 秒（srcStart/at 超出范围）' }); continue; }
    const fadeIn = Math.min(Math.max(0, num(c.fadeIn, clipFade)), dur / 2);
    const fadeOutClip = Math.min(Math.max(0, num(c.fadeOut, clipFade)), dur / 2);
    const curve = c.equalPower ? ':curve=qsin' : '';
    const idx = inputs.length;
    inputs.push(['-ss', f6(src), '-t', f6(dur), '-i', file]);
    let chain = '[' + idx + ':a:0]' + fmt + ',asetpts=N/SR/TB';
    if (fadeIn > 0) chain += ',afade=t=in:st=0:d=' + f6(fadeIn) + curve;
    if (fadeOutClip > 0) chain += ',afade=t=out:st=' + f6(dur - fadeOutClip) + ':d=' + f6(fadeOutClip) + curve;
    const g = num(c.gainDb, 0);
    if (g) chain += ',volume=' + f6(g) + 'dB';
    const delay = Math.round(at * SR);
    if (delay > 0) chain += ',adelay=delays=' + delay + 'S:all=1';
    filters.push(chain + '[c' + used.length + ']');
    mixLabels.push('c' + used.length);
    used.push({ index: ci, file, at: round(at, 4), srcStart: round(src, 4), dur: round(dur, 4) });
  }
  report.clips = { used: used.length, skipped };

  // ---- 音效轨 ----
  report.sfx = false;
  if (opts.sfx && opts.sfx.file) {
    const info = await audioInfo(opts.sfx.file).catch(() => null);
    if (info && info.hasAudio) {
      const idx = inputs.length;
      inputs.push(['-i', opts.sfx.file]);
      const g = num(opts.sfx.gainDb, 0);
      filters.push('[' + idx + ':a:0]' + fmt + ',asetpts=N/SR/TB' + (g ? ',volume=' + f6(g) + 'dB' : '') + '[sfx]');
      mixLabels.push('sfx');
      report.sfx = true;
    } else {
      report.sfxSkipped = '音效文件不存在或没有音轨：' + opts.sfx.file;
    }
  }

  // ---- 混合 + 结尾淡出 ----
  if (mixLabels.length === 1) filters.push('[' + mixLabels[0] + ']anull[mix]');
  else filters.push(mixLabels.map((l) => '[' + l + ']').join('') + 'amix=inputs=' + mixLabels.length + ':duration=first:dropout_transition=0:normalize=0[mix]');
  const fade = fadeOut > 0 ? ',afade=t=out:st=' + f6(duration - fadeOut) + ':d=' + f6(fadeOut) : '';
  const base = filters.join(';');
  const inArgs = inputs.flat();

  const measure = async (limiter) => {
    const g = base + ';[mix]asetpts=N/SR/TB' + fade + (limiter || '') + ',loudnorm=I=' + f6(targetI) + ':TP=' + f6(tpTarget) + ':LRA=50:print_format=json[o]';
    const { stderr } = await ffmpeg(['-v', 'info', '-nostats', ...inArgs, '-filter_complex', g, '-map', '[o]', '-f', 'null', '-'], { collectStdout: false });
    return parseLoudnormJson(stderr);
  };

  const enc = isWav ? ['-c:a', 'pcm_s16le'] : ['-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart'];
  fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
  let passes = 0;
  let final = null;
  let limiterInfo = null;
  let normType = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    log({ stage: 'measure', attempt });
    let m = await measure('');
    passes++;
    let limiter = '';
    limiterInfo = null;
    const silent = !(m.input_i > -70);
    if (!silent) {
      const gain = targetI - m.input_i;
      let predicted = m.input_tp + gain;
      if (predicted > tpTarget - 0.2) {
        // 直接加增益会让真峰值超标：先加增益，再在 192kHz 下限幅；限幅后复测，仍超标就再压低门限（最多 3 次），
        // 保证第二遍 loudnorm 能走线性模式（纯增益，不改动态）
        let limDb = tpTarget - 0.5;
        limiterInfo = { preGainDb: round(gain, 2), overshootDb: round(predicted - tpTarget, 2) };
        for (let k = 0; k < 3; k++) {
          // alimiter 的延迟补偿会让帧时间戳后移 attack 毫秒（样本本身是对齐的），所以之后按样本数重写时间戳
          limiter = ',volume=' + f6(gain) + 'dB,aresample=192000,alimiter=limit=' + f6(Math.pow(10, limDb / 20)) +
            ':attack=1.5:release=80:level=0:latency=1,aresample=' + SR + ',asetpts=N/SR/TB';
          m = await measure(limiter);
          passes++;
          predicted = m.input_tp + (targetI - m.input_i);
          limiterInfo.limitDbTP = round(limDb, 2);
          if (predicted <= tpTarget - 0.05) break;
          limDb -= predicted - tpTarget + 0.2;
        }
      }
    }
    let tail;
    if (silent) {
      tail = ',aresample=' + SR;
    } else {
      tail = ',loudnorm=I=' + f6(targetI) + ':TP=' + f6(tpTarget) + ':LRA=50' +
        ':measured_I=' + f6(clampTo(m.input_i, -99, 0)) + ':measured_TP=' + f6(clampTo(m.input_tp, -99, 99)) +
        ':measured_LRA=' + f6(clampTo(m.input_lra, 0, 99)) + ':measured_thresh=' + f6(clampTo(m.input_thresh, -99, 0)) +
        ':offset=' + f6(clampTo(Number.isFinite(m.target_offset) ? m.target_offset : 0, -99, 99)) +
        ':linear=true:print_format=json,aresample=' + SR;
    }
    const g = base + ';[mix]asetpts=N/SR/TB' + fade + limiter + tail + ',apad=whole_len=' + N + ',atrim=end_sample=' + N + ',asetpts=N/SR/TB[o]';
    log({ stage: 'render', attempt });
    const { stderr } = await ffmpeg(['-v', 'info', '-nostats', ...inArgs, '-filter_complex', g, '-map', '[o]',
      ...enc, '-ar', String(SR), '-ac', '2', '-y', out], { collectStdout: false });
    passes++;
    normType = silent ? 'none（静音）' : (parseLoudnormJson(stderr).normalization_type || 'unknown');
    final = await measureLoudness(out);
    if (silent || !(final.truePeak > tpCeiling)) break;
    // 编码后真峰值超标（AAC 会有一点过冲）：降低目标重做
    tpTarget -= final.truePeak - tpCeiling + 0.3;
    log({ stage: 'retry', truePeak: final.truePeak, newTarget: tpTarget });
  }
  const info = await audioInfo(out);
  return Object.assign(report, {
    duration: round(info.duration, 4),
    samples: N,
    lufs: final.integrated,
    truePeak: final.truePeak,
    lra: final.lra,
    normalization: normType,
    truePeakTarget: round(tpTarget, 2),
    limiter: limiterInfo,
    passes,
    elapsedMs: Date.now() - t0,
  });
}

module.exports = { mixAudio, planBgm, duckExpression };

if (require.main === module) {
  const cfg = process.argv[2];
  if (!cfg) {
    console.error('用法：node app/audio/mix.js <配置.json>');
    process.exit(2);
  }
  const opts = JSON.parse(fs.readFileSync(cfg, 'utf8'));
  const dir = path.dirname(path.resolve(cfg));
  const abs = (p) => (p && !path.isAbsolute(p) ? path.join(dir, p) : p);
  if (opts.bgm) opts.bgm.file = abs(opts.bgm.file);
  if (opts.sfx) opts.sfx.file = abs(opts.sfx.file);
  (opts.clips || []).forEach((c) => { c.file = abs(c.file); });
  opts.out = abs(opts.out);
  mixAudio(opts)
    .then((r) => console.log(JSON.stringify(r, null, 2)))
    .catch((e) => { console.error(e.message || e); process.exit(1); });
}
