/**
 * InkSheet — Touchpad Handwriting Engine & Floating Vector Signature Pad
 * Zero-upload, pure browser: One-Euro Filter + velocity-simulated calligraphic pressure.
 *
 * SPDX-License-Identifier: GPL-3.0-or-later
 */
(function (global) {
  'use strict';

  const SIG_STORE_KEY = 'inksheet_saved_sigs_v1';
  const SIG_MAX_SAVED = 5;

  /* ---------------- 1. One-Euro Filter (2D + Speed Smoothing) ---------------- */
  class LowPassFilter {
    constructor(alpha, initVal = 0) {
      this.y = initVal;
      this.s = initVal;
      this.alpha = alpha;
      this.init = false;
    }
    filter(v, alpha) {
      if (alpha !== undefined) this.alpha = alpha;
      if (!this.init) {
        this.s = v;
        this.init = true;
      } else {
        this.s = this.alpha * v + (1 - this.alpha) * this.s;
      }
      this.y = v;
      return this.s;
    }
    reset() { this.init = false; }
  }

  class OneEuroFilter2D {
    constructor(minCutoff = 1.3, beta = 0.04, dCutoff = 1.0) {
      this.minCutoff = minCutoff;
      this.beta = beta;
      this.dCutoff = dCutoff;
      this.fx = new LowPassFilter(1);
      this.fy = new LowPassFilter(1);
      this.fdx = new LowPassFilter(1);
      this.fdy = new LowPassFilter(1);
      this.lastTime = null;
      this.lastX = 0;
      this.lastY = 0;
    }
    _alpha(cutoff, dt) {
      const tau = 1.0 / (2.0 * Math.PI * Math.max(0.001, cutoff));
      return 1.0 / (1.0 + tau / Math.max(1e-4, dt));
    }
    setSmoothPreset(preset) {
      if (preset === 'light') { this.minCutoff = 2.2; this.beta = 0.05; }
      else if (preset === 'strong') { this.minCutoff = 0.7; this.beta = 0.025; }
      else { this.minCutoff = 1.3; this.beta = 0.04; }
    }
    filter(x, y, tsMs) {
      if (this.lastTime === null) {
        this.lastTime = tsMs;
        this.lastX = x;
        this.lastY = y;
        return { x: this.fx.filter(x, 1), y: this.fy.filter(y, 1), speed: 0 };
      }
      const rawDt = (tsMs - this.lastTime) / 1000.0;
      const dt = Math.max(1 / 240, Math.min(0.25, rawDt > 0 ? rawDt : (1 / 60)));
      const dx = (x - this.lastX) / dt;
      const dy = (y - this.lastY) / dt;
      const aD = this._alpha(this.dCutoff, dt);
      const edx = this.fdx.filter(dx, aD);
      const edy = this.fdy.filter(dy, aD);
      const speed = Math.hypot(edx, edy);
      const cutoff = this.minCutoff + this.beta * speed;
      const aX = this._alpha(cutoff, dt);
      const sx = this.fx.filter(x, aX);
      const sy = this.fy.filter(y, aX);
      this.lastTime = tsMs;
      this.lastX = x;
      this.lastY = y;
      return { x: sx, y: sy, speed };
    }
    reset() {
      this.lastTime = null;
      this.fx.reset();
      this.fy.reset();
      this.fdx.reset();
      this.fdy.reset();
    }
  }

  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

  function speedToPressure(speedPxPerSec, prevP) {
    // Typical writing speeds on touchpad range ~40..1100 px/s
    const normSpeed = clamp((speedPxPerSec - 40) / 980, 0, 1);
    const targetP = clamp(0.86 - normSpeed * 0.56, 0.24, 0.86);
    if (typeof prevP !== 'number') return targetP;
    return prevP * 0.62 + targetP * 0.38;
  }

  /* ---------------- 2. Saved Signatures Storage ---------------- */
  function loadSavedSigs() {
    try {
      const arr = JSON.parse(localStorage.getItem(SIG_STORE_KEY) || '[]');
      return Array.isArray(arr) ? arr.slice(0, SIG_MAX_SAVED) : [];
    } catch (_) { return []; }
  }
  function saveSavedSigs(arr) {
    try { localStorage.setItem(SIG_STORE_KEY, JSON.stringify(arr.slice(0, SIG_MAX_SAVED))); } catch (_) {}
  }

  /* ---------------- 3. Touchpad Mode + Signature Pad Wiring ---------------- */
  function init(opts) {
    const {
      toolState,
      setTool,
      getMode,
      getActiveInkCtrl,
      insertSignature,
      toast,
      t
    } = opts;

    const btnTouchpad = document.getElementById('btn-touchpad-mode');
    const btnSig = document.getElementById('btn-signature');
    const hud = document.getElementById('touchpad-hud');
    const hudClose = document.getElementById('tp-hud-close');
    const hudTaper = document.getElementById('tp-taper-btn');
    const hudState = document.getElementById('tp-hud-state');
    const reticle = document.createElement('div');
    reticle.id = 'tp-reticle';
    document.body.appendChild(reticle);

    toolState.touchpadMode = false;
    toolState.touchpadSmooth = 'medium'; // 'light' | 'medium' | 'strong'
    toolState.touchpadTaper = true;

    let tpKeyDown = false;
    let tpCtrl = null;
    let tpLastX = window.innerWidth * 0.5;
    let tpLastY = window.innerHeight * 0.5;

    const isTextFocused = () => {
      const el = document.activeElement;
      if (!el) return false;
      const tag = (el.tagName || '').toLowerCase();
      return tag === 'input' || tag === 'textarea' || tag === 'select' || !!el.isContentEditable;
    };

    const syncReticle = () => {
      const show = !!toolState.touchpadMode && !document.getElementById('modal-signature')?.classList.contains('open');
      reticle.classList.toggle('show', show);
      reticle.classList.toggle('down', show && tpKeyDown);
      reticle.style.left = `${tpLastX}px`;
      reticle.style.top = `${tpLastY}px`;
      reticle.style.borderColor = toolState.color || '#0284C7';
      reticle.style.background = tpKeyDown ? (toolState.color || '#0284C7') : 'transparent';
      if (hudState) {
        hudState.textContent = tpKeyDown
          ? (t ? t('tp_writing') : '书写中')
          : (t ? t('tp_hint') : '按住空格落笔，松开抬笔');
      }
    };

    const endTouchpadStroke = () => {
      tpKeyDown = false;
      if (tpCtrl && typeof tpCtrl.endExternalStroke === 'function') {
        tpCtrl.endExternalStroke();
      }
      tpCtrl = null;
      syncReticle();
    };

    const setTouchpadMode = (enable, showToast = false) => {
      const next = !!enable;
      if (!next) endTouchpadStroke();
      toolState.touchpadMode = next;
      if (btnTouchpad) btnTouchpad.classList.toggle('active', next);
      if (hud) hud.classList.toggle('show', next);
      if (next && toolState.tool === 'pan' && typeof setTool === 'function') {
        setTool('pen');
      }
      document.body.classList.toggle('touchpad-mode', next);
      syncReticle();
      if (showToast && toast && t) {
        toast(next ? t('t_tp_on') : t('t_tp_off'));
      }
    };

    if (btnTouchpad) {
      btnTouchpad.onclick = () => setTouchpadMode(!toolState.touchpadMode, true);
    }
    if (hudClose) {
      hudClose.onclick = () => setTouchpadMode(false, true);
    }
    if (hudTaper) {
      hudTaper.onclick = () => {
        toolState.touchpadTaper = !toolState.touchpadTaper;
        hudTaper.classList.toggle('active', toolState.touchpadTaper);
        hudTaper.textContent = toolState.touchpadTaper
          ? (t ? t('tp_taper_on') : '笔锋 开')
          : (t ? t('tp_taper_off') : '笔锋 关');
      };
    }
    if (hud) {
      hud.querySelectorAll('[data-tp-smooth]').forEach((b) => {
        b.onclick = () => {
          toolState.touchpadSmooth = b.dataset.tpSmooth;
          hud.querySelectorAll('[data-tp-smooth]').forEach((x) => x.classList.toggle('active', x === b));
        };
      });
    }

    const findInkCtrlAt = (clientX, clientY) => {
      if (typeof getActiveInkCtrl === 'function') {
        const c = getActiveInkCtrl(clientX, clientY);
        if (c) return c;
      }
      return null;
    };

    window.addEventListener('pointermove', (e) => {
      if (e.pointerType !== 'mouse' && e.pointerType !== 'pen') return;
      tpLastX = e.clientX;
      tpLastY = e.clientY;
      if (!toolState.touchpadMode) return;
      if (tpKeyDown && tpCtrl && typeof tpCtrl.moveExternalStroke === 'function') {
        tpCtrl.moveExternalStroke(e.clientX, e.clientY, e.timeStamp || performance.now());
      }
      syncReticle();
    }, { passive: true });

    window.addEventListener('keydown', (e) => {
      if (!toolState.touchpadMode) return;
      if (document.getElementById('modal-signature')?.classList.contains('open')) return;
      if (isTextFocused()) return;
      if (e.key === 'Escape') {
        endTouchpadStroke();
        setTouchpadMode(false, false);
        return;
      }
      if ((e.code === 'Space' || e.key === 'z' || e.key === 'Z') && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        if (tpKeyDown || e.repeat) return;
        const ctrl = findInkCtrlAt(tpLastX, tpLastY);
        if (!ctrl || typeof ctrl.beginExternalStroke !== 'function') return;
        tpKeyDown = true;
        tpCtrl = ctrl;
        ctrl.beginExternalStroke(tpLastX, tpLastY, e.timeStamp || performance.now());
        syncReticle();
      }
    });

    window.addEventListener('keyup', (e) => {
      if (!tpKeyDown) return;
      if (e.code === 'Space' || e.key === 'z' || e.key === 'Z') {
        e.preventDefault();
        endTouchpadStroke();
      }
    });
    window.addEventListener('blur', endTouchpadStroke);

    /* ---------------- 4. Floating HiDPI Signature Pad ---------------- */
    const modal = document.getElementById('modal-signature');
    const padCanvas = document.getElementById('sig-pad-canvas');
    const btnSigUndo = document.getElementById('btn-sig-undo');
    const btnSigClear = document.getElementById('btn-sig-clear');
    const btnSigSave = document.getElementById('btn-sig-save');
    const btnSigInsert = document.getElementById('btn-sig-insert');
    const btnSigClose = document.getElementById('btn-sig-close');
    const savedRow = document.getElementById('sig-saved-row');
    const sigHint = document.getElementById('sig-pad-hint');

    let sigColor = '#15171C';
    let sigWeight = 0.011; // normalized to signature pad height
    let sigStrokes = []; // [{ color, width, isPen, points: [{x,y,p}] }] in pad CSS pixel space
    let curStroke = null;
    let sigDrawing = false;
    let sigSpaceDown = false;
    let sigLastX = 0, sigLastY = 0;
    let sigFilter = new OneEuroFilter2D(1.2, 0.04, 1.0);
    let sigLastP = 0.65;
    let padW = 560, padH = 210;

    function resizePad() {
      if (!padCanvas) return;
      const r = padCanvas.getBoundingClientRect();
      padW = Math.max(260, Math.round(r.width || 560));
      padH = Math.max(150, Math.round(r.height || 210));
      const dpr = Math.min(2.5, window.devicePixelRatio || 1);
      padCanvas.width = Math.round(padW * dpr);
      padCanvas.height = Math.round(padH * dpr);
      const ctx = padCanvas.getContext('2d');
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      renderPad();
    }

    function drawStrokeOnCtx(ctx, st, scaleX, scaleY, baseUnit, ox = 0, oy = 0) {
      const pts = st.points || [];
      if (!pts.length) return;
      ctx.save();
      ctx.strokeStyle = st.color || '#15171C';
      ctx.fillStyle = st.color || '#15171C';
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      const baseLw = Math.max(1.2, (st.width || 0.011) * baseUnit);
      if (pts.length === 1) {
        const p = pts[0];
        ctx.beginPath();
        ctx.arc(ox + p.x * scaleX, oy + p.y * scaleY, Math.max(0.8, baseLw * (p.p || 0.65) * 0.5), 0, Math.PI * 2);
        ctx.fill();
      } else {
        for (let i = 1; i < pts.length; i++) {
          const a = pts[i - 1], b = pts[i];
          const pAvg = ((a.p || 0.55) + (b.p || 0.55)) * 0.5;
          ctx.lineWidth = Math.max(0.9, baseLw * (0.45 + pAvg * 0.95));
          ctx.beginPath();
          ctx.moveTo(ox + a.x * scaleX, oy + a.y * scaleY);
          ctx.lineTo(ox + b.x * scaleX, oy + b.y * scaleY);
          ctx.stroke();
        }
      }
      ctx.restore();
    }

    function renderPad() {
      if (!padCanvas) return;
      const ctx = padCanvas.getContext('2d');
      ctx.clearRect(0, 0, padW, padH);
      // Faint signature baseline
      ctx.save();
      ctx.strokeStyle = 'rgba(100,116,139,0.28)';
      ctx.setLineDash([5, 5]);
      ctx.lineWidth = 1;
      const by = Math.round(padH * 0.76);
      ctx.beginPath();
      ctx.moveTo(22, by);
      ctx.lineTo(padW - 22, by);
      ctx.stroke();
      ctx.restore();

      const all = curStroke ? [...sigStrokes, curStroke] : sigStrokes;
      for (const st of all) {
        drawStrokeOnCtx(ctx, st, 1, 1, padH);
      }
      if (sigHint) sigHint.style.opacity = all.length ? '0' : '1';
    }

    function beginSigStroke(lx, ly, ts) {
      sigFilter.reset();
      const fp = sigFilter.filter(lx, ly, ts || performance.now());
      sigLastP = 0.7;
      curStroke = { color: sigColor, width: sigWeight, isPen: true, points: [{ x: fp.x, y: fp.y, p: sigLastP }] };
      sigDrawing = true;
      renderPad();
    }
    function moveSigStroke(lx, ly, ts, realPressure) {
      if (!sigDrawing || !curStroke) return;
      const fp = sigFilter.filter(lx, ly, ts || performance.now());
      const prev = curStroke.points[curStroke.points.length - 1];
      if (Math.hypot(fp.x - prev.x, fp.y - prev.y) < 0.75) return;
      const p = (typeof realPressure === 'number' && realPressure > 0 && realPressure !== 0.5)
        ? clamp(realPressure, 0.2, 1)
        : speedToPressure(fp.speed, sigLastP);
      sigLastP = p;
      curStroke.points.push({ x: fp.x, y: fp.y, p });
      renderPad();
    }
    function endSigStroke() {
      if (!sigDrawing) return;
      sigDrawing = false;
      if (curStroke && curStroke.points.length) {
        sigStrokes.push(curStroke);
      }
      curStroke = null;
      renderPad();
    }

    function normalizeSignature(strokes) {
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const st of strokes) {
        for (const pt of (st.points || [])) {
          if (pt.x < minX) minX = pt.x;
          if (pt.y < minY) minY = pt.y;
          if (pt.x > maxX) maxX = pt.x;
          if (pt.y > maxY) maxY = pt.y;
        }
      }
      if (!isFinite(minX)) return null;
      const pad = 10;
      minX -= pad; minY -= pad; maxX += pad; maxY += pad;
      const bw = Math.max(24, maxX - minX);
      const bh = Math.max(18, maxY - minY);
      const normStrokes = strokes.map((st) => ({
        color: st.color,
        width: Math.max(0.012, (st.width * padH) / Math.min(bw, bh) * 0.42),
        isPen: true,
        points: st.points.map((pt) => ({
          x: (pt.x - minX) / bw,
          y: (pt.y - minY) / bh,
          p: pt.p
        }))
      }));
      return { aspect: bw / bh, strokes: normStrokes };
    }

    function renderSavedRow() {
      if (!savedRow) return;
      const list = loadSavedSigs();
      savedRow.innerHTML = '';
      if (!list.length) return;
      list.forEach((item, idx) => {
        const chip = document.createElement('div');
        chip.className = 'sig-saved-chip';
        const c = document.createElement('canvas');
        c.width = 96; c.height = 38;
        const ctx = c.getContext('2d');
        const asp = Math.max(0.8, Math.min(4.5, item.aspect || 2.5));
        let dw = 84, dh = dw / asp;
        if (dh > 30) { dh = 30; dw = dh * asp; }
        const ox = (96 - dw) * 0.5, oy = (38 - dh) * 0.5;
        for (const st of (item.strokes || [])) {
          drawStrokeOnCtx(ctx, st, dw, dh, Math.min(dw, dh), ox, oy);
        }
        chip.appendChild(c);
        chip.title = t ? t('sig_use_tip') : '点击插入';
        chip.onclick = () => {
          insertNormalizedSig(item);
        };
        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'sig-saved-del';
        del.textContent = '×';
        del.onclick = (e) => {
          e.stopPropagation();
          const cur = loadSavedSigs();
          cur.splice(idx, 1);
          saveSavedSigs(cur);
          renderSavedRow();
        };
        chip.appendChild(del);
        savedRow.appendChild(chip);
      });
    }

    function insertNormalizedSig(norm) {
      if (!norm || !norm.strokes || !norm.strokes.length) return;
      const asp = Math.max(0.6, Math.min(6, norm.aspect || 2.5));
      const boxW = Math.min(0.42, Math.max(0.22, asp * 0.085));
      const boxH = Math.max(0.05, Math.min(0.26, boxW / asp * 1.15));
      const ann = {
        id: global.InksheetInk ? global.InksheetInk.uid() : ('sig_' + Date.now()),
        tool: 'signature',
        x: Math.max(0.05, (1 - boxW) * 0.5),
        y: Math.max(0.08, Math.min(0.75, 0.55 - boxH * 0.5)),
        w: boxW,
        h: boxH,
        opacity: 1,
        strokes: norm.strokes
      };
      if (typeof insertSignature === 'function') {
        const ok = insertSignature(ann);
        if (ok) {
          modal?.classList.remove('open');
          if (typeof setTool === 'function') setTool('select');
          if (toast && t) toast(t('t_sig_inserted'));
        }
      }
    }

    if (padCanvas) {
      const toLocal = (ev) => {
        const r = padCanvas.getBoundingClientRect();
        return { x: clamp(ev.clientX - r.left, 0, r.width), y: clamp(ev.clientY - r.top, 0, r.height) };
      };
      padCanvas.addEventListener('pointerdown', (ev) => {
        ev.preventDefault();
        try { padCanvas.setPointerCapture(ev.pointerId); } catch (_) {}
        const p = toLocal(ev);
        sigLastX = p.x; sigLastY = p.y;
        beginSigStroke(p.x, p.y, ev.timeStamp || performance.now());
      });
      padCanvas.addEventListener('pointermove', (ev) => {
        const p = toLocal(ev);
        sigLastX = p.x; sigLastY = p.y;
        if (!sigDrawing) return;
        moveSigStroke(p.x, p.y, ev.timeStamp || performance.now(), ev.pointerType === 'pen' ? ev.pressure : null);
      });
      padCanvas.addEventListener('pointerup', endSigStroke);
      padCanvas.addEventListener('pointercancel', endSigStroke);
      padCanvas.addEventListener('pointerleave', () => { if (!sigSpaceDown) endSigStroke(); });

      // Touchpad hold-Space support right inside the Signature Pad!
      window.addEventListener('keydown', (e) => {
        if (!modal || !modal.classList.contains('open')) return;
        if (isTextFocused()) return;
        if (e.code === 'Space' && !e.ctrlKey && !e.metaKey && !e.altKey) {
          e.preventDefault();
          if (sigSpaceDown || e.repeat) return;
          sigSpaceDown = true;
          beginSigStroke(sigLastX || padW * 0.2, sigLastY || padH * 0.55, e.timeStamp || performance.now());
        } else if (e.key === 'Escape') {
          endSigStroke();
          modal.classList.remove('open');
        }
      });
      window.addEventListener('keyup', (e) => {
        if (!sigSpaceDown || e.code !== 'Space') return;
        sigSpaceDown = false;
        endSigStroke();
      });
    }

    if (modal) {
      modal.querySelectorAll('[data-sig-color]').forEach((b) => {
        b.onclick = () => {
          sigColor = b.dataset.sigColor;
          modal.querySelectorAll('[data-sig-color]').forEach((x) => x.classList.toggle('active', x === b));
        };
      });
      modal.querySelectorAll('[data-sig-w]').forEach((b) => {
        b.onclick = () => {
          sigWeight = Number(b.dataset.sigW) || 0.011;
          modal.querySelectorAll('[data-sig-w]').forEach((x) => x.classList.toggle('active', x === b));
        };
      });
    }

    const openSigModal = () => {
      if (getMode && getMode() === 'empty') {
        if (toast && t) toast(t('t_open_doc_first') || '请先打开文档');
        return;
      }
      endTouchpadStroke();
      if (!modal) return;
      modal.classList.add('open');
      renderSavedRow();
      requestAnimationFrame(resizePad);
    };
    if (btnSig) btnSig.onclick = openSigModal;
    if (btnSigClose) btnSigClose.onclick = () => modal?.classList.remove('open');
    if (btnSigUndo) btnSigUndo.onclick = () => { sigStrokes.pop(); renderPad(); };
    if (btnSigClear) btnSigClear.onclick = () => { sigStrokes = []; curStroke = null; renderPad(); };
    if (btnSigSave) btnSigSave.onclick = () => {
      const norm = normalizeSignature(sigStrokes);
      if (!norm) return;
      const list = loadSavedSigs();
      list.unshift(norm);
      saveSavedSigs(list);
      renderSavedRow();
      if (toast && t) toast(t('t_sig_saved'));
    };
    if (btnSigInsert) btnSigInsert.onclick = () => {
      const norm = normalizeSignature(sigStrokes);
      if (!norm) return;
      insertNormalizedSig(norm);
    };
    window.addEventListener('resize', () => {
      if (modal && modal.classList.contains('open')) resizePad();
    });

    return {
      setTouchpadMode,
      isTouchpadMode: () => !!toolState.touchpadMode,
      openSignaturePad: openSigModal
    };
  }

  const api = { OneEuroFilter2D, speedToPressure, init };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.InksheetTouchpad = api;
})(typeof window !== 'undefined' ? window : globalThis);
