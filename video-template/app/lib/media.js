'use strict';
// 演示视频：读信息、抽帧、截图（结果按内容做缓存，相同输入不重复抽）
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; if (err.length > 20000) err = err.slice(-20000); });
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve({ out, err }) : reject(new Error(cmd + ' 失败（' + code + '）：' + err.slice(-800)))));
  });
}

async function probe(file) {
  const { out } = await run('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file]);
  const j = JSON.parse(out);
  const v = (j.streams || []).find((s) => s.codec_type === 'video');
  const a = (j.streams || []).find((s) => s.codec_type === 'audio');
  let fps = 30;
  if (v && v.avg_frame_rate && v.avg_frame_rate.includes('/')) { const [n, d] = v.avg_frame_rate.split('/').map(Number); if (d) fps = n / d; }
  return {
    duration: parseFloat((j.format && j.format.duration) || (v && v.duration) || 0),
    width: v ? v.width : 0, height: v ? v.height : 0, fps,
    hasVideo: !!v, hasAudio: !!a,
  };
}

function keyOf(obj) { return crypto.createHash('sha1').update(JSON.stringify(obj)).digest('hex').slice(0, 16); }
function fileSig(file) { const st = fs.statSync(file); return [path.resolve(file), st.size, Math.round(st.mtimeMs)]; }
function pad5(n) { return String(n).padStart(5, '0') + '.jpg'; }
// 接近 16:9 的录屏铺满裁切；比例差太多（竖屏、超宽）就完整放进去，两边补深灰
function fitFor(info) { const r = info.width / Math.max(1, info.height); return r > 1.55 && r < 1.95 ? 'cover' : 'contain'; }
function vfFor(fps, w, h, fit) {
  const scale = fit === 'contain'
    ? 'scale=' + w + ':' + h + ':force_original_aspect_ratio=decrease:flags=lanczos,pad=' + w + ':' + h + ':(ow-iw)/2:(oh-ih)/2:color=0x16181C'
    : 'scale=' + w + ':' + h + ':force_original_aspect_ratio=increase:flags=lanczos,crop=' + w + ':' + h;
  return (fps ? 'fps=' + fps + ',' : '') + scale + ',setsar=1';
}

// 从 start 秒起抽 dur 秒，按 fps 存成 00001.jpg…；视频不够长就循环
async function extractFrames({ file, info, start, dur, fps, w, h, outDir }) {
  fs.mkdirSync(outDir, { recursive: true });
  const fit = fitFor(info), src = info.duration || 0;
  let s = Math.max(0, start || 0);
  if (src > 0 && s >= src - 0.1) s = s % Math.max(0.1, src);
  const key = keyOf({ sig: fileSig(file), s, dur, fps, w, h, fit, v: 2 });
  const metaFile = path.join(outDir, 'meta.json');
  const expect = Math.max(1, Math.round(dur * fps));
  try {
    const m = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    if (m.key === key && fs.existsSync(path.join(outDir, pad5(m.count)))) return m.count;
  } catch (e) { /* 没有缓存 */ }
  const args = ['-v', 'error', '-y'];
  if (src > 0 && s + dur > src - 0.05) args.push('-stream_loop', '-1');
  args.push('-ss', s.toFixed(3), '-i', file, '-t', dur.toFixed(3), '-an', '-vf', vfFor(fps, w, h, fit), '-q:v', '3', path.join(outDir, '%05d.jpg'));
  await run('ffmpeg', args);
  let count = 0;
  while (count < expect + 5 && fs.existsSync(path.join(outDir, pad5(count + 1)))) count++;
  if (!count) throw new Error('抽帧失败：' + file);
  count = Math.min(count, expect);
  fs.writeFileSync(metaFile, JSON.stringify({ key, count }));
  return count;
}

async function extractStill({ file, info, t, w, h, out }) {
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const fit = fitFor(info);
  const key = keyOf({ sig: fileSig(file), t, w, h, fit, v: 2 });
  const metaFile = out + '.json';
  try { const m = JSON.parse(fs.readFileSync(metaFile, 'utf8')); if (m.key === key && fs.existsSync(out)) return out; } catch (e) { /* 没有缓存 */ }
  const tt = Math.max(0, Math.min(t, Math.max(0, (info.duration || 0) - 0.15)));
  await run('ffmpeg', ['-v', 'error', '-y', '-ss', tt.toFixed(3), '-i', file, '-frames:v', '1', '-an', '-vf', vfFor(0, w, h, fit), '-q:v', '2', out]);
  fs.writeFileSync(metaFile, JSON.stringify({ key }));
  return out;
}

module.exports = { run, probe, extractFrames, extractStill, keyOf };
