/**
 * InkSheet — Advanced Local PDF Tools (LumosPDF-inspired)
 * 1. Permanent Redaction Controller (multi-page marquee boxes, black/white fill, irreversible raster bake)
 * 2. Full-Canvas Page Organizer (multi-select, smart odd/even/portrait/landscape filters, batch rotate/extract/delete)
 * 3. Compare Two PDFs (side-by-side + pixel-diff visual overlay & LCS line text diff)
 * 4. In-Document PDF Search Controller (Ctrl/Cmd + F floating bar, live hit count & jump)
 *
 * SPDX-License-Identifier: GPL-3.0-or-later
 */
(function (global) {
  'use strict';

  /* =========================================================================
   *  1. Permanent Redaction Controller
   * ========================================================================= */
  class RedactionController {
    constructor(pdfStudio, opts = {}) {
      this.pdfStudio = pdfStudio;
      this.onChange = opts.onChange || (() => {});
      this.active = false;
      this.fillColor = '#000000';
      this.boxesByPageId = new Map(); // pageId -> [{ id, x, y, w, h }]
    }

    totalCount() {
      let n = 0;
      for (const list of this.boxesByPageId.values()) n += list.length;
      return n;
    }

    setActive(flag) {
      const next = !!flag && this.pdfStudio.pages.length > 0;
      this.active = next;
      if (next && this.pdfStudio.cropActive) this.pdfStudio.setCropMode(false);
      this.syncOverlays();
      this.onChange({ active: this.active, count: this.totalCount(), fillColor: this.fillColor });
    }

    setFillColor(hex) {
      this.fillColor = hex === '#FFFFFF' ? '#FFFFFF' : '#000000';
      this.syncOverlays();
      this.onChange({ active: this.active, count: this.totalCount(), fillColor: this.fillColor });
    }

    clear() {
      this.boxesByPageId.clear();
      this.syncOverlays();
      this.onChange({ active: this.active, count: 0, fillColor: this.fillColor });
    }

    async apply() {
      const count = await this.pdfStudio.applyRedactions(this.boxesByPageId, this.fillColor);
      if (count > 0) {
        this.boxesByPageId.clear();
        this.active = false;
        this.syncOverlays();
        this.onChange({ active: false, count: 0, fillColor: this.fillColor });
      }
      return count;
    }

    syncOverlays() {
      for (const [pageId, info] of this.pdfStudio.liveSlots.entries()) {
        let layer = info.slot.querySelector(':scope > .redact-layer');
        const list = this.boxesByPageId.get(pageId) || [];
        if (!this.active && !list.length) {
          if (layer) layer.remove();
          continue;
        }
        if (!layer) {
          layer = document.createElement('div');
          layer.className = 'redact-layer';
          info.slot.appendChild(layer);
          this._bindLayerDraw(layer, pageId);
        }
        layer.classList.toggle('is-drawing', this.active);
        layer.innerHTML = '';
        list.forEach((b) => {
          const el = document.createElement('div');
          el.className = 'redact-box' + (this.fillColor === '#FFFFFF' ? ' is-white' : '');
          el.style.left = `${(b.x * 100).toFixed(3)}%`;
          el.style.top = `${(b.y * 100).toFixed(3)}%`;
          el.style.width = `${(b.w * 100).toFixed(3)}%`;
          el.style.height = `${(b.h * 100).toFixed(3)}%`;
          const del = document.createElement('button');
          del.type = 'button';
          del.className = 'redact-del';
          del.textContent = '×';
          del.onclick = (e) => {
            e.stopPropagation();
            const cur = this.boxesByPageId.get(pageId) || [];
            this.boxesByPageId.set(pageId, cur.filter((item) => item.id !== b.id));
            this.syncOverlays();
            this.onChange({ active: this.active, count: this.totalCount(), fillColor: this.fillColor });
          };
          el.appendChild(del);
          layer.appendChild(el);
        });
      }
    }

    _bindLayerDraw(layer, pageId) {
      let drag = null;
      layer.addEventListener('pointerdown', (e) => {
        if (!this.active || e.target.closest('.redact-del')) return;
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        const r = layer.getBoundingClientRect();
        if (!r.width || !r.height) return;
        const ax = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
        const ay = Math.max(0, Math.min(1, (e.clientY - r.top) / r.height));
        const preview = document.createElement('div');
        preview.className = 'redact-box is-preview' + (this.fillColor === '#FFFFFF' ? ' is-white' : '');
        preview.style.left = `${ax * 100}%`;
        preview.style.top = `${ay * 100}%`;
        preview.style.width = '0%';
        preview.style.height = '0%';
        layer.appendChild(preview);
        drag = { pid: e.pointerId, ax, ay, rect: r, preview, box: null };
        try { layer.setPointerCapture(e.pointerId); } catch (_) {}
      });
      layer.addEventListener('pointermove', (e) => {
        if (!drag || e.pointerId !== drag.pid) return;
        e.preventDefault();
        const cx = Math.max(0, Math.min(1, (e.clientX - drag.rect.left) / drag.rect.width));
        const cy = Math.max(0, Math.min(1, (e.clientY - drag.rect.top) / drag.rect.height));
        const x = Math.min(drag.ax, cx), y = Math.min(drag.ay, cy);
        const w = Math.abs(cx - drag.ax), h = Math.abs(cy - drag.ay);
        drag.preview.style.left = `${x * 100}%`;
        drag.preview.style.top = `${y * 100}%`;
        drag.preview.style.width = `${w * 100}%`;
        drag.preview.style.height = `${h * 100}%`;
        drag.box = { id: 'rd_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6), x, y, w, h };
      });
      const finish = (e) => {
        if (!drag || (e && e.pointerId !== drag.pid)) return;
        const d = drag; drag = null;
        try { if (e && layer.hasPointerCapture && layer.hasPointerCapture(e.pointerId)) layer.releasePointerCapture(e.pointerId); } catch (_) {}
        if (d.preview) d.preview.remove();
        if (d.box && d.box.w >= 0.01 && d.box.h >= 0.008) {
          const cur = this.boxesByPageId.get(pageId) || [];
          cur.push(d.box);
          this.boxesByPageId.set(pageId, cur);
          this.syncOverlays();
          this.onChange({ active: this.active, count: this.totalCount(), fillColor: this.fillColor });
        }
      };
      layer.addEventListener('pointerup', finish);
      layer.addEventListener('pointercancel', finish);
    }
  }

  /* =========================================================================
   *  2. Full-Canvas Page Organizer
   * ========================================================================= */
  function createOrganizerController(pdfStudio, opts = {}) {
    const selected = new Set();
    let lastClickIdx = -1;
    let dragFromIdx = -1;

    const getEls = () => ({
      modal: document.getElementById('modal-organize'),
      grid: document.getElementById('org-grid'),
      count: document.getElementById('org-sel-count')
    });

    const syncCount = () => {
      const { count, grid } = getEls();
      const t = opts.t || ((k, v) => k);
      if (count) count.textContent = t('org_sel_count', { n: selected.size, total: pdfStudio.pages.length });
      if (grid) {
        grid.querySelectorAll('.org-card').forEach((card) => {
          const i = Number(card.dataset.idx);
          card.classList.toggle('is-selected', selected.has(i));
        });
      }
    };

    const renderGrid = () => {
      const { grid } = getEls();
      if (!grid) return;
      grid.innerHTML = '';
      pdfStudio.pages.forEach((p, idx) => {
        const effW = (p.rotation % 180 === 0) ? p.widthPt : p.heightPt;
        const effH = (p.rotation % 180 === 0) ? p.heightPt : p.widthPt;
        const card = document.createElement('div');
        card.className = 'org-card' + (selected.has(idx) ? ' is-selected' : '');
        card.dataset.idx = String(idx);
        card.draggable = true;

        const thumb = document.createElement('div');
        thumb.className = 'org-thumb';
        thumb.style.aspectRatio = `${Math.max(0.4, effW)} / ${Math.max(0.4, effH)}`;
        if (p.thumbUrl) {
          const img = document.createElement('img');
          img.src = p.thumbUrl;
          img.alt = `P${idx + 1}`;
          thumb.appendChild(img);
        } else {
          thumb.textContent = `P${idx + 1}`;
        }

        const meta = document.createElement('div');
        meta.className = 'org-meta';
        meta.innerHTML = `<span>#${idx + 1}</span><span>${effW > effH ? '▭' : '▯'} ${p.rotation ? p.rotation + '°' : ''}</span>`;
        const chk = document.createElement('div');
        chk.className = 'org-chk';
        chk.textContent = '✓';

        card.appendChild(chk);
        card.appendChild(thumb);
        card.appendChild(meta);

        card.addEventListener('click', (e) => {
          if (e.shiftKey && lastClickIdx >= 0) {
            const a = Math.min(lastClickIdx, idx), b = Math.max(lastClickIdx, idx);
            for (let k = a; k <= b; k++) selected.add(k);
          } else if (selected.has(idx)) {
            selected.delete(idx);
          } else {
            selected.add(idx);
          }
          lastClickIdx = idx;
          syncCount();
        });
        card.addEventListener('dragstart', (e) => {
          dragFromIdx = idx;
          card.classList.add('is-dragging');
          if (e.dataTransfer) { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', String(idx)); }
        });
        card.addEventListener('dragend', () => { dragFromIdx = -1; card.classList.remove('is-dragging'); });
        card.addEventListener('dragover', (e) => { e.preventDefault(); card.classList.add('is-drop'); });
        card.addEventListener('dragleave', () => card.classList.remove('is-drop'));
        card.addEventListener('drop', (e) => {
          e.preventDefault();
          card.classList.remove('is-drop');
          if (dragFromIdx >= 0 && dragFromIdx !== idx) {
            pdfStudio.movePageTo(dragFromIdx, idx);
            selected.clear();
            renderGrid();
          }
        });
        grid.appendChild(card);
      });
      syncCount();
    };

    const selectBy = (pred) => {
      selected.clear();
      pdfStudio.pages.forEach((p, idx) => {
        const effW = (p.rotation % 180 === 0) ? p.widthPt : p.heightPt;
        const effH = (p.rotation % 180 === 0) ? p.heightPt : p.widthPt;
        if (pred(idx, effW, effH, p)) selected.add(idx);
      });
      syncCount();
    };

    return {
      open() {
        selected.clear();
        lastClickIdx = -1;
        const { modal } = getEls();
        if (!modal) return;
        renderGrid();
        modal.classList.add('open');
      },
      filter(kind) {
        if (kind === 'all') selectBy(() => true);
        else if (kind === 'none') { selected.clear(); syncCount(); }
        else if (kind === 'invert') {
          const next = new Set();
          pdfStudio.pages.forEach((_, i) => { if (!selected.has(i)) next.add(i); });
          selected.clear(); next.forEach((i) => selected.add(i)); syncCount();
        }
        else if (kind === 'odd') selectBy((i) => (i + 1) % 2 === 1);
        else if (kind === 'even') selectBy((i) => (i + 1) % 2 === 0);
        else if (kind === 'portrait') selectBy((_, w, h) => h >= w);
        else if (kind === 'landscape') selectBy((_, w, h) => w > h);
      },
      async rotateSelected() {
        if (!selected.size) return;
        await pdfStudio.batchOrganize({ rotateIdxs: Array.from(selected) });
        renderGrid();
      },
      async extractSelected() {
        if (!selected.size) return null;
        return await pdfStudio.batchOrganize({ extractIdxs: Array.from(selected) });
      },
      async deleteSelected() {
        if (!selected.size) return false;
        const ok = await pdfStudio.batchOrganize({ deleteIdxs: Array.from(selected) });
        if (ok) { selected.clear(); renderGrid(); }
        return ok;
      }
    };
  }

  /* =========================================================================
   *  3. Compare Two PDFs (Visual Pixel Diff + LCS Line Text Diff)
   * ========================================================================= */
  function computeLineDiff(linesA, linesB) {
    // Simple bounded LCS diff (caps at 400 lines per page for speed)
    const A = linesA.slice(0, 400);
    const B = linesB.slice(0, 400);
    const m = A.length, n = B.length;
    const dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        if (A[i] === B[j]) dp[i][j] = dp[i + 1][j + 1] + 1;
        else dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    const out = [];
    let i = 0, j = 0, changes = 0;
    while (i < m && j < n) {
      if (A[i] === B[j]) { out.push({ type: 'same', text: A[i] }); i++; j++; }
      else if (dp[i + 1][j] >= dp[i][j + 1]) { out.push({ type: 'del', text: A[i] }); i++; changes++; }
      else { out.push({ type: 'add', text: B[j] }); j++; changes++; }
    }
    while (i < m) { out.push({ type: 'del', text: A[i++] }); changes++; }
    while (j < n) { out.push({ type: 'add', text: B[j++] }); changes++; }
    return { ops: out, changes };
  }

  function createCompareController(pdfStudio, opts = {}) {
    let docB = null;
    let docBName = '';
    let pageIdx = 0;
    let mode = 'visual'; // 'visual' | 'text'
    let showDiffOverlay = true;

    const getEls = () => ({
      modal: document.getElementById('modal-compare'),
      nameB: document.getElementById('cmp-name-b'),
      pageLbl: document.getElementById('cmp-page-lbl'),
      status: document.getElementById('cmp-status'),
      visWrap: document.getElementById('cmp-visual-wrap'),
      txtWrap: document.getElementById('cmp-text-wrap'),
      canA: document.getElementById('cmp-can-a'),
      canB: document.getElementById('cmp-can-b'),
      canD: document.getElementById('cmp-can-diff'),
      canDWrap: document.getElementById('cmp-diff-card')
    });

    const renderPageToCanvas = async (doc, pIdx, rotation, canvas) => {
      if (!doc || pIdx < 0 || pIdx >= doc.numPages) {
        canvas.width = 400; canvas.height = 560;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#F1F5F9'; ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.fillStyle = '#94A3B8'; ctx.font = '600 18px sans-serif';
        ctx.textAlign = 'center'; ctx.fillText('—', 200, 280);
        return false;
      }
      const pg = await doc.getPage(pIdx + 1);
      const vp = pg.getViewport({ scale: 1.0, rotation: (pg.rotate + (rotation || 0)) % 360 });
      const maxDim = 900;
      const sc = Math.min(1.4, maxDim / Math.max(vp.width, vp.height));
      const vp2 = pg.getViewport({ scale: sc, rotation: (pg.rotate + (rotation || 0)) % 360 });
      canvas.width = Math.max(16, Math.round(vp2.width));
      canvas.height = Math.max(16, Math.round(vp2.height));
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#FFFFFF'; ctx.fillRect(0, 0, canvas.width, canvas.height);
      await pg.render({ canvasContext: ctx, viewport: vp2 }).promise;
      return true;
    };

    const extractLines = async (doc, pIdx) => {
      if (!doc || pIdx < 0 || pIdx >= doc.numPages) return [];
      const pg = await doc.getPage(pIdx + 1);
      const tc = await pg.getTextContent();
      const items = (tc.items || []).filter((it) => it.str && it.str.trim());
      if (!items.length) return [];
      const rows = [];
      for (const it of items) {
        const y = Math.round(it.transform ? it.transform[5] : 0);
        let row = rows.find((r) => Math.abs(r.y - y) <= 4);
        if (!row) { row = { y, parts: [] }; rows.push(row); }
        row.parts.push({ x: it.transform ? it.transform[4] : 0, s: it.str });
      }
      rows.sort((a, b) => b.y - a.y);
      return rows.map((r) => r.parts.sort((a, b) => a.x - b.x).map((p) => p.s).join(' ').replace(/\s+/g, ' ').trim()).filter(Boolean);
    };

    const renderCurrent = async () => {
      const els = getEls();
      const t = opts.t || ((k, v) => k);
      const totalA = pdfStudio.pages.length;
      const totalB = docB ? docB.numPages : 0;
      const maxP = Math.max(totalA, totalB);
      if (maxP) pageIdx = Math.max(0, Math.min(maxP - 1, pageIdx));
      if (els.pageLbl) els.pageLbl.textContent = maxP ? `${pageIdx + 1} / ${maxP}` : '0 / 0';
      if (els.nameB) els.nameB.textContent = docBName || '—';
      if (els.visWrap) els.visWrap.style.display = mode === 'visual' ? 'grid' : 'none';
      if (els.txtWrap) els.txtWrap.style.display = mode === 'text' ? 'flex' : 'none';
      if (els.canDWrap) els.canDWrap.style.display = (mode === 'visual' && showDiffOverlay && docB) ? 'flex' : 'none';
      if (!docB) {
        if (els.status) els.status.textContent = t('compare_pick_hint');
        return;
      }
      const pA = pdfStudio.pages[pageIdx];
      if (mode === 'visual') {
        const hasA = pA && pA.srcIndex >= 0 ? await renderPageToCanvas(pdfStudio.pdfDoc, pA.srcIndex, pA.rotation, els.canA) : await renderPageToCanvas(null, -1, 0, els.canA);
        const hasB = await renderPageToCanvas(docB, pageIdx, 0, els.canB);
        if (showDiffOverlay) {
          const w = Math.max(els.canA.width, els.canB.width);
          const h = Math.max(els.canA.height, els.canB.height);
          els.canD.width = w; els.canD.height = h;
          const dctx = els.canD.getContext('2d');
          dctx.fillStyle = '#FFFFFF'; dctx.fillRect(0, 0, w, h);
          const tA = document.createElement('canvas'); tA.width = w; tA.height = h;
          const tB = document.createElement('canvas'); tB.width = w; tB.height = h;
          tA.getContext('2d').drawImage(els.canA, 0, 0);
          tB.getContext('2d').drawImage(els.canB, 0, 0);
          const imgA = tA.getContext('2d').getImageData(0, 0, w, h).data;
          const imgB = tB.getContext('2d').getImageData(0, 0, w, h).data;
          const outImg = dctx.createImageData(w, h);
          const od = outImg.data;
          let diffPx = 0;
          for (let k = 0; k < od.length; k += 4) {
            const delta = Math.abs(imgA[k] - imgB[k]) + Math.abs(imgA[k + 1] - imgB[k + 1]) + Math.abs(imgA[k + 2] - imgB[k + 2]);
            if (delta > 36) {
              diffPx++;
              const lumA = imgA[k] + imgA[k + 1] + imgA[k + 2];
              const lumB = imgB[k] + imgB[k + 1] + imgB[k + 2];
              if (lumB < lumA) { od[k] = 220; od[k + 1] = 38; od[k + 2] = 38; od[k + 3] = 255; }
              else { od[k] = 5; od[k + 1] = 150; od[k + 2] = 105; od[k + 3] = 255; }
            } else {
              const g = Math.round(215 + (imgA[k] + imgA[k + 1] + imgA[k + 2]) / 3 * 0.15);
              od[k] = g; od[k + 1] = g; od[k + 2] = g; od[k + 3] = 255;
            }
          }
          dctx.putImageData(outImg, 0, 0);
          tA.width = 0; tA.height = 0; tB.width = 0; tB.height = 0;
          const pct = ((diffPx / Math.max(1, w * h)) * 100).toFixed(2);
          if (els.status) els.status.textContent = (!hasA || !hasB || diffPx > 0) ? t('compare_changed', { n: `${pct}%` }) : t('compare_same');
        }
      } else {
        const linesA = (pA && pA.srcIndex >= 0) ? await extractLines(pdfStudio.pdfDoc, pA.srcIndex) : [];
        const linesB = await extractLines(docB, pageIdx);
        const { ops, changes } = computeLineDiff(linesA, linesB);
        els.txtWrap.innerHTML = '';
        if (!ops.length) {
          els.txtWrap.innerHTML = `<div class="cmp-line same">${t('compare_same')}</div>`;
        } else {
          ops.forEach((op) => {
            const div = document.createElement('div');
            div.className = 'cmp-line ' + op.type;
            div.textContent = (op.type === 'add' ? '+ ' : (op.type === 'del' ? '− ' : '  ')) + op.text;
            els.txtWrap.appendChild(div);
          });
        }
        if (els.status) els.status.textContent = changes ? t('compare_changed', { n: changes }) : t('compare_same');
      }
    };

    return {
      open() {
        const { modal } = getEls();
        if (!modal) return;
        pageIdx = pdfStudio.activePageIdx || 0;
        modal.classList.add('open');
        renderCurrent();
      },
      async loadFileB(file) {
        if (!file) return;
        const lib = await pdfStudio.ensurePdfJs();
        if (docB) { try { await docB.destroy(); } catch (_) {} docB = null; }
        const u8 = new Uint8Array(await file.arrayBuffer());
        docB = await lib.getDocument({ data: u8 }).promise;
        docBName = file.name || 'compare.pdf';
        pageIdx = Math.min(pageIdx, Math.max(0, docB.numPages - 1));
        await renderCurrent();
      },
      setMode(m) { mode = m === 'text' ? 'text' : 'visual'; renderCurrent(); },
      setDiffOverlay(v) { showDiffOverlay = !!v; renderCurrent(); },
      step(delta) {
        const maxP = Math.max(pdfStudio.pages.length, docB ? docB.numPages : 0);
        if (!maxP) return;
        pageIdx = Math.max(0, Math.min(maxP - 1, pageIdx + delta));
        renderCurrent();
      }
    };
  }

  /* =========================================================================
   *  4. In-Document PDF Search Controller
   * ========================================================================= */
  function createSearchController(pdfStudio, opts = {}) {
    let hits = [];
    let curHitIdx = -1;
    let timer = 0;

    const getEls = () => ({
      bar: document.getElementById('pdf-search-bar'),
      inp: document.getElementById('pdf-search-inp'),
      lbl: document.getElementById('pdf-search-lbl')
    });

    const updateLbl = () => {
      const { lbl } = getEls();
      const t = opts.t || ((k) => k);
      if (!lbl) return;
      if (!hits.length) lbl.textContent = (getEls().inp?.value.trim() ? t('search_no_hit') : '');
      else lbl.textContent = `${curHitIdx + 1} / ${hits.length} (P${hits[curHitIdx].pageIdx + 1})`;
    };

    const run = async () => {
      const { inp } = getEls();
      const q = inp ? inp.value.trim() : '';
      if (!q) { hits = []; curHitIdx = -1; updateLbl(); return; }
      hits = await pdfStudio.searchText(q);
      curHitIdx = hits.length ? 0 : -1;
      updateLbl();
      if (hits.length) pdfStudio.jumpToPage(hits[0].pageIdx + 1);
    };

    return {
      open() {
        const { bar, inp } = getEls();
        if (!bar) return;
        bar.classList.add('open');
        if (inp) { inp.focus(); inp.select(); }
      },
      close() {
        const { bar } = getEls();
        if (bar) bar.classList.remove('open');
      },
      onInput() {
        clearTimeout(timer);
        timer = setTimeout(run, 180);
      },
      step(delta) {
        if (!hits.length) { run(); return; }
        curHitIdx = (curHitIdx + delta + hits.length) % hits.length;
        updateLbl();
        pdfStudio.jumpToPage(hits[curHitIdx].pageIdx + 1);
      },
      isOpen() {
        const { bar } = getEls();
        return !!(bar && bar.classList.contains('open'));
      }
    };
  }

  global.InksheetTools = {
    RedactionController,
    createOrganizerController,
    createCompareController,
    createSearchController
  };
})(typeof window !== 'undefined' ? window : globalThis);
