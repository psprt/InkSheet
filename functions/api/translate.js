/**
 * InkSheet — Cloudflare Pages Function: /api/translate
 * Zero-key multi-engine neural batch translation proxy:
 *   1. Microsoft Edge Neural Translator (api-edge.cognitive.microsofttranslator.com) — native array JSON, zero separator mangling
 *   2. Google Chrome extension endpoint (clients5.google.com) — multi-q native array
 *   3. Google GTX (translate.googleapis.com) — numeric delimiter + per-item fallback
 *   4. MyMemory fallback (api.mymemory.translated.net) — script-aware source language detection
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

const MAX_EDGE_ITEMS = 25;
const MAX_EDGE_CHARS = 7500;
const MAX_GTX_CHARS = 1800;

const UPSTREAM_HEADERS = {
  'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'accept': 'application/json,text/plain,*/*'
};

const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'POST, OPTIONS',
  'access-control-allow-headers': 'content-type',
  'content-type': 'application/json; charset=utf-8'
};

// Module-level JWT cache for Edge Translator (~8 min TTL)
let edgeTokenCache = { token: '', exp: 0 };

function normLang(lang, fallback = 'auto') {
  const s = String(lang || '').trim();
  if (!s) return fallback;
  return s;
}

function toEdgeLang(lang) {
  const s = normLang(lang, '');
  if (!s || s === 'auto') return '';
  if (/^zh-?cn$/i.test(s) || /^zh$/i.test(s)) return 'zh-Hans';
  if (/^zh-?tw$/i.test(s) || /^zh-?hk$/i.test(s)) return 'zh-Hant';
  return s;
}

function detectScriptLang(text, target) {
  const s = String(text || '');
  if (/[\u3040-\u30ff]/.test(s)) return 'ja';
  if (/[\uac00-\ud7af]/.test(s)) return 'ko';
  if (/[\u4e00-\u9fff]/.test(s)) return /^zh/i.test(target) ? 'en' : 'zh-CN';
  if (/[\u0400-\u04ff]/.test(s)) return 'ru';
  if (/[\u0600-\u06ff]/.test(s)) return 'ar';
  return 'en';
}

async function getEdgeToken() {
  const now = Date.now();
  if (edgeTokenCache.token && now < edgeTokenCache.exp) {
    return edgeTokenCache.token;
  }
  const res = await fetch('https://edge.microsoft.com/translate/auth', {
    headers: {
      'user-agent': UPSTREAM_HEADERS['user-agent'],
      'accept': 'text/plain,*/*'
    }
  });
  if (!res.ok) throw new Error(`Edge auth HTTP ${res.status}`);
  const token = (await res.text()).trim();
  if (!token || token.split('.').length < 3) throw new Error('Edge auth bad token');
  edgeTokenCache = { token, exp: now + 8 * 60 * 1000 };
  return token;
}

async function edgeTranslateBatch(texts, source, target) {
  const token = await getEdgeToken();
  const to = toEdgeLang(target) || 'zh-Hans';
  const from = toEdgeLang(source);
  const out = new Array(texts.length).fill('');

  const batches = [];
  let cur = [];
  let curChars = 0;
  for (let i = 0; i < texts.length; i++) {
    const t = String(texts[i] ?? '').trim();
    if (!t) continue;
    if (cur.length && (cur.length >= MAX_EDGE_ITEMS || curChars + t.length > MAX_EDGE_CHARS)) {
      batches.push(cur);
      cur = [];
      curChars = 0;
    }
    cur.push({ idx: i, text: t });
    curChars += t.length;
  }
  if (cur.length) batches.push(cur);

  for (const batch of batches) {
    const qs = new URLSearchParams({ 'api-version': '3.0', to });
    if (from) qs.set('from', from);
    const url = `https://api-edge.cognitive.microsofttranslator.com/translate?${qs.toString()}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${token}`,
        'content-type': 'application/json',
        'user-agent': UPSTREAM_HEADERS['user-agent']
      },
      body: JSON.stringify(batch.map((it) => ({ Text: it.text })))
    });
    if (res.status === 401) {
      edgeTokenCache = { token: '', exp: 0 };
      throw new Error('Edge HTTP 401');
    }
    if (!res.ok) throw new Error(`Edge HTTP ${res.status}`);
    const data = await res.json();
    if (!Array.isArray(data) || data.length !== batch.length) {
      throw new Error('Edge mismatched response length');
    }
    batch.forEach((it, k) => {
      const tr = data[k]?.translations?.[0]?.text;
      out[it.idx] = typeof tr === 'string' ? tr.trim() : it.text;
    });
  }
  return out;
}

async function googleClients5Batch(texts, source, target) {
  const out = new Array(texts.length).fill('');
  const nonEmpty = texts.map((t, idx) => ({ idx, text: String(t ?? '').trim() })).filter((x) => x.text);
  if (!nonEmpty.length) return out;

  const chunks = [];
  let cur = [];
  let curLen = 0;
  for (const it of nonEmpty) {
    if (cur.length && (cur.length >= 20 || curLen + it.text.length > 2200)) {
      chunks.push(cur); cur = []; curLen = 0;
    }
    cur.push(it); curLen += it.text.length;
  }
  if (cur.length) chunks.push(cur);

  for (const chunk of chunks) {
    const params = new URLSearchParams();
    params.set('client', 'dict-chrome-ex');
    params.set('sl', source);
    params.set('tl', target);
    for (const it of chunk) params.append('q', it.text);
    const url = 'https://clients5.google.com/translate_a/t';
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        ...UPSTREAM_HEADERS,
        'content-type': 'application/x-www-form-urlencoded; charset=UTF-8'
      },
      body: params.toString()
    });
    if (!res.ok) throw new Error(`clients5 HTTP ${res.status}`);
    const data = await res.json();
    if (!Array.isArray(data) || data.length !== chunk.length) {
      throw new Error('clients5 unexpected payload');
    }
    chunk.forEach((it, k) => {
      const item = data[k];
      if (Array.isArray(item)) out[it.idx] = String(item[0] || it.text).trim();
      else if (typeof item === 'string') out[it.idx] = item.trim();
      else out[it.idx] = it.text;
    });
  }
  return out;
}

async function googleGtxText(text, source, target) {
  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${encodeURIComponent(source)}&tl=${encodeURIComponent(target)}&dt=t&q=${encodeURIComponent(text)}`;
  const res = await fetch(url, { headers: UPSTREAM_HEADERS });
  if (!res.ok) throw new Error(`GTX HTTP ${res.status}`);
  const data = await res.json();
  if (!Array.isArray(data) || !Array.isArray(data[0])) throw new Error('GTX unexpected payload');
  return data[0].map((seg) => (Array.isArray(seg) ? String(seg[0] || '') : '')).join('');
}

async function googleGtxBatch(texts, source, target) {
  const out = new Array(texts.length).fill('');
  const nonEmpty = texts.map((t, idx) => ({ idx, text: String(t ?? '').trim() })).filter((x) => x.text);
  if (!nonEmpty.length) return out;

  const chunks = [];
  let cur = [];
  let curLen = 0;
  for (const it of nonEmpty) {
    const est = it.text.length + 10;
    if (cur.length && curLen + est > MAX_GTX_CHARS) {
      chunks.push(cur); cur = []; curLen = 0;
    }
    cur.push(it); curLen += est;
  }
  if (cur.length) chunks.push(cur);

  for (const chunk of chunks) {
    if (chunk.length === 1) {
      out[chunk[0].idx] = (await googleGtxText(chunk[0].text, source, target)).trim();
      continue;
    }
    const joined = chunk.map((it, k) => `${it.text}\n⟪${k}⟫`).join('\n');
    const tr = await googleGtxText(joined, source, target);
    const parts = tr.split(/\s*⟪\s*\d+\s*⟫\s*/).filter((_, i) => i < chunk.length);
    if (parts.length === chunk.length && parts.every((p) => p.trim().length > 0)) {
      chunk.forEach((it, k) => { out[it.idx] = parts[k].trim(); });
    } else {
      const individual = await Promise.all(chunk.map((it) => googleGtxText(it.text, source, target)));
      chunk.forEach((it, k) => { out[it.idx] = String(individual[k] || it.text).trim(); });
    }
  }
  return out;
}

async function myMemoryTranslateText(text, source, target) {
  const src = source === 'auto' ? detectScriptLang(text, target) : source;
  const pair = `${src}|${target}`;
  const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(text)}&langpair=${encodeURIComponent(pair)}`;
  const res = await fetch(url, { headers: UPSTREAM_HEADERS });
  if (!res.ok) throw new Error(`MyMemory HTTP ${res.status}`);
  const data = await res.json();
  const out = data?.responseData?.translatedText;
  if (typeof out !== 'string') throw new Error('MyMemory unexpected payload');
  return out;
}

async function myMemoryBatch(texts, source, target) {
  return await Promise.all(texts.map(async (raw) => {
    const t = String(raw ?? '').trim();
    if (!t) return '';
    if (t.length <= 450) return await myMemoryTranslateText(t, source, target);
    const sub = t.match(/.{1,420}(?:\s+|$)/gs) || [t];
    const parts = await Promise.all(sub.map((s) => myMemoryTranslateText(s.trim(), source, target)));
    return parts.join(' ');
  }));
}

async function translateBatch(texts, source, target, engine = 'auto') {
  if (!texts.length) return { translations: [], provider: 'none' };
  const pref = String(engine || 'auto').toLowerCase();

  const pipeline = pref === 'edge'
    ? [['edge-neural', () => edgeTranslateBatch(texts, source, target)]]
    : pref === 'google'
      ? [
          ['google-clients5', () => googleClients5Batch(texts, source, target)],
          ['google-gtx', () => googleGtxBatch(texts, source, target)]
        ]
      : pref === 'mymemory'
        ? [['mymemory', () => myMemoryBatch(texts, source, target)]]
        : [
            ['edge-neural', () => edgeTranslateBatch(texts, source, target)],
            ['google-clients5', () => googleClients5Batch(texts, source, target)],
            ['google-gtx', () => googleGtxBatch(texts, source, target)],
            ['mymemory', () => myMemoryBatch(texts, source, target)]
          ];

  const errors = [];
  for (const [name, fn] of pipeline) {
    try {
      const translations = await fn();
      return { translations, provider: name };
    } catch (err) {
      errors.push(`${name}: ${err?.message || err}`);
    }
  }
  throw new Error(`Translation failed (${errors.join('; ')})`);
}

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

export async function onRequestPost(context) {
  try {
    const body = await context.request.json().catch(() => null);
    if (!body || !Array.isArray(body.texts)) {
      return new Response(JSON.stringify({ error: 'Invalid request body: expected { texts: string[], target: string }' }), {
        status: 400,
        headers: CORS_HEADERS
      });
    }
    const texts = body.texts.slice(0, 140).map((s) => String(s ?? ''));
    const source = normLang(body.source, 'auto');
    const target = normLang(body.target, 'zh-CN');
    const engine = normLang(body.engine, 'auto');
    const result = await translateBatch(texts, source, target, engine);
    return new Response(JSON.stringify(result), { status: 200, headers: CORS_HEADERS });
  } catch (err) {
    return new Response(JSON.stringify({ error: String(err?.message || err) }), {
      status: 502,
      headers: CORS_HEADERS
    });
  }
}
