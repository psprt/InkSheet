/**
 * InkSheet — Anti-Memory-Leak Virtualized PDF Studio & iLovePDF Engine
 * - Strict bounded LRU Canvas Pool (MAX_LIVE_CANVASES = 8)
 * - Immediate GPU/RAM buffer freeing (canvas.width = canvas.height = 0) on eviction
 * - RAM-safe sequential miniature page thumbnails via single recycled temp canvas
 * - IntersectionObserver lazy rendering + active page scroll tracking
 * - Rotation-accurate native vector PDF export (0°/90°/180°/270°) via pdf-lib
 * - Optional watermark & page numbering stamps on export
 * - Merge, Split/Extract, Duplicate, Delete, Reorder, Rotate, Insert Blank, Clear Ink, Compress, Convert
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

  /**
   * Map normalized display coords (0..1, top-left origin) to unrotated PDF coords (bottom-left origin)
   * accounting for PDF /Rotate clockwise angle (0, 90, 180, 270).
   */
  function makeCoordMapper(W, H, effRot) {
    const r = ((effRot % 360) + 360) % 360;
    if (r === 90) return (nx, ny) => ({ x: ny * W, y: nx * H });
    if (r === 180) return (nx, ny) => ({ x: (1 - nx) * W, y: ny * H });
    if (r === 270) return (nx, ny) => ({ x: (1 - ny) * W, y: (1 - nx) * H });
    return (nx, ny) => ({ x: nx * W, y: (1 - ny) * H });
  }

  /**
   * Render a crisp upright PNG canvas counter-rotated by -effRot so pdf-lib's drawImage
   * displays upright after PDF's CW /Rotate transform.
   */
  async function embedCounterRotatedCanvas(outDoc, srcCanvas, effRot) {
    const r = ((effRot % 360) + 360) % 360;
    let outCanvas = srcCanvas;
    let tempCanvas = null;

    if (r !== 0) {
      tempCanvas = document.createElement('canvas');
      const swap = r === 90 || r === 270;
      tempCanvas.width = swap ? srcCanvas.height : srcCanvas.width;
      tempCanvas.height = swap ? srcCanvas.width : srcCanvas.height;
      const tctx = tempCanvas.getContext('2d');
      tctx.translate(tempCanvas.width / 2, tempCanvas.height / 2);
      tctx.rotate((-r * Math.PI) / 180);
      tctx.drawImage(srcCanvas, -srcCanvas.width / 2, -srcCanvas.height / 2);
      outCanvas = tempCanvas;
    }

    const blob = await new Promise((res) => outCanvas.toBlob(res, 'image/png'));
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (tempCanvas) { tempCanvas.width = 0; tempCanvas.height = 0; }
    return outDoc.embedPng(bytes);
  }

  class InksheetPdfStudio {
    constructor(opts) {
      this.viewportEl = opts.viewportEl;
      this.thumbsEl = opts.thumbsEl;
      this.getToolState = opts.getToolState;
      this.onStats = opts.onStats || (() => {});
      this.onToast = opts.onToast || (() => {});
      this.onMutate = opts.onMutate || (() => {});
      this.onPenContextMenu = opts.onPenContextMenu || null;

      this.pdfjsLib = null;
      this.pdfDoc = null;
      this.sourceBytes = null;
      this.fileName = 'document.pdf';
      this.zoom = 1.15;
      this.maxLive = MAX_LIVE_CANVASES;
      this.copiedPage = null;

      // Page model: [{ id, srcIndex (0-based or -1 blank), widthPt, heightPt, rotation, annotations: [], thumbUrl }]
      this.pages = [];
      this.activePageIdx = 0;

      // LRU tracking: array of pageId strings (most recently used at end)
      this.liveSlots = new Map(); // pageId -> { slot, pdfCanvas, inkCanvas, renderTask, inkCtrl, rendered }
      this.lru = [];
      this.observer = null;

      // Thumbnail generation token (cancels stale loop on reload)
      this._thumbToken = 0;
      this._scrollBound = false;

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
      const snap = {};
      for (const p of this.pages) {
        snap[p.id] = JSON.parse(JSON.stringify(p.annotations || []));
      }
      this.undoStack.push(snap);
      if (this.undoStack.length > 40) this.undoStack.shift();
      this.redoStack = [];
    }

    _currentUndoSnap() {
      const snap = {};
      for (const p of this.pages) {
        snap[p.id] = JSON.parse(JSON.stringify(p.annotations || []));
      }
      return snap;
    }

    _applyUndoSnap(snap) {
      if (!snap) return;
      for (const p of this.pages) {
        if (Object.prototype.hasOwnProperty.call(snap, p.id)) {
          p.annotations = snap[p.id];
        }
      }
      this._redrawLiveInk();
      this.renderThumbs();
      this._emitStats();
      this.onMutate();
    }

    undo() {
      if (!this.undoStack.length) return false;
      this.redoStack.push(this._currentUndoSnap());
      this._applyUndoSnap(this.undoStack.pop());
      return true;
    }

    redo() {
      if (!this.redoStack.length) return false;
      this.undoStack.push(this._currentUndoSnap());
      this._applyUndoSnap(this.redoStack.pop());
      return true;
    }

    _redrawLiveInk() {
      for (const info of this.liveSlots.values()) {
        if (info.inkCtrl) info.inkCtrl.redraw();
      }
    }

    syncInteractiveTool() {
      const ts = this.getToolState();
      const interactive = !ts || ts.tool !== 'pan';
      for (const info of this.liveSlots.values()) {
        if (info.inkCtrl && info.inkCtrl.setInteractive) info.inkCtrl.setInteractive(interactive);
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
        activePage: this.pages.length ? this.activePageIdx + 1 : 0,
        activeCanvases: this._activeCanvasCount(),
        maxCanvases: this.maxLive,
        inkCount: this._totalAnnotations(),
        zoom: this.zoom,
        fileName: this.fileName
      });
    }

    _bindScrollTracker() {
      if (this._scrollBound || !this.viewportEl) return;
      this._scrollBound = true;
      let raf = 0;
      this.viewportEl.addEventListener('scroll', () => {
        if (raf) return;
        raf = requestAnimationFrame(() => {
          raf = 0;
          if (!this.pages.length) return;
          const vpRect = this.viewportEl.getBoundingClientRect();
          const centerY = vpRect.top + vpRect.height * 0.45;
          let bestIdx = this.activePageIdx;
          let bestDist = Infinity;
          this.viewportEl.querySelectorAll('.pdf-page-slot').forEach((el) => {
            const r = el.getBoundingClientRect();
            const d = Math.abs((r.top + r.bottom) * 0.5 - centerY);
            if (d < bestDist) {
              bestDist = d;
              bestIdx = Number(el.dataset.pageIdx || 0);
            }
          });
          if (bestIdx !== this.activePageIdx) {
            this.activePageIdx = bestIdx;
            if (this.thumbsEl) {
              this.thumbsEl.querySelectorAll('.thumb-item').forEach((item, i) => {
                item.classList.toggle('active', i === bestIdx);
              });
            }
            this._emitStats();
          }
        });
      }, { passive: true });
    }

    async destroyDoc() {
      this._thumbToken++;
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
      if (Array.isArray(this.pages)) {
        for (const p of this.pages) p.thumbUrl = null;
      }
      this.pages = [];
      this.undoStack = [];
      this.redoStack = [];
      this.sourceBytes = null;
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
          annotations: (oldAnns && oldAnns[i - 1]) ? oldAnns[i - 1] : [],
          thumbUrl: null
        });
      }
      this.pages = pages;
      this.activePageIdx = 0;
      if (!preserveAnnotations) { this.undoStack = []; this.redoStack = []; }
      this._bindScrollTracker();
      this.renderLayout();
      this.renderThumbs();
      this._emitStats();
      this._queueThumbGeneration();
      this.onMutate();
      return { pageCount: this.pages.length };
    }

    exportSessionState() {
      if (!this.pages.length || !this.sourceBytes) return null;
      return {
        mode: 'pdf',
        fileName: this.fileName,
        zoom: this.zoom,
        activePageIdx: this.activePageIdx,
        sourceBytes: this.sourceBytes.slice(),
        pages: this.pages.map((p) => ({
          id: p.id,
          srcIndex: p.srcIndex,
          widthPt: p.widthPt,
          heightPt: p.heightPt,
          rotation: p.rotation || 0,
          annotations: JSON.parse(JSON.stringify(p.annotations || []))
        }))
      };
    }

    async restoreSessionState(saved) {
      if (!saved || !saved.sourceBytes || !Array.isArray(saved.pages) || !saved.pages.length) return false;
      await this.destroyDoc();
      const lib = await this.ensurePdfJs();
      this.sourceBytes = saved.sourceBytes instanceof Uint8Array
        ? saved.sourceBytes.slice()
        : new Uint8Array(saved.sourceBytes);
      this.fileName = saved.fileName || 'document.pdf';
      this.zoom = Math.max(0.25, Math.min(4.0, Number(saved.zoom) || 1.15));
      const loadingTask = lib.getDocument({ data: this.sourceBytes.slice() });
      this.pdfDoc = await loadingTask.promise;
      this.pages = saved.pages.map((p) => ({
        id: p.id || InksheetInk.uid(),
        srcIndex: typeof p.srcIndex === 'number' ? p.srcIndex : -1,
        widthPt: Number(p.widthPt) || 595.28,
        heightPt: Number(p.heightPt) || 841.89,
        rotation: Number(p.rotation) || 0,
        annotations: Array.isArray(p.annotations) ? p.annotations : [],
        thumbUrl: null
      }));
      this.activePageIdx = Math.max(0, Math.min(this.pages.length - 1, Number(saved.activePageIdx) || 0));
      this.undoStack = [];
      this.redoStack = [];
      this._bindScrollTracker();
      this.renderLayout();
      this.renderThumbs();
      this._emitStats();
      this._queueThumbGeneration();
      return true;
    }

    setZoom(nextZoom) {
      const vp = this.viewportEl;
      const prevRatio = vp && vp.scrollHeight > 0 ? vp.scrollTop / vp.scrollHeight : 0;
      this.zoom = Math.max(0.25, Math.min(4.0, Number(nextZoom) || 1));
      this.renderLayout();
      if (vp && prevRatio > 0) {
        vp.scrollTop = Math.round(prevRatio * vp.scrollHeight);
      }
      this._emitStats();
    }

    fitWidth() {
      if (!this.pages.length) return;
      const avail = Math.max(280, (this.viewportEl.clientWidth || 720) - 48);
      const p = this.pages[this.activePageIdx] || this.pages[0];
      const effW = (p.rotation % 180 === 0) ? p.widthPt : p.heightPt;
      this.setZoom(Math.min(2.2, avail / effW));
    }

    jumpToPage(pageNum1Based) {
      if (!this.pages.length) return;
      const idx = Math.max(0, Math.min(this.pages.length - 1, Math.round(Number(pageNum1Based) || 1) - 1));
      this.activePageIdx = idx;
      const p = this.pages[idx];
      const slot = this.viewportEl.querySelector(`[data-page-id="${p.id}"]`);
      if (slot) slot.scrollIntoView({ behavior: 'smooth', block: 'start' });
      this.renderThumbs();
      this._emitStats();
    }

    renderLayout() {
      if (this.observer) { this.observer.disconnect(); this.observer = null; }
      for (const pageId of Array.from(this.liveSlots.keys())) this._evictSlot(pageId, true);
      this.liveSlots.clear();
      this.lru = [];
      this.viewportEl.innerHTML = '';

      if (!this.pages.length) {
        this.viewportEl.innerHTML = '';
        return;
      }

      const inner = document.createElement('div');
      inner.className = 'pdf-pages-inner';
      inner.id = 'pdf-pages-inner';
      this.pagesInnerEl = inner;
      this.viewportEl.appendChild(inner);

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
        inner.appendChild(slot);

        const inkCtrl = InksheetInk.attachInkLayer(inkCanvas, {
          getToolState: () => this.getToolState(),
          getAnnotations: () => p.annotations,
          setAnnotations: (next) => { p.annotations = next; },
          getScrollContainer: () => this.viewportEl,
          onPenContextMenu: (x, y) => { if (this.onPenContextMenu) this.onPenContextMenu(x, y); },
          onBeforeMutate: () => { this.activePageIdx = idx; this._pushUndo(); },
          onCommit: () => { this.renderThumbs(); this._emitStats(); this.onMutate(); }
        });

        this.liveSlots.set(p.id, { slot, pdfCanvas, inkCanvas, renderTask: null, inkCtrl, rendered: false });
        this.observer.observe(slot);
      });

      this.syncInteractiveTool();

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
      if (remove && info.inkCtrl && info.inkCtrl.destroy) info.inkCtrl.destroy();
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
        if (!info.rendered) return;
        const vp = pdfPage.getViewport({ scale: this.zoom * dpr, rotation: (pdfPage.rotate + p.rotation) % 360 });
        const ctx = info.pdfCanvas.getContext('2d');
        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(0, 0, info.pdfCanvas.width, info.pdfCanvas.height);
        const task = pdfPage.render({ canvasContext: ctx, viewport: vp });
        info.renderTask = task;
        await task.promise;
        if (info.renderTask === task) info.renderTask = null;
      } catch (_) {}
      if (info.rendered) info.inkCtrl.redraw();
      this._emitStats();
    }

    /**
     * Sequentially generate tiny JPEG dataURL thumbnails using ONE recycled temporary canvas.
     * Canvas is zeroed after every page so memory never spikes.
     */
    async _queueThumbGeneration() {
      const token = ++this._thumbToken;
      const targetW = 108;
      const tmp = document.createElement('canvas');
      try {
        for (let i = 0; i < this.pages.length; i++) {
          if (token !== this._thumbToken) break;
          const p = this.pages[i];
          if (!p || p.thumbUrl) continue;

          const effW = (p.rotation % 180 === 0) ? p.widthPt : p.heightPt;
          const effH = (p.rotation % 180 === 0) ? p.heightPt : p.widthPt;
          const sc = targetW / Math.max(1, effW);

          if (p.srcIndex < 0) {
            tmp.width = targetW;
            tmp.height = Math.max(24, Math.round(effH * sc));
            const tx = tmp.getContext('2d');
            tx.fillStyle = '#FFFFFF';
            tx.fillRect(0, 0, tmp.width, tmp.height);
            p.thumbUrl = tmp.toDataURL('image/jpeg', 0.65);
          } else if (this.pdfDoc) {
            try {
              const pdfPage = await this.pdfDoc.getPage(p.srcIndex + 1);
              if (token !== this._thumbToken) break;
              const vp = pdfPage.getViewport({ scale: sc, rotation: (pdfPage.rotate + p.rotation) % 360 });
              tmp.width = Math.max(24, Math.round(vp.width));
              tmp.height = Math.max(24, Math.round(vp.height));
              const tx = tmp.getContext('2d');
              tx.fillStyle = '#FFFFFF';
              tx.fillRect(0, 0, tmp.width, tmp.height);
              await pdfPage.render({ canvasContext: tx, viewport: vp }).promise;
              p.thumbUrl = tmp.toDataURL('image/jpeg', 0.65);
            } catch (_) {}
          }
          // Free backing store immediately after every thumbnail
          tmp.width = 0;
          tmp.height = 0;

          if (p.thumbUrl && this.thumbsEl) {
            const imgWrap = this.thumbsEl.querySelector(`[data-thumb-id="${p.id}"]`);
            if (imgWrap) {
              imgWrap.innerHTML = `<img src="${p.thumbUrl}" alt="P${i + 1}" />`;
            }
          }
          // Yield to UI thread
          await new Promise((r) => setTimeout(r, 12));
        }
      } finally {
        tmp.width = 0;
        tmp.height = 0;
      }
    }

    renderThumbs() {
      if (!this.thumbsEl) return;
      if (!this._thumbTouchGuardBound) {
        this._thumbTouchGuardBound = true;
        this._thumbDragActive = false;
        this.thumbsEl.addEventListener('touchmove', (ev) => {
          if (this._thumbDragActive) ev.preventDefault();
        }, { passive: false });
      }
      const t = (k, f) => (global.InksheetI18n ? global.InksheetI18n.t(k) : f);
      this.thumbsEl.innerHTML = '';
      this.pages.forEach((p, idx) => {
        const effW = (p.rotation % 180 === 0) ? p.widthPt : p.heightPt;
        const effH = (p.rotation % 180 === 0) ? p.heightPt : p.widthPt;
        const aspect = Math.max(0.5, Math.min(2, effW / Math.max(1, effH)));

        const card = document.createElement('div');
        card.className = `thumb-item ${idx === this.activePageIdx ? 'active' : ''}`;
        card.dataset.idx = String(idx);
        card.tabIndex = 0;
        card.innerHTML = `
          <div class="thumb-head"><span>P${idx + 1}${p.srcIndex < 0 ? ' ' + t('thumb_blank', '(空)') : ''}</span><span style="font-family:var(--mono);font-size:10px;opacity:.75;">${p.annotations.length ? p.annotations.length + '✎' : (p.rotation ? p.rotation + '°' : '')}</span></div>
          <div class="thumb-preview-wrap" data-thumb-id="${p.id}" style="aspect-ratio:${aspect.toFixed(3)};">${p.thumbUrl ? `<img src="${p.thumbUrl}" alt="P${idx + 1}" draggable="false" />` : ''}</div>
          <div class="thumb-acts">
            <button type="button" data-a="rot" title="${t('thumb_rot', '旋转 90°')}">↻</button>
            <button type="button" data-a="dup" title="${t('thumb_dup', '复制页面')}">⧉</button>
            <button type="button" data-a="up" title="${t('thumb_up', '上移')}">↑</button>
            <button type="button" data-a="dn" title="${t('thumb_dn', '下移')}">↓</button>
            <button type="button" data-a="del" title="${t('thumb_del', '删除')}">✕</button>
          </div>`;

        // Pointer-Events drag-and-drop reorder (mouse, trackpad, pen, AND touch 160ms long-press + edge auto-scroll)
        let pressTimer = 0;
        let dragState = null;
        let autoScrollRaf = 0;
        const clearDropMarks = () => {
          this.thumbsEl.querySelectorAll('.thumb-item').forEach((el) => {
            el.classList.remove('drop-before', 'drop-after', 'dragging');
          });
        };
        const updateInsertion = (clientY) => {
          const items = Array.from(this.thumbsEl.querySelectorAll('.thumb-item'));
          let insertIdx = items.length;
          clearDropMarks();
          card.classList.add('dragging');
          for (let i = 0; i < items.length; i++) {
            const ir = items[i].getBoundingClientRect();
            if (clientY < ir.top + ir.height * 0.5) {
              insertIdx = i;
              items[i].classList.add('drop-before');
              break;
            }
          }
          if (insertIdx === items.length && items.length) {
            items[items.length - 1].classList.add('drop-after');
          }
          if (dragState) dragState.targetIdx = insertIdx;
        };
        const stepAutoScroll = () => {
          if (!dragState || !dragState.active) { autoScrollRaf = 0; return; }
          const railRect = this.thumbsEl.getBoundingClientRect();
          const edge = 56;
          const y = dragState.lastY;
          let delta = 0;
          if (y < railRect.top + edge) {
            const ratio = Math.max(0.2, Math.min(1, (railRect.top + edge - y) / edge));
            delta = -Math.round(3 + ratio * 9);
          } else if (y > railRect.bottom - edge) {
            const ratio = Math.max(0.2, Math.min(1, (y - (railRect.bottom - edge)) / edge));
            delta = Math.round(3 + ratio * 9);
          }
          if (delta !== 0) {
            this.thumbsEl.scrollTop += delta;
            updateInsertion(y);
          }
          autoScrollRaf = requestAnimationFrame(stepAutoScroll);
        };
        const onWinMove = (ev) => {
          if (!dragState || ev.pointerId !== dragState.pointerId) return;
          dragState.lastY = ev.clientY;
          const dist = Math.hypot(ev.clientX - dragState.startX, ev.clientY - dragState.startY);
          if (!dragState.active) {
            if (ev.pointerType === 'touch') {
              if (dist > 10 && pressTimer) { clearTimeout(pressTimer); pressTimer = 0; cleanupListeners(); dragState = null; }
            } else if (dist > 6) {
              beginDrag(ev);
            }
            return;
          }
          ev.preventDefault();
          dragState.ghost.style.top = `${ev.clientY - dragState.offsetY}px`;
          updateInsertion(ev.clientY);
        };
        const cleanupListeners = () => {
          window.removeEventListener('pointermove', onWinMove);
          window.removeEventListener('pointerup', finishDrag);
          window.removeEventListener('pointercancel', finishDrag);
          if (autoScrollRaf) { cancelAnimationFrame(autoScrollRaf); autoScrollRaf = 0; }
        };
        const finishDrag = (ev) => {
          if (pressTimer) { clearTimeout(pressTimer); pressTimer = 0; }
          if (!dragState || (ev && ev.pointerId !== dragState.pointerId)) return;
          const st = dragState;
          dragState = null;
          this._thumbDragActive = false;
          cleanupListeners();
          if (st.active) {
            st.ghost.remove();
            clearDropMarks();
            const toIdx = st.targetIdx > st.fromIdx ? st.targetIdx - 1 : st.targetIdx;
            if (toIdx !== st.fromIdx) {
              this.movePageTo(st.fromIdx, toIdx);
            }
          }
        };
        const beginDrag = (ev) => {
          const r = card.getBoundingClientRect();
          const ghost = card.cloneNode(true);
          ghost.classList.add('thumb-drag-ghost');
          ghost.style.width = `${r.width}px`;
          ghost.style.left = `${r.left}px`;
          ghost.style.top = `${r.top}px`;
          document.body.appendChild(ghost);
          card.classList.add('dragging');
          this._thumbDragActive = true;
          try { if (navigator.vibrate) navigator.vibrate(12); } catch (_) {}
          dragState = {
            pointerId: ev.pointerId,
            fromIdx: idx,
            targetIdx: idx,
            startX: ev.clientX,
            startY: ev.clientY,
            lastY: ev.clientY,
            offsetY: ev.clientY - r.top,
            ghost,
            active: true
          };
          updateInsertion(ev.clientY);
          autoScrollRaf = requestAnimationFrame(stepAutoScroll);
        };
        card.addEventListener('pointerdown', (ev) => {
          if (ev.target.closest('button')) return;
          if (ev.pointerType === 'mouse' && ev.button !== 0) return;
          if (this.pages.length < 2) return;
          dragState = { pointerId: ev.pointerId, fromIdx: idx, targetIdx: idx, startX: ev.clientX, startY: ev.clientY, lastY: ev.clientY, active: false };
          window.addEventListener('pointermove', onWinMove, { passive: false });
          window.addEventListener('pointerup', finishDrag);
          window.addEventListener('pointercancel', finishDrag);
          if (ev.pointerType === 'touch') {
            pressTimer = setTimeout(() => {
              pressTimer = 0;
              if (dragState && !dragState.active) beginDrag(ev);
            }, 160);
          }
        });

        card.onclick = (e) => {
          if (e.target.closest('button')) return;
          this.activePageIdx = idx;
          const slot = this.viewportEl.querySelector(`[data-page-id="${p.id}"]`);
          if (slot) slot.scrollIntoView({ behavior: 'smooth', block: 'center' });
          this.renderThumbs();
          this._emitStats();
        };
        card.querySelector('[data-a="rot"]').onclick = () => this.rotatePage(idx, 90);
        card.querySelector('[data-a="dup"]').onclick = () => this.duplicatePage(idx);
        card.querySelector('[data-a="up"]').onclick = () => this.movePage(idx, -1);
        card.querySelector('[data-a="dn"]').onclick = () => this.movePage(idx, 1);
        card.querySelector('[data-a="del"]').onclick = () => this.deletePage(idx);
        this.thumbsEl.appendChild(card);
      });
    }

    rotatePage(idx, deg = 90) {
      if (!this.pages[idx]) return;
      this.pages[idx].rotation = (this.pages[idx].rotation + deg + 360) % 360;
      this.pages[idx].thumbUrl = null;
      this.renderLayout(); this.renderThumbs(); this._emitStats();
      this._queueThumbGeneration();
      this.onMutate();
    }
    duplicatePage(idx) {
      if (!this.pages[idx]) return;
      const src = this.pages[idx];
      const copy = {
        id: InksheetInk.uid(),
        srcIndex: src.srcIndex,
        widthPt: src.widthPt,
        heightPt: src.heightPt,
        rotation: src.rotation,
        annotations: JSON.parse(JSON.stringify(src.annotations || [])),
        thumbUrl: src.thumbUrl
      };
      this.pages.splice(idx + 1, 0, copy);
      this.activePageIdx = idx + 1;
      this.renderLayout(); this.renderThumbs(); this._emitStats();
      if (!copy.thumbUrl) this._queueThumbGeneration();
      this.onMutate();
    }
    copyPage(idx = this.activePageIdx) {
      const src = this.pages[idx];
      if (!src) return false;
      this.copiedPage = {
        srcIndex: src.srcIndex,
        widthPt: src.widthPt,
        heightPt: src.heightPt,
        rotation: src.rotation || 0,
        annotations: JSON.parse(JSON.stringify(src.annotations || [])),
        thumbUrl: src.thumbUrl || null
      };
      return true;
    }
    cutPage(idx = this.activePageIdx) {
      if (!this.pages[idx]) return false;
      if (this.pages.length <= 1) {
        this.onToast((global.InksheetI18n && global.InksheetI18n.t('t_min_page')) || '至少保留 1 页');
        return false;
      }
      this.copyPage(idx);
      this.deletePage(idx);
      return true;
    }
    pastePage(afterIdx = this.activePageIdx) {
      if (!this.copiedPage) return false;
      const src = this.copiedPage;
      const pos = Math.max(0, Math.min(this.pages.length, afterIdx + 1));
      const copy = {
        id: InksheetInk.uid(),
        srcIndex: src.srcIndex,
        widthPt: src.widthPt,
        heightPt: src.heightPt,
        rotation: src.rotation || 0,
        annotations: JSON.parse(JSON.stringify(src.annotations || [])),
        thumbUrl: src.thumbUrl || null
      };
      this.pages.splice(pos, 0, copy);
      this.activePageIdx = pos;
      this.renderLayout(); this.renderThumbs(); this._emitStats();
      if (!copy.thumbUrl) this._queueThumbGeneration();
      this.onMutate();
      return true;
    }
    hasCopiedPage() { return !!this.copiedPage; }
    movePageTo(fromIdx, toIdx) {
      if (fromIdx < 0 || fromIdx >= this.pages.length) return;
      const target = Math.max(0, Math.min(this.pages.length - 1, toIdx));
      if (target === fromIdx) return;
      const [item] = this.pages.splice(fromIdx, 1);
      this.pages.splice(target, 0, item);
      this.activePageIdx = target;
      this.renderLayout(); this.renderThumbs(); this._emitStats();
      this.onMutate();
    }
    movePage(idx, delta) {
      const target = idx + delta;
      if (target < 0 || target >= this.pages.length) return;
      this.movePageTo(idx, target);
    }
    deletePage(idx) {
      if (this.pages.length <= 1) {
        this.onToast((global.InksheetI18n && global.InksheetI18n.t('t_min_page')) || '至少保留 1 页');
        return;
      }
      this.pages.splice(idx, 1);
      this.activePageIdx = Math.min(this.activePageIdx, this.pages.length - 1);
      this.renderLayout(); this.renderThumbs(); this._emitStats();
      this.onMutate();
    }
    insertBlankPage(afterIdx = null) {
      const ref = this.pages[this.activePageIdx] || { widthPt: 595, heightPt: 842 };
      const pos = afterIdx === null ? this.activePageIdx + 1 : afterIdx;
      this.pages.splice(pos, 0, { id: InksheetInk.uid(), srcIndex: -1, widthPt: ref.widthPt, heightPt: ref.heightPt, rotation: 0, annotations: [], thumbUrl: null });
      this.renderLayout(); this.renderThumbs(); this._emitStats();
      this._queueThumbGeneration();
      this.onMutate();
    }
    clearPageAnnotations(idx = this.activePageIdx) {
      const p = this.pages[idx];
      if (!p || !p.annotations || !p.annotations.length) return false;
      this._pushUndo();
      p.annotations = [];
      this._redrawLiveInk();
      this.renderThumbs();
      this._emitStats();
      this.onMutate();
      return true;
    }
    deleteLastAnnotation(idx = this.activePageIdx) {
      const p = this.pages[idx];
      if (!p || !p.annotations || !p.annotations.length) return false;
      this._pushUndo();
      p.annotations = p.annotations.slice(0, -1);
      this._redrawLiveInk();
      this.renderThumbs();
      this._emitStats();
      this.onMutate();
      return true;
    }

    /* ---------------- Rotation-Accurate Native Vector PDF Export ---------------- */
    async exportAnnotatedPdf(opts = {}) {
      const { PDFDocument, rgb, degrees } = global.PDFLib;
      const outDoc = await PDFDocument.create();
      const srcDoc = this.sourceBytes ? await PDFDocument.load(this.sourceBytes, { ignoreEncryption: true }) : null;
      const watermarkText = String(opts.watermarkText || '').trim();
      const watermarkOpacity = Math.max(0.04, Math.min(0.85, Number(opts.watermarkOpacity ?? 0.18)));
      const addPageNumbers = !!opts.addPageNumbers;
      const watermarkCache = new Map();

      for (let pageIdx = 0; pageIdx < this.pages.length; pageIdx++) {
        const p = this.pages[pageIdx];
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

        const { width: W, height: H } = outPage.getSize();
        const effRot = ((outPage.getRotation().angle % 360) + 360) % 360;
        const dispW = (effRot % 180 === 0) ? W : H;
        const dispH = (effRot % 180 === 0) ? H : W;
        const baseUnit = Math.min(dispW, dispH);
        const mapPt = makeCoordMapper(W, H, effRot);

        const drawDisplayRectImage = async (canvas, nx, ny, dwPt, dhPt, opacity = 1) => {
          const img = await embedCounterRotatedCanvas(outDoc, canvas, effRot);
          const c0 = mapPt(nx, ny);
          const c1 = mapPt(nx + dwPt / Math.max(1, dispW), ny + dhPt / Math.max(1, dispH));
          const minX = Math.min(c0.x, c1.x);
          const minY = Math.min(c0.y, c1.y);
          outPage.drawImage(img, {
            x: minX,
            y: minY,
            width: Math.abs(c1.x - c0.x),
            height: Math.abs(c1.y - c0.y),
            opacity
          });
        };

        if (!opts.skipInk && p.annotations?.length) {
          for (const ann of p.annotations) {
            const c = hexToRgb01(ann.color || '#0284C7');
            const color = rgb(c.r, c.g, c.b);
            const lw = Math.max(0.8, (ann.width || 0.004) * baseUnit);

            if ((ann.tool === 'pen' || ann.tool === 'highlighter') && ann.points?.length) {
              const isHL = ann.tool === 'highlighter';
              const op = isHL ? (ann.opacity ?? 0.36) : (ann.opacity ?? 1);
              const thick = isHL ? Math.max(6, lw * 3.4) : lw;
              if (ann.points.length === 1) {
                const pt = mapPt(ann.points[0].x, ann.points[0].y);
                outPage.drawCircle({ x: pt.x, y: pt.y, size: Math.max(0.8, thick / 2), color, opacity: op });
              } else {
                for (let i = 1; i < ann.points.length; i++) {
                  const a = ann.points[i - 1], b = ann.points[i];
                  outPage.drawLine({
                    start: mapPt(a.x, a.y),
                    end: mapPt(b.x, b.y),
                    thickness: thick, color, opacity: op
                  });
                }
              }
            } else if (ann.tool === 'line' || ann.tool === 'arrow') {
              outPage.drawLine({
                start: mapPt(ann.x1, ann.y1),
                end: mapPt(ann.x2, ann.y2),
                thickness: lw, color, opacity: ann.opacity ?? 1
              });
              if (ann.tool === 'arrow') {
                // Compute arrowhead wings in display pixel space, then map back through mapPt
                const dx = (ann.x2 - ann.x1) * dispW;
                const dy = (ann.y2 - ann.y1) * dispH;
                const ang = Math.atan2(dy, dx);
                const hl = Math.max(6, lw * 4);
                const w1 = { x: ann.x2 - (hl * Math.cos(ang - 0.45)) / dispW, y: ann.y2 - (hl * Math.sin(ang - 0.45)) / dispH };
                const w2 = { x: ann.x2 - (hl * Math.cos(ang + 0.45)) / dispW, y: ann.y2 - (hl * Math.sin(ang + 0.45)) / dispH };
                const tip = mapPt(ann.x2, ann.y2);
                outPage.drawLine({ start: tip, end: mapPt(w1.x, w1.y), thickness: lw, color, opacity: ann.opacity ?? 1 });
                outPage.drawLine({ start: tip, end: mapPt(w2.x, w2.y), thickness: lw, color, opacity: ann.opacity ?? 1 });
              }
            } else if (ann.tool === 'rect') {
              const x1 = Math.min(ann.x1, ann.x2), x2 = Math.max(ann.x1, ann.x2);
              const y1 = Math.min(ann.y1, ann.y2), y2 = Math.max(ann.y1, ann.y2);
              const pTL = mapPt(x1, y1), pTR = mapPt(x2, y1), pBR = mapPt(x2, y2), pBL = mapPt(x1, y2);
              const op = ann.opacity ?? 1;
              outPage.drawLine({ start: pTL, end: pTR, thickness: lw, color, opacity: op });
              outPage.drawLine({ start: pTR, end: pBR, thickness: lw, color, opacity: op });
              outPage.drawLine({ start: pBR, end: pBL, thickness: lw, color, opacity: op });
              outPage.drawLine({ start: pBL, end: pTL, thickness: lw, color, opacity: op });
            } else if (ann.tool === 'ellipse') {
              const cx = (ann.x1 + ann.x2) * 0.5;
              const cy = (ann.y1 + ann.y2) * 0.5;
              const rx = Math.abs(ann.x2 - ann.x1) * 0.5;
              const ry = Math.abs(ann.y2 - ann.y1) * 0.5;
              const segs = 36;
              let prevPt = mapPt(cx + rx, cy);
              for (let s = 1; s <= segs; s++) {
                const a = (s / segs) * Math.PI * 2;
                const curPt = mapPt(cx + Math.cos(a) * rx, cy + Math.sin(a) * ry);
                outPage.drawLine({ start: prevPt, end: curPt, thickness: lw, color, opacity: ann.opacity ?? 1 });
                prevPt = curPt;
              }
            } else if (ann.tool === 'text' && ann.text) {
              const fs = Math.max(10, Math.round((ann.fontSize || 0.026) * baseUnit));
              const rawText = String(ann.text);
              if (effRot === 0 && !hasNonLatin1(rawText) && !rawText.includes('\n')) {
                outPage.drawText(rawText, { x: ann.x * W, y: Math.max(0, (1 - ann.y) * H - fs * 0.9), size: fs, color, opacity: ann.opacity ?? 1 });
              } else {
                const lines = rawText.split('\n');
                const tc = document.createElement('canvas');
                const tx = tc.getContext('2d');
                const fontPx = fs * 3;
                const lineH = fontPx * 1.25;
                tx.font = `600 ${fontPx}px -apple-system,"PingFang SC","Noto Sans SC","Microsoft YaHei",sans-serif`;
                const maxW = lines.reduce((m, ln) => Math.max(m, tx.measureText(ln).width), 16);
                tc.width = Math.max(12, Math.ceil(maxW + 18));
                tc.height = Math.max(12, Math.ceil(lines.length * lineH + fontPx * 0.25));
                tx.font = `600 ${fontPx}px -apple-system,"PingFang SC","Noto Sans SC","Microsoft YaHei",sans-serif`;
                tx.textBaseline = 'top';
                tx.fillStyle = ann.color || '#DC2626';
                lines.forEach((ln, idx) => tx.fillText(ln, 6, 4 + idx * lineH));
                const dwPt = tc.width / 3;
                const dhPt = tc.height / 3;
                await drawDisplayRectImage(tc, ann.x, ann.y, dwPt, dhPt, ann.opacity ?? 1);
                tc.width = 0; tc.height = 0;
              }
            }
          }
        }

        // Optional diagonal watermark stamp (cached per page size & rotation)
        if (watermarkText) {
          const wmKey = `${Math.round(dispW)}x${Math.round(dispH)}x${effRot}`;
          let wmImg = watermarkCache.get(wmKey);
          if (!wmImg) {
            const wc = document.createElement('canvas');
            wc.width = Math.max(120, Math.round(dispW * 1.4));
            wc.height = Math.max(120, Math.round(dispH * 1.4));
            const wx = wc.getContext('2d');
            wx.translate(wc.width / 2, wc.height / 2);
            wx.rotate((-32 * Math.PI) / 180);
            const fpx = Math.max(20, Math.round(Math.min(wc.width, wc.height) * 0.055));
            wx.font = `700 ${fpx}px -apple-system,"PingFang SC","Noto Sans SC","Microsoft YaHei",sans-serif`;
            wx.fillStyle = '#334155';
            wx.textAlign = 'center';
            wx.textBaseline = 'middle';
            const stepX = Math.max(200, Math.round(wx.measureText(watermarkText).width + 110));
            const stepY = Math.max(140, fpx * 4);
            for (let y = -wc.height; y <= wc.height; y += stepY) {
              for (let x = -wc.width; x <= wc.width; x += stepX) {
                wx.fillText(watermarkText, x, y);
              }
            }
            wmImg = await embedCounterRotatedCanvas(outDoc, wc, effRot);
            wc.width = 0; wc.height = 0;
            watermarkCache.set(wmKey, wmImg);
          }
          outPage.drawImage(wmImg, { x: 0, y: 0, width: W, height: H, opacity: watermarkOpacity });
        }

        // Optional centered footer page number
        if (addPageNumbers) {
          const lbl = `${pageIdx + 1} / ${this.pages.length}`;
          if (effRot === 0) {
            outPage.drawText(lbl, { x: W * 0.5 - lbl.length * 3, y: 18, size: 10, color: rgb(0.35, 0.38, 0.44), opacity: 0.85 });
          } else {
            const nc = document.createElement('canvas');
            nc.width = 240; nc.height = 48;
            const nx = nc.getContext('2d');
            nx.font = '600 28px ui-monospace, Menlo, Consolas, monospace';
            nx.fillStyle = '#475569';
            nx.textAlign = 'center';
            nx.textBaseline = 'middle';
            nx.fillText(lbl, 120, 24);
            const dwPt = 80, dhPt = 16;
            await drawDisplayRectImage(nc, (dispW - dwPt) / 2 / dispW, (dispH - 32) / dispH, dwPt, dhPt, 0.85);
            nc.width = 0; nc.height = 0;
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
      if (!nums.length) throw new Error((global.InksheetI18n && global.InksheetI18n.t('t_bad_range')) || '页码范围无效');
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
          ink.width = 0; ink.height = 0;
        }
        const jpgBlob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', quality));
        const img = await out.embedJpg(new Uint8Array(await jpgBlob.arrayBuffer()));
        const effW = (p.rotation % 180 === 0) ? p.widthPt : p.heightPt;
        const effH = (p.rotation % 180 === 0) ? p.heightPt : p.widthPt;
        const pg = out.addPage([effW, effH]);
        pg.drawImage(img, { x: 0, y: 0, width: effW, height: effH });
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
          ink.width = 0; ink.height = 0;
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
