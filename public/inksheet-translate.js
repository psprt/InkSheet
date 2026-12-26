/**
 * InkSheet — Immersive Translation Engine (PDF & Image)
 * - PDF native text extraction + line/paragraph grouping (rotation-aware)
 * - Scanned PDF & Image OCR via lazy-loaded Tesseract.js@5 (0 KB initial bundle)
 * - Zero-key translation via /api/translate proxy + optional OpenAI-compatible API
 * - Bilingual / Overlay / Original display modes + bake-to-canvas/export helpers
 *
 * SPDX-License-Identifier: GPL-3.0-or-later
 */
(function (global) {
  'use strict';

  const API_STORAGE_KEY = 'inksheet_trans_api';
  const TESS_URLS = [
    'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js',
    'https://unpkg.com/tesseract.js@5/dist/tesseract.min.js'
  ];

  function loadScript(url) {
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = url;
      s.async = true;
      s.onload = () => resolve();
      s.onerror = () => { s.remove(); reject(new Error('Failed to load ' + url)); };
      document.head.appendChild(s);
    });
  }

  async function ensureTesseract() {
    if (global.Tesseract && typeof global.Tesseract.createWorker === 'function') {
      return global.Tesseract;
    }
    let lastErr = null;
    for (const url of TESS_URLS) {
      try {
        await loadScript(url);
        if (global.Tesseract && typeof global.Tesseract.createWorker === 'function') {
          return global.Tesseract;
        }
      } catch (err) { lastErr = err; }
    }
    throw lastErr || new Error('Tesseract.js unavailable');
  }

  function getApiConfig() {
    try {
      const raw = localStorage.getItem(API_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        return {
          baseUrl: String(parsed.baseUrl || '').trim(),
          apiKey: String(parsed.apiKey || '').trim(),
          model: String(parsed.model || '').trim()
        };
      }
    } catch (_) {}
    return { baseUrl: '', apiKey: '', model: '' };
  }

  function saveApiConfig(cfg) {
    try {
      localStorage.setItem(API_STORAGE_KEY, JSON.stringify({
        baseUrl: String(cfg?.baseUrl || '').trim(),
        apiKey: String(cfg?.apiKey || '').trim(),
        model: String(cfg?.model || '').trim()
      }));
    } catch (_) {}
  }

  function ocrLangForTarget(target) {
    if (/^zh/i.test(target)) return 'eng+chi_sim';
    if (/^ja/i.test(target)) return 'jpn+eng';
    if (/^ko/i.test(target)) return 'kor+eng';
    return 'eng+chi_sim';
  }

  /**
   * Transform pdf.js text item into display-normalized [0..1] bbox (top-left origin)
   */
  function extractPdfTextBlocks(textContent, viewport) {
    const W = Math.max(1, viewport.width);
    const H = Math.max(1, viewport.height);
    const items = [];
    for (const it of textContent.items || []) {
      const str = String(it.str || '').trim();
      if (!str) continue;
      // Multiply viewport transform * item transform
      const tx = multiplyTransform(viewport.transform, it.transform);
      const fontSize = Math.max(6, Math.hypot(tx[2], tx[3]) || Math.abs(it.height) * viewport.scale || 10);
      const x = tx[4] / W;
      const baselineY = tx[5] / H;
      const h = (fontSize / H) * 1.15;
      const y = Math.max(0, baselineY - h * 0.85);
      const w = Math.max(0.01, (Math.abs(it.width || 0) * (viewport.scale || 1)) / W);
      items.push({ str, x, y, w, h, fontSizeNorm: fontSize / H, endX: x + w });
    }
    if (!items.length) return [];

    // Group into horizontal lines
    items.sort((a, b) => (Math.abs(a.y - b.y) > Math.min(a.h, b.h) * 0.5 ? a.y - b.y : a.x - b.x));
    const lines = [];
    for (const it of items) {
      const last = lines[lines.length - 1];
      if (last && Math.abs(last.y - it.y) <= Math.max(last.h, it.h) * 0.55) {
        // Check column gap — keep separate columns apart
        const gap = it.x - last.endX;
        if (gap < 0.08) {
          const needsSpace = gap > 0.002 && !/[\u4e00-\u9fff]$/.test(last.str) && !/^[\u4e00-\u9fff]/.test(it.str);
          last.str += (needsSpace ? ' ' : '') + it.str;
          last.x = Math.min(last.x, it.x);
          last.y = Math.min(last.y, it.y);
          last.endX = Math.max(last.endX, it.endX);
          last.w = last.endX - last.x;
          last.h = Math.max(last.h, it.h);
          last.fontSizeNorm = Math.max(last.fontSizeNorm, it.fontSizeNorm);
          continue;
        }
      }
      lines.push({ ...it });
    }

    // Merge adjacent lines in the same column into paragraph blocks
    const blocks = [];
    for (const ln of lines) {
      const prev = blocks[blocks.length - 1];
      if (prev) {
        const vertGap = ln.y - (prev.y + prev.h);
        const horizOverlap = Math.min(prev.x + prev.w, ln.x + ln.w) - Math.max(prev.x, ln.x);
        const leftClose = Math.abs(prev.x - ln.x) < 0.06;
        const sizeSimilar = Math.abs(prev.fontSizeNorm - ln.fontSizeNorm) < Math.max(prev.fontSizeNorm, ln.fontSizeNorm) * 0.25;
        if (vertGap >= -0.01 && vertGap < prev.lineH * 0.85 && (leftClose || horizOverlap > 0.08) && sizeSimilar && prev.text.length < 480) {
          const sep = /[\u4e00-\u9fff]$/.test(prev.text) && /^[\u4e00-\u9fff]/.test(ln.str) ? '' : ' ';
          prev.text = prev.text.replace(/-\s*$/, '') + (prev.text.endsWith('-') ? '' : sep) + ln.str;
          prev.x = Math.min(prev.x, ln.x);
          prev.endX = Math.max(prev.endX, ln.endX);
          prev.w = prev.endX - prev.x;
          prev.h = Math.max(prev.y + prev.h, ln.y + ln.h) - prev.y;
          prev.lineH = Math.max(prev.lineH, ln.h);
          prev.fontSizeNorm = Math.max(prev.fontSizeNorm, ln.fontSizeNorm);
          continue;
        }
      }
      blocks.push({
        x: Math.max(0, Math.min(0.98, ln.x)),
        y: Math.max(0, Math.min(0.98, ln.y)),
        w: Math.max(0.04, Math.min(1 - Math.max(0, ln.x), ln.w)),
        h: Math.max(0.014, Math.min(1 - Math.max(0, ln.y), ln.h)),
        endX: ln.endX,
        lineH: ln.h,
        fontSizeNorm: ln.fontSizeNorm,
        text: ln.str,
        translated: ''
      });
    }

    return blocks
      .filter((b) => /[A-Za-z\u3040-\u30ff\uac00-\ud7af\u4e00-\u9fff]/.test(b.text) && b.text.trim().length >= 2)
      .map(({ endX, lineH, ...rest }) => rest);
  }

  function multiplyTransform(m1, m2) {
    return [
      m1[0] * m2[0] + m1[2] * m2[1],
      m1[1] * m2[0] + m1[3] * m2[1],
      m1[0] * m2[2] + m1[2] * m2[3],
      m1[1] * m2[2] + m1[3] * m2[3],
      m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
      m1[1] * m2[4] + m1[3] * m2[5] + m1[5]
    ];
  }

  async function ocrCanvasToBlocks(canvas, targetLang, onProgress) {
    const Tess = await ensureTesseract();
    const langs = ocrLangForTarget(targetLang);
    const worker = await Tess.createWorker(langs, 1, {
      logger: (m) => {
        if (onProgress && m && typeof m.progress === 'number') {
          onProgress(m.status || 'ocr', Math.round(m.progress * 100));
        }
      }
    });
    try {
      const res = await worker.recognize(canvas);
      const W = Math.max(1, canvas.width);
      const H = Math.max(1, canvas.height);
      const paras = res?.data?.paragraphs || [];
      const rawBlocks = [];
      for (const p of paras) {
        const txt = String(p.text || '').replace(/\s+/g, ' ').trim();
        if (!txt || txt.length < 2) continue;
        const bb = p.bbox || { x0: 0, y0: 0, x1: W, y1: 20 };
        rawBlocks.push({
          x: Math.max(0, bb.x0 / W),
          y: Math.max(0, bb.y0 / H),
          w: Math.max(0.05, (bb.x1 - bb.x0) / W),
          h: Math.max(0.02, (bb.y1 - bb.y0) / H),
          fontSizeNorm: Math.max(0.014, ((bb.y1 - bb.y0) / H) / Math.max(1, (p.lines?.length || 1)) * 0.8),
          text: txt,
          translated: ''
        });
      }
      if (!rawBlocks.length && res?.data?.lines?.length) {
        for (const ln of res.data.lines) {
          const txt = String(ln.text || '').replace(/\s+/g, ' ').trim();
          if (!txt || txt.length < 2) continue;
          const bb = ln.bbox || { x0: 0, y0: 0, x1: W, y1: 20 };
          rawBlocks.push({
            x: Math.max(0, bb.x0 / W),
            y: Math.max(0, bb.y0 / H),
            w: Math.max(0.05, (bb.x1 - bb.x0) / W),
            h: Math.max(0.02, (bb.y1 - bb.y0) / H),
            fontSizeNorm: Math.max(0.014, (bb.y1 - bb.y0) / H * 0.78),
            text: txt,
            translated: ''
          });
        }
      }
      return rawBlocks.filter((b) => /[A-Za-z\u3040-\u30ff\uac00-\ud7af\u4e00-\u9fff]/.test(b.text));
    } finally {
      await worker.terminate();
    }
  }

  async function translateWithOpenAI(texts, targetLang, apiCfg) {
    const base = apiCfg.baseUrl.replace(/\/+$/, '');
    const endpoint = /\/chat\/completions$/i.test(base) ? base : `${base}/chat/completions`;
    const prompt = [
      `Translate each JSON array element into ${targetLang}.`,
      'Return ONLY a valid JSON array of translated strings with the exact same length and order. No markdown fences.'
    ].join(' ');
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'authorization': `Bearer ${apiCfg.apiKey}`
      },
      body: JSON.stringify({
        model: apiCfg.model || 'gpt-4o-mini',
        temperature: 0.1,
        messages: [
          { role: 'system', content: prompt },
          { role: 'user', content: JSON.stringify(texts) }
        ]
      })
    });
    if (!res.ok) throw new Error(`Custom API HTTP ${res.status}`);
    const data = await res.json();
    const content = String(data?.choices?.[0]?.message?.content || '').trim()
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/, '');
    const arr = JSON.parse(content);
    if (!Array.isArray(arr) || arr.length !== texts.length) {
      throw new Error('Custom API returned mismatched array length');
    }
    return arr.map((s) => String(s ?? ''));
  }

  const BROWSER_SEP = '\n[[INK_T_SEP]]\n';

  async function browserGoogleGtx(texts, targetLang, sourceLang) {
    const nonEmpty = texts.map((t, i) => ({ i, text: String(t ?? '').trim() })).filter((x) => x.text);
    const out = new Array(texts.length).fill('');
    if (!nonEmpty.length) return out;
    const joined = nonEmpty.map((x) => x.text).join(BROWSER_SEP);
    const fetchOne = async (q) => {
      const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${encodeURIComponent(sourceLang)}&tl=${encodeURIComponent(targetLang)}&dt=t&q=${encodeURIComponent(q)}`;
      const r = await fetch(url);
      if (!r.ok) throw new Error(`GTX HTTP ${r.status}`);
      const d = await r.json();
      if (!Array.isArray(d) || !Array.isArray(d[0])) throw new Error('GTX bad payload');
      return d[0].map((s) => (Array.isArray(s) ? String(s[0] || '') : '')).join('');
    };
    const tr = await fetchOne(joined);
    let parts = nonEmpty.length === 1 ? [tr.trim()] : tr.split(/\s*\[\[\s*INK_T_SEP\s*\]\]\s*/i).map((p) => p.trim());
    if (parts.length !== nonEmpty.length) {
      parts = await Promise.all(nonEmpty.map((x) => fetchOne(x.text)));
    }
    nonEmpty.forEach((x, k) => { out[x.i] = parts[k] ?? x.text; });
    return out;
  }

  async function browserMyMemory(texts, targetLang, sourceLang) {
    const src = sourceLang === 'auto' ? 'en' : sourceLang;
    const pair = `${src}|${targetLang}`;
    return await Promise.all(texts.map(async (raw) => {
      const t = String(raw ?? '').trim();
      if (!t) return '';
      const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(t.slice(0, 450))}&langpair=${encodeURIComponent(pair)}`;
      const r = await fetch(url);
      if (!r.ok) throw new Error(`MyMemory HTTP ${r.status}`);
      const d = await r.json();
      if (typeof d?.responseData?.translatedText !== 'string') throw new Error('MyMemory bad payload');
      return d.responseData.translatedText;
    }));
  }

  async function translateTexts(texts, targetLang = 'zh-CN', sourceLang = 'auto') {
    if (!texts.length) return [];
    const cfg = getApiConfig();
    if (cfg.baseUrl && cfg.apiKey) {
      return await translateWithOpenAI(texts, targetLang, cfg);
    }
    // 1. Try built-in same-origin proxy first
    try {
      const res = await fetch('./api/translate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ texts, source: sourceLang, target: targetLang })
      });
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.translations)) return data.translations;
      }
    } catch (_) {}

    // 2. Seamless browser-direct CORS fallback (Google GTX -> MyMemory)
    try {
      return await browserGoogleGtx(texts, targetLang, sourceLang);
    } catch (_) {
      return await browserMyMemory(texts, targetLang, sourceLang);
    }
  }

  async function translateBlocks(blocks, targetLang = 'zh-CN', sourceLang = 'auto') {
    if (!blocks.length) return blocks;
    const texts = blocks.map((b) => b.text);
    const out = await translateTexts(texts, targetLang, sourceLang);
    return blocks.map((b, i) => ({ ...b, translated: out[i] || b.text }));
  }

  /**
   * Render DOM overlay layer inside a page slot or image wrap.
   * Positions are percentages of parent, so zoom/resizing stays perfectly aligned.
   */
  function renderOverlayElement(parentEl, blocks, displayMode = 'bilingual') {
    if (!parentEl) return;
    let layer = parentEl.querySelector('.trans-layer');
    if (!blocks || !blocks.length || displayMode === 'original') {
      if (layer) layer.remove();
      return;
    }
    if (!layer) {
      layer = document.createElement('div');
      layer.className = 'trans-layer';
      parentEl.appendChild(layer);
    }
    layer.dataset.mode = displayMode;
    layer.innerHTML = '';

    for (const b of blocks) {
      if (!b.translated) continue;
      const box = document.createElement('div');
      box.className = 'trans-block ' + (displayMode === 'overlay' ? 'is-overlay' : 'is-bilingual');
      const left = Math.max(0, Math.min(96, b.x * 100));
      const width = Math.max(10, Math.min(100 - left, Math.max(b.w, 0.16) * 100));
      if (displayMode === 'overlay') {
        const top = Math.max(0, Math.min(96, b.y * 100));
        const height = Math.max(1.8, Math.min(100 - top, b.h * 100));
        box.style.left = `${left.toFixed(2)}%`;
        box.style.top = `${top.toFixed(2)}%`;
        box.style.width = `${width.toFixed(2)}%`;
        box.style.minHeight = `${height.toFixed(2)}%`;
      } else {
        // Bilingual card sits right below the original paragraph
        const top = Math.max(0, Math.min(94, (b.y + b.h) * 100 + 0.35));
        box.style.left = `${left.toFixed(2)}%`;
        box.style.top = `${top.toFixed(2)}%`;
        box.style.width = `${width.toFixed(2)}%`;
      }
      const fsRatio = Math.max(0.011, Math.min(0.022, (b.fontSizeNorm || 0.015) * 0.85));
      box.style.fontSize = `clamp(9px, ${(fsRatio * 100).toFixed(2)}cqh, 15px)`;
      box.textContent = b.translated;
      layer.appendChild(box);
    }
  }

  function wrapCanvasText(ctx, text, maxW) {
    const lines = [];
    for (const para of String(text || '').split('\n')) {
      let line = '';
      for (const ch of para) {
        const test = line + ch;
        if (ctx.measureText(test).width > maxW && line) {
          lines.push(line);
          line = ch;
        } else {
          line = test;
        }
      }
      if (line) lines.push(line);
    }
    return lines;
  }

  /**
   * Paint translated blocks onto a 2D canvas (for baking into Image or PDF export).
   */
  function drawTranslationBlocksOnCanvas(ctx, blocks, width, height, displayMode = 'bilingual') {
    if (!blocks || !blocks.length || displayMode === 'original') return;
    ctx.save();
    for (const b of blocks) {
      if (!b.translated) continue;
      const x = Math.max(0, b.x * width);
      const w = Math.max(Math.min(width - x, Math.max(b.w, 0.16) * width), 40);
      const fontSize = Math.max(11, Math.min(28, Math.round((b.fontSizeNorm || 0.015) * height * 0.86)));
      const lineH = Math.round(fontSize * 1.32);
      const padX = Math.round(fontSize * 0.45);
      const padY = Math.round(fontSize * 0.3);
      ctx.font = `500 ${fontSize}px -apple-system,"PingFang SC","Noto Sans SC","Microsoft YaHei",sans-serif`;
      const lines = wrapCanvasText(ctx, b.translated, Math.max(24, w - padX * 2));
      const boxH = Math.max(displayMode === 'overlay' ? b.h * height : 0, lines.length * lineH + padY * 2);
      const y = displayMode === 'overlay'
        ? Math.max(0, Math.min(height - boxH, b.y * height))
        : Math.max(0, Math.min(height - boxH, (b.y + b.h) * height + 3));

      if (displayMode === 'overlay') {
        ctx.fillStyle = 'rgba(255, 255, 255, 0.96)';
        ctx.fillRect(x, y, w, boxH);
        ctx.fillStyle = '#0F172A';
      } else {
        ctx.fillStyle = 'rgba(240, 249, 255, 0.92)';
        ctx.fillRect(x, y, w, boxH);
        ctx.fillStyle = '#0284C7';
        ctx.fillRect(x, y, Math.max(2.5, width * 0.003), boxH);
        ctx.fillStyle = '#0C4A6E';
      }
      ctx.textBaseline = 'top';
      lines.forEach((ln, idx) => {
        ctx.fillText(ln, x + padX, y + padY + idx * lineH);
      });
    }
    ctx.restore();
  }

  global.InksheetTranslate = {
    getApiConfig,
    saveApiConfig,
    extractPdfTextBlocks,
    ocrCanvasToBlocks,
    translateTexts,
    translateBlocks,
    renderOverlayElement,
    drawTranslationBlocksOnCanvas
  };
})(typeof window !== 'undefined' ? window : globalThis);
