/**
 * InkSheet — Pure Client-Side PDF <-> Office Converter (.docx / .pptx / .xlsx / .csv / .md / .txt)
 * Zero server uploads! Uses InksheetZip (STORE build + STORE/DEFLATE parse), DOMParser, Canvas & pdf-lib.
 *
 * SPDX-License-Identifier: GPL-3.0-or-later
 */
(function (global) {
  'use strict';

  const enc = new TextEncoder();
  const dec = new TextDecoder('utf-8');
  const toU8 = (s) => enc.encode(s);

  function xmlEsc(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;')
      .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '');
  }

  function colLetters(idx0) {
    let n = idx0 + 1;
    let s = '';
    while (n > 0) {
      const r = (n - 1) % 26;
      s = String.fromCharCode(65 + r) + s;
      n = Math.floor((n - 1) / 26);
    }
    return s;
  }

  function parseXml(u8) {
    const text = typeof u8 === 'string' ? u8 : dec.decode(u8);
    return new DOMParser().parseFromString(text, 'application/xml');
  }

  function getElsByLocal(node, localName) {
    const out = [];
    if (!node || !node.getElementsByTagName) return out;
    const all = node.getElementsByTagName('*');
    for (let i = 0; i < all.length; i++) {
      if (all[i].localName === localName) out.push(all[i]);
    }
    return out;
  }

  function getChildByLocal(node, localName) {
    if (!node || !node.children) return null;
    for (let i = 0; i < node.children.length; i++) {
      if (node.children[i].localName === localName) return node.children[i];
    }
    return null;
  }

  function getAttrLocal(el, name) {
    if (!el || !el.attributes) return '';
    for (let i = 0; i < el.attributes.length; i++) {
      const a = el.attributes[i];
      if (a.localName === name || a.name === name) return a.value;
    }
    return '';
  }

  function resolveZipPath(baseFile, target) {
    const clean = String(target || '').replace(/\\/g, '/');
    if (clean.startsWith('/')) return clean.replace(/^\/+/, '');
    const parts = baseFile.split('/').slice(0, -1);
    for (const seg of clean.split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') parts.pop();
      else parts.push(seg);
    }
    return parts.join('/');
  }

  function parseRels(files, relsPath) {
    const map = new Map();
    const raw = files.get(relsPath);
    if (!raw) return map;
    const doc = parseXml(raw);
    for (const rel of getElsByLocal(doc, 'Relationship')) {
      const id = rel.getAttribute('Id');
      const target = rel.getAttribute('Target');
      if (id && target) map.set(id, target);
    }
    return map;
  }

  async function renderPdfPageCanvas(pdfStudio, pageIdx, scale = 1.6) {
    const p = pdfStudio.pages[pageIdx];
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    if (p.srcIndex >= 0 && pdfStudio.pdfDoc) {
      const pdfPage = await pdfStudio.pdfDoc.getPage(p.srcIndex + 1);
      const vp = pdfPage.getViewport({ scale, rotation: (pdfPage.rotate + (p.rotation || 0)) % 360 });
      canvas.width = Math.max(16, Math.round(vp.width));
      canvas.height = Math.max(16, Math.round(vp.height));
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await pdfPage.render({ canvasContext: ctx, viewport: vp }).promise;
    } else {
      canvas.width = Math.max(16, Math.round((p.widthPt || 595.28) * scale));
      canvas.height = Math.max(16, Math.round((p.heightPt || 841.89) * scale));
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
    if (p.annotations?.length && global.InksheetInk) {
      const ink = document.createElement('canvas');
      ink.width = canvas.width;
      ink.height = canvas.height;
      global.InksheetInk.drawAnnotations(ink.getContext('2d'), p.annotations, ink.width, ink.height);
      ctx.drawImage(ink, 0, 0);
      ink.width = 0; ink.height = 0;
    }
    return canvas;
  }

  async function canvasToJpegBytes(canvas, quality = 0.88) {
    const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', quality));
    return new Uint8Array(await blob.arrayBuffer());
  }

  async function extractPageLines(pdfStudio, pageIdx) {
    const p = pdfStudio.pages[pageIdx];
    if (p.srcIndex < 0 || !pdfStudio.pdfDoc) return [];
    const pdfPage = await pdfStudio.pdfDoc.getPage(p.srcIndex + 1);
    const vp = pdfPage.getViewport({ scale: 1, rotation: (pdfPage.rotate + (p.rotation || 0)) % 360 });
    const tc = await pdfPage.getTextContent();
    const items = [];
    for (const it of tc.items || []) {
      const str = String(it.str || '').trim();
      if (!str) continue;
      const m1 = vp.transform, m2 = it.transform;
      const x = m1[0] * m2[4] + m1[2] * m2[5] + m1[4];
      const y = m1[1] * m2[4] + m1[3] * m2[5] + m1[5];
      const fs = Math.max(7, Math.hypot(m1[0] * m2[2] + m1[2] * m2[3], m1[1] * m2[2] + m1[3] * m2[3]) || 11);
      const w = Math.abs(it.width || 0);
      items.push({ str, x, y, w, fs });
    }
    items.sort((a, b) => (Math.abs(a.y - b.y) > 4 ? a.y - b.y : a.x - b.x));
    const lines = [];
    for (const it of items) {
      const last = lines[lines.length - 1];
      if (last && Math.abs(last.y - it.y) <= Math.max(4, Math.min(last.fs, it.fs) * 0.55)) {
        last.items.push(it);
        last.y = (last.y + it.y) * 0.5;
        last.fs = Math.max(last.fs, it.fs);
      } else {
        lines.push({ y: it.y, fs: it.fs, items: [it] });
      }
    }
    return lines.map((ln) => {
      ln.items.sort((a, b) => a.x - b.x);
      return {
        y: ln.y,
        fs: ln.fs,
        items: ln.items,
        text: ln.items.map((x) => x.str).join(' ')
      };
    });
  }

  /* =====================================================================
   *  PDF -> DOCX  (Editable text OR High-fidelity embedded page images)
   * ===================================================================== */
  async function pdfToDocx(pdfStudio, opts = {}) {
    const fidelity = opts.mode === 'image';
    const entries = [];
    const rels = [
      `<Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>`
    ];
    let bodyXml = '';
    let docPrId = 1;

    if (fidelity) {
      for (let i = 0; i < pdfStudio.pages.length; i++) {
        const p = pdfStudio.pages[i];
        const effW = (p.rotation % 180 === 0) ? p.widthPt : p.heightPt;
        const effH = (p.rotation % 180 === 0) ? p.heightPt : p.widthPt;
        const c = await renderPdfPageCanvas(pdfStudio, i, 1.8);
        const bytes = await canvasToJpegBytes(c, 0.88);
        c.width = 0; c.height = 0;

        const rId = `rIdImg${i + 1}`;
        const mediaName = `media/page${i + 1}.jpg`;
        entries.push({ path: `word/${mediaName}`, bytes });
        rels.push(`<Relationship Id="${rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="${mediaName}"/>`);

        // Fit inside A4 content box (width ~ 170mm = 6120000 EMU, max height ~ 257mm = 9252000 EMU)
        const maxCx = 6120000;
        const maxCy = 9252000;
        const sc = Math.min(maxCx / Math.max(1, effW), maxCy / Math.max(1, effH));
        const cx = Math.round(effW * sc);
        const cy = Math.round(effH * sc);
        const pb = i > 0 ? `<w:r><w:br w:type="page"/></w:r>` : '';

        bodyXml += `<w:p>${pb}<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="${docPrId++}" name="Page ${i + 1}"/><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="${i + 1}" name="page${i + 1}.jpg"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${rId}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`;
      }
    } else {
      for (let i = 0; i < pdfStudio.pages.length; i++) {
        if (i > 0) bodyXml += `<w:p><w:r><w:br w:type="page"/></w:r></w:p>`;
        const lines = await extractPageLines(pdfStudio, i);
        if (!lines.length) {
          bodyXml += `<w:p><w:r><w:t></w:t></w:r></w:p>`;
          continue;
        }
        const medianFs = lines.map((l) => l.fs).sort((a, b) => a - b)[Math.floor(lines.length / 2)] || 11;
        for (const ln of lines) {
          const isHeading = ln.fs >= medianFs * 1.25 && ln.text.length < 120;
          const szHalfPt = Math.max(16, Math.min(56, Math.round(ln.fs * 2)));
          const rPr = `<w:rPr>${isHeading ? '<w:b/>' : ''}<w:sz w:val="${szHalfPt}"/><w:szCs w:val="${szHalfPt}"/></w:rPr>`;
          const pPr = isHeading ? `<w:pPr><w:pStyle w:val="Heading1"/></w:pPr>` : '';
          bodyXml += `<w:p>${pPr}<w:r>${rPr}<w:t xml:space="preserve">${xmlEsc(ln.text)}</w:t></w:r></w:p>`;
        }
      }
    }

    const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="jpg" ContentType="image/jpeg"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
</Types>`;

    const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;

    const docRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels.join('')}</Relationships>`;

    const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
  <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:pPr><w:spacing w:before="200" w:after="80"/></w:pPr><w:rPr><w:b/><w:sz w:val="32"/></w:rPr></w:style>
</w:styles>`;

    const docXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">
  <w:body>${bodyXml}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="720" w:right="720" w:bottom="720" w:left="720"/></w:sectPr></w:body>
</w:document>`;

    entries.push(
      { path: '[Content_Types].xml', bytes: toU8(contentTypes) },
      { path: '_rels/.rels', bytes: toU8(rootRels) },
      { path: 'word/_rels/document.xml.rels', bytes: toU8(docRels) },
      { path: 'word/styles.xml', bytes: toU8(stylesXml) },
      { path: 'word/document.xml', bytes: toU8(docXml) }
    );
    return await global.InksheetZip.buildZipBlob(entries);
  }

  /* =====================================================================
   *  PDF -> PPTX  (Slide deck matching PDF page aspect ratio)
   * ===================================================================== */
  async function pdfToPptx(pdfStudio) {
    const entries = [];
    const n = pdfStudio.pages.length;
    if (!n) throw new Error('No pages');
    const p0 = pdfStudio.pages[0];
    const w0 = (p0.rotation % 180 === 0) ? p0.widthPt : p0.heightPt;
    const h0 = (p0.rotation % 180 === 0) ? p0.heightPt : p0.widthPt;
    // Standard 10in wide slide scaled to match page aspect ratio (1 pt = 12700 EMU)
    const slideCx = Math.round(9144000);
    const slideCy = Math.max(4572000, Math.min(12192000, Math.round(slideCx * (h0 / Math.max(1, w0)))));

    const sldIds = [];
    const presRels = [];
    const ctOverrides = [
      `<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>`
    ];

    for (let i = 0; i < n; i++) {
      const p = pdfStudio.pages[i];
      const effW = (p.rotation % 180 === 0) ? p.widthPt : p.heightPt;
      const effH = (p.rotation % 180 === 0) ? p.heightPt : p.widthPt;
      const c = await renderPdfPageCanvas(pdfStudio, i, 1.8);
      const bytes = await canvasToJpegBytes(c, 0.88);
      c.width = 0; c.height = 0;

      const mediaPath = `ppt/media/slide${i + 1}.jpg`;
      entries.push({ path: mediaPath, bytes });

      const sc = Math.min(slideCx / Math.max(1, effW), slideCy / Math.max(1, effH));
      const imgCx = Math.round(effW * sc);
      const imgCy = Math.round(effH * sc);
      const offX = Math.round((slideCx - imgCx) / 2);
      const offY = Math.round((slideCy - imgCy) / 2);

      const slideXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>
      <p:pic>
        <p:nvPicPr><p:cNvPr id="2" name="Page ${i + 1}"/><p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr>
        <p:blipFill><a:blip r:embed="rIdImg"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>
        <p:spPr><a:xfrm><a:off x="${offX}" y="${offY}"/><a:ext cx="${imgCx}" cy="${imgCy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>
      </p:pic>
    </p:spTree>
  </p:cSld>
  <p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>
</p:sld>`;

      const slideRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdImg" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/slide${i + 1}.jpg"/>
</Relationships>`;

      entries.push(
        { path: `ppt/slides/slide${i + 1}.xml`, bytes: toU8(slideXml) },
        { path: `ppt/slides/_rels/slide${i + 1}.xml.rels`, bytes: toU8(slideRels) }
      );
      sldIds.push(`<p:sldId id="${256 + i}" r:id="rIdSld${i + 1}"/>`);
      presRels.push(`<Relationship Id="rIdSld${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${i + 1}.xml"/>`);
      ctOverrides.push(`<Override PartName="/ppt/slides/slide${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`);
    }

    const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="jpg" ContentType="image/jpeg"/>
  ${ctOverrides.join('')}
</Types>`;

    const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
</Relationships>`;

    const presXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:sldIdLst>${sldIds.join('')}</p:sldIdLst>
  <p:sldSz cx="${slideCx}" cy="${slideCy}" type="custom"/>
  <p:notesSz cx="6858000" cy="9144000"/>
</p:presentation>`;

    const presRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${presRels.join('')}</Relationships>`;

    entries.push(
      { path: '[Content_Types].xml', bytes: toU8(contentTypes) },
      { path: '_rels/.rels', bytes: toU8(rootRels) },
      { path: 'ppt/presentation.xml', bytes: toU8(presXml) },
      { path: 'ppt/_rels/presentation.xml.rels', bytes: toU8(presRelsXml) }
    );
    return await global.InksheetZip.buildZipBlob(entries);
  }

  /* =====================================================================
   *  PDF -> XLSX  (Multi-sheet table extractor by y-row & x-gap columns)
   * ===================================================================== */
  async function pdfToXlsx(pdfStudio) {
    const entries = [];
    const sheetsXml = [];
    const wbRels = [];
    const ctOverrides = [
      `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>`,
      `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>`
    ];

    for (let i = 0; i < pdfStudio.pages.length; i++) {
      const lines = await extractPageLines(pdfStudio, i);
      let rowsXml = '';
      if (!lines.length) {
        rowsXml = `<row r="1"><c r="A1" t="inlineStr"><is><t>(Page ${i + 1})</t></is></c></row>`;
      } else {
        // Group items on each line by horizontal gap >= 12pt into columns
        lines.forEach((ln, rIdx) => {
          const cells = [];
          for (const it of ln.items) {
            const last = cells[cells.length - 1];
            if (last && it.x - last.endX < 12) {
              last.text += ' ' + it.str;
              last.endX = Math.max(last.endX, it.x + it.w);
            } else {
              cells.push({ text: it.str, endX: it.x + it.w });
            }
          }
          const rowNum = rIdx + 1;
          const cellsXml = cells.map((cell, cIdx) => {
            const ref = `${colLetters(cIdx)}${rowNum}`;
            const raw = cell.text.trim();
            const num = raw.replace(/,/g, '');
            if (raw && /^-?\d+(?:\.\d+)?$/.test(num) && num.length <= 15) {
              return `<c r="${ref}"><v>${num}</v></c>`;
            }
            return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${xmlEsc(raw)}</t></is></c>`;
          }).join('');
          rowsXml += `<row r="${rowNum}">${cellsXml}</row>`;
        });
      }

      const sheetXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rowsXml}</sheetData></worksheet>`;
      entries.push({ path: `xl/worksheets/sheet${i + 1}.xml`, bytes: toU8(sheetXml) });
      sheetsXml.push(`<sheet name="Page ${i + 1}" sheetId="${i + 1}" r:id="rIdSh${i + 1}"/>`);
      wbRels.push(`<Relationship Id="rIdSh${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`);
      ctOverrides.push(`<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`);
    }

    const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  ${ctOverrides.join('')}
</Types>`;
    const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;
    const wbXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>${sheetsXml.join('')}</sheets>
</workbook>`;
    const wbRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
  ${wbRels.join('')}
</Relationships>`;
    const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>
  <fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>
  <borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
  <cellXfs count="1"><xf fontId="0" fillId="0" borderId="0"/></cellXfs>
</styleSheet>`;

    entries.push(
      { path: '[Content_Types].xml', bytes: toU8(contentTypes) },
      { path: '_rels/.rels', bytes: toU8(rootRels) },
      { path: 'xl/workbook.xml', bytes: toU8(wbXml) },
      { path: 'xl/_rels/workbook.xml.rels', bytes: toU8(wbRelsXml) },
      { path: 'xl/styles.xml', bytes: toU8(stylesXml) }
    );
    return await global.InksheetZip.buildZipBlob(entries);
  }

  /* =====================================================================
   *  Shared High-DPI Paginated Canvas -> PDF Builder
   * ===================================================================== */
  function wrapStyledText(ctx, runs, maxW) {
    // Returns array of lines, each line = array of { text, font, color }
    const lines = [];
    let curLine = [];
    let curW = 0;

    for (const run of runs) {
      ctx.font = run.font;
      const chunks = String(run.text || '').split(/(\s+)/);
      for (const chunk of chunks) {
        if (!chunk) continue;
        if (chunk === '\n') { lines.push(curLine); curLine = []; curW = 0; continue; }
        const cw = ctx.measureText(chunk).width;
        if (curW + cw <= maxW || !curLine.length) {
          curLine.push({ text: chunk, font: run.font, color: run.color });
          curW += cw;
        } else {
          // If single chunk wider than maxW (e.g. CJK), wrap char by char
          if (cw > maxW) {
            for (const ch of chunk) {
              const w1 = ctx.measureText(ch).width;
              if (curW + w1 > maxW && curLine.length) { lines.push(curLine); curLine = []; curW = 0; }
              curLine.push({ text: ch, font: run.font, color: run.color });
              curW += w1;
            }
          } else {
            lines.push(curLine);
            curLine = /^\s+$/.test(chunk) ? [] : [{ text: chunk, font: run.font, color: run.color }];
            curW = curLine.length ? cw : 0;
          }
        }
      }
    }
    if (curLine.length) lines.push(curLine);
    return lines;
  }

  async function pagesCanvasesToPdf(canvases, pageWpt = 595.28, pageHpt = 841.89) {
    const { PDFDocument } = global.PDFLib;
    const out = await PDFDocument.create();
    for (const c of canvases) {
      const bytes = await canvasToJpegBytes(c, 0.9);
      const emb = await out.embedJpg(bytes);
      const pg = out.addPage([pageWpt, pageHpt]);
      pg.drawImage(emb, { x: 0, y: 0, width: pageWpt, height: pageHpt });
      c.width = 0; c.height = 0;
    }
    return new Uint8Array(await out.save({ useObjectStreams: true }));
  }

  function guessImageMime(path) {
    const ext = String(path).split('.').pop().toLowerCase();
    if (ext === 'png') return 'image/png';
    if (ext === 'webp') return 'image/webp';
    if (ext === 'gif') return 'image/gif';
    return 'image/jpeg';
  }

  async function decodeImageBytes(bytes, path) {
    const blob = new Blob([bytes], { type: guessImageMime(path) });
    const url = URL.createObjectURL(blob);
    try {
      return await new Promise((res, rej) => {
        const im = new Image();
        im.onload = () => res(im);
        im.onerror = rej;
        im.src = url;
      });
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  /* =====================================================================
   *  DOCX -> PDF
   * ===================================================================== */
  async function docxToPdfBytes(u8) {
    const files = await global.InksheetZip.parseZip(u8);
    const docRaw = files.get('word/document.xml');
    if (!docRaw) throw new Error('Invalid DOCX: missing word/document.xml');
    const doc = parseXml(docRaw);
    const rels = parseRels(files, 'word/_rels/document.xml.rels');
    const body = getElsByLocal(doc, 'body')[0];
    if (!body) throw new Error('Invalid DOCX: missing body');

    const SCALE = 2;
    const PW = 595.28, PH = 841.89;
    const CW = Math.round(PW * SCALE), CH = Math.round(PH * SCALE);
    const MARGIN = Math.round(48 * SCALE);
    const MAXW = CW - MARGIN * 2;
    const SANS = '-apple-system,"PingFang SC","Noto Sans SC","Microsoft YaHei",sans-serif';

    const pages = [];
    const newPage = () => {
      const c = document.createElement('canvas');
      c.width = CW; c.height = CH;
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, CW, CH);
      pages.push(c);
      return { c, ctx, y: MARGIN };
    };
    let cur = newPage();
    const ensureSpace = (h) => {
      if (cur.y + h > CH - MARGIN && cur.y > MARGIN) cur = newPage();
    };

    const children = Array.from(body.children || []);
    for (const node of children) {
      if (node.localName === 'p') {
        const pPr = getChildByLocal(node, 'pPr');
        const pStyle = pPr ? getAttrLocal(getChildByLocal(pPr, 'pStyle'), 'val') : '';
        const isHeading = /heading|title/i.test(pStyle);
        const hLevel = isHeading ? Number((pStyle.match(/\d/) || [1])[0]) : 0;

        // Check explicit page break & inline images
        let hasBreak = false;
        const runs = [];
        for (const r of getElsByLocal(node, 'r')) {
          const rPr = getChildByLocal(r, 'rPr');
          const isBold = isHeading || !!(rPr && getChildByLocal(rPr, 'b'));
          const isItalic = !!(rPr && getChildByLocal(rPr, 'i'));
          const szEl = rPr ? getChildByLocal(rPr, 'sz') : null;
          const szPt = szEl ? (Number(getAttrLocal(szEl, 'val')) / 2 || 11) : (isHeading ? Math.max(13, 21 - hLevel * 2) : 11);
          const colorEl = rPr ? getChildByLocal(rPr, 'color') : null;
          const cHex = colorEl ? getAttrLocal(colorEl, 'val') : '';
          const color = cHex && /^[0-9a-fA-F]{6}$/.test(cHex) ? `#${cHex}` : '#15171C';
          const font = `${isItalic ? 'italic ' : ''}${isBold ? '700 ' : '400 '}${Math.round(szPt * SCALE)}px ${SANS}`;

          for (const ch of Array.from(r.children || [])) {
            if (ch.localName === 't') runs.push({ text: ch.textContent || '', font, color, szPt });
            else if (ch.localName === 'tab') runs.push({ text: '    ', font, color, szPt });
            else if (ch.localName === 'br') {
              if (getAttrLocal(ch, 'type') === 'page') hasBreak = true;
              else runs.push({ text: '\n', font, color, szPt });
            } else if (ch.localName === 'drawing' || ch.localName === 'pict') {
              for (const blip of getElsByLocal(ch, 'blip')) {
                const rid = getAttrLocal(blip, 'embed');
                const tgt = rels.get(rid);
                if (tgt) {
                  const fullPath = resolveZipPath('word/document.xml', tgt);
                  const imgBytes = files.get(fullPath);
                  if (imgBytes) {
                    try {
                      const im = await decodeImageBytes(imgBytes, fullPath);
                      const maxH = CH - MARGIN * 2;
                      const sc = Math.min(MAXW / Math.max(1, im.naturalWidth), maxH / Math.max(1, im.naturalHeight), 1);
                      const dw = Math.round(im.naturalWidth * sc);
                      const dh = Math.round(im.naturalHeight * sc);
                      ensureSpace(dh + 10);
                      cur.ctx.drawImage(im, MARGIN + Math.round((MAXW - dw) / 2), cur.y, dw, dh);
                      cur.y += dh + Math.round(10 * SCALE);
                    } catch (_) {}
                  }
                }
              }
            }
          }
        }

        if (hasBreak && !runs.length) { cur = newPage(); continue; }
        if (runs.length) {
          const baseSz = Math.max(...runs.map((r) => r.szPt || 11));
          const lineH = Math.round(baseSz * 1.48 * SCALE);
          const wrapped = wrapStyledText(cur.ctx, runs, MAXW);
          if (isHeading && cur.y > MARGIN) cur.y += Math.round(8 * SCALE);
          cur.ctx.textBaseline = 'top';
          for (const line of wrapped) {
            ensureSpace(lineH);
            let x = MARGIN;
            for (const seg of line) {
              cur.ctx.font = seg.font;
              cur.ctx.fillStyle = seg.color;
              cur.ctx.fillText(seg.text, x, cur.y);
              x += cur.ctx.measureText(seg.text).width;
            }
            cur.y += lineH;
          }
          cur.y += Math.round((isHeading ? 6 : 5) * SCALE);
        }
        if (hasBreak) cur = newPage();
      } else if (node.localName === 'tbl') {
        const rows = Array.from(node.children || []).filter((c) => c.localName === 'tr');
        const colCount = Math.max(1, ...rows.map((tr) => Array.from(tr.children || []).filter((c) => c.localName === 'tc').length));
        const colW = Math.floor(MAXW / colCount);
        const font = `400 ${Math.round(9.5 * SCALE)}px ${SANS}`;
        cur.ctx.font = font;
        for (let rIdx = 0; rIdx < rows.length; rIdx++) {
          const cells = Array.from(rows[rIdx].children || []).filter((c) => c.localName === 'tc');
          const cellLines = cells.map((tc) => {
            const txt = getElsByLocal(tc, 't').map((t) => t.textContent || '').join(' ');
            return wrapStyledText(cur.ctx, [{ text: txt, font, color: '#15171C' }], colW - 12 * SCALE);
          });
          const maxLines = Math.max(1, ...cellLines.map((l) => l.length));
          const rowH = Math.round(maxLines * 14 * SCALE + 10 * SCALE);
          ensureSpace(rowH);
          for (let cIdx = 0; cIdx < colCount; cIdx++) {
            const cx = MARGIN + cIdx * colW;
            if (rIdx === 0) {
              cur.ctx.fillStyle = '#F1F5F9';
              cur.ctx.fillRect(cx, cur.y, colW, rowH);
            }
            cur.ctx.strokeStyle = '#CBD5E1';
            cur.ctx.lineWidth = Math.max(1, SCALE * 0.6);
            cur.ctx.strokeRect(cx, cur.y, colW, rowH);
            const lines = cellLines[cIdx] || [];
            cur.ctx.textBaseline = 'top';
            lines.forEach((ln, li) => {
              let lx = cx + 6 * SCALE;
              for (const seg of ln) {
                cur.ctx.font = rIdx === 0 ? `700 ${Math.round(9.5 * SCALE)}px ${SANS}` : seg.font;
                cur.ctx.fillStyle = seg.color;
                cur.ctx.fillText(seg.text, lx, cur.y + 5 * SCALE + li * 14 * SCALE);
                lx += cur.ctx.measureText(seg.text).width;
              }
            });
          }
          cur.y += rowH;
        }
        cur.y += Math.round(8 * SCALE);
      }
    }

    return await pagesCanvasesToPdf(pages, PW, PH);
  }

  /* =====================================================================
   *  XLSX / CSV -> PDF
   * ===================================================================== */
  function parseCsvRows(text) {
    const rows = [];
    let row = [];
    let cur = '';
    let inQ = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (inQ) {
        if (ch === '"' && text[i + 1] === '"') { cur += '"'; i++; }
        else if (ch === '"') inQ = false;
        else cur += ch;
      } else {
        if (ch === '"') inQ = true;
        else if (ch === ',') { row.push(cur); cur = ''; }
        else if (ch === '\r') continue;
        else if (ch === '\n') { row.push(cur); rows.push(row); row = []; cur = ''; }
        else cur += ch;
      }
    }
    if (cur.length || row.length) { row.push(cur); rows.push(row); }
    return rows;
  }

  async function renderSheetsToPdfBytes(sheets) {
    const SCALE = 2;
    const PW = 841.89, PH = 595.28; // Landscape A4 ideal for spreadsheets
    const CW = Math.round(PW * SCALE), CH = Math.round(PH * SCALE);
    const MARGIN = Math.round(32 * SCALE);
    const MAXW = CW - MARGIN * 2;
    const SANS = '-apple-system,"PingFang SC","Noto Sans SC","Microsoft YaHei",sans-serif';

    const canvases = [];
    const newPage = (title) => {
      const c = document.createElement('canvas');
      c.width = CW; c.height = CH;
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, CW, CH);
      ctx.fillStyle = '#0F172A';
      ctx.font = `700 ${Math.round(12 * SCALE)}px ${SANS}`;
      ctx.textBaseline = 'top';
      ctx.fillText(title, MARGIN, MARGIN);
      canvases.push(c);
      return { c, ctx, y: MARGIN + Math.round(22 * SCALE) };
    };

    for (const sheet of sheets) {
      const rows = sheet.rows.filter((r) => r.some((cell) => String(cell ?? '').trim().length > 0));
      const maxCols = Math.max(1, Math.min(18, ...rows.map((r) => r.length)));
      const colWidths = new Array(maxCols).fill(48 * SCALE);

      const tmpCtx = document.createElement('canvas').getContext('2d');
      tmpCtx.font = `400 ${Math.round(8.5 * SCALE)}px ${SANS}`;
      for (let r = 0; r < Math.min(rows.length, 60); r++) {
        for (let c = 0; c < Math.min(maxCols, rows[r].length); c++) {
          const w = tmpCtx.measureText(String(rows[r][c] ?? '').slice(0, 42)).width + 14 * SCALE;
          colWidths[c] = Math.max(colWidths[c], Math.min(180 * SCALE, w));
        }
      }
      const totalW = colWidths.reduce((s, w) => s + w, 0);
      const scaleW = totalW > MAXW ? MAXW / totalW : 1;
      const finalW = colWidths.map((w) => Math.floor(w * scaleW));
      const rowH = Math.round(19 * SCALE);
      const font = `400 ${Math.round(8.2 * SCALE)}px ${SANS}`;
      const boldFont = `700 ${Math.round(8.2 * SCALE)}px ${SANS}`;

      let cur = newPage(sheet.name || 'Sheet');
      if (!rows.length) {
        cur.ctx.font = font;
        cur.ctx.fillStyle = '#64748B';
        cur.ctx.fillText('(Empty sheet)', MARGIN, cur.y);
        continue;
      }

      for (let rIdx = 0; rIdx < rows.length; rIdx++) {
        if (cur.y + rowH > CH - MARGIN) cur = newPage(`${sheet.name || 'Sheet'} (cont.)`);
        let x = MARGIN;
        for (let cIdx = 0; cIdx < maxCols; cIdx++) {
          const cw = finalW[cIdx];
          if (rIdx === 0) {
            cur.ctx.fillStyle = '#E2E8F0';
            cur.ctx.fillRect(x, cur.y, cw, rowH);
          } else if (rIdx % 2 === 0) {
            cur.ctx.fillStyle = '#F8FAFC';
            cur.ctx.fillRect(x, cur.y, cw, rowH);
          }
          cur.ctx.strokeStyle = '#CBD5E1';
          cur.ctx.lineWidth = Math.max(1, SCALE * 0.5);
          cur.ctx.strokeRect(x, cur.y, cw, rowH);

          const val = String(rows[rIdx][cIdx] ?? '');
          if (val) {
            cur.ctx.save();
            cur.ctx.beginPath();
            cur.ctx.rect(x + 3 * SCALE, cur.y, Math.max(2, cw - 6 * SCALE), rowH);
            cur.ctx.clip();
            cur.ctx.font = rIdx === 0 ? boldFont : font;
            cur.ctx.fillStyle = '#0F172A';
            cur.ctx.textBaseline = 'middle';
            cur.ctx.fillText(val, x + 5 * SCALE, cur.y + rowH / 2);
            cur.ctx.restore();
          }
          x += cw;
        }
        cur.y += rowH;
      }
    }
    return await pagesCanvasesToPdf(canvases, PW, PH);
  }

  function colRefToIdx(ref) {
    const m = String(ref || '').match(/^([A-Z]+)/i);
    if (!m) return 0;
    let idx = 0;
    for (const ch of m[1].toUpperCase()) idx = idx * 26 + (ch.charCodeAt(0) - 64);
    return idx - 1;
  }

  async function xlsxToPdfBytes(u8) {
    const files = await global.InksheetZip.parseZip(u8);
    const wbRaw = files.get('xl/workbook.xml');
    if (!wbRaw) throw new Error('Invalid XLSX: missing xl/workbook.xml');
    const wbDoc = parseXml(wbRaw);
    const wbRels = parseRels(files, 'xl/_rels/workbook.xml.rels');

    const shared = [];
    const ssRaw = files.get('xl/sharedStrings.xml');
    if (ssRaw) {
      const ssDoc = parseXml(ssRaw);
      for (const si of getElsByLocal(ssDoc, 'si')) {
        shared.push(getElsByLocal(si, 't').map((t) => t.textContent || '').join(''));
      }
    }

    const sheets = [];
    for (const sh of getElsByLocal(wbDoc, 'sheet')) {
      const name = sh.getAttribute('name') || 'Sheet';
      const rid = getAttrLocal(sh, 'id');
      const target = wbRels.get(rid) || `worksheets/sheet${sheets.length + 1}.xml`;
      const path = resolveZipPath('xl/workbook.xml', target);
      const raw = files.get(path);
      if (!raw) continue;
      const doc = parseXml(raw);
      const rows = [];
      for (const rowEl of getElsByLocal(doc, 'row')) {
        const arr = [];
        for (const cEl of getElsByLocal(rowEl, 'c')) {
          const ref = cEl.getAttribute('r');
          const cIdx = ref ? colRefToIdx(ref) : arr.length;
          const t = cEl.getAttribute('t');
          let val = '';
          if (t === 's') {
            const v = getChildByLocal(cEl, 'v');
            val = shared[Number(v?.textContent || 0)] ?? '';
          } else if (t === 'inlineStr') {
            val = getElsByLocal(cEl, 't').map((tn) => tn.textContent || '').join('');
          } else {
            const v = getChildByLocal(cEl, 'v');
            val = v ? (v.textContent || '') : '';
          }
          arr[cIdx] = val;
        }
        rows.push(arr);
      }
      sheets.push({ name, rows });
    }
    if (!sheets.length) throw new Error('Invalid XLSX: no readable sheets');
    return await renderSheetsToPdfBytes(sheets);
  }

  /* =====================================================================
   *  PPTX -> PDF
   * ===================================================================== */
  async function pptxToPdfBytes(u8) {
    const files = await global.InksheetZip.parseZip(u8);
    const presRaw = files.get('ppt/presentation.xml');
    if (!presRaw) throw new Error('Invalid PPTX: missing ppt/presentation.xml');
    const presDoc = parseXml(presRaw);
    const sldSz = getElsByLocal(presDoc, 'sldSz')[0];
    const slideCx = Number(sldSz?.getAttribute('cx')) || 9144000;
    const slideCy = Number(sldSz?.getAttribute('cy')) || 5143500;
    const EMU_TO_PT = 1 / 12700;
    const PW = slideCx * EMU_TO_PT;
    const PH = slideCy * EMU_TO_PT;
    const SCALE = 2;
    const CW = Math.round(PW * SCALE), CH = Math.round(PH * SCALE);
    const SANS = '-apple-system,"PingFang SC","Noto Sans SC","Microsoft YaHei",sans-serif';

    const presRels = parseRels(files, 'ppt/_rels/presentation.xml.rels');
    const slidePaths = [];
    for (const sid of getElsByLocal(presDoc, 'sldId')) {
      const rid = getAttrLocal(sid, 'id');
      const tgt = presRels.get(rid);
      if (tgt) slidePaths.push(resolveZipPath('ppt/presentation.xml', tgt));
    }
    if (!slidePaths.length) {
      for (const k of Array.from(files.keys()).sort()) {
        if (/^ppt\/slides\/slide\d+\.xml$/i.test(k)) slidePaths.push(k);
      }
    }

    const canvases = [];
    for (const spath of slidePaths) {
      const sRaw = files.get(spath);
      if (!sRaw) continue;
      const sDoc = parseXml(sRaw);
      const relPath = spath.replace(/([^/]+)$/, '_rels/$1.rels');
      const sRels = parseRels(files, relPath);

      const c = document.createElement('canvas');
      c.width = CW; c.height = CH;
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, CW, CH);

      // Draw images first
      for (const pic of getElsByLocal(sDoc, 'pic')) {
        const blip = getElsByLocal(pic, 'blip')[0];
        const rid = blip ? getAttrLocal(blip, 'embed') : '';
        const tgt = sRels.get(rid);
        if (!tgt) continue;
        const imgPath = resolveZipPath(spath, tgt);
        const bytes = files.get(imgPath);
        if (!bytes) continue;
        const xfrm = getElsByLocal(pic, 'xfrm')[0];
        const off = xfrm ? getChildByLocal(xfrm, 'off') : null;
        const ext = xfrm ? getChildByLocal(xfrm, 'ext') : null;
        const x = ((Number(off?.getAttribute('x')) || 0) / slideCx) * CW;
        const y = ((Number(off?.getAttribute('y')) || 0) / slideCy) * CH;
        const w = ((Number(ext?.getAttribute('cx')) || slideCx) / slideCx) * CW;
        const h = ((Number(ext?.getAttribute('cy')) || slideCy) / slideCy) * CH;
        try {
          const im = await decodeImageBytes(bytes, imgPath);
          ctx.drawImage(im, x, y, w, h);
        } catch (_) {}
      }

      // Draw text shapes
      for (const sp of getElsByLocal(sDoc, 'sp')) {
        const txBody = getChildByLocal(sp, 'txBody');
        if (!txBody) continue;
        const xfrm = getElsByLocal(sp, 'xfrm')[0];
        const off = xfrm ? getChildByLocal(xfrm, 'off') : null;
        const ext = xfrm ? getChildByLocal(xfrm, 'ext') : null;
        const x = ((Number(off?.getAttribute('x')) || 0) / slideCx) * CW;
        const y = ((Number(off?.getAttribute('y')) || 0) / slideCy) * CH;
        const w = Math.max(40, ((Number(ext?.getAttribute('cx')) || slideCx * 0.8) / slideCx) * CW);
        let cy = y + 6 * SCALE;
        for (const p of getElsByLocal(txBody, 'p')) {
          const runs = [];
          for (const r of getElsByLocal(p, 'r')) {
            const tEl = getChildByLocal(r, 't');
            if (!tEl || !tEl.textContent) continue;
            const rPr = getChildByLocal(r, 'rPr');
            const szPt = (Number(rPr?.getAttribute('sz')) || 1800) / 100;
            const bold = rPr?.getAttribute('b') === '1';
            const srgb = rPr ? getElsByLocal(rPr, 'srgbClr')[0] : null;
            const hex = srgb?.getAttribute('val');
            const color = hex && /^[0-9a-fA-F]{6}$/.test(hex) ? `#${hex}` : '#0F172A';
            runs.push({ text: tEl.textContent, font: `${bold ? '700 ' : '400 '}${Math.round(szPt * SCALE)}px ${SANS}`, color, szPt });
          }
          if (!runs.length) continue;
          const baseSz = Math.max(...runs.map((r) => r.szPt || 18));
          const lineH = Math.round(baseSz * 1.35 * SCALE);
          const wrapped = wrapStyledText(ctx, runs, w - 12 * SCALE);
          ctx.textBaseline = 'top';
          for (const line of wrapped) {
            let lx = x + 6 * SCALE;
            for (const seg of line) {
              ctx.font = seg.font;
              ctx.fillStyle = seg.color;
              ctx.fillText(seg.text, lx, cy);
              lx += ctx.measureText(seg.text).width;
            }
            cy += lineH;
          }
        }
      }
      canvases.push(c);
    }

    if (!canvases.length) throw new Error('Invalid PPTX: no slides found');
    return await pagesCanvasesToPdf(canvases, PW, PH);
  }

  /* =====================================================================
   *  MD / TXT -> PDF
   * ===================================================================== */
  async function plainTextToPdfBytes(text, isMarkdown = false) {
    const SCALE = 2;
    const PW = 595.28, PH = 841.89;
    const CW = Math.round(PW * SCALE), CH = Math.round(PH * SCALE);
    const MARGIN = Math.round(48 * SCALE);
    const MAXW = CW - MARGIN * 2;
    const SANS = '-apple-system,"PingFang SC","Noto Sans SC","Microsoft YaHei",sans-serif';

    const canvases = [];
    const newPage = () => {
      const c = document.createElement('canvas');
      c.width = CW; c.height = CH;
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, CW, CH);
      canvases.push(c);
      return { c, ctx, y: MARGIN };
    };
    let cur = newPage();

    for (const rawLine of String(text || '').replace(/\r/g, '').split('\n')) {
      let line = rawLine;
      let szPt = 11;
      let bold = false;
      if (isMarkdown) {
        const hm = line.match(/^(#{1,4})\s+(.*)$/);
        if (hm) { bold = true; szPt = Math.max(12, 22 - hm[1].length * 2.5); line = hm[2]; }
        else if (/^[-*]\s+/.test(line)) line = '• ' + line.replace(/^[-*]\s+/, '');
      }
      const lineH = Math.round(szPt * 1.5 * SCALE);
      if (!line.trim()) { cur.y += Math.round(lineH * 0.65); continue; }
      const font = `${bold ? '700 ' : '400 '}${Math.round(szPt * SCALE)}px ${SANS}`;
      const wrapped = wrapStyledText(cur.ctx, [{ text: line, font, color: '#15171C' }], MAXW);
      cur.ctx.textBaseline = 'top';
      for (const wl of wrapped) {
        if (cur.y + lineH > CH - MARGIN) cur = newPage();
        let x = MARGIN;
        for (const seg of wl) {
          cur.ctx.font = seg.font;
          cur.ctx.fillStyle = seg.color;
          cur.ctx.fillText(seg.text, x, cur.y);
          x += cur.ctx.measureText(seg.text).width;
        }
        cur.y += lineH;
      }
      if (bold) cur.y += Math.round(4 * SCALE);
    }
    return await pagesCanvasesToPdf(canvases, PW, PH);
  }

  function escHtml(s) {
    return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  async function pdfToMarkdown(pdfStudio) {
    const out = [];
    for (let i = 0; i < pdfStudio.pages.length; i++) {
      const lines = await extractPageLines(pdfStudio, i);
      out.push(`## Page ${i + 1}`);
      out.push('');
      if (!lines.length) {
        out.push('_(No extractable text)_');
      } else {
        const medianFs = lines.map((l) => l.fs).sort((a, b) => a - b)[Math.floor(lines.length / 2)] || 11;
        for (const ln of lines) {
          const txt = ln.text.trim();
          if (!txt) continue;
          if (ln.fs >= medianFs * 1.28 && txt.length < 100) out.push(`### ${txt}`);
          else out.push(txt);
        }
      }
      out.push('');
    }
    return new Blob([out.join('\n').trim() + '\n'], { type: 'text/markdown;charset=utf-8' });
  }

  async function pdfToHtml(pdfStudio) {
    const title = escHtml((pdfStudio.fileName || 'document').replace(/\.pdf$/i, ''));
    const sections = [];
    for (let i = 0; i < pdfStudio.pages.length; i++) {
      const lines = await extractPageLines(pdfStudio, i);
      const medianFs = lines.length ? (lines.map((l) => l.fs).sort((a, b) => a - b)[Math.floor(lines.length / 2)] || 11) : 11;
      const body = lines.map((ln) => {
        const txt = ln.text.trim();
        if (!txt) return '';
        if (ln.fs >= medianFs * 1.28 && txt.length < 100) return `<h3>${escHtml(txt)}</h3>`;
        return `<p>${escHtml(txt)}</p>`;
      }).filter(Boolean).join('\n');
      sections.push(`<section class="page"><h2>Page ${i + 1}</h2>\n${body || '<p><em>(Empty page)</em></p>'}\n</section>`);
    }
    const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${title}</title>
<style>
  body { margin: 0; padding: 32px 20px; background: #F7F6F2; color: #15171C; font-family: -apple-system,BlinkMacSystemFont,"PingFang SC","Noto Sans SC","Segoe UI",sans-serif; line-height: 1.65; }
  main { max-width: 780px; margin: 0 auto; display: flex; flex-direction: column; gap: 22px; }
  h1 { margin: 0 0 6px; font-size: 24px; }
  .page { background: #FFFFFF; border: 1px solid rgba(15,23,42,0.1); border-radius: 12px; padding: 26px 30px; box-shadow: 0 4px 18px rgba(15,23,42,0.05); }
  .page h2 { margin: 0 0 14px; font-size: 13px; letter-spacing: 0.06em; text-transform: uppercase; color: #64748B; border-bottom: 1px solid rgba(15,23,42,0.08); padding-bottom: 8px; }
  .page h3 { margin: 16px 0 8px; font-size: 17px; }
  .page p { margin: 0 0 10px; font-size: 14.5px; }
  @media print { body { background: #FFF; padding: 0; } .page { box-shadow: none; border: none; page-break-after: always; } }
</style>
</head>
<body><main><h1>${title}</h1>\n${sections.join('\n')}\n</main></body></html>`;
    return new Blob([html], { type: 'text/html;charset=utf-8' });
  }

  async function pdfToText(pdfStudio) {
    const out = [];
    for (let i = 0; i < pdfStudio.pages.length; i++) {
      const lines = await extractPageLines(pdfStudio, i);
      if (i > 0) out.push('\n' + '—'.repeat(24) + ` Page ${i + 1} ` + '—'.repeat(24) + '\n');
      else out.push(`--- Page 1 ---\n`);
      for (const ln of lines) {
        if (ln.text.trim()) out.push(ln.text.trim());
      }
    }
    return new Blob([out.join('\n') + '\n'], { type: 'text/plain;charset=utf-8' });
  }

  function htmlToMarkdownText(htmlText) {
    const doc = new DOMParser().parseFromString(String(htmlText || ''), 'text/html');
    doc.querySelectorAll('script,style,noscript,svg').forEach((el) => el.remove());
    const lines = [];
    const walk = (node) => {
      if (node.nodeType === 3) {
        const t = node.textContent.replace(/\s+/g, ' ');
        if (t.trim()) lines.push(t.trim());
        return;
      }
      if (node.nodeType !== 1) return;
      const tag = node.tagName.toUpperCase();
      if (/^H[1-4]$/.test(tag)) {
        const lvl = Number(tag[1]);
        const txt = node.textContent.replace(/\s+/g, ' ').trim();
        if (txt) lines.push('#'.repeat(lvl) + ' ' + txt, '');
      } else if (tag === 'LI') {
        const txt = node.textContent.replace(/\s+/g, ' ').trim();
        if (txt) lines.push('- ' + txt);
      } else if (tag === 'P' || tag === 'BLOCKQUOTE' || tag === 'PRE') {
        const txt = node.textContent.replace(/\s+/g, ' ').trim();
        if (txt) lines.push(txt, '');
      } else if (tag === 'BR') {
        lines.push('');
      } else {
        Array.from(node.childNodes).forEach(walk);
      }
    };
    walk(doc.body || doc.documentElement);
    return lines.join('\n');
  }

  function rtfToPlainText(rtf) {
    let s = String(rtf || '');
    s = s.replace(/\\par[d]?\b/g, '\n').replace(/\\line\b/g, '\n').replace(/\\tab\b/g, '\t');
    s = s.replace(/\{\\(?:fonttbl|colortbl|stylesheet|info|pict|object|header|footer|\*)[^{}]*(?:\{[^{}]*\}[^{}]*)*\}/g, '');
    s = s.replace(/\\u(-?\d+)\??/g, (_, n) => {
      let code = Number(n);
      if (code < 0) code += 65536;
      return String.fromCharCode(code);
    });
    s = s.replace(/\\'([0-9a-fA-F]{2})/g, (_, hx) => String.fromCharCode(parseInt(hx, 16)));
    s = s.replace(/\\[a-zA-Z]+-?\d* ?/g, '');
    s = s.replace(/[{}]/g, '').replace(/\r/g, '').replace(/\n{3,}/g, '\n\n');
    return s.trim();
  }

  async function officeFileToPdfBytes(file) {
    const name = String(file.name || '').toLowerCase();
    const u8 = new Uint8Array(await file.arrayBuffer());
    if (name.endsWith('.docx')) return await docxToPdfBytes(u8);
    if (name.endsWith('.xlsx')) return await xlsxToPdfBytes(u8);
    if (name.endsWith('.pptx')) return await pptxToPdfBytes(u8);
    if (name.endsWith('.csv')) return await renderSheetsToPdfBytes([{ name: file.name, rows: parseCsvRows(dec.decode(u8)) }]);
    if (name.endsWith('.html') || name.endsWith('.htm')) return await plainTextToPdfBytes(htmlToMarkdownText(dec.decode(u8)), true);
    if (name.endsWith('.rtf')) return await plainTextToPdfBytes(rtfToPlainText(dec.decode(u8)), false);
    if (name.endsWith('.md')) return await plainTextToPdfBytes(dec.decode(u8), true);
    if (name.endsWith('.txt')) return await plainTextToPdfBytes(dec.decode(u8), false);
    throw new Error('Unsupported format: ' + file.name);
  }

  global.InksheetOffice = {
    pdfToDocx,
    pdfToPptx,
    pdfToXlsx,
    pdfToMarkdown,
    pdfToHtml,
    pdfToText,
    docxToPdfBytes,
    xlsxToPdfBytes,
    pptxToPdfBytes,
    officeFileToPdfBytes
  };
})(typeof window !== 'undefined' ? window : globalThis);
