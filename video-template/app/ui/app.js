/* 国模同题 · 模版一 出片台 —— 网页端（原生 JS，无依赖） */
(function () {
  'use strict';

  // ================================================================ 常量和状态
  const SLOTS = ['main', 'a', 'b'];
  const ROLE = { main: '主角', a: '对手 A', b: '对手 B' };
  const ROLE_EN = { main: 'MAIN', a: 'RIVAL A', b: 'RIVAL B' };
  const PH = {
    main: { name: '如 GLM-5.4', vendor: '如 智谱', tile: 'GLM', spec: '如 1M 上下文 · 文本 / 图片 / 视频输入' },
    a: { name: '如 DeepSeek V4.1', vendor: '如 深度求索', tile: 'DS', spec: '如 128K 上下文 · 文本输入' },
    b: { name: '如 Kimi K3.1', vendor: '如 月之暗面', tile: 'K', spec: '如 256K 上下文 · 文本 / 图片输入' },
  };
  const STAGES = [['probe', '检查素材'], ['bgm', '分析配乐'], ['timeline', '排时间轴'], ['frames', '抽视频帧'], ['render', '逐帧渲染'], ['audio', '混音'], ['mux', '合成']];
  const STAGE_NAME = {};
  STAGES.forEach(([k, n]) => { STAGE_NAME[k] = n; });
  const VIDEO_RE = /\.(mp4|mov|m4v|webm|mkv|avi)$/i;
  const AUDIO_RE = /\.(mp3|wav|m4a|aac|flac|ogg|opus|aif|aiff)$/i;
  const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
  const DEFAULT_START = 0.5;

  const S = {
    bank: null, dims: {}, dimOrder: [], modules: {}, bq: {}, qids: [],
    defaultBgm: null, episodes: [], id: null, ep: null, media: null,
    uploads: {}, job: null, pollTimer: null, jobSig: '', thumbTimers: {}, mediaAt: 0,
  };
  const SV = { dirty: false, inflight: null, timer: null, lastAt: null, error: null };

  // ================================================================ 小工具
  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));
  const enc = encodeURIComponent;
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const isNum = v => typeof v === 'number' && isFinite(v);
  const pad2 = n => String(n).padStart(2, '0');
  const baseName = p => String(p || '').split(/[\\/]/).pop();
  function fmtSec(s) { if (!isNum(s)) return '时长未知'; return s < 60 ? s.toFixed(1) + ' 秒' : Math.floor(s / 60) + ' 分 ' + Math.round(s % 60) + ' 秒'; }
  function fmtClock(s) { if (!isNum(s)) return '--:--'; const t = Math.max(0, Math.round(s)); return Math.floor(t / 60) + ':' + pad2(t % 60); }
  function fmtSize(b) {
    if (!isNum(b)) return '';
    if (b < 1024) return b + ' B';
    if (b < 1048576) return Math.round(b / 1024) + ' KB';
    if (b < 1073741824) return (b / 1048576).toFixed(1) + ' MB';
    return (b / 1073741824).toFixed(2) + ' GB';
  }
  function fmtTime(ms) { const d = new Date(ms); return pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()); }
  function fmtClockTime(d) { return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds()); }
  function fmtElapsed(ms) { const s = Math.max(0, Math.round((ms || 0) / 1000)); return pad2(Math.floor(s / 60)) + ':' + pad2(s % 60); }

  async function api(method, url, body) {
    const opt = { method, headers: {} };
    if (body !== undefined) { opt.headers['Content-Type'] = 'application/json'; opt.body = JSON.stringify(body); }
    const r = await fetch(url, opt);
    const txt = await r.text();
    let data = null;
    try { data = txt ? JSON.parse(txt) : null; } catch (e) { data = { error: txt }; }
    if (!r.ok) { const err = new Error((data && data.error) || ('HTTP ' + r.status)); err.status = r.status; err.data = data; throw err; }
    return data;
  }

  let toastTimer = null;
  function toast(msg, kind) {
    const el = $('#toast');
    el.textContent = msg;
    el.className = 'toast' + (kind ? ' ' + kind : '');
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, kind === 'err' ? 4500 : 2600);
  }

  // 弹窗：返回点了哪个按钮的 value；关掉返回 null
  let modalDone = null;
  function openModal(opts) {
    if (modalDone) modalDone(null);
    const m = $('#modal');
    $('#modal-title').textContent = opts.title || '';
    $('#modal-body').innerHTML = opts.html || '';
    $('.modal-box', m).classList.toggle('wide', !!opts.wide);
    $('#modal-foot').innerHTML = (opts.buttons || []).map((b, i) =>
      '<button type="button" class="btn ' + (b.cls || '') + '" data-mv="' + i + '">' + esc(b.label) + '</button>').join('');
    m.hidden = false;
    return new Promise(resolve => {
      modalDone = v => {
        modalDone = null;
        m.hidden = true;
        $$('video, audio', m).forEach(v2 => { try { v2.pause(); } catch (e) { /* 忽略 */ } v2.removeAttribute('src'); v2.load(); });
        $('#modal-body').innerHTML = '';
        resolve(v);
      };
      $$('[data-mv]', m).forEach(btn => btn.addEventListener('click', () => {
        const b = opts.buttons[Number(btn.dataset.mv)];
        if (modalDone) modalDone(b.value);
      }));
      const first = $('#modal-foot .btn-primary') || $('.modal-x', m);
      if (first) first.focus();
    });
  }
  function closeModal() { if (modalDone) modalDone(null); }
  const confirmBox = (title, html, okLabel, cancelLabel) => openModal({
    title, html, buttons: [{ label: cancelLabel || '取消', value: false }, { label: okLabel || '确定', value: true, cls: 'btn-primary' }],
  }).then(v => v === true);

  // ================================================================ 题库
  function indexBank(bank) {
    S.bank = bank;
    S.dimOrder = bank.dimensions.map(d => d.id);
    bank.dimensions.forEach(d => { S.dims[d.id] = d; });
    bank.modules.forEach(m => { S.modules[m.id] = m; });
    bank.questions.forEach(q => { S.bq[q.id] = q; });
    const t = bank.templates && bank.templates['tongti-v1'];
    S.qids = (t && t.questions) || [];
  }
  function modOf(qid) { return S.modules[(S.bq[qid] || {}).module] || { name: '', en: '', weights: {} }; }
  function weightOf(qid, d) { return Number(modOf(qid).weights[d]) || 0; }
  function activeDims(qid) { return S.dimOrder.filter(d => weightOf(qid, d) > 0); }
  function qOf(qid) { return S.ep.questions.find(q => q && q.qid === qid); }
  function qIndex(qid) { return S.ep.questions.findIndex(q => q && q.qid === qid); }
  function qNo(qid) { return S.qids.indexOf(qid) + 1; }
  function workAudioOf(qid) { const q = qOf(qid); return typeof q.workAudio === 'boolean' ? q.workAudio : !!(S.bq[qid] || {}).workAudio; }
  function startOf(qid, slot) { const q = qOf(qid); const v = q.start && q.start[slot]; return isNum(v) ? v : DEFAULT_START; }
  // 对比取景：0 靠左、0.5 居中、1 靠右；对比窗口约露出录屏中间 75% 的宽度
  const CROP_FRAC = 0.75;
  function focusOf(qid, slot) { const q = qOf(qid); const v = q && q.focus ? q.focus[slot] : null; if (v === 'left') return 0; if (v === 'right') return 1; const n = Number(v); return v == null || v === '' || !isFinite(n) ? 0.5 : (n <= 0.25 ? 0 : n >= 0.75 ? 1 : 0.5); }
  function paintCropHint(qid, slot) { const el = slotEl(qid, slot); const h = el && $('.crop-hint', el); if (h) h.style.left = (focusOf(qid, slot) * (1 - CROP_FRAC) * 100).toFixed(2) + '%'; }
  function modelName(slot) { return ((S.ep.models[slot] || {}).name || '').trim(); }

  // 加权得分：按整数算（分 ×10、权重 %），避免浮点误差，保留 1 位小数
  function totalOf(qid, slot) {
    const sc = (qOf(qid).scores || {})[slot] || {};
    const dims = activeDims(qid);
    let sum = 0, filled = 0;
    dims.forEach(d => { const v = sc[d]; if (isNum(v)) { sum += Math.round(v * 10) * weightOf(qid, d); filled++; } });
    return { value: Math.round(sum / 100) / 10, filled, need: dims.length };
  }

  function getPath(obj, p) { return p.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj); }
  function setPath(obj, p, val) {
    const ks = p.split('.');
    let o = obj;
    for (let i = 0; i < ks.length - 1; i++) { if (o[ks[i]] == null || typeof o[ks[i]] !== 'object') o[ks[i]] = {}; o = o[ks[i]]; }
    o[ks[ks.length - 1]] = val;
  }

  // ================================================================ 自动保存（防抖 600ms，同一时间只发一个）
  function markDirty() {
    if (!S.ep) return;
    SV.dirty = true;
    paintSave();
    clearTimeout(SV.timer);
    SV.timer = setTimeout(() => { saveNow().catch(() => {}); }, 600);
  }
  async function saveNow() {
    clearTimeout(SV.timer);
    SV.timer = null;
    while (SV.inflight) { try { await SV.inflight; } catch (e) { /* 下面重试 */ } }
    if (!SV.dirty || !S.id || !S.ep) return;
    SV.dirty = false;
    const id = S.id;
    const body = JSON.stringify(S.ep);
    SV.inflight = fetch('/api/episode?id=' + enc(id), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body })
      .then(async r => {
        if (!r.ok) { const d = await r.json().catch(() => ({})); throw new Error(d.error || ('HTTP ' + r.status)); }
        SV.lastAt = new Date();
        SV.error = null;
      })
      .catch(e => { SV.error = e.message; if (id === S.id) SV.dirty = true; throw e; })
      .finally(() => { SV.inflight = null; paintSave(); });
    paintSave();
    await SV.inflight;
  }
  function paintSave() {
    const el = $('#save-pill');
    if (!S.ep) { el.hidden = true; return; }
    el.hidden = false;
    let cls = '', text = '';
    if (SV.inflight) { cls = 'saving'; text = '保存中…'; }
    else if (SV.error) { cls = 'error'; text = '保存失败：' + SV.error + '（点这里重试）'; }
    else if (SV.dirty) { cls = 'dirty'; text = '有改动，马上自动保存'; }
    else if (SV.lastAt) { text = '已保存 · ' + fmtClockTime(SV.lastAt); }
    else { text = '已载入「' + S.id + '」，改动会自动保存'; }
    el.className = 'save-pill ' + cls;
    $('span', el).textContent = text;
  }
  window.addEventListener('pagehide', () => {
    if (SV.dirty && S.id && S.ep && navigator.sendBeacon) {
      navigator.sendBeacon('/api/episode?id=' + enc(S.id), new Blob([JSON.stringify(S.ep)], { type: 'application/json' }));
      SV.dirty = false;
    }
  });

  // ================================================================ 各期：列表、切换、新建、示例
  async function refreshEpisodes() {
    const d = await api('GET', '/api/episodes');
    S.episodes = (d && d.episodes) || [];
    renderEpisodeSelect();
  }
  function renderEpisodeSelect() {
    const sel = $('#ep-select');
    const list = S.episodes.slice();
    if (S.id && !list.some(e => e.id === S.id)) list.unshift({ id: S.id, episode: '', main: '' });
    sel.innerHTML = (list.length ? '' : '<option value="">（还没有）</option>') + list.map(e => {
      const extra = [e.episode, e.main].filter(Boolean).join(' · ');
      return '<option value="' + esc(e.id) + '">' + esc(e.id) + (extra ? '　' + esc(extra) : '') + '</option>';
    }).join('');
    if (S.id) sel.value = S.id;
  }
  function showEmpty() {
    S.id = null; S.ep = null; S.media = null;
    $('#editor').hidden = true;
    $('#side').hidden = true;
    $('#empty-state').hidden = false;
    paintSave();
  }
  async function openEpisode(id) {
    await saveNow().catch(() => {});
    let ep;
    try { ep = await api('GET', '/api/episode?id=' + enc(id)); } catch (e) { toast('打不开「' + id + '」：' + e.message, 'err'); return false; }
    S.id = id; S.ep = ep; S.media = null;
    SV.dirty = false; SV.error = null; SV.lastAt = null;
    try { localStorage.setItem('tongti.lastId', id); } catch (e) { /* 隐私模式 */ }
    history.replaceState(null, '', '?id=' + enc(id));
    ensureStructure();
    renderEditor();
    paintSave();
    if (!S.episodes.some(e => e.id === id)) await refreshEpisodes().catch(() => {});
    renderEpisodeSelect();
    await refreshMedia();
    return true;
  }
  // 服务端已经补过结构，这里再兜一层，保证模版一的 5 道题都在
  function ensureStructure() {
    const ep = S.ep;
    ep.show = ep.show || {};
    ep.models = ep.models || {};
    SLOTS.forEach(s => { ep.models[s] = ep.models[s] || { name: '', vendor: '', spec: '', tile: '' }; });
    ep.questions = Array.isArray(ep.questions) ? ep.questions : [];
    S.qids = ep.questions.length ? ep.questions.map(q => q.qid) : S.bank.templates['tongti-v1'].questions.slice();
    S.qids.forEach(qid => {
      if (!qOf(qid)) ep.questions.push({ qid, videos: {}, start: {}, scores: { main: {}, a: {}, b: {} }, comments: { a: '', b: '' } });
    });
    ep.questions.forEach(q => {
      q.videos = q.videos || {}; q.start = q.start || {}; q.focus = q.focus || {}; q.scores = q.scores || {}; q.comments = q.comments || {};
      SLOTS.forEach(s => { q.scores[s] = q.scores[s] || {}; });
    });
    ep.summary = ep.summary || { verdict: '' };
    ep.bgm = ep.bgm || { mode: 'default' };
  }
  async function newEpisode(id) {
    id = (id || '').trim();
    if (!ID_RE.test(id)) { toast('id 只能用字母、数字、- 和 _，例如 ep02', 'err'); return; }
    const existed = S.episodes.some(e => e.id === id);
    if (await openEpisode(id)) {
      await refreshEpisodes().catch(() => {});
      $('#new-ep-id').value = '';
      toast(existed ? '「' + id + '」已经有了，已打开' : '已新建「' + id + '」', existed ? '' : 'ok');
    }
  }
  async function loadSample() {
    if (S.episodes.some(e => e.id === 'sample')) {
      const ok = await confirmBox('重新载入示例？', '<p>会用 <b>samples/episode.json</b> 覆盖「sample」这一期现在的内容（视频指向 samples/videos）。</p>', '覆盖并载入', '取消');
      if (!ok) return;
    }
    await saveNow().catch(() => {});
    try { await api('POST', '/api/sample'); } catch (e) { toast('载入示例失败：' + e.message, 'err'); return; }
    await refreshEpisodes().catch(() => {});
    if (await openEpisode('sample')) toast('已载入示例', 'ok');
  }

  // ================================================================ 编辑区渲染
  function renderEditor() {
    $('#empty-state').hidden = true;
    $('#editor').hidden = false;
    $('#side').hidden = false;
    $('#ep-path').textContent = '保存在 episodes/' + S.id + '/episode.json';
    $$('[data-bind]', $('#sec-show')).forEach(el => { const v = getPath(S.ep, el.dataset.bind); el.value = v == null ? '' : v; });
    renderModels();
    renderQuestions();
    renderBgm();
    updateModelLabels();
    S.qids.forEach(updateTotals);
    updateChecklist();
    renderOutputs();
    S.jobSig = '';
    renderJob();
  }

  function renderModels() {
    $('#models').innerHTML = SLOTS.map(s =>
      '<div class="model-card m-' + s + '">' +
        '<div class="model-head"><div class="tile tile-' + s + '" data-tile="' + s + '"></div>' +
        '<div class="model-role"><b>' + ROLE[s] + '</b><span>' + ROLE_EN[s] + '</span></div></div>' +
        '<label class="field"><span>名称</span><input type="text" data-bind="models.' + s + '.name" placeholder="' + esc(PH[s].name) + '"></label>' +
        '<div class="field-row">' +
          '<label class="field"><span>厂商</span><input type="text" data-bind="models.' + s + '.vendor" placeholder="' + esc(PH[s].vendor) + '"></label>' +
          '<label class="field" title="无对应图标时使用"><span>备用文字</span><input type="text" data-bind="models.' + s + '.tile" maxlength="3" placeholder="' + esc(PH[s].tile) + '"></label>' +
        '</div>' +
        '<label class="field"><span>厂商标志</span><select data-bind="models.' + s + '.logo"><option value="">按厂商识别</option><option value="minimax">MiniMax</option><option value="deepseek">DeepSeek</option><option value="kimi">Kimi</option><option value="zhipu">智谱</option><option value="qwen">通义千问</option><option value="text">使用备用文字</option></select></label>' +
        '<label class="field"><span>一行规格</span><input type="text" data-bind="models.' + s + '.spec" placeholder="' + esc(PH[s].spec) + '"></label>' +
      '</div>').join('');
    $$('[data-bind]', $('#models')).forEach(el => { const v = getPath(S.ep, el.dataset.bind); el.value = v == null ? '' : v; });
  }

  const ICON_UP = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 15V4"/><path d="m7 9 5-5 5 5"/><path d="M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3"/></svg>';
  const ICON_PLAY = '<svg viewBox="0 0 48 48"><circle cx="24" cy="24" r="23" fill="rgba(255,255,255,.92)"/><path d="M20 15.5v17l13-8.5z" fill="#111418"/></svg>';

  function slotHtml(qid, s) {
    return '<div class="slot s-' + s + '" data-q="' + qid + '" data-slot="' + s + '">' +
      '<div class="slot-head"><span class="dot"></span><b>' + ROLE[s] + '</b><span class="slot-model" data-mname2="' + s + '"></span></div>' +
      '<div class="slot-box" tabindex="0" role="button" aria-label="' + ROLE[s] + '的作品录屏"></div>' +
      '<div class="slot-info"></div>' +
      '<div class="slot-foot"><label class="start">从第 <input type="number" class="start-in" min="0" step="0.1" placeholder="0.5" data-q="' + qid + '" data-slot="' + s + '"> 秒开始用</label>' +
      '<label class="focus" title="对比时窗口接近 4:3，录屏左右会裁掉一些；选择保留哪一边。缩略图上的虚线框就是对比时露出的范围">对比取景 <select class="focus-in" data-q="' + qid + '" data-slot="' + s + '"><option value="0">靠左</option><option value="0.5">居中</option><option value="1">靠右</option></select></label>' +
      '<button type="button" class="link" data-act="pick">选择文件</button></div>' +
      '<input type="file" class="file-in" accept="video/*,.mp4,.mov,.m4v,.webm,.mkv" hidden>' +
    '</div>';
  }

  function questionHtml(qid, i) {
    const bq = S.bq[qid] || { title: qid, name: qid, brief: '' };
    const mod = modOf(qid);
    const dims = activeDims(qid);
    const qi = qIndex(qid);
    const sub = bq.title && bq.title !== mod.name ? '<span class="q-sub">' + esc(bq.title) + '</span>' : '';
    const head = '<header class="q-head">' +
      '<div class="q-no">' + pad2(i + 1) + '</div>' +
      '<div class="q-meta">' +
        '<div class="q-module"><span class="tag">' + esc(mod.name) + '</span><span class="en">' + esc(mod.en) + '</span></div>' +
        '<h3 class="q-title">' + sub + esc(bq.name) + '</h3>' +
        '<p class="q-brief">' + esc(bq.brief) + '</p>' +
        '<div class="chips">' + dims.map(d => '<span class="chip">' + esc(S.dims[d].name) + ' <b>' + weightOf(qid, d) + '%</b></span>').join('') + '</div>' +
      '</div>' +
      '<label class="switch" title="打开后，主角单独展示那一段放演示视频自带的声音，BGM 自动压低"><input type="checkbox" data-wa="' + qid + '"><i></i><span>播放作品原声</span></label>' +
    '</header>';
    const table = '<div class="scores-wrap"><table class="scores"><thead><tr><th class="c-model">打分<small>0–10 分</small></th>' +
      dims.map(d => '<th>' + esc(S.dims[d].name) + '<small>' + weightOf(qid, d) + '%</small></th>').join('') +
      '<th class="c-total">加权得分</th></tr></thead><tbody>' +
      SLOTS.map(s => '<tr class="r-' + s + '"><td class="c-model"><span class="tile-mini tile-' + s + '" data-tile="' + s + '"></span><span class="mname" data-mname="' + s + '"></span></td>' +
        dims.map(d => '<td><input class="score" type="number" inputmode="decimal" min="0" max="10" step="0.1" placeholder="–" aria-label="' + ROLE[s] + ' ' + esc(S.dims[d].name) + '" data-q="' + qid + '" data-slot="' + s + '" data-dim="' + d + '"></td>').join('') +
        '<td class="c-total"><span class="total" data-total="' + qid + ':' + s + '">–</span></td></tr>').join('') +
      '</tbody></table></div>';
    const comments = '<div class="comments">' + ['a', 'b'].map(s =>
      '<label class="field"><span>主角 vs ' + ROLE[s] + '<em class="diff" data-diff="' + qid + ':' + s + '"></em></span>' +
      '<input type="text" data-bind="questions.' + qi + '.comments.' + s + '" placeholder="留空会按分差自动写一句"></label>').join('') + '</div>';
    const prompt = bq.prompt ? '<details class="prompt"><summary>看完整提示词</summary><p>' + esc(bq.prompt) + '</p></details>' : '';
    return '<article class="card q-card" id="q-' + qid + '" data-qid="' + qid + '">' + head +
      '<div class="q-body"><div class="slots">' + SLOTS.map(s => slotHtml(qid, s)).join('') + '</div>' + table + comments + prompt + '</div></article>';
  }

  function renderQuestions() {
    $('#questions').innerHTML = S.qids.map(questionHtml).join('');
    S.qids.forEach(qid => {
      const q = qOf(qid);
      const card = $('#q-' + qid);
      $('[data-wa]', card).checked = workAudioOf(qid);
      $$('input.score', card).forEach(el => { const v = (q.scores[el.dataset.slot] || {})[el.dataset.dim]; el.value = isNum(v) ? String(v) : ''; });
      $$('input.start-in', card).forEach(el => { const v = q.start && q.start[el.dataset.slot]; el.value = isNum(v) ? String(v) : String(DEFAULT_START); });
      $$('select.focus-in', card).forEach(el => { el.value = String(focusOf(qid, el.dataset.slot)); });
      $$('[data-bind]', card).forEach(el => { const v = getPath(S.ep, el.dataset.bind); el.value = v == null ? '' : v; });
      SLOTS.forEach(s => paintSlot(qid, s));
    });
  }

  function updateModelLabels() {
    SLOTS.forEach(s => {
      const m = S.ep.models[s] || {};
      const tile = (m.tile || '').trim();
      $$('[data-tile="' + s + '"]').forEach(el => { delete el.dataset.brand; const branded = window.BrandMarks.mount(el, m); if (!branded) el.textContent = tile || PH[s].tile; el.classList.toggle('is-ph', !branded && !tile); });
      $$('[data-mname="' + s + '"]').forEach(el => { el.textContent = modelName(s) || ROLE[s]; });
      $$('[data-mname2="' + s + '"]').forEach(el => { el.textContent = modelName(s) ? '· ' + modelName(s) : ''; });
    });
  }

  function updateTotals(qid) {
    const t = {};
    SLOTS.forEach(s => { t[s] = totalOf(qid, s); });
    const complete = SLOTS.filter(s => t[s].filled === t[s].need && t[s].need > 0);
    const best = complete.length ? Math.max.apply(null, complete.map(s => t[s].value)) : null;
    SLOTS.forEach(s => {
      const el = $('[data-total="' + qid + ':' + s + '"]');
      if (!el) return;
      const r = t[s];
      if (!r.filled) { el.className = 'total partial'; el.innerHTML = '–'; return; }
      const partial = r.filled < r.need;
      el.className = 'total' + (partial ? ' partial' : '') + (!partial && r.value === best && complete.length > 1 ? ' best' : '');
      el.innerHTML = r.value.toFixed(1) + (partial ? '<small class="total-note">还缺 ' + (r.need - r.filled) + ' 项</small>' : '');
    });
    ['a', 'b'].forEach(s => {
      const el = $('[data-diff="' + qid + ':' + s + '"]');
      if (!el) return;
      const m = t.main, o = t[s];
      if (m.filled === m.need && o.filled === o.need && m.need) {
        const d = Math.round((m.value - o.value) * 10) / 10;
        el.textContent = m.value.toFixed(1) + ' : ' + o.value.toFixed(1) + '（主角 ' + (d > 0 ? '+' : d < 0 ? '−' : '±') + Math.abs(d).toFixed(1) + '）';
        el.className = 'diff ' + (d > 0 ? 'pos' : d < 0 ? 'neg' : '');
      } else { el.textContent = ''; el.className = 'diff'; }
    });
  }

  // ================================================================ 输入处理（事件委托）
  function onEditorInput(e) {
    const el = e.target;
    if (!S.ep) return;
    if (el.dataset.bind) {
      setPath(S.ep, el.dataset.bind, el.value);
      markDirty();
      if (el.dataset.bind.indexOf('models.') === 0) { updateModelLabels(); updateChecklist(); }
      return;
    }
    if (el.classList.contains('score')) return onScoreInput(el, false);
    if (el.classList.contains('start-in')) return onStartInput(el);
  }
  function onEditorChange(e) {
    const el = e.target;
    if (!S.ep) return;
    if (el.dataset.wa) { qOf(el.dataset.wa).workAudio = el.checked; markDirty(); return; }
    if (el.classList.contains('focus-in')) { const q = qOf(el.dataset.q); q.focus = q.focus || {}; q.focus[el.dataset.slot] = Number(el.value); markDirty(); paintCropHint(el.dataset.q, el.dataset.slot); return; }
    if (el.classList.contains('score')) return onScoreInput(el, true);
    if (el.classList.contains('start-in') && el.classList.contains('invalid')) {
      el.value = String(startOf(el.dataset.q, el.dataset.slot));
      el.classList.remove('invalid');
      toast('起点要填不小于 0 的秒数，已恢复', 'err');
      return;
    }
    if (el.classList.contains('file-in')) {
      const slot = el.closest('.slot');
      if (el.files && el.files[0]) startUpload(slot.dataset.q, slot.dataset.slot, el.files[0]);
      el.value = '';
    }
  }
  function onScoreInput(el, commit) {
    const q = qOf(el.dataset.q);
    const sc = q.scores[el.dataset.slot] || (q.scores[el.dataset.slot] = {});
    const raw = el.value.trim();
    if (raw === '' && !el.validity.badInput) { delete sc[el.dataset.dim]; el.classList.remove('invalid'); }
    else {
      let v = Number(raw);
      if (raw === '' || !isFinite(v)) {
        if (commit) {
          const cur = sc[el.dataset.dim];
          el.value = isNum(cur) ? String(cur) : '';
          el.classList.remove('invalid');
          toast('分数要填 0–10 之间的数字，已恢复成' + (isNum(cur) ? ' ' + cur : '空'), 'err');
        } else el.classList.add('invalid');
        return;
      }
      if (v < 0 || v > 10) {
        if (!commit) { el.classList.add('invalid'); return; }
        v = Math.min(10, Math.max(0, v));
      }
      v = Math.round(v * 10) / 10;
      if (commit) el.value = String(v);
      el.classList.remove('invalid');
      sc[el.dataset.dim] = v;
    }
    markDirty();
    updateTotals(el.dataset.q);
    updateChecklist();
  }
  function onStartInput(el) {
    const q = qOf(el.dataset.q);
    const raw = el.value.trim();
    const v = Number(raw);
    if (raw === '') { delete q.start[el.dataset.slot]; el.classList.remove('invalid'); }
    else if (!isFinite(v) || v < 0) { el.classList.add('invalid'); return; }
    else { q.start[el.dataset.slot] = Math.round(v * 100) / 100; el.classList.remove('invalid'); }
    markDirty();
    scheduleThumb(el.dataset.q, el.dataset.slot);
  }

  // ================================================================ 素材信息、上传位
  function mediaOf(qid, slot) { return S.media && S.media.videos && S.media.videos[qid] ? S.media.videos[qid][slot] : undefined; }
  async function refreshMedia() {
    if (!S.id) return;
    const id = S.id;
    try {
      const m = await api('GET', '/api/media?id=' + enc(id));
      if (id !== S.id) return;
      S.media = m;
    } catch (e) {
      if (id !== S.id) return;
      S.media = { videos: {}, failed: true };
      toast('读不到素材信息：' + e.message, 'err');
    }
    S.mediaAt = Date.now();
    S.qids.forEach(qid => SLOTS.forEach(s => paintSlot(qid, s)));
    paintBgmFile();
    renderOutputs();
    updateChecklist();
  }
  function upKey(qid, slot) { return S.id + '/' + qid + '/' + slot; }
  function slotEl(qid, slot) { return $('.slot[data-q="' + qid + '"][data-slot="' + slot + '"]'); }
  function thumbUrl(qid, slot, info) {
    return '/api/thumb?id=' + enc(S.id) + '&q=' + enc(qid) + '&slot=' + slot + '&t=' + startOf(qid, slot) + '&v=' + (info.mtimeMs || 0);
  }

  function paintSlot(qid, slot) {
    const el = slotEl(qid, slot);
    if (!el || !S.ep) return;
    const p = qOf(qid).videos[slot];
    const up = S.uploads[upKey(qid, slot)];
    const info = mediaOf(qid, slot);
    const box = $('.slot-box', el), infoEl = $('.slot-info', el), pick = $('[data-act=pick]', el);
    el.classList.remove('is-empty', 'is-up', 'is-ready', 'is-missing', 'is-loading', 'is-bad');
    pick.hidden = false;
    if (up) {
      el.classList.add('is-up');
      pick.hidden = true;
      box.innerHTML = '<div class="up"><div class="up-name">' + esc(up.name) + '</div><div class="bar"><i></i></div>' +
        '<div class="up-row"><span class="up-pct"></span><button type="button" class="link danger" data-act="abort">取消</button></div></div>';
      paintUpProgress(qid, slot, up);
      return;
    }
    if (!p) {
      el.classList.add('is-empty');
      pick.textContent = '选择文件';
      box.innerHTML = '<div class="drop-empty">' + ICON_UP + '<b>拖入视频，或点击选择</b><span>MP4 / MOV / WebM</span></div>';
      infoEl.innerHTML = '<span class="fmeta">还没上传</span>';
      return;
    }
    pick.textContent = '替换';
    if (info === undefined) {
      if (S.media && S.media.failed) box.innerHTML = '<span class="thumb-fail">读不到文件信息</span>';
      else { el.classList.add('is-loading'); box.innerHTML = '<div class="skeleton"></div>'; }
      infoEl.innerHTML = '<span class="fname">' + esc(baseName(p)) + '</span>';
      return;
    }
    if (!info.exists) {
      el.classList.add('is-missing');
      box.innerHTML = '<div class="miss"><b>找不到这个文件</b><small>' + esc(info.rel || info.abs || p) + '</small></div>';
      infoEl.innerHTML = '<span class="fname" title="' + esc(p) + '">' + esc(info.name) + '</span><span class="fmeta warn">拖入新视频，或点「替换」</span>';
      return;
    }
    if (info.hasVideo === false || info.probeError) {
      el.classList.add('is-bad');
      box.innerHTML = '<div class="miss"><b>读不出视频画面</b><small>' + esc(info.probeError || '') + '</small></div>';
      infoEl.innerHTML = '<span class="fname">' + esc(info.name) + '</span>';
      return;
    }
    el.classList.add('is-ready');
    box.innerHTML = '<img class="thumb" alt="" src="' + esc(thumbUrl(qid, slot, info)) + '"><span class="crop-hint" style="width:' + (CROP_FRAC * 100) + '%"></span><span class="badge-dur">' + fmtClock(info.duration) + '</span><span class="play">' + ICON_PLAY + '</span>';
    paintCropHint(qid, slot);
    paintSlotMeta(qid, slot);
  }
  function paintSlotMeta(qid, slot) {
    const el = slotEl(qid, slot);
    const info = mediaOf(qid, slot);
    if (!el || !info || !info.exists || !el.classList.contains('is-ready')) return;
    const st = startOf(qid, slot);
    const over = isNum(info.duration) && st >= info.duration;
    const meta = over ? '起点超过了视频时长（' + fmtSec(info.duration) + '）'
      : [fmtSec(info.duration), info.width && info.height ? info.width + '×' + info.height : '', info.hasAudio ? '有声' : '无声'].filter(Boolean).join(' · ');
    $('.slot-info', el).innerHTML = '<span class="fname" title="' + esc(info.name) + '">' + esc(info.name) + '</span><span class="fmeta' + (over ? ' warn' : '') + '">' + meta + '</span>';
  }
  function paintUpProgress(qid, slot, u) {
    const el = slotEl(qid, slot);
    if (!el) return;
    const bar = $('.up .bar i', el);
    if (!bar) { paintSlot(qid, slot); return; }
    const pct = u.total ? Math.min(100, Math.round(u.loaded / u.total * 100)) : 0;
    bar.style.width = pct + '%';
    $('.up-pct', el).textContent = pct >= 100 ? '服务器处理中…' : '上传中 ' + pct + '%';
    $('.slot-info', el).innerHTML = '<span class="fname">' + esc(u.name) + '</span><span class="fmeta">' + fmtSize(u.loaded) + ' / ' + fmtSize(u.total) + '</span>';
  }
  function scheduleThumb(qid, slot) {
    const k = qid + '/' + slot;
    clearTimeout(S.thumbTimers[k]);
    S.thumbTimers[k] = setTimeout(() => {
      paintSlotMeta(qid, slot);
      const el = slotEl(qid, slot);
      const info = mediaOf(qid, slot);
      const img = el && $('img.thumb', el);
      if (img && info) img.src = thumbUrl(qid, slot, info);
    }, 600);
  }

  // XMLHttpRequest 直接 PUT 文件本身（不用 multipart），upload.onprogress 报进度
  function xhrPut(url, file, onProgress) {
    const xhr = new XMLHttpRequest();
    const promise = new Promise((resolve, reject) => {
      xhr.upload.onprogress = e => onProgress(e.loaded, e.lengthComputable ? e.total : file.size);
      xhr.onload = () => {
        let d = null;
        try { d = JSON.parse(xhr.responseText); } catch (e) { /* 非 JSON */ }
        if (xhr.status >= 200 && xhr.status < 300) resolve(d);
        else reject(new Error((d && d.error) || ('HTTP ' + xhr.status)));
      };
      xhr.onerror = () => reject(new Error('网络错误'));
      xhr.onabort = () => { const e = new Error('已取消'); e.aborted = true; reject(e); };
      xhr.open('PUT', url);
      xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
      xhr.send(file);
    });
    return { xhr, promise };
  }

  function startUpload(qid, slot, file) {
    if (!S.id || !file) return;
    if (!VIDEO_RE.test(file.name) && !/^video\//.test(file.type)) { toast('「' + file.name + '」不像视频文件，请传 MP4 / MOV / WebM / MKV', 'err'); return; }
    const key = upKey(qid, slot);
    if (S.uploads[key]) return;
    const id = S.id;
    const name = VIDEO_RE.test(file.name) ? file.name : file.name + '.mp4';
    const u = { name: file.name, loaded: 0, total: file.size };
    const t = xhrPut('/api/upload?id=' + enc(id) + '&q=' + enc(qid) + '&slot=' + slot + '&name=' + enc(name), file,
      (l, tot) => { u.loaded = l; u.total = tot; if (id === S.id) paintUpProgress(qid, slot, u); });
    u.xhr = t.xhr;
    S.uploads[key] = u;
    paintSlot(qid, slot);
    t.promise.then(d => {
      delete S.uploads[key];
      if (id !== S.id) return;
      qOf(qid).videos[slot] = d.path;
      S.media = S.media || { videos: {} };
      S.media.videos[qid] = S.media.videos[qid] || {};
      S.media.videos[qid][slot] = d;
      markDirty();
      toast('已上传：' + file.name + '（' + fmtSec(d.duration) + '）', 'ok');
    }).catch(e => {
      delete S.uploads[key];
      if (e.aborted) toast('已取消上传'); else toast('上传失败：' + e.message, 'err');
    }).finally(() => { if (id === S.id) { paintSlot(qid, slot); updateChecklist(); } });
  }

  function previewVideo(qid, slot) {
    const info = mediaOf(qid, slot);
    if (!info || !info.url) { toast('这个视频不在可预览的目录里', 'err'); return; }
    const bq = S.bq[qid] || {};
    const st = startOf(qid, slot);
    openModal({
      title: '第 ' + qNo(qid) + ' 题 · ' + (bq.name || qid) + ' · ' + ROLE[slot] + (modelName(slot) ? '（' + modelName(slot) + '）' : ''),
      wide: true,
      html: '<video controls autoplay playsinline src="' + esc(info.url) + '"></video>' +
        '<p class="hint">' + esc(info.name) + ' · ' + fmtSec(info.duration) + (info.width ? ' · ' + info.width + '×' + info.height : '') + ' · 片子里从第 ' + st + ' 秒开始用，已跳到这里</p>',
    });
    const v = $('#modal-body video');
    if (v) v.addEventListener('loadedmetadata', () => { if (st < v.duration) v.currentTime = st; }, { once: true });
  }

  function onSlotClick(e) {
    const el = e.target.closest('.slot');
    if (!el) return;
    const qid = el.dataset.q, slot = el.dataset.slot;
    if (e.target.closest('[data-act=abort]')) { const u = S.uploads[upKey(qid, slot)]; if (u && u.xhr) u.xhr.abort(); return; }
    if (e.target.closest('[data-act=pick]')) { $('.file-in', el).click(); return; }
    if (!e.target.closest('.slot-box') || el.classList.contains('is-up')) return;
    if (el.classList.contains('is-ready')) { previewVideo(qid, slot); return; }
    $('.file-in', el).click();
  }

  // ================================================================ 配乐
  function renderBgm() {
    const b = S.ep.bgm;
    const d = S.defaultBgm || {};
    const info = d.exists ? (d.info || {}) : null;
    let def;
    if (info) {
      const title = info.title || info.name || info.file || '默认曲';
      const author = info.artist || info.author || info.composer || '';
      def = '<dl class="kv"><dt>曲名</dt><dd>' + esc(title) + '</dd>' + (author ? '<dt>作者</dt><dd>' + esc(author) + '</dd>' : '') +
        '<dt>BPM</dt><dd class="num">' + (info.bpm ? esc(info.bpm) : '渲染时自动测') + '</dd>' +
        (info.license ? '<dt>授权</dt><dd>' + esc(info.license) + '</dd>' : '') + '</dl>';
    } else {
      def = '<div class="note">还没找到默认配乐：<code>app/assets/bgm/default.json</code> 不存在。可以先上传自己的曲子。</div>';
    }
    $('#bgm').innerHTML =
      '<div class="seg" role="radiogroup" aria-label="配乐来源">' +
        '<label><input type="radio" name="bgm-mode" value="default"' + (b.mode !== 'file' ? ' checked' : '') + '><span>默认配乐</span></label>' +
        '<label><input type="radio" name="bgm-mode" value="file"' + (b.mode === 'file' ? ' checked' : '') + '><span>上传自己的曲子</span></label>' +
      '</div>' +
      '<div data-pane="default"' + (b.mode === 'file' ? ' hidden' : '') + '>' + def + '</div>' +
      '<div data-pane="file"' + (b.mode !== 'file' ? ' hidden' : '') + '>' +
        '<div id="bgm-file-box"></div>' +
        '<div class="bgm-fields">' +
          '<label class="field"><span>BPM<em>可空</em></span><input type="number" id="bgm-bpm" min="30" max="300" step="0.01" placeholder="自动测"></label>' +
          '<label class="field"><span>第一个强拍（秒）<em>可空</em></span><input type="number" id="bgm-offset" min="0" step="0.01" placeholder="自动测"></label>' +
        '</div>' +
        '<p class="hint">BPM 和第一个强拍留空，渲染时会自动测。</p>' +
        '<input type="file" id="bgm-input" accept="audio/*,.mp3,.wav,.m4a,.aac,.flac,.ogg" hidden>' +
      '</div>';
    $('#bgm-bpm').value = isNum(b.bpm) ? String(b.bpm) : '';
    $('#bgm-offset').value = isNum(b.offset) ? String(b.offset) : '';
    paintBgmFile();
  }
  function paintBgmFile() {
    const box = $('#bgm-file-box');
    if (!box || !S.ep) return;
    const b = S.ep.bgm;
    const up = S.uploads[S.id + '/bgm'];
    if (up) {
      const pct = up.total ? Math.min(100, Math.round(up.loaded / up.total * 100)) : 0;
      if (!$('.up', box)) {
        box.innerHTML = '<div class="bgm-drop"><div class="up"><div class="up-name">' + esc(up.name) + '</div><div class="bar"><i></i></div>' +
          '<div class="up-row"><span class="up-pct"></span><button type="button" class="link danger" data-act="bgm-abort">取消</button></div></div></div>';
      }
      $('.bar i', box).style.width = pct + '%';
      $('.up-pct', box).textContent = pct >= 100 ? '服务器处理中…' : '上传中 ' + pct + '%';
      return;
    }
    const info = S.media && S.media.bgm;
    if (b.file && info && info.exists) {
      box.innerHTML = '<div class="bgm-file"><div class="fname">♪ ' + esc(info.name) + '</div>' +
        '<div class="fmeta">' + fmtSec(info.duration) + ' · ' + fmtSize(info.size) + '</div>' +
        (info.url ? '<audio controls preload="none" src="' + esc(info.url) + '"></audio>' : '') +
        '<div><button type="button" class="link" data-act="bgm-pick">换一首</button></div></div>';
      return;
    }
    const missing = b.file && info && !info.exists;
    box.innerHTML = '<div class="bgm-drop" data-act="bgm-pick" tabindex="0" role="button"><div>' +
      (missing ? '<b>找不到曲子文件</b>' + esc(b.file) + '<br>拖入新的音频，或点这里选择' : '<b>拖入音频，或点这里选择</b>MP3 / WAV / M4A / AAC / FLAC') + '</div></div>';
  }
  function startBgmUpload(file) {
    if (!S.id || !file) return;
    if (!AUDIO_RE.test(file.name)) { toast('请上传 MP3 / WAV / M4A / AAC / FLAC / OGG 音频', 'err'); return; }
    const key = S.id + '/bgm';
    if (S.uploads[key]) return;
    const id = S.id;
    const u = { name: file.name, loaded: 0, total: file.size };
    const t = xhrPut('/api/bgm?id=' + enc(id) + '&name=' + enc(file.name), file, (l, tot) => { u.loaded = l; u.total = tot; if (id === S.id) paintBgmFile(); });
    u.xhr = t.xhr;
    S.uploads[key] = u;
    paintBgmFile();
    t.promise.then(d => {
      delete S.uploads[key];
      if (id !== S.id) return;
      S.ep.bgm = Object.assign({}, S.ep.bgm, { mode: 'file', file: d.file });
      S.media = S.media || { videos: {} };
      S.media.bgm = d;
      markDirty();
      toast('配乐已上传：' + file.name, 'ok');
    }).catch(e => {
      delete S.uploads[key];
      if (e.aborted) toast('已取消上传'); else toast('配乐上传失败：' + e.message, 'err');
    }).finally(() => { if (id === S.id) { const box = $('#bgm-file-box'); if (box) box.innerHTML = ''; paintBgmFile(); updateChecklist(); } });
  }
  function onBgmChange(e) {
    const el = e.target;
    if (!S.ep) return;
    if (el.name === 'bgm-mode') {
      S.ep.bgm.mode = el.value;
      $$('[data-pane]', $('#bgm')).forEach(p => { p.hidden = p.dataset.pane !== el.value; });
      markDirty();
      updateChecklist();
      return;
    }
    if (el.id === 'bgm-input') { if (el.files && el.files[0]) startBgmUpload(el.files[0]); el.value = ''; return; }
    if ((el.id === 'bgm-bpm' || el.id === 'bgm-offset') && el.classList.contains('invalid')) {
      const cur = S.ep.bgm[el.id === 'bgm-bpm' ? 'bpm' : 'offset'];
      el.value = isNum(cur) ? String(cur) : '';
      el.classList.remove('invalid');
      toast(el.id === 'bgm-bpm' ? 'BPM 要在 30–300 之间，已恢复' : '强拍秒数不能小于 0，已恢复', 'err');
    }
  }
  function onBgmInput(e) {
    const el = e.target;
    if (!S.ep || (el.id !== 'bgm-bpm' && el.id !== 'bgm-offset')) return;
    const key = el.id === 'bgm-bpm' ? 'bpm' : 'offset';
    const raw = el.value.trim();
    const v = Number(raw);
    if (raw === '' && !el.validity.badInput) { delete S.ep.bgm[key]; el.classList.remove('invalid'); }
    else if (raw === '' || !isFinite(v) || v < 0 || (key === 'bpm' && (v < 30 || v > 300))) { el.classList.add('invalid'); return; }
    else { S.ep.bgm[key] = v; el.classList.remove('invalid'); }
    markDirty();
  }
  function onBgmClick(e) {
    if (e.target.closest('[data-act=bgm-abort]')) { const u = S.uploads[S.id + '/bgm']; if (u && u.xhr) u.xhr.abort(); return; }
    if (e.target.closest('[data-act=bgm-pick]')) $('#bgm-input').click();
  }

  // ================================================================ 出片前检查
  function computeChecks() {
    const errors = [], warns = [];
    let vTotal = 0, vOk = 0, sTotal = 0, sOk = 0;
    S.qids.forEach((qid, i) => {
      const q = qOf(qid);
      const label = '第 ' + (i + 1) + ' 题「' + ((S.bq[qid] || {}).name || qid) + '」';
      const noVideo = [], lost = [], unreadable = [], gaps = [];
      const dims = activeDims(qid);
      SLOTS.forEach(s => {
        vTotal++;
        const p = q.videos[s];
        const info = mediaOf(qid, s);
        if (!p) noVideo.push(ROLE[s]);
        else if (info && !info.exists) lost.push(ROLE[s]);
        else if (info && (info.hasVideo === false || info.probeError)) unreadable.push(ROLE[s]);
        else vOk++;
        const sc = q.scores[s] || {};
        const miss = dims.filter(d => !isNum(sc[d]));
        sTotal += dims.length;
        sOk += dims.length - miss.length;
        if (miss.length && miss.length === dims.length) gaps.push(ROLE[s] + '没打分');
        else if (miss.length) gaps.push(ROLE[s] + '缺' + miss.map(d => S.dims[d].name).join('、'));
      });
      if (noVideo.length) errors.push({ qid, text: label + '：' + noVideo.join('、') + '还没上传视频' });
      if (lost.length) errors.push({ qid, text: label + '：' + lost.join('、') + '的视频文件找不到' });
      if (unreadable.length) errors.push({ qid, text: label + '：' + unreadable.join('、') + '的视频读不出画面' });
      if (gaps.length) warns.push({ qid, text: label + '：' + gaps.join('；') });
    });
    const b = S.ep.bgm || {};
    let bgm = { cls: 'ok', text: '默认曲' };
    if (b.mode === 'file') {
      const info = S.media && S.media.bgm;
      if (!b.file) { errors.push({ section: 'sec-bgm', text: '配乐选了「上传自己的曲子」，但还没传曲子' }); bgm = { cls: 'bad', text: '还没传' }; }
      else if (info && !info.exists) { errors.push({ section: 'sec-bgm', text: '配乐文件找不到：' + b.file }); bgm = { cls: 'bad', text: '文件丢了' }; }
      else bgm = { cls: 'ok', text: '自选曲' };
    } else if (!(S.defaultBgm && S.defaultBgm.exists)) {
      warns.push({ section: 'sec-bgm', text: '默认配乐还没放进 app/assets/bgm/（没有 default.json），渲染可能会失败' });
      bgm = { cls: 'warn', text: '默认曲缺' };
    }
    const unnamed = SLOTS.filter(s => !modelName(s)).map(s => ROLE[s]);
    if (unnamed.length) warns.unshift({ section: 'sec-models', text: unnamed.join('、') + '还没填模型名称' });
    return { errors, warns, vTotal, vOk, sTotal, sOk, bgm };
  }
  function updateChecklist() {
    const el = $('#check');
    if (!el || !S.ep) return null;
    const c = computeChecks();
    const li = it => '<li' + (it.qid ? ' data-goto="q-' + it.qid + '"' : it.section ? ' data-goto="' + it.section + '"' : '') + '>' + esc(it.text) + '</li>';
    el.innerHTML = '<div class="ck-grid">' +
        '<div class="ck ' + (c.vOk === c.vTotal ? 'ok' : 'bad') + '"><span class="ck-k">视频</span><span class="ck-v">' + c.vOk + '<small>/' + c.vTotal + '</small></span></div>' +
        '<div class="ck ' + (c.sOk === c.sTotal ? 'ok' : 'warn') + '"><span class="ck-k">分数</span><span class="ck-v">' + c.sOk + '<small>/' + c.sTotal + '</small></span></div>' +
        '<div class="ck ' + c.bgm.cls + '"><span class="ck-k">配乐</span><span class="ck-v txt">' + esc(c.bgm.text) + '</span></div>' +
      '</div>' +
      (c.errors.length ? '<div class="issues err" id="issues-err"><b>出片前要补齐（' + c.errors.length + '）</b><ul>' + c.errors.map(li).join('') + '</ul></div>' : '') +
      (c.warns.length ? '<div class="issues warn"><b>可以出片，但建议补上（' + c.warns.length + '）</b><ul>' + c.warns.map(li).join('') + '</ul></div>' : '') +
      (!c.errors.length && !c.warns.length ? '<div class="issues ok">素材都齐了，可以出片</div>' : '');
    return c;
  }
  function gotoSection(id) {
    const el = document.getElementById(id);
    if (!el) return;
    el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    el.classList.remove('flash');
    void el.offsetWidth;
    el.classList.add('flash');
  }

  // ================================================================ 出片和任务进度
  async function onRender(preview) {
    if (!S.ep) return;
    if (S.job && S.job.status === 'running') { toast('已经有一个渲染任务在跑了', 'err'); return; }
    const c = updateChecklist();
    if (c.errors.length) {
      const box = $('#issues-err');
      if (box) { box.classList.remove('shake'); void box.offsetWidth; box.classList.add('shake'); }
      openModal({
        title: '还不能出片',
        html: '<p>下面这些要先补齐：</p><ul>' + c.errors.map(it => '<li>' + esc(it.text) + '</li>').join('') + '</ul>',
        buttons: [{ label: '知道了', value: true, cls: 'btn-primary' }],
      });
      return;
    }
    if (c.warns.length) {
      const ok = await confirmBox('有几处还没填好', '<p>可以照常出片，不过建议先补上：</p><ul>' + c.warns.map(it => '<li>' + esc(it.text) + '</li>').join('') + '</ul>', '仍然出片', '回去补');
      if (!ok) return;
    }
    try { await saveNow(); } catch (e) { toast('保存失败，先别出片：' + e.message, 'err'); return; }
    try {
      const d = await api('POST', '/api/render?id=' + enc(S.id) + (preview ? '&preview=1' : ''));
      S.job = d.job;
      S.jobSig = '';
      renderJob();
      startPolling();
      toast(preview ? '开始快速预览' : '开始正式出片');
    } catch (e) {
      toast('启动失败：' + e.message, 'err');
      if (e.data && e.data.job) { S.job = e.data.job; renderJob(); startPolling(); }
    }
  }
  function startPolling() { if (S.pollTimer) return; S.pollTimer = setInterval(pollJob, 700); pollJob(); }
  function stopPolling() { clearInterval(S.pollTimer); S.pollTimer = null; }
  async function pollJob() {
    let j;
    try { j = await api('GET', '/api/job'); } catch (e) { return; }
    const prev = S.job;
    S.job = j;
    renderJob();
    if (j.status !== 'running') {
      stopPolling();
      if (prev && prev.status === 'running' && j.episodeId === S.id) {
        refreshMedia();
        if (j.status === 'done') toast((j.preview ? '预览' : '正式片') + '出好了', 'ok');
        else if (j.status === 'error') toast('出片失败：' + j.message, 'err');
      }
      refreshEpisodes().catch(() => {});
    }
  }
  async function cancelJob() {
    try { const d = await api('POST', '/api/job/cancel'); S.job = d.job; renderJob(); } catch (e) { toast('取消失败：' + e.message, 'err'); }
  }
  function shortPath(p) { if (!p) return ''; const i = p.lastIndexOf('/episodes/'); return i >= 0 ? p.slice(i + 1) : p; }
  function runHtml(j, mine) {
    return '<div class="job-run"><div class="job-title"><span class="spinner"></span><b>' + (j.preview ? '快速预览' : '正式出片') + '中</b>' +
      (!mine ? '<span class="muted">（「' + esc(j.episodeId) + '」这一期）</span>' : '') + '<span class="job-time" data-el="time"></span></div>' +
      '<ol class="stepper">' + STAGES.map(st => '<li data-stage="' + st[0] + '">' + st[1] + '</li>').join('') + '</ol>' +
      '<div class="progress" data-el="prog"><i data-el="bar"></i></div>' +
      '<div class="job-line"><span data-el="stage"></span><span data-el="nums"></span></div>' +
      '<pre class="log" data-el="log"></pre>' +
      '<button type="button" class="btn btn-danger" data-act="cancel" style="width:100%">取消渲染</button></div>';
  }
  function updateRun(j) {
    const box = $('#job');
    const idx = STAGES.findIndex(st => st[0] === j.stage);
    $$('.stepper li', box).forEach((li, i) => { li.className = idx < 0 ? '' : i < idx ? 'done' : i === idx ? 'active' : ''; });
    const pct = j.total > 0 ? Math.min(100, Math.round(j.done / j.total * 100)) : null;
    $('[data-el=prog]', box).classList.toggle('indet', pct == null);
    $('[data-el=bar]', box).style.width = pct == null ? '' : pct + '%';
    const sname = STAGE_NAME[j.stage] || j.stage || '启动中';
    $('[data-el=stage]', box).textContent = j.canceling ? '正在取消…' : !j.message ? sname : j.message.indexOf(sname) >= 0 ? j.message : sname + ' · ' + j.message;
    $('[data-el=nums]', box).textContent = pct == null ? '' : j.done + ' / ' + j.total + (j.stage === 'render' ? ' 帧' : '') + ' · ' + pct + '%';
    $('[data-el=time]', box).textContent = fmtElapsed(j.elapsedMs);
    const log = $('[data-el=log]', box);
    const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 24;
    const text = (j.log || []).join('\n');
    if (log.textContent !== text) { log.textContent = text; if (atBottom) log.scrollTop = log.scrollHeight; }
    const cancel = $('[data-act=cancel]', box);
    if (cancel) cancel.disabled = !!j.canceling;
  }
  function renderJob() {
    const box = $('#job');
    if (!box) return;
    const j = S.job || { status: 'idle' };
    const running = j.status === 'running';
    $('#btn-preview').disabled = running || !S.ep;
    $('#btn-final').disabled = running || !S.ep;
    const mine = !!S.id && j.episodeId === S.id;
    const sig = (j.seq || 0) + ':' + j.status + ':' + S.id;
    if (running) {
      if (S.jobSig !== sig || !$('.job-run', box)) { box.innerHTML = runHtml(j, mine); S.jobSig = sig; }
      updateRun(j);
      return;
    }
    if (S.jobSig === sig) return;
    S.jobSig = sig;
    if (!mine || j.status === 'idle') { box.innerHTML = ''; return; }
    const kind = j.preview ? '快速预览' : '正式出片';
    if (j.status === 'done') {
      const url = j.outputUrl;
      const fname = S.id + (j.preview ? '-preview' : '-output') + '.mp4';
      box.innerHTML = '<div class="job-title"><span class="ok-dot">✓</span><b>' + kind + '完成</b><span class="job-time">用时 ' + fmtElapsed(j.elapsedMs) + '</span></div>' +
        (url ? '<video class="result-video" controls preload="metadata" playsinline src="' + esc(url) + '"></video>' : '') +
        '<div class="result-meta">' + esc(shortPath(j.output)) + (isNum(j.duration) ? ' · ' + fmtSec(j.duration) : '') + (j.size ? ' · ' + fmtSize(j.size) : '') + '</div>' +
        (url ? '<div class="result-actions"><a class="btn btn-primary" href="' + esc(url) + '" download="' + esc(fname) + '">下载 MP4</a>' +
          '<a class="btn" href="' + esc(url) + '" target="_blank" rel="noopener">新标签打开</a></div>' : '');
    } else if (j.status === 'error') {
      box.innerHTML = '<div class="job-title"><span class="err-dot">!</span><b>' + kind + '失败</b><span class="job-time">' + fmtElapsed(j.elapsedMs) + '</span></div>' +
        '<div class="job-msg err">' + esc(j.message || '渲染出错') + '</div>' +
        (j.log && j.log.length ? '<pre class="log">' + esc(j.log.join('\n')) + '</pre>' : '');
      const pre = $('.log', box);
      if (pre) pre.scrollTop = pre.scrollHeight;
    } else if (j.status === 'canceled') {
      box.innerHTML = '<div class="job-title"><b>' + kind + '已取消</b><span class="job-time">' + fmtElapsed(j.elapsedMs) + '</span></div>' +
        '<div class="job-msg mute">渲染已经停下，改完可以重新出片。</div>';
    } else box.innerHTML = '';
  }
  function renderOutputs() {
    const el = $('#outs');
    if (!el) return;
    const m = S.media;
    const rows = m ? [['output', '正式片'], ['preview', '预览']].filter(r => m[r[0]] && m[r[0]].exists) : [];
    el.innerHTML = rows.length ? '<div class="outs-title">本期已有的片子</div>' + rows.map(r => {
      const f = m[r[0]];
      return '<div class="out-row"><b>' + r[1] + '</b><span class="muted">' + [fmtSec(f.duration), fmtSize(f.size), fmtTime(f.mtimeMs)].join(' · ') + '</span>' +
        '<button type="button" class="link" data-play-out="' + r[0] + '">播放</button>' +
        '<a class="link" href="' + esc(f.url) + '" download="' + esc(S.id + '-' + r[0] + '.mp4') + '">下载</a></div>';
    }).join('') : '';
  }
  function playOutput(k) {
    const f = S.media && S.media[k];
    if (!f || !f.url) return;
    openModal({ title: (k === 'output' ? '正式片' : '预览') + ' · ' + S.id, wide: true, html: '<video controls autoplay playsinline src="' + esc(f.url) + '"></video>' });
  }

  // ================================================================ 事件绑定
  const hasFiles = e => !!(e.dataTransfer && Array.from(e.dataTransfer.types || []).indexOf('Files') >= 0);
  function bindEvents() {
    $('#ep-select').addEventListener('change', e => { if (e.target.value && e.target.value !== S.id) openEpisode(e.target.value); });
    $('#new-ep').addEventListener('submit', e => { e.preventDefault(); newEpisode($('#new-ep-id').value); });
    $('#btn-sample').addEventListener('click', loadSample);
    $('#empty-sample').addEventListener('click', loadSample);
    const ed = $('#editor');
    ed.addEventListener('input', onEditorInput);
    ed.addEventListener('change', onEditorChange);
    const qs = $('#questions');
    qs.addEventListener('click', onSlotClick);
    qs.addEventListener('keydown', e => {
      if ((e.key === 'Enter' || e.key === ' ') && e.target.classList.contains('slot-box')) { e.preventDefault(); onSlotClick(e); }
    });
    qs.addEventListener('dragover', e => {
      const sl = e.target.closest('.slot');
      if (!sl || !hasFiles(e) || sl.classList.contains('is-up')) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      sl.classList.add('drag');
    });
    qs.addEventListener('dragleave', e => { const sl = e.target.closest('.slot'); if (sl && !sl.contains(e.relatedTarget)) sl.classList.remove('drag'); });
    qs.addEventListener('drop', e => {
      const sl = e.target.closest('.slot');
      if (!sl) return;
      e.preventDefault();
      sl.classList.remove('drag');
      const f = e.dataTransfer.files && e.dataTransfer.files[0];
      if (f) startUpload(sl.dataset.q, sl.dataset.slot, f);
    });
    qs.addEventListener('error', e => {
      const t = e.target;
      if (t.tagName === 'IMG' && t.classList.contains('thumb')) {
        const span = document.createElement('span');
        span.className = 'thumb-fail';
        span.textContent = '缩略图生成失败';
        t.replaceWith(span);
      }
    }, true);
    window.addEventListener('dragover', e => { if (hasFiles(e)) e.preventDefault(); });
    window.addEventListener('drop', e => { if (hasFiles(e)) e.preventDefault(); });

    const bg = $('#bgm');
    bg.addEventListener('change', onBgmChange);
    bg.addEventListener('input', onBgmInput);
    bg.addEventListener('click', onBgmClick);
    bg.addEventListener('keydown', e => { if ((e.key === 'Enter' || e.key === ' ') && e.target.classList.contains('bgm-drop')) { e.preventDefault(); $('#bgm-input').click(); } });
    bg.addEventListener('dragover', e => { const d = e.target.closest('.bgm-drop'); if (!d || !hasFiles(e)) return; e.preventDefault(); d.classList.add('drag'); });
    bg.addEventListener('dragleave', e => { const d = e.target.closest('.bgm-drop'); if (d && !d.contains(e.relatedTarget)) d.classList.remove('drag'); });
    bg.addEventListener('drop', e => {
      const d = e.target.closest('.bgm-drop');
      if (!d) return;
      e.preventDefault();
      d.classList.remove('drag');
      const f = e.dataTransfer.files && e.dataTransfer.files[0];
      if (f) startBgmUpload(f);
    });

    $('#btn-preview').addEventListener('click', () => onRender(true));
    $('#btn-final').addEventListener('click', () => onRender(false));
    $('#sec-render').addEventListener('click', e => {
      if (e.target.closest('[data-act=cancel]')) { cancelJob(); return; }
      const po = e.target.closest('[data-play-out]');
      if (po) { playOutput(po.dataset.playOut); return; }
      const g = e.target.closest('[data-goto]');
      if (g) gotoSection(g.dataset.goto);
    });
    $('#save-pill').addEventListener('click', () => { if (SV.error) { SV.dirty = true; saveNow().catch(() => {}); } });
    $('#modal').addEventListener('click', e => { if (e.target.closest('[data-close]')) closeModal(); });
    document.addEventListener('keydown', e => { if (e.key === 'Escape' && !$('#modal').hidden) closeModal(); });
    // 回到页面时刷新素材信息（比如示例视频刚生成好）
    window.addEventListener('focus', () => { if (S.id && Date.now() - S.mediaAt > 3000) refreshMedia(); });
  }

  // ================================================================ 启动
  async function init() {
    bindEvents();
    let bank;
    try { bank = await api('GET', '/api/bank'); } catch (e) { toast('读不到题库：' + e.message, 'err'); return; }
    indexBank(bank);
    const res = await Promise.all([
      api('GET', '/api/bgm/default').catch(() => ({ exists: false })),
      api('GET', '/api/episodes').catch(() => ({ episodes: [] })),
      api('GET', '/api/job').catch(() => null),
    ]);
    S.defaultBgm = res[0];
    S.episodes = (res[1] && res[1].episodes) || [];
    S.job = res[2];
    renderEpisodeSelect();
    const params = new URLSearchParams(location.search);
    let id = params.get('id');
    if (!id) {
      let last = null;
      try { last = localStorage.getItem('tongti.lastId'); } catch (e) { /* 忽略 */ }
      id = last && S.episodes.some(e => e.id === last) ? last : (S.episodes[0] && S.episodes[0].id);
    }
    if (id && ID_RE.test(id)) await openEpisode(id); else showEmpty();
    renderJob();
    if (S.job && S.job.status === 'running') startPolling();
  }
  init();
})();
