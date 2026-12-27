# InkSheet

A local-first, zero-upload, anti-memory-leak **PDF Editor, Vector Ink Studio, Immersive Translator, Office Converter & Image Editor** running in the browser.

- **Live App**: [https://inksheet.pages.dev/](https://inksheet.pages.dev/)
- **Source Repo**: [https://github.com/psprt/InkSheet](https://github.com/psprt/InkSheet)

## Highlights

- **Zero-Flash Focal-Anchored Zoom**: Smooth in-place PDF scaling with double-buffered offscreen canvas swaps, proportional `Ctrl/Cmd + wheel` zoom, **two-finger touchscreen pinch-zoom** across all pages simultaneously, and native **macOS Safari trackpad gesture zoom** (`gesturestart`/`gesturechange`/`gestureend`).
- **Resizable Page Sidebar & Touch Drag Reorder**: Drag the sidebar edge with mouse, trackpad, pen, or touch (`92–340px`, persisted) with proportionally scaled thumbnails, `160ms` touch long-press reorder, and continuous edge auto-scroll.
- **PDF Free Marquee Crop & One-Click Unify Sizes**: Draw free crop boxes (single page or all pages) with rotation-accurate `CropBox`/`MediaBox` rewriting, and normalize uneven multi-size/rotated PDFs to A4, Letter, B5, 16:9, first page, or majority size purely in vector via `pdf-lib` (with structural Undo/Redo).
- **Free Object Select, Move & Resize**: Select, drag, and resize drawn vector strokes, shapes, inline CJK text, and placed images freely on both PDF pages and image canvases.
- **Immersive Translation (PDF & Image)**: Edge Neural side-by-side split translation reader paired with native PDF paragraph extraction + on-demand lazy-loaded OCR (`Tesseract.js@5`) for scanned PDFs and images, supporting **Bilingual / Overlay / Original** modes, bake-to-document, Cloudflare Pages `/api/translate` multi-upstream proxy + browser-direct CORS fallback, and optional custom OpenAI-compatible APIs.
- **Client-Side PDF ↔ Office Converter**: Export PDF to **Word (`.docx` editable or high-fidelity)**, **PowerPoint (`.pptx`)**, and **Excel (`.xlsx`)**; drop or open `.docx / .xlsx / .pptx / .csv / .md / .txt` to convert directly to editable multi-page PDF.
- **Frameless Glass Chrome, Vector Ink & Mobile PWA**: Full-bleed transparent floating toolbar & topbar with synced auto-hide/pin centered filename capsule, full top-edge reveal without a pull handle, top-left frameless transparent Zen exit, compact color swatch group (click the active swatch or right-click to open the full palette, opacity & brush popover), bounded LRU canvas pool (`≤ 8`), Wacom/Apple Pencil barrel button support, dual vector eraser, IndexedDB WIP auto-persistence, inline topbar rename, scrollable mobile toolbar, bilingual `中文 / EN`, and iOS/Android standalone PWA with PNG home-screen icons.

## Run Locally

```bash
node server.mjs --port 8793
```

## License

Licensed under **GPL-3.0** — see [LICENSE](./LICENSE). Third-party notices: [THIRD-PARTY.md](./THIRD-PARTY.md).
