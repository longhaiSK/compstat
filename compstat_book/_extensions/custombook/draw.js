/* =========================================
   DRAWING LAYER (pen, highlighter, stroke eraser, whiteboard)
   Added by deps.lua when _quarto.yml (or a page) sets `drawing: true`.

   - Two buttons in the top bar: the pencil annotates the page, the easel opens
     the whiteboard. Either one brings up a palette of tools at the right edge;
     Esc or the palette's close button steps back (whiteboard -> page -> off).
   - Ink on the page is drawn on one canvas fixed over the window and redrawn as
     the page scrolls. Each stroke is tied to the block it was drawn on (a
     paragraph, equation, list item, table, figure, heading, ...) and kept
     relative to it, so the notes follow the text when it reflows (window width,
     font size, a collapsed sidebar).
   - The whiteboard is a blank board over the page, with pages of its own.
   - With a stylus (an iPad pencil, a pen on a touch laptop), the pen draws and a
     finger scrolls the page.
   - Notes are kept per page in this browser only (localStorage).
   - Not on a small screen (a phone): the buttons are hidden there; notes made on a
     larger screen still show.
   ========================================= */
(function () {
  'use strict';

  const COLORS = ['#212529', '#e03131', '#1c7ed6', '#2f9e44', '#f08c00', '#fcc419'];
  const SIZES = { pen: [2, 4, 8], highlighter: [12, 20, 32] };
  const HL_ALPHA = 0.35;          // highlighter ink
  const ERASE_R = 10;             // eraser reach around the pointer, in px
  // blocks a stroke can be tied to; the innermost one under the stroke is used
  const ANCHORS = 'p, li, dt, dd, h1, h2, h3, h4, h5, h6, pre, table, figure, blockquote, img, .math.display, .callout';
  // blocks whose contents sit in the middle: a note on one stays centred on it
  // when the block gets wider or narrower
  const CENTERED = '.math.display, figure';
  // no drawing on a small screen (a phone, upright or on its side); draw.css hides the buttons
  const SMALL = window.matchMedia('(max-width: 575.98px), (max-height: 500px)');
  const KEY = 'custombook-draw:' + location.pathname;
  const PREFS = 'custombook-draw-prefs';

  let content = null;             // #quarto-document-content
  let anchorCache = null;         // its anchor blocks, in document order
  let state = { v: 1, strokes: [], boards: [[]] };
  // per drawing tool: colour and size (indices); the current tool
  let prefs = { tool: 'pen', pen: { c: 0, s: 1 }, highlighter: { c: 5, s: 1 } };
  let tool = 'pen';               // pen | highlighter | eraser
  let on = false, hidden = false, boardOpen = false, board = 0;
  let boardReturn = false;        // the pencil was on when the whiteboard opened
  let live = null;                // the stroke being drawn
  let history = [];               // undo snapshots {board: -1 for the page, list}
  let penSeen = false;            // a stylus was used: fingers then scroll the page
  let pointerId = null, mode = null, lastY = 0, erased = false;
  let canvas, ctx, boardEl, boardCanvas, bctx, boardLabel, boardNext, palette, penBtn, boardBtn;
  let rafPending = false, saveTimer = null;

  // ---------- storage ----------
  function load() {
    try {
      const s = JSON.parse(localStorage.getItem(KEY) || 'null');
      if (s && s.v === 1 && Array.isArray(s.strokes)) {
        if (!Array.isArray(s.boards) || !s.boards.length) s.boards = [[]];
        state = s;
      }
    } catch (e) { /* no storage: start empty */ }
    try {
      const p = JSON.parse(localStorage.getItem(PREFS) || 'null');
      if (p && p.pen && p.highlighter) prefs = Object.assign(prefs, p);
    } catch (e) { /* defaults */ }
    tool = prefs.tool === 'highlighter' ? 'highlighter' : 'pen';
  }
  function save() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveNow, 300);
  }
  function saveNow() {
    clearTimeout(saveTimer);
    try {
      const boards = state.boards.slice();      // empty whiteboard pages at the end are dropped
      while (boards.length > 1 && !boards[boards.length - 1].length) boards.pop();
      if (!state.strokes.length && boards.length === 1 && !boards[0].length) localStorage.removeItem(KEY);
      else localStorage.setItem(KEY, JSON.stringify({ v: 1, strokes: state.strokes, boards: boards }));
    } catch (e) { /* storage full or blocked: the notes last until the page is left */ }
  }
  function savePrefs() {
    try { localStorage.setItem(PREFS, JSON.stringify(prefs)); } catch (e) { /* ignore */ }
  }

  // ---------- anchors ----------
  function anchors() {
    if (!anchorCache) anchorCache = Array.from(content.querySelectorAll(ANCHORS));
    return anchorCache;
  }
  // the block a point (window coordinates) belongs to: the innermost block under it;
  // else (in a margin or a gap) the smallest block whose height spans it; else the
  // nearest block above it
  function anchorAt(x, y) {
    for (const el of document.elementsFromPoint(x, y)) {
      if (el === canvas) continue;
      if (content.contains(el)) {
        const a = el.closest(ANCHORS);
        if (a && content.contains(a)) return a;
      }
      break;
    }
    let best = null, bestH = Infinity, above = null, aboveBottom = -Infinity;
    for (const el of anchors()) {
      const r = el.getBoundingClientRect();
      if (!r.height) continue;
      if (r.top <= y && y <= r.bottom) {
        if (r.height < bestH) { best = el; bestH = r.height; }
      } else if (r.bottom < y && r.bottom > aboveBottom) {
        above = el; aboveBottom = r.bottom;
      }
    }
    return best || above;
  }
  // where a page stroke's coordinates start, in window coordinates
  function origin(s, cr) {
    const el = s.a >= 0 ? anchors()[s.a] : null;
    if (el && el.tagName === s.t) {
      const r = el.getBoundingClientRect();
      if (r.width || r.height) {
        const dx = s.aw && el.matches(CENTERED) ? (r.width - s.aw) / 2 : 0;
        return [r.left + dx, r.top];
      }
    }
    // the block is gone or hidden (e.g. folded code): draw it where it was in the text
    return [cr.left + s.o[0], cr.top + s.o[1]];
  }

  // ---------- drawing ----------
  function fit(cv, cx) {
    const dpr = window.devicePixelRatio || 1;
    const w = Math.round(cv.clientWidth * dpr), h = Math.round(cv.clientHeight * dpr);
    if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
    cx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  function drawStroke(cx, s, ox, oy) {
    const p = s.p, n = p.length;
    if (n < 2) return;
    cx.save();
    cx.lineCap = 'round';
    cx.lineJoin = 'round';
    cx.strokeStyle = s.c;
    cx.lineWidth = s.w;
    cx.globalAlpha = s.h ? HL_ALPHA : 1;   // one path per stroke, so a highlighter does not darken where it crosses itself
    cx.beginPath();
    cx.moveTo(ox + p[0], oy + p[1]);
    if (n === 2) cx.lineTo(ox + p[0] + 0.01, oy + p[1]);   // a dot
    for (let i = 2; i < n - 2; i += 2) {
      cx.quadraticCurveTo(ox + p[i], oy + p[i + 1], ox + (p[i] + p[i + 2]) / 2, oy + (p[i + 1] + p[i + 3]) / 2);
    }
    if (n > 2) cx.lineTo(ox + p[n - 2], oy + p[n - 1]);
    cx.stroke();
    cx.restore();
  }
  function schedule() {
    if (!rafPending) { rafPending = true; requestAnimationFrame(render); }
  }
  function render() {
    rafPending = false;
    fit(canvas, ctx);
    const w = canvas.clientWidth, h = canvas.clientHeight;
    ctx.clearRect(0, 0, w, h);
    if (!hidden) {
      const cr = content.getBoundingClientRect();
      for (const s of state.strokes) {
        const [x, y] = origin(s, cr), b = s.b, m = s.w;
        if (y + b[3] + m < 0 || y + b[1] - m > h || x + b[2] + m < 0 || x + b[0] - m > w) continue;
        drawStroke(ctx, s, x, y);
      }
    }
    if (live && !live.board) drawStroke(ctx, live, -window.scrollX, -window.scrollY);
    if (boardOpen) {
      fit(boardCanvas, bctx);
      bctx.clearRect(0, 0, boardCanvas.clientWidth, boardCanvas.clientHeight);
      for (const s of state.boards[board]) drawStroke(bctx, s, 0, 0);
      if (live && live.board) drawStroke(bctx, live, 0, 0);
    }
  }

  // ---------- strokes ----------
  const r1 = v => Math.round(v * 10) / 10;
  function bbox(p) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = 0; i < p.length; i += 2) {
      x0 = Math.min(x0, p[i]); x1 = Math.max(x1, p[i]);
      y0 = Math.min(y0, p[i + 1]); y1 = Math.max(y1, p[i + 1]);
    }
    return [x0, y0, x1, y1];
  }
  function list(isBoard) { return isBoard ? state.boards[board] : state.strokes; }
  function snapshot(isBoard) {
    history.push({ board: isBoard ? board : -1, list: list(isBoard).slice() });
    if (history.length > 200) history.shift();
  }
  function addPageStroke(s) {
    // s.p is in page coordinates (window + scroll); keep it relative to its block
    const sx = window.scrollX, sy = window.scrollY, b = bbox(s.p);
    const el = anchorAt((b[0] + b[2]) / 2 - sx, (b[1] + b[3]) / 2 - sy);
    const cr = content.getBoundingClientRect();
    let ox = cr.left + sx, oy = cr.top + sy, aw = 0;
    if (el) { const r = el.getBoundingClientRect(); ox = r.left + sx; oy = r.top + sy; aw = r1(r.width); }
    const p = s.p.map((v, i) => r1(v - (i % 2 ? oy : ox)));
    snapshot(false);
    state.strokes.push({
      a: el ? anchors().indexOf(el) : -1, t: el ? el.tagName : '', aw: aw,
      o: [r1(ox - sx - cr.left), r1(oy - sy - cr.top)],
      c: s.c, w: s.w, h: s.h, p: p, b: bbox(p)
    });
    save();
  }
  function addBoardStroke(s) {
    const p = s.p.map(r1);
    snapshot(true);
    state.boards[board].push({ c: s.c, w: s.w, h: s.h, p: p, b: bbox(p) });
    save();
  }
  function segDist(px, py, ax, ay, bx, by) {
    const dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy;
    const t = L ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / L)) : 0;
    return Math.hypot(px - ax - t * dx, py - ay - t * dy);
  }
  function hits(s, x, y) {
    const r = ERASE_R + s.w / 2, b = s.b, p = s.p;
    if (x < b[0] - r || x > b[2] + r || y < b[1] - r || y > b[3] + r) return false;
    if (p.length === 2) return Math.hypot(x - p[0], y - p[1]) <= r;
    for (let i = 0; i + 3 < p.length; i += 2) {
      if (segDist(x, y, p[i], p[i + 1], p[i + 2], p[i + 3]) <= r) return true;
    }
    return false;
  }
  // the stroke eraser removes every stroke it touches
  function eraseAt(ev, isBoard) {
    const l = list(isBoard);
    let x = ev.clientX, y = ev.clientY, cr = null;
    if (isBoard) { const r = boardCanvas.getBoundingClientRect(); x -= r.left; y -= r.top; }
    else cr = content.getBoundingClientRect();
    for (let i = l.length - 1; i >= 0; i--) {
      const [ox, oy] = isBoard ? [0, 0] : origin(l[i], cr);
      if (hits(l[i], x - ox, y - oy)) { l.splice(i, 1); erased = true; }
    }
    if (erased) schedule();
  }
  function undo() {
    const target = boardOpen ? board : -1;
    for (let i = history.length - 1; i >= 0; i--) {
      if (history[i].board !== target) continue;
      const h = history.splice(i, 1)[0];
      if (target < 0) state.strokes = h.list; else state.boards[target] = h.list;
      save(); schedule();
      return;
    }
  }
  function clear() {
    if (!list(boardOpen).length) return;
    snapshot(boardOpen);
    if (boardOpen) state.boards[board] = []; else state.strokes = [];
    save(); schedule();
  }

  // ---------- pointer input ----------
  function point(ev, isBoard) {
    if (isBoard) { const r = boardCanvas.getBoundingClientRect(); return [ev.clientX - r.left, ev.clientY - r.top]; }
    return [ev.clientX + window.scrollX, ev.clientY + window.scrollY];
  }
  function onDown(e) {
    if (e.pointerType === 'pen') penSeen = true;
    if ((e.pointerType === 'mouse' && e.button !== 0) || pointerId !== null) return;
    const isBoard = e.currentTarget === boardCanvas;
    e.preventDefault();
    pointerId = e.pointerId;
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    if (e.pointerType === 'touch' && penSeen && !isBoard) { mode = 'scroll'; lastY = e.clientY; return; }
    if (hidden) { hidden = false; sync(); }
    if (tool === 'eraser') {
      mode = 'erase'; erased = false;
      snapshot(isBoard);
      eraseAt(e, isBoard);
      return;
    }
    mode = 'draw';
    const t = prefs[tool];
    live = { board: isBoard, c: COLORS[t.c], w: SIZES[tool][t.s], h: tool === 'highlighter' ? 1 : 0, p: point(e, isBoard) };
    schedule();
  }
  function onMove(e) {
    if (e.pointerId !== pointerId) return;
    e.preventDefault();
    if (mode === 'scroll') { window.scrollBy(0, lastY - e.clientY); lastY = e.clientY; return; }
    const isBoard = e.currentTarget === boardCanvas;
    const evs = (e.getCoalescedEvents && e.getCoalescedEvents().length) ? e.getCoalescedEvents() : [e];
    if (mode === 'erase') { evs.forEach(ev => eraseAt(ev, isBoard)); return; }
    if (mode === 'draw' && live) {
      for (const ev of evs) {
        const [x, y] = point(ev, isBoard), p = live.p, n = p.length;
        if (Math.hypot(x - p[n - 2], y - p[n - 1]) >= 1) p.push(x, y);
      }
      schedule();
    }
  }
  function onUp(e) {
    if (e.pointerId !== pointerId) return;
    pointerId = null;
    if (mode === 'draw' && live) {
      const s = live;
      live = null;
      if (s.board) addBoardStroke(s); else addPageStroke(s);
    } else if (mode === 'erase') {
      if (erased) save(); else history.pop();   // nothing was erased: no undo step
    }
    mode = null;
    schedule();
  }
  function listen(cv) {
    cv.addEventListener('pointerdown', onDown);
    cv.addEventListener('pointermove', onMove);
    cv.addEventListener('pointerup', onUp);
    cv.addEventListener('pointercancel', onUp);
    cv.addEventListener('contextmenu', e => e.preventDefault());
  }

  // ---------- interface ----------
  function button(cls, icon, title, onClick) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'dp-btn ' + cls;
    b.title = title;
    b.setAttribute('aria-label', title);
    if (icon) b.innerHTML = '<i class="bi ' + icon + '"></i>';
    b.addEventListener('click', e => { e.stopPropagation(); onClick(b); });
    return b;
  }
  function sep() { const s = document.createElement('div'); s.className = 'dp-sep'; return s; }
  function drawTool() { return tool === 'eraser' ? (prefs.tool || 'pen') : tool; }

  function buildPalette() {
    palette = document.createElement('div');
    palette.id = 'draw-palette';
    palette.setAttribute('role', 'toolbar');
    palette.setAttribute('aria-label', 'Drawing tools');
    [['pen', 'bi-pencil', 'Pen'],
     ['highlighter', 'bi-highlighter', 'Highlighter'],
     ['eraser', 'bi-eraser', 'Eraser: removes each stroke it touches']].forEach(([t, icon, title]) => {
      const b = button('dp-tool', icon, title, () => {
        tool = t;
        if (t !== 'eraser') { prefs.tool = t; savePrefs(); }
        sync();
      });
      b.dataset.tool = t;
      palette.appendChild(b);
    });
    palette.appendChild(sep());
    COLORS.forEach((c, i) => {
      const b = button('dp-swatch', '', 'Colour', () => {
        tool = drawTool(); prefs[tool].c = i; savePrefs(); sync();
      });
      b.dataset.i = i;
      b.innerHTML = '<i style="background:' + c + '"></i>';
      palette.appendChild(b);
    });
    palette.appendChild(sep());
    ['Thin', 'Medium', 'Thick'].forEach((name, i) => {
      const b = button('dp-size', '', name, () => {
        tool = drawTool(); prefs[tool].s = i; savePrefs(); sync();
      });
      b.dataset.i = i;
      b.innerHTML = '<i style="width:' + (4 + 4 * i) + 'px;height:' + (4 + 4 * i) + 'px"></i>';
      palette.appendChild(b);
    });
    palette.appendChild(sep());
    palette.appendChild(button('dp-undo', 'bi-arrow-counterclockwise', 'Undo (Ctrl+Z)', undo));
    palette.appendChild(button('dp-clear', 'bi-trash3', 'Clear all ink here', clear));
    palette.appendChild(button('dp-hide', 'bi-eye-slash', 'Hide notes', () => { hidden = !hidden; sync(); schedule(); }));
    palette.appendChild(sep());
    palette.appendChild(button('dp-close', 'bi-x-lg', 'Stop annotating (Esc)', back));
    document.body.appendChild(palette);
  }

  function buildBoard() {
    boardEl = document.createElement('div');
    boardEl.id = 'draw-board';
    boardCanvas = document.createElement('canvas');
    bctx = boardCanvas.getContext('2d');
    boardEl.appendChild(boardCanvas);
    const nav = document.createElement('div');
    nav.id = 'draw-board-nav';
    nav.appendChild(button('dp-prev', 'bi-chevron-left', 'Previous board page', () => {
      if (board > 0) { board--; sync(); schedule(); }
    }));
    boardLabel = document.createElement('span');
    nav.appendChild(boardLabel);
    boardNext = button('dp-next', 'bi-chevron-right', 'Next board page', () => {
      if (board === state.boards.length - 1) {
        if (!state.boards[board].length) return;   // the last page is still blank
        state.boards.push([]);
      }
      board++; sync(); schedule();
    });
    nav.appendChild(boardNext);
    boardEl.appendChild(nav);
    document.body.appendChild(boardEl);
    listen(boardCanvas);
  }

  function sync() {
    document.body.classList.toggle('draw-on', on);
    document.body.classList.toggle('draw-board-open', boardOpen);
    document.body.classList.toggle('draw-erasing', tool === 'eraser');
    const pageOn = on && !boardOpen;
    if (penBtn) { penBtn.classList.toggle('active', pageOn); penBtn.setAttribute('aria-pressed', String(pageOn)); }
    if (boardBtn) { boardBtn.classList.toggle('active', boardOpen); boardBtn.setAttribute('aria-pressed', String(boardOpen)); }
    if (!palette) return;
    const t = prefs[drawTool()];
    palette.querySelectorAll('.dp-tool').forEach(b => b.classList.toggle('active', b.dataset.tool === tool));
    palette.querySelectorAll('.dp-swatch').forEach(b => b.classList.toggle('active', tool !== 'eraser' && +b.dataset.i === t.c));
    palette.querySelectorAll('.dp-size').forEach(b => {
      b.classList.toggle('active', tool !== 'eraser' && +b.dataset.i === t.s);
      b.querySelector('i').style.background = COLORS[t.c];
    });
    const hide = palette.querySelector('.dp-hide');
    hide.disabled = boardOpen;
    hide.classList.toggle('active', hidden);
    hide.innerHTML = '<i class="bi ' + (hidden ? 'bi-eye' : 'bi-eye-slash') + '"></i>';
    hide.title = hidden ? 'Show notes' : 'Hide notes';
    palette.querySelector('.dp-clear').title = boardOpen ? 'Clear this board page' : 'Clear all notes on this page';
    palette.querySelector('.dp-close').title = boardOpen ? 'Close the whiteboard (Esc)' : 'Stop annotating (Esc)';
    if (boardOpen) {
      boardLabel.textContent = (board + 1) + ' / ' + state.boards.length;
      const last = board === state.boards.length - 1;
      boardNext.innerHTML = '<i class="bi ' + (last ? 'bi-plus-lg' : 'bi-chevron-right') + '"></i>';
      boardNext.title = last ? 'New board page' : 'Next board page';
      boardEl.querySelector('.dp-prev').disabled = board === 0;
    }
  }

  function cancelLive() { live = null; pointerId = null; mode = null; }
  // the pencil: annotate the page on or off (from the whiteboard, back to the page)
  function setOn(v) {
    on = v;
    boardOpen = false;
    cancelLive();
    if (on) hidden = false;
    sync(); schedule();
  }
  // the easel: open or close the whiteboard; closing it returns to the page as it
  // was, still annotating if the pencil was on
  function setBoard(open) {
    if (open === boardOpen) return;
    if (open) { boardReturn = on; on = true; } else on = boardReturn;
    boardOpen = open;
    cancelLive();
    if (board >= state.boards.length) board = state.boards.length - 1;
    sync(); schedule();
  }
  // Esc and the palette's close button: leave the whiteboard, or else stop annotating
  function back() { if (boardOpen) setBoard(false); else setOn(false); }

  function topbarButton(id, icon, title, onClick) {
    const b = document.createElement('button');
    b.type = 'button';
    b.id = id;
    b.className = 'tb-btn';
    b.title = title;
    b.setAttribute('aria-label', title);
    b.innerHTML = '<span class="tb-glyph"><i class="bi ' + icon + '"></i></span>';
    b.addEventListener('click', e => { e.stopPropagation(); onClick(); });
    return b;
  }
  function addTopbarButtons() {
    penBtn = topbarButton('tb-draw', 'bi-pencil', 'Annotate this page', () => setOn(boardOpen || !on));
    boardBtn = topbarButton('tb-board', 'bi-easel', 'Whiteboard', () => setBoard(!boardOpen));
    const bar = document.getElementById('topbar');
    if (bar) {
      const gear = document.getElementById('tb-settings');
      bar.insertBefore(penBtn, gear);
      bar.insertBefore(boardBtn, gear);
    } else {
      const box = document.createElement('div');   // no top bar: the two buttons float at the top right
      box.className = 'draw-floating';
      box.append(penBtn, boardBtn);
      document.body.appendChild(box);
    }
    sync();
  }

  // ---------- start ----------
  function init() {
    content = document.getElementById('quarto-document-content');
    if (!content || document.getElementById('draw-canvas')) return;
    load();
    canvas = document.createElement('canvas');
    canvas.id = 'draw-canvas';
    ctx = canvas.getContext('2d');
    document.body.appendChild(canvas);
    listen(canvas);
    buildBoard();
    buildPalette();
    // the top bar is built by merge-toc.js on the same event; wait for it briefly
    let tries = 0;
    (function wait() {
      if (document.getElementById('topbar') || ++tries > 30) addTopbarButtons();
      else setTimeout(wait, 100);
    })();

    window.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule);
    window.addEventListener('load', schedule);
    document.addEventListener('transitionend', schedule);
    if (window.ResizeObserver) new ResizeObserver(schedule).observe(content);
    // blocks added later (e.g. tables drawn by a script) change the anchor list
    new MutationObserver(() => { anchorCache = null; schedule(); })
      .observe(content, { childList: true, subtree: true });
    if (window.MathJax && MathJax.startup && MathJax.startup.promise) MathJax.startup.promise.then(schedule);
    window.addEventListener('pagehide', saveNow);
    const small = () => { if (SMALL.matches && on) setOn(false); };
    if (SMALL.addEventListener) SMALL.addEventListener('change', small);
    else if (SMALL.addListener) SMALL.addListener(small);
    document.addEventListener('keydown', e => {
      if (!on) return;
      if (e.key === 'Escape') back();
      else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'z') { e.preventDefault(); undo(); }
    });
    sync();
    schedule();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
