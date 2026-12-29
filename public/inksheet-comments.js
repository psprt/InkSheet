/**
 * InkSheet — Review & Comment Annotations Engine (PDF & Image)
 * - Numbered teardrop/badge review pins with 4 semantic tags (note / issue / suggest / ok)
 * - Pointer drag repositioning, place-mode clicking, non-blocking passthrough while drawing
 * - Threaded replies, reviewer name, resolved/reopen state, Markdown report export
 * - High-DPI canvas/PDF pin rendering and CJK-safe A4 review summary pages on PDF export
 *
 * SPDX-License-Identifier: GPL-3.0-or-later
 */
(function (global) {
  'use strict';

  const TAGS = {
    note: { key: 'note', color: '#F59E0B', bg: '#FEF3C7', fg: '#92400E', labelZh: '批注', labelEn: 'Note' },
    issue: { key: 'issue', color: '#EF4444', bg: '#FEE2E2', fg: '#991B1B', labelZh: '问题', labelEn: 'Issue' },
    suggest: { key: 'suggest', color: '#0284C7', bg: '#E0F2FE', fg: '#075985', labelZh: '建议', labelEn: 'Suggest' },
    ok: { key: 'ok', color: '#10B981', bg: '#D1FAE5', fg: '#065F46', labelZh: '已确认', labelEn: 'Approved' }
  };

  function uid() {
    return 'c_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
  }

  function getTagMeta(tag) {
    return TAGS[tag] || TAGS.note;
  }

  function tagLabel(tag, t) {
    const meta = getTagMeta(tag);
    if (typeof t === 'function') {
      const k = 'cm_tag_' + meta.key;
      const v = t(k);
      if (v && v !== k) return v;
    }
    const lang = (document.documentElement.getAttribute('data-lang') || 'zh') === 'en' ? 'en' : 'zh';
    return lang === 'en' ? meta.labelEn : meta.labelZh;
  }

  function clamp01(v, min = 0.02, max = 0.98) {
    return Math.max(min, Math.min(max, Number(v) || 0));
  }

  function formatTime(ts) {
    try {
      const d = new Date(ts || Date.now());
      const pad = (n) => String(n).padStart(2, '0');
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    } catch (_) {
      return '';
    }
  }

  function createComment(x, y, opts = {}) {
    const meta = getTagMeta(opts.tag || 'note');
    const now = Date.now();
    return {
      id: uid(),
      x: clamp01(x),
      y: clamp01(y),
      tag: meta.key,
      color: meta.color,
      author: String(opts.author || '').trim(),
      text: String(opts.text || '').trim(),
      resolved: !!opts.resolved,
      createdAt: now,
      updatedAt: now,
      replies: []
    };
  }

  function cloneComments(list) {
    if (!Array.isArray(list) || !list.length) return [];
    return JSON.parse(JSON.stringify(list));
  }

  function remapComments(list, fnX, fnY) {
    if (!Array.isArray(list) || !list.length) return [];
    return list.map((c) => {
      const copy = JSON.parse(JSON.stringify(c));
      copy.x = clamp01(fnX(Number(c.x) || 0.5), 0.015, 0.985);
      copy.y = clamp01(fnY(Number(c.y) || 0.5), 0.015, 0.985);
      return copy;
    });
  }

  /**
   * Render / update interactive `.comment-layer` over a page slot or image wrapper.
   */
  function renderPinLayer(containerEl, comments, opts = {}) {
    if (!containerEl) return;
    const list = Array.isArray(comments) ? comments : [];
    const hidden = !!opts.hidden;
    const placeMode = !!opts.placeMode;
    const interactivePins = opts.interactivePins !== false;
    const activeId = opts.activeId || null;

    let layer = containerEl.querySelector(':scope > .comment-layer');
    if (!list.length && !placeMode) {
      if (layer) layer.remove();
      return;
    }
    if (!layer) {
      layer = document.createElement('div');
      layer.className = 'comment-layer';
      containerEl.appendChild(layer);
    }

    layer.classList.toggle('place-mode', placeMode);
    layer.classList.toggle('pins-hidden', hidden);
    layer.classList.toggle('pins-passive', !interactivePins && !placeMode);

    // Bind place-mode click once
    if (!layer._placeBound) {
      layer._placeBound = true;
      layer.addEventListener('pointerdown', (e) => {
        if (!layer._opts || !layer._opts.placeMode) return;
        if (e.target.closest('.comment-pin')) return;
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        const r = layer.getBoundingClientRect();
        if (!r.width || !r.height) return;
        const nx = clamp01((e.clientX - r.left) / r.width);
        const ny = clamp01((e.clientY - r.top) / r.height);
        if (typeof layer._opts.onPlace === 'function') {
          layer._opts.onPlace(nx, ny, e);
        }
      });
    }
    layer._opts = opts;

    // Clear & re-render pins cleanly
    layer.innerHTML = '';
    if (hidden) return;

    list.forEach((c, idx) => {
      const meta = getTagMeta(c.tag);
      const pin = document.createElement('button');
      pin.type = 'button';
      pin.className = 'comment-pin';
      if (c.resolved) pin.classList.add('is-resolved');
      if (activeId && c.id === activeId) pin.classList.add('is-active');
      pin.dataset.cid = c.id;
      pin.style.left = `${(Number(c.x) * 100).toFixed(3)}%`;
      pin.style.top = `${(Number(c.y) * 100).toFixed(3)}%`;
      pin.style.setProperty('--pin-color', c.resolved ? '#64748B' : (c.color || meta.color));
      pin.textContent = c.resolved ? '✓' : String(idx + 1);
      const preview = c.text ? c.text.slice(0, 60) : tagLabel(c.tag, opts.t);
      pin.title = `#${idx + 1} · ${c.author ? c.author + ': ' : ''}${preview}`;

      let drag = null;
      pin.addEventListener('pointerdown', (e) => {
        if (!interactivePins && !placeMode) return;
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        e.stopPropagation();
        const rect = layer.getBoundingClientRect();
        drag = {
          pid: e.pointerId,
          sx: e.clientX,
          sy: e.clientY,
          rect,
          startX: Number(c.x),
          startY: Number(c.y),
          moved: false
        };
        try { pin.setPointerCapture(e.pointerId); } catch (_) {}
      });
      pin.addEventListener('pointermove', (e) => {
        if (!drag || e.pointerId !== drag.pid) return;
        const dx = e.clientX - drag.sx;
        const dy = e.clientY - drag.sy;
        if (!drag.moved && Math.hypot(dx, dy) > 5) drag.moved = true;
        if (drag.moved && drag.rect.width > 0 && drag.rect.height > 0) {
          e.preventDefault();
          const nx = clamp01(drag.startX + dx / drag.rect.width);
          const ny = clamp01(drag.startY + dy / drag.rect.height);
          pin.style.left = `${(nx * 100).toFixed(3)}%`;
          pin.style.top = `${(ny * 100).toFixed(3)}%`;
          drag.lastX = nx;
          drag.lastY = ny;
        }
      });
      const finish = (e) => {
        if (!drag || (e && e.pointerId !== drag.pid)) return;
        const d = drag;
        drag = null;
        try { if (e && pin.hasPointerCapture && pin.hasPointerCapture(e.pointerId)) pin.releasePointerCapture(e.pointerId); } catch (_) {}
        if (d.moved && typeof d.lastX === 'number' && typeof d.lastY === 'number') {
          if (typeof opts.onMove === 'function') opts.onMove(c, d.lastX, d.lastY);
        } else if (typeof opts.onSelect === 'function') {
          opts.onSelect(c, pin, idx);
        }
      };
      pin.addEventListener('pointerup', finish);
      pin.addEventListener('pointercancel', finish);
      pin.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
      });

      layer.appendChild(pin);
    });
  }

  function pulsePin(containerEl, commentId) {
    if (!containerEl || !commentId) return;
    const pin = containerEl.querySelector(`.comment-pin[data-cid="${CSS.escape ? CSS.escape(commentId) : commentId}"]`);
    if (!pin) return;
    pin.classList.remove('is-pulse');
    void pin.offsetWidth;
    pin.classList.add('is-pulse');
    setTimeout(() => pin.classList.remove('is-pulse'), 1100);
  }

  function drawPinsOnCanvas(ctx, comments, w, h) {
    if (!ctx || !Array.isArray(comments) || !comments.length) return;
    const r = Math.max(9, Math.min(20, Math.round(Math.min(w, h) * 0.0145)));
    ctx.save();
    comments.forEach((c, idx) => {
      const meta = getTagMeta(c.tag);
      const px = clamp01(c.x, 0.015, 0.985) * w;
      const py = clamp01(c.y, 0.015, 0.985) * h;
      const fill = c.resolved ? '#64748B' : (c.color || meta.color);

      ctx.save();
      ctx.shadowColor = 'rgba(0,0,0,0.28)';
      ctx.shadowBlur = Math.max(3, r * 0.35);
      ctx.shadowOffsetY = Math.max(1, r * 0.14);
      ctx.beginPath();
      ctx.arc(px, py, r, 0, Math.PI * 2);
      ctx.fillStyle = fill;
      ctx.fill();
      ctx.restore();

      ctx.beginPath();
      ctx.arc(px, py, r, 0, Math.PI * 2);
      ctx.lineWidth = Math.max(1.5, r * 0.15);
      ctx.strokeStyle = '#FFFFFF';
      ctx.stroke();

      ctx.font = `700 ${Math.round(r * 1.05)}px -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif`;
      ctx.fillStyle = '#FFFFFF';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(c.resolved ? '✓' : String(idx + 1), px, py + 0.5);
    });
    ctx.restore();
  }

  function formatMarkdownReport(docName, groups, t) {
    const lang = (document.documentElement.getAttribute('data-lang') || 'zh') === 'en' ? 'en' : 'zh';
    const tr = (k, fb) => (typeof t === 'function' ? t(k) : fb);
    const lines = [];
    lines.push(`# ${tr('cm_report_title', lang === 'en' ? 'Review Summary' : '审阅批注清单')} — ${docName || 'Document'}`);
    lines.push('');
    let total = 0, resolvedCount = 0;
    for (const g of groups || []) {
      const list = g.comments || [];
      if (!list.length) continue;
      lines.push(`## ${g.label}`);
      lines.push('');
      list.forEach((c, idx) => {
        total++;
        if (c.resolved) resolvedCount++;
        const mark = c.resolved ? 'x' : ' ';
        const tagTxt = tagLabel(c.tag, t);
        const author = c.author ? ` · ${c.author}` : '';
        const time = c.createdAt ? ` · ${formatTime(c.createdAt)}` : '';
        lines.push(`- [${mark}] **#${idx + 1} [${tagTxt}]**${author}${time}`);
        if (c.text) {
          c.text.split('\n').forEach((ln) => lines.push(`  ${ln}`));
        }
        if (Array.isArray(c.replies) && c.replies.length) {
          c.replies.forEach((rep) => {
            const ra = rep.author ? `**${rep.author}**: ` : '';
            const rt = rep.createdAt ? ` (${formatTime(rep.createdAt)})` : '';
            lines.push(`  - ${ra}${rep.text || ''}${rt}`);
          });
        }
      });
      lines.push('');
    }
    const statLine = lang === 'en'
      ? `> Total: ${total} · Resolved: ${resolvedCount} · Open: ${total - resolvedCount}`
      : `> 共 ${total} 条批注 · 已解决 ${resolvedCount} 条 · 待处理 ${total - resolvedCount} 条`;
    lines.splice(2, 0, statLine, '');
    return lines.join('\n').trim() + '\n';
  }

  function wrapCanvasText(ctx, text, maxW) {
    const out = [];
    const paras = String(text || '').split('\n');
    for (const para of paras) {
      if (!para) { out.push(''); continue; }
      let line = '';
      for (const ch of para) {
        const cand = line + ch;
        if (ctx.measureText(cand).width > maxW && line) {
          out.push(line);
          line = ch;
        } else {
          line = cand;
        }
      }
      if (line) out.push(line);
    }
    return out;
  }

  /**
   * Append crisp CJK-safe A4 review summary page(s) to an exported pdf-lib PDFDocument.
   */
  async function appendPdfReviewSummaryPages(outDoc, docName, pages, t) {
    const groups = [];
    let total = 0;
    let resolvedCount = 0;
    (pages || []).forEach((p, idx) => {
      const list = Array.isArray(p.comments) ? p.comments : [];
      if (!list.length) return;
      total += list.length;
      resolvedCount += list.filter((c) => c.resolved).length;
      groups.push({ label: `Page ${idx + 1}`, pageNum: idx + 1, comments: list });
    });
    if (!total) return 0;

    // A4 at 2x DPI (595.28 x 841.89 pt => 1190 x 1684 px)
    const PW = 1190, PH = 1684;
    const ML = 76, MR = 76, MT = 84, MB = 76;
    const CW = PW - ML - MR;
    const FONT_SANS = '-apple-system,BlinkMacSystemFont,"SF Pro Display","PingFang SC","Noto Sans SC","Microsoft YaHei",sans-serif';

    const makeCanvas = () => {
      const c = document.createElement('canvas');
      c.width = PW; c.height = PH;
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, PW, PH);
      return { c, ctx };
    };

    const lang = (document.documentElement.getAttribute('data-lang') || 'zh') === 'en' ? 'en' : 'zh';
    const titleStr = (typeof t === 'function' ? t('cm_report_title') : '') || (lang === 'en' ? 'Review Summary' : '审阅批注清单');
    const summaryPages = [];
    let cur = makeCanvas();
    let y = MT;

    const flushPage = async () => {
      const blob = await new Promise((res) => cur.c.toBlob(res, 'image/png'));
      const bytes = new Uint8Array(await blob.arrayBuffer());
      cur.c.width = 0; cur.c.height = 0;
      const img = await outDoc.embedPng(bytes);
      const pg = outDoc.addPage([595.28, 841.89]);
      pg.drawImage(img, { x: 0, y: 0, width: 595.28, height: 841.89 });
      summaryPages.push(pg);
    };

    const newPage = async () => {
      await flushPage();
      cur = makeCanvas();
      y = MT;
    };

    // Title block
    cur.ctx.fillStyle = '#0F172A';
    cur.ctx.font = `700 40px ${FONT_SANS}`;
    cur.ctx.textBaseline = 'top';
    cur.ctx.fillText(titleStr, ML, y);
    y += 52;
    cur.ctx.fillStyle = '#475569';
    cur.ctx.font = `500 22px ${FONT_SANS}`;
    const metaStr = lang === 'en'
      ? `${docName || 'Document'}  ·  ${total} comments  ·  ${resolvedCount} resolved  ·  ${total - resolvedCount} open`
      : `${docName || 'Document'}  ·  共 ${total} 条批注  ·  已解决 ${resolvedCount}  ·  待处理 ${total - resolvedCount}`;
    cur.ctx.fillText(metaStr, ML, y);
    y += 38;
    cur.ctx.strokeStyle = '#CBD5E1';
    cur.ctx.lineWidth = 2;
    cur.ctx.beginPath();
    cur.ctx.moveTo(ML, y);
    cur.ctx.lineTo(PW - MR, y);
    cur.ctx.stroke();
    y += 28;

    for (const g of groups) {
      if (y + 96 > PH - MB) await newPage();
      const hdr = lang === 'en' ? `Page ${g.pageNum} (${g.comments.length})` : `第 ${g.pageNum} 页（${g.comments.length} 条）`;
      cur.ctx.fillStyle = '#0284C7';
      cur.ctx.font = `700 24px ${FONT_SANS}`;
      cur.ctx.fillText(hdr, ML, y);
      y += 40;

      for (let idx = 0; idx < g.comments.length; idx++) {
        const cm = g.comments[idx];
        const meta = getTagMeta(cm.tag);
        const bodyFont = `400 21px ${FONT_SANS}`;
        cur.ctx.font = bodyFont;
        const bodyLines = wrapCanvasText(cur.ctx, cm.text || (lang === 'en' ? '(No text)' : '（无内容）'), CW - 76);
        const repLines = [];
        if (Array.isArray(cm.replies)) {
          cur.ctx.font = `400 18.5px ${FONT_SANS}`;
          cm.replies.forEach((rep) => {
            const prefix = rep.author ? `${rep.author}: ` : '↳ ';
            wrapCanvasText(cur.ctx, prefix + (rep.text || ''), CW - 104).forEach((ln) => repLines.push(ln));
          });
        }
        const cardH = 44 + bodyLines.length * 30 + (repLines.length ? 16 + repLines.length * 26 : 0) + 22;
        if (y + cardH > PH - MB) await newPage();

        // Card container
        cur.ctx.fillStyle = cm.resolved ? '#F8FAFC' : '#FFFFFF';
        cur.ctx.strokeStyle = cm.resolved ? '#CBD5E1' : '#E2E8F0';
        cur.ctx.lineWidth = 1.6;
        cur.ctx.beginPath();
        cur.ctx.roundRect(ML, y, CW, cardH, 12);
        cur.ctx.fill();
        cur.ctx.stroke();

        // Number badge
        const badgeColor = cm.resolved ? '#64748B' : (cm.color || meta.color);
        cur.ctx.fillStyle = badgeColor;
        cur.ctx.beginPath();
        cur.ctx.arc(ML + 28, y + 28, 15, 0, Math.PI * 2);
        cur.ctx.fill();
        cur.ctx.fillStyle = '#FFFFFF';
        cur.ctx.font = `700 16px ${FONT_SANS}`;
        cur.ctx.textAlign = 'center';
        cur.ctx.textBaseline = 'middle';
        cur.ctx.fillText(cm.resolved ? '✓' : String(idx + 1), ML + 28, y + 28.5);
        cur.ctx.textAlign = 'left';
        cur.ctx.textBaseline = 'top';

        // Meta line
        const statusTxt = cm.resolved ? (lang === 'en' ? 'Resolved' : '已解决') : (lang === 'en' ? 'Open' : '待处理');
        const headLine = `[${tagLabel(cm.tag, t)}] · ${statusTxt}${cm.author ? ' · ' + cm.author : ''}${cm.createdAt ? ' · ' + formatTime(cm.createdAt) : ''}`;
        cur.ctx.fillStyle = cm.resolved ? '#64748B' : '#334155';
        cur.ctx.font = `600 19px ${FONT_SANS}`;
        cur.ctx.fillText(headLine, ML + 56, y + 17);

        let ty = y + 48;
        cur.ctx.fillStyle = cm.resolved ? '#64748B' : '#0F172A';
        cur.ctx.font = bodyFont;
        for (const ln of bodyLines) {
          cur.ctx.fillText(ln, ML + 56, ty);
          ty += 30;
        }
        if (repLines.length) {
          ty += 8;
          cur.ctx.strokeStyle = '#E2E8F0';
          cur.ctx.lineWidth = 2;
          cur.ctx.beginPath();
          cur.ctx.moveTo(ML + 62, ty);
          cur.ctx.lineTo(ML + 62, ty + repLines.length * 26 - 4);
          cur.ctx.stroke();
          cur.ctx.fillStyle = '#475569';
          cur.ctx.font = `400 18.5px ${FONT_SANS}`;
          for (const ln of repLines) {
            cur.ctx.fillText(ln, ML + 78, ty);
            ty += 26;
          }
        }
        y += cardH + 14;
      }
      y += 12;
    }

    await flushPage();
    return summaryPages.length;
  }

  global.InksheetComments = {
    TAGS,
    uid,
    getTagMeta,
    tagLabel,
    formatTime,
    createComment,
    cloneComments,
    remapComments,
    renderPinLayer,
    pulsePin,
    drawPinsOnCanvas,
    formatMarkdownReport,
    appendPdfReviewSummaryPages
  };
})(typeof window !== 'undefined' ? window : globalThis);
