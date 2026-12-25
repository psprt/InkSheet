# InkSheet (Provisional Name)

A local-first, zero-upload, anti-memory-leak **PDF Editor & Vector Ink Studio + Image Editor** running 100% in the browser.

## Highlights

- **Anti-Memory-Leak Virtualized PDF Engine**: Strict bounded LRU canvas pool (`MAX_LIVE_CANVASES = 8`) with `IntersectionObserver` lazy rendering and immediate GPU/RAM buffer freeing (`canvas.width = canvas.height = 0`) on offscreen pages — built to prevent large-PDF memory leaks.
- **Chrome-Grade Vector Ink & Dual Eraser**: Pointer Events (`getCoalescedEvents`) with smooth quadratic Bezier curves, multiply-blend highlighter, line/arrow/rect/ellipse, CJK-safe text annotations, **stroke eraser** + **partial stroke-splitting vector eraser**, and Undo/Redo.
- **iLovePDF-Style Toolkit**: Merge PDFs, split/extract page ranges (or split all pages to ZIP), delete/reorder/rotate pages, insert blank pages, lossless & raster PDF compression, PDF → PNG/JPEG/WebP (ZIP), and multi-image → PDF.
- **Image Editor**: Interactive free/ratio (`1:1`, `4:3`, `3:2`, `16:9`, `9:16`, `A4`)/exact-pixel crop with 8 handles + rule-of-thirds grid, rotate/flip, full vector ink + mosaic redaction brush, format conversion (PNG/JPEG/WebP) with automatic EXIF privacy stripping, and 1-click export to single-page PDF.

## Run Locally

```bash
node server.mjs --port 8793
```
