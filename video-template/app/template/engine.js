/* 国模同题 · 模版一（同题对照）画面引擎 v2
 * 画面完全由时间 t 决定：渲染器逐帧调用 window.renderFrame(t) 后截图，不用 CSS 动画，逐帧确定、可并行渲染。
 * v2：元素追踪（前后分镜里相同的元素原地保留或平滑滑到新位置，其他元素错落进退场）、弹性缓动、
 *     逐字动效、英文标签解码、数字滚轮、终端打字机字幕、第二强调色、背景光晕。 */
'use strict';
(function () {
  var W = 1920, NS = 'http://www.w3.org/2000/svg';
  var XW = 0.5;                 // 换页时前后两页同时在场的时间（秒）
  var LW0 = 0.32, LW1 = 0.45;   // 元素追踪的时间窗：边界前 LW0 秒开始，边界后 LW1 秒结束
  var root = document.getElementById('root');
  var plan = null, pages = [], links = [], tracked = [], pending = [], bg = null, tabs = null, NOW = 0;

  // ---------- 数学与缓动 ----------
  function clamp(x, a, b) { a = a == null ? 0 : a; b = b == null ? 1 : b; return x < a ? a : x > b ? b : x; }
  function lerp(a, b, t) { return a + (b - a) * t; }
  function P(t, a, b) { return clamp((t - a) / (b - a)); }
  function spring(z, w) {
    var wd = w * Math.sqrt(1 - z * z);
    return function (t) { if (t <= 0) return 0; if (t >= 1) return 1; var e = Math.exp(-z * w * t); return 1 - e * (Math.cos(wd * t) + (z * w / wd) * Math.sin(wd * t)); };
  }
  var E = {
    o2: function (t) { return 1 - (1 - t) * (1 - t); },
    o3: function (t) { return 1 - Math.pow(1 - t, 3); },
    i2: function (t) { return t * t; },
    i3: function (t) { return t * t * t; },
    io3: function (t) { return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2; },
    sp: spring(0.72, 12),     // 进场、移动：带一点回弹
    spb: spring(0.5, 13),     // 弹出的牌、截图：更有弹性
    sps: spring(0.86, 10.5)   // 大块面变形、元素追踪：几乎不回弹
  };
  function hash(a, b) { var n = (Math.imul(a | 0, 374761393) + Math.imul(b | 0, 668265263)) | 0; n = Math.imul(n ^ (n >>> 13), 1274126177); n ^= n >>> 16; return (n >>> 0) / 4294967295; }

  // ---------- DOM 小工具 ----------
  function mk(tag, cls, parent, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    if (parent) parent.appendChild(e);
    return e;
  }
  function at(e, x, y) { e.style.left = x + 'px'; e.style.top = y + 'px'; return e; }
  function rect(e, r) { e.style.left = r[0].toFixed(2) + 'px'; e.style.top = r[1].toFixed(2) + 'px'; e.style.width = r[2].toFixed(2) + 'px'; e.style.height = r[3].toFixed(2) + 'px'; }
  function lrect(a, b, t) { return [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t), lerp(a[3], b[3], t)]; }
  function tf(e, x, y, s, r, o, blur) {
    e.style.transform = 'translate(' + (x || 0).toFixed(2) + 'px,' + (y || 0).toFixed(2) + 'px) rotate(' + (r || 0).toFixed(3) + 'deg) scale(' + (s == null ? 1 : s).toFixed(4) + ')';
    e.style.opacity = clamp(o == null ? 1 : o).toFixed(3);
    var f = blur > 0.05 ? 'blur(' + blur.toFixed(2) + 'px)' : '';
    if (e.__f !== f) { e.style.filter = f; e.__f = f; }
  }
  function show(e, on) { var d = on ? '' : 'none'; if (e.__d !== d) { e.style.display = d; e.__d = d; } }
  // 通用进退场：pIn 进场进度、pOut 退场进度（0..1）。进场用弹性缓动（带回弹），退场加速离开。
  // 被元素追踪接管的元素，跳过对应的进场（__tin）或退场（__tout）。
  function anim(e, pIn, pOut, o) {
    o = o || {};
    if (e.__tin) pIn = 1;
    if (e.__tout) pOut = 0;
    var a = clamp(pIn), b = clamp(pOut || 0);
    var s = (o.ease || E.sp)(a), f = E.o2(clamp(a * 1.8)), q = E.i3(b);
    var dy = o.dy == null ? 40 : o.dy, dx = o.dx || 0;
    var x = (1 - s) * dx + q * (o.ox || 0);
    var y = (1 - s) * dy - q * (o.oy == null ? 28 : o.oy);
    var sc = lerp(o.s0 == null ? 1 : o.s0, 1, s) * lerp(1, o.s1 == null ? 1 : o.s1, q);
    tf(e, x, y, sc, (1 - s) * (o.r0 || 0), f * (1 - E.o2(b)), o.blur ? (1 - f) * o.blur + q * o.blur * 0.6 : 0);
  }
  function setSrc(img, url) {
    if (!url || img.__src === url) return;
    img.__src = url; img.src = url;
    pending.push(img.decode().catch(function () {}));
  }
  function fit(e, maxW, minFs) {
    var fs = parseFloat(getComputedStyle(e).fontSize), g = 0;
    while (e.offsetWidth > maxW + 0.5 && fs > minFs && g < 120) { fs -= 1; e.style.fontSize = fs + 'px'; g++; }
  }
  function fmt1(v) { if (v == null || isNaN(v)) return '—'; return (Math.round(v * 10) / 10).toFixed(1); }
  function pad2(n) { return (n < 10 ? '0' : '') + n; }
  function pad5(n) { var s = String(n); while (s.length < 5) s = '0' + s; return s; }
  function frameUrl(slot, idx) {
    if (!slot || !slot.count) return null;
    var i = Math.max(0, Math.min(slot.count - 1, idx | 0));
    return slot.url + pad5(i + 1) + '.jpg';
  }
  function join(a, b) { return [a, b].filter(function (x) { return x; }).join(' · '); }
  function M(role) { return plan.models[role]; }
  function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  var ROLE = { main: '主角', a: '对手 A', b: '对手 B' };

  // ---------- 文字动效 ----------
  // 逐字：每个字在遮罩里上浮、去模糊、轻微回正，弹性缓动
  function chars(parent, text, cls) {
    var wrap = mk('div', 'mask ' + (cls || ''), parent), arr = [];
    Array.from(text || '').forEach(function (c) { arr.push(mk('span', 'ch', wrap, c === ' ' ? '\u00a0' : c)); });
    return { el: wrap, chars: arr };
  }
  function charsIn(cs, u, a, step, dur) {
    cs.forEach(function (c, i) {
      var p = P(u, a + i * step, a + i * step + dur), s = E.sp(p), f = E.o2(clamp(p * 1.6));
      c.style.transform = 'translateY(' + ((1 - s) * 72).toFixed(2) + '%) rotate(' + ((1 - s) * 8).toFixed(2) + 'deg)';
      c.style.opacity = f.toFixed(3);
      var fl = f < 0.985 ? 'blur(' + ((1 - f) * 10).toFixed(2) + 'px)' : '';
      if (c.__f !== fl) { c.style.filter = fl; c.__f = fl; }
    });
  }
  // 英文小标签：先显示乱码，再从左到右逐个解码成正确的字母
  var GL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789#/+<>';
  function scr(e, text, p) {
    var n = text.length, out = '', fr = Math.floor(NOW * 30);
    for (var i = 0; i < n; i++) {
      var c = text[i], th = 0.25 + 0.75 * (i / Math.max(1, n - 1));
      if (c === ' ' || p >= th) out += c;
      else if (p > th - 0.5) out += GL[Math.floor(hash(i * 7 + 3, fr) * GL.length)];
      else out += '\u00a0';
    }
    if (e.__txt !== out) { e.textContent = out; e.__txt = out; }
  }
  // 数字滚轮：每一位数字像计数器一样滚到目标值，从右往左错落，弹性停住
  function odo(parent, text, cls) {
    var wrap = mk('span', 'odo ' + (cls || ''), parent), cols = [];
    Array.from(text).forEach(function (c) {
      if (/[0-9]/.test(c)) {
        var col = mk('span', 'odc', wrap), strip = mk('span', 'ods', col);
        for (var k = 0; k < 20; k++) mk('span', '', strip, String(k % 10));
        cols.push({ strip: strip, d: +c });
      } else mk('span', 'odp', wrap, c);
    });
    return { el: wrap, cols: cols };
  }
  function odoSet(o, p, stag) {
    var n = o.cols.length;
    o.cols.forEach(function (c, i) {
      var k = n - 1 - i, q = E.sp(clamp(p * (1 + stag * (n - 1)) - k * stag));
      c.strip.style.transform = 'translateY(' + (-(c.d + 10) * q).toFixed(3) + 'em)';
    });
  }
  // 终端打字机：› 提示符 + 逐字打出 + 闪烁光标；模型名高亮
  function tokens() {
    var list = [{ s: '主角', k: 'k1' }];
    ['main', 'a', 'b'].forEach(function (r) {
      var nm = String(M(r).name || '').trim(); if (!nm) return;
      var k = r === 'main' ? 'k1' : 'k2';
      list.push({ s: nm, k: k });
      var first = nm.split(/\s+/)[0];
      if (first && first !== nm && first.length >= 2) list.push({ s: first, k: k });
    });
    return list.sort(function (x, y) { return y.s.length - x.s.length; });
  }
  function marks(text, toks) {
    var cls = []; for (var i = 0; i < text.length; i++) cls.push('');
    toks.forEach(function (tk) {
      var i = 0;
      while ((i = text.indexOf(tk.s, i)) >= 0) {
        var free = true, j;
        for (j = i; j < i + tk.s.length; j++) if (cls[j]) { free = false; break; }
        if (free) for (j = i; j < i + tk.s.length; j++) cls[j] = tk.k;
        i += tk.s.length;
      }
    });
    return cls;
  }
  function typedHtml(text, cls, n) {
    var out = '', run = '', rk = null;
    for (var i = 0; i < n && i < text.length; i++) {
      var k = cls[i] || '';
      if (k !== rk) { if (run) out += rk ? '<b class="' + rk + '">' + esc(run) + '</b>' : esc(run); run = ''; rk = k; }
      run += text[i];
    }
    if (run) out += rk ? '<b class="' + rk + '">' + esc(run) + '</b>' : esc(run);
    return out;
  }
  function Typer(parent, cls) {
    var el = mk('div', 'tw ' + (cls || ''), parent);
    mk('span', 'pr', el, '›');
    var tx = mk('span', 'tx', el), cur = mk('span', 'cur', el);
    return { el: el, tx: tx, cur: cur, key: null };
  }
  function typerSet(ty, text, cls, n, cursorOn) {
    var k = n + '|' + text;
    if (ty.key !== k) { ty.tx.innerHTML = typedHtml(text, cls, n); ty.key = k; }
    var co = cursorOn ? '1' : '0';
    if (ty.cur.__o !== co) { ty.cur.style.opacity = co; ty.cur.__o = co; }
  }
  function typedN(u, start, len) { return Math.max(0, Math.min(len, Math.floor((u - start) * plan.typing.cps + 1e-6))); }
  function blink(u) { return Math.floor(u * 2.4) % 2 === 0; }

  // ---------- 小部件 ----------
  function tile(parent, role, text, sz) {
    var t = mk('div', 'tile ' + role, parent);
    t.style.width = sz + 'px'; t.style.height = sz + 'px';
    t.style.borderRadius = Math.round(sz * 0.24) + 'px';
    var n = Array.from(text || '').length;
    var k = n <= 1 ? 0.56 : n === 2 ? 0.44 : n === 3 ? 0.33 : 0.25;
    if (!text || !window.BrandMarks.mount(t, M(role))) {
      var lab = mk('span', 'tl', t, text || '');
      lab.style.fontSize = Math.round(sz * k) + 'px';
    }
    t.__sh = mk('i', 'sh', t);
    return t;
  }
  function sweep(t, p) {
    t.__sh.style.transform = 'translateX(' + ((p * 3.2 - 1.6) * 100).toFixed(1) + '%) skewX(-18deg)';
    t.__sh.style.opacity = (p > 0 && p < 1) ? '1' : '0';
  }
  // The lineup and its persistent opening logo share the same animation clock.
  function lineupFloat(u, duration, role) {
    var p = P(u, .32, 1.08), end = P(u, duration - .65, duration);
    var envelope = p * p * (3 - 2 * p) * (1 - end * end * (3 - 2 * end));
    var phase = u * 2 * Math.PI / [3.65, 3.2, 3.45][role] + [0, 1.4, 3.5][role];
    return { y: -[10, 7, 6][role] * Math.sin(phase) * envelope,
      tilt: [.95, .8, .7][role] * Math.sin(phase + .6) * envelope };
  }
  function labS(parent, text, cls) { var e = mk('div', (cls || 'lab-s') + ' zh nw', parent); mk('b', '', e); e.appendChild(document.createTextNode(text)); return e; }
  function weightRows(parent, weights, small) {
    return weights.map(function (w) {
      var r = mk('div', 'wrow' + (small ? ' sm' : ''), parent);
      mk('span', 'wn zh nw', r, w.name);
      var tr = mk('span', 'wt', r), bar = mk('i', '', tr);
      mk('span', 'wv num', r, w.w + '%');
      return { r: r, bar: bar, w: w.w };
    });
  }
  function glyph(kind) {
    var s = document.createElementNS(NS, 'svg');
    s.setAttribute('viewBox', '0 0 64 64');
    if (kind === 'thumb') s.innerHTML = '<path fill="#fff" d="M10 30h9v24h-9zM24 29l9-17c4 0 7 3 6 8l-2 7h13c4 0 6 3 5 7l-5 14c-1 3-3 4-6 4H24z"/>';
    else if (kind === 'coin') s.innerHTML = '<circle cx="32" cy="32" r="23" fill="none" stroke="#fff" stroke-width="6"/><text x="32" y="41" text-anchor="middle" font-family="SansSC" font-weight="900" font-size="25" fill="#fff">币</text>';
    else s.innerHTML = '<polygon fill="#fff" points="32,6 40,23 58,25 44,38 48,56 32,47 16,56 20,38 6,25 24,23"/>';
    return s;
  }
  // 换页退场进度：第 k 个元素稍晚一点，错落离开
  function XO(u, dur, k) { return P(u, dur - 0.42 + (k || 0) * 0.03, dur - 0.1 + (k || 0) * 0.03); }

  // ======================= 背景：浅灰底 + 两团慢慢漂动的蓝、橙光晕 =======================
  function Bg() {
    var el = mk('div', 'bg', root);
    var g1 = mk('div', 'glow g1', el), g2 = mk('div', 'glow g2', el), g3 = mk('div', 'glow g3', el);
    mk('div', 'dots', el);
    this.update = function (t) {
      tf(g1, Math.sin(t * 0.13) * 70, Math.cos(t * 0.11) * 45, 1 + 0.05 * Math.sin(t * 0.09), 0, 1);
      tf(g2, Math.cos(t * 0.12) * 80, Math.sin(t * 0.1) * 55, 1 + 0.06 * Math.cos(t * 0.08), 0, 1);
      tf(g3, Math.sin(t * 0.07 + 1) * 110, Math.cos(t * 0.09) * 40, 1, 0, 1);
    };
  }

  // ======================= 开场：片名 =======================
  function TitlePage() {
    var el = this.el = mk('div', 'page', root);
    this.kind = 'title';
    var sh = plan.show, m = M('main');
    var top = at(mk('div', 't-top nw', el, sh.name), 80, 56);
    var tl = tile(el, 'main', m.tile, 340); at(tl, 216, 318);
    var lab = at(labS(el, '本期主角', 't-lab'), 652, 298);
    var name = chars(el, m.name, 't-name'); at(name.el, 640, 336);
    var ep = at(mk('div', 't-ep nw', el, sh.name + ' · ' + sh.episode), 648, 602);
    var sub = at(mk('div', 't-sub nw', el, sh.subtitle || ''), 652, 688);
    var rule = at(mk('div', 't-rule', el), 652, 776); mk('i', '', rule); mk('u', '', rule);
    var acct = at(mk('div', 't-acct nw', el, sh.harness || sh.account || ''), 80, 1004);
    this.intro = { logo: tl, name: name.el };
    this.shareOut = { tileMain: tl, nameMain: name.el };
    this.fit = function () { fit(name.el, 1200, 110); fit(ep, 1180, 28); fit(sub, 1180, 20); };
    this.update = function (u, dur) {
      var p = P(u, 0, 0.9), pe = E.sp(p), fl = P(u, 0.7, 1.4) * (1 - P(u, dur - 1.0, dur - 0.45));
      tf(tl, lerp(-560, 0, pe), lerp(340, 0, pe) + Math.sin(u * 1.7) * 7 * fl, lerp(0.42, 1, E.spb(p)), lerp(-44, -8, pe) * (1 - P(u, dur - 1.0, dur - 0.45)) + Math.sin(u * 1.1) * 1.4 * fl, P(u, 0, 0.12));
      sweep(tl, P(u, 1.1, 1.85));
      anim(top, P(u, 0.1, 0.6), XO(u, dur, 0), { dy: 20 });
      anim(lab, P(u, 0.12, 0.6), XO(u, dur, 1), { dx: -30, dy: 0 });
      charsIn(name.chars, u, 0.16, 0.05, 0.6);
      anim(ep, P(u, 0.55, 1.1), XO(u, dur, 2), { dy: 30 });
      anim(sub, P(u, 0.68, 1.2), XO(u, dur, 3), { dy: 26 });
      var rp = E.sp(P(u, 0.62, 1.35)), ro = E.i3(XO(u, dur, 4));
      rule.style.transform = 'scaleX(' + Math.max(0, rp * (1 - ro)).toFixed(4) + ')';
      anim(acct, P(u, 1.0, 1.5), XO(u, dur, 5), { dy: 16 });
    };
  }

  // ======================= 本期对象 =======================
  function LineupPage() {
    var el = this.el = mk('div', 'page', root);
    this.kind = 'lineup';
    var hd = at(mk('div', 'l-hd nw', el), 80, 58); var hz = mk('span', '', hd, '本期对象'); var he = mk('em', '', hd, 'LINE-UP');
    var tM = tile(el, 'main', M('main').tile, 250); at(tM, 150, 244);
    var tA = tile(el, 'a', M('a').tile, 156); at(tA, 316, 560);
    var tB = tile(el, 'b', M('b').tile, 156); at(tB, 126, 716);
    var X = 562;
    var lab1 = at(labS(el, '主角'), X, 212);
    var mName = at(mk('div', 'l-main nw', el, M('main').name), X - 6, 246);
    var mSpec = at(mk('div', 'l-spec zh nw', el, join(M('main').vendor, M('main').spec)), X, 394);
    var bar = at(mk('div', 'l-bar', el), X, 466); mk('i', '', bar);
    var lab2 = at(labS(el, '对比'), X, 526);
    var aName = at(mk('div', 'l-opp nw', el, M('a').name), X - 4, 560);
    var aSpec = at(mk('div', 'l-spec2 zh nw', el, join(M('a').vendor, M('a').spec)), X, 648);
    var bName = at(mk('div', 'l-opp nw', el, M('b').name), X - 4, 708);
    var bSpec = at(mk('div', 'l-spec2 zh nw', el, join(M('b').vendor, M('b').spec)), X, 796);
    var tag = at(mk('div', 'l-tag zh nw', el), X, 878);
    var tg1 = mk('span', 'tg1', tag, plan.questions.length + ' 道同题'), tg2 = mk('span', 'tg2', tag, ' · 逐题对照 · 六维雷达');
    this.intro = { logo: tM, name: mName };
    this.shareIn = { tileMain: tM, nameMain: mName };
    this.shareOut = { count: tg1 };
    this.fit = function () { fit(mName, 1260, 60); fit(aName, 1260, 36); fit(bName, 1260, 36); fit(mSpec, 1260, 18); fit(aSpec, 1260, 16); fit(bSpec, 1260, 16); };
    this.update = function (u, dur) {
      function pop(t, a, r0, k) {
        if (plan.show.smoothIntro) {
          var inc = P(u, a, a + .65), out = XO(u, dur, k), ease = inc * inc * (3 - 2 * inc);
          var drift = lineupFloat(u, dur, k);
          tf(t, 0, (1 - ease) * 27 - E.i3(out) * 40 + drift.y, .93 + .07 * ease, r0 * ease + drift.tilt, ease * (1 - E.o2(out)));
          return;
        }
        var p = P(u, a, a + 0.7), s = E.spb(p), q = E.i3(XO(u, dur, k)); if (t.__tin) { s = 1; p = 1; } tf(t, 0, (1 - s) * 90 - q * 40, lerp(0.3, 1, s) * (1 - 0.3 * q), r0 - (1 - s) * 24, Math.min(1, p * 6) * (1 - E.o2(XO(u, dur, k)))); }
      pop(tM, -0.1, -6, 0); pop(tA, 0.2, 5, 1); pop(tB, 0.36, -4, 2);
      sweep(tM, P(u, 1.3, 2.0));
      anim(hz, P(u, -0.2, 0.3), XO(u, dur, 0), { dy: 20 });
      anim(he, P(u, -0.1, 0.4), XO(u, dur, 0), { dy: 10 }); scr(he, 'LINE-UP', P(u, -0.1, 0.7));
      anim(lab1, P(u, -0.1, 0.4), XO(u, dur, 1), { dx: -24, dy: 0 });
      anim(mName, P(u, -0.15, 0.4), XO(u, dur, 1), { dy: 50 });
      anim(mSpec, P(u, 0.1, 0.6), XO(u, dur, 2), { dy: 24 });
      var bp = E.sp(P(u, 0.25, 1.0)), bo = E.i3(XO(u, dur, 2));
      bar.style.transform = 'scaleX(' + Math.max(0, bp * (1 - bo)).toFixed(4) + ')';
      anim(lab2, P(u, 0.4, 0.9), XO(u, dur, 3), { dx: -24, dy: 0 });
      anim(aName, P(u, 0.48, 1.0), XO(u, dur, 3), { dy: 40 }); anim(aSpec, P(u, 0.56, 1.06), XO(u, dur, 4), { dy: 20 });
      anim(bName, P(u, 0.66, 1.16), XO(u, dur, 4), { dy: 40 }); anim(bSpec, P(u, 0.74, 1.24), XO(u, dur, 5), { dy: 20 });
      anim(tg1, P(u, 1.0, 1.5), 0, { dy: 24 }); anim(tg2, P(u, 1.1, 1.6), XO(u, dur, 5), { dy: 24 });
    };
  }

  // ======================= 题目总览 =======================
  function OverviewPage() {
    var el = this.el = mk('div', 'page', root);
    this.kind = 'overview';
    var qs = plan.questions, n = qs.length;
    var big = at(mk('div', 'o-big nw', el), 80, 120); mk('b', '', big, String(n)); big.appendChild(document.createTextNode('道同题'));
    var sub = at(mk('div', 'o-sub nw', el, '每道题：主角单独展示 → 依次和两个对手同屏对照 → 本题得分'), 86, 338);
    var rows = qs.map(function (q, i) {
      var r = at(mk('div', 'o-row nw', el), 86, 420 + i * 96);
      return { el: r, no: mk('span', 'o-no', r, pad2(q.no)), t: mk('span', 'o-t', r, q.title), n: mk('span', 'o-n', r, q.name), m: mk('span', 'pill line o-m', r, q.module.name) };
    });
    var stage = mk('div', 'o-stage', el);
    var cards = qs.map(function (q) { var c = mk('div', 'win o-card', stage); setSrc(mk('img', '', c), q.stills.overview); return c; });
    this.shareIn = { count: big };
    if (rows[0]) this.shareOut = { qno: rows[0].no, qtitle: rows[0].t, qname: rows[0].n, qmod: rows[0].m };
    this.fit = function () { rows.forEach(function (r) { fit(r.el, 900, 20); }); };
    this.update = function (u, dur) {
      anim(big, P(u, -0.3, 0.3), XO(u, dur, 0), { dy: 50 });
      anim(sub, P(u, 0.05, 0.55), XO(u, dur, 1), { dy: 20 });
      rows.forEach(function (r, i) {
        var pi = P(u, 0.2 + i * 0.1, 0.75 + i * 0.1);
        if (i === 0) [r.no, r.t, r.n, r.m].forEach(function (e, k) { anim(e, P(u, 0.2 + k * 0.04, 0.75 + k * 0.04), 0, { dx: -30, dy: 0 }); });
        else anim(r.el, pi, XO(u, dur, 1 + i), { dx: -30, dy: 0 });
      });
      cards.forEach(function (c, i) {
        var p = E.sp(P(u, 0.3 + i * 0.11, 1.0 + i * 0.11)), q = E.i3(XO(u, dur, i));
        var x = 930 + i * 78, y = 262 + i * 46, z = -i * 150;
        c.style.transform = 'translate3d(' + (x + (1 - p) * 1000 + q * 900).toFixed(1) + 'px,' + y + 'px,' + z + 'px) rotateY(-20deg)';
        c.style.opacity = (Math.min(1, P(u, 0.3 + i * 0.11, 0.6 + i * 0.11) * 1.5) * (1 - q)).toFixed(3);
      });
    };
  }

  // ======================= 每道题 =======================
  function QuestionPage(q) {
    var el = this.el = mk('div', 'page', root);
    this.kind = 'q'; this.q = q;
    var fps = plan.fps, beat = plan.beat, T = q.ph, nq = plan.questions.length, TY = plan.typing;
    var R_CB = [1110, 196, 760, 428], R_CA = [1056, 248, 760, 428], R_CARD = [1000, 300, 760, 428];
    var R_MAIN = [40, 116, 1392, 783], R_L = [20, 150, 934, 700], R_R = [966, 150, 934, 700];
    if (q.wideCompare) { R_L = [20, 202, 934, 525.375]; R_R = [966, 202, 934, 525.375]; }
    if (q.slots.lead) R_MAIN = [240, 106, 1440, 810];
    var SR = [[1456, 116, 424, 238], [1456, 366, 424, 238], [1456, 616, 424, 238]];

    // 题目页
    var num = at(mk('div', 'q-num nw', el), 68, 86); var numO = odo(num, pad2(q.no), '');
    var modl = at(mk('div', 'q-mod nw', el), 86, 350);
    var m1 = mk('span', 'm1', modl, q.module.name); var mSep = mk('span', 'm2', modl, '  ·  '); var m2 = mk('span', 'm2', modl, q.module.en);
    var ttl = chars(el, q.title, 'q-title'); at(ttl.el, 76, 392);
    var nm = at(mk('div', 'q-name nw', el, q.name), 84, 534);
    var brief = at(mk('div', 'q-brief', el, q.brief), 86, 612);
    var wbox = at(mk('div', 'q-w', el), 86, 744);
    var wrows = weightRows(wbox, q.weights, false);
    var cardB = mk('div', 'win', el), cardA = mk('div', 'win', el);
    setSrc(mk('img', '', cardB), q.stills.cardB); setSrc(mk('img', '', cardA), q.stills.cardA);
    rect(cardB, R_CB); rect(cardA, R_CA);

    // 主角单独展示：右栏截图 + 考察维度
    var side = SR.map(function (r, k) { var w = mk('div', 'win', el); setSrc(mk('img', '', w), q.stills.side[k]); return w; });
    var sd = at(mk('div', 'sd', el), 1456, 872); var sdT = mk('div', 'sd-t zh nw', sd, '考察维度');
    var sdRows = weightRows(mk('div', 'sd-g', sd), q.weights, true);

    // 作品窗口
    var mainWin = mk('div', 'win', el), imMain = mk('img', '', mainWin);
    var oppA = mk('div', 'win', el), imA = mk('img', '', oppA); rect(oppA, R_R);
    var oppB = mk('div', 'win', el), imB = mk('img', '', oppB); rect(oppB, R_R);
    var fo = q.focus || {};
    [[imMain, fo.main], [imA, fo.a], [imB, fo.b]].forEach(function (p) { p[0].style.objectPosition = ((p[1] == null ? 0.5 : p[1]) * 100).toFixed(1) + '% 50%'; });

    // 头部与标签
    var hd = at(mk('div', 'hd nw', el), 40, 44);
    var hsq = mk('b', '', hd), hm = mk('span', 'hm', hd, q.module.name), hsep = mk('span', 'hsep', hd, ' · '), hn = mk('span', 'hn', hd, q.name);
    var qidx = mk('div', 'qidx nw', el, pad2(q.no) + ' / ' + pad2(nq));
    var idb = at(mk('div', 'idb nw', el), 40, 920);
    var idTile = tile(idb, 'main', M('main').tile, 84);
    var idw = mk('div', '', idb); var idName = mk('div', 'nm', idw, M('main').name); var idVd = mk('div', 'vd zh', idw, join(M('main').vendor, '主角作品 · 演示录屏'));
    function labRow(role, pillKind, x) { var e = at(mk('div', 'lab nw', el), x, q.wideCompare ? 754 : 868); return { el: e, t: tile(e, role, M(role).tile, 54), n: mk('span', 'nm', e, M(role).name), p: mk('span', 'pill ' + pillKind, e, ROLE[role]) }; }
    var labL = labRow('main', 'acc', 24), labA = labRow('a', 'acc2', 970), labB = labRow('b', 'line', 970);
    var ctag = mk('div', 'ctag nw', el); var ctF = mk('span', 'cf', ctag, q.compareFocus ? q.compareFocus + '  ·  ' : '同题对照 ');
    var ctN = mk('span', 'odc cn', ctag), ctS = mk('span', 'ods', ctN); for (var k = 0; k < 10; k++) mk('span', '', ctS, String(k));
    var ctE = mk('span', 'cs', ctag, ' / 2');
    var tw = Typer(el, 'com'), TK = tokens();
    var cA = q.comments.a || '', cB = q.comments.b || '', kA = marks(cA, TK), kB = marks(cB, TK), wA = 0, wB = 0;

    // 本题得分
    var sLbl = at(mk('div', 's-lbl nw', el), 80, 184); var sl1 = mk('span', 'sl1', sLbl, '本题得分'); var sl2 = mk('em', '', sLbl, 'SCORE');
    var sNum = at(mk('div', 's-num nw', el), 64, 250); var sO = odo(sNum, fmt1(q.totals.main), 's-n'); var sSuf = mk('span', 's-suf', sNum, '/ 10');
    var sWho = at(mk('div', 's-who nw', el), 84, 556); mk('span', 'nm', sWho, M('main').name);
    mk('span', 'pill ' + (q.ranks.main === 1 ? 'acc' : 'ink'), sWho, q.totals.main == null ? '待评分' : '本题第 ' + q.ranks.main);
    var sBest = at(mk('div', 's-best zh', el), 84, 630);
    if (q.best) { sBest.appendChild(document.createTextNode('强项')); mk('b', 'up', sBest, q.best.name + ' ' + fmt1(q.best.v)); }
    if (q.worst && (!q.best || q.worst.id !== q.best.id)) { sBest.appendChild(document.createElement('br')); sBest.appendChild(document.createTextNode('短板')); mk('b', '', sBest, q.worst.name + ' ' + fmt1(q.worst.v)); }
    var rows = q.order.map(function (role, i) {
      var r = at(mk('div', 'srow r-' + role + (i === 0 && q.totals[role] != null ? ' top' : ''), el), 880, 190 + i * 206);
      var bgc = mk('div', 'sbg', r);
      var t = tile(r, role, M(role).tile, 92); at(t, 30, 45);
      var rk = at(mk('div', 'rk', r, q.totals[role] == null ? '待评分' : 'NO.' + (i + 1)), 144, 30);
      var nmEl = at(mk('div', 'nm nw', r, M(role).name), 144, 58);
      var vd = at(mk('div', 'vd zh nw', r, join(M(role).vendor, ROLE[role])), 146, 108);
      var tr = mk('div', 'tr', r); rect(tr, [146, 146, 520, 14]); var bar = mk('i', '', tr);
      var tot = at(mk('div', 'tot', r, fmt1(q.totals[role])), 710, 42);
      return { role: role, el: r, bgc: bgc, t: t, rk: rk, nm: nmEl, vd: vd, tr: tr, bar: bar, tot: tot, v: q.totals[role] || 0 };
    });
    var byRole = {}; rows.forEach(function (r) { byRole[r.role] = r; });

    this.shareIn = { qno: num, qtitle: ttl.el, qname: nm, qmod: m1 };
    this.shareOut = { tile_main: byRole.main.t, name_main: byRole.main.nm, tile_a: byRole.a.t, name_a: byRole.a.nm, tile_b: byRole.b.t, name_b: byRole.b.nm };
    // 页内的元素追踪：题名滑进顶部标题栏；单独展示的主角牌和名字滑到对比页的主角标签
    this.innerLinks = function (S) {
      return [
        [nm, hn, S + T.T1 - 0.3, S + T.T1 + 0.45],
        [m1, hm, S + T.T1 - 0.3, S + T.T1 + 0.45],
        [idTile, labL.t, S + T.T2 - 0.3, S + T.T2 + 0.45, true],
        [idName, labL.n, S + T.T2 - 0.3, S + T.T2 + 0.45]
      ];
    };

    this.fit = function () {
      fit(ttl.el, 1000, 60); fit(nm, 860, 28); fit(hd, 1500, 26);
      at(qidx, 1880 - qidx.offsetWidth, 50);
      at(ctag, 1900 - ctag.offsetWidth, 56);
      fit(labL.el, 880, 10); fit(labA.el, 880, 10); fit(labB.el, 880, 10);
      // 打字机字幕：先用完整文字量出两条点评的宽度，字太多就缩小字号
      tw.tx.innerHTML = typedHtml(cA, kA, cA.length); var w1 = tw.el.offsetWidth;
      tw.tx.innerHTML = typedHtml(cB, kB, cB.length); var w2 = tw.el.offsetWidth;
      var fs = parseFloat(getComputedStyle(tw.el).fontSize), g = 0;
      while (Math.max(w1, w2) > 1740 && fs > 20 && g < 40) {
        fs -= 1; tw.el.style.fontSize = fs + 'px'; g++;
        tw.tx.innerHTML = typedHtml(cA, kA, cA.length); w1 = tw.el.offsetWidth;
        tw.tx.innerHTML = typedHtml(cB, kB, cB.length); w2 = tw.el.offsetWidth;
      }
      wA = w1; wB = w2; tw.tx.innerHTML = ''; tw.key = null;
      at(tw.el, 0, q.wideCompare ? 887 : 950);
    };

    this.update = function (u, dur) {
      var T1 = T.T1, T2 = T.T2, T3 = T.T3, T4 = T.T4;
      var NOWu = u;

      // ---- 题目页（0 → T1）
      var onT = u < T1 + 0.5;
      [num, modl, ttl.el, nm, brief, wbox, cardA, cardB].forEach(function (e) { show(e, onT); });
      if (q.slots.lead) { show(cardA, false); show(cardB, false); }
      if (onT) {
        var o1 = function (k) { return P(u, T1 - 0.42 + k * 0.03, T1 - 0.08 + k * 0.03); };
        anim(num, P(u, -0.1, 0.5), o1(0), { dy: 60 });
        odoSet(numO, num.__tin ? 1 : P(u, -0.05, 0.85), 0.18);
        anim(m1, P(u, 0.0, 0.5), o1(1), { dx: -20, dy: 0 });
        anim(mSep, P(u, 0.05, 0.55), o1(1), { dy: 0 }); anim(m2, P(u, 0.05, 0.55), o1(1), { dy: 0 }); scr(m2, q.module.en, P(u, 0.05, 0.75));
        if (ttl.el.__tin) charsIn(ttl.chars, 9, 0, 0, 1); else charsIn(ttl.chars, u, -0.05, 0.06, 0.6);
        anim(ttl.el, 1, o1(2), { oy: 40 });
        anim(nm, P(u, 0.05, 0.55), o1(3), { dy: 40 });
        anim(brief, P(u, 0.15, 0.65), o1(4), { dy: 30 });
        anim(wbox, P(u, 0.2, 0.7), o1(5), { dy: 30 });
        wrows.forEach(function (w, i) { var a = 0.3 + i * 0.08; w.bar.style.width = (E.sp(P(u, a, a + 0.7)) * w.w).toFixed(2) + '%'; });
        var cout = E.i3(P(u, T1 - 0.4, T1 + 0.02));
        var pb = E.sp(P(u, 0.0, 0.8)), pa = E.sp(P(u, 0.08, 0.88));
        tf(cardB, (1 - pb) * 900 + cout * 900, 0, 1, 6 + (1 - pb) * 10, Math.min(1, P(u, 0.0, 0.25) * 1.2) * (1 - cout));
        tf(cardA, (1 - pa) * 900 + cout * 900, 0, 1, 2.5 + (1 - pa) * 10, Math.min(1, P(u, 0.08, 0.33) * 1.2) * (1 - cout));
      }

      // ---- 主窗口：卡片 → 大窗 → 左半屏 → 收起（弹性形变）
      var pm = E.sp(P(u, 0.16, 0.96));
      var m1p = E.sps(P(u, T1 - 0.34, T1 + 0.5)), m2p = E.sps(P(u, T2 - 0.3, T2 + 0.5)), m3p = E.i3(P(u, T4 - 0.34, T4 + 0.04));
      var onMain = u < T4 + 0.1;
      show(mainWin, onMain);
      if (onMain) {
        rect(mainWin, lrect(lrect(R_CARD, R_MAIN, m1p), R_L, m2p));
        tf(mainWin, (1 - pm) * 900, -60 * m3p, 1 - 0.1 * m3p, lerp(-3, 0, m1p) + (1 - pm) * 10, Math.min(1, P(u, 0.16, 0.42) * 1.2) * (1 - m3p));
        var url;
        if (u < T1) url = q.slots.lead ? frameUrl(q.slots.lead, Math.floor(Math.max(0, u) * fps + 1e-4)) : q.stills.cardMain;
        else if (u < T2) url = frameUrl(q.slots.mainSingle, Math.floor((u - T1) * fps + 1e-4));
        else url = frameUrl(q.slots.mainCmp, Math.floor((u - T2) * fps + 1e-4));
        setSrc(imMain, url);
      }

      // ---- 顶部标题栏（T1 起，换页时退场）：题名、模块名由元素追踪带进来
      show(hd, u > T1 - 0.4);
      if (u > T1 - 0.4) {
        anim(hsq, P(u, T1 - 0.05, T1 + 0.4), XO(u, dur, 0), { dx: -24, dy: 0, s0: 0.2, ease: E.spb });
        anim(hm, P(u, T1, T1 + 0.4), XO(u, dur, 0), { dy: 10 });
        anim(hsep, P(u, T1 + 0.1, T1 + 0.5), XO(u, dur, 0), { dy: 10 });
        anim(hn, P(u, T1, T1 + 0.4), XO(u, dur, 1), { dy: 10 });
      }

      // ---- 主角单独展示（T1 → T2）
      var onS = u > T1 - 0.6 && u < T2 + 0.5;
      show(qidx, onS); if (onS) anim(qidx, P(u, T1 + 0.1, T1 + 0.6), P(u, T2 - 0.34, T2 - 0.04), { dy: 16 });
      // 三张截图从右边快速滑进右栏，间隔 0.16 秒，1 秒内全部到位
      side.forEach(function (w, k) {
        var ta = T1 + 0.12 + k * 0.16, on = onS && u > ta - 0.02;
        show(w, on && !q.slots.lead); if (!on || q.slots.lead) return;
        var p = P(u, ta, ta + 0.55), s = E.sp(p), so = E.i3(P(u, T2 - 0.38 + k * 0.04, T2 + 0.02 + k * 0.04));
        rect(w, SR[k]);
        tf(w, (1 - s) * 180 + so * 640, 0, lerp(0.86, 1, E.spb(p)), (1 - s) * 3, Math.min(1, p * 5) * (1 - so));
      });
      show(sd, onS && u > T1 && !q.slots.lead);
      if (onS && u > T1) {
        anim(sd, P(u, T1 + 0.45, T1 + 0.95), P(u, T2 - 0.36, T2 - 0.04), { dy: 20 });
        sdRows.forEach(function (w, i) { var a = T1 + 0.55 + i * 0.06; w.bar.style.width = (E.sp(P(u, a, a + 0.7)) * w.w).toFixed(2) + '%'; });
      }
      show(idb, onS);
      if (onS) {
        anim(idTile, P(u, T1 + 0.1, T1 + 0.7), 0, { dy: 30, s0: 0.4, ease: E.spb });
        anim(idName, P(u, T1 + 0.18, T1 + 0.7), 0, { dy: 26 });
        anim(idVd, P(u, T1 + 0.26, T1 + 0.76), P(u, T2 - 0.34, T2 - 0.04), { dy: 20 });
      }

      // ---- 同题对照（T2 → T4）：左边主角，右边先对手 A 再对手 B
      var inCmp = u > T2 - 0.4 && u < T4 + 0.2;
      var lOut = P(u, T4 - 0.36, T4 - 0.04);
      var aIn = E.sps(P(u, T2 - 0.16, T2 + 0.55)), aOut = E.i3(P(u, T3 - 0.32, T3 + 0.04));
      var onA = inCmp && u > T2 - 0.2 && u < T3 + 0.06;
      show(oppA, onA);
      if (onA) { tf(oppA, (1 - aIn) * 1000, aOut * 160, 1 - 0.08 * aOut, 0, Math.min(1, P(u, T2 - 0.16, T2 + 0.1) * 1.5) * (1 - aOut)); setSrc(imA, frameUrl(q.slots.aCmp, Math.floor(Math.max(0, u - T2) * fps + 1e-4))); }
      var bIn = E.sps(P(u, T3 - 0.08, T3 + 0.6));
      var onB = inCmp && u > T3 - 0.1;
      show(oppB, onB);
      if (onB) { tf(oppB, (1 - bIn) * 1000, -60 * m3p, 1 - 0.1 * m3p, 0, Math.min(1, P(u, T3 - 0.08, T3 + 0.16) * 1.5) * (1 - m3p)); setSrc(imB, frameUrl(q.slots.bCmp, Math.floor(Math.max(0, u - T3) * fps + 1e-4))); }
      show(labL.el, inCmp);
      if (inCmp) { anim(labL.t, P(u, T2 + 0.1, T2 + 0.6), lOut, { s0: 0.4, ease: E.spb }); anim(labL.n, P(u, T2 + 0.14, T2 + 0.6), lOut, { dy: 20 }); anim(labL.p, P(u, T2 + 0.3, T2 + 0.8), lOut, { s0: 0.3, dy: 0, ease: E.spb }); }
      var onLA = inCmp && u < T3 + 0.06; show(labA.el, onLA);
      if (onLA) { var ao = P(u, T3 - 0.3, T3 - 0.02); anim(labA.t, P(u, T2 + 0.16, T2 + 0.7), ao, { s0: 0.4, ease: E.spb }); anim(labA.n, P(u, T2 + 0.22, T2 + 0.72), ao, { dy: 20 }); anim(labA.p, P(u, T2 + 0.36, T2 + 0.86), ao, { s0: 0.3, dy: 0, ease: E.spb }); }
      var onLB = inCmp && u > T3 - 0.1; show(labB.el, onLB);
      if (onLB) { anim(labB.t, P(u, T3 + 0.2, T3 + 0.7), lOut, { s0: 0.4, ease: E.spb }); anim(labB.n, P(u, T3 + 0.26, T3 + 0.76), lOut, { dy: 20 }); anim(labB.p, P(u, T3 + 0.4, T3 + 0.9), lOut, { s0: 0.3, dy: 0, ease: E.spb }); }
      show(ctag, inCmp);
      if (inCmp) {
        anim(ctag, P(u, T2 + 0.1, T2 + 0.6), lOut, { dy: 16 });
        var cn = 1 + E.sp(P(u, T3 - 0.05, T3 + 0.55));
        ctS.style.transform = 'translateY(' + (-cn).toFixed(3) + 'em)';
      }
      // 打字机字幕：打出 A 的点评 → T3 前删掉 → 打出 B 的点评
      var onTw = inCmp && u > T2 + 0.3;
      show(tw.el, onTw);
      if (onTw) {
        var wNow = lerp(wA, wB, E.sps(P(u, T3 - 0.05, T3 + 0.4)));
        tw.el.style.width = wNow.toFixed(1) + 'px'; tw.el.style.left = ((W - wNow) / 2).toFixed(1) + 'px';
        var pIn = P(u, T2 + 0.36, T2 + 0.78), sIn = E.spb(pIn), q2 = E.i3(lOut);
        tw.el.style.transform = 'translateY(' + ((1 - E.sp(pIn)) * 30 + q2 * 30).toFixed(2) + 'px) scaleX(' + lerp(0.4, 1, sIn).toFixed(4) + ')';
        tw.el.style.opacity = (Math.min(1, pIn * 3) * (1 - E.o2(lOut))).toFixed(3);
        var tA0 = T2 + TY.a, tB0 = T3 + TY.b;
        if (u < T3 - TY.erase) { var nA = typedN(u, tA0, cA.length); typerSet(tw, cA, kA, nA, nA < cA.length && u > tA0 ? true : blink(u)); }
        else if (u < T3) { var nE = Math.round(cA.length * (1 - P(u, T3 - TY.erase, T3 - 0.02))); typerSet(tw, cA, kA, nE, true); }
        else { var nB = typedN(u, tB0, cB.length); typerSet(tw, cB, kB, nB, nB < cB.length && u > tB0 ? true : blink(u)); }
      }

      // ---- 本题得分（T4 → 换页）
      var inScore = u > T4 - 0.3;
      [sLbl, sNum, sWho, sBest].forEach(function (e) { show(e, inScore); });
      rows.forEach(function (r) { show(r.el, inScore); });
      if (inScore) {
        anim(sl1, P(u, T4 - 0.12, T4 + 0.38), XO(u, dur, 0), { dy: 24 });
        anim(sl2, P(u, T4 - 0.05, T4 + 0.4), XO(u, dur, 0), { dy: 10 }); scr(sl2, 'SCORE', P(u, T4, T4 + 0.7));
        anim(sNum, P(u, T4 - 0.1, T4 + 0.35), XO(u, dur, 1), { dy: 40 });
        odoSet(sO, P(u, T4 - 0.02, T4 + 1.15), 0.22);
        anim(sWho, P(u, T4 + 0.42, T4 + 0.92), XO(u, dur, 2), { dy: 24 });
        anim(sBest, P(u, T4 + 0.52, T4 + 1.02), XO(u, dur, 3), { dy: 24 });
        rows.forEach(function (r, i) {
          var a = T4 + 0.02 + i * 0.12, p = P(u, a, a + 0.65), s = E.sp(p), xo = XO(u, dur, 1 + i), q3 = E.i3(xo);
          tf(r.bgc, (1 - s) * 180 + q3 * 120, 0, 1, 0, Math.min(1, p * 4) * (1 - E.o2(xo)));
          [r.rk, r.vd, r.tr, r.tot].forEach(function (e, k) { anim(e, P(u, a + 0.08 + k * 0.03, a + 0.6 + k * 0.03), xo, { dx: 60, dy: 0, oy: 0, ox: 80 }); });
          anim(r.t, P(u, a + 0.04, a + 0.6), xo, { s0: 0.4, ease: E.spb, oy: 0, ox: 80 });
          anim(r.nm, P(u, a + 0.06, a + 0.6), xo, { dx: 60, dy: 0, oy: 0, ox: 80 });
          var c = E.o3(P(u, a + 0.12, a + 1.0));
          r.bar.style.width = (E.sp(P(u, a + 0.12, a + 1.0)) * r.v * 10).toFixed(2) + '%';
          r.tot.textContent = q.totals[r.role] == null ? '—' : fmt1(r.v * c);
        });
      }
    };
  }

  // ======================= 六维雷达 =======================
  function RadarPage() {
    var el = this.el = mk('div', 'page', root);
    this.kind = 'radar';
    var rd = plan.radar, dims = rd.dims, n = dims.length, beat = plan.beat, bar = plan.bar, TY = plan.typing;
    var lo = rd.floor || 0, span = 10 - lo;
    function rr(v) { return clamp(((v || 0) - lo) / span); }
    var ttl = chars(el, '六维对照', 'r-title'); at(ttl.el, 80, 48);
    var sub = at(mk('div', 'r-sub nw', el, plan.questions.length + ' 道题 · 各维度取平均 · ' + (lo > 0 ? '中心 ' + lo + ' 分，' : '') + '满分 10'), 84, 140);
    var CX = 690, CY = 594, RR = 318;
    var svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 1920 1080'); svg.setAttribute('width', '1920'); svg.setAttribute('height', '1080');
    el.appendChild(svg);
    function sv(tag, attrs) { var e = document.createElementNS(NS, tag); for (var k in attrs) e.setAttribute(k, attrs[k]); svg.appendChild(e); return e; }
    function ang(i) { return -Math.PI / 2 + i * 2 * Math.PI / n; }
    function pt(i, r) { return [CX + Math.cos(ang(i)) * r, CY + Math.sin(ang(i)) * r]; }
    function pts(fn) { var a = []; for (var i = 0; i < n; i++) { var p = fn(i); a.push(p[0].toFixed(1) + ',' + p[1].toFixed(1)); } return a.join(' '); }
    var cs = getComputedStyle(document.documentElement);
    var acc = (cs.getPropertyValue('--acc') || '#2F5BFF').trim(), acc2 = (cs.getPropertyValue('--acc2') || '#FF7A3D').trim();
    var rings = []; for (var k = 1; k <= 5; k++) rings.push(sv('polygon', { fill: k === 5 ? 'rgba(255,255,255,0.7)' : 'none', stroke: '#C9CED6', 'stroke-width': k === 5 ? 2 : 1.4 }));
    var axes = []; for (var i = 0; i < n; i++) axes.push(sv('line', { stroke: '#C9CED6', 'stroke-width': 1.4 }));
    var pB = sv('polygon', { fill: 'rgba(138,146,158,0.12)', stroke: '#8A929E', 'stroke-width': 3, 'stroke-linejoin': 'round' });
    var pA = sv('polygon', { fill: acc2, 'fill-opacity': 0.1, stroke: acc2, 'stroke-width': 3.5, 'stroke-dasharray': '12 9', 'stroke-linejoin': 'round' });
    var pM = sv('polygon', { fill: acc, 'fill-opacity': 0.16, stroke: acc, 'stroke-width': 5, 'stroke-linejoin': 'round' });
    var past = plan.summary && plan.summary.previousDeepSeek;
    var historyColor = '#30566D';
    var historical = past && dims.every(function(d) { return Number.isFinite(past.scores[d.id]); });
    var pastValues = historical ? dims.map(function(d) { return past.scores[d.id]; }) : [];
    var pastLine = historical ? sv('polygon', { fill:'none', stroke:historyColor, 'stroke-width':3,
      'stroke-linejoin':'round', 'stroke-linecap':'round', 'stroke-dasharray':'4 7' }) : null;
    var dots = []; for (i = 0; i < n; i++) dots.push(sv('circle', { r: 8, fill: acc, stroke: '#fff', 'stroke-width': 3 }));
    var ticks = []; for (var tk = 1; tk <= 5; tk++) { var tv = lo + span * tk / 5; ticks.push(at(mk('div', 'r-tick num nw', el, (Math.round(tv * 10) / 10).toString()), CX + 10, CY - RR * tk / 5 - 22)); }
    var labs = dims.map(function (d, i) {
      var L = mk('div', 'r-lab', el);
      mk('div', 'r-ln nw', L, d.name); var le = mk('div', 'r-le nw', L, d.en);
      L.__v = mk('div', 'r-lv nw', L, fmt1(rd.values.main[i])); L.__e = le; L.__en = d.en;
      return L;
    });
    // 右侧图例：牌子和名字由上一页的得分排行滑过来
    var X = 1250;
    var legs = ['main', 'a', 'b'].map(function (role, i) {
      var r = at(mk('div', 'lg', el), X, 222 + i * 116);
      var t = tile(r, role, M(role).tile, 70);
      var who = mk('div', 'who', r); var nmEl = mk('div', 'nm nw', who, M(role).name);
      var line = mk('div', 'vd nw', who); var ls = document.createElementNS(NS, 'svg'); ls.setAttribute('viewBox', '0 0 54 12');
      ls.innerHTML = role === 'main' ? '<line x1="2" y1="6" x2="52" y2="6" stroke="' + acc + '" stroke-width="5" stroke-linecap="round"/>' : role === 'a' ? '<line x1="2" y1="6" x2="52" y2="6" stroke="' + acc2 + '" stroke-width="4" stroke-dasharray="9 6"/>' : '<line x1="2" y1="6" x2="52" y2="6" stroke="#8A929E" stroke-width="3"/>';
      line.appendChild(ls); line.appendChild(document.createTextNode(' ' + ROLE[role]));
      var av = mk('div', 'av', r); var avb = mk('b', 'num', av, fmt1(rd.avg[role])); mk('span', '', av, plan.questions.length + ' 题均分');
      return { el: r, t: t, nm: nmEl, line: line, av: av, v: avb, val: rd.avg[role] };
    });
    var pastKey;
    if (historical) {
      pastKey = at(mk('div','zh nw',el), X, 572);
      pastKey.style.cssText += ';font-size:25px;font-weight:700;color:'+historyColor;
      var rule = mk('span','',pastKey);
      rule.style.cssText='display:inline-block;width:49px;border-top:4px dotted currentColor;vertical-align:middle;margin-right:13px';
      pastKey.appendChild(document.createTextNode(past.label));
      var note = mk('span','',pastKey,'  ·  '+past.source);
      note.style.cssText='font-size:19px;font-weight:500';
    }
    var sw = at(mk('div', 'r-sw', el), X, historical ? 644 : 590);
    if (rd.best) { var c1 = mk('div', '', sw); mk('span', '', c1, M('main').name + ' 最强'); var b1 = mk('b', 'nw', c1, rd.best.name); mk('em', '', b1, fmt1(rd.best.v)); }
    if (rd.worst) { var c2 = mk('div', 'lo', sw); mk('span', '', c2, '还差一口气'); var b2 = mk('b', 'nw', c2, rd.worst.name); mk('em', '', b2, fmt1(rd.worst.v)); }
    var vText = String((plan.summary && plan.summary.verdict) || ''), vK = marks(vText, tokens());
    var verd = Typer(el, 'verd'); at(verd.el, X, 776);
    if (!vText) verd.el.style.display = 'none';
    this.shareIn = { tile_main: legs[0].t, name_main: legs[0].nm, tile_a: legs[1].t, name_a: legs[1].nm, tile_b: legs[2].t, name_b: legs[2].nm };
    this.fit = function () {
      labs.forEach(function (L, i) {
        var w = L.offsetWidth, h = L.offsetHeight, a = ang(i), p = pt(i, RR + 34);
        at(L, p[0] - w / 2 + Math.cos(a) * w * 0.5, p[1] - h / 2 + Math.sin(a) * h * 0.55);
      });
      legs.forEach(function (l) { fit(l.el, 600, 10); });
      if (vText) { verd.tx.innerHTML = typedHtml(vText, vK, vText.length); verd.el.style.minHeight = verd.el.offsetHeight + 'px'; verd.tx.innerHTML = ''; verd.key = null; }
    };
    this.update = function (u, dur) {
      charsIn(ttl.chars, u, -0.2, 0.07, 0.6); anim(ttl.el, 1, XO(u, dur, 0), {});
      anim(sub, P(u, -0.05, 0.45), XO(u, dur, 1), { dy: 20 });
      var ro = E.i3(XO(u, dur, 2));
      rings.forEach(function (rg, k) { var s = E.sp(P(u, 0.05 + k * 0.06, 0.75 + k * 0.06)) * (1 - ro); rg.setAttribute('points', pts(function (i) { return pt(i, RR * (k + 1) / 5 * s); })); rg.style.opacity = Math.min(1, s * 1.5); });
      var sa = E.sp(P(u, 0.25, 0.95)) * (1 - ro);
      axes.forEach(function (ax, i) { var p = pt(i, RR * sa); ax.setAttribute('x1', CX); ax.setAttribute('y1', CY); ax.setAttribute('x2', p[0].toFixed(1)); ax.setAttribute('y2', p[1].toFixed(1)); });
      labs.forEach(function (L, i) { anim(L, P(u, 0.45 + i * 0.07, 0.95 + i * 0.07), XO(u, dur, 3), { dy: 16 }); scr(L.__e, L.__en, P(u, 0.5 + i * 0.07, 1.2 + i * 0.07)); });
      ticks.forEach(function (tkEl, k) { tkEl.style.opacity = (E.o3(P(u, 0.35 + k * 0.06, 0.75 + k * 0.06)) * (1 - ro)).toFixed(3); });
      function grow(poly, vals, a) { var p = P(u, a, a + 0.8), g = E.spb(p) * (1 - ro); poly.setAttribute('points', pts(function (i) { return pt(i, RR * rr(vals[i]) * g); })); poly.style.opacity = Math.min(1, p * 5) * (1 - ro); return g; }
      grow(pB, rd.values.b, 2 * beat); grow(pA, rd.values.a, 3 * beat);
      var gm = grow(pM, rd.values.main, 4 * beat);
      if (historical) {
        grow(pastLine, pastValues, 4 * beat);
        anim(pastKey,P(u,4*beat+.25,4*beat+.85),XO(u,dur,4),{dy:12});
      }
      dots.forEach(function (d, i) { d.style.display = rd.values.main[i] == null ? 'none' : ''; var p = pt(i, RR * rr(rd.values.main[i]) * gm); d.setAttribute('cx', p[0].toFixed(1)); d.setAttribute('cy', p[1].toFixed(1)); d.style.opacity = P(u, 4 * beat + 0.3, 4 * beat + 0.5) * (1 - ro); });
      var cv = E.o3(P(u, 4 * beat, 4 * beat + 0.8));
      labs.forEach(function (L, i) { var v = rd.values.main[i]; L.__v.textContent = v == null ? '—' : fmt1(v * cv); L.__v.style.opacity = P(u, 4 * beat - 0.05, 4 * beat + 0.25).toFixed(3); });
      var since = u - 4 * beat - 0.8;
      var pulse = since > 0 ? Math.pow(1 - (since % bar) / bar, 3) : 0;
      pM.setAttribute('fill-opacity', (0.16 + 0.1 * pulse).toFixed(3));
      legs.forEach(function (l, i) {
        var a = 4 * beat + 0.2 + i * 0.12;
        anim(l.t, P(u, a, a + 0.6), XO(u, dur, 4), { s0: 0.4, ease: E.spb });
        anim(l.nm, P(u, a + 0.04, a + 0.6), XO(u, dur, 4), { dy: 24 });
        anim(l.line, P(u, a + 0.1, a + 0.6), XO(u, dur, 4), { dy: 16 });
        anim(l.av, P(u, a + 0.12, a + 0.62), XO(u, dur, 4), { dy: 20 });
        l.v.textContent = l.val == null ? '—' : fmt1(l.val * E.o3(P(u, a, a + 0.9)));
      });
      anim(sw, P(u, 4 * beat + 0.8, 4 * beat + 1.3), XO(u, dur, 5), { dy: 30 });
      if (vText) {
        var vp = P(u, 4 * beat + 1.1, 4 * beat + 1.5), vo = XO(u, dur, 6);
        tf(verd.el, 0, (1 - E.sp(vp)) * 30 - E.i3(vo) * 24, 1, 0, Math.min(1, vp * 3) * (1 - E.o2(vo)));
        var t0 = 4 * beat + TY.verd, nV = typedN(u, t0, vText.length);
        typerSet(verd, vText, vK, nV, nV < vText.length && u > t0 ? true : blink(u));
      }
    };
  }

  // ======================= 结尾 =======================
  function OutroPage() {
    var el = this.el = mk('div', 'page', root);
    this.kind = 'outro';
    var big = chars(el, '感谢观看', 'x-big');
    var sub = mk('div', 'x-sub nw', el, '下期见 · ' + plan.show.name);
    var icons = [['thumb', '点赞', 'main'], ['coin', '投币', 'a'], ['star', '收藏', 'main']].map(function (d) {
      var w = mk('div', 'x-ic', el); var t = tile(w, d[2], '', 132); t.insertBefore(glyph(d[0]), t.__sh); mk('div', 'x-il nw', w, d[1]); return { el: w, t: t };
    });
    var chip = mk('div', 'x-chip nw', el, plan.show.account ? '关注 ' + plan.show.account : '国模同题');
    this.fit = function () {
      at(big.el, Math.round((W - big.el.offsetWidth) / 2), 236);
      at(sub, Math.round((W - sub.offsetWidth) / 2), 486);
      icons.forEach(function (ic, i) { at(ic.el, Math.round(W / 2 - 90 + (i - 1) * 260), 586); });
      at(chip, Math.round((W - chip.offsetWidth) / 2), 870);
    };
    this.update = function (u, dur) {
      charsIn(big.chars, u, -0.1, 0.08, 0.65);
      anim(sub, P(u, 0.35, 0.85), 0, { dy: 24 });
      icons.forEach(function (ic, i) {
        var a = 0.55 + i * 0.16, p = P(u, a, a + 0.7);
        tf(ic.el, 0, (1 - E.sp(p)) * 80, lerp(0.4, 1, E.spb(p)), (1 - E.sp(p)) * (i - 1) * 20, Math.min(1, p * 6));
        sweep(ic.t, P(u, 1.6 + i * 0.15, 2.3 + i * 0.15));
      });
      anim(chip, P(u, 1.1, 1.6), 0, { dy: 24, s0: 0.8 });
      el.style.opacity = (1 - E.o2(P(u, dur - 1.1, dur - 0.05))).toFixed(3);
    };
  }

  // ======================= 底部题目进度：题与题之间不动，只有高亮滑到下一题 =======================
  function Tabs() {
    var qp = pages.filter(function (pg) { return pg.kind === 'q'; });
    var el = at(mk('div', 'tabs', root), 40, 1004);
    var hl = mk('div', 'tab-hl', el);
    var items = plan.questions.map(function (qq) { var t = mk('div', 'tab', el); mk('b', '', t, pad2(qq.no)); t.appendChild(document.createTextNode(qq.title)); return t; });
    var r = [];
    this.fit = function () { fit(el, 1760, 12); r = items.map(function (t) { return [t.offsetLeft, t.offsetWidth]; }); };
    this.update = function (t) {
      var vis = 0;
      qp.forEach(function (pg, i) {
        var u = t - pg.start, dur = pg.end - pg.start, T1 = pg.q.ph.T1, T4 = pg.q.ph.T4;
        if (u < -XW || u > dur + XW) return;
        var vT = (i === 0 ? E.o3(P(u, 0.15, 0.6)) : 1) * (1 - E.i2(P(u, T1 - 0.35, T1 - 0.02)));
        if (u > T1) vT = 0;
        var vS = E.o3(P(u, T4 + 0.3, T4 + 0.75)) * (i === qp.length - 1 ? 1 - E.i2(P(u, dur - 0.42, dur - 0.08)) : 1);
        if (i === qp.length - 1 && u > dur) vS = 0;
        vis = Math.max(vis, u < T1 + 0.01 ? vT : vS);
      });
      show(el, vis > 0.001);
      if (vis <= 0.001) return;
      tf(el, 0, (1 - vis) * 24, 1, 0, vis);
      var i = 0; for (var j = 1; j < qp.length; j++) if (t >= qp[j].start - LW0) i = j;
      var x, w;
      if (i === 0) { x = r[0][0]; w = r[0][1]; }
      else { var s = E.sp(P(t, qp[i].start - LW0, qp[i].start + LW1)); x = lerp(r[i - 1][0], r[i][0], s); w = lerp(r[i - 1][1], r[i][1], s); }
      hl.style.transform = 'translateX(' + x.toFixed(2) + 'px)'; hl.style.width = w.toFixed(2) + 'px';
      var curI = i === 0 ? 0 : (E.sp(P(t, qp[i].start - LW0, qp[i].start + LW1)) > 0.5 ? i : i - 1);
      items.forEach(function (it, k) { var c = 'tab' + (k === curI ? ' cur' : k < curI ? ' done' : ''); if (it.className !== c) it.className = c; });
    };
  }

  // ======================= 元素追踪 =======================
  // 前后两个分镜里相同的元素：在时间窗里从旧位置平滑移到新位置（字号不同就同时缩放、交叉淡化）。
  function addLink(a, b, t0, t1, same) {
    if (!a || !b) return;
    a.__tout = true; b.__tin = true;
    links.push({ a: a, b: b, t0: t0, t1: t1, same: !!same });
    if (tracked.indexOf(a) < 0) tracked.push(a);
    if (tracked.indexOf(b) < 0) tracked.push(b);
  }
  function rectOf(e) { var r = e.getBoundingClientRect(); return [r.left, r.top, r.width, r.height]; }
  function setupLinks() {
    for (var i = 0; i + 1 < pages.length; i++) {
      var A = pages[i].shareOut || {}, B = pages[i + 1].shareIn || {}, b = pages[i + 1].start;
      if (plan.show.smoothIntro && pages[i].kind === 'title' && pages[i+1].kind === 'lineup') continue;
      Object.keys(A).forEach(function (key) { if (B[key]) addLink(A[key], B[key], b - LW0, b + LW1, key.indexOf('tile') === 0); });
    }
    pages.forEach(function (pg) { if (pg.innerLinks) pg.innerLinks(pg.start).forEach(function (L) { addLink(L[0], L[1], L[2], L[3], L[4]); }); });
    pages.forEach(function (pg) { pg.el.style.display = 'block'; });
    links.forEach(function (L) {
      L.ra = rectOf(L.a); L.rb = rectOf(L.b);
      var k = L.rb[3] / Math.max(1, L.ra[3]);
      if (L.same && (k < 0.6 || k > 1.66)) L.same = false;
    });
    pages.forEach(function (pg) { pg.el.style.display = 'none'; pg.on = false; });
  }
  function applyLinks(t) {
    var hide = [];
    links.forEach(function (L) { if (t < L.t0) hide.push(L.b); else if (t > L.t1) hide.push(L.a); });
    tracked.forEach(function (e) { var v = hide.indexOf(e) >= 0 ? 'hidden' : ''; if (e.__vis !== v) { e.style.visibility = v; e.__vis = v; } });
    links.forEach(function (L) {
      if (t < L.t0 || t > L.t1) {
        if (L.on) { L.a.style.transformOrigin = ''; L.b.style.transformOrigin = ''; L.on = false; }
        return;
      }
      L.on = true;
      var p = P(t, L.t0, L.t1), e = E.sps(p), ra = L.ra, rb = L.rb;
      var x = lerp(ra[0], rb[0], e), y = lerp(ra[1], rb[1], e);
      var sA = lerp(1, rb[3] / ra[3], e), sB = lerp(ra[3] / rb[3], 1, e);
      var cf = E.io3(P(p, 0.28, 0.72));
      L.a.style.transformOrigin = '0 0'; L.b.style.transformOrigin = '0 0';
      tf(L.a, x - ra[0], y - ra[1], sA, 0, L.same ? 1 : 1 - cf);
      tf(L.b, x - rb[0], y - rb[1], sB, 0, L.same ? 0 : cf);
      if (L.same && L.b.__vis !== 'hidden') { L.b.style.visibility = 'hidden'; L.b.__vis = 'hidden'; }
    });
  }

  // Keep one physical logo and one wordmark on screen through the opening handoff.
  var opening = null;
  function Opening() {
    var title = pages[0], lineup = pages[1], el = mk('div', 'page opening', root);
    el.style.pointerEvents = 'none';
    var logo = tile(el, 'main', M('main').tile, 340);
    var word = mk('div', 'l-main nw', el, M('main').name);
    var fromSize = parseFloat(getComputedStyle(title.intro.name).fontSize);
    var toSize = parseFloat(getComputedStyle(lineup.intro.name).fontSize);
    [title, lineup].forEach(function(pg) {
      pg.intro.logo.style.visibility = 'hidden'; pg.intro.name.style.visibility = 'hidden';
    });
    this.update = function(t) {
      var boundary = lineup.start, end = lineup.end;
      show(el, t < end + .04);
      if (t >= end + .04) return;
      var u = P(t, boundary - .60, boundary + .65);
      var h = u*u*u*(u*(u*6-15)+10);
      var intro = E.sp(P(t, 0, .86));
      var exit = P(t, end-.48, end+.02), fade = 1 - exit*exit*(3-2*exit);
      var size = lerp(340,250,h);
      rect(logo, [lerp(216,150,h),lerp(318,244,h),size,size]);
      logo.style.borderRadius = (size*.24).toFixed(2)+'px';
      var drift = lineupFloat(t-boundary, end-boundary, 0);
      tf(logo, (intro-1)*360, (1-intro)*230 - 20*exit + drift.y, lerp(.55,1,intro), lerp(-8,-6,h)+(intro-1)*28 + drift.tilt, P(t,0,.22)*fade);
      var entry = P(t,.12,.66);
      at(word, lerp(640,556,h), lerp(336,246,h));
      word.style.fontSize = lerp(fromSize,toSize,h).toFixed(3)+'px';
      tf(word,0,(1-E.o3(entry))*22-20*exit,1,0,E.o2(entry)*fade);
      sweep(logo, t < boundary ? P(t,1.1,1.85) : P(t-boundary,1.3,2.0));
    };
  }
  // ======================= 引擎入口 =======================
  window.__ready = (async function () {
    var qs = new URLSearchParams(location.search);
    plan = await (await fetch(qs.get('plan'))).json();
    plan.typing = plan.typing || { cps: 20, a: 0.62, b: 0.42, erase: 0.3, verd: 1.25 };
    if (plan.accent) document.documentElement.style.setProperty('--acc', plan.accent);
    if (plan.accent2) document.documentElement.style.setProperty('--acc2', plan.accent2);
    await Promise.all(['900 40px SansSC', '800 40px SansSC', '700 40px SansSC', '600 40px SansSC', '500 40px SansSC', '800 40px Barlow', '700 40px Barlow', '600 40px Barlow'].map(function (f) { return document.fonts.load(f, '国模同题Aa1'); }));
    await document.fonts.ready;
    bg = new Bg();
    plan.segments.forEach(function (s) {
      var pg = null;
      if (s.type === 'title') pg = new TitlePage();
      else if (s.type === 'lineup') pg = new LineupPage();
      else if (s.type === 'overview') pg = new OverviewPage();
      else if (s.type === 'question') pg = new QuestionPage(plan.questions[s.qi]);
      else if (s.type === 'radar') pg = new RadarPage();
      else if (s.type === 'outro') pg = new OutroPage();
      if (pg) { pg.start = s.start; pg.end = s.end; pg.idx = pages.length; pages.push(pg); }
    });
    if (pages.some(function (pg) { return pg.kind === 'q'; })) tabs = new Tabs();
    pages.forEach(function (pg) { pg.el.style.display = 'block'; });
    pages.forEach(function (pg) { if (pg.fit) pg.fit(); });
    if (tabs) tabs.fit();
    pages.forEach(function (pg) { pg.el.style.display = 'none'; pg.on = false; });
    setupLinks();
    if (plan.show.smoothIntro) opening = new Opening();
    if (plan.show && plan.show.watermark) mk('div', 'wm', root, plan.show.watermark);
    var pend = pending; pending = [];
    await Promise.all(pend);
    return { pages: pages.length, links: links.length, duration: plan.duration };
  })();

  window.renderFrame = async function (t) {
    NOW = t; pending = [];
    if (bg) bg.update(t);
    var last = pages.length - 1;
    for (var i = 0; i < pages.length; i++) {
      var pg = pages[i];
      var vis = (i === 0 || t >= pg.start - XW) && (i === last || t < pg.end + XW);
      if (!vis) { if (pg.on) { pg.el.style.display = 'none'; pg.on = false; } continue; }
      if (!pg.on) { pg.el.style.display = 'block'; pg.on = true; }
      pg.update(t - pg.start, pg.end - pg.start);
    }
    if (tabs) tabs.update(t);
    applyLinks(t);
    if (opening) opening.update(t);
    var pend = pending; pending = [];
    if (pend.length) await Promise.all(pend);
    await new Promise(function (r) { requestAnimationFrame(function () { r(); }); });
    return true;
  };
})();
