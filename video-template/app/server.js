#!/usr/bin/env node
'use strict';
/**
 * 国模同题 · 模版一 本地出片台 —— 服务端
 *
 *   node app/server.js [--port 5178]
 *
 * 只监听 127.0.0.1，只用 Node 自带模块；ffmpeg / ffprobe 要在 PATH 里。
 * 渲染脚本默认 app/render.js，可用环境变量 RENDER_SCRIPT 换掉（测试用 app/lib/render-mock.js）。
 * 本机删除会被拦截：这里不删任何文件，临时文件一律改名或覆盖。
 */
const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const { pipeline } = require('stream/promises');
const E = require('./lib/episodes');

const ROOT = E.ROOT;
const ROOT_REAL = fs.realpathSync(ROOT);
const SLOTS = E.SLOTS;
const UI_DIR = path.join(__dirname, 'ui');
const DEFAULT_BGM_JSON = path.join(__dirname, 'assets', 'bgm', 'default.json');
const SAMPLE_DIR = path.join(ROOT, 'samples');
const FILE_ROOTS = ['episodes', 'samples', 'app/template/fonts'];
const VIDEO_EXTS = new Set(['.mp4', '.mov', '.m4v', '.webm', '.mkv', '.avi']);
const AUDIO_EXTS = new Set(['.mp3', '.wav', '.m4a', '.aac', '.flac', '.ogg', '.opus', '.aif', '.aiff']);
const QID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const LOG_KEEP = 200;
const LOG_SHOW = 50;

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.mkv': 'video/x-matroska', '.avi': 'video/x-msvideo',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.flac': 'audio/flac', '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg', '.aif': 'audio/aiff', '.aiff': 'audio/aiff',
  '.ttf': 'font/ttf', '.otf': 'font/otf', '.woff': 'font/woff', '.woff2': 'font/woff2',
};

// ---------------------------------------------------------------- 小工具
function httpError(status, message, extra) { return Object.assign(new Error(message), { status, extra }); }

function sendJSON(res, status, data, headers) {
  const body = JSON.stringify(data);
  res.writeHead(status, Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  }, headers || {}));
  res.end(body);
}

function readBody(req, limit) {
  limit = limit || 4 * 1024 * 1024;
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > limit) { reject(httpError(413, '请求体太大')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
async function readJSON(req) {
  const buf = await readBody(req);
  try { return JSON.parse(buf.toString('utf8') || 'null'); } catch (e) { throw httpError(400, '请求体不是合法的 JSON'); }
}

function requireId(q) {
  const id = q.get('id');
  if (!id) throw httpError(400, '缺少 id');
  if (!E.isValidId(id)) throw httpError(400, 'id 只能用字母、数字、- 和 _（最长 64 个字符）');
  return id;
}
function requireSlot(q) {
  const slot = q.get('slot');
  if (!SLOTS.includes(slot)) throw httpError(400, 'slot 只能是 main、a、b');
  return slot;
}
function requireQid(q) {
  const qid = q.get('q');
  if (!qid || !QID_RE.test(qid)) throw httpError(400, '缺少题目 q（如 voxel）');
  return qid;
}

function run(cmd, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs || 60000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        if (err.code === 'ENOENT') return reject(new Error('找不到 ' + cmd + '，请确认已安装并在 PATH 里'));
        const tail = String(stderr || '').trim().split('\n').filter(Boolean).pop();
        return reject(new Error(tail || err.message));
      }
      resolve({ stdout, stderr });
    });
  });
}

// 同时最多跑几个 ffmpeg / ffprobe
function makeLimiter(n) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= n || !queue.length) return;
    active++;
    const it = queue.shift();
    Promise.resolve().then(it.fn).then(it.resolve, it.reject).finally(() => { active--; next(); });
  };
  return fn => new Promise((resolve, reject) => { queue.push({ fn, resolve, reject }); next(); });
}
const limitFF = makeLimiter(4);

async function sizeOf(file) { try { return (await fsp.stat(file)).size; } catch (e) { return 0; } }
// 改名放到位；改名失败就复制覆盖（不依赖删除）
async function moveInto(src, dst) {
  try { await fsp.rename(src, dst); } catch (e) { await fsp.copyFile(src, dst); }
}
function safeFileName(name, fallback) {
  let base = path.basename(String(name || '')).replace(/[\x00-\x1f\\/:*?"<>|#%]/g, '_').replace(/^[.\s]+/, '').trim();
  if (!base) base = fallback;
  if (base.length > 120) { const ext = path.extname(base); base = base.slice(0, 120 - ext.length) + ext; }
  return base;
}

// 项目根下、允许对外的相对路径（posix 写法）；不允许就返回 null
function servableRel(abs, base) {
  const rel = path.relative(base || ROOT, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  const posix = rel.split(path.sep).join('/');
  if (!FILE_ROOTS.some(r => posix.startsWith(r + '/'))) return null;
  if (posix.split('/').some(seg => seg.startsWith('.'))) return null;
  return posix;
}
function fileUrl(abs, st) {
  const rel = servableRel(abs);
  if (!rel) return null;
  return '/files/' + rel.split('/').map(encodeURIComponent).join('/') + (st ? '?v=' + Math.floor(st.mtimeMs) : '');
}

// ---------------------------------------------------------------- ffprobe / 缩略图
const probeCache = new Map();
const statKey = st => st.size + ':' + Math.floor(st.mtimeMs);

function summarizeProbe(j) {
  const streams = (j && j.streams) || [];
  const v = streams.find(s => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic));
  const a = streams.find(s => s.codec_type === 'audio');
  let width = v ? v.width || null : null;
  let height = v ? v.height || null : null;
  if (v) {
    let rot = 0;
    if (v.tags && v.tags.rotate) rot = parseInt(v.tags.rotate, 10) || 0;
    const sd = (v.side_data_list || []).find(d => d.rotation != null);
    if (sd) rot = Number(sd.rotation) || 0;
    if (Math.abs(rot) % 180 === 90) { const t = width; width = height; height = t; }
  }
  let duration = parseFloat(j && j.format && j.format.duration);
  if (!isFinite(duration)) duration = parseFloat((v && v.duration) || (a && a.duration));
  let fps = null;
  if (v && v.avg_frame_rate && v.avg_frame_rate !== '0/0') {
    const [n, d] = v.avg_frame_rate.split('/').map(Number);
    if (n && d) fps = Math.round(n / d * 100) / 100;
  }
  return {
    duration: isFinite(duration) ? Math.round(duration * 1000) / 1000 : null,
    width, height, fps, hasVideo: !!v, hasAudio: !!a, codec: v ? v.codec_name : (a ? a.codec_name : null),
  };
}
async function probeFile(abs) {
  const { stdout } = await limitFF(() => run('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', abs], 30000));
  let j;
  try { j = JSON.parse(stdout); } catch (e) { throw new Error('ffprobe 的输出读不懂'); }
  return summarizeProbe(j);
}
async function probeCached(abs, st) {
  st = st || await fsp.stat(abs);
  const key = statKey(st);
  const hit = probeCache.get(abs);
  if (hit && hit.key === key) return hit.info;
  const info = await probeFile(abs);
  probeCache.set(abs, { key, info });
  return info;
}

const thumbJobs = new Map();
async function thumbFor(id, qid, slot, abs, st, t) {
  const dir = path.join(E.episodeDir(id), '.thumbs');
  const h = crypto.createHash('sha1').update(abs).digest('hex').slice(0, 8);
  const out = path.join(dir, qid + '_' + slot + '_' + Math.round(t * 10) + '_' + h + '.jpg');
  const ts = await fsp.stat(out).catch(() => null);
  if (ts && ts.size > 0 && ts.mtimeMs >= st.mtimeMs) return out; // 按视频修改时间缓存
  if (!thumbJobs.has(out)) {
    const p = (async () => {
      await fsp.mkdir(dir, { recursive: true });
      const tmp = path.join(dir, '.' + path.basename(out, '.jpg') + '.' + process.pid + '.' + Date.now() + '.tmp.jpg');
      const grab = tt => run('ffmpeg', ['-hide_banner', '-v', 'error', '-ss', tt.toFixed(2), '-i', abs,
        '-frames:v', '1', '-vf', 'scale=480:-2', '-q:v', '4', '-y', tmp], 60000);
      await limitFF(async () => {
        try { await grab(t); } catch (e) { if (t <= 0) throw e; }
        if (!(await sizeOf(tmp)) && t > 0) await grab(0);
      });
      if (!(await sizeOf(tmp))) throw new Error('ffmpeg 没截出画面');
      await moveInto(tmp, out);
    })();
    thumbJobs.set(out, p);
    p.finally(() => thumbJobs.delete(out)).catch(() => {});
  }
  await thumbJobs.get(out);
  return out;
}

// 一个媒体文件的信息（给网页显示：文件名、时长、尺寸、能不能在线播）
async function mediaInfo(id, p, up) {
  const abs = E.resolveMediaPath(id, p);
  const rel = path.relative(ROOT, abs);
  const info = {
    path: p, abs, rel: rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.split(path.sep).join('/') : abs,
    name: (up && up.path === p && up.name) || path.basename(p), exists: false, url: null,
  };
  const st = await fsp.stat(abs).catch(() => null);
  if (!st || !st.isFile()) return info;
  info.exists = true;
  info.size = st.size;
  info.mtimeMs = Math.floor(st.mtimeMs);
  info.url = fileUrl(abs, st);
  try { Object.assign(info, await probeCached(abs, st)); } catch (e) { info.probeError = e.message; }
  return info;
}

// ---------------------------------------------------------------- 静态文件（支持 Range）
function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header).split(',')[0].trim());
  if (!m || (m[1] === '' && m[2] === '')) return null; // 看不懂就忽略 Range
  let start, end;
  if (m[1] === '') {
    const n = parseInt(m[2], 10);
    if (!n) return 'bad';
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = parseInt(m[1], 10);
    end = m[2] === '' ? size - 1 : Math.min(parseInt(m[2], 10), size - 1);
  }
  if (size === 0 || start >= size || start > end) return 'bad';
  return { start, end };
}

function streamFile(res, abs, start, end) {
  if (end < start) return res.end();
  const s = fs.createReadStream(abs, { start, end });
  s.on('error', () => res.destroy());
  res.on('close', () => s.destroy());
  s.pipe(res);
}

function sendFile(req, res, abs, st, cache) {
  const type = MIME[path.extname(abs).toLowerCase()] || 'application/octet-stream';
  const etag = '"' + st.size.toString(16) + '-' + Math.floor(st.mtimeMs).toString(16) + '"';
  const base = {
    'Content-Type': type, 'Accept-Ranges': 'bytes', 'Last-Modified': st.mtime.toUTCString(),
    'ETag': etag, 'Cache-Control': cache || 'no-cache',
  };
  const total = st.size;
  if (req.headers.range) {
    const r = parseRange(req.headers.range, total);
    if (r === 'bad') {
      res.writeHead(416, Object.assign(base, { 'Content-Range': 'bytes */' + total, 'Content-Length': 0 }));
      return res.end();
    }
    if (r) {
      res.writeHead(206, Object.assign(base, { 'Content-Range': 'bytes ' + r.start + '-' + r.end + '/' + total, 'Content-Length': r.end - r.start + 1 }));
      if (req.method === 'HEAD') return res.end();
      return streamFile(res, abs, r.start, r.end);
    }
  }
  if (req.headers['if-none-match'] === etag) { res.writeHead(304, base); return res.end(); }
  res.writeHead(200, Object.assign(base, { 'Content-Length': total }));
  if (req.method === 'HEAD') return res.end();
  streamFile(res, abs, 0, total - 1);
}

async function serveUi(req, res, rel) {
  let decoded;
  try { decoded = decodeURIComponent(rel); } catch (e) { throw httpError(400, '路径编码有误'); }
  const abs = path.resolve(UI_DIR, decoded);
  if (!abs.startsWith(UI_DIR + path.sep)) throw httpError(403, '不允许');
  const st = await fsp.stat(abs).catch(() => null);
  if (!st || !st.isFile()) throw httpError(404, '没有这个文件');
  sendFile(req, res, abs, st, 'no-cache');
}

async function serveFiles(req, res, rel) {
  let decoded;
  try { decoded = decodeURIComponent(rel); } catch (e) { throw httpError(400, '路径编码有误'); }
  if (decoded.includes('\0')) throw httpError(400, '路径有误');
  const abs = path.resolve(ROOT, decoded);
  const okRel = servableRel(abs);
  if (!okRel) throw httpError(403, '只能访问 episodes/、samples/、app/template/fonts/ 下面的文件');
  const real = await fsp.realpath(abs).catch(() => null);
  if (!real) throw httpError(404, '文件不存在');
  if (!servableRel(real, ROOT_REAL)) throw httpError(403, '只能访问 episodes/、samples/、app/template/fonts/ 下面的文件');
  const st = await fsp.stat(real);
  if (!st.isFile()) throw httpError(404, '文件不存在');
  sendFile(req, res, real, st, okRel.startsWith('app/template/fonts/') ? 'public, max-age=86400' : 'no-cache');
}

// ---------------------------------------------------------------- 渲染任务（同一时间只跑一个）
let job = null;
let jobSeq = 0;

function resolveRenderScript() {
  const p = process.env.RENDER_SCRIPT;
  if (!p) return path.join(__dirname, 'render.js');
  if (path.isAbsolute(p)) return p;
  const fromCwd = path.resolve(process.cwd(), p);
  return fs.existsSync(fromCwd) ? fromCwd : path.resolve(ROOT, p);
}

function pushLog(j, text) {
  for (const raw of String(text).split(/\r\n|\r|\n/)) {
    const line = raw.replace(/\s+$/, '');
    if (!line) continue;
    j.log.push(line.length > 500 ? line.slice(0, 500) + '…' : line);
  }
  if (j.log.length > LOG_KEEP) j.log.splice(0, j.log.length - LOG_KEEP);
}

function readLines(stream, onLine) {
  let buf = '';
  stream.setEncoding('utf8');
  stream.on('data', chunk => {
    buf += chunk;
    let i;
    while ((i = buf.search(/\r\n|\n|\r/)) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(buf[i] === '\r' && buf[i + 1] === '\n' ? i + 2 : i + 1);
      onLine(line);
    }
    if (buf.length > 1e6) { onLine(buf); buf = ''; }
  });
  stream.on('end', () => { if (buf) onLine(buf); buf = ''; });
}

function onRenderEvent(j, ev) {
  switch (ev.type) {
    case 'stage':
      if (ev.stage && ev.stage !== j.stage) { j.stage = String(ev.stage); j.done = 0; j.total = 0; }
      j.message = ev.message ? String(ev.message) : '';
      pushLog(j, '▸ ' + (ev.stage || '') + (ev.message ? '：' + ev.message : ''));
      break;
    case 'progress':
      if (ev.stage && ev.stage !== j.stage) j.stage = String(ev.stage);
      if (isFinite(+ev.done)) j.done = +ev.done;
      if (isFinite(+ev.total)) j.total = +ev.total;
      break;
    case 'done':
      if (ev.output) j.output = String(ev.output);
      if (isFinite(+ev.duration)) j.duration = +ev.duration;
      pushLog(j, '✓ 完成：' + (ev.output || '') + (j.duration != null ? '（' + j.duration + ' 秒）' : ''));
      break;
    case 'error':
      j.errorMessage = String(ev.message || '渲染出错');
      j.message = j.errorMessage;
      pushLog(j, '✗ ' + j.errorMessage);
      break;
    default:
      pushLog(j, JSON.stringify(ev));
  }
}

function onRenderStdout(j, raw) {
  const line = raw.trim();
  if (!line) return;
  if (line[0] === '{') {
    let ev = null;
    try { ev = JSON.parse(line); } catch (e) { /* 不是 JSON 就当日志 */ }
    if (ev && typeof ev === 'object' && typeof ev.type === 'string') return onRenderEvent(j, ev);
  }
  pushLog(j, raw);
}

function finishJob(j, r) {
  if (j.status !== 'running') return;
  j.endedAt = Date.now();
  j.exitCode = r.code == null ? null : r.code;
  j.signal = r.signal || null;
  j.child = null;
  if (j.cancelRequested) { j.status = 'canceled'; j.message = '已取消'; pushLog(j, '— 已取消 —'); return; }
  if (r.error) { j.status = 'error'; j.message = r.error; pushLog(j, r.error); return; }
  if (r.code === 0 && !j.errorMessage) {
    const outAbs = j.output ? path.resolve(ROOT, j.output) : j.out;
    let st = null;
    try { st = fs.statSync(outAbs); } catch (e) { /* 没文件 */ }
    if (!st || !st.isFile() || !st.size) {
      j.status = 'error';
      j.message = '渲染进程结束了，但没找到输出文件：' + outAbs;
      pushLog(j, j.message);
      return;
    }
    j.status = 'done';
    j.output = outAbs;
    j.outputUrl = fileUrl(outAbs, st);
    j.size = st.size;
    j.message = '完成';
    return;
  }
  j.status = 'error';
  j.message = j.errorMessage || (r.signal ? '渲染进程被信号 ' + r.signal + ' 结束' : '渲染进程退出码 ' + r.code);
  if (!j.errorMessage) pushLog(j, j.message);
}

function killTree(child, sig) {
  if (!child || !child.pid) return;
  try { process.kill(-child.pid, sig); } catch (e) { try { child.kill(sig); } catch (e2) { /* 已经结束 */ } }
}

function startRender(id, preview) {
  if (job && job.status === 'running') throw httpError(409, '已经有一个渲染任务在跑了，等它结束或先取消', { job: jobView() });
  const epFile = E.episodeFile(id);
  if (!fs.existsSync(epFile)) throw httpError(404, '这一期（' + id + '）还不存在');
  const script = resolveRenderScript();
  if (!fs.existsSync(script)) throw httpError(500, '渲染脚本不存在：' + script);
  const out = path.join(E.episodeDir(id), preview ? 'preview.mp4' : 'output.mp4');
  const args = [script, epFile, '--json', '--out', out];
  if (preview) args.push('--preview');
  const j = {
    seq: ++jobSeq, episodeId: id, preview, status: 'running', stage: '', done: 0, total: 0,
    message: '正在启动渲染…', output: null, outputUrl: null, duration: null, size: null,
    startedAt: Date.now(), endedAt: null, exitCode: null, signal: null, log: [],
    out, child: null, cancelRequested: false, errorMessage: null,
  };
  job = j;
  pushLog(j, '$ node ' + path.relative(ROOT, script) + ' ' + path.relative(ROOT, epFile) + ' --json --out ' + path.relative(ROOT, out) + (preview ? ' --preview' : ''));
  let child;
  try {
    child = spawn(process.execPath, args, {
      cwd: ROOT, env: Object.assign({}, process.env, { NO_COLOR: '1', FORCE_COLOR: '0' }),
      stdio: ['ignore', 'pipe', 'pipe'], detached: true, // 自成进程组，取消时整组结束（含它拉起的 Chrome / ffmpeg）
    });
  } catch (e) {
    finishJob(j, { error: '启动渲染进程失败：' + e.message });
    return j;
  }
  j.child = child;
  readLines(child.stdout, line => onRenderStdout(j, line));
  readLines(child.stderr, line => pushLog(j, line));
  child.on('error', e => {
    if (!child.pid) finishJob(j, { error: '启动渲染进程失败：' + e.message });
    else j.errorMessage = j.errorMessage || '渲染进程出错：' + e.message;
  });
  child.on('close', (code, signal) => finishJob(j, { code, signal }));
  return j;
}

function jobView() {
  if (!job) return { status: 'idle', stage: '', done: 0, total: 0, message: '', output: null, outputUrl: null, log: [] };
  const j = job;
  return {
    seq: j.seq, status: j.status, stage: j.stage, done: j.done, total: j.total, message: j.message,
    output: j.output, outputUrl: j.outputUrl, log: j.log.slice(-LOG_SHOW),
    episodeId: j.episodeId, preview: j.preview, startedAt: j.startedAt, endedAt: j.endedAt,
    elapsedMs: (j.endedAt || Date.now()) - j.startedAt, duration: j.duration, size: j.size,
    exitCode: j.exitCode, canceling: j.status === 'running' && j.cancelRequested,
  };
}

// ---------------------------------------------------------------- 接口
async function apiBank(req, res) {
  const txt = await fsp.readFile(E.BANK_PATH, 'utf8');
  JSON.parse(txt);
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
  res.end(txt);
}

async function apiBgmDefault(req, res) {
  let txt;
  try { txt = await fsp.readFile(DEFAULT_BGM_JSON, 'utf8'); } catch (e) {
    return sendJSON(res, 200, { exists: false, path: 'app/assets/bgm/default.json' });
  }
  try { return sendJSON(res, 200, { exists: true, info: JSON.parse(txt) }); } catch (e) {
    return sendJSON(res, 200, { exists: false, error: 'default.json 不是合法的 JSON：' + e.message });
  }
}

async function apiEpisodes(req, res) { sendJSON(res, 200, { episodes: E.listEpisodes() }); }

async function apiGetEpisode(req, res, q) {
  const id = requireId(q);
  const { ep, created } = E.ensureEpisode(id, E.loadBank());
  sendJSON(res, 200, ep, { 'X-Episode-Created': created ? '1' : '0' });
}

async function apiSaveEpisode(req, res, q) {
  const id = requireId(q);
  const body = await readJSON(req);
  if (!E.isObj(body)) throw httpError(400, '要保存的内容必须是一个 JSON 对象');
  if (body.questions != null && !Array.isArray(body.questions)) throw httpError(400, 'questions 必须是数组');
  const current = E.readEpisode(id);
  const ep = E.normalizeEpisode(body, E.loadBank());
  // 上传接口写进去的路径以磁盘为准：网页里一个较早发出的自动保存不该把刚传好的视频 / 配乐冲掉
  if (current) {
    const curQ = new Map((Array.isArray(current.questions) ? current.questions : []).filter(E.isObj).map(x => [x.qid, x]));
    for (const qq of ep.questions) {
      const cq = curQ.get(qq.qid);
      if (!cq || !E.isObj(cq.videos)) continue;
      for (const s of SLOTS) if (!qq.videos[s] && cq.videos[s]) qq.videos[s] = cq.videos[s];
    }
    if (E.isObj(current.bgm) && current.bgm.file && !ep.bgm.file) ep.bgm.file = current.bgm.file;
  }
  E.writeEpisode(id, ep);
  sendJSON(res, 200, { ok: true, id, savedAt: Date.now() });
}

async function apiMedia(req, res, q) {
  const id = requireId(q);
  const ep = E.readEpisode(id);
  if (!ep) throw httpError(404, '这一期（' + id + '）还不存在');
  const uploads = E.readUploads(id);
  const videos = {};
  const tasks = [];
  for (const qq of (Array.isArray(ep.questions) ? ep.questions : [])) {
    if (!E.isObj(qq) || !qq.qid) continue;
    videos[qq.qid] = {};
    for (const s of SLOTS) {
      const p = qq.videos && qq.videos[s];
      if (!p || typeof p !== 'string') continue;
      tasks.push(mediaInfo(id, p, uploads[qq.qid + '_' + s]).then(info => { videos[qq.qid][s] = info; }));
    }
  }
  let bgm = null;
  if (E.isObj(ep.bgm) && typeof ep.bgm.file === 'string' && ep.bgm.file) {
    tasks.push(mediaInfo(id, ep.bgm.file, uploads.bgm).then(info => { bgm = info; }));
  }
  const outs = {};
  for (const [k, f] of [['output', 'output.mp4'], ['preview', 'preview.mp4']]) {
    tasks.push(mediaInfo(id, f, null).then(info => { outs[k] = info; }));
  }
  await Promise.all(tasks);
  sendJSON(res, 200, { id, videos, bgm, output: outs.output, preview: outs.preview });
}

// 请求体就是文件本身：先流式写到隐藏的 .part，用 ffprobe 验过再改名放到位
async function receiveToPart(req, part) {
  try { await pipeline(req, fs.createWriteStream(part)); } catch (e) { throw httpError(400, '上传中断了：' + e.message); }
  const size = await sizeOf(part);
  if (!size) throw httpError(400, '收到的是空文件');
  return size;
}

async function apiUpload(req, res, q) {
  const id = requireId(q);
  const qid = requireQid(q);
  const slot = requireSlot(q);
  const name = q.get('name') || '';
  const ep = E.readEpisode(id);
  if (!ep) throw httpError(404, '这一期（' + id + '）还不存在，先 GET /api/episode?id=' + id + ' 新建');
  if (!(Array.isArray(ep.questions) ? ep.questions : []).some(x => x && x.qid === qid)) throw httpError(400, '这一期没有题目 ' + qid);
  const ext = path.extname(name).toLowerCase() || '.mp4';
  if (!VIDEO_EXTS.has(ext)) throw httpError(415, '不支持 ' + ext + ' 格式，请上传 MP4 / MOV / WebM / MKV');
  const dir = path.join(E.episodeDir(id), 'videos');
  await fsp.mkdir(dir, { recursive: true });
  const base = qid + '_' + slot + ext;
  const final = path.join(dir, base);
  const part = path.join(dir, '.' + base + '.part');
  const size = await receiveToPart(req, part);
  let pr;
  try { pr = await probeFile(part); } catch (e) { throw httpError(415, '读不出这个视频：' + e.message.split(part + ': ').join('')); }
  if (!pr.hasVideo) throw httpError(415, '这个文件里没有视频画面');
  await moveInto(part, final);
  const rel = 'videos/' + base;
  const cur = E.normalizeEpisode(E.readEpisode(id) || ep, E.loadBank());
  const cq = cur.questions.find(x => x.qid === qid);
  cq.videos[slot] = rel;
  E.writeEpisode(id, cur);
  const original = path.basename(name) || base;
  E.patchUploads(id, qid + '_' + slot, { name: original, path: rel, size, at: Date.now() });
  const st = await fsp.stat(final);
  probeCache.set(final, { key: statKey(st), info: pr });
  sendJSON(res, 200, Object.assign({ path: rel }, pr, {
    name: original, abs: final, exists: true, size: st.size, mtimeMs: Math.floor(st.mtimeMs), url: fileUrl(final, st),
  }));
}

async function apiBgmUpload(req, res, q) {
  const id = requireId(q);
  const name = q.get('name') || '';
  if (!E.readEpisode(id)) throw httpError(404, '这一期（' + id + '）还不存在，先 GET /api/episode?id=' + id + ' 新建');
  const ext = path.extname(name).toLowerCase();
  if (!AUDIO_EXTS.has(ext)) throw httpError(415, '请上传音频文件（MP3 / WAV / M4A / AAC / FLAC / OGG）');
  const dir = path.join(E.episodeDir(id), 'bgm');
  await fsp.mkdir(dir, { recursive: true });
  const base = safeFileName(name, 'bgm' + ext);
  const final = path.join(dir, base);
  const part = path.join(dir, '.' + base + '.part');
  const size = await receiveToPart(req, part);
  let pr;
  try { pr = await probeFile(part); } catch (e) { throw httpError(415, '读不出这个音频：' + e.message.split(part + ': ').join('')); }
  if (!pr.hasAudio) throw httpError(415, '这个文件里没有音轨');
  await moveInto(part, final);
  const rel = 'bgm/' + base;
  const cur = E.normalizeEpisode(E.readEpisode(id), E.loadBank());
  cur.bgm = Object.assign({}, cur.bgm, { mode: 'file', file: rel });
  E.writeEpisode(id, cur);
  E.patchUploads(id, 'bgm', { name: path.basename(name) || base, path: rel, size, at: Date.now() });
  const st = await fsp.stat(final);
  probeCache.set(final, { key: statKey(st), info: pr });
  sendJSON(res, 200, Object.assign({ file: rel, path: rel }, pr, {
    name: path.basename(name) || base, abs: final, exists: true, size: st.size, mtimeMs: Math.floor(st.mtimeMs),
    url: fileUrl(final, st), bgm: cur.bgm,
  }));
}

async function apiThumb(req, res, q) {
  const id = requireId(q);
  const qid = requireQid(q);
  const slot = requireSlot(q);
  const ep = E.readEpisode(id);
  if (!ep) throw httpError(404, '这一期不存在');
  const qq = (Array.isArray(ep.questions) ? ep.questions : []).find(x => x && x.qid === qid);
  const p = qq && qq.videos && qq.videos[slot];
  if (!p) throw httpError(404, '这个位置还没有视频');
  const abs = E.resolveMediaPath(id, p);
  const st = await fsp.stat(abs).catch(() => null);
  if (!st || !st.isFile()) throw httpError(404, '视频文件不存在：' + abs);
  let t = parseFloat(q.get('t'));
  if (!isFinite(t)) { const s = qq.start && Number(qq.start[slot]); t = isFinite(s) ? s : 0.5; }
  t = Math.max(0, t);
  try {
    const d = (await probeCached(abs, st)).duration;
    if (d && t > d - 0.1) t = Math.max(0, d - 0.2);
  } catch (e) { /* 读不出时长就按原值截 */ }
  t = Math.round(t * 10) / 10;
  let out;
  try { out = await thumbFor(id, qid, slot, abs, st, t); } catch (e) { throw httpError(500, '截图失败：' + e.message); }
  const ts = await fsp.stat(out);
  res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': ts.size, 'Cache-Control': 'private, max-age=300', 'Last-Modified': ts.mtime.toUTCString() });
  if (req.method === 'HEAD') return res.end();
  streamFile(res, out, 0, ts.size - 1);
}

async function apiSample(req, res) {
  req.resume();
  let ep;
  try { ep = JSON.parse(await fsp.readFile(path.join(SAMPLE_DIR, 'episode.json'), 'utf8')); } catch (e) {
    throw httpError(500, '读不了 samples/episode.json：' + e.message);
  }
  for (const qq of (Array.isArray(ep.questions) ? ep.questions : [])) {
    if (!E.isObj(qq) || !E.isObj(qq.videos)) continue;
    for (const s of Object.keys(qq.videos)) {
      const v = qq.videos[s];
      if (typeof v === 'string' && v && !path.isAbsolute(v)) qq.videos[s] = path.relative(E.episodeDir('sample'), path.resolve(SAMPLE_DIR, v));
    }
  }
  if (E.isObj(ep.bgm) && typeof ep.bgm.file === 'string' && ep.bgm.file && !path.isAbsolute(ep.bgm.file)) {
    ep.bgm.file = path.relative(E.episodeDir('sample'), path.resolve(SAMPLE_DIR, ep.bgm.file));
  }
  const out = E.normalizeEpisode(ep, E.loadBank());
  E.writeEpisode('sample', out);
  sendJSON(res, 200, { ok: true, id: 'sample', episode: out });
}

async function apiRender(req, res, q) {
  req.resume();
  const id = requireId(q);
  const preview = ['1', 'true', 'yes'].includes(String(q.get('preview') || '').toLowerCase());
  startRender(id, preview);
  sendJSON(res, 202, { ok: true, job: jobView() });
}

async function apiJob(req, res) { sendJSON(res, 200, jobView()); }

async function apiCancel(req, res) {
  req.resume();
  if (!job || job.status !== 'running') return sendJSON(res, 200, { ok: false, message: '现在没有正在跑的任务', job: jobView() });
  const j = job;
  if (!j.cancelRequested) {
    j.cancelRequested = true;
    j.message = '正在取消…';
    pushLog(j, '— 收到取消请求 —');
    killTree(j.child, 'SIGTERM');
    setTimeout(() => { if (j.status === 'running') killTree(j.child, 'SIGKILL'); }, 4000).unref();
  }
  sendJSON(res, 200, { ok: true, job: jobView() });
}

const API = {
  '/api/bank': { GET: apiBank },
  '/api/bgm/default': { GET: apiBgmDefault },
  '/api/episodes': { GET: apiEpisodes },
  '/api/episode': { GET: apiGetEpisode, POST: apiSaveEpisode },
  '/api/media': { GET: apiMedia },
  '/api/upload': { PUT: apiUpload },
  '/api/bgm': { PUT: apiBgmUpload },
  '/api/thumb': { GET: apiThumb },
  '/api/sample': { POST: apiSample },
  '/api/render': { POST: apiRender },
  '/api/job': { GET: apiJob },
  '/api/job/cancel': { POST: apiCancel },
};

async function route(req, res) {
  const url = new URL(req.url, 'http://127.0.0.1');
  const p = url.pathname;
  const m = req.method;
  const getLike = m === 'GET' || m === 'HEAD';
  if (getLike && (p === '/' || p === '/index.html')) return serveUi(req, res, 'index.html');
  if (getLike && p.startsWith('/ui/')) return serveUi(req, res, p.slice(4));
  if (p === '/favicon.ico') { res.writeHead(204); return res.end(); }
  if (getLike && p.startsWith('/files/')) return serveFiles(req, res, p.slice('/files/'.length));
  const api = API[p];
  if (api) {
    const fn = api[m];
    if (!fn) throw httpError(405, p + ' 不支持 ' + m + '，只支持 ' + Object.keys(api).join(' / '));
    return fn(req, res, url.searchParams);
  }
  throw httpError(404, '没有这个地址：' + m + ' ' + p);
}

// ---------------------------------------------------------------- 启动
function parseArgs(argv) {
  const o = { port: 5178 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port' || a === '-p') o.port = Number(argv[++i]);
    else if (a.startsWith('--port=')) o.port = Number(a.slice(7));
    else if (a === '-h' || a === '--help') o.help = true;
  }
  return o;
}

const opts = parseArgs(process.argv.slice(2));
if (opts.help) {
  console.log('用法：node app/server.js [--port 5178]\n环境变量 RENDER_SCRIPT 可替换渲染脚本（默认 app/render.js）。');
  process.exit(0);
}
if (!Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65535) {
  console.error('端口不对：' + opts.port);
  process.exit(1);
}

const server = http.createServer((req, res) => {
  route(req, res).catch(err => {
    const status = err.status || 500;
    if (status >= 500) console.error('[出片台]', req.method, req.url, (err && err.stack) || err);
    if (res.headersSent) { res.destroy(); return; }
    sendJSON(res, status, Object.assign({ error: err.message || String(err) }, err.extra || {}));
  });
});
server.requestTimeout = 0; // 大视频上传不要被 5 分钟的默认超时掐断
server.on('error', err => {
  if (err.code === 'EADDRINUSE') console.error('端口 ' + opts.port + ' 已被占用，换一个：node app/server.js --port ' + (opts.port + 1));
  else console.error('启动失败：' + err.message);
  process.exit(1);
});
server.listen(opts.port, '127.0.0.1', () => {
  const script = resolveRenderScript();
  console.log('国模同题 · 模版一 出片台已启动');
  console.log('  打开：http://127.0.0.1:' + opts.port + '/');
  console.log('  渲染脚本：' + path.relative(ROOT, script) + (fs.existsSync(script) ? '' : '（还不存在）'));
  console.log('  按 Ctrl+C 停止');
});

function shutdown(sig) {
  if (job && job.status === 'running') { job.cancelRequested = true; killTree(job.child, 'SIGTERM'); }
  console.log('\n出片台已停止（' + sig + '）');
  server.close();
  setTimeout(() => process.exit(0), 300);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
