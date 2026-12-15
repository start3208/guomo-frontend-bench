'use strict';
/**
 * 出片台里「一期」数据的读写：episodes/<id>/episode.json
 * 只用 Node 自带模块。不删任何文件，一律覆盖写。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const EPISODES_DIR = path.join(ROOT, 'episodes');
const BANK_PATH = path.resolve(ROOT, '..', 'benchmark', 'questions.json');
const TEMPLATE_ID = 'tongti-v1';
const SLOTS = ['main', 'a', 'b'];
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

function isObj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
function obj(v) { return isObj(v) ? v : {}; }
function isValidId(id) { return typeof id === 'string' && ID_RE.test(id); }
function httpErr(status, msg) { const e = new Error(msg); e.status = status; return e; }

function episodeDir(id) {
  if (!isValidId(id)) throw httpErr(400, 'id 只能用字母、数字、- 和 _（最长 64 个字符）');
  return path.join(EPISODES_DIR, id);
}
function episodeFile(id) { return path.join(episodeDir(id), 'episode.json'); }

function loadBank() { return JSON.parse(fs.readFileSync(BANK_PATH, 'utf8')); }
function templateQids(bank) {
  const t = bank && bank.templates && bank.templates[TEMPLATE_ID];
  return t && Array.isArray(t.questions) ? t.questions.slice() : [];
}
function bankQuestion(bank, qid) { return ((bank && bank.questions) || []).find(q => q && q.id === qid) || null; }

function blankModel() { return { name: '', vendor: '', spec: '', tile: '' }; }
function blankQuestion(bank, qid) {
  const bq = bankQuestion(bank, qid);
  return {
    qid,
    videos: {},
    start: { main: 0.5, a: 0.5, b: 0.5 },
    focus: { main: 0.5, a: 0.5, b: 0.5 },
    scores: { main: {}, a: {}, b: {} },
    comments: { a: '', b: '' },
    workAudio: bq ? !!bq.workAudio : false,
  };
}

// id 结尾是数字时拿来当期数：ep02 → 第 02 期
function episodeLabel(id) {
  const m = /(\d+)$/.exec(id || '');
  const n = m ? parseInt(m[1], 10) : 1;
  return '第 ' + String(n > 0 && n < 1000 ? n : 1).padStart(2, '0') + ' 期';
}

function defaultEpisode(bank, id) {
  return {
    version: 1,
    template: TEMPLATE_ID,
    show: { name: '国模同题', episode: episodeLabel(id), subtitle: '3D · 网页 · 动画 · 游戏 同题对照', account: '', watermark: '' },
    models: { main: blankModel(), a: blankModel(), b: blankModel() },
    questions: templateQids(bank).map(qid => blankQuestion(bank, qid)),
    summary: { verdict: '' },
    bgm: { mode: 'default' },
    output: { width: 1920, height: 1080, fps: 30 },
  };
}

// 只补结构（缺的对象、缺的模版题），不改用户已经填的值
function normalizeEpisode(input, bank) {
  const ep = isObj(input) ? input : {};
  if (ep.version == null) ep.version = 1;
  if (!ep.template) ep.template = TEMPLATE_ID;
  ep.show = obj(ep.show);
  for (const k of ['name', 'episode', 'subtitle', 'account', 'harness', 'watermark']) if (ep.show[k] == null) ep.show[k] = '';
  ep.models = obj(ep.models);
  for (const s of SLOTS) {
    ep.models[s] = obj(ep.models[s]);
    for (const k of ['name', 'vendor', 'spec', 'tile']) if (ep.models[s][k] == null) ep.models[s][k] = '';
  }
  if (!Array.isArray(ep.questions)) ep.questions = [];
  ep.questions = ep.questions.filter(q => isObj(q) && typeof q.qid === 'string');
  for (const qid of (ep.questions.length ? [] : templateQids(bank))) {
    if (!ep.questions.some(q => q.qid === qid)) ep.questions.push(blankQuestion(bank, qid));
  }
  for (const q of ep.questions) {
    q.videos = obj(q.videos);
    q.start = obj(q.start);
    q.focus = obj(q.focus);
    q.scores = obj(q.scores);
    for (const s of SLOTS) q.scores[s] = obj(q.scores[s]);
    q.comments = obj(q.comments);
    for (const s of ['a', 'b']) if (q.comments[s] == null) q.comments[s] = '';
  }
  ep.summary = obj(ep.summary);
  if (ep.summary.verdict == null) ep.summary.verdict = '';
  ep.bgm = obj(ep.bgm);
  if (!['file','none'].includes(ep.bgm.mode)) ep.bgm.mode = 'default';
  ep.output = Object.assign({ width: 1920, height: 1080, fps: 30 }, obj(ep.output));
  return ep;
}

function readEpisode(id) {
  let txt;
  try { txt = fs.readFileSync(episodeFile(id), 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  try { return JSON.parse(txt); } catch (e) { throw httpErr(500, 'episodes/' + id + '/episode.json 不是合法的 JSON：' + e.message); }
}
function writeEpisode(id, ep) {
  fs.mkdirSync(episodeDir(id), { recursive: true });
  fs.writeFileSync(episodeFile(id), JSON.stringify(ep, null, 2) + '\n');
}
// 读一期；不存在就按模版一的 5 道题建一个空的并写盘
function ensureEpisode(id, bank) {
  const ep = readEpisode(id);
  if (ep) return { ep: normalizeEpisode(ep, bank), created: false };
  const fresh = defaultEpisode(bank, id);
  writeEpisode(id, fresh);
  return { ep: fresh, created: true };
}

function listEpisodes() {
  let ents = [];
  try { ents = fs.readdirSync(EPISODES_DIR, { withFileTypes: true }); } catch (e) { return []; }
  const out = [];
  for (const d of ents) {
    if (!d.isDirectory() || !isValidId(d.name)) continue;
    const dir = path.join(EPISODES_DIR, d.name);
    let st;
    try { st = fs.statSync(path.join(dir, 'episode.json')); } catch (e) { continue; }
    let ep = null;
    try { ep = JSON.parse(fs.readFileSync(path.join(dir, 'episode.json'), 'utf8')); } catch (e) { /* 坏文件也列出来 */ }
    const show = obj(ep && ep.show);
    const models = obj(ep && ep.models);
    let filled = 0, total = 0;
    for (const q of (ep && Array.isArray(ep.questions) ? ep.questions : [])) {
      for (const s of SLOTS) { total++; if (q && q.videos && q.videos[s]) filled++; }
    }
    const has = n => { try { return fs.statSync(path.join(dir, n)).isFile(); } catch (e) { return false; } };
    out.push({
      id: d.name, name: show.name || '', episode: show.episode || '', main: obj(models.main).name || '',
      updatedAt: Math.floor(st.mtimeMs), videos: { filled, total },
      hasOutput: has('output.mp4'), hasPreview: has('preview.mp4'), broken: !ep,
    });
  }
  out.sort((a, b) => b.updatedAt - a.updatedAt);
  return out;
}

// episode.json 里的路径：相对 episode.json 所在目录，或者绝对路径
function resolveMediaPath(id, p) { return path.isAbsolute(p) ? p : path.resolve(episodeDir(id), p); }

// 上传记录（原文件名等，只给网页显示用，不进 episode.json）
function uploadsFile(id) { return path.join(episodeDir(id), 'uploads.json'); }
function readUploads(id) {
  try { return obj(JSON.parse(fs.readFileSync(uploadsFile(id), 'utf8'))); } catch (e) { return {}; }
}
function patchUploads(id, key, value) {
  const all = readUploads(id);
  all[key] = value;
  fs.mkdirSync(episodeDir(id), { recursive: true });
  fs.writeFileSync(uploadsFile(id), JSON.stringify(all, null, 2) + '\n');
}

module.exports = {
  ROOT, EPISODES_DIR, BANK_PATH, TEMPLATE_ID, SLOTS,
  isObj, obj, isValidId, episodeDir, episodeFile,
  loadBank, templateQids, bankQuestion, blankQuestion, defaultEpisode, normalizeEpisode,
  readEpisode, writeEpisode, ensureEpisode, listEpisodes, resolveMediaPath,
  readUploads, patchUploads,
};
