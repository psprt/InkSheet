/**
 * InkSheet — Shared Low-Latency Vector Ink Engine (PDF Studio & Image Studio)
 * - Normalized [0..1] vector strokes (resolution & zoom independent)
 * - Pointer Events + getCoalescedEvents() + quadratic midpoint Bezier smoothing
 * - Multiply-blend highlighter (underlying PDF text stays 100% sharp)
 * - Inline floating textarea editor for CJK & multi-line text (no window.prompt)
 * - Dual-mode vector eraser:
 *     * `eraser-stroke`  (removes entire touched object)
 *     * `eraser-partial` (densifies segments & splits touched polyline cleanly)
 * - Live dashed eraser cursor ring & Shift-key angle/aspect snapping
 * - Touch-friendly `pan` / `crop` mode via setInteractive(enabled)
 * - Mosaic privacy redaction brush (Image mode)
 *
 * SPDX-License-Identifier: GPL-3.0-or-later
 */
(function (global) {
  'use strict';

  function uid() {
    return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
  }

  function distPointToSeg(px, py, ax, ay, bx, by) {
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    if (len2 <= 1e-10) return Math.hypot(px - ax, py - ay);
    const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
    return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
  }

  function hitTestAnnotation(ann, nx, ny, radius) {
    if (!ann) return false;
    if (ann.tool === 'pen' || ann.tool === 'highlighter' || ann.tool === 'mosaic') {
      const pts = ann.points || [];
      if (pts.length === 1) return Math.hypot(nx - pts[0].x, ny - pts[0].y) <= radius;
      for (let i = 1; i < pts.length; i++) {
        if (distPointToSeg(nx, ny, pts[i - 1].x, pts[i - 1].y, pts[i].x, pts[i].y) <= radius) return true;
      }
      return false;
    }
    if (ann.tool === 'line' || ann.tool === 'arrow') {
      return distPointToSeg(nx, ny, ann.x1, ann.y1, ann.x2, ann.y2) <= radius;
    }
    if (ann.tool === 'rect') {
      const minX = Math.min(ann.x1, ann.x2);
      const maxX = Math.max(ann.x1, ann.x2);
      const minY = Math.min(ann.y1, ann.y2);
      const maxY = Math.max(ann.y1, ann.y2);
      return (
        distPointToSeg(nx, ny, minX, minY, maxX, minY) <= radius ||
        distPointToSeg(nx, ny, maxX, minY, maxX, maxY) <= radius ||
        distPointToSeg(nx, ny, maxX, maxY, minX, maxY) <= radius ||
        distPointToSeg(nx, ny, minX, maxY, minX, minY) <= radius
      );
    }
    if (ann.tool === 'ellipse') {
      const cx = (ann.x1 + ann.x2) * 0.5;
      const cy = (ann.y1 + ann.y2) * 0.5;
      const rx = Math.max(1e-4, Math.abs(ann.x2 - ann.x1) * 0.5);
      const ry = Math.max(1e-4, Math.abs(ann.y2 - ann.y1) * 0.5);
      const dx = (nx - cx) / rx;
      const dy = (ny - cy) / ry;
      const normDist = Math.hypot(dx, dy);
      if (normDist < 1e-4) return Math.min(rx, ry) <= radius;
      const px = cx + (dx / normDist) * rx;
      const py = cy + (dy / normDist) * ry;
      return Math.hypot(nx - px, ny - py) <= radius;
    }
    if (ann.tool === 'text') {
      const lines = String(ann.text || '').split('\n');
      const maxLen = lines.reduce((m, ln) => Math.max(m, ln.length), 1);
      const fs = ann.fontSize || 0.028;
      const w = Math.max(0.06, maxLen * fs * 0.65);
      const totalH = Math.max(fs * 1.25, lines.length * fs * 1.25);
      return nx >= ann.x - radius && nx <= ann.x + w + radius && ny >= ann.y - radius && ny <= ann.y + totalH + radius;
    }
    return false;
  }

  /**
   * Densify sparse segments so partial erasing cleanly slices long/fast strokes.
   */
  function densifyPoints(pts, maxStep) {
    if (!pts || pts.length < 2) return pts ? pts.slice() : [];
    const out = [pts[0]];
    const step = Math.max(0.004, maxStep);
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1];
      const b = pts[i];
      const d = Math.hypot(b.x - a.x, b.y - a.y);
      if (d > step) {
        const n = Math.min(120, Math.ceil(d / step));
        for (let k = 1; k < n; k++) {
          const t = k / n;
          out.push({
            x: a.x + (b.x - a.x) * t,
            y: a.y + (b.y - a.y) * t,
            p: (a.p ?? 0.5) + ((b.p ?? 0.5) - (a.p ?? 0.5)) * t
          });
        }
      }
      out.push(b);
    }
    return out;
  }

  /**
   * Split a polyline stroke around eraser center (nx, ny) with radius r.
   * Returns array of surviving stroke objects (0, 1, or multiple pieces).
   */
  function splitStrokeByEraser(ann, nx, ny, radius) {
    if (ann.tool !== 'pen' && ann.tool !== 'highlighter' && ann.tool !== 'mosaic') {
      return hitTestAnnotation(ann, nx, ny, radius) ? [] : [ann];
    }
    const raw = ann.points || [];
    if (!raw.length) return [];
    const pts = densifyPoints(raw, Math.max(0.004, radius * 0.45));
    const pieces = [];
    let cur = [];
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      const hit = Math.hypot(p.x - nx, p.y - ny) <= radius;
      if (hit) {
        if (cur.length >= 2) pieces.push({ ...ann, id: uid(), points: cur });
        cur = [];
      } else {
        cur.push(p);
      }
    }
    if (cur.length >= 2) pieces.push({ ...ann, id: uid(), points: cur });
    return pieces;
  }

  function snapShapePoint(tool, x1, y1, x2, y2, w, h) {
    const dxPx = (x2 - x1) * w;
    const dyPx = (y2 - y1) * h;
    if (tool === 'line' || tool === 'arrow') {
      const len = Math.hypot(dxPx, dyPx);
      if (len < 1e-4) return { x: x2, y: y2 };
      const step = Math.PI / 12; // 15 deg
      const ang = Math.round(Math.atan2(dyPx, dxPx) / step) * step;
      return {
        x: Math.max(0, Math.min(1, x1 + (Math.cos(ang) * len) / Math.max(1, w))),
        y: Math.max(0, Math.min(1, y1 + (Math.sin(ang) * len) / Math.max(1, h)))
      };
    }
    if (tool === 'rect' || tool === 'ellipse') {
      const side = Math.max(Math.abs(dxPx), Math.abs(dyPx));
      const sx = dxPx < 0 ? -1 : 1;
      const sy = dyPx < 0 ? -1 : 1;
      return {
        x: Math.max(0, Math.min(1, x1 + (sx * side) / Math.max(1, w))),
        y: Math.max(0, Math.min(1, y1 + (sy * side) / Math.max(1, h)))
      };
    }
    return { x: x2, y: y2 };
  }

  function renderSmoothPath(ctx, pts, w, h, variableWidth = false, baseLw = 2) {
    if (!pts || !pts.length) return;
    if (pts.length === 1) {
      ctx.beginPath();
      const r = variableWidth ? Math.max(0.6, baseLw * (0.55 + (pts[0].p ?? 0.5) * 0.9) * 0.5) : Math.max(0.5, ctx.lineWidth / 2);
      ctx.arc(pts[0].x * w, pts[0].y * h, r, 0, Math.PI * 2);
      ctx.fill();
      return;
    }
    if (variableWidth && pts.some((pt) => pt.p !== undefined && Math.abs(pt.p - 0.5) > 0.04)) {
      let prevX = pts[0].x * w;
      let prevY = pts[0].y * h;
      for (let i = 1; i < pts.length; i++) {
        const curX = pts[i].x * w;
        const curY = pts[i].y * h;
        const pAvg = ((pts[i - 1].p ?? 0.5) + (pts[i].p ?? 0.5)) * 0.5;
        ctx.lineWidth = Math.max(0.9, baseLw * (0.5 + pAvg * 1.0));
        ctx.beginPath();
        ctx.moveTo(prevX, prevY);
        ctx.lineTo(curX, curY);
        ctx.stroke();
        prevX = curX;
        prevY = curY;
      }
      return;
    }
    ctx.beginPath();
    ctx.moveTo(pts[0].x * w, pts[0].y * h);
    for (let i = 1; i < pts.length - 1; i++) {
      const mx = ((pts[i].x + pts[i + 1].x) * 0.5) * w;
      const my = ((pts[i].y + pts[i + 1].y) * 0.5) * h;
      ctx.quadraticCurveTo(pts[i].x * w, pts[i].y * h, mx, my);
    }
    const last = pts[pts.length - 1];
    ctx.lineTo(last.x * w, last.y * h);
    ctx.stroke();
  }

  function drawMosaicStroke(ctx, ann, w, h, sourceCanvas) {
    if (!sourceCanvas || !sourceCanvas.width || !ann.points?.length) return;
    const bs = Math.max(6, Math.round(ann.blockSize || 12));
    const rad = Math.max(bs, Math.round(((ann.width || 0.03) * Math.min(w, h)) * 0.55));
    const sw = sourceCanvas.width;
    const sh = sourceCanvas.height;

    const tmp = document.createElement('canvas');
    const tw = Math.max(1, Math.round(w / bs));
    const th = Math.max(1, Math.round(h / bs));
    tmp.width = tw;
    tmp.height = th;
    const tctx = tmp.getContext('2d');
    tctx.drawImage(sourceCanvas, 0, 0, sw, sh, 0, 0, tw, th);

    ctx.save();
    ctx.beginPath();
    for (const p of ann.points) {
      ctx.moveTo(p.x * w + rad, p.y * h);
      ctx.arc(p.x * w, p.y * h, rad, 0, Math.PI * 2);
    }
    ctx.clip();
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(tmp, 0, 0, tw, th, 0, 0, w, h);
    ctx.restore();
    tmp.width = 0;
    tmp.height = 0;
  }

  function drawAnnotations(ctx, list, w, h, opts = {}) {
    const src = opts.sourceCanvas || null;
    ctx.clearRect(0, 0, w, h);
    if (list && list.length) {
      for (const ann of list) {
        if (!ann) continue;
        ctx.save();
        const baseUnit = Math.min(w, h);
        const pxWidth = Math.max(1.2, (ann.width || 0.004) * baseUnit);
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';

        if (ann.tool === 'mosaic') {
          drawMosaicStroke(ctx, ann, w, h, src);
          ctx.restore();
          continue;
        }

        if (ann.tool === 'highlighter') {
          ctx.globalCompositeOperation = 'multiply';
          ctx.globalAlpha = ann.opacity ?? 0.36;
          ctx.strokeStyle = ann.color || '#FACC15';
          ctx.fillStyle = ann.color || '#FACC15';
          ctx.lineWidth = Math.max(8, pxWidth * 3.4);
          ctx.lineCap = 'butt';
          renderSmoothPath(ctx, ann.points, w, h);
        } else if (ann.tool === 'pen') {
          ctx.globalAlpha = ann.opacity ?? 1;
          ctx.strokeStyle = ann.color || '#0284C7';
          ctx.fillStyle = ann.color || '#0284C7';
          ctx.lineWidth = pxWidth;
          renderSmoothPath(ctx, ann.points, w, h, !!ann.isPen, pxWidth);
        } else if (ann.tool === 'line' || ann.tool === 'arrow') {
          ctx.globalAlpha = ann.opacity ?? 1;
          ctx.strokeStyle = ann.color || '#DC2626';
          ctx.fillStyle = ann.color || '#DC2626';
          ctx.lineWidth = pxWidth;
          const x1 = ann.x1 * w, y1 = ann.y1 * h, x2 = ann.x2 * w, y2 = ann.y2 * h;
          ctx.beginPath();
          ctx.moveTo(x1, y1);
          ctx.lineTo(x2, y2);
          ctx.stroke();
          if (ann.tool === 'arrow') {
            const ang = Math.atan2(y2 - y1, x2 - x1);
            const head = Math.max(8, pxWidth * 4);
            ctx.beginPath();
            ctx.moveTo(x2, y2);
            ctx.lineTo(x2 - head * Math.cos(ang - 0.45), y2 - head * Math.sin(ang - 0.45));
            ctx.lineTo(x2 - head * Math.cos(ang + 0.45), y2 - head * Math.sin(ang + 0.45));
            ctx.closePath();
            ctx.fill();
          }
        } else if (ann.tool === 'rect') {
          ctx.globalAlpha = ann.opacity ?? 1;
          ctx.strokeStyle = ann.color || '#0284C7';
          ctx.lineWidth = pxWidth;
          const x = Math.min(ann.x1, ann.x2) * w;
          const y = Math.min(ann.y1, ann.y2) * h;
          ctx.strokeRect(x, y, Math.abs(ann.x2 - ann.x1) * w, Math.abs(ann.y2 - ann.y1) * h);
        } else if (ann.tool === 'ellipse') {
          ctx.globalAlpha = ann.opacity ?? 1;
          ctx.strokeStyle = ann.color || '#0284C7';
          ctx.lineWidth = pxWidth;
          const cx = ((ann.x1 + ann.x2) * 0.5) * w;
          const cy = ((ann.y1 + ann.y2) * 0.5) * h;
          const rx = Math.max(1, Math.abs(ann.x2 - ann.x1) * w * 0.5);
          const ry = Math.max(1, Math.abs(ann.y2 - ann.y1) * h * 0.5);
          ctx.beginPath();
          ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
          ctx.stroke();
        } else if (ann.tool === 'text') {
          ctx.globalAlpha = ann.opacity ?? 1;
          ctx.fillStyle = ann.color || '#DC2626';
          const fs = Math.max(12, Math.round((ann.fontSize || 0.026) * baseUnit));
          ctx.font = `600 ${fs}px -apple-system, BlinkMacSystemFont, "PingFang SC", "Noto Sans SC", "Microsoft YaHei", sans-serif`;
          ctx.textBaseline = 'top';
          const lines = String(ann.text || '').split('\n');
          lines.forEach((ln, idx) => ctx.fillText(ln, ann.x * w, ann.y * h + idx * fs * 1.25));
        }
        ctx.restore();
      }
    }

    if (opts.eraserCursor) {
      const ec = opts.eraserCursor;
      const rPx = Math.max(6, ec.radius * Math.min(w, h));
      ctx.save();
      ctx.strokeStyle = ec.mode === 'eraser-stroke' ? 'rgba(220, 38, 38, 0.85)' : 'rgba(2, 132, 199, 0.85)';
      ctx.fillStyle = ec.mode === 'eraser-stroke' ? 'rgba(220, 38, 38, 0.08)' : 'rgba(2, 132, 199, 0.08)';
      ctx.lineWidth = Math.max(1.2, Math.min(w, h) * 0.0022);
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.arc(ec.x * w, ec.y * h, rPx, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }
  }

  function getEraserRadius(ts) {
    return Math.max(0.006, Math.min(0.08, Number(ts?.eraserRadius) || 0.022));
  }

  function isPalmTouch(ev) {
    // Normal single fingers on ThinkPad/ChromeOS/Windows touchscreens often report 40-75px;
    // only reject genuine resting palm contacts (> 96px).
    return ev.pointerType === 'touch' && ((ev.width && ev.width > 96) || (ev.height && ev.height > 96));
  }

  /**
   * Inline floating textarea editor (replaces window.prompt).
   */
  function openInlineTextEditor(canvas, pt, ts, onDone) {
    const parent = canvas.parentElement;
    if (!parent) return null;
    const prev = parent.querySelector('.ink-inline-text');
    if (prev) prev.remove();

    const r = canvas.getBoundingClientRect();
    const fontSizeNorm = Math.max(0.024, (ts.width || 0.004) * 6);
    const fontPx = Math.max(13, Math.round(fontSizeNorm * Math.min(r.width || 400, r.height || 400)));

    const ta = document.createElement('textarea');
    ta.className = 'ink-inline-text';
    ta.rows = 1;
    ta.placeholder = (global.InksheetI18n && global.InksheetI18n.t('inline_ph')) || '输入文字...';
    ta.style.left = `${Math.min(82, pt.x * 100)}%`;
    ta.style.top = `${Math.max(0, Math.min(88, pt.y * 100))}%`;
    ta.style.color = ts.color || '#DC2626';
    ta.style.fontSize = `${fontPx}px`;

    const autoSize = () => {
      ta.style.height = 'auto';
      ta.style.height = `${Math.max(fontPx * 1.45, ta.scrollHeight)}px`;
    };

    let finished = false;
    const finish = (commit) => {
      if (finished) return;
      finished = true;
      const val = commit ? ta.value.trim() : '';
      ta.remove();
      if (val && typeof onDone === 'function') {
        onDone({
          id: uid(),
          tool: 'text',
          color: ts.color || '#DC2626',
          fontSize: fontSizeNorm,
          opacity: ts.opacity ?? 1,
          x: pt.x,
          y: pt.y,
          text: val
        });
      }
    };

    ta.addEventListener('pointerdown', (e) => e.stopPropagation());
    ta.addEventListener('input', autoSize);
    ta.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape') {
        e.preventDefault();
        finish(false);
      } else if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        finish(true);
      }
    });
    ta.addEventListener('blur', () => finish(true));

    parent.appendChild(ta);
    autoSize();
    setTimeout(() => { try { ta.focus(); } catch (_) {} }, 0);
    return ta;
  }

  // Leak-proof global touch tracker so two-finger pinch-zoom ALWAYS aborts stray single-finger ink
  // while stale/lost touch IDs can never permanently block desktop touchscreen finger drawing.
  const globalActiveTouches = new Map();
  const activeInkCancelers = new Set();
  const pruneStaleTouches = () => {
    const now = performance.now();
    for (const [id, ts] of globalActiveTouches) {
      if (now - ts > 6000) globalActiveTouches.delete(id);
    }
  };
  if (typeof window !== 'undefined') {
    window.addEventListener('pointerdown', (e) => {
      if (e.pointerType !== 'touch') return;
      pruneStaleTouches();
      globalActiveTouches.set(e.pointerId, performance.now());
      if (globalActiveTouches.size >= 2) {
        for (const cancelFn of activeInkCancelers) cancelFn();
      }
    }, { capture: true, passive: true });
    const dropTouch = (e) => {
      if (e.pointerType === 'touch') globalActiveTouches.delete(e.pointerId);
    };
    window.addEventListener('pointerup', dropTouch, { capture: true, passive: true });
    window.addEventListener('pointercancel', dropTouch, { capture: true, passive: true });
    window.addEventListener('blur', () => globalActiveTouches.clear());
    window.addEventListener('touchend', (e) => {
      if (!e.touches || e.touches.length === 0) globalActiveTouches.clear();
    }, { capture: true, passive: true });
    window.addEventListener('touchcancel', (e) => {
      if (!e.touches || e.touches.length === 0) globalActiveTouches.clear();
    }, { capture: true, passive: true });
  }

  const cancelActiveTouch = () => {
    for (const cancelFn of activeInkCancelers) cancelFn();
  };

  /**
   * Bind an interactive ink canvas to an annotation array getter/setter.
   */
  function attachInkLayer(canvas, opts) {
    canvas.style.touchAction = 'none';
    const ctx = canvas.getContext('2d');
    let drawing = false;
    let activeTool = 'pen';
    let activeAnn = null;
    let erasedSnapshot = null;
    let touchErasePending = null;
    let penRightState = null;
    let hoverPt = null;
    let activePointerId = null;

    const getState = opts.getToolState;
    const getList = opts.getAnnotations;
    const setList = opts.setAnnotations;
    const onCommit = opts.onCommit || (() => {});
    const onBeforeMutate = opts.onBeforeMutate || (() => {});
    const getSourceCanvas = opts.getSourceCanvas || (() => null);
    const getScrollContainer = opts.getScrollContainer || (() => canvas.closest('.pdf-viewport, .img-stage'));
    const onPenContextMenu = opts.onPenContextMenu || null;

    const abortActiveTouch = () => {
      if (!drawing) return;
      drawing = false;
      activeAnn = null;
      erasedSnapshot = null;
      touchErasePending = null;
      activePointerId = null;
      redraw();
    };
    activeInkCancelers.add(abortActiveTouch);

    const redraw = () => {
      if (!canvas.width || !canvas.height) return;
      const ts = getState();
      const isEraserMode = (drawing && (activeTool === 'eraser-stroke' || activeTool === 'eraser-partial'))
        || (ts && (ts.tool === 'eraser-stroke' || ts.tool === 'eraser-partial'));
      const modeName = drawing && (activeTool === 'eraser-stroke' || activeTool === 'eraser-partial') ? activeTool : ts?.tool;
      const eraserCursor = (isEraserMode && hoverPt)
        ? { x: hoverPt.x, y: hoverPt.y, radius: getEraserRadius(ts), mode: modeName }
        : null;
      const list = activeAnn ? [...getList(), activeAnn] : getList();
      drawAnnotations(ctx, list, canvas.width, canvas.height, {
        sourceCanvas: getSourceCanvas(),
        eraserCursor
      });
    };

    const setInteractive = (enabled) => {
      canvas.style.pointerEvents = enabled ? 'auto' : 'none';
      if (!enabled) {
        // Explicit pan-x pan-y (NO pinch-zoom) so our Touch pinch handler owns 2-finger zoom
        canvas.style.touchAction = 'pan-x pan-y';
        if (hoverPt) { hoverPt = null; redraw(); }
      } else {
        canvas.style.touchAction = 'none';
      }
    };

    const toNorm = (ev) => {
      const r = canvas.getBoundingClientRect();
      return {
        x: Math.max(0, Math.min(1, (ev.clientX - r.left) / Math.max(1, r.width))),
        y: Math.max(0, Math.min(1, (ev.clientY - r.top) / Math.max(1, r.height))),
        p: ev.pressure && ev.pressure > 0 ? ev.pressure : 0.5
      };
    };

    canvas.addEventListener('contextmenu', (ev) => ev.preventDefault());
    canvas.addEventListener('touchstart', (ev) => {
      const ts = getState();
      if (!ts || ts.tool === 'pan' || ts.tool === 'crop') return;
      if (ev.touches && ev.touches.length === 1) ev.preventDefault();
    }, { passive: false });

    const runEraserAt = (mode, pt, radius) => {
      const cur = getList();
      const next = mode === 'eraser-stroke'
        ? cur.filter((a) => !hitTestAnnotation(a, pt.x, pt.y, radius))
        : cur.flatMap((a) => splitStrokeByEraser(a, pt.x, pt.y, radius));
      if (next.length !== cur.length || JSON.stringify(next) !== JSON.stringify(cur)) {
        if (erasedSnapshot) { onBeforeMutate(); erasedSnapshot = null; }
        setList(next);
        return true;
      }
      return false;
    };

    canvas.addEventListener('pointerdown', (ev) => {
      const ts = getState();
      if (!ts || ts.tool === 'pan' || ts.tool === 'crop') return;

      // Wacom / ThinkPad Yoga / Surface / S-Pen barrel buttons
      const isPen = ev.pointerType === 'pen';
      const isPenEraser = isPen && (((ev.buttons || 0) & 32) !== 0 || ev.button === 5);
      const isPenRight = isPen && (((ev.buttons || 0) & 2) !== 0 || ev.button === 2);
      const isMiddlePan = ev.button === 1;

      if (isPenRight || isMiddlePan) {
        ev.preventDefault();
        try { canvas.setPointerCapture(ev.pointerId); } catch (_) {}
        const sc = getScrollContainer();
        penRightState = {
          pointerId: ev.pointerId,
          startX: ev.clientX,
          startY: ev.clientY,
          lastX: ev.clientX,
          lastY: ev.clientY,
          startTime: performance.now(),
          moved: false,
          isPenRight,
          scrollEl: sc
        };
        return;
      }

      if (!isPenEraser && ev.pointerType === 'mouse' && ev.button && ev.button !== 0) return;

      // Edge-swipe guard & multi-touch pinch guard
      if (ev.pointerType === 'touch') {
        if (ev.clientX <= 24 || ev.clientX >= window.innerWidth - 24) return;
        if (isPalmTouch(ev)) return;
        pruneStaleTouches();
        if (globalActiveTouches.size >= 2) {
          abortActiveTouch();
          return;
        }
        ev.preventDefault();
      } else if (isPen) {
        ev.preventDefault();
      }

      const effectiveTool = isPenEraser
        ? (ts.tool === 'eraser-stroke' ? 'eraser-stroke' : 'eraser-partial')
        : ts.tool;
      const pt = toNorm(ev);

      if (effectiveTool === 'text') {
        ev.preventDefault();
        openInlineTextEditor(canvas, pt, ts, (ann) => {
          onBeforeMutate();
          setList([...getList(), ann]);
          redraw();
          onCommit();
        });
        return;
      }

      try { canvas.setPointerCapture(ev.pointerId); } catch (_) {}
      drawing = true;
      activeTool = effectiveTool;
      activePointerId = ev.pointerId;
      hoverPt = pt;

      if (effectiveTool === 'eraser-stroke' || effectiveTool === 'eraser-partial') {
        erasedSnapshot = getList().slice();
        if (ev.pointerType === 'touch') {
          // Defer touch erasing until dragged past 6px so 2-finger pinch never erases strokes
          touchErasePending = { x: ev.clientX, y: ev.clientY, pt, mode: effectiveTool };
        } else {
          runEraserAt(effectiveTool, pt, getEraserRadius(ts));
        }
        redraw();
        return;
      }

      if (effectiveTool === 'line' || effectiveTool === 'arrow' || effectiveTool === 'rect' || effectiveTool === 'ellipse') {
        activeAnn = { id: uid(), tool: effectiveTool, color: ts.color, width: ts.width, opacity: ts.opacity ?? 1, x1: pt.x, y1: pt.y, x2: pt.x, y2: pt.y };
      } else {
        activeAnn = {
          id: uid(),
          tool: effectiveTool,
          isPen: isPen && effectiveTool === 'pen',
          color: ts.color,
          width: effectiveTool === 'mosaic' ? Math.max(0.024, ts.width * 6) : ts.width,
          blockSize: 12,
          opacity: effectiveTool === 'highlighter' ? Math.min(0.55, (ts.opacity ?? 1) * 0.42) : (ts.opacity ?? 1),
          points: [pt]
        };
      }
      redraw();
    });

    canvas.addEventListener('pointermove', (ev) => {
      if (penRightState && ev.pointerId === penRightState.pointerId) {
        const dx = ev.clientX - penRightState.lastX;
        const dy = ev.clientY - penRightState.lastY;
        penRightState.lastX = ev.clientX;
        penRightState.lastY = ev.clientY;
        if (Math.hypot(ev.clientX - penRightState.startX, ev.clientY - penRightState.startY) > 6) {
          penRightState.moved = true;
        }
        if (penRightState.moved && penRightState.scrollEl) {
          penRightState.scrollEl.scrollLeft -= dx;
          penRightState.scrollEl.scrollTop -= dy;
        }
        return;
      }

      const ts = getState();
      if (!ts) return;
      if (ev.pointerType === 'touch') {
        pruneStaleTouches();
        if (globalActiveTouches.size >= 2) {
          abortActiveTouch();
          return;
        }
      }
      const isEraser = (drawing ? activeTool : ts.tool) === 'eraser-stroke' || (drawing ? activeTool : ts.tool) === 'eraser-partial';

      if (!drawing) {
        if (isEraser && ev.pointerType !== 'touch') {
          hoverPt = toNorm(ev);
          redraw();
        }
        return;
      }
      if (activePointerId !== null && ev.pointerId !== activePointerId) return;

      const events = typeof ev.getCoalescedEvents === 'function' ? ev.getCoalescedEvents() : [ev];

      if (isEraser) {
        const radius = getEraserRadius(ts);
        if (touchErasePending) {
          if (Math.hypot(ev.clientX - touchErasePending.x, ev.clientY - touchErasePending.y) < 6) return;
          runEraserAt(touchErasePending.mode, touchErasePending.pt, radius);
          touchErasePending = null;
        }
        for (const ce of events) {
          const pt = toNorm(ce);
          hoverPt = pt;
          runEraserAt(activeTool, pt, radius);
        }
        redraw();
        return;
      }

      if (!activeAnn) return;
      for (const ce of events) {
        const pt = toNorm(ce);
        if (activeAnn.tool === 'line' || activeAnn.tool === 'arrow' || activeAnn.tool === 'rect' || activeAnn.tool === 'ellipse') {
          if (ev.shiftKey) {
            const sn = snapShapePoint(activeAnn.tool, activeAnn.x1, activeAnn.y1, pt.x, pt.y, canvas.width, canvas.height);
            activeAnn.x2 = sn.x;
            activeAnn.y2 = sn.y;
          } else {
            activeAnn.x2 = pt.x;
            activeAnn.y2 = pt.y;
          }
        } else {
          const prev = activeAnn.points[activeAnn.points.length - 1];
          if (Math.hypot(pt.x - prev.x, pt.y - prev.y) >= 0.0015) activeAnn.points.push(pt);
        }
      }
      redraw();
    });

    canvas.addEventListener('pointerleave', () => {
      if (hoverPt && !drawing) {
        hoverPt = null;
        redraw();
      }
    });

    const end = (ev) => {
      if (penRightState && (!ev || ev.pointerId === penRightState.pointerId)) {
        const st = penRightState;
        penRightState = null;
        if (st.isPenRight && !st.moved && performance.now() - st.startTime < 350 && typeof onPenContextMenu === 'function') {
          onPenContextMenu(st.lastX, st.lastY);
        }
        return;
      }
      if (activePointerId !== null && ev && ev.pointerId !== activePointerId) return;
      if (!drawing) return;
      const modeUsed = activeTool;
      drawing = false;
      activePointerId = null;
      if (modeUsed === 'eraser-stroke' || modeUsed === 'eraser-partial') {
        const didCommit = !erasedSnapshot;
        erasedSnapshot = null;
        touchErasePending = null;
        redraw();
        if (didCommit) onCommit();
        return;
      }
      if (activeAnn) {
        const done = activeAnn;
        activeAnn = null;
        onBeforeMutate();
        setList([...getList(), done]);
        redraw();
        onCommit();
      }
    };
    canvas.addEventListener('pointerup', end);
    canvas.addEventListener('pointercancel', end);

    return { redraw, setInteractive, destroy: () => activeInkCancelers.delete(abortActiveTouch) };
  }

  const api = { uid, hitTestAnnotation, splitStrokeByEraser, drawAnnotations, openInlineTextEditor, attachInkLayer, cancelActiveTouch };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.InksheetInk = api;
})(typeof window !== 'undefined' ? window : globalThis);
