'use strict';
/**
 * app/audio/util.js —— 声音模块共用的小工具（只依赖 Node 内置模块 + 本机 ffmpeg/ffprobe）。
 *
 * - run / ffmpeg / ffprobe：以参数数组方式调用（不经过 shell，路径里有空格、中文都安全）
 * - audioInfo(file)：有没有音轨、音轨时长
 * - decodeMono(file, sr)：解码成单声道 float32
 * - encodeWav / writeWav：写 16 位 PCM（或 32 位浮点）WAV
 * - measureLoudness(file)：用 ebur128 测整体响度（LUFS）、响度范围（LU）和真峰值（dBTP）
 *
 * 约定：本机删除命令会被拦截，所以这里的函数从不删文件，输出一律覆盖写。
 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const FFPROBE = process.env.FFPROBE_PATH || 'ffprobe';

function tail(s, n = 1500) {
  s = String(s || '').trim();
  return s.length > n ? '…' + s.slice(-n) : s;
}

/** 运行外部命令，收集 stdout（Buffer）和 stderr（字符串）。非 0 退出码时 reject。 */
function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    let p;
    try {
      p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      reject(new Error('无法启动 ' + cmd + '：' + e.message));
      return;
    }
    const out = [];
    const err = [];
    p.stdout.on('data', (d) => { if (opts.collectStdout !== false) out.push(d); });
    p.stderr.on('data', (d) => err.push(d));
    p.on('error', (e) => reject(new Error('无法启动 ' + cmd + '：' + e.message)));
    p.on('close', (code) => {
      const stderr = Buffer.concat(err).toString('utf8');
      if (code !== 0) {
        const e = new Error(path.basename(cmd) + ' 失败（退出码 ' + code + '）：' + tail(stderr));
        e.stderr = stderr;
        e.exitCode = code;
        reject(e);
        return;
      }
      resolve({ stdout: Buffer.concat(out), stderr });
    });
  });
}

function ffmpeg(args, opts) {
  return run(FFMPEG, ['-hide_banner', '-nostdin', ...args], opts);
}

async function ffprobe(file) {
  const { stdout } = await run(FFPROBE, ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', file]);
  return JSON.parse(stdout.toString('utf8'));
}

/** 音轨信息：{ hasAudio, duration, sampleRate, channels, codec }。文件不存在会抛错。 */
async function audioInfo(file) {
  if (!fs.existsSync(file)) throw new Error('文件不存在：' + file);
  const j = await ffprobe(file);
  const fmtDur = parseFloat(j.format && j.format.duration);
  const a = (j.streams || []).find((s) => s.codec_type === 'audio');
  if (!a) return { hasAudio: false, duration: isFinite(fmtDur) ? fmtDur : 0 };
  const sDur = parseFloat(a.duration);
  return {
    hasAudio: true,
    duration: isFinite(sDur) ? sDur : (isFinite(fmtDur) ? fmtDur : 0),
    sampleRate: Number(a.sample_rate) || 0,
    channels: a.channels || 0,
    codec: a.codec_name,
  };
}

/** 解码第一条音轨为单声道 float32（ffmpeg 负责混缩和重采样）。 */
async function decodeMono(file, sampleRate = 22050) {
  if (!fs.existsSync(file)) throw new Error('文件不存在：' + file);
  const { stdout } = await ffmpeg(['-v', 'error', '-i', file, '-map', '0:a:0', '-vn',
    '-ac', '1', '-ar', String(sampleRate), '-f', 'f32le', '-acodec', 'pcm_f32le', 'pipe:1']);
  const n = Math.floor(stdout.length / 4);
  const ab = new ArrayBuffer(n * 4);
  new Uint8Array(ab).set(stdout.subarray(0, n * 4));
  return new Float32Array(ab);
}

/** 可复现的伪随机数（mulberry32），返回 [0,1)。 */
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * 把若干声道（Float32Array，取值 -1..1）编码成 WAV。
 * bitDepth 16：PCM + TPDF 抖动；bitDepth 32：IEEE float。
 */
function encodeWav(channels, sampleRate, bitDepth = 16, seed = 12345) {
  const nch = channels.length;
  const n = channels[0].length;
  const bps = bitDepth === 32 ? 4 : 2;
  const dataLen = n * nch * bps;
  const buf = Buffer.alloc(44 + dataLen);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataLen, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(bitDepth === 32 ? 3 : 1, 20);
  buf.writeUInt16LE(nch, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * nch * bps, 28);
  buf.writeUInt16LE(nch * bps, 32);
  buf.writeUInt16LE(bitDepth === 32 ? 32 : 16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataLen, 40);
  let o = 44;
  if (bitDepth === 32) {
    for (let i = 0; i < n; i++) {
      for (let c = 0; c < nch; c++) { buf.writeFloatLE(channels[c][i], o); o += 4; }
    }
  } else {
    const rnd = mulberry32(seed);
    for (let i = 0; i < n; i++) {
      for (let c = 0; c < nch; c++) {
        let s = Math.round(channels[c][i] * 32767 + (rnd() - rnd()));
        if (s > 32767) s = 32767; else if (s < -32768) s = -32768;
        buf.writeInt16LE(s, o); o += 2;
      }
    }
  }
  return buf;
}

function writeWav(file, channels, sampleRate, bitDepth = 16) {
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  fs.writeFileSync(file, encodeWav(channels, sampleRate, bitDepth));
}

function parseEbur128(stderr) {
  const s = String(stderr);
  const idx = s.lastIndexOf('Summary:');
  const part = idx >= 0 ? s.slice(idx) : s;
  const num = (re) => { const m = part.match(re); if (!m) return null; return m[1] === '-inf' ? -Infinity : parseFloat(m[1]); };
  return {
    integrated: num(/I:\s+(-?[\d.]+|-inf)\s+LUFS/),
    lra: num(/LRA:\s+(-?[\d.]+)\s+LU/),
    truePeak: num(/Peak:\s+(-?[\d.]+|-inf)\s+dBFS/),
  };
}

/** 测响度：{ integrated (LUFS), lra (LU), truePeak (dBTP) } */
async function measureLoudness(file) {
  const { stderr } = await ffmpeg(['-nostats', '-i', file, '-map', '0:a:0',
    '-af', 'ebur128=peak=true:framelog=quiet', '-f', 'null', '-'], { collectStdout: false });
  return parseEbur128(stderr);
}

const dbToGain = (db) => Math.pow(10, db / 20);
const gainToDb = (g) => 20 * Math.log10(Math.max(g, 1e-12));
const round = (v, d = 3) => { const m = Math.pow(10, d); return Math.round(v * m) / m; };

module.exports = {
  FFMPEG, FFPROBE, run, ffmpeg, ffprobe, audioInfo, decodeMono, mulberry32,
  encodeWav, writeWav, measureLoudness, parseEbur128, dbToGain, gainToDb, round, tail,
};
