#!/usr/bin/env node
'use strict';
// 出片：node app/render.js <episode.json> [--out 文件] [--preview] [--workers N] [--from 秒 --to 秒] [--stills 秒,秒] [--json]
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const { buildTimeline, sfxEvents } = require('./lib/timeline');
const { run, probe, extractFrames, extractStill, keyOf } = require('./lib/media');
const fsSig = (f) => { const st = fs.statSync(f); return [path.resolve(f), st.size, Math.round(st.mtimeMs)]; };
const { ROLES, scoreQuestion, autoComment, radar, deriveTile } = require('./lib/plan');
const { startStatic } = require('./lib/static');

const APP = __dirname, ROOT = path.resolve(APP, '..');
const BANK = path.resolve(ROOT, '..', 'benchmark', 'questions.json');

function parseArgs(argv) {
  const a = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k.startsWith('--')) { const nx = argv[i + 1]; if (nx == null || nx.startsWith('--')) a[k.slice(2)] = true; else { a[k.slice(2)] = nx; i++; } }
    else a._.push(k);
  }
  return a;
}
const args = parseArgs(process.argv.slice(2));
const JSONMODE = !!args.json;
let lastPct = -1;
function emit(o) {
  if (JSONMODE) { process.stdout.write(JSON.stringify(o) + '\n'); return; }
  if (o.type === 'progress') { const pct = Math.floor(o.done / o.total * 10); if (pct !== lastPct || o.done === o.total) { lastPct = pct; process.stdout.write('  [' + o.stage + '] ' + o.done + '/' + o.total + '\n'); } }
  else if (o.type === 'stage') { lastPct = -1; process.stdout.write('== ' + o.stage + '：' + (o.message || '') + '\n'); }
  else if (o.type === 'done') process.stdout.write('完成：' + o.output + '（' + Number(o.duration).toFixed(1) + ' 秒）\n');
  else if (o.type === 'warn') process.stderr.write('注意：' + o.message + '\n');
  else if (o.type === 'error') process.stderr.write('出错：' + o.message + '\n');
}
function stage(s, m) { emit({ type: 'stage', stage: s, message: m || '' }); }
// 对比取景：0 靠左、0.5 居中、1 靠右（也接受 left / center / right）
function focusVal(v) { if (v === 'left') return 0; if (v === 'right') return 1; if (v == null || v === '' || v === 'center') return 0.5; const n = Number(v); return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0.5; }
// 打字机字幕的节奏（画面和按键音共用）：每秒打几个字；A、B 两条点评在各自对比段开始后多久开打；B 之前删掉 A 用多久；雷达总结在雷达页开始后多久开打（按拍数 4 拍之后再加的秒数）
const TYPING = { cps: 20, a: 0.62, b: 0.42, erase: 0.3, verd: 1.25 };
async function pool(tasks, n) { let i = 0; const worker = async () => { while (i < tasks.length) { const k = i++; await tasks[k](); } }; await Promise.all(Array.from({ length: Math.max(1, n) }, worker)); }

// 默认配乐可以在 default.json 里写 segments（按小节的剪辑点，如 [[4,100],[132,172]]），拼成一条节拍连续的配乐
async function buildBed(file, meta, dir) {
  const bar = Number(meta.barDuration), first = Number(meta.firstDownbeat), xf = 0.04;
  const segs = meta.segments.map((s) => [first + s[0] * bar, first + s[1] * bar]);
  const out = path.join(dir, 'bgm_bed.wav');
  const key = keyOf({ sig: fsSig(file), segs, xf, v: 1 });
  try { const m = JSON.parse(fs.readFileSync(out + '.json', 'utf8')); if (m.key === key && fs.existsSync(out)) return out; } catch (e) { /* 没有缓存 */ }
  const args = ['-v', 'error', '-y'];
  segs.forEach((s, i) => { const last = i === segs.length - 1; args.push('-ss', s[0].toFixed(4), '-t', (s[1] - s[0] + (last ? 0 : xf)).toFixed(4), '-i', file); });
  let fc = '', prev = '[0:a]';
  for (let i = 1; i < segs.length; i++) { const lab = i === segs.length - 1 ? '[bed]' : '[x' + i + ']'; fc += prev + '[' + i + ':a]acrossfade=d=' + xf + ':c1=tri:c2=tri' + lab + ';'; prev = lab; }
  if (segs.length === 1) fc = '[0:a]anull[bed];';
  args.push('-filter_complex', fc.replace(/;$/, ''), '-map', '[bed]', '-ar', '48000', '-ac', '2', '-c:a', 'pcm_s16le', out);
  await run('ffmpeg', args);
  fs.writeFileSync(out + '.json', JSON.stringify({ key }));
  return out;
}

async function resolveBgm(ep, epDir, dir) {
  const b = ep.bgm || { mode: 'default' };
  if (b.mode === 'none') return { file: null, bpm: Number(b.bpm) || 120, offset: 0 };
  let file = null, meta = {};
  let bpm = Number(b.bpm) || null;
  let offset = b.offset != null && b.offset !== '' ? Number(b.offset) : null;
  if (b.mode === 'file' && b.file) file = path.isAbsolute(b.file) ? b.file : path.resolve(epDir, b.file);
  else {
    const d = path.join(APP, 'assets', 'bgm');
    file = ['default.mp3', 'default.m4a', 'default.wav'].map((n) => path.join(d, n)).find((f) => fs.existsSync(f)) || null;
    if (file) { try { meta = JSON.parse(fs.readFileSync(path.join(d, 'default.json'), 'utf8')); } catch (e) { /* 没有说明文件 */ } }
    if (file && !bpm && meta.bpm) bpm = Number(meta.bpm);
    if (file && offset == null && meta.offset != null) offset = Number(meta.offset);
  }
  if (file && !fs.existsSync(file)) { emit({ type: 'warn', message: '找不到配乐文件，这次不加配乐：' + file }); file = null; }
  if (file && (!bpm || offset == null)) {
    try { const { detectBeats } = require('./audio/beat'); const r = await detectBeats(file); if (!bpm) bpm = r.bpm; if (offset == null) offset = r.offset; }
    catch (e) { emit({ type: 'warn', message: '自动测拍失败，按 120 BPM 排：' + e.message }); }
  }
  if (!file) emit({ type: 'warn', message: '没有配乐，按 120 BPM 排时间轴' });
  if (file && b.mode !== 'file' && Array.isArray(meta.segments) && meta.segments.length && meta.barDuration && meta.firstDownbeat != null && !(b.offset != null && b.offset !== '')) {
    const bed = await buildBed(file, meta, dir);
    return { file: bed, bpm: bpm || 120, offset: 0, meta };
  }
  return { file, bpm: bpm || 120, offset: offset || 0, meta };
}

async function launch(pixelRatio = 1) {
  const puppeteer = require('puppeteer-core');
  return puppeteer.launch({
    ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }), headless: true,
    args: ['--hide-scrollbars', '--force-device-scale-factor=' + pixelRatio, '--font-render-hinting=none', '--disable-lcd-text', '--mute-audio', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'],
    defaultViewport: { width: 1920, height: 1080, deviceScaleFactor: pixelRatio },
  });
}
async function openPage(browser, url) {
  const page = await browser.newPage();
  page.on('pageerror', (e) => emit({ type: 'warn', message: '模版脚本报错：' + e.message }));
  await page.goto(url, { waitUntil: 'load', timeout: 90000 });
  await page.evaluate(() => window.__ready);
  return page;
}

async function renderChunk({ url, a, b, fps, file, preview, pixelRatio, frameMap, onFrame }) {
  const browser = await launch(pixelRatio);
  let ff, closed;
  try {
    const page = await openPage(browser, url);
    const cdp = await page.createCDPSession();
    ff = spawn('ffmpeg', ['-v', 'error', '-y', '-f', 'image2pipe', '-framerate', String(fps), '-threads', '1', '-c:v', 'mjpeg', '-i', '-',
      // 截图是 JPEG（全范围 BT.601），转成视频通用的 BT.709 有限范围，播放器才不会偏灰或偏暗
      '-vf', 'scale=in_range=pc:out_range=tv:in_color_matrix=bt601:out_color_matrix=bt709:flags=bicubic,format=yuv420p',
      '-c:v', 'libx264', ...(pixelRatio > 1 ? ['-threads', '3', '-filter_threads', '1'] : []),
      '-preset', preview || pixelRatio > 1 ? 'veryfast' : 'medium', '-crf', preview ? '24' : '16', '-pix_fmt', 'yuv420p',
      '-color_range', 'tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709',
      '-g', String(fps * 2), '-r', String(fps), file], { stdio: ['pipe', 'ignore', 'pipe'] });
    let ferr = '';
    ff.stderr.on('data', (d) => { ferr += d; });
    closed = new Promise((res, rej) => ff.on('close', (c) => (c === 0 ? res() : rej(new Error('编码失败：' + ferr.slice(-600))))));
    closed.catch(() => {});
    const opt = { format: 'jpeg', quality: 92, optimizeForSpeed: true, fromSurface: true, captureBeyondViewport: false };
    if (preview) opt.clip = { x: 0, y: 0, width: 1920, height: 1080, scale: 0.5 };
    for (let f = a; f < b; f++) {
      await page.evaluate((t) => window.renderFrame(t), (frameMap ? frameMap[f] : f) / fps);
      let data;
      for (let attempt = 0; ; attempt++) {
        try { ({ data } = await cdp.send('Page.captureScreenshot', opt)); break; }
        catch (error) {
          if (attempt === 2) throw error;
          await new Promise(resolve => setTimeout(resolve, 150 * (attempt + 1)));
        }
      }
      if (!ff.stdin.write(Buffer.from(data, 'base64'))) await new Promise((r) => ff.stdin.once('drain', r));
      onFrame();
    }
    ff.stdin.end();
    await closed;
  } finally {
    if (ff && !ff.stdin.destroyed && !ff.stdin.writableEnded) ff.stdin.end();
    if (closed) await closed.catch(() => {});
    await browser.close().catch(() => {});
  }
}

async function buildAudio({ tl, qs, plQs, bgm, infos, out, tmp, typing, mapTime = t => t, duration = tl.duration, motionSfxGainDb = 0 }) {
  let sfxMod = null, mixMod = null;
  try { sfxMod = require('./audio/sfx'); } catch (e) { emit({ type: 'warn', message: '没有音效模块，跳过转场音效' }); }
  try { mixMod = require('./audio/mix'); } catch (e) { /* 用简单混音 */ }
  const duck = [], clips = [];
  qs.forEach((q, i) => {
    const wa = q.workAudio != null ? !!q.workAudio : !!q._bank.workAudio;
    const ph = plQs[i].ph, f = q._vids.main;
    if (wa && infos[f].hasAudio) {
      const levels = q.audioMix || {};
      const workEnd = q.continuousAudio ? ph.cmpB[1] : ph.single[1];
      if (q._songFile) {
        const song = levels.song;
        const lead = song.lead || 0, tail = song.tail || 0;
        duck.push({ start: ph.single[0], end: workEnd, gainDb: levels.bgmDb,
          attack: lead, release: tail, equalPower: true });
        clips.push({ file: q._songFile, srcStart: song.start - lead, at: ph.single[0] - lead,
          dur: workEnd - ph.single[0] + lead + tail, gainDb: song.gainDb,
          fadeIn: lead, fadeOut: tail, equalPower: true });
      } else {
        const workGainDb = levels.workGainDb ?? 0;
        const sharedLevel = levels.bgmDb != null && levels.bgmDb === levels.compareBgmDb && q.compareAudio;
        const duckEnd = sharedLevel ? ph.cmpB[1] : workEnd;
        if (!q.noDuck) duck.push({ start: ph.single[0] - 0.15, end: duckEnd + 0.1,
          gainDb: levels.bgmDb ?? (q.continuousAudio ? -28 : -14) });
        clips.push({ file: f, srcStart: plQs[i].st.main, dur: workEnd - ph.single[0], at: ph.single[0], gainDb: workGainDb });
        if (q.compareAudio && !q.continuousAudio) {
          if (levels.includeMainInCompare) {
            clips.push({ file: f, srcStart: plQs[i].cmpStart, at: ph.cmpA[0],
              dur: ph.cmpB[1] - ph.cmpA[0], gainDb: workGainDb });
          }
          for (const [role, phase] of [['a', ph.cmpA], ['b', ph.cmpB]]) {
            const source = q._vids[role];
            if (!infos[source].hasAudio) continue;
            if (!q.noDuck && !sharedLevel) duck.push({ start: phase[0], end: phase[1], gainDb: levels.compareBgmDb ?? -22 });
            clips.push({ file: source, srcStart: plQs[i].st[role], dur: phase[1] - phase[0], at: phase[0], gainDb: workGainDb });
          }
        }
      }
    }
  });
  for (const clip of clips) clip.at = mapTime(clip.at);
  for (const region of duck) {
    region.start = mapTime(region.start);
    region.end = mapTime(region.end);
  }
  const effects = sfxEvents(tl, { typing }).map(event => ({
    ...event,
    t: mapTime(event.t),
    gainDb: (event.gainDb ?? 0) + (event.type === 'tick' ? 0 : motionSfxGainDb),
  }));
  let sfxFile = null;
  if (sfxMod && sfxMod.renderSfx) { sfxFile = path.join(tmp, 'sfx.wav'); await sfxMod.renderSfx({ events: effects, duration, out: sfxFile, sampleRate: 48000, bpm: tl.bpm }); }
  if (mixMod && mixMod.mixAudio) {
    await mixMod.mixAudio({ duration, bgm: bgm.file ? { file: bgm.file, offset: bgm.offset, bpm: bgm.bpm, gainDb: 0 } : null, duck, clips, sfx: sfxFile ? { file: sfxFile, gainDb: -2 } : null, out });
    return out;
  }
  // 简单混音（混音模块还没好时用）：配乐从强拍开始，结尾 3 秒淡出
  const d = duration.toFixed(3);
  if (bgm.file) await run('ffmpeg', ['-v', 'error', '-y', '-ss', String(bgm.offset), '-i', bgm.file, '-t', d, '-af', 'afade=t=out:st=' + Math.max(0, duration - 3).toFixed(3) + ':d=3,apad', '-t', d, '-ar', '48000', '-ac', '2', '-c:a', 'aac', '-b:a', '192k', out]);
  else await run('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', d, '-c:a', 'aac', out]);
  return out;
}

async function main() {
  if (!args._[0]) throw new Error('用法：node app/render.js <episode.json> [--out 文件] [--preview] [--workers N] [--from 秒 --to 秒] [--stills 秒,秒] [--json]');
  const epPath = path.resolve(args._[0]), epDir = path.dirname(epPath);
  const ep = JSON.parse(fs.readFileSync(epPath, 'utf8'));
  const bank = JSON.parse(fs.readFileSync(BANK, 'utf8'));
  const preview = !!args.preview;
  const fps = preview ? 15 : Number((ep.output && ep.output.fps) || 30);
  const pixelRatio = !preview && ep.output?.width === 3840 && ep.output?.height === 2160 ? 2 : 1;
  const FW = preview ? 640 : pixelRatio === 2 ? 2880 : 1280, FH = FW * 9 / 16;
  const SW = preview ? 480 : pixelRatio === 2 ? 1440 : 960, SH = SW * 9 / 16;
  const out = path.resolve(args.out || path.join(epDir, preview ? 'preview.mp4' : 'output.mp4'));
  const cacheId = pixelRatio === 1 ? { ep: epPath, preview } : { ep: epPath, preview, pixelRatio };
  if (ep.output?.revision) cacheId.revision = ep.output.revision;
  const key = keyOf(cacheId);
  const cacheRoot = path.join(ROOT, '.cache'), cache = path.join(cacheRoot, key), tmp = path.join(cache, 'render');
  fs.mkdirSync(tmp, { recursive: true });

  // ---- 数据与视频
  stage('probe', '读取数据和演示视频');
  const models = {};
  for (const r of ROLES) {
    const m = (ep.models || {})[r];
    if (!m || !m.name) throw new Error('缺少模型信息：' + r);
    const publicName = String(m.name);
    models[r] = Object.assign({}, m, { name: publicName, tile: (m.tile && String(m.tile).trim()) || deriveTile(publicName) });
  }
  const modById = Object.fromEntries(bank.modules.map((m) => [m.id, m]));
  const qById = Object.fromEntries(bank.questions.map((q) => [q.id, q]));
  const qs = (ep.questions || []).map((q, i) => {
    const b = qById[q.qid];
    if (!b) throw new Error('题库里没有这道题：' + q.qid);
    const vids = {};
    for (const r of ROLES) {
      const v = q.videos && q.videos[r];
      if (!v) throw new Error('第 ' + (i + 1) + ' 题（' + b.title + '）缺少视频：' + (r === 'main' ? '主角' : r === 'a' ? '对手 A' : '对手 B'));
      const f = path.isAbsolute(v) ? v : path.resolve(epDir, v);
      if (!fs.existsSync(f)) throw new Error('找不到视频：' + f);
      vids[r] = f;
    }
    const song = q.audioMix?.song;
    const songFile = song ? path.resolve(epDir, song.file) : null;
    if (songFile && !fs.existsSync(songFile)) throw new Error('找不到本题原声文件：' + song.file);
    return Object.assign({}, q, { _bank: b, _mod: modById[b.module], _vids: vids, _songFile: songFile });
  });
  if (!qs.length) throw new Error('这一期还没有题目');
  const infos = {};
  await Promise.all(qs.flatMap((q) => ROLES.map(async (r) => { infos[q._vids[r]] = await probe(q._vids[r]); })));
  for (const [f, inf] of Object.entries(infos)) if (!inf.hasVideo || !(inf.duration > 0)) throw new Error('读不出视频画面：' + f);

  // ---- 配乐、时间轴
  stage('bgm', '确定配乐和节拍');
  const bgm = await resolveBgm(ep, epDir, tmp);
  const tl = buildTimeline({ questions: qs.map((q) => ({ module: q._mod.id, timing: q.timing })), bpm: bgm.bpm, timing: ep.timing });
  const pace = require('./lib/pacing').planPacing(ep.output?.pace || [], tl, fps);
  stage('timeline', '整期 ' + pace.duration.toFixed(1) + ' 秒，' + tl.bpm.toFixed(1) + ' BPM');

  // ---- 抽帧和截图
  stage('frames', '抽取演示视频画面');
  const jobs = [], plQs = [];
  qs.forEach((q, i) => {
    const seg = tl.segments.find((s) => s.type === 'question' && s.qi === i), ph = seg.phases;
    const st = { main: 0.5, a: 0.5, b: 0.5 };
    for (const r of ROLES) if (q.start && q.start[r] != null && q.start[r] !== '') st[r] = Math.max(0, Number(q.start[r]) || 0);
    const dS = ph.single[1] - ph.single[0], dA = ph.cmpA[1] - ph.cmpA[0], dB = ph.cmpB[1] - ph.cmpB[0];
    const qn = 'q' + (i + 1), qdir = path.join(cache, qn), base = '/cache/' + key + '/' + qn + '/';
    // 对比段接着单独展示往后放；主角视频不够长时往前挪，避免中途循环跳回开头
    const srcMain = infos[q._vids.main].duration || 0, needCmp = dA + dB + 0.6;
    let cmpStart = st.main + dS;
    if (srcMain > 0 && cmpStart + needCmp > srcMain) cmpStart = Math.max(0, Math.min(cmpStart, srcMain - needCmp));
    const slots = {
      mainSingle: { file: q._vids.main, start: st.main, dur: dS + 0.5 },
      mainCmp: { file: q._vids.main, start: cmpStart, dur: needCmp },
      aCmp: { file: q._vids.a, start: st.a, dur: dA + 0.6 },
      bCmp: { file: q._vids.b, start: st.b, dur: dB + 0.6 },
    };
    if (q.liveLead) {
      const lead = ph.single[0] - seg.start;
      slots.lead = { file: q._vids.main, start: Math.max(0, st.main - lead), dur: lead };
    }
    const plSlots = {};
    for (const [name, s] of Object.entries(slots)) {
      plSlots[name] = { url: base + name + '/', count: 0 };
      jobs.push(async () => { plSlots[name].count = await extractFrames({ file: s.file, info: infos[s.file], start: s.start, dur: s.dur, fps, w: FW, h: FH, outDir: path.join(qdir, name) }); });
    }
    const mi = infos[q._vids.main], md = mi.duration;
    const stills = { side: [] };
    [0.38, 0.62, 0.86].forEach((fr, k) => {
      const t = Math.max(0, Math.min(md - 0.2, md * fr));
      stills.side.push(base + 'side' + k + '.jpg');
      jobs.push(() => extractStill({ file: q._vids.main, info: mi, t, w: SW, h: SH, out: path.join(qdir, 'side' + k + '.jpg') }));
    });
    stills.overview = stills.side[0];
    plQs.push({ q, seg, ph, plSlots, stills, st, cmpStart });
  });
  let fdone = 0;
  await pool(jobs.map((j) => async () => { await j(); fdone++; emit({ type: 'progress', stage: 'frames', done: fdone, total: jobs.length }); }), Math.min(4, os.cpus().length));

  // ---- 画面数据
  const planQs = plQs.map(({ q, seg, ph, plSlots, stills }, i) => {
    const calc = scoreQuestion(q, q._mod, bank.dimensions);
    q._calc = calc;
    const comments = {};
    for (const o of ['a', 'b']) { const c = q.comments && q.comments[o]; comments[o] = (c && String(c).trim()) || autoComment(q, calc.weights, models, o); }
    stills.cardMain = plSlots.mainSingle.url + '00001.jpg';
    stills.cardA = plSlots.aCmp.url + '00001.jpg';
    stills.cardB = plSlots.bCmp.url + '00001.jpg';
    const rel = (x) => x - seg.start;
    return {
      no: i + 1, qid: q.qid, title: q._bank.title, name: q._bank.name, brief: q._bank.brief,
      module: { id: q._mod.id, name: q._mod.name, en: q._mod.en },
      weights: calc.weights, totals: calc.totals, order: calc.order, ranks: calc.ranks, best: calc.best, worst: calc.worst,
      comments, slots: plSlots, stills, wideCompare: !!q.wideCompare, compareFocus: q.compareFocus || '',
      focus: { main: focusVal(q.focus && q.focus.main), a: focusVal(q.focus && q.focus.a), b: focusVal(q.focus && q.focus.b) },
      ph: { T1: rel(ph.single[0]), T2: rel(ph.cmpA[0]), T3: rel(ph.cmpB[0]), T4: rel(ph.score[0]), T5: rel(ph.score[1]) },
    };
  });
  const plan = {
    fps, duration: tl.duration, bpm: tl.bpm, beat: tl.beat, bar: tl.bar,
    accent: (ep.models.main && ep.models.main.color) || ep.accent || '#2F5BFF',
    accent2: ep.accent2 || (ep.models.a && ep.models.a.color) || '#FF7A3D',
    typing: TYPING,
    show: Object.assign({ name: '国模同题', episode: '', subtitle: '', account: '', watermark: '' }, ep.show || {}),
    models, questions: planQs,
    segments: tl.segments.map((s) => ({ type: s.type, start: s.start, end: s.end, qi: s.qi })),
    radar: radar(qs, bank), summary: ep.summary || {},
  };
  fs.writeFileSync(path.join(cache, 'plan.json'), JSON.stringify(plan));

  const { server, port } = await startStatic({ '/brand/': path.join(APP, 'ui'), '/tpl/': path.join(APP, 'template'), '/cache/': cacheRoot });
  const url = 'http://127.0.0.1:' + port + '/tpl/index.html?plan=' + encodeURIComponent('/cache/' + key + '/plan.json');
  try {
    if (args.stills) {
      const times = String(args.stills).split(',').map(Number).filter((x) => Number.isFinite(x));
      const dir = path.resolve(args.out || path.join(epDir, 'stills'));
      fs.mkdirSync(dir, { recursive: true });
      stage('render', '截取 ' + times.length + ' 张单帧');
      const browser = await launch(pixelRatio);
      try {
        const page = await openPage(browser, url);
        let k = 0;
        for (const t of times) {
          await page.evaluate((x) => window.renderFrame(x), (pace.frames[Math.min(pace.frames.length-1,Math.max(0,Math.round(t*fps)))])/fps);
          fs.writeFileSync(path.join(dir, 't' + t.toFixed(2).padStart(7, '0') + '.png'), await page.screenshot({ type: 'png' }));
          emit({ type: 'progress', stage: 'render', done: ++k, total: times.length });
        }
      } finally { await browser.close().catch(() => {}); }
      emit({ type: 'done', output: dir, duration: pace.duration });
      return;
    }

    // ---- 声音
    stage('audio', '配乐、转场音效和作品原声混音');
    const audio = path.join(tmp, 'audio.m4a');
    // 打字机按键音：每条点评、雷达总结各一串
    const typing = [];
    planQs.forEach((pq, i) => { const ph = plQs[i].ph; typing.push({ t: ph.cmpA[0] + TYPING.a, n: pq.comments.a.length, cps: TYPING.cps }); typing.push({ t: ph.cmpB[0] + TYPING.b, n: pq.comments.b.length, cps: TYPING.cps }); });
    const rseg = tl.segments.find((s) => s.type === 'radar');
    const verdict = String((ep.summary && ep.summary.verdict) || '');
    if (rseg && verdict) typing.push({ t: rseg.start + 4 * tl.beat + TYPING.verd, n: verdict.length, cps: TYPING.cps });
    await buildAudio({ tl, qs, plQs: plQs.map((p) => ({ ph: p.ph, st: p.st, cmpStart: p.cmpStart })), bgm, infos, out: audio, tmp, typing, duration: pace.duration, mapTime: pace.programTime, motionSfxGainDb: ep.output?.motionSfxGainDb ?? 0 });

    if (args['audio-only']) {
      emit({ type: 'done', output: audio, duration: pace.duration });
      return;
    }

    // ---- 逐帧渲染（几个 Chrome 并行，各渲一段）
    const total = pace.frames.length;
    const f0 = Math.max(0, Math.round((Number(args.from) || 0) * fps));
    const f1 = Math.min(total, args.to != null ? Math.round(Number(args.to) * fps) : total);
    if (f1 <= f0) throw new Error('渲染范围为空');
    const N = f1 - f0;
    const nw = Math.max(1, Math.min(Number(args.workers) || Math.min(4, Math.max(1, Math.floor(os.cpus().length / 2))), Math.ceil(N / 90)));
    const per = pixelRatio > 1 ? Math.min(180, Math.ceil(N / nw)) : Math.ceil(N / nw);
    const parallel = pixelRatio > 1 ? Math.min(2, nw) : nw;
    stage('render', '逐帧渲染 ' + N + ' 帧（' + parallel + ' 路并行）');
    let rendered = 0;
    const chunks = [];
    const signature = keyOf({plan, pace: ep.output?.pace || [], files: Object.keys(infos).map(fsSig),
      engine: fsSig(path.join(APP, 'template/engine.js')), style: fsSig(path.join(APP, 'template/style.css')),
      renderer: fsSig(__filename), pixelRatio});
    const chunkDir = path.join(tmp, 'parts-' + signature);
    fs.mkdirSync(chunkDir, {recursive:true});
    await pool(Array.from({ length: Math.ceil(N / per) }, (_, k) => async () => {
      const a = f0 + k * per, b = Math.min(f1, a + per);
      const file = path.join(chunkDir, a + '-' + b + '.mp4');
      chunks[k] = file;
      if (!fs.existsSync(file)) {
        for (let attempt=0; ; attempt++) {
          try {
            await renderChunk({url, a, b, fps, file: file+'.working.mp4', preview, pixelRatio, frameMap: pace.frames, onFrame:()=>{}});
            fs.renameSync(file+'.working.mp4',file);
            break;
          } catch (error) { if (attempt >= 2) throw error; }
        }
      }
      rendered += b-a; emit({ type:'progress',stage:'render',done:rendered,total:N });
    }), parallel);
    const list = path.join(tmp, 'list.txt');
    fs.writeFileSync(list, chunks.filter(Boolean).map((f) => "file '" + f.replace(/'/g, "'\\''") + "'").join('\n') + '\n');
    const videoOnly = path.join(tmp, 'video.mp4');
    await run('ffmpeg', ['-v', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', videoOnly]);

    // ---- 合成
    stage('mux', '合成成片');
    fs.mkdirSync(path.dirname(out), { recursive: true });
    const fullEpoch = ep.output && ep.output.exactFrames && f0 === 0 && f1 === total;
    const matrix = 'h264_metadata=colour_primaries=1:transfer_characteristics=1:matrix_coefficients=1:video_full_range_flag=0';
    const grid = `setts=pts=round(PTS*TB*${fps})/(TB*${fps}):dts=round(DTS*TB*${fps})/(TB*${fps}):duration=1/(TB*${fps})`;
    const videoTags = fullEpoch ? grid + ',' + matrix : matrix;
    await run('ffmpeg', ['-v', 'error', '-y', '-i', videoOnly, '-ss', (f0 / fps).toFixed(3), '-t', (N / fps).toFixed(3), '-i', audio,
      '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy', '-bsf:v', videoTags,
      ...(fullEpoch ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-shortest']), '-movflags', '+faststart', out]);
    emit({ type: 'done', output: out, duration: N / fps });
  } finally { server.close(); }
}

module.exports = { renderChunk, buildAudio };
if (require.main === module) main().then(() => process.exit(0)).catch((e) => {
  emit({ type: 'error', message: e.message });
  if (!JSONMODE && e.stack) process.stderr.write(e.stack + '\n');
  process.exit(1);
});
