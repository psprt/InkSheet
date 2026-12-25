/**
 * InkSheet — Full Image Editor (Crop, Exact Pixel Resize, Rotate/Flip, Ink, Mosaic, EXIF-Free Export)
 * - Free crop with 8 drag handles + rule-of-thirds grid
 * - Aspect ratio lock (1:1, 4:3, 3:2, 16:9, 9:16, 2:3, A4)
 * - Exact pixel dimensions W × H with crop + resample
 * - Reuses InksheetInk vector annotation + mosaic privacy redaction engine
 *
 * SPDX-License-Identifier: GPL-3.0-or-later
 */
(function (global) {
  'use strict';

  class InksheetImageEditor {
    constructor(opts) {
      this.baseCanvas = opts.baseCanvas;
      this.inkCanvas = opts.inkCanvas;
      this.cropOverlay = opts.cropOverlay;
      this.cropBox = opts.cropBox;
      this.cropBadge = opts.cropBadge;
      this.getToolState = opts.getToolState;
      this.onChange = opts.onChange || (() => {});

      this.baseCtx = this.baseCanvas.getContext('2d');
      this.annotations = [];
      this.undoStack = [];
      this.redoStack = [];
      this.fileName = 'image.png';

      // Crop rectangle in normalized [0..1]
      this.cropActive = false;
      this.cropRatio = null; // null = free, or number w/h
      this.crop = { x: 0.1, y: 0.1, w: 0.8, h: 0.8 };

      this.inkCtrl = global.InksheetInk.attachInkLayer(this.inkCanvas, {
        getToolState: () => this.getToolState(),
        getAnnotations: () => this.annotations,
        setAnnotations: (next) => { this.annotations = next; },
        getSourceCanvas: () => this.baseCanvas,
        onBeforeMutate: () => this._pushUndo(),
        onCommit: () => this.onChange(this.getInfo())
      });

      this._bindCropHandles();
    }

    _snapshot() {
      const copy = document.createElement('canvas');
      copy.width = this.baseCanvas.width;
      copy.height = this.baseCanvas.height;
      copy.getContext('2d').drawImage(this.baseCanvas, 0, 0);
      return { canvas: copy, annotations: JSON.parse(JSON.stringify(this.annotations)) };
    }

    _restore(snap) {
      this.baseCanvas.width = snap.canvas.width;
      this.baseCanvas.height = snap.canvas.height;
      this.inkCanvas.width = snap.canvas.width;
      this.inkCanvas.height = snap.canvas.height;
      this.baseCtx.drawImage(snap.canvas, 0, 0);
      this.annotations = snap.annotations;
      this.inkCtrl.redraw();
      this._syncCropOverlay();
      this.onChange(this.getInfo());
    }

    _pushUndo() {
      if (!this.baseCanvas.width) return;
      this.undoStack.push(this._snapshot());
      if (this.undoStack.length > 20) this.undoStack.shift();
      this.redoStack = [];
    }

    undo() {
      if (!this.undoStack.length) return;
      this.redoStack.push(this._snapshot());
      this._restore(this.undoStack.pop());
    }

    redo() {
      if (!this.redoStack.length) return;
      this.undoStack.push(this._snapshot());
      this._restore(this.redoStack.pop());
    }

    getInfo() {
      return {
        width: this.baseCanvas.width,
        height: this.baseCanvas.height,
        inkCount: this.annotations.length,
        fileName: this.fileName
      };
    }

    async loadFile(file) {
      const url = URL.createObjectURL(file);
      try {
        const img = await new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = rej; im.src = url; });
        this.fileName = file.name || 'image.png';
        this.baseCanvas.width = img.naturalWidth;
        this.baseCanvas.height = img.naturalHeight;
        this.inkCanvas.width = img.naturalWidth;
        this.inkCanvas.height = img.naturalHeight;
        this.baseCtx.drawImage(img, 0, 0);
        this.annotations = [];
        this.undoStack = [];
        this.redoStack = [];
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
      ctx.drawImage(this.baseCanvas, 0, 0, out.width, out.height);
      if (this.annotations.length) {
        const inkTmp = document.createElement('canvas');
        inkTmp.width = out.width; inkTmp.height = out.height;
        global.InksheetInk.drawAnnotations(inkTmp.getContext('2d'), this.annotations, out.width, out.height, { sourceCanvas: this.baseCanvas });
        ctx.drawImage(inkTmp, 0, 0);
      }
      return out;
    }

    setCropMode(active) {
      this.cropActive = !!active;
      this.cropOverlay.style.display = active && this.baseCanvas.width ? 'block' : 'none';
      this.inkCanvas.style.pointerEvents = active ? 'none' : 'auto';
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
    }

    applyCrop(targetPxW = 0, targetPxH = 0) {
      if (!this.baseCanvas.width) return;
      this._pushUndo();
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
      this.annotations = [];
      this.crop = { x: 0.08, y: 0.08, w: 0.84, h: 0.84 };
      this.inkCtrl.redraw();
      this._syncCropOverlay();
      this.onChange(this.getInfo());
    }

    applyPixelResize(tw, th) {
      if (!this.baseCanvas.width || tw <= 0 || th <= 0) return;
      this._pushUndo();
      const flat = this._flattenToCanvas();
      this.baseCanvas.width = Math.round(tw);
      this.baseCanvas.height = Math.round(th);
      this.inkCanvas.width = Math.round(tw);
      this.inkCanvas.height = Math.round(th);
      this.baseCtx.imageSmoothingQuality = 'high';
      this.baseCtx.drawImage(flat, 0, 0, this.baseCanvas.width, this.baseCanvas.height);
      this.annotations = [];
      this.inkCtrl.redraw();
      this._syncCropOverlay();
      this.onChange(this.getInfo());
    }

    transform(op) {
      if (!this.baseCanvas.width) return;
      this._pushUndo();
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
      this.annotations = [];
      this.inkCtrl.redraw();
      this._syncCropOverlay();
      this.onChange(this.getInfo());
    }

    async exportBlob(format = 'image/webp', quality = 0.88) {
      const flat = this._flattenToCanvas();
      if (format === 'image/jpeg') {
        const bg = document.createElement('canvas');
        bg.width = flat.width; bg.height = flat.height;
        const bx = bg.getContext('2d');
        bx.fillStyle = '#FFFFFF'; bx.fillRect(0, 0, bg.width, bg.height);
        bx.drawImage(flat, 0, 0);
        return new Promise((r) => bg.toBlob(r, 'image/jpeg', quality));
      }
      return new Promise((r) => flat.toBlob(r, format, quality));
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
          if (hd.includes('w')) { const nx = Math.max(0, Math.min(x + w - 0.05, x + dx)); w += (x - nx); x = nx; }
          if (hd.includes('e')) { w = Math.max(0.05, Math.min(1 - x, w + dx)); }
          if (hd.includes('n')) { const ny = Math.max(0, Math.min(y + h - 0.05, y + dy)); h += (y - ny); y = ny; }
          if (hd.includes('s')) { h = Math.max(0.05, Math.min(1 - y, h + dy)); }
          if (this.cropRatio && this.baseCanvas.width && this.baseCanvas.height) {
            const normAspect = this.cropRatio / (this.baseCanvas.width / this.baseCanvas.height);
            h = Math.min(1 - y, w / normAspect);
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
