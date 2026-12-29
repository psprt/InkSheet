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
    if (ann.tool === 'signature') {
      return nx >= ann.x - radius && nx <= ann.x + ann.w + radius && ny >= ann.y - radius && ny <= ann.y + ann.h + radius;
    }
    return false;
  }

  /**
   * Compute tight normalized [0..1] bounding box for any annotation object.
   */
  function getAnnotationBounds(ann, w = 1000, h = 1000, ctx = null) {
    if (!ann) return null;
    const baseUnit = Math.min(Math.max(1, w), Math.max(1, h));
    if (ann.tool === 'pen' || ann.tool === 'highlighter' || ann.tool === 'mosaic') {
      const pts = ann.points || [];
      if (!pts.length) return null;
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const p of pts) {
        if (p.x < minX) minX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.x > maxX) maxX = p.x;
        if (p.y > maxY) maxY = p.y;
      }
      const pad = Math.max(0.008, (ann.width || 0.004) * (ann.tool === 'highlighter' ? 2.0 : 0.9));
      minX = Math.max(0, minX - pad);
      minY = Math.max(0, minY - pad);
      maxX = Math.min(1, maxX + pad);
      maxY = Math.min(1, maxY + pad);
      return { x: minX, y: minY, w: Math.max(0.012, maxX - minX), h: Math.max(0.012, maxY - minY) };
    }
    if (ann.tool === 'line' || ann.tool === 'arrow' || ann.tool === 'rect' || ann.tool === 'ellipse') {
      const minX = Math.min(ann.x1, ann.x2);
      const maxX = Math.max(ann.x1, ann.x2);
      const minY = Math.min(ann.y1, ann.y2);
      const maxY = Math.max(ann.y1, ann.y2);
      return { x: minX, y: minY, w: Math.max(0.01, maxX - minX), h: Math.max(0.01, maxY - minY) };
    }
    if (ann.tool === 'text') {
      const lines = String(ann.text || '').split('\n');
      const fsPx = Math.max(12, Math.round((ann.fontSize || 0.026) * baseUnit));
      let maxWPx = 24;
      if (ctx) {
        ctx.save();
        ctx.font = `600 ${fsPx}px -apple-system, BlinkMacSystemFont, "PingFang SC", "Noto Sans SC", "Microsoft YaHei", sans-serif`;
        maxWPx = lines.reduce((m, ln) => Math.max(m, ctx.measureText(ln || ' ').width), 20);
        ctx.restore();
      } else {
        const approx = lines.reduce((m, ln) => {
          let units = 0;
          for (const ch of ln) units += ch.charCodeAt(0) > 255 ? 1.02 : 0.6;
          return Math.max(m, units);
        }, 1);
        maxWPx = Math.max(20, approx * fsPx);
      }
      const totalHPx = Math.max(fsPx * 1.25, lines.length * fsPx * 1.25);
      const nw = Math.max(0.025, maxWPx / Math.max(1, w));
      const nh = Math.max(0.02, totalHPx / Math.max(1, h));
      return { x: ann.x, y: ann.y, w: nw, h: nh };
    }
    if (ann.tool === 'signature') {
      return { x: ann.x, y: ann.y, w: Math.max(0.02, ann.w || 0.2), h: Math.max(0.02, ann.h || 0.08) };
    }
    return null;
  }

  /**
   * Generous hit test for `select` tool (grabs inside rect/ellipse/text, near lines/strokes).
   */
  function hitTestSelect(ann, nx, ny, w = 1000, h = 1000, ctx = null, radius = 0.018) {
    if (!ann) return false;
    const r = Math.max(0.016, radius);
    if (ann.tool === 'text' || ann.tool === 'signature') {
      const b = getAnnotationBounds(ann, w, h, ctx);
      if (!b) return false;
      const pad = 0.01;
      return nx >= b.x - pad && nx <= b.x + b.w + pad && ny >= b.y - pad && ny <= b.y + b.h + pad;
    }
    if (ann.tool === 'rect') {
      const minX = Math.min(ann.x1, ann.x2), maxX = Math.max(ann.x1, ann.x2);
      const minY = Math.min(ann.y1, ann.y2), maxY = Math.max(ann.y1, ann.y2);
      return nx >= minX - r && nx <= maxX + r && ny >= minY - r && ny <= maxY + r;
    }
    if (ann.tool === 'ellipse') {
      const cx = (ann.x1 + ann.x2) * 0.5;
      const cy = (ann.y1 + ann.y2) * 0.5;
      const rx = Math.max(0.012, Math.abs(ann.x2 - ann.x1) * 0.5 + r);
      const ry = Math.max(0.012, Math.abs(ann.y2 - ann.y1) * 0.5 + r);
      const dx = (nx - cx) / rx;
      const dy = (ny - cy) / ry;
      return dx * dx + dy * dy <= 1.05;
    }
    return hitTestAnnotation(ann, nx, ny, r);
  }

  function getSelectionHandles(ann, bounds) {
    if (!ann || !bounds) return [];
    if (ann.tool === 'line' || ann.tool === 'arrow') {
      return [
        { id: 'p1', x: ann.x1, y: ann.y1, cursor: 'move' },
        { id: 'p2', x: ann.x2, y: ann.y2, cursor: 'move' }
      ];
    }
    if (ann.tool === 'text') {
      return [
        { id: 'se', x: bounds.x + bounds.w, y: bounds.y + bounds.h, cursor: 'nwse-resize' }
      ];
    }
    return [
      { id: 'nw', x: bounds.x, y: bounds.y, cursor: 'nwse-resize' },
      { id: 'ne', x: bounds.x + bounds.w, y: bounds.y, cursor: 'nesw-resize' },
      { id: 'sw', x: bounds.x, y: bounds.y + bounds.h, cursor: 'nesw-resize' },
      { id: 'se', x: bounds.x + bounds.w, y: bounds.y + bounds.h, cursor: 'nwse-resize' }
    ];
  }

  function cloneAnn(ann) {
    return JSON.parse(JSON.stringify(ann));
  }

  function translateAnnotation(ann, dx, dy, bounds = null) {
    const out = cloneAnn(ann);
    const b = bounds || getAnnotationBounds(ann);
    let cdx = dx, cdy = dy;
    if (b) {
      cdx = Math.max(-b.x, Math.min(1 - (b.x + b.w), dx));
      cdy = Math.max(-b.y, Math.min(1 - (b.y + b.h), dy));
    }
    if (out.tool === 'text' || out.tool === 'signature') {
      out.x = Math.max(0, Math.min(0.98, out.x + cdx));
      out.y = Math.max(0, Math.min(0.98, out.y + cdy));
    } else if (out.tool === 'line' || out.tool === 'arrow' || out.tool === 'rect' || out.tool === 'ellipse') {
      out.x1 = Math.max(0, Math.min(1, out.x1 + cdx));
      out.y1 = Math.max(0, Math.min(1, out.y1 + cdy));
      out.x2 = Math.max(0, Math.min(1, out.x2 + cdx));
      out.y2 = Math.max(0, Math.min(1, out.y2 + cdy));
    } else if (Array.isArray(out.points)) {
      out.points = out.points.map((p) => ({
        ...p,
        x: Math.max(0, Math.min(1, p.x + cdx)),
        y: Math.max(0, Math.min(1, p.y + cdy))
      }));
    }
    return out;
  }

  function resizeAnnotation(startAnn, startBounds, handle, pt, canvasW = 1000, canvasH = 1000, shiftKey = false) {
    const out = cloneAnn(startAnn);
    const nx = Math.max(0, Math.min(1, pt.x));
    const ny = Math.max(0, Math.min(1, pt.y));

    if (out.tool === 'line' || out.tool === 'arrow') {
      if (handle === 'p1') {
        const sn = shiftKey ? snapShapePoint(out.tool, out.x2, out.y2, nx, ny, canvasW, canvasH) : { x: nx, y: ny };
        out.x1 = sn.x; out.y1 = sn.y;
      } else {
        const sn = shiftKey ? snapShapePoint(out.tool, out.x1, out.y1, nx, ny, canvasW, canvasH) : { x: nx, y: ny };
        out.x2 = sn.x; out.y2 = sn.y;
      }
      return out;
    }

    if (out.tool === 'text') {
      const startH = Math.max(0.015, startBounds?.h || 0.04);
      const newH = Math.max(0.015, ny - out.y);
      const newW = Math.max(0.02, nx - out.x);
      const scaleX = newW / Math.max(0.02, startBounds?.w || 0.08);
      const scaleY = newH / startH;
      const scale = Math.max(scaleX, scaleY);
      const baseFs = startAnn.fontSize || 0.026;
      out.fontSize = Math.max(0.012, Math.min(0.14, baseFs * scale));
      return out;
    }

    if (!startBounds) return out;
    const x0 = startBounds.x;
    const y0 = startBounds.y;
    const x1 = startBounds.x + startBounds.w;
    const y1 = startBounds.y + startBounds.h;

    let ax = handle.includes('w') ? x1 : x0;
    let ay = handle.includes('n') ? y1 : y0;
    let bx = nx;
    let by = ny;
    if (shiftKey && (out.tool === 'rect' || out.tool === 'ellipse')) {
      const sn = snapShapePoint(out.tool, ax, ay, bx, by, canvasW, canvasH);
      bx = sn.x; by = sn.y;
    }
    const minX = Math.min(ax, bx), maxX = Math.max(ax, bx);
    const minY = Math.min(ay, by), maxY = Math.max(ay, by);

    if (out.tool === 'rect' || out.tool === 'ellipse') {
      out.x1 = minX; out.y1 = minY;
      out.x2 = Math.max(minX + 0.008, maxX);
      out.y2 = Math.max(minY + 0.008, maxY);
      return out;
    }

    if (out.tool === 'signature') {
      const aspect = Math.max(0.25, (startBounds.w || 0.2) / Math.max(0.01, startBounds.h || 0.08));
      let tw = Math.max(0.03, maxX - minX);
      let th = Math.max(0.02, maxY - minY);
      // Preserve signature aspect ratio by default so signatures never squash
      if (!shiftKey) {
        if (tw / th > aspect) tw = th * aspect;
        else th = tw / aspect;
      }
      out.x = handle.includes('w') ? Math.max(0, x1 - tw) : minX;
      out.y = handle.includes('n') ? Math.max(0, y1 - th) : minY;
      out.w = Math.min(1 - out.x, tw);
      out.h = Math.min(1 - out.y, th);
      return out;
    }

    if (Array.isArray(out.points) && startAnn.points?.length) {
      const oldW = Math.max(1e-4, startBounds.w);
      const oldH = Math.max(1e-4, startBounds.h);
      const targetW = Math.max(0.01, maxX - minX);
      const targetH = Math.max(0.01, maxY - minY);
      out.points = startAnn.points.map((p) => ({
        ...p,
        x: Math.max(0, Math.min(1, minX + ((p.x - x0) / oldW) * targetW)),
        y: Math.max(0, Math.min(1, minY + ((p.y - y0) / oldH) * targetH))
      }));
      return out;
    }
    return out;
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
        } else if (ann.tool === 'signature' && Array.isArray(ann.strokes)) {
          ctx.globalAlpha = ann.opacity ?? 1;
          const ox = (ann.x || 0) * w;
          const oy = (ann.y || 0) * h;
          const bw = Math.max(4, (ann.w || 0.2) * w);
          const bh = Math.max(4, (ann.h || 0.08) * h);
          const sBase = Math.min(bw, bh);
          ctx.save();
          ctx.translate(ox, oy);
          for (const st of ann.strokes) {
            if (!st || !Array.isArray(st.points) || !st.points.length) continue;
            const lw = Math.max(1.1, (st.width || 0.028) * sBase);
            ctx.strokeStyle = st.color || '#15171C';
            ctx.fillStyle = st.color || '#15171C';
            ctx.lineWidth = lw;
            renderSmoothPath(ctx, st.points, bw, bh, st.isPen !== false, lw);
          }
          ctx.restore();
        }
        ctx.restore();
      }
    }

    if (opts.selectedId && list && list.length) {
      const selAnn = list.find((a) => a && a.id === opts.selectedId);
      if (selAnn) {
        const b = getAnnotationBounds(selAnn, w, h, ctx);
        if (b) {
          const baseUnit = Math.min(w, h);
          const padPx = Math.max(4, Math.min(8, baseUnit * 0.008));
          const hr = Math.max(5, Math.min(8, baseUnit * 0.01));
          ctx.save();
          ctx.strokeStyle = '#0284C7';
          ctx.lineWidth = Math.max(1.4, baseUnit * 0.0022);
          ctx.setLineDash([5, 4]);
          if (selAnn.tool === 'line' || selAnn.tool === 'arrow') {
            ctx.beginPath();
            ctx.moveTo(selAnn.x1 * w, selAnn.y1 * h);
            ctx.lineTo(selAnn.x2 * w, selAnn.y2 * h);
            ctx.stroke();
          } else {
            ctx.strokeRect(
              b.x * w - padPx,
              b.y * h - padPx,
              b.w * w + padPx * 2,
              b.h * h + padPx * 2
            );
          }
          ctx.setLineDash([]);
          const handles = getSelectionHandles(selAnn, b);
          for (const hd of handles) {
            const hx = hd.x * w + (selAnn.tool !== 'line' && selAnn.tool !== 'arrow'
              ? (hd.id.includes('w') ? -padPx : padPx) : 0);
            const hy = hd.y * h + (selAnn.tool !== 'line' && selAnn.tool !== 'arrow'
              ? (hd.id.includes('n') ? -padPx : padPx) : 0);
            ctx.beginPath();
            ctx.arc(hx, hy, hr, 0, Math.PI * 2);
            ctx.fillStyle = '#FFFFFF';
            ctx.fill();
            ctx.strokeStyle = '#0284C7';
            ctx.lineWidth = Math.max(1.6, baseUnit * 0.0025);
            ctx.stroke();
          }
          ctx.restore();
        }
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
   * Pass `existingAnn` to edit an existing text object in place.
   */
  function openInlineTextEditor(canvas, pt, ts, onDone, existingAnn = null) {
    const parent = canvas.parentElement;
    if (!parent) return null;
    const prev = parent.querySelector('.ink-inline-text');
    if (prev) prev.remove();

    const r = canvas.getBoundingClientRect();
    const fontSizeNorm = existingAnn
      ? (existingAnn.fontSize || 0.026)
      : Math.max(0.024, (ts.width || 0.004) * 6);
    const fontPx = Math.max(13, Math.round(fontSizeNorm * Math.min(r.width || 400, r.height || 400)));
    const startX = existingAnn ? existingAnn.x : pt.x;
    const startY = existingAnn ? existingAnn.y : pt.y;
    const color = existingAnn ? (existingAnn.color || ts.color || '#DC2626') : (ts.color || '#DC2626');

    const ta = document.createElement('textarea');
    ta.className = 'ink-inline-text';
    ta.rows = 1;
    ta.value = existingAnn ? String(existingAnn.text || '') : '';
    ta.placeholder = (global.InksheetI18n && global.InksheetI18n.t('inline_ph')) || '输入文字...';
    ta.style.left = `${Math.min(82, startX * 100)}%`;
    ta.style.top = `${Math.max(0, Math.min(88, startY * 100))}%`;
    ta.style.color = color;
    ta.style.fontSize = `${fontPx}px`;

    const autoSize = () => {
      ta.style.height = 'auto';
      ta.style.height = `${Math.max(fontPx * 1.45, ta.scrollHeight)}px`;
    };

    let finished = false;
    const finish = (commit) => {
      if (finished) return;
      finished = true;
      const val = commit ? ta.value.trim() : (existingAnn ? existingAnn.text : '');
      ta.remove();
      if (existingAnn) {
        if (commit && typeof onDone === 'function') {
          if (!val) onDone({ ...existingAnn, __delete: true });
          else if (val !== existingAnn.text) onDone({ ...existingAnn, text: val });
        }
        return;
      }
      if (val && typeof onDone === 'function') {
        onDone({
          id: uid(),
          tool: 'text',
          color: ts.color || '#DC2626',
          fontSize: fontSizeNorm,
          opacity: ts.opacity ?? 1,
          x: startX,
          y: startY,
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
    setTimeout(() => {
      try {
        ta.focus();
        if (existingAnn) ta.setSelectionRange(ta.value.length, ta.value.length);
      } catch (_) {}
    }, 0);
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

  // Shared single-object selection registry across all PDF pages & Image canvas
  let activeSelection = null; // { ctrl, id }
  const clearSelection = () => {
    if (!activeSelection) return false;
    const prev = activeSelection;
    activeSelection = null;
    if (prev.ctrl && prev.ctrl._setSelectedIdLocal) prev.ctrl._setSelectedIdLocal(null);
    return true;
  };
  const getSelection = () => activeSelection ? { id: activeSelection.id, ctrl: activeSelection.ctrl } : null;
  const deleteSelected = () => {
    if (!activeSelection || !activeSelection.ctrl) return false;
    return activeSelection.ctrl.deleteSelected();
  };
  const nudgeSelected = (dx, dy) => {
    if (!activeSelection || !activeSelection.ctrl) return false;
    return activeSelection.ctrl.nudgeSelected(dx, dy);
  };
  const updateSelectedStyle = (partial) => {
    if (!activeSelection || !activeSelection.ctrl) return false;
    return activeSelection.ctrl.updateSelectedStyle(partial);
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
    let selectedId = null;
    let selectDrag = null; // { mode: 'move'|'resize', handle, startPt, startAnn, startBounds, pushedUndo, moved, pointerId, clientX, clientY }
    let lastTextTap = { id: null, time: 0 };
    let tpFilter = null;
    let tpLastP = 0.68;

    const getState = opts.getToolState;
    const getList = opts.getAnnotations;
    const setList = opts.setAnnotations;
    const onCommit = opts.onCommit || (() => {});
    const onBeforeMutate = opts.onBeforeMutate || (() => {});
    const getSourceCanvas = opts.getSourceCanvas || (() => null);
    const getScrollContainer = opts.getScrollContainer || (() => canvas.closest('.pdf-viewport, .img-stage'));
    const onPenContextMenu = opts.onPenContextMenu || null;

    let ctrlApi = null;

    const setSelectedIdLocal = (id) => {
      selectedId = id || null;
      redraw();
    };
    const setSelected = (id) => {
      if (id) {
        if (activeSelection && activeSelection.ctrl !== ctrlApi) {
          clearSelection();
        }
        selectedId = id;
        activeSelection = { ctrl: ctrlApi, id };
      } else {
        if (activeSelection && activeSelection.ctrl === ctrlApi) {
          activeSelection = null;
        }
        selectedId = null;
      }
      redraw();
    };

    const deleteSelectedLocal = () => {
      if (!selectedId) return false;
      const cur = getList();
      const idx = cur.findIndex((a) => a && a.id === selectedId);
      if (idx < 0) { setSelected(null); return false; }
      onBeforeMutate();
      setList(cur.filter((a) => a && a.id !== selectedId));
      setSelected(null);
      onCommit();
      return true;
    };

    const nudgeSelectedLocal = (dx, dy) => {
      if (!selectedId) return false;
      const cur = getList();
      const idx = cur.findIndex((a) => a && a.id === selectedId);
      if (idx < 0) { setSelected(null); return false; }
      const ann = cur[idx];
      const b = getAnnotationBounds(ann, canvas.width || 1000, canvas.height || 1000, ctx);
      const nextAnn = translateAnnotation(ann, dx, dy, b);
      onBeforeMutate();
      const copy = cur.slice();
      copy[idx] = nextAnn;
      setList(copy);
      redraw();
      onCommit();
      return true;
    };

    const updateSelectedStyleLocal = (partial) => {
      if (!selectedId || !partial) return false;
      const cur = getList();
      const idx = cur.findIndex((a) => a && a.id === selectedId);
      if (idx < 0) return false;
      const next = { ...cur[idx] };
      let changed = false;
      if (partial.color !== undefined && next.color !== partial.color) { next.color = partial.color; changed = true; }
      if (partial.opacity !== undefined && next.opacity !== partial.opacity) {
        next.opacity = next.tool === 'highlighter' ? Math.min(0.55, partial.opacity * 0.42) : partial.opacity;
        changed = true;
      }
      if (partial.width !== undefined) {
        if (next.tool === 'text') {
          const fs = Math.max(0.016, partial.width * 6);
          if (Math.abs((next.fontSize || 0.026) - fs) > 1e-4) { next.fontSize = fs; changed = true; }
        } else if (Math.abs((next.width || 0.004) - partial.width) > 1e-4) {
          next.width = next.tool === 'mosaic' ? Math.max(0.024, partial.width * 6) : partial.width;
          changed = true;
        }
      }
      if (!changed) return false;
      onBeforeMutate();
      const copy = cur.slice();
      copy[idx] = next;
      setList(copy);
      redraw();
      onCommit();
      return true;
    };

    const hitHandle = (ann, pt) => {
      const b = getAnnotationBounds(ann, canvas.width || 1000, canvas.height || 1000, ctx);
      if (!b) return null;
      const w = Math.max(1, canvas.width || 1000);
      const h = Math.max(1, canvas.height || 1000);
      const baseUnit = Math.min(w, h);
      const padPx = Math.max(4, Math.min(8, baseUnit * 0.008));
      const hitPx = Math.max(14, Math.min(26, baseUnit * 0.028));
      const handles = getSelectionHandles(ann, b);
      for (const hd of handles) {
        const hx = hd.x * w + (ann.tool !== 'line' && ann.tool !== 'arrow' ? (hd.id.includes('w') ? -padPx : padPx) : 0);
        const hy = hd.y * h + (ann.tool !== 'line' && ann.tool !== 'arrow' ? (hd.id.includes('n') ? -padPx : padPx) : 0);
        if (Math.hypot(pt.x * w - hx, pt.y * h - hy) <= hitPx) return hd;
      }
      return null;
    };

    const abortActiveTouch = () => {
      if (!drawing && !selectDrag) return;
      drawing = false;
      activeAnn = null;
      erasedSnapshot = null;
      touchErasePending = null;
      selectDrag = null;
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
      if (selectedId && !list.some((a) => a && a.id === selectedId)) {
        selectedId = null;
        if (activeSelection && activeSelection.ctrl === ctrlApi) activeSelection = null;
      }
      drawAnnotations(ctx, list, canvas.width, canvas.height, {
        sourceCanvas: getSourceCanvas(),
        eraserCursor,
        selectedId: (ts && ts.tool === 'select') ? selectedId : null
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

      if (effectiveTool === 'select') {
        ev.preventDefault();
        const cur = getList();
        const cw = canvas.width || 1000;
        const ch = canvas.height || 1000;

        // 1. Check resize handles on currently selected object
        if (selectedId) {
          const selAnn = cur.find((a) => a && a.id === selectedId);
          if (selAnn) {
            const hd = hitHandle(selAnn, pt);
            if (hd) {
              try { canvas.setPointerCapture(ev.pointerId); } catch (_) {}
              selectDrag = {
                mode: 'resize',
                id: selAnn.id,
                handle: hd.id,
                startPt: pt,
                startAnn: cloneAnn(selAnn),
                startBounds: getAnnotationBounds(selAnn, cw, ch, ctx),
                pushedUndo: false,
                moved: false,
                pointerId: ev.pointerId,
                clientX: ev.clientX,
                clientY: ev.clientY
              };
              activePointerId = ev.pointerId;
              canvas.style.cursor = hd.cursor || 'nwse-resize';
              return;
            }
          }
        }

        // 2. Hit-test top-most object under pointer
        let hitAnn = null;
        for (let i = cur.length - 1; i >= 0; i--) {
          if (hitTestSelect(cur[i], pt.x, pt.y, cw, ch, ctx, 0.018)) {
            hitAnn = cur[i];
            break;
          }
        }
        if (!hitAnn) {
          setSelected(null);
          canvas.style.cursor = 'default';
          return;
        }

        // Double-tap / double-click on text opens in-place editor
        const now = performance.now();
        if (hitAnn.tool === 'text' && lastTextTap.id === hitAnn.id && (now - lastTextTap.time) < 360) {
          lastTextTap = { id: null, time: 0 };
          setSelected(hitAnn.id);
          openInlineTextEditor(canvas, pt, ts, (updated) => {
            const listNow = getList();
            if (updated.__delete) {
              onBeforeMutate();
              setList(listNow.filter((a) => a && a.id !== hitAnn.id));
              setSelected(null);
              onCommit();
              return;
            }
            const idxNow = listNow.findIndex((a) => a && a.id === hitAnn.id);
            if (idxNow >= 0) {
              onBeforeMutate();
              const copy = listNow.slice();
              copy[idxNow] = updated;
              setList(copy);
              redraw();
              onCommit();
            }
          }, hitAnn);
          return;
        }
        lastTextTap = hitAnn.tool === 'text' ? { id: hitAnn.id, time: now } : { id: null, time: 0 };

        setSelected(hitAnn.id);
        try { canvas.setPointerCapture(ev.pointerId); } catch (_) {}
        selectDrag = {
          mode: 'move',
          id: hitAnn.id,
          startPt: pt,
          startAnn: cloneAnn(hitAnn),
          startBounds: getAnnotationBounds(hitAnn, cw, ch, ctx),
          pushedUndo: false,
          moved: false,
          pointerId: ev.pointerId,
          clientX: ev.clientX,
          clientY: ev.clientY
        };
        activePointerId = ev.pointerId;
        canvas.style.cursor = 'grabbing';
        return;
      }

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
        const useTp = !!(ts.touchpadMode && ev.pointerType === 'mouse' && effectiveTool === 'pen' && global.InksheetTouchpad);
        let initPt = pt;
        if (useTp) {
          tpFilter = new global.InksheetTouchpad.OneEuroFilter2D();
          tpFilter.setSmoothPreset(ts.touchpadSmooth || 'medium');
          const r = canvas.getBoundingClientRect();
          const fp = tpFilter.filter(ev.clientX - r.left, ev.clientY - r.top, ev.timeStamp || performance.now());
          tpLastP = 0.7;
          initPt = { x: Math.max(0, Math.min(1, fp.x / Math.max(1, r.width))), y: Math.max(0, Math.min(1, fp.y / Math.max(1, r.height))), p: tpLastP };
        } else {
          tpFilter = null;
        }
        activeAnn = {
          id: uid(),
          tool: effectiveTool,
          isPen: (isPen || (useTp && ts.touchpadTaper !== false)) && effectiveTool === 'pen',
          color: ts.color,
          width: effectiveTool === 'mosaic' ? Math.max(0.024, ts.width * 6) : ts.width,
          blockSize: 12,
          opacity: effectiveTool === 'highlighter' ? Math.min(0.55, (ts.opacity ?? 1) * 0.42) : (ts.opacity ?? 1),
          points: [initPt]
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
      if (selectDrag && ev.pointerId === selectDrag.pointerId) {
        const pt = toNorm(ev);
        if (!selectDrag.moved && Math.hypot(ev.clientX - selectDrag.clientX, ev.clientY - selectDrag.clientY) < 2.5) {
          return;
        }
        if (!selectDrag.pushedUndo) {
          onBeforeMutate();
          selectDrag.pushedUndo = true;
        }
        selectDrag.moved = true;
        const cur = getList();
        const idx = cur.findIndex((a) => a && a.id === selectDrag.id);
        if (idx >= 0) {
          const updated = selectDrag.mode === 'resize'
            ? resizeAnnotation(selectDrag.startAnn, selectDrag.startBounds, selectDrag.handle, pt, canvas.width || 1000, canvas.height || 1000, !!ev.shiftKey)
            : translateAnnotation(selectDrag.startAnn, pt.x - selectDrag.startPt.x, pt.y - selectDrag.startPt.y, selectDrag.startBounds);
          const copy = cur.slice();
          copy[idx] = updated;
          setList(copy);
          redraw();
        }
        return;
      }

      const isEraser = (drawing ? activeTool : ts.tool) === 'eraser-stroke' || (drawing ? activeTool : ts.tool) === 'eraser-partial';

      if (!drawing) {
        if (ts.tool === 'select' && ev.pointerType !== 'touch') {
          const pt = toNorm(ev);
          const cur = getList();
          const cw = canvas.width || 1000;
          const ch = canvas.height || 1000;
          let nextCur = 'default';
          if (selectedId) {
            const selAnn = cur.find((a) => a && a.id === selectedId);
            if (selAnn) {
              const hd = hitHandle(selAnn, pt);
              if (hd) nextCur = hd.cursor || 'nwse-resize';
            }
          }
          if (nextCur === 'default') {
            for (let i = cur.length - 1; i >= 0; i--) {
              if (hitTestSelect(cur[i], pt.x, pt.y, cw, ch, ctx, 0.018)) {
                nextCur = 'grab';
                break;
              }
            }
          }
          canvas.style.cursor = nextCur;
          return;
        }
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
          let np = pt;
          if (tpFilter && global.InksheetTouchpad) {
            const r = canvas.getBoundingClientRect();
            const fp = tpFilter.filter(ce.clientX - r.left, ce.clientY - r.top, ce.timeStamp || performance.now());
            const p = global.InksheetTouchpad.speedToPressure(fp.speed, tpLastP);
            tpLastP = p;
            np = { x: Math.max(0, Math.min(1, fp.x / Math.max(1, r.width))), y: Math.max(0, Math.min(1, fp.y / Math.max(1, r.height))), p };
          }
          const prev = activeAnn.points[activeAnn.points.length - 1];
          if (Math.hypot(np.x - prev.x, np.y - prev.y) >= 0.0012) activeAnn.points.push(np);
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
      if (selectDrag && (!ev || ev.pointerId === selectDrag.pointerId)) {
        const didMove = selectDrag.moved;
        selectDrag = null;
        activePointerId = null;
        canvas.style.cursor = 'grab';
        redraw();
        if (didMove) onCommit();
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

    ctrlApi = {
      redraw,
      setInteractive,
      destroy: () => {
        if (activeSelection && activeSelection.ctrl === ctrlApi) activeSelection = null;
        activeInkCancelers.delete(abortActiveTouch);
      },
      clearSelection: () => setSelected(null),
      getSelectedId: () => selectedId,
      deleteSelected: deleteSelectedLocal,
      nudgeSelected: nudgeSelectedLocal,
      updateSelectedStyle: updateSelectedStyleLocal,
      beginExternalStroke: (clientX, clientY, tsMs) => {
        const ts = getState();
        if (!ts || !global.InksheetTouchpad) return false;
        const r = canvas.getBoundingClientRect();
        if (!r.width || !r.height) return false;
        tpFilter = new global.InksheetTouchpad.OneEuroFilter2D();
        tpFilter.setSmoothPreset(ts.touchpadSmooth || 'medium');
        const fp = tpFilter.filter(clientX - r.left, clientY - r.top, tsMs || performance.now());
        tpLastP = 0.7;
        const pt = { x: Math.max(0, Math.min(1, fp.x / Math.max(1, r.width))), y: Math.max(0, Math.min(1, fp.y / Math.max(1, r.height))), p: tpLastP };
        drawing = true;
        activeTool = 'pen';
        activePointerId = 'tp-ext';
        activeAnn = {
          id: uid(),
          tool: 'pen',
          isPen: ts.touchpadTaper !== false,
          color: ts.color || '#0284C7',
          width: ts.width || 0.004,
          opacity: ts.opacity ?? 1,
          points: [pt]
        };
        redraw();
        return true;
      },
      moveExternalStroke: (clientX, clientY, tsMs) => {
        if (!drawing || activePointerId !== 'tp-ext' || !activeAnn || !tpFilter || !global.InksheetTouchpad) return;
        const r = canvas.getBoundingClientRect();
        const fp = tpFilter.filter(clientX - r.left, clientY - r.top, tsMs || performance.now());
        const p = global.InksheetTouchpad.speedToPressure(fp.speed, tpLastP);
        tpLastP = p;
        const np = { x: Math.max(0, Math.min(1, fp.x / Math.max(1, r.width))), y: Math.max(0, Math.min(1, fp.y / Math.max(1, r.height))), p };
        const prev = activeAnn.points[activeAnn.points.length - 1];
        if (!prev || Math.hypot(np.x - prev.x, np.y - prev.y) >= 0.0012) {
          activeAnn.points.push(np);
          redraw();
        }
      },
      endExternalStroke: () => {
        if (!drawing || activePointerId !== 'tp-ext') return;
        drawing = false;
        activePointerId = null;
        tpFilter = null;
        if (activeAnn) {
          const done = activeAnn;
          activeAnn = null;
          onBeforeMutate();
          setList([...getList(), done]);
          redraw();
          onCommit();
        }
      },
      insertAnnotation: (ann, selectAfter = true) => {
        if (!ann) return false;
        onBeforeMutate();
        setList([...getList(), ann]);
        if (selectAfter) setSelected(ann.id);
        else redraw();
        onCommit();
        return true;
      },
      _setSelectedIdLocal: setSelectedIdLocal
    };
    return ctrlApi;
  }

  const api = {
    uid,
    hitTestAnnotation,
    hitTestSelect,
    getAnnotationBounds,
    getSelectionHandles,
    translateAnnotation,
    resizeAnnotation,
    splitStrokeByEraser,
    drawAnnotations,
    openInlineTextEditor,
    attachInkLayer,
    cancelActiveTouch,
    clearSelection,
    getSelection,
    deleteSelected,
    nudgeSelected,
    updateSelectedStyle
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.InksheetInk = api;
})(typeof window !== 'undefined' ? window : globalThis);
