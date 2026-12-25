/**
 * InkSheet — Anti-Memory-Leak Virtualized PDF Studio & iLovePDF Engine
 * - Strict bounded LRU Canvas Pool (MAX_LIVE_CANVASES = 8)
 * - Immediate GPU/RAM buffer freeing (canvas.width = canvas.height = 0) on eviction
 * - IntersectionObserver lazy rendering
 * - Native vector PDF export via pdf-lib (with high-DPI CJK text overlay fallback)
 * - Merge, Split/Extract, Delete, Reorder, Rotate, Insert Blank, Compress (lossless/raster), Convert
 *
 * SPDX-License-Identifier: GPL-3.0-or-later
 */
(function (global) {
  'use strict';

  const MAX_LIVE_CANVASES = 8;

  function hexToRgb01(hex) {
    const clean = String(hex || '#0284C7').replace('#', '');
    const full = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean.padEnd(6, '0');
    return {
      r: parseInt(full.slice(0, 2), 16) / 255,
      g: parseInt(full.slice(2, 4), 16) / 255,
      b: parseInt(full.slice(4, 6), 16) / 255
    };
  }

  function hasNonLatin1(str) {
    for (let i = 0; i < str.length; i++) {
      if (str.charCodeAt(i) > 255) return true;
    }
    return false;
  }

  function parsePageRange(str, maxPages) {
    const out = new Set();
    for (const part of String(str || '').split(',')) {
      const t = part.trim();
      if (!t) continue;
      const m = t.match(/^(\d+)\s*-\s*(\d+)$/);
      if (m) {
        const a = Math.max(1, Number(m[1]));
        const b = Math.min(maxPages, Number(m[2]));
        for (let i = a; i <= b; i++) out.add(i);
      } else if (/^\d+$/.test(t)) {
        const v = Number(t);
        if (v >= 1 && v <= maxPages) out.add(v);
      }
    }
    return Array.from(out).sort((a, b) => a - b);
  }

  class InksheetPdfStudio {
    constructor(opts) {
      this.viewportEl = opts.viewportEl;
      this.thumbsEl = opts.thumbsEl;
      this.getToolState = opts.getToolState;
      this.onStats = opts.onStats || (() => {});
      this.onToast = opts.onToast || (() => {});

      this.pdfjsLib = null;
      this.pdfDoc = null;
      this.sourceBytes = null;
      this.fileName = 'document.pdf';
      this.zoom = 1.15;
      this.maxLive = MAX_LIVE_CANVASES;

      // Page model: [{ id, srcIndex (0-based or -1 blank), widthPt, heightPt, rotation, annotations: [] }]
      this.pages = [];
      this.activePageIdx = 0;

      // LRU tracking: array of pageId strings (most recently used at end)
      this.liveSlots = new Map(); // pageId -> { slot, pdfCanvas, inkCanvas, renderTask, inkCtrl, scale }
      this.lru = [];
      this.observer = null;

      // Undo / Redo snapshots (lightweight JSON of annotations arrays)
      this.undoStack = [];
      this.redoStack = [];
    }

    async ensurePdfJs() {
      if (this.pdfjsLib) return this.pdfjsLib;
      this.pdfjsLib = await import('./vendor/pdf.min.mjs');
      this.pdfjsLib.GlobalWorkerOptions.workerSrc = './vendor/pdf.worker.min.mjs';
      return this.pdfjsLib;
    }

    _pushUndo() {
      const snap = this.pages.map((p) => JSON.parse(JSON.stringify(p.annotations || [])));
      this.undoStack.push(snap);
      if (this.undoStack.length > 40) this.undoStack.shift();
      this.redoStack = [];
    }

    undo() {
      if (!this.undoStack.length) return false;
      this.redoStack.push(this.pages.map((p) => JSON.parse(JSON.stringify(p.annotations || []))));
      const snap = this.undoStack.pop();
      snap.forEach((anns, i) => { if (this.pages[i]) this.pages[i].annotations = anns; });
      this._redrawLiveInk();
      this._emitStats();
      return true;
    }

    redo() {
      if (!this.redoStack.length) return false;
      this.undoStack.push(this.pages.map((p) => JSON.parse(JSON.stringify(p.annotations || []))));
      const snap = this.redoStack.pop();
      snap.forEach((anns, i) => { if (this.pages[i]) this.pages[i].annotations = anns; });
      this._redrawLiveInk();
      this._emitStats();
      return true;
    }

    _redrawLiveInk() {
      for (const info of this.liveSlots.values()) {
        if (info.inkCtrl) info.inkCtrl.redraw();
      }
    }

    _totalAnnotations() {
      return this.pages.reduce((s, p) => s + (p.annotations ? p.annotations.length : 0), 0);
    }

    _activeCanvasCount() {
      let n = 0;
      for (const info of this.liveSlots.values()) {
        if (info.pdfCanvas && info.pdfCanvas.width > 0 && info.pdfCanvas.height > 0) n++;
      }
      return n;
    }

    _emitStats() {
      this.onStats({
        pageCount: this.pages.length,
        activeCanvases: this._activeCanvasCount(),
        maxCanvases: this.maxLive,
        inkCount: this._totalAnnotations(),
        zoom: this.zoom,
        fileName: this.fileName
      });
    }

    async destroyDoc() {
      if (this.observer) { this.observer.disconnect(); this.observer = null; }
      for (const pageId of Array.from(this.liveSlots.keys())) {
        this._evictSlot(pageId, true);
      }
      this.liveSlots.clear();
      this.lru = [];
      if (this.pdfDoc) {
        try { await this.pdfDoc.destroy(); } catch (_) {}
        this.pdfDoc = null;
      }
    }

    async loadBytes(u8, fileName = 'document.pdf', preserveAnnotations = false) {
      const oldAnns = preserveAnnotations ? this.pages.map((p) => p.annotations) : null;
      await this.destroyDoc();
      const lib = await this.ensurePdfJs();
      this.sourceBytes = u8 instanceof Uint8Array ? u8.slice() : new Uint8Array(u8);
      this.fileName = fileName;

      const loadingTask = lib.getDocument({ data: this.sourceBytes.slice() });
      this.pdfDoc = await loadingTask.promise;

      const pages = [];
      for (let i = 1; i <= this.pdfDoc.numPages; i++) {
        const p = await this.pdfDoc.getPage(i);
        const vp = p.getViewport({ scale: 1 });
        pages.push({
          id: InksheetInk.uid(),
          srcIndex: i - 1,
          widthPt: vp.width,
          heightPt: vp.height,
          rotation: 0,
          annotations: (oldAnns && oldAnns[i - 1]) ? oldAnns[i - 1] : []
        });
      }
      this.pages = pages;
      this.activePageIdx = 0;
      if (!preserveAnnotations) { this.undoStack = []; this.redoStack = []; }
      this.renderLayout();
      this.renderThumbs();
      this._emitStats();
      return { pageCount: this.pages.length };
    }

    setZoom(nextZoom) {
      this.zoom = Math.max(0.4, Math.min(3.0, Number(nextZoom) || 1));
      this.renderLayout();
      this._emitStats();
    }

    fitWidth() {
      if (!this.pages.length) return;
      const avail = Math.max(280, (this.viewportEl.clientWidth || 720) - 48);
      const p = this.pages[this.activePageIdx] || this.pages[0];
      const effW = (p.rotation % 180 === 0) ? p.widthPt : p.heightPt;
      this.setZoom(Math.min(2.2, avail / effW));
    }

    renderLayout() {
      if (this.observer) { this.observer.disconnect(); this.observer = null; }
      for (const pageId of Array.from(this.liveSlots.keys())) this._evictSlot(pageId, true);
      this.liveSlots.clear();
      this.lru = [];
      this.viewportEl.innerHTML = '';

      if (!this.pages.length) {
        this.viewportEl.innerHTML = '<div class="pdf-empty">点击左上角「导入 PDF」开始浏览、涂鸦、合并、拆分或压缩文档 · 全程本地处理零上传</div>';
        return;
      }

      this.observer = new IntersectionObserver((entries) => {
        for (const e of entries) {
          const pageId = e.target.dataset.pageId;
          if (e.isIntersecting && pageId) {
            this._renderPageById(pageId);
          }
        }
      }, { root: this.viewportEl, rootMargin: '420px 0px' });

      this.pages.forEach((p, idx) => {
        const effW = (p.rotation % 180 === 0) ? p.widthPt : p.heightPt;
        const effH = (p.rotation % 180 === 0) ? p.heightPt : p.widthPt;
        const w = Math.round(effW * this.zoom);
        const h = Math.round(effH * this.zoom);

        const slot = document.createElement('div');
        slot.className = 'pdf-page-slot';
        slot.dataset.pageId = p.id;
        slot.dataset.pageIdx = String(idx);
        slot.style.width = `${w}px`;
        slot.style.height = `${h}px`;

        const pdfCanvas = document.createElement('canvas');
        pdfCanvas.className = 'pdf-layer';
        pdfCanvas.width = 0;
        pdfCanvas.height = 0;
        const inkCanvas = document.createElement('canvas');
        inkCanvas.className = 'ink-layer';
        inkCanvas.width = 0;
        inkCanvas.height = 0;
        const badge = document.createElement('div');
        badge.className = 'pdf-page-badge';
        badge.textContent = `${idx + 1} / ${this.pages.length}`;

        slot.appendChild(pdfCanvas);
        slot.appendChild(inkCanvas);
        slot.appendChild(badge);
        this.viewportEl.appendChild(slot);

        const inkCtrl = InksheetInk.attachInkLayer(inkCanvas, {
          getToolState: () => this.getToolState(),
          getAnnotations: () => p.annotations,
          setAnnotations: (next) => { p.annotations = next; },
          onBeforeMutate: () => { this.activePageIdx = idx; this._pushUndo(); },
          onCommit: () => this._emitStats()
        });

        this.liveSlots.set(p.id, { slot, pdfCanvas, inkCanvas, renderTask: null, inkCtrl, rendered: false });
        this.observer.observe(slot);
      });

      // Eagerly render first 2 visible pages so initial paint is instant
      for (let i = 0; i < Math.min(2, this.pages.length); i++) {
        this._renderPageById(this.pages[i].id);
      }
    }

    _touchLru(pageId) {
      const idx = this.lru.indexOf(pageId);
      if (idx >= 0) this.lru.splice(idx, 1);
      this.lru.push(pageId);
      while (this.lru.length > this.maxLive) {
        const oldest = this.lru.shift();
        this._evictSlot(oldest, false);
      }
    }

    _evictSlot(pageId, remove) {
      const info = this.liveSlots.get(pageId);
      if (!info) return;
      if (info.renderTask) {
        try { info.renderTask.cancel(); } catch (_) {}
        info.renderTask = null;
      }
      // Explicitly zero backing stores to release RAM/GPU buffers immediately!
      info.pdfCanvas.width = 0;
      info.pdfCanvas.height = 0;
      info.inkCanvas.width = 0;
      info.inkCanvas.height = 0;
      info.rendered = false;
      if (remove) this.liveSlots.delete(pageId);
    }

    async _renderPageById(pageId) {
      const pageIdx = this.pages.findIndex((p) => p.id === pageId);
      if (pageIdx < 0) return;
      const p = this.pages[pageIdx];
      const info = this.liveSlots.get(pageId);
      if (!info) return;
      this._touchLru(pageId);
      if (info.rendered) { this._emitStats(); return; }

      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const effW = (p.rotation % 180 === 0) ? p.widthPt : p.heightPt;
      const effH = (p.rotation % 180 === 0) ? p.heightPt : p.widthPt;
      const cssW = Math.round(effW * this.zoom);
      const cssH = Math.round(effH * this.zoom);

      info.pdfCanvas.width = Math.round(cssW * dpr);
      info.pdfCanvas.height = Math.round(cssH * dpr);
      info.inkCanvas.width = Math.round(cssW * dpr);
      info.inkCanvas.height = Math.round(cssH * dpr);
      info.rendered = true;

      if (p.srcIndex < 0) {
        const ctx = info.pdfCanvas.getContext('2d');
        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(0, 0, info.pdfCanvas.width, info.pdfCanvas.height);
        info.inkCtrl.redraw();
        this._emitStats();
        return;
      }

      if (!this.pdfDoc) return;
      try {
        const pdfPage = await this.pdfDoc.getPage(p.srcIndex + 1);
        const vp = pdfPage.getViewport({ scale: this.zoom * dpr, rotation: (pdfPage.rotate + p.rotation) % 360 });
        const ctx = info.pdfCanvas.getContext('2d');
        const task = pdfPage.render({ canvasContext: ctx, viewport: vp });
        info.renderTask = task;
        await task.promise;
        info.renderTask = null;
      } catch (_) {}
      if (info.rendered) info.inkCtrl.redraw();
      this._emitStats();
    }

    renderThumbs() {
      if (!this.thumbsEl) return;
      this.thumbsEl.innerHTML = '';
      this.pages.forEach((p, idx) => {
        const card = document.createElement('div');
        card.className = `thumb-item ${idx === this.activePageIdx ? 'active' : ''}`;
        card.innerHTML = `
          <div class="thumb-head"><span>P${idx + 1}${p.srcIndex < 0 ? ' (空白)' : ''}</span><span style="font-family:var(--mono);font-size:10px;opacity:.7;">${p.annotations.length ? p.annotations.length + '✎' : (p.rotation ? p.rotation + '°' : '')}</span></div>
          <div class="thumb-acts">
            <button type="button" data-a="rot" title="旋转90°">↻</button>
            <button type="button" data-a="up" title="上移">↑</button>
            <button type="button" data-a="dn" title="下移">↓</button>
            <button type="button" data-a="del" title="删除">✕</button>
          </div>`;
        card.onclick = (e) => {
          if (e.target.closest('button')) return;
          this.activePageIdx = idx;
          const slot = this.viewportEl.querySelector(`[data-page-id="${p.id}"]`);
          if (slot) slot.scrollIntoView({ behavior: 'smooth', block: 'center' });
          this.renderThumbs();
        };
        card.querySelector('[data-a="rot"]').onclick = () => this.rotatePage(idx, 90);
        card.querySelector('[data-a="up"]').onclick = () => this.movePage(idx, -1);
        card.querySelector('[data-a="dn"]').onclick = () => this.movePage(idx, 1);
        card.querySelector('[data-a="del"]').onclick = () => this.deletePage(idx);
        this.thumbsEl.appendChild(card);
      });
    }

    rotatePage(idx, deg = 90) {
      if (!this.pages[idx]) return;
      this.pages[idx].rotation = (this.pages[idx].rotation + deg + 360) % 360;
      this.renderLayout(); this.renderThumbs(); this._emitStats();
    }
    movePage(idx, delta) {
      const target = idx + delta;
      if (target < 0 || target >= this.pages.length) return;
      const [item] = this.pages.splice(idx, 1);
      this.pages.splice(target, 0, item);
      this.activePageIdx = target;
      this.renderLayout(); this.renderThumbs(); this._emitStats();
    }
    deletePage(idx) {
      if (this.pages.length <= 1) { this.onToast('至少保留 1 页'); return; }
      this.pages.splice(idx, 1);
      this.activePageIdx = Math.min(this.activePageIdx, this.pages.length - 1);
      this.renderLayout(); this.renderThumbs(); this._emitStats();
    }
    insertBlankPage(afterIdx = null) {
      const ref = this.pages[this.activePageIdx] || { widthPt: 595, heightPt: 842 };
      const pos = afterIdx === null ? this.activePageIdx + 1 : afterIdx;
      this.pages.splice(pos, 0, { id: InksheetInk.uid(), srcIndex: -1, widthPt: ref.widthPt, heightPt: ref.heightPt, rotation: 0, annotations: [] });
      this.renderLayout(); this.renderThumbs(); this._emitStats();
    }

    /* ---------------- Real Native Vector PDF Export ---------------- */
    async exportAnnotatedPdf(opts = {}) {
      const { PDFDocument, rgb, degrees } = global.PDFLib;
      const outDoc = await PDFDocument.create();
      const srcDoc = this.sourceBytes ? await PDFDocument.load(this.sourceBytes, { ignoreEncryption: true }) : null;

      for (const p of this.pages) {
        let outPage;
        if (p.srcIndex >= 0 && srcDoc) {
          const [copied] = await outDoc.copyPages(srcDoc, [p.srcIndex]);
          outPage = outDoc.addPage(copied);
          if (p.rotation) {
            const cur = outPage.getRotation().angle;
            outPage.setRotation(degrees((cur + p.rotation) % 360));
          }
        } else {
          outPage = outDoc.addPage([p.widthPt || 595, p.heightPt || 842]);
        }

        if (opts.skipInk || !p.annotations?.length) continue;
        const { width, height } = outPage.getSize();
        const baseUnit = Math.min(width, height);

        for (const ann of p.annotations) {
          const c = hexToRgb01(ann.color || '#0284C7');
          const color = rgb(c.r, c.g, c.b);
          const lw = Math.max(0.8, (ann.width || 0.004) * baseUnit);

          if ((ann.tool === 'pen' || ann.tool === 'highlighter') && ann.points?.length) {
            const isHL = ann.tool === 'highlighter';
            const op = isHL ? (ann.opacity ?? 0.36) : (ann.opacity ?? 1);
            const thick = isHL ? Math.max(6, lw * 3.4) : lw;
            for (let i = 1; i < ann.points.length; i++) {
              const a = ann.points[i - 1], b = ann.points[i];
              outPage.drawLine({
                start: { x: a.x * width, y: (1 - a.y) * height },
                end: { x: b.x * width, y: (1 - b.y) * height },
                thickness: thick, color, opacity: op
              });
            }
          } else if (ann.tool === 'line' || ann.tool === 'arrow') {
            const x1 = ann.x1 * width, y1 = (1 - ann.y1) * height;
            const x2 = ann.x2 * width, y2 = (1 - ann.y2) * height;
            outPage.drawLine({ start: { x: x1, y: y1 }, end: { x: x2, y: y2 }, thickness: lw, color, opacity: ann.opacity ?? 1 });
            if (ann.tool === 'arrow') {
              const ang = Math.atan2(y2 - y1, x2 - x1);
              const hl = Math.max(6, lw * 4);
              outPage.drawLine({ start: { x: x2, y: y2 }, end: { x: x2 - hl * Math.cos(ang - 0.45), y: y2 - hl * Math.sin(ang - 0.45) }, thickness: lw, color });
              outPage.drawLine({ start: { x: x2, y: y2 }, end: { x: x2 - hl * Math.cos(ang + 0.45), y: y2 - hl * Math.sin(ang + 0.45) }, thickness: lw, color });
            }
          } else if (ann.tool === 'rect') {
            outPage.drawRectangle({
              x: Math.min(ann.x1, ann.x2) * width,
              y: (1 - Math.max(ann.y1, ann.y2)) * height,
              width: Math.abs(ann.x2 - ann.x1) * width,
              height: Math.abs(ann.y2 - ann.y1) * height,
              borderColor: color, borderWidth: lw, borderOpacity: ann.opacity ?? 1
            });
          } else if (ann.tool === 'ellipse') {
            outPage.drawEllipse({
              x: ((ann.x1 + ann.x2) * 0.5) * width,
              y: (1 - (ann.y1 + ann.y2) * 0.5) * height,
              xScale: Math.max(1, Math.abs(ann.x2 - ann.x1) * width * 0.5),
              yScale: Math.max(1, Math.abs(ann.y2 - ann.y1) * height * 0.5),
              borderColor: color, borderWidth: lw, borderOpacity: ann.opacity ?? 1
            });
          } else if (ann.tool === 'text' && ann.text) {
            const fs = Math.max(10, Math.round((ann.fontSize || 0.026) * baseUnit));
            if (!hasNonLatin1(ann.text)) {
              outPage.drawText(ann.text, { x: ann.x * width, y: (1 - ann.y) * height, size: fs, color, opacity: ann.opacity ?? 1 });
            } else {
              // CJK-safe transparent high-DPI PNG stamp
              const tc = document.createElement('canvas');
              const tx = tc.getContext('2d');
              const fontPx = fs * 3;
              tx.font = `600 ${fontPx}px -apple-system,"PingFang SC","Noto Sans SC","Microsoft YaHei",sans-serif`;
              const m = tx.measureText(ann.text);
              tc.width = Math.max(8, Math.ceil(m.width + 16));
              tc.height = Math.max(8, Math.ceil(fontPx * 1.4));
              tx.font = `600 ${fontPx}px -apple-system,"PingFang SC","Noto Sans SC","Microsoft YaHei",sans-serif`;
              tx.fillStyle = ann.color || '#DC2626';
              tx.fillText(ann.text, 4, fontPx * 1.05);
              const pngBytes = new Uint8Array(await (await new Promise((r) => tc.toBlob(r, 'image/png'))).arrayBuffer());
              const img = await outDoc.embedPng(pngBytes);
              outPage.drawImage(img, {
                x: ann.x * width,
                y: (1 - ann.y) * height - (tc.height / 3) * 0.25,
                width: tc.width / 3,
                height: tc.height / 3
              });
            }
          }
        }
      }
      const bytes = await outDoc.save({ useObjectStreams: true });
      return new Blob([bytes], { type: 'application/pdf' });
    }

    /* ---------------- iLovePDF Operations ---------------- */
    async mergePdfBytes(extraBytesList) {
      const { PDFDocument } = global.PDFLib;
      const baseBytes = new Uint8Array(await (await this.exportAnnotatedPdf()).arrayBuffer());
      const out = await PDFDocument.load(baseBytes, { ignoreEncryption: true });
      for (const eb of extraBytesList) {
        const extra = await PDFDocument.load(eb, { ignoreEncryption: true });
        const copied = await out.copyPages(extra, extra.getPageIndices());
        copied.forEach((pg) => out.addPage(pg));
      }
      const merged = await out.save({ useObjectStreams: true });
      await this.loadBytes(merged, this.fileName, false);
      return { pageCount: this.pages.length, size: merged.byteLength };
    }

    async splitRangeToPdf(rangeStr) {
      const { PDFDocument } = global.PDFLib;
      const nums = parsePageRange(rangeStr, this.pages.length);
      if (!nums.length) throw new Error('页码范围无效');
      const fullBytes = new Uint8Array(await (await this.exportAnnotatedPdf()).arrayBuffer());
      const full = await PDFDocument.load(fullBytes);
      const out = await PDFDocument.create();
      const copied = await out.copyPages(full, nums.map((n) => n - 1));
      copied.forEach((pg) => out.addPage(pg));
      const outBytes = await out.save({ useObjectStreams: true });
      return { blob: new Blob([outBytes], { type: 'application/pdf' }), pageCount: nums.length, nums };
    }

    async splitAllToZip() {
      const { PDFDocument } = global.PDFLib;
      const fullBytes = new Uint8Array(await (await this.exportAnnotatedPdf()).arrayBuffer());
      const full = await PDFDocument.load(fullBytes);
      const entries = [];
      for (let i = 0; i < full.getPageCount(); i++) {
        const single = await PDFDocument.create();
        const [cp] = await single.copyPages(full, [i]);
        single.addPage(cp);
        const bytes = await single.save({ useObjectStreams: true });
        entries.push({ path: `page-${String(i + 1).padStart(2, '0')}.pdf`, bytes });
      }
      return global.InksheetZip.buildZipBlob(entries);
    }

    async compressPdf(mode = 'raster', opts = {}) {
      const origSize = this.sourceBytes ? this.sourceBytes.byteLength : 0;
      if (mode === 'lossless') {
        const blob = await this.exportAnnotatedPdf();
        return { blob, origSize, newSize: blob.size };
      }
      const { PDFDocument } = global.PDFLib;
      const scale = Number(opts.scale || 1.2);
      const quality = Number(opts.quality || 0.65);
      const out = await PDFDocument.create();
      for (let i = 0; i < this.pages.length; i++) {
        const p = this.pages[i];
        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d');
        if (p.srcIndex >= 0 && this.pdfDoc) {
          const pdfPage = await this.pdfDoc.getPage(p.srcIndex + 1);
          const vp = pdfPage.getViewport({ scale, rotation: (pdfPage.rotate + p.rotation) % 360 });
          canvas.width = Math.round(vp.width);
          canvas.height = Math.round(vp.height);
          await pdfPage.render({ canvasContext: ctx, viewport: vp }).promise;
        } else {
          canvas.width = Math.round(p.widthPt * scale);
          canvas.height = Math.round(p.heightPt * scale);
          ctx.fillStyle = '#FFFFFF';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
        }
        if (p.annotations?.length) {
          const ink = document.createElement('canvas');
          ink.width = canvas.width; ink.height = canvas.height;
          InksheetInk.drawAnnotations(ink.getContext('2d'), p.annotations, ink.width, ink.height);
          ctx.drawImage(ink, 0, 0);
        }
        const jpgBlob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', quality));
        const img = await out.embedJpg(new Uint8Array(await jpgBlob.arrayBuffer()));
        const pg = out.addPage([p.widthPt, p.heightPt]);
        pg.drawImage(img, { x: 0, y: 0, width: p.widthPt, height: p.heightPt });
        canvas.width = 0; canvas.height = 0;
      }
      const bytes = await out.save({ useObjectStreams: true });
      return { blob: new Blob([bytes], { type: 'application/pdf' }), origSize, newSize: bytes.byteLength };
    }

    async pdfToImagesZip(format = 'image/png', scale = 1.6) {
      const entries = [];
      const ext = format.split('/')[1] || 'png';
      for (let i = 0; i < this.pages.length; i++) {
        const p = this.pages[i];
        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d');
        if (p.srcIndex >= 0 && this.pdfDoc) {
          const pdfPage = await this.pdfDoc.getPage(p.srcIndex + 1);
          const vp = pdfPage.getViewport({ scale, rotation: (pdfPage.rotate + p.rotation) % 360 });
          canvas.width = Math.round(vp.width);
          canvas.height = Math.round(vp.height);
          await pdfPage.render({ canvasContext: ctx, viewport: vp }).promise;
        } else {
          canvas.width = Math.round(p.widthPt * scale);
          canvas.height = Math.round(p.heightPt * scale);
          ctx.fillStyle = '#FFFFFF';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
        }
        if (p.annotations?.length) {
          const ink = document.createElement('canvas');
          ink.width = canvas.width; ink.height = canvas.height;
          InksheetInk.drawAnnotations(ink.getContext('2d'), p.annotations, ink.width, ink.height);
          ctx.drawImage(ink, 0, 0);
        }
        const blob = await new Promise((r) => canvas.toBlob(r, format, 0.9));
        entries.push({ path: `page-${String(i + 1).padStart(2, '0')}.${ext}`, bytes: new Uint8Array(await blob.arrayBuffer()) });
        canvas.width = 0; canvas.height = 0;
      }
      return global.InksheetZip.buildZipBlob(entries);
    }

    static async imagesToPdf(files, opts = {}) {
      const { PDFDocument } = global.PDFLib;
      const doc = await PDFDocument.create();
      for (const f of files) {
        const url = URL.createObjectURL(f);
        const img = await new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = rej; im.src = url; });
        URL.revokeObjectURL(url);
        const c = document.createElement('canvas');
        c.width = img.naturalWidth; c.height = img.naturalHeight;
        const ctx = c.getContext('2d');
        ctx.fillStyle = '#FFFFFF'; ctx.fillRect(0, 0, c.width, c.height);
        ctx.drawImage(img, 0, 0);
        const jpgBlob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.9));
        const emb = await doc.embedJpg(new Uint8Array(await jpgBlob.arrayBuffer()));
        if (opts.a4) {
          const pg = doc.addPage([595.28, 841.89]);
          const sc = Math.min(555 / c.width, 800 / c.height);
          const w = c.width * sc, h = c.height * sc;
          pg.drawImage(emb, { x: (595.28 - w) / 2, y: (841.89 - h) / 2, width: w, height: h });
        } else {
          const pg = doc.addPage([c.width, c.height]);
          pg.drawImage(emb, { x: 0, y: 0, width: c.width, height: c.height });
        }
        c.width = 0; c.height = 0;
      }
      return new Blob([await doc.save({ useObjectStreams: true })], { type: 'application/pdf' });
    }
  }

  global.InksheetPdfStudio = InksheetPdfStudio;
})(typeof window !== 'undefined' ? window : globalThis);
