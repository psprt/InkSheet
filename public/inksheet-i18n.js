/**
 * InkSheet — Lightweight Zero-Dependency Bilingual Dictionary (zh / en)
 * Concise, decluttered UI copy with localStorage persistence.
 *
 * SPDX-License-Identifier: GPL-3.0-or-later
 */
(function (global) {
  'use strict';

  const DICT = {
    zh: {
      mode_pdf: 'PDF',
      mode_pdf_suf: ' 工作室',
      mode_img: '图片',
      mode_img_suf: ' 工作室',
      open: '导入',
      export: '导出',
      theme_title: '切换主题',
      lang_btn: 'EN',
      lang_title: 'Switch to English',
      dock_left_title: '工具栏靠左',
      dock_top_title: '工具栏置顶',
      keys_title: '快捷键 (?)',
      fs_title: '点击进入禅模式 (F)',
      fs_exit: '退出禅模式',
      key_fs: '禅模式',
      empty_title: '拖入、粘贴或导入 PDF / 图片',
      empty_sub: '本地零上传 · 矢量涂鸦 · 文档与图片编辑',
      empty_open: '导入文件',
      empty_blank: '新建空白 PDF',
      doc_pdf: 'PDF',
      doc_img: 'IMG',

      thumbs: '页面',
      page_jump_title: '跳转页码',
      tool_pan: '抓手',
      tool_pen: '钢笔',
      tool_highlighter: '荧光笔',
      tool_line: '直线',
      tool_arrow: '箭头',
      tool_rect: '矩形',
      tool_ellipse: '椭圆',
      tool_text: '文字',
      tool_eraser_stroke: '整笔橡皮',
      tool_eraser_partial: '局部橡皮',
      tool_mosaic: '马赛克',
      tool_eraser_short: '橡皮',
      palm: '防误触',
      palm_title: '仅允许触控笔/鼠标绘制，手指滚动',
      color_more_title: '颜色与笔刷',

      w_thin: '细',
      w_med: '中',
      w_thick: '粗',
      w_xthick: '特粗',
      e_sm: '小橡皮',
      e_md: '中橡皮',
      e_lg: '大橡皮',
      e_xl: '超大',
      undo: '撤销',
      redo: '重做',
      clear_ink: '清墨迹',
      clear_img_ink: '清涂鸦',
      fit: '适应',
      blank_page: '+ 空白页',
      merge: '合并',
      split: '拆分',
      compress: '压缩',
      stamp: '水印/页码',
      to_img: '转图片',
      imgs_to_pdf: '图片转 PDF',

      img_ink: '涂鸦',
      img_crop: '裁切',
      ratio_free: '自由',
      crop_w_ph: '宽',
      crop_h_ph: '高',
      crop_apply: '应用裁切',
      px_resize: '缩放',
      adjust: '调色',
      copy: '复制',
      to_pdf_1: '转为 PDF',

      pdf_empty_title: '拖入或点击「导入」打开 PDF',
      pdf_empty_sub: '本地零上传 · 有界 LRU 画布池',
      img_empty_title: '拖入、粘贴或导入图片',
      img_empty_sub: '裁切 · 调色 · 涂鸦 · 无 EXIF 导出',
      status_ready: '本地零上传 · 就绪',
      status_pdf: '{name} · {pages} 页 · {ink} 笔',
      status_img: '{name} · {w}×{h} · {ink} 笔',
      mem_pill: '{active}/{max} RAM',

      drop_title: '松开导入文件',
      drop_sub: '多份 PDF 自动合并 · 多张图片转 PDF',
      inline_ph: '输入文字…',

      // Popover
      pop_colors: '预设与自定义色',
      pop_save: '+ 保存',
      pop_width: '笔刷粗细',
      pop_opacity: '不透明度',
      pop_eraser: '橡皮半径',

      // Modals
      split_title: '拆分 / 提取页面',
      split_range_ph: '如 1-3, 5',
      split_extract: '提取为 PDF',
      split_zip: '逐页拆 ZIP',
      comp_title: '压缩 PDF',
      comp_lossless: '无损清理',
      comp_balanced: '均衡 (1.2×)',
      comp_small: '极限体积 (0.95×)',
      comp_go: '压缩并下载',
      stamp_title: '水印与页码',
      stamp_ph: '水印文字（可留空）',
      stamp_op: '不透明度',
      stamp_nums: '底部居中页码 (1 / N)',
      stamp_go: '导出 PDF',
      adj_title: '色彩调节',
      adj_b: '亮度',
      adj_c: '对比度',
      adj_s: '饱和度',
      adj_g: '灰度',
      reset: '重置',
      apply: '应用',
      close: '关闭',
      keys_modal_title: '快捷键',
      keys_global: '通用',
      keys_pdf: 'PDF 工具',
      keys_img: '图片工具',
      key_undo: '撤销 / 重做',
      key_del_last: '删除最后一笔',
      key_clear: '清空当前页墨迹',
      key_bracket: '增减笔刷 / 橡皮尺寸',
      key_colors: '快速切换 1–9 色',
      key_zoom: '缩放 / 适应',
      key_nav: '上下翻页',
      key_crop: '切换裁切模式',

      // Toasts
      t_opened: '已打开 {name}',
      t_need_pdf: '请先导入 PDF',
      t_need_img: '请先导入图片',
      t_exported_pdf: '已导出 PDF ({size})',
      t_exported_img: '已导出 {ext} ({size})',
      t_cleared: '已清空',
      t_no_ink: '当前无墨迹',
      t_deleted_last: '已删最后一笔',
      t_merged: '已合并为 {n} 页',
      t_extracted: '已提取 {n} 页',
      t_zip_done: '已导出 ZIP',
      t_imgs_pdf: '已生成 PDF ({n} 张)',
      t_crop_done: '已裁切',
      t_need_wh: '请输入目标宽高',
      t_resized: '已缩放为 {w}×{h}',
      t_adj_done: '已应用调色',
      t_copied: '已复制 PNG',
      t_palm_on: '防误触已开（手指滚动）',
      t_palm_off: '防误触已关',
      t_eraser_r: '橡皮半径 {v}',
      t_brush_w: '笔刷粗细 {v}',
      t_color_saved: '已保存颜色',
      t_color_limit: '最多 8 个自定义色',
      t_min_page: '至少保留 1 页',
      t_bad_range: '页码范围无效',
      t_no_clip: '当前环境不支持复制图片',
      t_saved_pct: '{a} → {b} ({d})'
    },
    en: {
      mode_pdf: 'PDF',
      mode_pdf_suf: ' Studio',
      mode_img: 'Image',
      mode_img_suf: ' Studio',
      open: 'Open',
      export: 'Export',
      theme_title: 'Toggle theme',
      lang_btn: '中文',
      lang_title: '切换为中文',
      dock_left_title: 'Side toolbar',
      dock_top_title: 'Top toolbar',
      keys_title: 'Shortcuts (?)',
      fs_title: 'Click for Zen Mode (F)',
      fs_exit: 'Exit Zen',
      key_fs: 'Zen Mode',
      empty_title: 'Drop, paste or open a PDF / image',
      empty_sub: 'Zero-upload · Vector ink · PDF & image studio',
      empty_open: 'Open File',
      empty_blank: 'New Blank PDF',
      doc_pdf: 'PDF',
      doc_img: 'IMG',

      thumbs: 'Pages',
      page_jump_title: 'Jump to page',
      tool_pan: 'Pan',
      tool_pen: 'Pen',
      tool_highlighter: 'Highlight',
      tool_line: 'Line',
      tool_arrow: 'Arrow',
      tool_rect: 'Rect',
      tool_ellipse: 'Ellipse',
      tool_text: 'Text',
      tool_eraser_stroke: 'Obj Eraser',
      tool_eraser_partial: 'Eraser',
      tool_mosaic: 'Mosaic',
      tool_eraser_short: 'Eraser',
      palm: 'Palm',
      palm_title: 'Stylus/mouse draws; touch scrolls',
      color_more_title: 'Colors & Brush',

      w_thin: 'Thin',
      w_med: 'Med',
      w_thick: 'Bold',
      w_xthick: 'Heavy',
      e_sm: 'E-S',
      e_md: 'E-M',
      e_lg: 'E-L',
      e_xl: 'E-XL',
      undo: 'Undo',
      redo: 'Redo',
      clear_ink: 'Clear',
      clear_img_ink: 'Clear',
      fit: 'Fit',
      blank_page: '+Blank',
      merge: 'Merge',
      split: 'Split',
      compress: 'Compress',
      stamp: 'Stamp',
      to_img: 'To Img',
      imgs_to_pdf: 'Img→PDF',

      img_ink: 'Ink',
      img_crop: 'Crop',
      ratio_free: 'Free',
      crop_w_ph: 'W',
      crop_h_ph: 'H',
      crop_apply: 'Apply',
      px_resize: 'Resize',
      adjust: 'Adjust',
      copy: 'Copy',
      to_pdf_1: 'To PDF',

      pdf_empty_title: 'Drop or open a PDF',
      pdf_empty_sub: 'Zero-upload · Bounded LRU pool',
      img_empty_title: 'Drop, paste or open an image',
      img_empty_sub: 'Crop · Adjust · Ink · EXIF-free',
      status_ready: 'Local · Ready',
      status_pdf: '{name} · {pages}p · {ink}✎',
      status_img: '{name} · {w}×{h} · {ink}✎',
      mem_pill: '{active}/{max} RAM',

      drop_title: 'Drop to open',
      drop_sub: 'Multi-PDF merges · Multi-image → PDF',
      inline_ph: 'Type text…',

      pop_colors: 'Colors & Custom',
      pop_save: '+ Save',
      pop_width: 'Brush Size',
      pop_opacity: 'Opacity',
      pop_eraser: 'Eraser Radius',

      split_title: 'Split / Extract',
      split_range_ph: 'e.g. 1-3, 5',
      split_extract: 'Extract PDF',
      split_zip: 'All → ZIP',
      comp_title: 'Compress PDF',
      comp_lossless: 'Lossless',
      comp_balanced: 'Balanced (1.2×)',
      comp_small: 'Smallest (0.95×)',
      comp_go: 'Compress & Save',
      stamp_title: 'Watermark & Numbers',
      stamp_ph: 'Watermark text (optional)',
      stamp_op: 'Opacity',
      stamp_nums: 'Footer page numbers (1 / N)',
      stamp_go: 'Export PDF',
      adj_title: 'Color Adjust',
      adj_b: 'Brightness',
      adj_c: 'Contrast',
      adj_s: 'Saturation',
      adj_g: 'Grayscale',
      reset: 'Reset',
      apply: 'Apply',
      close: 'Close',
      keys_modal_title: 'Shortcuts',
      keys_global: 'Global',
      keys_pdf: 'PDF Tools',
      keys_img: 'Image Tools',
      key_undo: 'Undo / Redo',
      key_del_last: 'Delete last stroke',
      key_clear: 'Clear page ink',
      key_bracket: 'Brush / Eraser size',
      key_colors: 'Preset colors 1–9',
      key_zoom: 'Zoom / Fit',
      key_nav: 'Prev / Next page',
      key_crop: 'Toggle crop',

      t_opened: 'Opened {name}',
      t_need_pdf: 'Open a PDF first',
      t_need_img: 'Open an image first',
      t_exported_pdf: 'Exported PDF ({size})',
      t_exported_img: 'Exported {ext} ({size})',
      t_cleared: 'Cleared',
      t_no_ink: 'No ink',
      t_deleted_last: 'Removed last stroke',
      t_merged: 'Merged ({n}p)',
      t_extracted: 'Extracted {n}p',
      t_zip_done: 'ZIP exported',
      t_imgs_pdf: 'Created PDF ({n})',
      t_crop_done: 'Cropped',
      t_need_wh: 'Enter target W & H',
      t_resized: 'Resized {w}×{h}',
      t_adj_done: 'Applied',
      t_copied: 'Copied PNG',
      t_palm_on: 'Palm reject ON',
      t_palm_off: 'Palm reject OFF',
      t_eraser_r: 'Eraser {v}',
      t_brush_w: 'Brush {v}',
      t_color_saved: 'Color saved',
      t_color_limit: 'Max 8 custom colors',
      t_min_page: 'Keep at least 1 page',
      t_bad_range: 'Invalid page range',
      t_no_clip: 'Clipboard image unsupported',
      t_saved_pct: '{a} → {b} ({d})'
    }
  };

  function getLang() {
    try {
      const v = localStorage.getItem('inksheet_lang');
      if (v === 'en' || v === 'zh') return v;
    } catch (_) {}
    const attr = document.documentElement.getAttribute('data-lang');
    return attr === 'en' ? 'en' : 'zh';
  }

  function t(key, vars) {
    const lang = getLang();
    const table = DICT[lang] || DICT.zh;
    let s = table[key] !== undefined ? table[key] : (DICT.zh[key] !== undefined ? DICT.zh[key] : key);
    if (vars) {
      for (const k of Object.keys(vars)) {
        s = s.replace(new RegExp('\\{' + k + '\\}', 'g'), String(vars[k]));
      }
    }
    return s;
  }

  function applyDom(root) {
    const scope = root || document;
    scope.querySelectorAll('[data-i18n]').forEach((el) => {
      el.textContent = t(el.dataset.i18n);
    });
    scope.querySelectorAll('[data-i18n-title]').forEach((el) => {
      el.setAttribute('title', t(el.dataset.i18nTitle));
    });
    scope.querySelectorAll('[data-i18n-ph]').forEach((el) => {
      el.setAttribute('placeholder', t(el.dataset.i18nPh));
    });
  }

  function setLang(lang) {
    const next = lang === 'en' ? 'en' : 'zh';
    document.documentElement.setAttribute('data-lang', next);
    document.documentElement.lang = next === 'zh' ? 'zh-CN' : 'en';
    try { localStorage.setItem('inksheet_lang', next); } catch (_) {}
    applyDom(document);
    return next;
  }

  const api = { DICT, getLang, setLang, t, applyDom };
  global.InksheetI18n = api;
})(typeof window !== 'undefined' ? window : globalThis);
