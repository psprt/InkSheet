# InkSheet

A local-first, zero-upload, anti-memory-leak **PDF Editor & Vector Ink Studio + Image Editor** running 100% in the browser.

## Highlights

- **Anti-Memory-Leak Virtualized PDF Engine**: Strict bounded LRU canvas pool (`MAX_LIVE_CANVASES = 8`) with `IntersectionObserver` lazy rendering and immediate GPU/RAM buffer freeing (`canvas.width = canvas.height = 0`) on offscreen pages, plus RAM-safe miniature visual thumbnails generated sequentially on a single recycled canvas.
- **Chrome-Grade Vector Ink & Dual Eraser**: Pointer Events (`getCoalescedEvents`) with smooth quadratic Bezier curves, multiply-blend highlighter, line/arrow/rect/ellipse with `Shift` angle/aspect snapping, **inline floating textarea editor** for multi-line CJK text (no browser `prompt`), live dashed eraser cursor ring, **stroke eraser** + **densified partial stroke-splitting vector eraser**, and Undo/Redo.
- **Rotation-Accurate PDF Export & Stamps**: Native vector PDF export mapped accurately across `0° / 90° / 180° / 270°` rotations (with counter-rotated high-DPI CJK PNG stamps), plus optional diagonal **watermarks** and centered **page numbers**.
- **iLovePDF-Style Toolkit**: Merge PDFs (including multi-file drag-and-drop), split/extract page ranges (or split all pages to ZIP), duplicate/delete/reorder/rotate pages, insert blank pages, clear page ink, lossless & raster PDF compression, PDF → PNG/JPEG/WebP (ZIP), and multi-image → PDF.
- **Image Editor**: Interactive free/ratio (`1:1`, `4:3`, `3:2`, `2:3`, `16:9`, `9:16`, `A4`)/exact-pixel crop with 8 handles + rule-of-thirds grid, live non-destructive **color adjustments** (brightness/contrast/saturation/grayscale), rotate/flip, full vector ink + mosaic redaction brush, RAM-safe two-tier Undo/Redo, clipboard copy, format conversion (PNG/JPEG/WebP) with automatic EXIF privacy stripping, and 1-click export to single-page PDF.
- **Desktop Ergonomics & Offline PWA**: Global drag-and-drop overlay, `Ctrl+V` screenshot paste, `Ctrl/Cmd + Wheel` zoom, keyboard shortcuts (`V/P/H/E/T/L/A/R/O`, `+/-`, `0`, `Ctrl+Z/Y`), and Service Worker offline caching.

## Run Locally

```bash
node server.mjs --port 8793
```
