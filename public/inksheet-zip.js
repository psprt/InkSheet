/**
 * Kwikr — Zero-Dependency Folder Traversal & Standards-Compliant ZIP Builder
 * Produces STORE (method 0) ZIP archives with UTF-8 filenames (flag 0x0800) & IEEE CRC-32.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */
(function (global) {
  'use strict';

  const enc = new TextEncoder();

  // Precompute IEEE 802.3 CRC-32 table
  const CRC_TABLE = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    CRC_TABLE[i] = c >>> 0;
  }

  function crc32(u8) {
    let c = 0xffffffff;
    for (let i = 0; i < u8.byteLength; i++) {
      c = CRC_TABLE[(c ^ u8[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  }

  function dosDateTime(date) {
    const d = date instanceof Date ? date : new Date();
    const yr = Math.max(1980, d.getFullYear()) - 1980;
    const dosDate = ((yr & 0x7f) << 9) | (((d.getMonth() + 1) & 0x0f) << 5) | (d.getDate() & 0x1f);
    const dosTime = ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | ((d.getSeconds() >> 1) & 0x1f);
    return { dosDate, dosTime };
  }

  /**
   * Build a ZIP Blob from [{ path: 'dir/file.txt', file?: File, bytes?: Uint8Array, mtime?: number }]
   */
  async function buildZipBlob(entries) {
    const localParts = [];
    const centralParts = [];
    let offset = 0;
    let count = 0;

    for (const entry of entries || []) {
      const cleanPath = String(entry.path || 'file').replace(/^\/+/, '').replace(/\\/g, '/');
      if (!cleanPath || cleanPath.endsWith('/')) continue;
      const nameBytes = enc.encode(cleanPath);
      const data = entry.bytes instanceof Uint8Array
        ? entry.bytes
        : (entry.file ? new Uint8Array(await entry.file.arrayBuffer()) : new Uint8Array(0));
      const crc = crc32(data);
      const size = data.byteLength;
      const { dosDate, dosTime } = dosDateTime(entry.mtime ? new Date(entry.mtime) : (entry.file?.lastModified ? new Date(entry.file.lastModified) : new Date()));

      // Local File Header (30 bytes + name)
      const lfh = new Uint8Array(30 + nameBytes.byteLength);
      const lv = new DataView(lfh.buffer);
      lv.setUint32(0, 0x04034b50, true); // PK\x03\x04
      lv.setUint16(4, 20, true);         // Version needed (2.0)
      lv.setUint16(6, 0x0800, true);     // UTF-8 flag
      lv.setUint16(8, 0, true);          // Compression method: STORE
      lv.setUint16(10, dosTime, true);
      lv.setUint16(12, dosDate, true);
      lv.setUint32(14, crc, true);
      lv.setUint32(18, size, true);
      lv.setUint32(22, size, true);
      lv.setUint16(26, nameBytes.byteLength, true);
      lv.setUint16(28, 0, true);
      lfh.set(nameBytes, 30);

      localParts.push(lfh, data);

      // Central Directory Header (46 bytes + name)
      const cdh = new Uint8Array(46 + nameBytes.byteLength);
      const cv = new DataView(cdh.buffer);
      cv.setUint32(0, 0x02014b50, true); // PK\x01\x02
      cv.setUint16(4, 20, true);         // Version made by
      cv.setUint16(6, 20, true);         // Version needed
      cv.setUint16(8, 0x0800, true);     // UTF-8 flag
      cv.setUint16(10, 0, true);         // STORE
      cv.setUint16(12, dosTime, true);
      cv.setUint16(14, dosDate, true);
      cv.setUint32(16, crc, true);
      cv.setUint32(20, size, true);
      cv.setUint32(24, size, true);
      cv.setUint16(28, nameBytes.byteLength, true);
      cv.setUint16(30, 0, true);
      cv.setUint16(32, 0, true);
      cv.setUint16(34, 0, true);
      cv.setUint16(36, 0, true);
      cv.setUint32(38, 0, true);
      cv.setUint32(42, offset, true);
      cdh.set(nameBytes, 46);
      centralParts.push(cdh);

      offset += lfh.byteLength + size;
      count++;
    }

    let cdSize = 0;
    for (const p of centralParts) cdSize += p.byteLength;

    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true); // PK\x05\x06
    ev.setUint16(4, 0, true);
    ev.setUint16(6, 0, true);
    ev.setUint16(8, count, true);
    ev.setUint16(10, count, true);
    ev.setUint32(12, cdSize, true);
    ev.setUint32(16, offset, true);
    ev.setUint16(20, 0, true);

    return new Blob([...localParts, ...centralParts, eocd], { type: 'application/zip' });
  }

  /**
   * Recursively collect files from DataTransferItemList (drag & drop folders)
   */
  async function collectDroppedEntries(dataTransferItems) {
    const out = [];
    let hasDirectories = false;

    const readEntry = (entry, prefix) => new Promise((resolve) => {
      if (!entry) return resolve();
      if (entry.isFile) {
        entry.file((file) => {
          out.push({ path: prefix + file.name, file, mtime: file.lastModified });
          resolve();
        }, () => resolve());
      } else if (entry.isDirectory) {
        hasDirectories = true;
        const reader = entry.createReader();
        const dirPrefix = prefix + entry.name + '/';
        const readBatch = () => {
          reader.readEntries(async (batch) => {
            if (!batch || !batch.length) return resolve();
            for (const child of batch) await readEntry(child, dirPrefix);
            readBatch();
          }, () => resolve());
        };
        readBatch();
      } else {
        resolve();
      }
    });

    const items = Array.from(dataTransferItems || []);
    const entries = items
      .map((it) => (typeof it.webkitGetAsEntry === 'function' ? it.webkitGetAsEntry() : null))
      .filter(Boolean);
    for (const entry of entries) await readEntry(entry, '');
    return { entries: out, hasDirectories };
  }

  /**
   * Parse a ZIP archive (Uint8Array | ArrayBuffer) into Map<normalizedPath, Uint8Array>
   * Supports STORE (0) and DEFLATE (8) via native DecompressionStream('deflate-raw').
   */
  async function parseZip(input) {
    const u8 = input instanceof Uint8Array
      ? input
      : (input instanceof ArrayBuffer ? new Uint8Array(input) : new Uint8Array(input));
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const dec = new TextDecoder('utf-8');
    const files = new Map();

    // Locate End of Central Directory (PK\x05\x06) searching backwards
    const minOff = Math.max(0, u8.byteLength - 65557);
    let eocdOff = -1;
    for (let i = u8.byteLength - 22; i >= minOff; i--) {
      if (dv.getUint32(i, true) === 0x06054b50) { eocdOff = i; break; }
    }
    if (eocdOff < 0) throw new Error('Invalid ZIP: EOCD not found');

    const totalEntries = dv.getUint16(eocdOff + 10, true);
    const cdOffset = dv.getUint32(eocdOff + 16, true);
    let pos = cdOffset;

    const inflateRaw = async (slice) => {
      if (typeof DecompressionStream === 'undefined') {
        throw new Error('DecompressionStream unavailable for deflated ZIP entry');
      }
      const ds = new DecompressionStream('deflate-raw');
      const writer = ds.writable.getWriter();
      writer.write(slice);
      writer.close();
      const resp = new Response(ds.readable);
      return new Uint8Array(await resp.arrayBuffer());
    };

    for (let i = 0; i < totalEntries && pos + 46 <= u8.byteLength; i++) {
      if (dv.getUint32(pos, true) !== 0x02014b50) break;
      const method = dv.getUint16(pos + 10, true);
      const compSize = dv.getUint32(pos + 20, true);
      const nameLen = dv.getUint16(pos + 28, true);
      const extraLen = dv.getUint16(pos + 30, true);
      const commentLen = dv.getUint16(pos + 32, true);
      const lfhOff = dv.getUint32(pos + 42, true);
      const rawName = dec.decode(u8.subarray(pos + 46, pos + 46 + nameLen));
      pos += 46 + nameLen + extraLen + commentLen;

      const cleanPath = rawName.replace(/\\/g, '/').replace(/^\/+/, '');
      if (!cleanPath || cleanPath.endsWith('/')) continue;
      if (lfhOff + 30 > u8.byteLength || dv.getUint32(lfhOff, true) !== 0x04034b50) continue;

      const lfNameLen = dv.getUint16(lfhOff + 26, true);
      const lfExtraLen = dv.getUint16(lfhOff + 28, true);
      const dataStart = lfhOff + 30 + lfNameLen + lfExtraLen;
      const compSlice = u8.subarray(dataStart, dataStart + compSize);

      if (method === 0) {
        files.set(cleanPath, compSlice.slice());
      } else if (method === 8) {
        files.set(cleanPath, await inflateRaw(compSlice));
      } else {
        throw new Error(`Unsupported ZIP compression method: ${method} (${cleanPath})`);
      }
    }
    return files;
  }

  const api = { crc32, buildZipBlob, parseZip, collectDroppedEntries };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.InksheetZip = api;
})(typeof window !== 'undefined' ? window : globalThis);
