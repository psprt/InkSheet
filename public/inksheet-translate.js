/**
 * InkSheet — Immersive Translation Engine v2 (PDF & Image)
 * - Smart PDF text extraction: ligature normalization, 2-column gutter detection,
 *   hyphenation repair & coherent paragraph grouping
 * - Scanned PDF & Image OCR via lazy-loaded Tesseract.js@5 (0 KB initial bundle)
 * - Multi-engine neural translation via /api/translate (Edge Neural -> Google -> MyMemory)
 *   + browser-direct CORS fallback + optional OpenAI-compatible custom API
 * - In-memory cache + 4 display modes: Side-by-Side Reader / Inline Bilingual / Overlay / Original
 * - Bidirectional highlight sync between document paragraphs & side-by-side cards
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

  const LIGATURES = {
    '\uFB00': 'ff', '\uFB01': 'fi', '\uFB02': 'fl',
    '\uFB03': 'ffi', '\uFB04': 'ffl', '\uFB05': 'st', '\uFB06': 'st'
  };

  // In-memory cache: `${engine}|${source}|${target}|${text}` -> translated string
  const _cache = new Map();
  let _lastProvider = '';

  function normalizeText(s) {
    return String(s || '')
      .replace(/[\uFB00-\uFB06]/g, (ch) => LIGATURES[ch] || ch)
      .replace(/\u00AD/g, '')
      .replace(/\u00A0/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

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

  function groupColumnItemsToBlocks(items) {
    if (!items.length) return [];
    const sorted = items.slice().sort((a, b) => (Math.abs(a.y - b.y) > Math.min(a.h, b.h) * 0.48 ? a.y - b.y : a.x - b.x));
    const lines = [];
    for (const it of sorted) {
      const last = lines[lines.length - 1];
      if (last && Math.abs(last.y - it.y) <= Math.max(last.h, it.h) * 0.55) {
        const gap = it.x - last.endX;
        if (gap < 0.065) {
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

    const blocks = [];
    for (const ln of lines) {
      const prev = blocks[blocks.length - 1];
      if (prev) {
        const vertGap = ln.y - (prev.y + prev.h);
        const horizOverlap = Math.min(prev.x + prev.w, ln.x + ln.w) - Math.max(prev.x, ln.x);
        const leftClose = Math.abs(prev.x - ln.x) < 0.045;
        const sizeSimilar = Math.abs(prev.fontSizeNorm - ln.fontSizeNorm) < Math.max(prev.fontSizeNorm, ln.fontSizeNorm) * 0.22;
        const prevEndsSentence = /[.!?\u3002\uff01\uff1f]$/.test(prev.text) && ln.x - prev.x > 0.015;
        if (
          !prevEndsSentence &&
          vertGap >= -0.008 &&
          vertGap < prev.lineH * 0.92 &&
          (leftClose || horizOverlap > 0.06) &&
          sizeSimilar &&
          prev.text.length < 1100
        ) {
          const hyphenBreak = /[A-Za-z]-$/.test(prev.text) && /^[a-z]/.test(ln.str);
          if (hyphenBreak) {
            prev.text = prev.text.slice(0, -1) + ln.str;
          } else {
            const sep = /[\u4e00-\u9fff]$/.test(prev.text) && /^[\u4e00-\u9fff]/.test(ln.str) ? '' : ' ';
            prev.text = prev.text + sep + ln.str;
          }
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
    return blocks;
  }

  /**
   * Detect clear two-column vertical gutter in [0.35..0.65] page width.
   * Returns the CENTER of the widest empty/near-empty run.
   */
  function detectTwoColumnSplit(items) {
    if (items.length < 16) return null;
    const bins = 40;
    const cov = new Array(bins).fill(0);
    for (const it of items) {
      if (it.w > 0.45) continue; // ignore wide headers/footers
      const b0 = Math.max(0, Math.floor(it.x * bins));
      const b1 = Math.min(bins - 1, Math.floor((it.x + it.w) * bins));
      for (let b = b0; b <= b1; b++) cov[b]++;
    }
    const startBin = Math.floor(bins * 0.35);
    const endBin = Math.ceil(bins * 0.65);
    const threshold = Math.max(1, items.length * 0.04);
    let bestStart = -1, bestLen = 0;
    let curStart = -1, curLen = 0;
    for (let b = startBin; b <= endBin; b++) {
      if (cov[b] <= threshold) {
        if (curStart < 0) { curStart = b; curLen = 1; }
        else curLen++;
        if (curLen > bestLen) { bestStart = curStart; bestLen = curLen; }
      } else {
        curStart = -1; curLen = 0;
      }
    }
    if (bestStart < 0 || bestLen < 1) return null;
    const splitX = (bestStart + bestLen * 0.5) / bins;
    const leftCount = items.filter((it) => it.x + it.w <= splitX + 0.03).length;
    const rightCount = items.filter((it) => it.x >= splitX - 0.03).length;
    if (leftCount >= 6 && rightCount >= 6) return splitX;
    return null;
  }

  /**
   * Transform pdf.js text item into display-normalized [0..1] bbox (top-left origin).
   * Handles ligatures, 2-column reading order, and hyphenation cleanly.
   */
  function extractPdfTextBlocks(textContent, viewport) {
    const W = Math.max(1, viewport.width);
    const H = Math.max(1, viewport.height);
    const items = [];
    for (const it of textContent.items || []) {
      const str = normalizeText(it.str);
      if (!str) continue;
      const tx = multiplyTransform(viewport.transform, it.transform);
      const fontSize = Math.max(6, Math.hypot(tx[2], tx[3]) || Math.abs(it.height) * viewport.scale || 10);
      const x = tx[4] / W;
      const baselineY = tx[5] / H;
      const h = (fontSize / H) * 1.15;
      const y = Math.max(0, baselineY - h * 0.85);
      const w = Math.max(0.008, (Math.abs(it.width || 0) * (viewport.scale || 1)) / W);
      items.push({ str, x, y, w, h, fontSizeNorm: fontSize / H, endX: x + w });
    }
    if (!items.length) return [];

    const splitX = detectTwoColumnSplit(items);
    let rawBlocks;
    if (splitX !== null) {
      const wideHeader = [];
      const leftCol = [];
      const rightCol = [];
      const wideFooter = [];
      for (const it of items) {
        if (it.w > 0.46 || (it.x < splitX - 0.04 && it.endX > splitX + 0.04)) {
          if (it.y < 0.2) wideHeader.push(it);
          else if (it.y > 0.88) wideFooter.push(it);
          else wideHeader.push(it);
        } else if (it.x + it.w * 0.5 < splitX) {
          leftCol.push(it);
        } else {
          rightCol.push(it);
        }
      }
      rawBlocks = [
        ...groupColumnItemsToBlocks(wideHeader),
        ...groupColumnItemsToBlocks(leftCol),
        ...groupColumnItemsToBlocks(rightCol),
        ...groupColumnItemsToBlocks(wideFooter)
      ];
    } else {
      rawBlocks = groupColumnItemsToBlocks(items);
    }

    return rawBlocks
      .filter((b) => {
        const txt = String(b.text || '').trim();
        if (txt.length < 2) return false;
        if (/^[\d\s.,\-–—/\\()\[\]|:;]+$/.test(txt)) return false; // pure page numbers/separators
        return /[A-Za-z\u3040-\u30ff\uac00-\ud7af\u4e00-\u9fff]/.test(txt);
      })
      .map(({ endX, lineH, ...rest }, idx) => ({ ...rest, idx }));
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
        const txt = normalizeText(p.text);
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
          const txt = normalizeText(ln.text);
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
      return rawBlocks
        .filter((b) => /[A-Za-z\u3040-\u30ff\uac00-\ud7af\u4e00-\u9fff]/.test(b.text))
        .map((b, idx) => ({ ...b, idx }));
    } finally {
      await worker.terminate();
    }
  }

  async function translateWithOpenAI(texts, targetLang, apiCfg) {
    const base = apiCfg.baseUrl.replace(/\/+$/, '');
    const endpoint = /\/chat\/completions$/i.test(base) ? base : `${base}/chat/completions`;
    const systemPrompt = [
      `You are a professional academic and technical document translator. Translate each JSON array element accurately, naturally, and idiomatically into ${targetLang}.`,
      'Preserve technical terms, equations, units, numbers, and proper nouns appropriately.',
      'Return ONLY a valid JSON array of translated strings with the exact same length and order. Do not include markdown fences or explanations.'
    ].join(' ');
    const out = new Array(texts.length).fill('');
    const BATCH = 16;
    for (let i = 0; i < texts.length; i += BATCH) {
      const slice = texts.slice(i, i + BATCH);
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'authorization': `Bearer ${apiCfg.apiKey}`
        },
        body: JSON.stringify({
          model: apiCfg.model || 'gpt-4o-mini',
          temperature: 0.15,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: JSON.stringify(slice) }
          ]
        })
      });
      if (!res.ok) throw new Error(`Custom API HTTP ${res.status}`);
      const data = await res.json();
      let content = String(data?.choices?.[0]?.message?.content || '').trim()
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/, '');
      const m = content.match(/\[[\s\S]*\]/);
      if (m) content = m[0];
      const arr = JSON.parse(content);
      if (!Array.isArray(arr) || arr.length !== slice.length) {
        throw new Error('Custom API returned mismatched array length');
      }
      arr.forEach((s, k) => { out[i + k] = String(s ?? '').trim(); });
    }
    _lastProvider = apiCfg.model ? `Custom (${apiCfg.model})` : 'Custom LLM';
    return out;
  }

  async function browserGoogleGtx(texts, targetLang, sourceLang) {
    const nonEmpty = texts.map((t, i) => ({ i, text: String(t ?? '').trim() })).filter((x) => x.text);
    const out = new Array(texts.length).fill('');
    if (!nonEmpty.length) return out;
    const fetchOne = async (q) => {
      const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${encodeURIComponent(sourceLang)}&tl=${encodeURIComponent(targetLang)}&dt=t&q=${encodeURIComponent(q)}`;
      const r = await fetch(url);
      if (!r.ok) throw new Error(`GTX HTTP ${r.status}`);
      const d = await r.json();
      if (!Array.isArray(d) || !Array.isArray(d[0])) throw new Error('GTX bad payload');
      return d[0].map((s) => (Array.isArray(s) ? String(s[0] || '') : '')).join('');
    };
    const joined = nonEmpty.map((x, k) => `${x.text}\n⟪${k}⟫`).join('\n');
    const tr = await fetchOne(joined);
    let parts = nonEmpty.length === 1
      ? [tr.trim()]
      : tr.split(/\s*⟪\s*\d+\s*⟫\s*/).filter((_, i) => i < nonEmpty.length).map((p) => p.trim());
    if (parts.length !== nonEmpty.length || parts.some((p) => !p)) {
      parts = await Promise.all(nonEmpty.map((x) => fetchOne(x.text)));
    }
    nonEmpty.forEach((x, k) => { out[x.i] = parts[k] ?? x.text; });
    _lastProvider = 'google-gtx';
    return out;
  }

  async function browserMyMemory(texts, targetLang, sourceLang) {
    const src = sourceLang === 'auto' ? 'en' : sourceLang;
    const pair = `${src}|${targetLang}`;
    const res = await Promise.all(texts.map(async (raw) => {
      const t = String(raw ?? '').trim();
      if (!t) return '';
      const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(t.slice(0, 450))}&langpair=${encodeURIComponent(pair)}`;
      const r = await fetch(url);
      if (!r.ok) throw new Error(`MyMemory HTTP ${r.status}`);
      const d = await r.json();
      if (typeof d?.responseData?.translatedText !== 'string') throw new Error('MyMemory bad payload');
      return d.responseData.translatedText;
    }));
    _lastProvider = 'mymemory';
    return res;
  }

  function formatProviderLabel(p) {
    if (!p) return 'Auto';
    if (p === 'edge-neural') return 'Edge Neural';
    if (p === 'google-clients5') return 'Google Neural';
    if (p === 'google-gtx') return 'Google GTX';
    if (p === 'mymemory') return 'MyMemory';
    return p;
  }

  async function translateTexts(texts, targetLang = 'zh-CN', sourceLang = 'auto', engine = 'auto') {
    if (!texts.length) return [];
    const pref = String(engine || 'auto').toLowerCase();
    const out = new Array(texts.length).fill('');
    const missingIdx = [];
    const missingTexts = [];

    texts.forEach((raw, i) => {
      const t = String(raw ?? '').trim();
      if (!t) { out[i] = ''; return; }
      const ck = `${pref}|${sourceLang}|${targetLang}|${t}`;
      if (_cache.has(ck)) { out[i] = _cache.get(ck); }
      else { missingIdx.push(i); missingTexts.push(t); }
    });

    if (!missingTexts.length) {
      return out;
    }

    let translated = null;
    const cfg = getApiConfig();
    if ((pref === 'custom' || (pref === 'auto' && cfg.baseUrl && cfg.apiKey)) && cfg.baseUrl && cfg.apiKey) {
      translated = await translateWithOpenAI(missingTexts, targetLang, cfg);
    } else {
      // 1. Same-origin /api/translate proxy (Edge Neural -> Google clients5 -> Google GTX -> MyMemory)
      try {
        const res = await fetch('./api/translate', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ texts: missingTexts, source: sourceLang, target: targetLang, engine: pref === 'custom' ? 'auto' : pref })
        });
        if (res.ok) {
          const data = await res.json();
          if (Array.isArray(data.translations)) {
            translated = data.translations;
            _lastProvider = data.provider || 'proxy';
          }
        }
      } catch (_) {}

      // 2. Browser-direct CORS fallback
      if (!translated) {
        try {
          translated = await browserGoogleGtx(missingTexts, targetLang, sourceLang);
        } catch (_) {
          translated = await browserMyMemory(missingTexts, targetLang, sourceLang);
        }
      }
    }

    missingIdx.forEach((origIdx, k) => {
      const tr = String(translated[k] ?? missingTexts[k]).trim();
      out[origIdx] = tr;
      _cache.set(`${pref}|${sourceLang}|${targetLang}|${missingTexts[k]}`, tr);
    });
    return out;
  }

  async function translateBlocks(blocks, targetLang = 'zh-CN', sourceLang = 'auto', engine = 'auto') {
    if (!blocks.length) return blocks;
    const texts = blocks.map((b) => b.text);
    const out = await translateTexts(texts, targetLang, sourceLang, engine);
    return blocks.map((b, i) => ({ ...b, idx: i, translated: out[i] || b.text }));
  }

  /**
   * Render DOM overlay layer inside a page slot or image wrap.
   * Modes:
   *   - 'original'  : removes layer
   *   - 'side'      : draws subtle interactive source highlight boxes (synced with side reader)
   *   - 'bilingual' : non-overlapping inline translation cards beneath each paragraph
   *   - 'overlay'   : clean in-place replace with auto-fit font sizing
   */
  function renderOverlayElement(parentEl, blocks, displayMode = 'side', opts = {}) {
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

    // Keep track of placed card bottoms per horizontal bucket to prevent overlap in bilingual mode
    const placed = [];
    const collides = (left, right, top, estH) => {
      for (const p of placed) {
        const horiz = Math.min(right, p.right) - Math.max(left, p.left);
        if (horiz > 4 && top < p.bottom + 0.4 && top + estH > p.top - 0.2) {
          return p.bottom + 0.5;
        }
      }
      return -1;
    };

    blocks.forEach((b, idx) => {
      if (!b.translated) return;
      const box = document.createElement('div');
      box.dataset.tidx = String(idx);
      const left = Math.max(0, Math.min(96, b.x * 100));
      const width = Math.max(10, Math.min(100 - left, Math.max(b.w, 0.16) * 100));
      const top0 = Math.max(0, Math.min(96, b.y * 100));
      const height0 = Math.max(1.8, Math.min(100 - top0, b.h * 100));

      if (displayMode === 'side') {
        box.className = 'trans-block is-source-hl';
        if (opts.activeIdx === idx) box.classList.add('is-active');
        box.style.left = `${left.toFixed(2)}%`;
        box.style.top = `${top0.toFixed(2)}%`;
        box.style.width = `${width.toFixed(2)}%`;
        box.style.height = `${height0.toFixed(2)}%`;
        box.title = b.translated.slice(0, 140);
        if (opts.onBlockClick) {
          box.addEventListener('click', (e) => { e.stopPropagation(); opts.onBlockClick(idx); });
        }
        if (opts.onBlockHover) {
          box.addEventListener('pointerenter', () => opts.onBlockHover(idx));
          box.addEventListener('pointerleave', () => opts.onBlockHover(-1));
        }
      } else if (displayMode === 'overlay') {
        box.className = 'trans-block is-overlay';
        box.style.left = `${left.toFixed(2)}%`;
        box.style.top = `${top0.toFixed(2)}%`;
        box.style.width = `${width.toFixed(2)}%`;
        box.style.minHeight = `${height0.toFixed(2)}%`;
        // Auto-fit font size by density so translated text sits cleanly in the box
        const len = Math.max(1, b.translated.length);
        const area = Math.max(12, width * height0);
        const density = Math.sqrt(area / len);
        const fsRatio = Math.max(0.0095, Math.min(0.02, Math.min((b.fontSizeNorm || 0.015) * 0.85, density * 0.0095)));
        box.style.fontSize = `clamp(8.5px, ${(fsRatio * 100).toFixed(2)}cqh, 14px)`;
        box.textContent = b.translated;
      } else {
        // Bilingual inline card right below the original paragraph, collision-resolved
        box.className = 'trans-block is-bilingual';
        const estLines = Math.max(1, Math.ceil(b.translated.length / Math.max(12, width * 0.9)));
        const estH = Math.min(22, estLines * 1.9 + 0.9);
        let top = Math.max(0, Math.min(94, (b.y + b.h) * 100 + 0.35));
        for (let iter = 0; iter < 5; iter++) {
          const pushTo = collides(left, left + width, top, estH);
          if (pushTo < 0 || pushTo > 95) break;
          top = pushTo;
        }
        placed.push({ left, right: left + width, top, bottom: top + estH });
        box.style.left = `${left.toFixed(2)}%`;
        box.style.top = `${top.toFixed(2)}%`;
        box.style.width = `${width.toFixed(2)}%`;
        const fsRatio = Math.max(0.0105, Math.min(0.019, (b.fontSizeNorm || 0.015) * 0.8));
        box.style.fontSize = `clamp(9px, ${(fsRatio * 100).toFixed(2)}cqh, 14px)`;
        box.textContent = b.translated;
      }
      layer.appendChild(box);
    });
  }

  function blocksToMarkdown(blocks, headerTitle = '') {
    const out = [];
    if (headerTitle) out.push(`# ${headerTitle}\n`);
    (blocks || []).forEach((b, i) => {
      if (!b || !b.translated) return;
      out.push(`> **[${i + 1}]** ${b.text}\n\n${b.translated}\n`);
    });
    return out.join('\n');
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
    const mode = displayMode === 'side' ? 'bilingual' : displayMode;
    ctx.save();
    for (const b of blocks) {
      if (!b.translated) continue;
      const x = Math.max(0, b.x * width);
      const w = Math.max(Math.min(width - x, Math.max(b.w, 0.16) * width), 40);
      const fontSize = Math.max(11, Math.min(28, Math.round((b.fontSizeNorm || 0.015) * height * 0.84)));
      const lineH = Math.round(fontSize * 1.32);
      const padX = Math.round(fontSize * 0.45);
      const padY = Math.round(fontSize * 0.3);
      ctx.font = `500 ${fontSize}px -apple-system,"PingFang SC","Noto Sans SC","Microsoft YaHei",sans-serif`;
      const lines = wrapCanvasText(ctx, b.translated, Math.max(24, w - padX * 2));
      const boxH = Math.max(mode === 'overlay' ? b.h * height : 0, lines.length * lineH + padY * 2);
      const y = mode === 'overlay'
        ? Math.max(0, Math.min(height - boxH, b.y * height))
        : Math.max(0, Math.min(height - boxH, (b.y + b.h) * height + 3));

      if (mode === 'overlay') {
        ctx.fillStyle = 'rgba(255, 255, 255, 0.96)';
        ctx.fillRect(x, y, w, boxH);
        ctx.fillStyle = '#0F172A';
      } else {
        ctx.fillStyle = 'rgba(240, 249, 255, 0.94)';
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
    getLastProvider: () => _lastProvider,
    formatProviderLabel,
    clearCache: () => _cache.clear(),
    extractPdfTextBlocks,
    ocrCanvasToBlocks,
    translateTexts,
    translateBlocks,
    blocksToMarkdown,
    renderOverlayElement,
    drawTranslationBlocksOnCanvas
  };
})(typeof window !== 'undefined' ? window : globalThis);
