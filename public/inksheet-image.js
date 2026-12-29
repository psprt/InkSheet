/**
 * InkSheet — Full Image Editor (Crop, Exact Pixel Resize, Rotate/Flip, Adjustments, Ink, Mosaic, EXIF-Free Export)
 * - RAM-safe two-tier Undo/Redo (lightweight JSON for ink strokes, capped & freed full snapshots for raster ops)
 * - Non-destructive live color adjustments (brightness, contrast, saturation, grayscale) with bake/apply
 * - Free crop with 8 drag handles + rule-of-thirds grid + fixed aspect-ratio dragging
 * - Exact pixel dimensions W × H with crop + resample
 * - Clipboard copy & single-page PDF export
 *
 * SPDX-License-Identifier: GPL-3.0-or-later
 */
(function (global) {
  'use strict';

  const MAX_FULL_SNAPSHOTS = 10;
  const DEFAULT_ADJUST = { brightness: 100, contrast: 100, saturate: 100, grayscale: 0 };

  class InksheetImageEditor {
    constructor(opts) {
      this.baseCanvas = opts.baseCanvas;
      this.inkCanvas = opts.inkCanvas;
      this.cropOverlay = opts.cropOverlay;
      this.cropBox = opts.cropBox;
      this.cropBadge = opts.cropBadge;
      this.getToolState = opts.getToolState;
      this.onChange = opts.onChange || (() => {});
      this.onCropChange = opts.onCropChange || (() => {});
      this.onPenContextMenu = opts.onPenContextMenu || null;
      this.zoom = 1;
      this.transBlocks = [];
      this.transMode = 'side';
      this.transActiveIdx = -1;
      this.onTransBlockClick = opts.onTransBlockClick || null;
      this.onTransBlockHover = opts.onTransBlockHover || null;

      this.baseCtx = this.baseCanvas.getContext('2d');
      this.annotations = [];
      this.comments = [];
      this.undoStack = [];
      this.redoStack = [];
      this.fileName = 'image.png';
      this.adjust = { ...DEFAULT_ADJUST };

      // Crop rectangle in normalized [0..1]
      this.cropActive = false;
      this.cropRatio = null; // null = free, or number w/h
      this.crop = { x: 0.08, y: 0.08, w: 0.84, h: 0.84 };

      this.inkCtrl = global.InksheetInk.attachInkLayer(this.inkCanvas, {
        getToolState: () => this.getToolState(),
        getAnnotations: () => this.annotations,
        setAnnotations: (next) => { this.annotations = next; },
        getSourceCanvas: () => this.baseCanvas,
        getScrollContainer: () => this.baseCanvas.closest('.img-stage'),
        onPenContextMenu: (x, y) => { if (this.onPenContextMenu) this.onPenContextMenu(x, y); },
        onBeforeMutate: () => this._pushInkUndo(),
        onCommit: () => this.onChange(this.getInfo())
      });

      this._bindCropHandles();
    }

    _freeSnap(snap) {
      if (snap && snap.type === 'full' && snap.canvas) {
        snap.canvas.width = 0;
        snap.canvas.height = 0;
        snap.canvas = null;
      }
    }

    _clearStack(stack) {
      while (stack.length) this._freeSnap(stack.pop());
    }

    _pruneFullSnapshots() {
      let fullCount = 0;
      for (let i = this.undoStack.length - 1; i >= 0; i--) {
        if (this.undoStack[i].type === 'full') {
          fullCount++;
          if (fullCount > MAX_FULL_SNAPSHOTS) {
            const [old] = this.undoStack.splice(i, 1);
            this._freeSnap(old);
          }
        }
      }
    }

    _pushInkUndo() {
      if (!this.baseCanvas.width) return;
      this.undoStack.push({ type: 'ink', annotations: JSON.parse(JSON.stringify(this.annotations)) });
      if (this.undoStack.length > 50) {
        this._freeSnap(this.undoStack.shift());
      }
      this._clearStack(this.redoStack);
    }

    _makeFullSnap() {
      const copy = document.createElement('canvas');
      copy.width = this.baseCanvas.width;
      copy.height = this.baseCanvas.height;
      copy.getContext('2d').drawImage(this.baseCanvas, 0, 0);
      return {
        type: 'full',
        canvas: copy,
        annotations: JSON.parse(JSON.stringify(this.annotations)),
        adjust: { ...this.adjust }
      };
    }

    _pushFullUndo() {
      if (!this.baseCanvas.width) return;
      this.undoStack.push(this._makeFullSnap());
      this._pruneFullSnapshots();
      this._clearStack(this.redoStack);
    }

    _applySnap(snap, targetOtherStack) {
      if (snap.type === 'ink') {
        targetOtherStack.push({ type: 'ink', annotations: JSON.parse(JSON.stringify(this.annotations)) });
        this.annotations = snap.annotations;
      } else {
        targetOtherStack.push(this._makeFullSnap());
        this.baseCanvas.width = snap.canvas.width;
        this.baseCanvas.height = snap.canvas.height;
        this.inkCanvas.width = snap.canvas.width;
        this.inkCanvas.height = snap.canvas.height;
        this.baseCtx.drawImage(snap.canvas, 0, 0);
        this.annotations = snap.annotations;
        this.adjust = snap.adjust ? { ...snap.adjust } : { ...DEFAULT_ADJUST };
        this.baseCanvas.style.filter = this._filterCss();
        this._freeSnap(snap);
      }
      this.inkCtrl.redraw();
      this._syncCropOverlay();
      this.onChange(this.getInfo());
    }

    undo() {
      if (!this.undoStack.length) return false;
      this._applySnap(this.undoStack.pop(), this.redoStack);
      return true;
    }

    redo() {
      if (!this.redoStack.length) return false;
      this._applySnap(this.redoStack.pop(), this.undoStack);
      return true;
    }

    clearAnnotations() {
      if (!this.annotations.length) return false;
      this._pushInkUndo();
      this.annotations = [];
      this.inkCtrl.redraw();
      this.onChange(this.getInfo());
      return true;
    }

    deleteLastAnnotation() {
      if (!this.annotations.length) return false;
      this._pushInkUndo();
      this.annotations = this.annotations.slice(0, -1);
      this.inkCtrl.redraw();
      this.onChange(this.getInfo());
      return true;
    }

    syncInteractiveTool() {
      const ts = this.getToolState();
      const interactive = !this.cropActive && (!ts || (ts.tool !== 'pan' && ts.tool !== 'comment'));
      if (this.inkCtrl && this.inkCtrl.setInteractive) {
        this.inkCtrl.setInteractive(interactive);
      } else {
        this.inkCanvas.style.pointerEvents = interactive ? 'auto' : 'none';
      }
    }

    _isDefaultAdjust() {
      return this.adjust.brightness === 100
        && this.adjust.contrast === 100
        && this.adjust.saturate === 100
        && this.adjust.grayscale === 0;
    }

    _filterCss() {
      if (this._isDefaultAdjust()) return 'none';
      const a = this.adjust;
      return `brightness(${a.brightness}%) contrast(${a.contrast}%) saturate(${a.saturate}%) grayscale(${a.grayscale}%)`;
    }

    setAdjustments(partial = {}) {
      this.adjust = {
        brightness: Number(partial.brightness ?? this.adjust.brightness),
        contrast: Number(partial.contrast ?? this.adjust.contrast),
        saturate: Number(partial.saturate ?? this.adjust.saturate),
        grayscale: Number(partial.grayscale ?? this.adjust.grayscale)
      };
      this.baseCanvas.style.filter = this._filterCss();
    }

    resetAdjustments() {
      this.adjust = { ...DEFAULT_ADJUST };
      this.baseCanvas.style.filter = 'none';
    }

    applyAdjustments() {
      if (!this.baseCanvas.width || this._isDefaultAdjust()) return false;
      this._pushFullUndo();
      const tmp = document.createElement('canvas');
      tmp.width = this.baseCanvas.width;
      tmp.height = this.baseCanvas.height;
      const tctx = tmp.getContext('2d');
      tctx.filter = this._filterCss();
      tctx.drawImage(this.baseCanvas, 0, 0);
      this.baseCtx.clearRect(0, 0, this.baseCanvas.width, this.baseCanvas.height);
      this.baseCtx.drawImage(tmp, 0, 0);
      tmp.width = 0; tmp.height = 0;
      this.resetAdjustments();
      this.inkCtrl.redraw();
      this.onChange(this.getInfo());
      return true;
    }

    close() {
      this._clearStack(this.undoStack);
      this._clearStack(this.redoStack);
      this.baseCanvas.width = 0;
      this.baseCanvas.height = 0;
      this.inkCanvas.width = 0;
      this.inkCanvas.height = 0;
      this.annotations = [];
      this.comments = [];
      this.transBlocks = [];
      const oldTrans = this.baseCanvas.parentElement?.querySelector('.trans-layer');
      if (oldTrans) oldTrans.remove();
      this.resetAdjustments();
      this.setZoom(1);
    }

    refreshTranslationOverlay() {
      if (global.InksheetTranslate && this.baseCanvas.parentElement) {
        global.InksheetTranslate.renderOverlayElement(this.baseCanvas.parentElement, this.transBlocks, this.transMode, {
          activeIdx: this.transActiveIdx,
          onBlockClick: (bIdx) => { if (this.onTransBlockClick) this.onTransBlockClick('image', 0, bIdx); },
          onBlockHover: (bIdx) => { if (this.onTransBlockHover) this.onTransBlockHover('image', 0, bIdx); }
        });
      }
    }

    bakeTranslations(mode = this.transMode) {
      if (!this.baseCanvas.width || !this.transBlocks.length || !global.InksheetTranslate || mode === 'original') return false;
      this._pushFullUndo();
      global.InksheetTranslate.drawTranslationBlocksOnCanvas(this.baseCtx, this.transBlocks, this.baseCanvas.width, this.baseCanvas.height, mode);
      this.transBlocks = [];
      this.refreshTranslationOverlay();
      this.onChange(this.getInfo());
      return true;
    }

    getInfo() {
      return {
        width: this.baseCanvas.width,
        height: this.baseCanvas.height,
        inkCount: this.annotations.length,
        commentCount: this.comments.length,
        fileName: this.fileName,
        zoom: this.zoom
      };
    }

    setZoom(nextZoom, anchor = null) {
      const clamped = Math.max(0.25, Math.min(4.0, Number(nextZoom) || 1));
      const stage = this.baseCanvas.closest('.img-stage');
      const wrap = this.baseCanvas.parentElement;
      let focal = null;
      if (stage && wrap && this.baseCanvas.width) {
        const wr = wrap.getBoundingClientRect();
        const sr = stage.getBoundingClientRect();
        if (anchor && typeof anchor.relX === 'number' && typeof anchor.relY === 'number') {
          focal = { relX: anchor.relX, relY: anchor.relY, tx: anchor.targetClientX, ty: anchor.targetClientY };
        } else {
          const cx = (anchor && typeof anchor.clientX === 'number') ? anchor.clientX : (sr.left + sr.width * 0.5);
          const cy = (anchor && typeof anchor.clientY === 'number') ? anchor.clientY : (sr.top + sr.height * 0.5);
          if (wr.width > 0 && wr.height > 0) {
            focal = { relX: (cx - wr.left) / wr.width, relY: (cy - wr.top) / wr.height, tx: cx, ty: cy };
          }
        }
      }
      this.zoom = clamped;
      if (!this.baseCanvas.width) return;
      if (Math.abs(this.zoom - 1) < 0.01) {
        this.baseCanvas.style.width = '';
        this.baseCanvas.style.height = '';
        this.baseCanvas.style.maxWidth = '';
        this.baseCanvas.style.maxHeight = '';
      } else {
        const w = Math.max(64, Math.round(this.baseCanvas.width * this.zoom));
        const h = Math.max(64, Math.round(this.baseCanvas.height * this.zoom));
        this.baseCanvas.style.maxWidth = 'none';
        this.baseCanvas.style.maxHeight = 'none';
        this.baseCanvas.style.width = `${w}px`;
        this.baseCanvas.style.height = `${h}px`;
      }
      if (focal && stage && wrap) {
        const nr = wrap.getBoundingClientRect();
        stage.scrollLeft += (nr.left + focal.relX * nr.width) - focal.tx;
        stage.scrollTop += (nr.top + focal.relY * nr.height) - focal.ty;
      }
      this._syncCropOverlay();
      this.onChange(this.getInfo());
    }

    createBlankImage(w = 1600, h = 1000, fileName = 'blank.png') {
      this._clearStack(this.undoStack);
      this._clearStack(this.redoStack);
      this.fileName = fileName;
      this.baseCanvas.width = w;
      this.baseCanvas.height = h;
      this.inkCanvas.width = w;
      this.inkCanvas.height = h;
      this.baseCtx.fillStyle = '#FFFFFF';
      this.baseCtx.fillRect(0, 0, w, h);
      this.annotations = [];
      this.comments = [];
      this.resetAdjustments();
      this.setZoom(1);
      this.inkCtrl.redraw();
      this.crop = { x: 0.08, y: 0.08, w: 0.84, h: 0.84 };
      this._syncCropOverlay();
      this.onChange(this.getInfo());
    }

    async exportSessionState() {
      if (!this.baseCanvas.width || !this.baseCanvas.height) return null;
      const baseBlob = await new Promise((res) => this.baseCanvas.toBlob(res, 'image/png'));
      if (!baseBlob) return null;
      return {
        mode: 'image',
        fileName: this.fileName,
        adjust: { ...this.adjust },
        annotations: JSON.parse(JSON.stringify(this.annotations || [])),
        comments: JSON.parse(JSON.stringify(this.comments || [])),
        baseBlob
      };
    }

    async restoreSessionState(saved) {
      if (!saved || !saved.baseBlob) return false;
      const url = URL.createObjectURL(saved.baseBlob);
      try {
        const img = await new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = rej; im.src = url; });
        this._clearStack(this.undoStack);
        this._clearStack(this.redoStack);
        this.fileName = saved.fileName || 'image.png';
        this.baseCanvas.width = img.naturalWidth;
        this.baseCanvas.height = img.naturalHeight;
        this.inkCanvas.width = img.naturalWidth;
        this.inkCanvas.height = img.naturalHeight;
        this.baseCtx.drawImage(img, 0, 0);
        this.annotations = Array.isArray(saved.annotations) ? saved.annotations : [];
        this.comments = Array.isArray(saved.comments) ? saved.comments : [];
        this.adjust = saved.adjust ? { ...DEFAULT_ADJUST, ...saved.adjust } : { ...DEFAULT_ADJUST };
        this.baseCanvas.style.filter = this._filterCss();
        this.setZoom(1);
        this.inkCtrl.redraw();
        this._syncCropOverlay();
        this.onChange(this.getInfo());
        return true;
      } finally {
        URL.revokeObjectURL(url);
      }
    }

    async loadFile(file) {
      const url = URL.createObjectURL(file);
      try {
        const img = await new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = rej; im.src = url; });
        this._clearStack(this.undoStack);
        this._clearStack(this.redoStack);
        this.fileName = file.name || 'image.png';
        this.baseCanvas.width = img.naturalWidth;
        this.baseCanvas.height = img.naturalHeight;
        this.inkCanvas.width = img.naturalWidth;
        this.inkCanvas.height = img.naturalHeight;
        this.baseCtx.drawImage(img, 0, 0);
        this.annotations = [];
        this.comments = [];
        this.resetAdjustments();
        this.inkCtrl.redraw();
        this.crop = { x: 0.08, y: 0.08, w: 0.84, h: 0.84 };
        this._syncCropOverlay();
        this.onChange(this.getInfo());
      } finally {
        URL.revokeObjectURL(url);
      }
    }

    _flattenToCanvas(targetW = 0, targetH = 0) {
      const out = document.createElement('canvas');
      out.width = targetW || this.baseCanvas.width;
      out.height = targetH || this.baseCanvas.height;
      const ctx = out.getContext('2d');
      ctx.save();
      const filter = this._filterCss();
      if (filter !== 'none') ctx.filter = filter;
      ctx.drawImage(this.baseCanvas, 0, 0, out.width, out.height);
      ctx.restore();
      if (this.annotations.length) {
        const inkTmp = document.createElement('canvas');
        inkTmp.width = out.width; inkTmp.height = out.height;
        global.InksheetInk.drawAnnotations(inkTmp.getContext('2d'), this.annotations, out.width, out.height, { sourceCanvas: this.baseCanvas });
        ctx.drawImage(inkTmp, 0, 0);
        inkTmp.width = 0; inkTmp.height = 0;
      }
      return out;
    }

    setCropMode(active) {
      this.cropActive = !!active;
      this.cropOverlay.style.display = active && this.baseCanvas.width ? 'block' : 'none';
      this.syncInteractiveTool();
      if (active) this._syncCropOverlay();
    }

    setCropRatio(ratioOrNull) {
      this.cropRatio = ratioOrNull ? Number(ratioOrNull) : null;
      if (this.cropRatio && this.baseCanvas.width && this.baseCanvas.height) {
        const imgAspect = this.baseCanvas.width / this.baseCanvas.height;
        const normAspect = this.cropRatio / imgAspect;
        let w = 0.8, h = w / normAspect;
        if (h > 0.86) { h = 0.86; w = h * normAspect; }
        if (w > 0.86) { w = 0.86; h = w / normAspect; }
        this.crop = { x: (1 - w) / 2, y: (1 - h) / 2, w, h };
      }
      this._syncCropOverlay();
    }

    _syncCropOverlay() {
      if (!this.cropOverlay || !this.baseCanvas.width) return;
      const c = this.crop;
      this.cropBox.style.left = `${c.x * 100}%`;
      this.cropBox.style.top = `${c.y * 100}%`;
      this.cropBox.style.width = `${c.w * 100}%`;
      this.cropBox.style.height = `${c.h * 100}%`;
      const pw = Math.max(1, Math.round(c.w * this.baseCanvas.width));
      const ph = Math.max(1, Math.round(c.h * this.baseCanvas.height));
      if (this.cropBadge) this.cropBadge.textContent = `${pw} × ${ph} px`;
      this.onCropChange(pw, ph);
    }

    applyCrop(targetPxW = 0, targetPxH = 0) {
      if (!this.baseCanvas.width) return;
      this._pushFullUndo();
      const flat = this._flattenToCanvas();
      const sx = Math.round(this.crop.x * flat.width);
      const sy = Math.round(this.crop.y * flat.height);
      const sw = Math.max(1, Math.round(this.crop.w * flat.width));
      const sh = Math.max(1, Math.round(this.crop.h * flat.height));
      const dw = targetPxW > 0 ? Math.round(targetPxW) : sw;
      const dh = targetPxH > 0 ? Math.round(targetPxH) : sh;

      this.baseCanvas.width = dw;
      this.baseCanvas.height = dh;
      this.inkCanvas.width = dw;
      this.inkCanvas.height = dh;
      this.baseCtx.imageSmoothingQuality = 'high';
      this.baseCtx.drawImage(flat, sx, sy, sw, sh, 0, 0, dw, dh);
      flat.width = 0; flat.height = 0;
      this.annotations = [];
      this.comments = [];
      this.resetAdjustments();
      this.crop = { x: 0.08, y: 0.08, w: 0.84, h: 0.84 };
      this.inkCtrl.redraw();
      this._syncCropOverlay();
      this.onChange(this.getInfo());
    }

    applyPixelResize(tw, th) {
      if (!this.baseCanvas.width || tw <= 0 || th <= 0) return;
      this._pushFullUndo();
      const flat = this._flattenToCanvas();
      this.baseCanvas.width = Math.round(tw);
      this.baseCanvas.height = Math.round(th);
      this.inkCanvas.width = Math.round(tw);
      this.inkCanvas.height = Math.round(th);
      this.baseCtx.imageSmoothingQuality = 'high';
      this.baseCtx.drawImage(flat, 0, 0, this.baseCanvas.width, this.baseCanvas.height);
      flat.width = 0; flat.height = 0;
      this.annotations = [];
      this.comments = [];
      this.resetAdjustments();
      this.inkCtrl.redraw();
      this._syncCropOverlay();
      this.onChange(this.getInfo());
    }

    transform(op) {
      if (!this.baseCanvas.width) return;
      this._pushFullUndo();
      const flat = this._flattenToCanvas();
      const w = flat.width, h = flat.height;
      const swap = op === 'rotL' || op === 'rotR';
      this.baseCanvas.width = swap ? h : w;
      this.baseCanvas.height = swap ? w : h;
      this.inkCanvas.width = this.baseCanvas.width;
      this.inkCanvas.height = this.baseCanvas.height;
      const ctx = this.baseCtx;
      ctx.save();
      ctx.translate(this.baseCanvas.width / 2, this.baseCanvas.height / 2);
      if (op === 'rotR') ctx.rotate(Math.PI / 2);
      else if (op === 'rotL') ctx.rotate(-Math.PI / 2);
      else if (op === 'flipH') ctx.scale(-1, 1);
      else if (op === 'flipV') ctx.scale(1, -1);
      ctx.drawImage(flat, -w / 2, -h / 2);
      ctx.restore();
      flat.width = 0; flat.height = 0;
      this.annotations = [];
      this.comments = [];
      this.resetAdjustments();
      this.inkCtrl.redraw();
      this._syncCropOverlay();
      this.onChange(this.getInfo());
    }

    async exportBlob(format = 'image/webp', quality = 0.88, opts = {}) {
      const flat = this._flattenToCanvas();
      if (opts && opts.includeComments !== false && global.InksheetComments && this.comments.length) {
        global.InksheetComments.drawPinsOnCanvas(flat.getContext('2d'), this.comments, flat.width, flat.height);
      }
      try {
        if (format === 'image/jpeg') {
          const bg = document.createElement('canvas');
          bg.width = flat.width; bg.height = flat.height;
          const bx = bg.getContext('2d');
          bx.fillStyle = '#FFFFFF'; bx.fillRect(0, 0, bg.width, bg.height);
          bx.drawImage(flat, 0, 0);
          const blob = await new Promise((r) => bg.toBlob(r, 'image/jpeg', quality));
          bg.width = 0; bg.height = 0;
          return blob;
        }
        return await new Promise((r) => flat.toBlob(r, format, quality));
      } finally {
        flat.width = 0; flat.height = 0;
      }
    }

    async copyToClipboard() {
      if (!this.baseCanvas.width) throw new Error('请先导入图片');
      if (!navigator.clipboard || typeof ClipboardItem === 'undefined') {
        throw new Error('当前环境不支持直接复制图片');
      }
      const blob = await this.exportBlob('image/png', 1);
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      return blob.size;
    }

    async exportSinglePagePdf() {
      const blob = await this.exportBlob('image/jpeg', 0.9);
      const file = new File([blob], 'image.jpg', { type: 'image/jpeg' });
      return global.InksheetPdfStudio.imagesToPdf([file], { a4: false });
    }

    _bindCropHandles() {
      let drag = null;
      this.cropBox.addEventListener('pointerdown', (e) => {
        const handle = e.target.dataset?.handle || 'move';
        e.preventDefault();
        e.stopPropagation();
        this.cropBox.setPointerCapture(e.pointerId);
        drag = {
          handle,
          sx: e.clientX, sy: e.clientY,
          rect: this.cropOverlay.getBoundingClientRect(),
          start: { ...this.crop }
        };
      });
      this.cropBox.addEventListener('pointermove', (e) => {
        if (!drag) return;
        const dx = (e.clientX - drag.sx) / Math.max(1, drag.rect.width);
        const dy = (e.clientY - drag.sy) / Math.max(1, drag.rect.height);
        let { x, y, w, h } = drag.start;
        const hd = drag.handle;

        if (hd === 'move') {
          x = Math.max(0, Math.min(1 - w, x + dx));
          y = Math.max(0, Math.min(1 - h, y + dy));
        } else {
          const right0 = drag.start.x + drag.start.w;
          const bottom0 = drag.start.y + drag.start.h;
          if (hd.includes('w')) { const nx = Math.max(0, Math.min(right0 - 0.05, x + dx)); w = right0 - nx; x = nx; }
          if (hd.includes('e')) { w = Math.max(0.05, Math.min(1 - x, w + dx)); }
          if (hd.includes('n')) { const ny = Math.max(0, Math.min(bottom0 - 0.05, y + dy)); h = bottom0 - ny; y = ny; }
          if (hd.includes('s')) { h = Math.max(0.05, Math.min(1 - y, h + dy)); }

          if (this.cropRatio && this.baseCanvas.width && this.baseCanvas.height) {
            const normAspect = this.cropRatio / (this.baseCanvas.width / this.baseCanvas.height);
            const verticalOnly = (hd === 'n' || hd === 's');
            if (verticalOnly) {
              w = h * normAspect;
              if (x + w > 1) { w = 1 - x; h = w / normAspect; }
              if (hd === 'n') y = bottom0 - h;
            } else {
              h = w / normAspect;
              if (hd.includes('n')) {
                if (bottom0 - h < 0) { h = bottom0; w = h * normAspect; if (hd.includes('w')) x = right0 - w; }
                y = bottom0 - h;
              } else if (y + h > 1) {
                h = 1 - y; w = h * normAspect;
                if (hd.includes('w')) x = right0 - w;
              }
            }
          }
        }
        this.crop = { x, y, w, h };
        this._syncCropOverlay();
      });
      const up = () => { drag = null; };
      this.cropBox.addEventListener('pointerup', up);
      this.cropBox.addEventListener('pointercancel', up);
    }
  }

  global.InksheetImageEditor = InksheetImageEditor;
})(typeof window !== 'undefined' ? window : globalThis);
