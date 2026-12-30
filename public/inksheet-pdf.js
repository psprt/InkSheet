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

  function parsePageRangeDetailed(str, maxPages, opts = {}) {
    const max = Math.max(0, Math.floor(Number(maxPages) || 0));
    const preserveOrder = opts.preserveOrder !== false;
    const allowDup = Boolean(opts.allowDup);
    const emptyMeansAll = Boolean(opts.emptyMeansAll);
    const raw = String(str ?? '').trim();
    if (!raw) {
      if (emptyMeansAll && max > 0) {
        return { pages: Array.from({ length: max }, (_, i) => i + 1), invalidTokens: [] };
      }
      return { pages: [], invalidTokens: [] };
    }
    const tokens = raw.split(/[,，、;；\s]+/).map(s => s.trim()).filter(Boolean);
    const pages = [];
    const seen = new Set();
    const invalidTokens = [];
    const pushPage = (p) => {
      if (!Number.isInteger(p) || p < 1 || p > max) return false;
      if (!allowDup) {
        if (seen.has(p)) return true;
        seen.add(p);
      }
      pages.push(p);
      return true;
    };
    const SEP_RE = /^(\d*)\s*[-–—~～到至]\s*(\d*)$/;
    for (const tok of tokens) {
      const m = tok.match(SEP_RE);
      if (m && (m[1] || m[2])) {
        const aRaw = m[1] ? Number(m[1]) : 1;
        const bRaw = m[2] ? Number(m[2]) : max;
        if (!Number.isInteger(aRaw) || !Number.isInteger(bRaw) || aRaw < 1 || bRaw < 1 || aRaw > max || bRaw > max) {
          invalidTokens.push(tok);
          continue;
        }
        const step = aRaw <= bRaw ? 1 : -1;
        for (let p = aRaw; step > 0 ? p <= bRaw : p >= bRaw; p += step) {
          pushPage(p);
        }
      } else if (/^\d+$/.test(tok)) {
        const v = Number(tok);
        if (!pushPage(v)) invalidTokens.push(tok);
      } else {
        invalidTokens.push(tok);
      }
    }
    if (!preserveOrder) pages.sort((a, b) => a - b);
    return { pages, invalidTokens };
  }

  function parsePageRange(str, maxPages, opts = {}) {
    return parsePageRangeDetailed(str, maxPages, opts).pages;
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
      this.onCropChange = opts.onCropChange || (() => {});
      this.onLayoutRendered = opts.onLayoutRendered || (() => {});

      this.pdfjsLib = null;
      this.pdfDoc = null;
      this.sourceBytes = null;
      this.fileName = 'document.pdf';
      this.zoom = 1.15;
      this.viewMode = 'single'; // 'single' | 'two' | 'multi'
      this.coverPage = true;
      this.multiCols = 3;
      this.maxLive = MAX_LIVE_CANVASES;
      this.copiedPage = null;
      this._textCache = new Map();
      this._paraCache = new Map();

      // Crop state (normalized [0..1] on active page)
      this.cropActive = false;
      this.crop = { x: 0.08, y: 0.08, w: 0.84, h: 0.84 };
      this._cropOverlayEl = null;

      // Translation overlay state (pageId -> translated block array)
      this.transMap = new Map();
      this.transMode = 'side';
      this.transActiveIdx = -1;
      this.onTransBlockClick = opts.onTransBlockClick || null;
      this.onTransBlockHover = opts.onTransBlockHover || null;

      // Smooth in-place zoom state
      this._zoomRenderTimer = 0;
      this._zoomGen = 0;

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

    _effectiveMaxLive() {
      if (this.viewMode === 'multi') return 20;
      if (this.viewMode === 'two') return 12;
      return MAX_LIVE_CANVASES;
    }

    setViewMode(nextMode, opts = {}) {
      const m = (nextMode === 'two' || nextMode === 'multi') ? nextMode : 'single';
      this.viewMode = m;
      if (typeof opts.coverPage === 'boolean') this.coverPage = opts.coverPage;
      if (opts.multiCols === 2 || opts.multiCols === 3 || opts.multiCols === 4) {
        this.multiCols = opts.multiCols;
      }
      this.maxLive = this._effectiveMaxLive();
      if (this.pages.length) {
        this.renderLayout();
        if (opts.autoFit !== false) {
          this.fitWidth();
        }
        const cur = this.pages[this.activePageIdx];
        const slot = cur && this.viewportEl ? this.viewportEl.querySelector(`[data-page-id="${cur.id}"]`) : null;
        if (slot) slot.scrollIntoView({ behavior: 'auto', block: 'nearest' });
      }
      this._emitStats();
    }

    _clonePagesMeta() {
      return this.pages.map((p) => ({
        id: p.id,
        srcIndex: p.srcIndex,
        widthPt: p.widthPt,
        heightPt: p.heightPt,
        rotation: p.rotation || 0,
        annotations: JSON.parse(JSON.stringify(p.annotations || [])),
        comments: JSON.parse(JSON.stringify(p.comments || [])),
        textEdits: JSON.parse(JSON.stringify(p.textEdits || [])),
        thumbUrl: null
      }));
    }

    _pruneStructuralSnapshots(stack) {
      let n = 0;
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i] && stack[i].type === 'structural') {
          n++;
          if (n > 5) stack.splice(i, 1);
        }
      }
    }

    _pushUndo() {
      this.undoStack.push({ type: 'ink', snap: this._currentUndoSnap() });
      if (this.undoStack.length > 40) this.undoStack.shift();
      this.redoStack = [];
    }

    _pushStructuralUndo() {
      this.undoStack.push({
        type: 'structural',
        sourceBytes: this.sourceBytes ? this.sourceBytes.slice() : null,
        pages: this._clonePagesMeta(),
        activePageIdx: this.activePageIdx
      });
      this._pruneStructuralSnapshots(this.undoStack);
      this.redoStack = [];
    }

    _currentUndoSnap() {
      const snap = {};
      for (const p of this.pages) {
        snap[p.id] = JSON.parse(JSON.stringify(p.annotations || []));
      }
      return snap;
    }

    async _restoreStructuralSnap(entry) {
      if (!entry || !entry.sourceBytes) return;
      const lib = await this.ensurePdfJs();
      await this.destroyDoc();
      this.sourceBytes = entry.sourceBytes.slice();
      this.pdfDoc = await lib.getDocument({ data: this.sourceBytes.slice() }).promise;
      this.pages = entry.pages.map((p) => ({
        id: p.id,
        srcIndex: p.srcIndex,
        widthPt: p.widthPt,
        heightPt: p.heightPt,
        rotation: p.rotation || 0,
        annotations: JSON.parse(JSON.stringify(p.annotations || [])),
        comments: JSON.parse(JSON.stringify(p.comments || [])),
        textEdits: JSON.parse(JSON.stringify(p.textEdits || [])),
        thumbUrl: null
      }));
      this.activePageIdx = Math.max(0, Math.min(this.pages.length - 1, entry.activePageIdx || 0));
      this._bindScrollTracker();
      this.renderLayout();
      this.renderThumbs();
      this._emitStats();
      this._queueThumbGeneration();
      this.onMutate();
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
      const entry = this.undoStack.pop();
      if (entry && entry.type === 'structural') {
        this.redoStack.push({
          type: 'structural',
          sourceBytes: this.sourceBytes ? this.sourceBytes.slice() : null,
          pages: this._clonePagesMeta(),
          activePageIdx: this.activePageIdx
        });
        this._pruneStructuralSnapshots(this.redoStack);
        this._restoreStructuralSnap(entry);
        return true;
      }
      this.redoStack.push({ type: 'ink', snap: this._currentUndoSnap() });
      this._applyUndoSnap(entry && entry.type === 'ink' ? entry.snap : entry);
      return true;
    }

    redo() {
      if (!this.redoStack.length) return false;
      const entry = this.redoStack.pop();
      if (entry && entry.type === 'structural') {
        this.undoStack.push({
          type: 'structural',
          sourceBytes: this.sourceBytes ? this.sourceBytes.slice() : null,
          pages: this._clonePagesMeta(),
          activePageIdx: this.activePageIdx
        });
        this._pruneStructuralSnapshots(this.undoStack);
        this._restoreStructuralSnap(entry);
        return true;
      }
      this.undoStack.push({ type: 'ink', snap: this._currentUndoSnap() });
      this._applyUndoSnap(entry && entry.type === 'ink' ? entry.snap : entry);
      return true;
    }

    _redrawLiveInk() {
      for (const info of this.liveSlots.values()) {
        if (info.inkCtrl) info.inkCtrl.redraw();
      }
    }

    syncInteractiveTool() {
      const ts = this.getToolState();
      const interactive = !this.cropActive && (!ts || (ts.tool !== 'pan' && ts.tool !== 'comment' && ts.tool !== 'redact' && ts.tool !== 'edit-text'));
      for (const info of this.liveSlots.values()) {
        if (info.inkCtrl && info.inkCtrl.setInteractive) info.inkCtrl.setInteractive(interactive);
      }
    }

    _totalAnnotations() {
      return this.pages.reduce((s, p) => s + (p.annotations ? p.annotations.length : 0), 0);
    }

    _totalComments() {
      return this.pages.reduce((s, p) => s + (p.comments ? p.comments.length : 0), 0);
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
        commentCount: this._totalComments(),
        viewMode: this.viewMode,
        coverPage: this.coverPage,
        multiCols: this.multiCols,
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
          const centerX = vpRect.left + vpRect.width * 0.5;
          const centerY = vpRect.top + vpRect.height * 0.45;
          let bestIdx = this.activePageIdx;
          let bestDist = Infinity;
          this.viewportEl.querySelectorAll('.pdf-page-slot').forEach((el) => {
            const r = el.getBoundingClientRect();
            const d = Math.hypot((r.left + r.right) * 0.5 - centerX, (r.top + r.bottom) * 0.5 - centerY);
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
      if (this._zoomRenderTimer) { clearTimeout(this._zoomRenderTimer); this._zoomRenderTimer = 0; }
      this._zoomGen++;
      this._unmountCropOverlay();
      this.cropActive = false;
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
      this.transMap.clear();
      if (this._textCache) this._textCache.clear();
      if (this._paraCache) this._paraCache.clear();
    }

    async loadBytes(u8, fileName = 'document.pdf', preserveAnnotations = false) {
      const oldAnns = preserveAnnotations ? this.pages.map((p) => p.annotations) : null;
      const oldCms = preserveAnnotations ? this.pages.map((p) => p.comments || []) : null;
      const oldTes = preserveAnnotations ? this.pages.map((p) => p.textEdits || []) : null;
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
          comments: (oldCms && oldCms[i - 1]) ? oldCms[i - 1] : [],
          textEdits: (oldTes && oldTes[i - 1]) ? oldTes[i - 1] : [],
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
          annotations: JSON.parse(JSON.stringify(p.annotations || [])),
          comments: JSON.parse(JSON.stringify(p.comments || [])),
          textEdits: JSON.parse(JSON.stringify(p.textEdits || []))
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
        comments: Array.isArray(p.comments) ? p.comments : [],
        textEdits: Array.isArray(p.textEdits) ? p.textEdits : [],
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

    setZoom(nextZoom, anchor = null) {
      const clamped = Math.max(0.25, Math.min(4.0, Number(nextZoom) || 1));
      const vp = this.viewportEl;
      if (!vp || !this.pages.length || !this.liveSlots.size) {
        this.zoom = clamped;
        this._emitStats();
        return;
      }

      // 1. Capture focal anchor BEFORE resizing slots
      let focal = null;
      const vpRect = vp.getBoundingClientRect();
      if (anchor && anchor.slotId && this.liveSlots.has(anchor.slotId)) {
        focal = {
          slotId: anchor.slotId,
          relX: anchor.relX,
          relY: anchor.relY,
          targetClientX: anchor.targetClientX,
          targetClientY: anchor.targetClientY
        };
      } else {
        const cx = (anchor && typeof anchor.clientX === 'number') ? anchor.clientX : (vpRect.left + vpRect.width * 0.5);
        const cy = (anchor && typeof anchor.clientY === 'number') ? anchor.clientY : (vpRect.top + vpRect.height * 0.5);
        let best = null;
        let bestDist = Infinity;
        for (const [pageId, info] of this.liveSlots.entries()) {
          const r = info.slot.getBoundingClientRect();
          const dx = cx >= r.left && cx <= r.right ? 0 : Math.min(Math.abs(cx - r.left), Math.abs(cx - r.right));
          const dy = cy >= r.top && cy <= r.bottom ? 0 : Math.min(Math.abs(cy - r.top), Math.abs(cy - r.bottom));
          const d = Math.hypot(dx, dy);
          if (d < bestDist) { bestDist = d; best = { pageId, r }; }
        }
        if (best && best.r.width > 0 && best.r.height > 0) {
          focal = {
            slotId: best.pageId,
            relX: (cx - best.r.left) / best.r.width,
            relY: (cy - best.r.top) / best.r.height,
            targetClientX: cx,
            targetClientY: cy
          };
        }
      }

      // 2. Resize all slots IN PLACE — existing canvases remain painted (ZERO flash!)
      this.zoom = clamped;
      for (const p of this.pages) {
        const info = this.liveSlots.get(p.id);
        if (!info) continue;
        const effW = (p.rotation % 180 === 0) ? p.widthPt : p.heightPt;
        const effH = (p.rotation % 180 === 0) ? p.heightPt : p.widthPt;
        info.slot.style.width = `${Math.round(effW * this.zoom)}px`;
        info.slot.style.height = `${Math.round(effH * this.zoom)}px`;
      }

      // 3. Synchronously restore focal scroll position
      if (focal) {
        const info = this.liveSlots.get(focal.slotId);
        if (info) {
          const nr = info.slot.getBoundingClientRect();
          const curX = nr.left + focal.relX * nr.width;
          const curY = nr.top + focal.relY * nr.height;
          vp.scrollLeft += curX - focal.targetClientX;
          vp.scrollTop += curY - focal.targetClientY;
        }
      }

      if (this.cropActive) this._syncCropOverlay();
      this._emitStats();
      this._scheduleCrispRerender(anchor && anchor.immediate ? 16 : 110);
    }

    _scheduleCrispRerender(delayMs = 110) {
      if (this._zoomRenderTimer) clearTimeout(this._zoomRenderTimer);
      const gen = ++this._zoomGen;
      this._zoomRenderTimer = setTimeout(() => {
        this._zoomRenderTimer = 0;
        this._rerenderVisibleSlots(gen);
      }, delayMs);
    }

    _rerenderVisibleSlots(gen) {
      if (gen !== this._zoomGen || !this.viewportEl) return;
      const vpRect = this.viewportEl.getBoundingClientRect();
      const margin = 360;
      const visibleIds = [];
      for (const p of this.pages) {
        const info = this.liveSlots.get(p.id);
        if (!info) continue;
        const r = info.slot.getBoundingClientRect();
        if (
          r.bottom >= vpRect.top - margin && r.top <= vpRect.bottom + margin &&
          r.right >= vpRect.left - margin && r.left <= vpRect.right + margin
        ) {
          visibleIds.push(p.id);
        }
      }
      for (const pageId of visibleIds) {
        this._renderPageById(pageId, true, gen);
      }
    }

    fitWidth() {
      if (!this.pages.length) return;
      const cols = this.viewMode === 'multi'
        ? Math.min(this.multiCols, this.pages.length)
        : (this.viewMode === 'two' && this.pages.length > 1 ? 2 : 1);
      const gap = cols > 1 ? (cols - 1) * 14 : 0;
      const avail = Math.max(240, (this.viewportEl.clientWidth || 720) - 44 - gap);
      const p = this.pages[this.activePageIdx] || this.pages[0];
      let effW = (p.rotation % 180 === 0) ? p.widthPt : p.heightPt;
      if (this.viewMode === 'two' && this.pages.length > 1) {
        const useCover = this.coverPage && this.pages.length > 2;
        let pairStart = 0;
        if (useCover) {
          pairStart = this.activePageIdx === 0 ? 0 : (this.activePageIdx % 2 === 1 ? this.activePageIdx : this.activePageIdx - 1);
        } else {
          pairStart = this.activePageIdx - (this.activePageIdx % 2);
        }
        const pairCount = (useCover && pairStart === 0) ? 1 : 2;
        for (let i = pairStart; i < Math.min(this.pages.length, pairStart + pairCount); i++) {
          const pp = this.pages[i];
          const w = (pp.rotation % 180 === 0) ? pp.widthPt : pp.heightPt;
          if (w > effW) effW = w;
        }
      }
      this.setZoom(Math.max(0.25, Math.min(2.2, avail / (effW * cols))), { immediate: true });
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
      inner.dataset.view = this.viewMode;
      inner.style.setProperty('--pdf-cols', String(this.multiCols));
      this.pagesInnerEl = inner;
      this.viewportEl.appendChild(inner);

      this.observer = new IntersectionObserver((entries) => {
        for (const e of entries) {
          const pageId = e.target.dataset.pageId;
          if (e.isIntersecting && pageId) {
            this._renderPageById(pageId);
          }
        }
      }, { root: this.viewportEl, rootMargin: '420px 360px' });

      const builtSlots = [];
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
        slot.addEventListener('pointerdown', () => {
          if (this.cropActive && this.activePageIdx !== idx) {
            this.activePageIdx = idx;
            this._mountCropOverlay();
            this._emitStats();
          }
        }, true);
        builtSlots.push(slot);

        const inkCtrl = InksheetInk.attachInkLayer(inkCanvas, {
          getToolState: () => this.getToolState(),
          getAnnotations: () => p.annotations,
          setAnnotations: (next) => { p.annotations = next; },
          getScrollContainer: () => this.viewportEl,
          onPenContextMenu: (x, y) => { if (this.onPenContextMenu) this.onPenContextMenu(x, y); },
          onBeforeMutate: () => { this.activePageIdx = idx; this._pushUndo(); },
          onCommit: () => { this.renderThumbs(); this._emitStats(); this.onMutate(); }
        });

        this.liveSlots.set(p.id, { slot, pdfCanvas, inkCanvas, renderTask: null, inkCtrl, rendered: false, renderedZoom: 0 });
        if (global.InksheetTranslate && this.transMap.has(p.id)) {
          global.InksheetTranslate.renderOverlayElement(slot, this.transMap.get(p.id), this.transMode, {
            activeIdx: this.activePageIdx === idx ? this.transActiveIdx : -1,
            onBlockClick: (bIdx) => { if (this.onTransBlockClick) this.onTransBlockClick(p.id, idx, bIdx); },
            onBlockHover: (bIdx) => { if (this.onTransBlockHover) this.onTransBlockHover(p.id, idx, bIdx); }
          });
        }
      });

      if (this.viewMode === 'two' && builtSlots.length > 1) {
        const useCover = this.coverPage && builtSlots.length > 2;
        let i = 0;
        if (useCover) {
          const row0 = document.createElement('div');
          row0.className = 'pdf-spread-row';
          row0.appendChild(builtSlots[0]);
          inner.appendChild(row0);
          i = 1;
        }
        while (i < builtSlots.length) {
          const row = document.createElement('div');
          row.className = 'pdf-spread-row';
          row.appendChild(builtSlots[i]);
          if (builtSlots[i + 1]) row.appendChild(builtSlots[i + 1]);
          inner.appendChild(row);
          i += 2;
        }
      } else {
        builtSlots.forEach((s) => inner.appendChild(s));
      }
      builtSlots.forEach((s) => this.observer.observe(s));

      this.syncInteractiveTool();
      if (this.cropActive) this._mountCropOverlay();
      this.onLayoutRendered();

      const eagerCount = this.viewMode === 'multi' ? this.multiCols * 2 : (this.viewMode === 'two' ? 4 : 2);
      for (let i = 0; i < Math.min(eagerCount, this.pages.length); i++) {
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

    async _renderPageById(pageId, forceRefresh = false, zoomGen = this._zoomGen) {
      const pageIdx = this.pages.findIndex((p) => p.id === pageId);
      if (pageIdx < 0) return;
      const p = this.pages[pageIdx];
      const info = this.liveSlots.get(pageId);
      if (!info) return;
      this._touchLru(pageId);
      if (info.rendered && !forceRefresh) { this._emitStats(); return; }
      if (info.rendered && forceRefresh && Math.abs((info.renderedZoom || 0) - this.zoom) < 0.015) {
        return;
      }

      const dpr = (this.viewMode === 'multi' && this.zoom < 0.7)
        ? Math.min(1.5, window.devicePixelRatio || 1)
        : Math.min(2, window.devicePixelRatio || 1);
      const effW = (p.rotation % 180 === 0) ? p.widthPt : p.heightPt;
      const effH = (p.rotation % 180 === 0) ? p.heightPt : p.widthPt;
      const cssW = Math.round(effW * this.zoom);
      const cssH = Math.round(effH * this.zoom);
      const targetW = Math.max(16, Math.round(cssW * dpr));
      const targetH = Math.max(16, Math.round(cssH * dpr));

      // Cancel any stale in-flight render on this slot
      if (info.renderTask) {
        try { info.renderTask.cancel(); } catch (_) {}
        info.renderTask = null;
      }

      const hasPainted = info.pdfCanvas.width > 0 && info.pdfCanvas.height > 0;
      const useDoubleBuffer = forceRefresh && hasPainted;

      if (p.srcIndex < 0) {
        info.pdfCanvas.width = targetW;
        info.pdfCanvas.height = targetH;
        const ctx = info.pdfCanvas.getContext('2d');
        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(0, 0, targetW, targetH);
        info.inkCanvas.width = targetW;
        info.inkCanvas.height = targetH;
        info.rendered = true;
        info.renderedZoom = this.zoom;
        info.inkCtrl.redraw();
        this._emitStats();
        return;
      }

      if (!this.pdfDoc) return;

      let off = null;
      if (!useDoubleBuffer) {
        info.pdfCanvas.width = targetW;
        info.pdfCanvas.height = targetH;
        info.inkCanvas.width = targetW;
        info.inkCanvas.height = targetH;
        const ctx0 = info.pdfCanvas.getContext('2d');
        ctx0.fillStyle = '#FFFFFF';
        ctx0.fillRect(0, 0, targetW, targetH);
        info.rendered = true;
        info.renderedZoom = this.zoom;
      } else {
        off = document.createElement('canvas');
        off.width = targetW;
        off.height = targetH;
        const octx = off.getContext('2d');
        octx.fillStyle = '#FFFFFF';
        octx.fillRect(0, 0, targetW, targetH);
      }

      try {
        const pdfPage = await this.pdfDoc.getPage(p.srcIndex + 1);
        if (zoomGen !== this._zoomGen && useDoubleBuffer) {
          if (off) { off.width = 0; off.height = 0; }
          return;
        }
        if (!this.liveSlots.has(pageId)) {
          if (off) { off.width = 0; off.height = 0; }
          return;
        }
        const vp = pdfPage.getViewport({ scale: this.zoom * dpr, rotation: (pdfPage.rotate + p.rotation) % 360 });
        const targetCtx = useDoubleBuffer ? off.getContext('2d') : info.pdfCanvas.getContext('2d');
        const task = pdfPage.render({ canvasContext: targetCtx, viewport: vp });
        info.renderTask = task;
        await task.promise;
        if (info.renderTask === task) info.renderTask = null;

        if (useDoubleBuffer) {
          if (zoomGen !== this._zoomGen || !this.liveSlots.has(pageId)) {
            off.width = 0; off.height = 0;
            return;
          }
          // Atomic swap — zero white flash!
          info.pdfCanvas.width = targetW;
          info.pdfCanvas.height = targetH;
          info.pdfCanvas.getContext('2d').drawImage(off, 0, 0);
          off.width = 0; off.height = 0;
          info.inkCanvas.width = targetW;
          info.inkCanvas.height = targetH;
          info.rendered = true;
          info.renderedZoom = this.zoom;
        }
      } catch (_) {
        if (off) { off.width = 0; off.height = 0; }
      }
      if (info.rendered && this.liveSlots.has(pageId)) info.inkCtrl.redraw();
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
      const p = this.pages[idx];
      if (!p) return;
      p.rotation = (p.rotation + deg + 360) % 360;
      const steps = (((deg % 360) + 360) % 360) / 90;
      if (steps && Array.isArray(p.comments) && p.comments.length) {
        p.comments.forEach((c) => {
          let x = Number(c.x) || 0.5, y = Number(c.y) || 0.5;
          for (let s = 0; s < steps; s++) { const nx = 1 - y, ny = x; x = nx; y = ny; }
          c.x = Math.max(0.015, Math.min(0.985, x));
          c.y = Math.max(0.015, Math.min(0.985, y));
        });
      }
      if (steps && Array.isArray(p.textEdits) && p.textEdits.length && global.InksheetTextEdit) {
        p.textEdits = global.InksheetTextEdit.rotateTextEditsCW(p.textEdits, steps);
      }
      if (this._paraCache) this._paraCache.delete(p.id);
      p.thumbUrl = null;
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
        comments: JSON.parse(JSON.stringify(src.comments || [])),
        textEdits: JSON.parse(JSON.stringify(src.textEdits || [])),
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
        comments: JSON.parse(JSON.stringify(src.comments || [])),
        textEdits: JSON.parse(JSON.stringify(src.textEdits || [])),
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
        comments: JSON.parse(JSON.stringify(src.comments || [])),
        textEdits: JSON.parse(JSON.stringify(src.textEdits || [])),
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
      this.pages.splice(pos, 0, { id: InksheetInk.uid(), srcIndex: -1, widthPt: ref.widthPt, heightPt: ref.heightPt, rotation: 0, annotations: [], comments: [], textEdits: [], thumbUrl: null });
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

    /* ---------------- Annotation Rect Remapper (for Crop & Unify) ---------------- */
    _remapAnnotations(annotations, fnX, fnY, scaleW = 1) {
      if (!Array.isArray(annotations) || !annotations.length) return [];
      const out = [];
      for (const ann of annotations) {
        const copy = JSON.parse(JSON.stringify(ann));
        if (Array.isArray(copy.points)) {
          copy.points = copy.points.map((pt) => ({ ...pt, x: fnX(pt.x), y: fnY(pt.y) }));
        }
        if (typeof copy.x1 === 'number') {
          copy.x1 = fnX(copy.x1); copy.y1 = fnY(copy.y1);
          copy.x2 = fnX(copy.x2); copy.y2 = fnY(copy.y2);
        }
        if (typeof copy.x === 'number' && typeof copy.y === 'number') {
          copy.x = fnX(copy.x); copy.y = fnY(copy.y);
        }
        if (typeof copy.width === 'number') copy.width = copy.width * scaleW;
        if (typeof copy.fontSize === 'number') copy.fontSize = copy.fontSize * scaleW;
        out.push(copy);
      }
      return out;
    }

    /* ---------------- Free Marquee PDF Page Crop ---------------- */
    setCropMode(active) {
      const next = !!active && this.pages.length > 0;
      this.cropActive = next;
      this.syncInteractiveTool();
      if (next) {
        this.crop = { x: 0.08, y: 0.08, w: 0.84, h: 0.84 };
        this._mountCropOverlay();
      } else {
        this._unmountCropOverlay();
      }
      this.onCropChange(this.getCropSummary());
    }

    resetCropBox() {
      this.crop = { x: 0.05, y: 0.05, w: 0.9, h: 0.9 };
      this._syncCropOverlay();
    }

    getCropSummary() {
      const p = this.pages[this.activePageIdx];
      if (!p) return { active: false, page: 0, wMm: 0, hMm: 0 };
      const effW = (p.rotation % 180 === 0) ? p.widthPt : p.heightPt;
      const effH = (p.rotation % 180 === 0) ? p.heightPt : p.widthPt;
      const PT_TO_MM = 25.4 / 72;
      return {
        active: this.cropActive,
        page: this.activePageIdx + 1,
        wMm: Math.round(this.crop.w * effW * PT_TO_MM),
        hMm: Math.round(this.crop.h * effH * PT_TO_MM)
      };
    }

    _unmountCropOverlay() {
      if (this._cropOverlayEl) {
        this._cropOverlayEl.remove();
        this._cropOverlayEl = null;
      }
    }

    _mountCropOverlay() {
      this._unmountCropOverlay();
      const p = this.pages[this.activePageIdx];
      if (!p) return;
      const info = this.liveSlots.get(p.id);
      if (!info) return;

      const ov = document.createElement('div');
      ov.className = 'pdf-crop-overlay';
      ov.innerHTML = `
        <div class="crop-box" id="pdf-crop-box">
          <div class="crop-grid"></div>
          <div class="crop-handle" data-handle="nw"></div>
          <div class="crop-handle" data-handle="ne"></div>
          <div class="crop-handle" data-handle="sw"></div>
          <div class="crop-handle" data-handle="se"></div>
          <div class="crop-handle" data-handle="n"></div>
          <div class="crop-handle" data-handle="s"></div>
          <div class="crop-handle" data-handle="w"></div>
          <div class="crop-handle" data-handle="e"></div>
          <div class="crop-badge" id="pdf-crop-badge">0 × 0 mm</div>
        </div>`;
      info.slot.appendChild(ov);
      this._cropOverlayEl = ov;
      this._bindPdfCropEvents(ov);
      this._syncCropOverlay();
    }

    _syncCropOverlay() {
      if (!this._cropOverlayEl) return;
      const box = this._cropOverlayEl.querySelector('#pdf-crop-box');
      const badge = this._cropOverlayEl.querySelector('#pdf-crop-badge');
      const c = this.crop;
      if (box) {
        box.style.left = `${(c.x * 100).toFixed(3)}%`;
        box.style.top = `${(c.y * 100).toFixed(3)}%`;
        box.style.width = `${(c.w * 100).toFixed(3)}%`;
        box.style.height = `${(c.h * 100).toFixed(3)}%`;
      }
      const sum = this.getCropSummary();
      if (badge) badge.textContent = `${sum.wMm} × ${sum.hMm} mm`;
      this.onCropChange(sum);
    }

    _bindPdfCropEvents(ov) {
      const box = ov.querySelector('#pdf-crop-box');
      let drag = null;

      // Support dragging handles/box OR drawing a brand new marquee directly on backdrop
      ov.addEventListener('pointerdown', (e) => {
        if (e.button === 2) return;
        e.preventDefault();
        e.stopPropagation();
        const rect = ov.getBoundingClientRect();
        const handle = e.target.dataset?.handle || (e.target.closest('#pdf-crop-box') ? 'move' : 'draw');
        try { ov.setPointerCapture(e.pointerId); } catch (_) {}
        const nx = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
        const ny = Math.max(0, Math.min(1, (e.clientY - rect.top) / Math.max(1, rect.height)));
        drag = {
          handle,
          sx: e.clientX,
          sy: e.clientY,
          ax: nx,
          ay: ny,
          rect,
          start: { ...this.crop }
        };
      });
      ov.addEventListener('pointermove', (e) => {
        if (!drag) return;
        e.preventDefault();
        const dx = (e.clientX - drag.sx) / Math.max(1, drag.rect.width);
        const dy = (e.clientY - drag.sy) / Math.max(1, drag.rect.height);
        let { x, y, w, h } = drag.start;
        const hd = drag.handle;
        if (hd === 'draw') {
          const cx = Math.max(0, Math.min(1, (e.clientX - drag.rect.left) / Math.max(1, drag.rect.width)));
          const cy = Math.max(0, Math.min(1, (e.clientY - drag.rect.top) / Math.max(1, drag.rect.height)));
          x = Math.min(drag.ax, cx);
          y = Math.min(drag.ay, cy);
          w = Math.max(0.04, Math.abs(cx - drag.ax));
          h = Math.max(0.04, Math.abs(cy - drag.ay));
          if (x + w > 1) w = 1 - x;
          if (y + h > 1) h = 1 - y;
        } else if (hd === 'move') {
          x = Math.max(0, Math.min(1 - w, x + dx));
          y = Math.max(0, Math.min(1 - h, y + dy));
        } else {
          const right0 = drag.start.x + drag.start.w;
          const bottom0 = drag.start.y + drag.start.h;
          if (hd.includes('w')) { const nx = Math.max(0, Math.min(right0 - 0.04, x + dx)); w = right0 - nx; x = nx; }
          if (hd.includes('e')) { w = Math.max(0.04, Math.min(1 - x, w + dx)); }
          if (hd.includes('n')) { const ny = Math.max(0, Math.min(bottom0 - 0.04, y + dy)); h = bottom0 - ny; y = ny; }
          if (hd.includes('s')) { h = Math.max(0.04, Math.min(1 - y, h + dy)); }
        }
        this.crop = { x, y, w, h };
        this._syncCropOverlay();
      });
      const finish = () => { drag = null; };
      ov.addEventListener('pointerup', finish);
      ov.addEventListener('pointercancel', finish);
    }

    async applyPdfCrop(applyAll = false) {
      if (!this.pages.length) return false;
      const c = {
        x: Math.max(0, Math.min(0.95, this.crop.x)),
        y: Math.max(0, Math.min(0.95, this.crop.y)),
        w: Math.max(0.04, Math.min(1, this.crop.w)),
        h: Math.max(0.04, Math.min(1, this.crop.h))
      };
      if (c.x + c.w > 1) c.w = 1 - c.x;
      if (c.y + c.h > 1) c.h = 1 - c.y;

      this._pushStructuralUndo();
      const prevZoom = this.zoom;
      const prevActive = this.activePageIdx;
      const { PDFDocument, degrees } = global.PDFLib;
      const outDoc = await PDFDocument.create();
      const srcDoc = this.sourceBytes ? await PDFDocument.load(this.sourceBytes, { ignoreEncryption: true }) : null;
      const newAnnsByIdx = [];
      const newCmsByIdx = [];

      for (let i = 0; i < this.pages.length; i++) {
        const p = this.pages[i];
        const doCrop = applyAll || i === this.activePageIdx;
        let outPage;

        if (p.srcIndex >= 0 && srcDoc) {
          const [copied] = await outDoc.copyPages(srcDoc, [p.srcIndex]);
          outPage = outDoc.addPage(copied);
          if (p.rotation) {
            const cur = outPage.getRotation().angle;
            outPage.setRotation(degrees((cur + p.rotation) % 360));
          }
          if (doCrop) {
            const box = outPage.getCropBox();
            const effRot = ((outPage.getRotation().angle % 360) + 360) % 360;
            const mapPt = makeCoordMapper(box.width, box.height, effRot);
            const p0 = mapPt(c.x, c.y);
            const p1 = mapPt(c.x + c.w, c.y + c.h);
            const nx = box.x + Math.min(p0.x, p1.x);
            const ny = box.y + Math.min(p0.y, p1.y);
            const nw = Math.max(12, Math.abs(p1.x - p0.x));
            const nh = Math.max(12, Math.abs(p1.y - p0.y));
            outPage.setCropBox(nx, ny, nw, nh);
            outPage.setMediaBox(nx, ny, nw, nh);
            newAnnsByIdx.push(this._remapAnnotations(p.annotations, (x) => (x - c.x) / c.w, (y) => (y - c.y) / c.h, 1 / c.w));
            newCmsByIdx.push(global.InksheetComments ? global.InksheetComments.remapComments(p.comments, (x) => (x - c.x) / c.w, (y) => (y - c.y) / c.h) : []);
            p._tmpTe = global.InksheetTextEdit ? global.InksheetTextEdit.remapTextEdits(p.textEdits, (x) => (x - c.x) / c.w, (y) => (y - c.y) / c.h, 1 / c.w) : [];
          } else {
            newAnnsByIdx.push(JSON.parse(JSON.stringify(p.annotations || [])));
            newCmsByIdx.push(JSON.parse(JSON.stringify(p.comments || [])));
            p._tmpTe = JSON.parse(JSON.stringify(p.textEdits || []));
          }
        } else {
          const effW = (p.rotation % 180 === 0) ? p.widthPt : p.heightPt;
          const effH = (p.rotation % 180 === 0) ? p.heightPt : p.widthPt;
          if (doCrop) {
            outPage = outDoc.addPage([Math.max(12, effW * c.w), Math.max(12, effH * c.h)]);
            newAnnsByIdx.push(this._remapAnnotations(p.annotations, (x) => (x - c.x) / c.w, (y) => (y - c.y) / c.h, 1 / c.w));
            newCmsByIdx.push(global.InksheetComments ? global.InksheetComments.remapComments(p.comments, (x) => (x - c.x) / c.w, (y) => (y - c.y) / c.h) : []);
            p._tmpTe = global.InksheetTextEdit ? global.InksheetTextEdit.remapTextEdits(p.textEdits, (x) => (x - c.x) / c.w, (y) => (y - c.y) / c.h, 1 / c.w) : [];
          } else {
            outPage = outDoc.addPage([effW, effH]);
            newAnnsByIdx.push(JSON.parse(JSON.stringify(p.annotations || [])));
            newCmsByIdx.push(JSON.parse(JSON.stringify(p.comments || [])));
            p._tmpTe = JSON.parse(JSON.stringify(p.textEdits || []));
          }
        }
      }
      const cropTesByIdx = this.pages.map((p) => { const v = p._tmpTe || []; delete p._tmpTe; return v; });

      const bytes = await outDoc.save({ useObjectStreams: true });
      const savedUndo = this.undoStack.slice();
      this.cropActive = false;
      this._unmountCropOverlay();
      await this.loadBytes(bytes, this.fileName, false);
      this.undoStack = savedUndo;
      this.redoStack = [];
      for (let i = 0; i < this.pages.length; i++) {
        if (newAnnsByIdx[i]) this.pages[i].annotations = newAnnsByIdx[i];
        if (newCmsByIdx[i]) this.pages[i].comments = newCmsByIdx[i];
        if (cropTesByIdx[i]) this.pages[i].textEdits = cropTesByIdx[i];
      }
      this.activePageIdx = Math.min(prevActive, this.pages.length - 1);
      this.zoom = prevZoom;
      this.renderLayout();
      this.renderThumbs();
      this._emitStats();
      this.onCropChange(this.getCropSummary());
      this.onMutate();
      return true;
    }

    /* ---------------- One-Click Unify / Normalize Uneven PDF Page Sizes ---------------- */
    getSizeSummary() {
      const PT_TO_MM = 25.4 / 72;
      const buckets = new Map();
      let first = null;
      for (const p of this.pages) {
        const effW = (p.rotation % 180 === 0) ? p.widthPt : p.heightPt;
        const effH = (p.rotation % 180 === 0) ? p.heightPt : p.widthPt;
        const wMm = Math.round(effW * PT_TO_MM);
        const hMm = Math.round(effH * PT_TO_MM);
        const key = `${Math.round(effW)}x${Math.round(effH)}`;
        if (!first) first = { wPt: effW, hPt: effH, wMm, hMm };
        const prev = buckets.get(key);
        if (prev) prev.count++;
        else buckets.set(key, { wPt: effW, hPt: effH, wMm, hMm, count: 1 });
      }
      const sizes = Array.from(buckets.values()).sort((a, b) => b.count - a.count);
      return {
        distinctCount: sizes.length,
        sizes,
        first: first || { wPt: 595.28, hPt: 841.89, wMm: 210, hMm: 297 },
        majority: sizes[0] || { wPt: 595.28, hPt: 841.89, wMm: 210, hMm: 297 }
      };
    }

    async normalizePageSizes({ targetW = 595.28, targetH = 841.89, fit = 'contain', marginPt = 0 } = {}) {
      if (!this.pages.length) return false;
      this._pushStructuralUndo();
      const prevZoom = this.zoom;
      const prevActive = this.activePageIdx;
      const { PDFDocument, degrees } = global.PDFLib;
      const outDoc = await PDFDocument.create();
      const srcDoc = this.sourceBytes ? await PDFDocument.load(this.sourceBytes, { ignoreEncryption: true }) : null;
      const newAnnsByIdx = [];
      const newCmsByIdx = [];

      const availW = Math.max(24, targetW - marginPt * 2);
      const availH = Math.max(24, targetH - marginPt * 2);

      for (let i = 0; i < this.pages.length; i++) {
        const p = this.pages[i];
        const outPage = outDoc.addPage([targetW, targetH]);

        if (p.srcIndex >= 0 && srcDoc) {
          const srcPage = srcDoc.getPage(p.srcIndex);
          const crop = srcPage.getCropBox();
          const effRot = (((srcPage.getRotation().angle || 0) + (p.rotation || 0)) % 360 + 360) % 360;
          const swapped = effRot === 90 || effRot === 270;
          const visSrcW = swapped ? crop.height : crop.width;
          const visSrcH = swapped ? crop.width : crop.height;
          const sc = fit === 'cover'
            ? Math.max(availW / Math.max(1, visSrcW), availH / Math.max(1, visSrcH))
            : Math.min(availW / Math.max(1, visSrcW), availH / Math.max(1, visSrcH));

          const drawVisW = visSrcW * sc;
          const drawVisH = visSrcH * sc;
          const dx = (targetW - drawVisW) / 2;
          const dy = (targetH - drawVisH) / 2; // bottom-left origin

          const emb = await outDoc.embedPage(srcPage, {
            left: crop.x,
            bottom: crop.y,
            right: crop.x + crop.width,
            top: crop.y + crop.height
          });
          const rawDrawW = crop.width * sc;
          const rawDrawH = crop.height * sc;

          // Position upright visual rectangle according to clockwise PDF rotation
          if (effRot === 0) {
            outPage.drawPage(emb, { x: dx, y: dy, width: rawDrawW, height: rawDrawH });
          } else if (effRot === 90) {
            // CW 90° => rotate(-90) in pdf-lib CCW degrees; top-left of source moves to (dx + drawVisW, dy + drawVisH)
            outPage.drawPage(emb, { x: dx, y: dy + drawVisH, width: rawDrawW, height: rawDrawH, rotate: degrees(-90) });
          } else if (effRot === 180) {
            outPage.drawPage(emb, { x: dx + drawVisW, y: dy + drawVisH, width: rawDrawW, height: rawDrawH, rotate: degrees(180) });
          } else if (effRot === 270) {
            outPage.drawPage(emb, { x: dx + drawVisW, y: dy, width: rawDrawW, height: rawDrawH, rotate: degrees(90) });
          }

          // Remap annotations into target normalized display box
          const topY = (targetH - (dy + drawVisH)) / targetH;
          const nx0 = dx / targetW;
          const nw = drawVisW / targetW;
          const nh = drawVisH / targetH;
          newAnnsByIdx.push(this._remapAnnotations(p.annotations, (x) => nx0 + x * nw, (y) => topY + y * nh, nw));
          newCmsByIdx.push(global.InksheetComments ? global.InksheetComments.remapComments(p.comments, (x) => nx0 + x * nw, (y) => topY + y * nh) : []);
          p._tmpTe = global.InksheetTextEdit ? global.InksheetTextEdit.remapTextEdits(p.textEdits, (x) => nx0 + x * nw, (y) => topY + y * nh, nw) : [];
        } else {
          newAnnsByIdx.push(JSON.parse(JSON.stringify(p.annotations || [])));
          newCmsByIdx.push(JSON.parse(JSON.stringify(p.comments || [])));
          p._tmpTe = JSON.parse(JSON.stringify(p.textEdits || []));
        }
      }
      const normTesByIdx = this.pages.map((p) => { const v = p._tmpTe || []; delete p._tmpTe; return v; });

      const bytes = await outDoc.save({ useObjectStreams: true });
      const savedUndo = this.undoStack.slice();
      await this.loadBytes(bytes, this.fileName, false);
      this.undoStack = savedUndo;
      this.redoStack = [];
      for (let i = 0; i < this.pages.length; i++) {
        if (newAnnsByIdx[i]) this.pages[i].annotations = newAnnsByIdx[i];
        if (newCmsByIdx[i]) this.pages[i].comments = newCmsByIdx[i];
        if (normTesByIdx[i]) this.pages[i].textEdits = normTesByIdx[i];
      }
      this.activePageIdx = Math.min(prevActive, this.pages.length - 1);
      this.zoom = prevZoom;
      this.renderLayout();
      this.renderThumbs();
      this._emitStats();
      this.onMutate();
      return true;
    }

    /* ---------------- Translation Overlay Helpers ---------------- */
    refreshTranslationOverlays() {
      if (!global.InksheetTranslate) return;
      this.pages.forEach((p, idx) => {
        const info = this.liveSlots.get(p.id);
        if (!info) return;
        global.InksheetTranslate.renderOverlayElement(info.slot, this.transMap.get(p.id) || [], this.transMode, {
          activeIdx: this.activePageIdx === idx ? this.transActiveIdx : -1,
          onBlockClick: (bIdx) => { if (this.onTransBlockClick) this.onTransBlockClick(p.id, idx, bIdx); },
          onBlockHover: (bIdx) => { if (this.onTransBlockHover) this.onTransBlockHover(p.id, idx, bIdx); }
        });
      });
    }

    clearTranslations() {
      this.transMap.clear();
      this.refreshTranslationOverlays();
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

        // In-place edited PDF paragraphs (drawn before ink so annotations stay on top)
        if (Array.isArray(p.textEdits) && p.textEdits.length && global.InksheetTextEdit) {
          for (const ed of p.textEdits) {
            const padX = 1.5 / Math.max(1, dispW);
            const padY = 1.2 / Math.max(1, dispH);
            const c0 = mapPt(Math.max(0, ed.origBox.x - padX), Math.max(0, ed.origBox.y - padY));
            const c1 = mapPt(Math.min(1, ed.origBox.x + ed.origBox.w + padX), Math.min(1, ed.origBox.y + ed.origBox.h + padY));
            const bgRgb = hexToRgb01(ed.bgColor || '#FFFFFF');
            outPage.drawRectangle({
              x: Math.min(c0.x, c1.x),
              y: Math.min(c0.y, c1.y),
              width: Math.abs(c1.x - c0.x),
              height: Math.abs(c1.y - c0.y),
              color: rgb(bgRgb.r, bgRgb.g, bgRgb.b)
            });
            const tc = global.InksheetTextEdit.renderEditTextToCanvas(ed, dispW, dispH, 3);
            const box = ed.box || ed.origBox;
            await drawDisplayRectImage(tc, box.x, box.y, tc.width / 3, tc.height / 3, 1);
            tc.width = 0; tc.height = 0;
          }
        }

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

        // Optional baked translation layer
        if (opts.bakeTransMode && opts.bakeTransMode !== 'original' && global.InksheetTranslate) {
          const tBlocks = this.transMap.get(p.id);
          if (tBlocks && tBlocks.length) {
            const tc = document.createElement('canvas');
            tc.width = Math.max(120, Math.round(dispW * 2));
            tc.height = Math.max(120, Math.round(dispH * 2));
            global.InksheetTranslate.drawTranslationBlocksOnCanvas(tc.getContext('2d'), tBlocks, tc.width, tc.height, opts.bakeTransMode);
            await drawDisplayRectImage(tc, 0, 0, dispW, dispH, 1);
            tc.width = 0; tc.height = 0;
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

        // Optional numbered review comment pins on page
        if (opts.includeComments !== false && Array.isArray(p.comments) && p.comments.length) {
          const pinR = Math.max(8, Math.min(13, baseUnit * 0.0155));
          p.comments.forEach((cm, cIdx) => {
            const pt = mapPt(Math.max(0.015, Math.min(0.985, Number(cm.x) || 0.5)), Math.max(0.015, Math.min(0.985, Number(cm.y) || 0.5)));
            const colHex = cm.resolved ? '#64748B' : (cm.color || '#F59E0B');
            const cr = hexToRgb01(colHex);
            outPage.drawCircle({ x: pt.x, y: pt.y, size: pinR + 1.2, color: rgb(1, 1, 1), opacity: 0.96 });
            outPage.drawCircle({ x: pt.x, y: pt.y, size: pinR, color: rgb(cr.r, cr.g, cr.b), opacity: 0.96 });
            const lbl = cm.resolved ? 'v' : String(cIdx + 1);
            const fsz = Math.max(7.5, Math.round(pinR * 1.05));
            outPage.drawText(lbl, { x: pt.x - lbl.length * fsz * 0.28, y: pt.y - fsz * 0.36, size: fsz, color: rgb(1, 1, 1) });
          });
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
      if (opts.includeComments !== false && global.InksheetComments && this._totalComments() > 0) {
        const tFn = (global.InksheetI18n && global.InksheetI18n.t) ? global.InksheetI18n.t : null;
        await global.InksheetComments.appendPdfReviewSummaryPages(outDoc, this.fileName, this.pages, tFn);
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

    async mergeCustomPlan(entries, opts = {}) {
      const list = Array.isArray(entries) ? entries.filter(Boolean) : [];
      if (!list.length) {
        throw new Error((global.InksheetI18n && global.InksheetI18n.t('t_merge_empty')) || '请先添加至少一份 PDF');
      }
      const { PDFDocument } = global.PDFLib;
      const out = await PDFDocument.create();
      const docCache = new Map();
      let currentBytes = null;

      const loadDocFor = async (entry) => {
        if (entry.isCurrent) {
          if (!currentBytes) {
            currentBytes = new Uint8Array(await (await this.exportAnnotatedPdf()).arrayBuffer());
          }
          if (!docCache.has('__CURRENT__')) {
            docCache.set('__CURRENT__', await PDFDocument.load(currentBytes, { ignoreEncryption: true }));
          }
          return docCache.get('__CURRENT__');
        }
        const key = entry.bytes;
        if (!docCache.has(key)) {
          docCache.set(key, await PDFDocument.load(entry.bytes, { ignoreEncryption: true }));
        }
        return docCache.get(key);
      };

      for (const entry of list) {
        const srcDoc = await loadDocFor(entry);
        const total = srcDoc.getPageCount();
        const parsed = parsePageRangeDetailed(entry.rangeStr, total, {
          preserveOrder: true,
          allowDup: true,
          emptyMeansAll: true
        });
        if (parsed.invalidTokens.length || !parsed.pages.length) {
          const label = entry.name || 'PDF';
          throw new Error(`${label}: ${((global.InksheetI18n && global.InksheetI18n.t('merge_bad_range')) || '页码格式有误')} (${parsed.invalidTokens.join(', ') || entry.rangeStr || ''})`);
        }
        const copied = await out.copyPages(srcDoc, parsed.pages.map((p) => p - 1));
        copied.forEach((pg) => out.addPage(pg));
      }

      const merged = await out.save({ useObjectStreams: true });
      const blob = new Blob([merged], { type: 'application/pdf' });
      const pageCount = out.getPageCount();
      if (opts.loadIntoWorkspace) {
        const targetName = opts.fileName || this.fileName || `merged-${pageCount}p.pdf`;
        await this.loadBytes(merged, targetName, false);
      }
      return { blob, bytes: merged, pageCount, size: merged.byteLength };
    }

    parsePageRange(str, maxPages, opts) {
      return parsePageRange(str, maxPages ?? this.pages.length, opts);
    }

    parsePageRangeDetailed(str, maxPages, opts) {
      return parsePageRangeDetailed(str, maxPages ?? this.pages.length, opts);
    }

    async splitRangeToPdf(rangeStr) {
      const { PDFDocument } = global.PDFLib;
      const parsed = parsePageRangeDetailed(rangeStr, this.pages.length, { preserveOrder: true, allowDup: false });
      if (parsed.invalidTokens.length || !parsed.pages.length) {
        throw new Error((global.InksheetI18n && global.InksheetI18n.t('t_bad_range')) || '页码范围无效');
      }
      const nums = parsed.pages;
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

    async getEditableParagraphs(pageIdx) {
      const p = this.pages[pageIdx];
      if (!p || p.srcIndex < 0 || !this.pdfDoc || !global.InksheetTextEdit) return [];
      if (!this._paraCache) this._paraCache = new Map();
      const key = `${p.id}:${p.rotation || 0}`;
      if (this._paraCache.has(key)) return this._paraCache.get(key);
      try {
        const pdfPage = await this.pdfDoc.getPage(p.srcIndex + 1);
        const tc = await pdfPage.getTextContent();
        const paras = global.InksheetTextEdit.extractEditableParagraphs(pdfPage, tc, p.rotation || 0);
        this._paraCache.set(key, paras);
        return paras;
      } catch (_) {
        return [];
      }
    }

    async splitEveryNToZip(chunkSize = 5) {
      const n = Math.max(1, Math.min(this.pages.length, Math.floor(Number(chunkSize) || 5)));
      const { PDFDocument } = global.PDFLib;
      const fullBytes = new Uint8Array(await (await this.exportAnnotatedPdf()).arrayBuffer());
      const full = await PDFDocument.load(fullBytes);
      const total = full.getPageCount();
      const entries = [];
      let part = 1;
      for (let start = 0; start < total; start += n) {
        const end = Math.min(total, start + n);
        const idxs = [];
        for (let i = start; i < end; i++) idxs.push(i);
        const chunk = await PDFDocument.create();
        const copied = await chunk.copyPages(full, idxs);
        copied.forEach((pg) => chunk.addPage(pg));
        const bytes = await chunk.save({ useObjectStreams: true });
        entries.push({ path: `part-${String(part).padStart(2, '0')}-p${start + 1}-${end}.pdf`, bytes });
        part++;
      }
      return { blob: await global.InksheetZip.buildZipBlob(entries), parts: entries.length };
    }

    async getOutline() {
      if (!this.pdfDoc || !this.pdfDoc.getOutline) return [];
      try {
        const raw = await this.pdfDoc.getOutline();
        if (!Array.isArray(raw) || !raw.length) return [];
        const srcToDisp = new Map();
        this.pages.forEach((p, idx) => { if (p.srcIndex >= 0 && !srcToDisp.has(p.srcIndex)) srcToDisp.set(p.srcIndex, idx); });
        const out = [];
        const walk = async (items, level) => {
          for (const it of items) {
            let pageIdx = -1;
            try {
              let dest = it.dest;
              if (typeof dest === 'string') dest = await this.pdfDoc.getDestination(dest);
              if (Array.isArray(dest) && dest[0]) {
                const refIdx = await this.pdfDoc.getPageIndex(dest[0]);
                if (srcToDisp.has(refIdx)) pageIdx = srcToDisp.get(refIdx);
              }
            } catch (_) {}
            out.push({ title: String(it.title || '').trim() || '(Untitled)', pageIdx, level });
            if (Array.isArray(it.items) && it.items.length) await walk(it.items, Math.min(4, level + 1));
          }
        };
        await walk(raw, 0);
        return out;
      } catch (_) {
        return [];
      }
    }

    async searchText(query) {
      const q = String(query || '').trim().toLowerCase();
      if (!q || !this.pages.length) return [];
      if (!this._textCache) this._textCache = new Map();
      const hits = [];
      for (let i = 0; i < this.pages.length; i++) {
        const p = this.pages[i];
        let text = this._textCache.get(p.id);
        if (text === undefined) {
          if (p.srcIndex >= 0 && this.pdfDoc) {
            try {
              const pg = await this.pdfDoc.getPage(p.srcIndex + 1);
              const tc = await pg.getTextContent();
              text = (tc.items || []).map((it) => it.str || '').join(' ').replace(/\s+/g, ' ').trim();
            } catch (_) { text = ''; }
          } else {
            text = '';
          }
          // Include text annotations on page
          const annText = (p.annotations || []).filter((a) => a.tool === 'text' && a.text).map((a) => a.text).join(' ');
          if (annText) text = (text ? text + ' ' : '') + annText;
          this._textCache.set(p.id, text);
        }
        const lower = text.toLowerCase();
        let pos = 0, count = 0, first = -1;
        while ((pos = lower.indexOf(q, pos)) !== -1) {
          if (first < 0) first = pos;
          count++;
          pos += q.length;
        }
        if (count > 0) {
          const s = Math.max(0, first - 24);
          const e = Math.min(text.length, first + q.length + 36);
          hits.push({ pageIdx: i, count, snippet: (s > 0 ? '…' : '') + text.slice(s, e) + (e < text.length ? '…' : '') });
        }
      }
      return hits;
    }

    /**
     * TRUE Permanent Redaction:
     * Pages with redaction boxes are rasterized at 2.2x DPI with solid fills baked in,
     * permanently destroying underlying PDF text streams so nothing can be copied/recovered.
     * Untouched pages remain pure vector copies.
     */
    async applyRedactions(redactionsByPageId, fillColor = '#000000') {
      if (!this.pages.length || !redactionsByPageId) return 0;
      let totalBoxes = 0;
      for (const p of this.pages) {
        const list = redactionsByPageId.get(p.id);
        if (Array.isArray(list)) totalBoxes += list.length;
      }
      if (!totalBoxes) return 0;

      this._pushStructuralUndo();
      const prevZoom = this.zoom;
      const prevActive = this.activePageIdx;
      const { PDFDocument, degrees } = global.PDFLib;
      const outDoc = await PDFDocument.create();
      const srcDoc = this.sourceBytes ? await PDFDocument.load(this.sourceBytes, { ignoreEncryption: true }) : null;
      const newAnnsByIdx = [];
      const newCmsByIdx = [];
      const scale = 2.2;

      for (let i = 0; i < this.pages.length; i++) {
        const p = this.pages[i];
        const rects = redactionsByPageId.get(p.id) || [];
        newCmsByIdx.push(JSON.parse(JSON.stringify(p.comments || [])));

        if (rects.length) {
          const effW = (p.rotation % 180 === 0) ? p.widthPt : p.heightPt;
          const effH = (p.rotation % 180 === 0) ? p.heightPt : p.widthPt;
          const canvas = document.createElement('canvas');
          const ctx = canvas.getContext('2d');
          if (p.srcIndex >= 0 && this.pdfDoc) {
            const pdfPage = await this.pdfDoc.getPage(p.srcIndex + 1);
            const vp = pdfPage.getViewport({ scale, rotation: (pdfPage.rotate + (p.rotation || 0)) % 360 });
            canvas.width = Math.max(16, Math.round(vp.width));
            canvas.height = Math.max(16, Math.round(vp.height));
            ctx.fillStyle = '#FFFFFF';
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            await pdfPage.render({ canvasContext: ctx, viewport: vp }).promise;
          } else {
            canvas.width = Math.max(16, Math.round(effW * scale));
            canvas.height = Math.max(16, Math.round(effH * scale));
            ctx.fillStyle = '#FFFFFF';
            ctx.fillRect(0, 0, canvas.width, canvas.height);
          }
          if (p.annotations?.length && global.InksheetInk) {
            const ink = document.createElement('canvas');
            ink.width = canvas.width; ink.height = canvas.height;
            global.InksheetInk.drawAnnotations(ink.getContext('2d'), p.annotations, ink.width, ink.height);
            ctx.drawImage(ink, 0, 0);
            ink.width = 0; ink.height = 0;
          }
          // Bake opaque permanent redaction fills
          ctx.fillStyle = fillColor === '#FFFFFF' ? '#FFFFFF' : '#000000';
          for (const r of rects) {
            const rx = Math.max(0, Math.min(1, r.x)) * canvas.width;
            const ry = Math.max(0, Math.min(1, r.y)) * canvas.height;
            const rw = Math.max(0.004, Math.min(1, r.w)) * canvas.width;
            const rh = Math.max(0.004, Math.min(1, r.h)) * canvas.height;
            ctx.fillRect(rx, ry, rw, rh);
          }
          const pngBlob = await new Promise((res) => canvas.toBlob(res, 'image/png'));
          const emb = await outDoc.embedPng(new Uint8Array(await pngBlob.arrayBuffer()));
          const pg = outDoc.addPage([effW, effH]);
          pg.drawImage(emb, { x: 0, y: 0, width: effW, height: effH });
          canvas.width = 0; canvas.height = 0;
          newAnnsByIdx.push([]);
        } else if (p.srcIndex >= 0 && srcDoc) {
          const [copied] = await outDoc.copyPages(srcDoc, [p.srcIndex]);
          const pg = outDoc.addPage(copied);
          if (p.rotation) {
            const cur = pg.getRotation().angle;
            pg.setRotation(degrees((cur + p.rotation) % 360));
          }
          newAnnsByIdx.push(JSON.parse(JSON.stringify(p.annotations || [])));
        } else {
          outDoc.addPage([p.widthPt || 595.28, p.heightPt || 841.89]);
          newAnnsByIdx.push(JSON.parse(JSON.stringify(p.annotations || [])));
        }
      }

      const bytes = await outDoc.save({ useObjectStreams: true });
      const savedUndo = this.undoStack.slice();
      await this.loadBytes(bytes, this.fileName, false);
      this.undoStack = savedUndo;
      this.redoStack = [];
      for (let i = 0; i < this.pages.length; i++) {
        if (newAnnsByIdx[i]) this.pages[i].annotations = newAnnsByIdx[i];
        if (newCmsByIdx[i]) this.pages[i].comments = newCmsByIdx[i];
      }
      this.activePageIdx = Math.min(prevActive, this.pages.length - 1);
      this.zoom = prevZoom;
      this.renderLayout();
      this.renderThumbs();
      this._emitStats();
      this.onMutate();
      return totalBoxes;
    }

    async batchOrganize({ rotateIdxs = [], deleteIdxs = [], extractIdxs = [] } = {}) {
      if (extractIdxs.length) {
        const sorted = Array.from(new Set(extractIdxs)).filter((i) => i >= 0 && i < this.pages.length).sort((a, b) => a - b);
        if (!sorted.length) return null;
        const { PDFDocument } = global.PDFLib;
        const fullBytes = new Uint8Array(await (await this.exportAnnotatedPdf()).arrayBuffer());
        const full = await PDFDocument.load(fullBytes);
        const out = await PDFDocument.create();
        const copied = await out.copyPages(full, sorted);
        copied.forEach((pg) => out.addPage(pg));
        return new Blob([await out.save({ useObjectStreams: true })], { type: 'application/pdf' });
      }
      if (rotateIdxs.length) {
        rotateIdxs.forEach((i) => {
          const p = this.pages[i];
          if (!p) return;
          p.rotation = (p.rotation + 90 + 360) % 360;
          if (Array.isArray(p.comments)) {
            p.comments.forEach((c) => {
              const nx = 1 - (Number(c.y) || 0.5), ny = Number(c.x) || 0.5;
              c.x = Math.max(0.015, Math.min(0.985, nx));
              c.y = Math.max(0.015, Math.min(0.985, ny));
            });
          }
          p.thumbUrl = null;
        });
        this.renderLayout(); this.renderThumbs(); this._emitStats(); this._queueThumbGeneration(); this.onMutate();
        return true;
      }
      if (deleteIdxs.length) {
        const delSet = new Set(deleteIdxs);
        const remaining = this.pages.filter((_, i) => !delSet.has(i));
        if (!remaining.length) {
          this.onToast((global.InksheetI18n && global.InksheetI18n.t('t_min_page')) || '至少保留 1 页');
          return false;
        }
        this._pushStructuralUndo();
        this.pages = remaining;
        this.activePageIdx = Math.min(this.activePageIdx, this.pages.length - 1);
        this.renderLayout(); this.renderThumbs(); this._emitStats(); this.onMutate();
        return true;
      }
      return false;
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

  global.InksheetPdfUtils = { parsePageRange, parsePageRangeDetailed };
  global.InksheetPdfStudio = InksheetPdfStudio;
})(typeof window !== 'undefined' ? window : globalThis);
