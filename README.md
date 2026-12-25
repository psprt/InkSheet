# InkSheet

A local-first, zero-upload, anti-memory-leak **PDF Editor & Vector Ink Studio + Image Editor** running 100% in the browser.

## Highlights

- **Bilingual & Minimal UI**: Instant `中文 / EN` switching (`localStorage`), crisp decluttered copy, light/dark themes, and customizable **top or vertical left-dock toolbar** (saves precious desktop vertical space).
- **Touch & Stylus Palm Rejection**: Dedicated `Palm` toggle lets fingers natively scroll/pinch while stylus/mouse draws cleanly, plus large-palm contact rejection and multi-touch abort guard.
- **Anti-Memory-Leak Virtualized PDF Engine**: Strict bounded LRU canvas pool (`MAX_LIVE_CANVASES = 8`) with `IntersectionObserver` lazy rendering, explicit buffer freeing (`width = height = 0`), and sequential single-canvas thumbnail generation.
- **Chrome-Grade Vector Ink & Dual Eraser**: Smooth quadratic Bezier strokes, multiply-blend highlighter, `Shift` angle/aspect snapping, inline CJK multi-line text editor, **rich 10-color palette + persistent custom colors**, brush opacity/width sliders, **independent adjustable eraser radius**, live dashed cursor ring, and densified partial stroke-splitting eraser.
- **Rotation-Accurate Export & iLovePDF Suite**: Native vector PDF export across `0°/90°/180°/270°` rotations, cached diagonal watermarks & page numbers, merge/split/duplicate/rotate/delete/blank/compress/convert.
- **Image Editor**: Free/ratio/exact-pixel crop, live color adjustments (brightness/contrast/saturation/grayscale), rotate/flip, mosaic redaction, RAM-safe two-tier Undo/Redo, clipboard copy, EXIF-free export, and single-page PDF export.
- **Full Keyboard Shortcuts**: `Ctrl+Z/Y`, `Backspace/Del` (delete last stroke), `Shift+Del` (clear ink), `[` / `]` (brush/eraser size), `1–9` (preset colors), `V/P/H/L/A/R/O/T/E/X`, `M/C` (Image), `PgUp/PgDn`, `+/-`/`0`, `?` cheat sheet.

## Run Locally

```bash
node server.mjs --port 8793
```
