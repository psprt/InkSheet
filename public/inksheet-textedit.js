/**
 * InkSheet — In-Place PDF Paragraph Text Editor (LumosPDF-inspired)
 * - Extracts native PDF text lines and groups them into editable paragraphs
 * - Auto-samples perimeter background color & interior ink color from rendered canvas
 * - Seamless live <textarea> overlay matching font size, family, weight, style & colors
 * - Reflowed high-DPI canvas rendering for crisp CJK/Latin PDF export (untouched pages stay vector)
 *
 * SPDX-License-Identifier: GPL-3.0-or-later
 */
(function (global) {
  'use strict';

  function uid() {
    return 'te_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
  }

  function clamp01(v) {
    return Math.max(0, Math.min(1, Number(v) || 0));
  }

  function rgbToHex(r, g, b) {
    const h = (n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
    return ('#' + h(r) + h(g) + h(b)).toUpperCase();
  }

  function lumOf(r, g, b) {
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }

  function median(arr) {
    if (!arr.length) return 255;
    const s = arr.slice().sort((a, b) => a - b);
    const m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) * 0.5;
  }

  function fontStack(family) {
    if (family === 'serif') return 'Georgia,"Times New Roman","Songti SC","Noto Serif SC",serif';
    if (family === 'mono') return 'ui-monospace,"SF Mono",Menlo,Consolas,monospace';
    return '-apple-system,BlinkMacSystemFont,"SF Pro Display","PingFang SC","Noto Sans SC","Microsoft YaHei",sans-serif';
  }

  function detectStyle(item, styles) {
    const rawName = String(item.fontName || '');
    const st = (styles && styles[rawName]) || {};
    const hint = (rawName + ' ' + String(st.fontFamily || '')).toLowerCase();
    const bold = /bold|black|heavy|semibold|demi|medi/.test(hint);
    const italic = /italic|oblique/.test(hint);
    let family = 'sans';
    if (/mono|courier|consolas|menlo|code/.test(hint)) family = 'mono';
    else if (/serif|times|roman|georgia|garamond|cambria|song|mincho|ming/.test(hint)) family = 'serif';
    return { bold, italic, family };
  }

  /**
   * Transform a PDF textContent item into normalized display space [0..1] (top-left origin).
   */
  function extractEditableParagraphs(pdfPage, textContent, pageRotation = 0) {
    const effRot = ((pdfPage.rotate || 0) + (pageRotation || 0)) % 360;
    const vp = pdfPage.getViewport({ scale: 1, rotation: effRot });
    const dispW = Math.max(1, vp.width);
    const dispH = Math.max(1, vp.height);
    const styles = textContent.styles || {};

    const items = [];
    for (const it of (textContent.items || [])) {
      const str = String(it.str || '');
      if (!str.trim()) continue;
      // Convert item baseline origin from PDF space to display viewport space
      const tx = global.pdfjsLib && global.pdfjsLib.Util
        ? global.pdfjsLib.Util.transform(vp.transform, it.transform)
        : multiply2d(vp.transform, it.transform);
      const fontSizePt = Math.max(6, Math.min(96, Math.hypot(it.transform[0] || 0, it.transform[1] || 0) || Math.abs(it.height) || 11));
      const x = tx[4];
      const baselineY = tx[5];
      const h = Math.max(fontSizePt, Math.abs(it.height) || fontSizePt);
      const y = baselineY - h * 0.85;
      const w = Math.max(fontSizePt * 0.4, Math.abs(it.width) || fontSizePt * str.length * 0.55);
      const st = detectStyle(it, styles);
      items.push({ str, x, y, w, h, baselineY, fontSizePt, ...st });
    }
    if (!items.length) return [];

    // Group into horizontal lines
    items.sort((a, b) => a.baselineY - b.baselineY || a.x - b.x);
    const lines = [];
    for (const it of items) {
      let line = null;
      for (let i = lines.length - 1; i >= Math.max(0, lines.length - 6); i--) {
        const cand = lines[i];
        const tol = Math.max(4, Math.min(cand.fontSizePt, it.fontSizePt) * 0.52);
        if (Math.abs(cand.baselineY - it.baselineY) <= tol) { line = cand; break; }
      }
      if (!line) {
        line = { items: [it], baselineY: it.baselineY, fontSizePt: it.fontSizePt, x1: it.x, x2: it.x + it.w, y1: it.y, y2: it.y + it.h };
        lines.push(line);
      } else {
        line.items.push(it);
        line.x1 = Math.min(line.x1, it.x);
        line.x2 = Math.max(line.x2, it.x + it.w);
        line.y1 = Math.min(line.y1, it.y);
        line.y2 = Math.max(line.y2, it.y + it.h);
        line.fontSizePt = Math.max(line.fontSizePt, it.fontSizePt);
      }
    }

    // Build line strings preserving sensible spacing between PDF text chunks
    const builtLines = lines.map((ln) => {
      ln.items.sort((a, b) => a.x - b.x);
      let text = '';
      let prevEnd = null;
      for (const it of ln.items) {
        if (prevEnd !== null && (it.x - prevEnd) > Math.max(2, it.fontSizePt * 0.2)) {
          if (!text.endsWith(' ') && !it.str.startsWith(' ')) text += ' ';
        }
        text += it.str;
        prevEnd = it.x + it.w;
      }
      const lead = ln.items[0];
      return {
        text: text.trimEnd(),
        x1: ln.x1, x2: ln.x2, y1: ln.y1, y2: ln.y2,
        fontSizePt: ln.fontSizePt,
        bold: lead.bold,
        italic: lead.italic,
        family: lead.family
      };
    }).filter((l) => l.text.trim().length > 0);

    // Group adjacent lines into editable paragraphs
    const paras = [];
    for (const ln of builtLines) {
      const prev = paras[paras.length - 1];
      if (prev) {
        const vGap = ln.y1 - prev.y2;
        const sizeRatio = ln.fontSizePt / Math.max(1, prev.fontSizePt);
        const hOverlap = Math.min(prev.x2, ln.x2) - Math.max(prev.x1, ln.x1);
        const minW = Math.min(prev.x2 - prev.x1, ln.x2 - ln.x1);
        const alignLeft = Math.abs(ln.x1 - prev.x1) <= prev.fontSizePt * 2.4;
        const sameBand = hOverlap >= Math.max(8, minW * 0.25) || alignLeft;
        const maxGap = Math.max(prev.fontSizePt, ln.fontSizePt) * 0.95;
        if (vGap >= -prev.fontSizePt * 0.4 && vGap <= maxGap && sizeRatio >= 0.78 && sizeRatio <= 1.28 && sameBand) {
          prev.lines.push(ln.text);
          prev.x1 = Math.min(prev.x1, ln.x1);
          prev.x2 = Math.max(prev.x2, ln.x2);
          prev.y1 = Math.min(prev.y1, ln.y1);
          prev.y2 = Math.max(prev.y2, ln.y2);
          continue;
        }
      }
      paras.push({
        lines: [ln.text],
        x1: ln.x1, x2: ln.x2, y1: ln.y1, y2: ln.y2,
        fontSizePt: ln.fontSizePt,
        bold: ln.bold,
        italic: ln.italic,
        family: ln.family
      });
    }

    return paras.map((p, idx) => {
      const padX = Math.max(2, p.fontSizePt * 0.14);
      const padY = Math.max(1.5, p.fontSizePt * 0.12);
      const x = clamp01((p.x1 - padX) / dispW);
      const y = clamp01((p.y1 - padY) / dispH);
      const w = Math.max(0.03, Math.min(1 - x, (p.x2 - p.x1 + padX * 2) / dispW));
      const h = Math.max(0.02, Math.min(1 - y, (p.y2 - p.y1 + padY * 2) / dispH));
      return {
        id: `p_${idx}_${Math.round(x * 1000)}_${Math.round(y * 1000)}`,
        origBox: { x, y, w, h },
        text: p.lines.join('\n'),
        fontSizePt: Number(p.fontSizePt.toFixed(1)),
        bold: !!p.bold,
        italic: !!p.italic,
        family: p.family || 'sans'
      };
    });
  }

  function multiply2d(m1, m2) {
    return [
      m1[0] * m2[0] + m1[2] * m2[1],
      m1[1] * m2[0] + m1[3] * m2[1],
      m1[0] * m2[2] + m1[2] * m2[3],
      m1[1] * m2[2] + m1[3] * m2[3],
      m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
      m1[1] * m2[4] + m1[3] * m2[5] + m1[5]
    ];
  }

  /**
   * Sample perimeter background color and interior ink color directly from the rendered PDF canvas.
   */
  function sampleBlockColors(pdfCanvas, box) {
    const fallback = { bgColor: '#FFFFFF', color: '#111827' };
    if (!pdfCanvas || !pdfCanvas.width || !pdfCanvas.height) return fallback;
    try {
      const ctx = pdfCanvas.getContext('2d', { willReadFrequently: true });
      const W = pdfCanvas.width, H = pdfCanvas.height;
      const x1 = Math.max(0, Math.floor(box.x * W));
      const y1 = Math.max(0, Math.floor(box.y * H));
      const x2 = Math.min(W - 1, Math.ceil((box.x + box.w) * W));
      const y2 = Math.min(H - 1, Math.ceil((box.y + box.h) * H));

      // Perimeter ring just outside box (3px out)
      const bgR = [], bgG = [], bgB = [];
      const pad = Math.max(2, Math.round(Math.min(W, H) * 0.004));
      const samplePt = (px, py) => {
        if (px < 0 || py < 0 || px >= W || py >= H) return;
        const d = ctx.getImageData(px, py, 1, 1).data;
        if (d[3] > 20) { bgR.push(d[0]); bgG.push(d[1]); bgB.push(d[2]); }
      };
      for (let i = 0; i <= 10; i++) {
        const fx = x1 + ((x2 - x1) * i) / 10;
        const fy = y1 + ((y2 - y1) * i) / 10;
        samplePt(Math.round(fx), Math.max(0, y1 - pad));
        samplePt(Math.round(fx), Math.min(H - 1, y2 + pad));
        samplePt(Math.max(0, x1 - pad), Math.round(fy));
        samplePt(Math.min(W - 1, x2 + pad), Math.round(fy));
      }
      const mr = median(bgR), mg = median(bgG), mb = median(bgB);
      const bgLum = lumOf(mr, mg, mb);
      const bgColor = rgbToHex(mr, mg, mb);

      // Sample interior grid to find ink color with maximum luminance contrast against bgColor
      let bestDist = 0, bestRgb = null;
      const rw = Math.max(1, x2 - x1), rh = Math.max(1, y2 - y1);
      const patch = ctx.getImageData(x1, y1, rw, rh).data;
      const step = Math.max(1, Math.floor((rw * rh) / 900));
      for (let p = 0; p < rw * rh; p += step) {
        const k = p * 4;
        if (patch[k + 3] < 128) continue;
        const dist = Math.abs(lumOf(patch[k], patch[k + 1], patch[k + 2]) - bgLum);
        if (dist > bestDist) {
          bestDist = dist;
          bestRgb = [patch[k], patch[k + 1], patch[k + 2]];
        }
      }
      const color = (bestRgb && bestDist > 42)
        ? rgbToHex(bestRgb[0], bestRgb[1], bestRgb[2])
        : (bgLum < 128 ? '#F8FAFC' : '#111827');
      return { bgColor, color };
    } catch (_) {
      return fallback;
    }
  }

  function wrapLines(ctx, text, maxW) {
    const out = [];
    for (const para of String(text || '').replace(/\r/g, '').split('\n')) {
      if (!para) { out.push(''); continue; }
      const tokens = para.split(/(\s+)/);
      let line = '';
      for (const tok of tokens) {
        if (!tok) continue;
        if (ctx.measureText(line + tok).width <= maxW || !line) {
          if (ctx.measureText(tok).width > maxW && !line) {
            // Hard wrap long CJK / unbroken strings char-by-char
            for (const ch of tok) {
              if (ctx.measureText(line + ch).width > maxW && line) { out.push(line); line = ch; }
              else line += ch;
            }
          } else {
            line += tok;
          }
        } else {
          out.push(line.trimEnd());
          if (ctx.measureText(tok).width > maxW) {
            line = '';
            for (const ch of tok.trimStart()) {
              if (ctx.measureText(line + ch).width > maxW && line) { out.push(line); line = ch; }
              else line += ch;
            }
          } else {
            line = tok.trimStart();
          }
        }
      }
      if (line.length) out.push(line.trimEnd());
    }
    return out;
  }

  /**
   * Render edited paragraph text into a crisp high-DPI canvas for PDF export embedding.
   */
  function renderEditTextToCanvas(edit, dispW, dispH, scale = 3) {
    const c = document.createElement('canvas');
    const ctx = c.getContext('2d');
    const box = edit.box || edit.origBox;
    const fpx = Math.max(8, (Number(edit.fontSizePt) || 12) * scale);
    const lineH = fpx * 1.32;
    const weight = edit.bold ? '700' : '400';
    const style = edit.italic ? 'italic' : 'normal';
    const font = `${style} ${weight} ${fpx}px ${fontStack(edit.family)}`;
    ctx.font = font;

    const padPx = Math.max(4, Math.round(2.5 * scale));
    const targetW = Math.max(24, Math.round(box.w * dispW * scale));
    const lines = wrapLines(ctx, edit.text || '', Math.max(12, targetW - padPx * 2));
    const minH = Math.max(lineH + padPx * 2, Math.round(box.h * dispH * scale));
    const neededH = Math.max(minH, Math.ceil(lines.length * lineH + padPx * 2));

    c.width = targetW;
    c.height = neededH;
    ctx.fillStyle = edit.bgColor || '#FFFFFF';
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.font = font;
    ctx.textBaseline = 'top';
    ctx.fillStyle = edit.color || '#111827';
    lines.forEach((ln, i) => {
      ctx.fillText(ln, padPx, padPx + i * lineH);
    });
    return c;
  }

  function remapBox(box, fnX, fnY) {
    const x1 = clamp01(fnX(box.x));
    const y1 = clamp01(fnY(box.y));
    const x2 = clamp01(fnX(box.x + box.w));
    const y2 = clamp01(fnY(box.y + box.h));
    return {
      x: Math.min(x1, x2),
      y: Math.min(y1, y2),
      w: Math.max(0.02, Math.abs(x2 - x1)),
      h: Math.max(0.015, Math.abs(y2 - y1))
    };
  }

  function rotateBoxCW(box, steps = 1) {
    let { x, y, w, h } = box;
    const n = ((steps % 4) + 4) % 4;
    for (let i = 0; i < n; i++) {
      const nx = 1 - (y + h);
      const ny = x;
      const nw = h;
      const nh = w;
      x = nx; y = ny; w = nw; h = nh;
    }
    return { x: clamp01(x), y: clamp01(y), w: Math.max(0.02, Math.min(1, w)), h: Math.max(0.015, Math.min(1, h)) };
  }

  function remapTextEdits(list, fnX, fnY, scaleW = 1) {
    if (!Array.isArray(list) || !list.length) return [];
    return list.map((ed) => {
      const copy = JSON.parse(JSON.stringify(ed));
      copy.origBox = remapBox(copy.origBox, fnX, fnY);
      copy.box = remapBox(copy.box || copy.origBox, fnX, fnY);
      if (typeof copy.fontSizePt === 'number') copy.fontSizePt = Math.max(6, Math.min(96, copy.fontSizePt * scaleW));
      return copy;
    });
  }

  function rotateTextEditsCW(list, steps = 1) {
    if (!Array.isArray(list) || !list.length) return [];
    return list.map((ed) => {
      const copy = JSON.parse(JSON.stringify(ed));
      copy.origBox = rotateBoxCW(copy.origBox, steps);
      copy.box = rotateBoxCW(copy.box || copy.origBox, steps);
      return copy;
    });
  }

  /**
   * Render committed textEdits and (when editMode) clickable native paragraph overlays inside a `.pdf-page-slot`.
   */
  function renderPageLayer(slotEl, page, opts = {}) {
    if (!slotEl || !page) return;
    const edits = Array.isArray(page.textEdits) ? page.textEdits : [];
    const editMode = !!opts.editMode;
    const paras = Array.isArray(opts.paragraphs) ? opts.paragraphs : [];
    const zoom = Number(opts.zoom) || 1;
    const activeId = opts.activeEditId || null;

    let layer = slotEl.querySelector(':scope > .textedit-layer');
    if (!edits.length && !editMode) {
      if (layer) layer.remove();
      return;
    }
    if (!layer) {
      layer = document.createElement('div');
      layer.className = 'textedit-layer';
      slotEl.appendChild(layer);
    }
    layer.classList.toggle('is-editing', editMode);
    layer.innerHTML = '';

    const editedOrigIds = new Set(edits.map((e) => e.origId).filter(Boolean));

    // 1. Always render committed edits (opaque bg patch over origBox + styled text over box)
    for (const ed of edits) {
      const patch = document.createElement('div');
      patch.className = 'te-cover-patch';
      patch.style.left = `calc(${(ed.origBox.x * 100).toFixed(3)}% - 2px)`;
      patch.style.top = `calc(${(ed.origBox.y * 100).toFixed(3)}% - 1px)`;
      patch.style.width = `calc(${(ed.origBox.w * 100).toFixed(3)}% + 4px)`;
      patch.style.height = `calc(${(ed.origBox.h * 100).toFixed(3)}% + 2px)`;
      patch.style.background = ed.bgColor || '#FFFFFF';
      layer.appendChild(patch);

      if (activeId === ed.id) continue; // live textarea replaces display node while editing

      const box = ed.box || ed.origBox;
      const node = document.createElement('div');
      node.className = 'te-committed' + (editMode ? ' is-editable' : '');
      node.style.left = `${(box.x * 100).toFixed(3)}%`;
      node.style.top = `${(box.y * 100).toFixed(3)}%`;
      node.style.width = `${(box.w * 100).toFixed(3)}%`;
      node.style.minHeight = `${(box.h * 100).toFixed(3)}%`;
      node.style.background = ed.bgColor || '#FFFFFF';
      node.style.color = ed.color || '#111827';
      node.style.fontFamily = fontStack(ed.family);
      node.style.fontSize = `${Math.max(8, (Number(ed.fontSizePt) || 12) * zoom).toFixed(2)}px`;
      node.style.fontWeight = ed.bold ? '700' : '400';
      node.style.fontStyle = ed.italic ? 'italic' : 'normal';
      node.textContent = ed.text || '';
      if (editMode) {
        node.onclick = (e) => {
          e.stopPropagation();
          if (typeof opts.onEditCommitted === 'function') opts.onEditCommitted(ed, node);
        };
      }
      layer.appendChild(node);
    }

    // 2. When in Edit Text mode, show subtle hover boxes over untouched native paragraphs
    if (editMode) {
      for (const p of paras) {
        if (editedOrigIds.has(p.id)) continue;
        const hit = document.createElement('div');
        hit.className = 'te-para-hit';
        hit.style.left = `${(p.origBox.x * 100).toFixed(3)}%`;
        hit.style.top = `${(p.origBox.y * 100).toFixed(3)}%`;
        hit.style.width = `${(p.origBox.w * 100).toFixed(3)}%`;
        hit.style.height = `${(p.origBox.h * 100).toFixed(3)}%`;
        hit.title = p.text.slice(0, 80);
        hit.onclick = (e) => {
          e.stopPropagation();
          if (typeof opts.onSelectParagraph === 'function') opts.onSelectParagraph(p, hit);
        };
        layer.appendChild(hit);
      }
    }
  }

  function createDraftFromParagraph(para, pdfCanvas) {
    const { bgColor, color } = sampleBlockColors(pdfCanvas, para.origBox);
    return {
      id: uid(),
      origId: para.id,
      origText: para.text,
      origBox: { ...para.origBox },
      box: { ...para.origBox },
      text: para.text,
      fontSizePt: para.fontSizePt,
      bold: !!para.bold,
      italic: !!para.italic,
      family: para.family || 'sans',
      color,
      bgColor
    };
  }

  global.InksheetTextEdit = {
    uid,
    fontStack,
    extractEditableParagraphs,
    sampleBlockColors,
    renderEditTextToCanvas,
    remapTextEdits,
    rotateTextEditsCW,
    renderPageLayer,
    createDraftFromParagraph
  };
})(typeof window !== 'undefined' ? window : globalThis);
