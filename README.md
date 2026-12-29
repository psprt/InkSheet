# InkSheet

A local-first, zero-upload, anti-memory-leak **PDF Reader, Vector Ink Studio, Review Workbench, Immersive Translator, Office Converter & Image Editor** running offline in the browser.

- **Live App**: [https://inksheet.pages.dev/](https://inksheet.pages.dev/)
- **Source Repo**: [https://github.com/psprt/InkSheet](https://github.com/psprt/InkSheet)

## Highlights

- **Single / Two-Page Spread / Multi-Page Grid Views**: Switch seamlessly between Single, Two-Page Spread (with optional solo cover page), and Multi-Page Grid (`2 / 3 / 4` columns) with adaptive LRU canvas pooling (`8 / 12 / 20`), 2D focal-anchored pinch/trackpad zoom, and spread-aware `← / →` navigation.
- **Review & Comment Annotations (`N`)**: Place draggable numbered review pins (`批注 / 问题 / 建议 / 已确认`) on PDF pages or images with threaded replies, reviewer names, resolved/open filtering, search, non-blocking passthrough while drawing, Markdown report export, and optional embedded pin badges + CJK-safe A4 review summary pages in exported PDFs.
- **Permanent Redaction (`脱敏`)**: Mark sensitive regions across multiple pages with solid black or whiteout boxes and permanently bake them via `2.2×` rasterization — irreversibly removing underlying PDF text streams on redacted pages while keeping untouched pages pure vector.
- **Compare Two PDFs (`对比`)**: Compare any two local PDFs page-by-page with side-by-side visual rendering + pixel-level red/emerald diff overlay, or reading-order LCS line text diff.
- **Full-Canvas Page Organizer, Outline & Search**: Multi-select thumbnail grid with `Shift + Click`, smart filters (Odd, Even, Portrait, Landscape, Invert), drag-to-reorder, batch rotate/extract/delete, split every N pages to ZIP, PDF bookmarks/outline tab, and in-document `Ctrl/Cmd + F` text search.
- **In-Place PDF Paragraph Text Editing (`G`)**: Click any detected PDF paragraph to edit text directly over the page with automatic background/ink color sampling, matched font family/weight/style, live floating concentric format mini-bar, revert-to-original, and crisp high-DPI CJK/Latin export (untouched pages stay pure vector).
- **Zero-Flash Focal Zoom, Crop & Unify Sizes**: Double-buffered offscreen canvas swaps, proportional `Ctrl/Cmd + wheel`, touchscreen two-finger pinch, native macOS trackpad gestures, free marquee crop (`CropBox`/`MediaBox`), and one-click vector page size normalization via `pdf-lib` with structural Undo/Redo.
- **Immersive Translation & Extended Conversions**: Edge Neural side-by-side translation reader + OCR (`Tesseract.js@5`) fallback; client-side **PDF ↔ Word (`.docx`) / PowerPoint (`.pptx`) / Excel (`.xlsx`) / Markdown (`.md`) / HTML (`.html`) / Plain Text (`.txt`)**, plus importing `.html / .htm / .rtf / .csv / .md / .txt` straight into editable PDFs.
- **Clean Frameless Glass Chrome & Mobile PWA**: Full-bleed transparent topbar & toolbar (no halo on brand name, crisp background-adaptive color inversion across desktop & mobile), right-click / `460 ms` long-press shortcuts across the entire logo + wordmark area, click-outside-to-close on all modals and popovers, Zen Mode (without browser fullscreen), and IndexedDB WIP auto-persistence.

## Run Locally

```bash
node server.mjs --port 8793
```

## License

Licensed under **GPL-3.0** — see [LICENSE](./LICENSE). Third-party notices: [THIRD-PARTY.md](./THIRD-PARTY.md).
