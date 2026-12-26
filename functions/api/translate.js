/**
 * InkSheet — Cloudflare Pages Function: /api/translate
 * Zero-key batch translation proxy:
 *   1. Google GTX (translate.googleapis.com)
 *   2. Google Chrome extension endpoint (clients5.google.com)
 *   3. MyMemory fallback (api.mymemory.translated.net)
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

const SEP = '\n[[INK_T_SEP]]\n';
const MAX_CHUNK_CHARS = 1800;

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

function normLang(lang, fallback = 'auto') {
  const s = String(lang || '').trim();
  if (!s) return fallback;
  return s;
}

async function googleGtxText(text, source, target) {
  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${encodeURIComponent(source)}&tl=${encodeURIComponent(target)}&dt=t&q=${encodeURIComponent(text)}`;
  const res = await fetch(url, { headers: UPSTREAM_HEADERS });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  if (!Array.isArray(data) || !Array.isArray(data[0])) throw new Error('unexpected payload');
  return data[0].map((seg) => (Array.isArray(seg) ? String(seg[0] || '') : '')).join('');
}

async function googleClients5Text(text, source, target) {
  const url = `https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=${encodeURIComponent(source)}&tl=${encodeURIComponent(target)}&q=${encodeURIComponent(text)}`;
  const res = await fetch(url, { headers: UPSTREAM_HEADERS });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  // Single q returns [["translated","srcLang"]] or ["translated"]
  if (Array.isArray(data)) {
    if (Array.isArray(data[0])) return String(data[0][0] || '');
    if (typeof data[0] === 'string') return data[0];
  }
  throw new Error('unexpected payload');
}

async function myMemoryTranslateText(text, source, target) {
  const src = source === 'auto' ? 'en' : source;
  const pair = `${src}|${target}`;
  const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(text)}&langpair=${encodeURIComponent(pair)}`;
  const res = await fetch(url, { headers: UPSTREAM_HEADERS });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  const out = data?.responseData?.translatedText;
  if (typeof out !== 'string') throw new Error('unexpected payload');
  return out;
}

function splitBySep(joined, expected) {
  const parts = joined.split(/\s*\[\[\s*INK_T_SEP\s*\]\]\s*/i);
  if (parts.length === expected) return parts.map((p) => p.trim());
  return null;
}

async function translateBatch(texts, source, target) {
  if (!texts.length) return { translations: [], provider: 'none' };

  const chunks = [];
  let cur = [];
  let curLen = 0;
  for (let i = 0; i < texts.length; i++) {
    const t = String(texts[i] ?? '').trim();
    const len = t.length + SEP.length;
    if (cur.length && curLen + len > MAX_CHUNK_CHARS) {
      chunks.push(cur);
      cur = [];
      curLen = 0;
    }
    cur.push({ idx: i, text: t });
    curLen += len;
  }
  if (cur.length) chunks.push(cur);

  const out = new Array(texts.length).fill('');
  let usedProvider = 'google-gtx';

  for (const chunk of chunks) {
    const nonEmpty = chunk.filter((it) => it.text.length > 0);
    if (!nonEmpty.length) continue;

    const joined = nonEmpty.map((it) => it.text).join(SEP);
    let translatedList = null;
    const errors = [];

    // 1. Google GTX batched
    try {
      const tr = await googleGtxText(joined, source, target);
      translatedList = nonEmpty.length === 1 ? [tr.trim()] : splitBySep(tr, nonEmpty.length);
      if (!translatedList && nonEmpty.length > 1) {
        translatedList = await Promise.all(nonEmpty.map((it) => googleGtxText(it.text, source, target)));
      }
      usedProvider = 'google-gtx';
    } catch (e1) {
      errors.push(`gtx: ${e1?.message || e1}`);
    }

    // 2. Google clients5 (dict-chrome-ex)
    if (!translatedList) {
      try {
        const tr = await googleClients5Text(joined, source, target);
        translatedList = nonEmpty.length === 1 ? [tr.trim()] : splitBySep(tr, nonEmpty.length);
        if (!translatedList && nonEmpty.length > 1) {
          translatedList = await Promise.all(nonEmpty.map((it) => googleClients5Text(it.text, source, target)));
        }
        usedProvider = 'google-clients5';
      } catch (e2) {
        errors.push(`clients5: ${e2?.message || e2}`);
      }
    }

    // 3. MyMemory fallback
    if (!translatedList) {
      try {
        usedProvider = 'mymemory';
        translatedList = await Promise.all(
          nonEmpty.map(async (it) => {
            if (it.text.length <= 450) return await myMemoryTranslateText(it.text, source, target);
            const sub = it.text.match(/.{1,420}(?:\s+|$)/gs) || [it.text];
            const res = await Promise.all(sub.map((s) => myMemoryTranslateText(s.trim(), source, target)));
            return res.join(' ');
          })
        );
      } catch (e3) {
        errors.push(`mymemory: ${e3?.message || e3}`);
        throw new Error(`Translation failed (${errors.join('; ')})`);
      }
    }

    nonEmpty.forEach((it, k) => {
      out[it.idx] = translatedList[k] ?? it.text;
    });
  }

  return { translations: out, provider: usedProvider };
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
    const texts = body.texts.slice(0, 120).map((s) => String(s ?? ''));
    const source = normLang(body.source, 'auto');
    const target = normLang(body.target, 'zh-CN');
    const result = await translateBatch(texts, source, target);
    return new Response(JSON.stringify(result), { status: 200, headers: CORS_HEADERS });
  } catch (err) {
    return new Response(JSON.stringify({ error: String(err?.message || err) }), {
      status: 502,
      headers: CORS_HEADERS
    });
  }
}
