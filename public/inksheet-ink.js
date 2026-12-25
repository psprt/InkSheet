/**
 * InkSheet — Shared Low-Latency Vector Ink Engine (PDF Studio & Image Studio)
 * - Normalized [0..1] vector strokes (resolution & zoom independent!)
 * - Pointer Events + getCoalescedEvents() + quadratic midpoint Bezier smoothing
 * - Multiply-blend highlighter (underlying PDF text stays 100% sharp)
 * - Dual-mode vector eraser:
 *     * `eraser-stroke`  (removes entire touched object)
 *     * `eraser-partial` (splits touched polyline into crisp surviving sub-segments)
 * - Mosaic privacy redaction brush (Image mode)
 * - CJK-safe text annotations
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
    if (ann.tool === 'rect' || ann.tool === 'ellipse') {
      const minX = Math.min(ann.x1, ann.x2) - radius;
      const maxX = Math.max(ann.x1, ann.x2) + radius;
      const minY = Math.min(ann.y1, ann.y2) - radius;
      const maxY = Math.max(ann.y1, ann.y2) + radius;
      return nx >= minX && nx <= maxX && ny >= minY && ny <= maxY;
    }
    if (ann.tool === 'text') {
      const w = Math.max(0.06, (ann.text || '').length * 0.015);
      const h = Math.max(0.03, (ann.fontSize || 0.028) * 1.4);
      return nx >= ann.x - radius && nx <= ann.x + w + radius && ny >= ann.y - h - radius && ny <= ann.y + radius;
    }
    return false;
  }

  /**
   * Split a polyline stroke around eraser center (nx, ny) with radius r.
   * Returns array of surviving stroke objects (0, 1, or multiple pieces).
   */
  function splitStrokeByEraser(ann, nx, ny, radius) {
    if (ann.tool !== 'pen' && ann.tool !== 'highlighter' && ann.tool !== 'mosaic') {
      return hitTestAnnotation(ann, nx, ny, radius) ? [] : [ann];
    }
    const pts = ann.points || [];
    if (!pts.length) return [];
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

  function renderSmoothPath(ctx, pts, w, h) {
    if (!pts || !pts.length) return;
    ctx.beginPath();
    if (pts.length === 1) {
      ctx.arc(pts[0].x * w, pts[0].y * h, Math.max(0.5, ctx.lineWidth / 2), 0, Math.PI * 2);
      ctx.fill();
      return;
    }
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
    const bs = Math.max(6, Math.round((ann.blockSize || 12)));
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
  }

  function drawAnnotations(ctx, list, w, h, opts = {}) {
    const src = opts.sourceCanvas || null;
    ctx.clearRect(0, 0, w, h);
    if (!list || !list.length) return;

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
        renderSmoothPath(ctx, ann.points, w, h);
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
        ctx.textBaseline = 'alphabetic';
        const lines = String(ann.text || '').split('\n');
        lines.forEach((ln, idx) => ctx.fillText(ln, ann.x * w, ann.y * h + idx * fs * 1.25));
      }
      ctx.restore();
    }
  }

  /**
   * Bind an interactive ink canvas to an annotation array getter/setter.
   */
  function attachInkLayer(canvas, opts) {
    canvas.style.touchAction = 'none';
    const ctx = canvas.getContext('2d');
    let drawing = false;
    let activeAnn = null;
    let erasedSnapshot = null;

    const getState = opts.getToolState;
    const getList = opts.getAnnotations;
    const setList = opts.setAnnotations;
    const onCommit = opts.onCommit || (() => {});
    const onBeforeMutate = opts.onBeforeMutate || (() => {});
    const getSourceCanvas = opts.getSourceCanvas || (() => null);

    const redraw = () => {
      const list = activeAnn ? [...getList(), activeAnn] : getList();
      drawAnnotations(ctx, list, canvas.width, canvas.height, { sourceCanvas: getSourceCanvas() });
    };

    const toNorm = (ev) => {
      const r = canvas.getBoundingClientRect();
      return {
        x: Math.max(0, Math.min(1, (ev.clientX - r.left) / Math.max(1, r.width))),
        y: Math.max(0, Math.min(1, (ev.clientY - r.top) / Math.max(1, r.height))),
        p: ev.pressure && ev.pressure > 0 ? ev.pressure : 0.5
      };
    };

    canvas.addEventListener('pointerdown', (ev) => {
      const ts = getState();
      if (!ts || ts.tool === 'pan' || ts.tool === 'crop') return;
      if (ev.button && ev.button !== 0) return;
      const pt = toNorm(ev);

      if (ts.tool === 'text') {
        ev.preventDefault();
        const text = prompt('输入标注文字（支持中文）：');
        if (text && text.trim()) {
          onBeforeMutate();
          const ann = { id: uid(), tool: 'text', color: ts.color, fontSize: Math.max(0.022, ts.width * 6), opacity: ts.opacity, x: pt.x, y: pt.y, text: text.trim() };
          setList([...getList(), ann]);
          redraw();
          onCommit();
        }
        return;
      }

      canvas.setPointerCapture(ev.pointerId);
      drawing = true;

      if (ts.tool === 'eraser-stroke' || ts.tool === 'eraser-partial') {
        erasedSnapshot = getList().slice();
        const radius = Math.max(0.018, ts.width * 4);
        const cur = getList();
        const next = ts.tool === 'eraser-stroke'
          ? cur.filter((a) => !hitTestAnnotation(a, pt.x, pt.y, radius))
          : cur.flatMap((a) => splitStrokeByEraser(a, pt.x, pt.y, radius));
        if (next.length !== cur.length || JSON.stringify(next) !== JSON.stringify(cur)) {
          onBeforeMutate();
          setList(next);
          redraw();
        }
        return;
      }

      if (ts.tool === 'line' || ts.tool === 'arrow' || ts.tool === 'rect' || ts.tool === 'ellipse') {
        activeAnn = { id: uid(), tool: ts.tool, color: ts.color, width: ts.width, opacity: ts.opacity, x1: pt.x, y1: pt.y, x2: pt.x, y2: pt.y };
      } else {
        activeAnn = {
          id: uid(),
          tool: ts.tool,
          color: ts.color,
          width: ts.tool === 'mosaic' ? Math.max(0.024, ts.width * 6) : ts.width,
          blockSize: 12,
          opacity: ts.tool === 'highlighter' ? 0.36 : ts.opacity,
          points: [pt]
        };
      }
      redraw();
    });

    canvas.addEventListener('pointermove', (ev) => {
      if (!drawing) return;
      const ts = getState();
      const events = typeof ev.getCoalescedEvents === 'function' ? ev.getCoalescedEvents() : [ev];

      if (ts.tool === 'eraser-stroke' || ts.tool === 'eraser-partial') {
        const radius = Math.max(0.018, ts.width * 4);
        for (const ce of events) {
          const pt = toNorm(ce);
          const cur = getList();
          const next = ts.tool === 'eraser-stroke'
            ? cur.filter((a) => !hitTestAnnotation(a, pt.x, pt.y, radius))
            : cur.flatMap((a) => splitStrokeByEraser(a, pt.x, pt.y, radius));
          if (next.length !== cur.length || JSON.stringify(next) !== JSON.stringify(cur)) {
            if (erasedSnapshot) { onBeforeMutate(); erasedSnapshot = null; }
            setList(next);
          }
        }
        redraw();
        return;
      }

      if (!activeAnn) return;
      for (const ce of events) {
        const pt = toNorm(ce);
        if (activeAnn.tool === 'line' || activeAnn.tool === 'arrow' || activeAnn.tool === 'rect' || activeAnn.tool === 'ellipse') {
          activeAnn.x2 = pt.x;
          activeAnn.y2 = pt.y;
        } else {
          const prev = activeAnn.points[activeAnn.points.length - 1];
          if (Math.hypot(pt.x - prev.x, pt.y - prev.y) >= 0.0015) activeAnn.points.push(pt);
        }
      }
      redraw();
    });

    const end = () => {
      if (!drawing) return;
      drawing = false;
      const ts = getState();
      if (ts.tool === 'eraser-stroke' || ts.tool === 'eraser-partial') {
        erasedSnapshot = null;
        onCommit();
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

    return { redraw };
  }

  const api = { uid, hitTestAnnotation, splitStrokeByEraser, drawAnnotations, attachInkLayer };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.InksheetInk = api;
})(typeof window !== 'undefined' ? window : globalThis);
