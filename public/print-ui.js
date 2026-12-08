/*
 * print-ui.js — shared printing layer for the reception, doctor and admin pages.
 *
 * Load order: common.js, then print-engine.js (unified PDF), then this file.
 * It wraps the base report/receipt templates from common.js with the facility
 * paper settings and installs on window.RIS:
 *   buildThermalReceiptHtml / previewThermalReceipt / previewConfiguredReceipt,
 *   buildA4ReportHtml / previewA4Report / printConfiguredReport,
 *   paginateConfiguredReport, executePrint,
 *   generateUnifiedCasePdf / generateMultiStudyCasePdf / compileCasePdf /
 *   openUnifiedCasePdf (all delegate to print-engine's buildUnifiedCasePdf).
 *
 * Previously each page carried its own copy of this code; the copies had
 * drifted (the admin copy had no contact QR, different page breaks and an
 * older PDF builder), so the same report printed differently per page.
 */
(() => {
  'use strict';
  const RIS = window.RIS;
  if (!RIS || typeof RIS.buildA4ReportHtml !== 'function') {
    throw new Error('print-ui.js must be loaded after common.js');
  }
  const legacyReport = RIS.buildA4ReportHtml;
  const legacyReceipt = RIS.buildThermalReceiptHtml;
  const escape = RIS.escapeHtml;
  const mm = 96 / 25.4;
  function settings(override) {
    const cfg = {...RIS.getCenterSettings(), ...(override || {})};
    cfg.receipt_paper_size = ['a4_split','a5_half','thermal_80mm','thermal_58mm'].includes(cfg.receipt_paper_size) ? cfg.receipt_paper_size : 'a4_split';
    cfg.report_paper_size = cfg.report_paper_size === 'A5' ? 'A5' : 'A4';
    cfg.print_mode = cfg.print_mode === 'preprinted_paper' ? 'preprinted_paper' : 'digital_letterhead';
    for (const key of ['top_margin_mm','bottom_margin_mm']) cfg[key] = Math.max(0, Math.min(120, Number(cfg[key]) || 0));
    return cfg;
  }
  const style = document.createElement('style');
  style.textContent = `
    .configured-sheet.alamal-a4-sheet {width:var(--paper-w);height:var(--paper-h);min-height:var(--paper-h);max-height:var(--paper-h);border:0;box-shadow:none;box-sizing:border-box;flex:none;}
    .configured-sheet .alamal-a4-inner {height:100%;min-height:0;flex:none;padding:10mm 12mm 23mm;overflow:hidden;}
    .configured-sheet .alamal-a4-inner > * {flex-shrink:0;}
    .configured-sheet .report-rendered {flex:1 1 0!important;min-height:0!important;overflow:hidden;overflow-wrap:anywhere;box-sizing:border-box;}
    .configured-sheet .report-rendered > :first-child {margin-top:0;}
    .configured-sheet .report-rendered > :last-child {margin-bottom:0;}
    .configured-sheet .configured-signature {flex-shrink:0;margin-top:8px!important;}
    .configured-sheet .configured-signature > div:last-child {min-width:0!important;max-width:60%;}
    .configured-sheet.is-paper-a5 .configured-signature {gap:8px!important;}
    .configured-sheet.is-paper-a5 .alamal-a4-inner > table {font-size:10px!important;}
    .configured-sheet.is-paper-a5 .alamal-a4-inner > table td {padding:4px!important;overflow-wrap:anywhere;}
    .configured-sheet.is-paper-a5 .configured-signature > div {font-size:9px!important;}
    .configured-sheet .alamal-dual-footer {position:absolute;bottom:0;left:0;right:0;}
    .configured-sheet.is-preprinted .alamal-custom-letterhead-bg,
    .configured-sheet.is-preprinted .alamal-watermark,
    .configured-sheet.is-preprinted .alamal-dual-footer {display:none!important;}
    .configured-page-number {position:absolute;bottom:var(--number-bottom,20mm);left:12mm;right:12mm;text-align:right;font:9px Arial;color:#475569;z-index:4;}
    .configured-receipt {direction:rtl;background:white;color:#111;font-family:'IBM Plex Sans Arabic',Tahoma,Arial,sans-serif;box-sizing:border-box;}
    /* min-height (never a fixed height): typical visits keep the exact
       two-half-sheets split, while a long items table grows its own copy and
       flows the cut line + second copy further down instead of letting rows
       cross the cut line or get clipped. */
    .configured-wide {width:210mm;min-height:297mm;padding:7mm 10mm;display:block;box-sizing:border-box;}
    .configured-wide.is-single {width:210mm;min-height:148mm;display:block;}
    .configured-cut {height:10mm;}
    /* Job Order copy: RTL, black-on-white, high contrast for fax/carbon copies. */
    .configured-copy {min-height:136.5mm;height:auto;min-width:0;border:2px solid #000;color:#000;padding:4mm 5mm;box-sizing:border-box;overflow-wrap:anywhere;display:flex;flex-direction:column;justify-content:space-between;gap:2.5mm;background:#fff;border-radius:0;}
    .configured-wide.is-single .configured-copy {min-height:134mm;}
    /* Item-density scaling: more items → tighter rows so typical multi-item
       visits still fit on one sheet before the growth policy kicks in. */
    .configured-wide.is-compact .jo-table {font-size:10px;}
    .configured-wide.is-compact .jo-table th,.configured-wide.is-compact .jo-table td {padding:1.1mm 0.7mm;}
    .configured-wide.is-compact .jo-table th {font-size:9.5px;}
    .configured-wide.is-compact .jo-patient {font-size:12px;line-height:1.6;}
    .configured-wide.is-ultra .jo-table {font-size:9px;}
    .configured-wide.is-ultra .jo-table th,.configured-wide.is-ultra .jo-table td {padding:0.7mm 0.5mm;}
    .configured-wide.is-ultra .jo-table th {font-size:8.5px;}
    .configured-wide.is-ultra .jo-patient {font-size:11.5px;line-height:1.5;}
    .configured-wide.is-ultra .jo-title-box {font-size:15px;padding:1.1mm 7mm;}
    .configured-wide.is-ultra .job-order-header .jo-brand {font-size:12.5px;}
    .jo-table tr {break-inside:avoid;page-break-inside:avoid;}
    .job-order-header {display:flex;justify-content:space-between;align-items:center;gap:4mm;border-bottom:2px solid #000;padding-bottom:2mm;}
    .job-order-header .jo-brand {text-align:right;font-size:14px;line-height:1.3;font-weight:900;}
    .job-order-header .jo-brand-en {font-size:10px;font-weight:600;}
    .job-order-header .jo-datetime {text-align:center;font-size:11.5px;font-weight:800;letter-spacing:0.2px;white-space:nowrap;}
    .job-order-header .jo-visit {text-align:left;display:flex;flex-direction:column;align-items:flex-start;gap:1.2mm;}
    .job-order-header .jo-visit-id {font-size:11px;font-weight:700;white-space:nowrap;}
    .job-order-header .jo-badge {border:1.5px solid #000;padding:0.6mm 2.4mm;font-size:10px;font-weight:900;background:#fff;white-space:nowrap;}
    .jo-title-row {display:flex;justify-content:center;align-items:center;gap:3mm;}
    .jo-title-box {border:2.5px solid #000;padding:1.4mm 9mm;font-size:18px;font-weight:900;letter-spacing:1.5px;line-height:1.2;background:#fff;}
    .jo-title-id {font-family:'Courier New',monospace;font-weight:900;font-size:13px;border:1.5px solid #000;padding:1.4mm 3mm;background:#fff;white-space:nowrap;}
    .jo-patient {font-size:13px;line-height:1.8;font-weight:600;}
    .jo-patient b {font-weight:900;}
    .jo-sep {padding:0 3mm;font-weight:900;}
    .jo-table {width:100%;border-collapse:collapse;font-size:11.5px;table-layout:fixed;}
    .jo-table th,.jo-table td {border:1.5px solid #000;padding:1.7mm 1mm;text-align:center;overflow-wrap:anywhere;color:#000;background:#fff;}
    .jo-table th {font-weight:900;font-size:11px;letter-spacing:0.2px;}
    .jo-table td {font-weight:600;}
    .jo-table .jo-num {font-weight:800;white-space:nowrap;}
    .jo-table .jo-totals td {background:#ececec;font-weight:900;}
    .jo-table .jo-total-label {text-align:center;letter-spacing:0.5px;}
    .job-order-footer {border-top:2px solid #000;padding-top:1.8mm;text-align:right;font-size:12.5px;font-weight:700;}
    .job-order-footer .jo-doctor b {font-weight:900;}
    .configured-cut {display:flex;align-items:center;justify-content:center;position:relative;font-size:10px;}
    .configured-cut:before {content:'';position:absolute;left:0;right:0;border-top:1px dashed #475569;}
    .configured-cut span {background:white;z-index:1;padding:0 4mm;}
    .configured-thermal {width:80mm;padding:2mm;}
    .configured-thermal.is-narrow {width:58mm;}
    .configured-thermal .thermal-receipt-sheet {width:100%!important;max-width:none;padding:0!important;box-sizing:border-box;overflow-wrap:anywhere;}
    .configured-thermal.is-narrow .thermal-receipt-sheet {font-size:10px;}
    .configured-thermal.is-narrow table {font-size:10px!important;}
    .configured-preview {position:fixed;inset:0;z-index:100;background:#0f172abf;display:flex;align-items:center;justify-content:center;padding:16px;}
    .configured-preview > section {background:white;border-radius:12px;width:min(100%,1000px);max-height:94vh;display:flex;flex-direction:column;overflow:hidden;}
    .configured-preview nav {display:flex;align-items:center;justify-content:space-between;gap:12px;padding:14px;flex-wrap:wrap;}
    .configured-preview main {overflow:auto;background:#e2e8f0;padding:16px;direction:ltr;}
    .configured-preview .configured-receipt {margin:auto;}
    @media print {
      #printHost .configured-sheet {width:var(--paper-w)!important;min-height:var(--paper-h)!important;height:auto!important;max-height:none!important;overflow:visible!important;break-after:page!important;page-break-after:always!important;page-break-inside:auto!important;break-inside:auto!important;}
      #printHost .configured-sheet:last-child {break-after:auto!important;page-break-after:auto!important;}
      #printHost .configured-sheet .report-rendered {page-break-inside:auto!important;break-inside:auto!important;overflow-wrap:anywhere;}
      #printHost .configured-sheet .lh-header,#printHost .configured-sheet table.lh-meta,#printHost .configured-sheet .lh-footer,#printHost .configured-sheet .report-signature-block,#printHost .configured-sheet .configured-signature {page-break-inside:avoid!important;break-inside:avoid!important;page-break-after:avoid!important;break-after:avoid!important;}
      /* Multi-page report flow: never split a paragraph, list item, table row or image
         across two A4 pages, and never leave a heading alone at the bottom of a page. */
      #printHost .report-rendered p,#printHost .report-rendered li,#printHost .report-rendered img,
      #printHost .report-rendered table,#printHost .report-rendered tr,#printHost .report-rendered .report-table,
      #printHost .report-rendered ul,#printHost .report-rendered ol {page-break-inside:avoid!important;break-inside:avoid!important;}
      #printHost .report-rendered h1,#printHost .report-rendered h2,#printHost .report-rendered h3,
      #printHost .report-rendered h4,#printHost .report-rendered h5,#printHost .report-rendered h6,
      #printHost .configured-sheet .lh-report-title {page-break-after:avoid!important;break-after:avoid!important;page-break-inside:avoid!important;break-inside:avoid!important;}
      /* The addendum section always stays with the report tail (never split from its heading). */
      #printHost .report-rendered .report-addendum,#printHost .report-rendered [data-addendum] {page-break-inside:avoid!important;break-inside:avoid!important;}
      #printHost .alamal-a4-document {gap:0!important;display:block!important;}
      #printHost .configured-receipt {margin:0!important;max-width:none!important;}
      #printHost .configured-thermal .thermal-receipt-sheet {width:100%!important;padding:0!important;}
      /* Frozen-PDF canvas pages (review/approved preview): one canvas per physical
         page, printed exactly like approved-print.html prints the archived file. */
      body.print-mode-pdf #printHost .print-page {width:var(--page-width,210mm);max-width:100%;margin:0 auto;background:#fff;break-inside:avoid!important;break-after:page!important;page-break-after:always!important;}
      body.print-mode-pdf #printHost .print-page:last-child {break-after:auto!important;page-break-after:auto!important;}
      body.print-mode-pdf #printHost .print-page canvas {display:block;width:100%;height:auto;}
    }
  `;
  document.head.appendChild(style);
  // ── Job Order receipt ─────────────────────────────────────────────────────
  // A4 portrait printed as two IDENTICAL copies split by a horizontal dashed
  // line (patient copy on top, center copy below). Labels adapt to the ACTIVE
  // specialty/facility mode (radiology / lab / clinic / physio / polyclinic).
  // Thermal receipts (80mm/58mm) keep their legacy template untouched.
  function jobOrderLabels() {
    try {
      if (window.RISFacilityMode && typeof window.RISFacilityMode.getReceiptLabels === 'function') {
        return window.RISFacilityMode.getReceiptLabels();
      }
    } catch (_) { /* specialty engine not loaded on this page */ }
    return { typeColumnLabel: 'النوع', itemColumnLabel: 'الفحص / الخدمة', treatingDoctorLabel: 'الطبيب المعالج' };
  }
  function jobOrderMode() {
    try {
      if (window.RISFacilityMode && typeof window.RISFacilityMode.getModeConfig === 'function') {
        return window.RISFacilityMode.getModeConfig() || {};
      }
    } catch (_) { /* ignore */ }
    return {};
  }
  function jobOrderDateTime(iso) {
    const normalized = typeof iso === 'string' && iso && !iso.includes('T') ? iso.replace(' ', 'T') + 'Z' : iso;
    const dt = new Date(normalized || Date.now());
    if (Number.isNaN(dt.getTime())) return '—';
    const p = (n) => String(n).padStart(2, '0');
    const date = `${dt.getFullYear()}/${p(dt.getMonth() + 1)}/${p(dt.getDate())}`;
    const hours24 = dt.getHours();
    const ampm = hours24 < 12 ? 'ص' : 'م';
    const hours = hours24 % 12 || 12;
    return `${date} | ${p(hours)}:${p(dt.getMinutes())}:${p(dt.getSeconds())} ${ampm}`;
  }
  function jobOrderItems(study) {
    if (Array.isArray(study.visit_items) && study.visit_items.length) return study.visit_items;
    if (Array.isArray(study.items) && study.items.length) return study.items;
    return [study];
  }
  function jobOrderTotals(study, items) {
    if (study.visit_totals && Number(study.visit_totals.count) > 0) return study.visit_totals;
    const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
    const sum = (fn) => r2(items.reduce((acc, item) => acc + fn(item), 0));
    return {
      count: items.length,
      original_price: sum((it) => (Number(it.original_price) > 0 ? Number(it.original_price) : Number(it.price) || 0)),
      discount_amount: sum((it) => Number(it.discount_amount) || 0),
      price: sum((it) => Number(it.price) || 0),
      paid_amount: sum((it) => Number(it.paid_amount) || 0),
      remaining_amount: sum((it) => Number(it.remaining_amount) || 0)
    };
  }
  function jobOrderTypeLabel(modality) {
    try {
      const meta = window.RISFacilityMode && window.RISFacilityMode.MODALITY_META
        ? window.RISFacilityMode.MODALITY_META[modality]
        : null;
      if (meta && meta.labelAr) return meta.labelAr;
    } catch (_) { /* ignore */ }
    return modality || '—';
  }
  function receipt(study, queue, override) {
    const cfg = settings(override), size = cfg.receipt_paper_size;
    if (size.startsWith('thermal')) return `<div class="configured-receipt configured-thermal ${size==='thermal_58mm'?'is-narrow':''}" data-receipt-size="${size}">${legacyReceipt(study,queue,cfg)}</div>`;
    const labels = jobOrderLabels();
    const mode = jobOrderMode();
    // Visit/Order id = the anchor item's accession. A sibling reprint (detail
    // response) carries visit_items but may lack visit_accession_number, so
    // resolve the anchor from the ordered item list before the row fallback.
    const visitId = study.visit_accession_number
      || (Array.isArray(study.visit_items) && study.visit_items.length ? study.visit_items[0].accession_number : null)
      || study.accession_number || '—';
    const items = jobOrderItems(study);
    // Density: tighten row padding/font as the items table grows so typical
    // 2–5 item visits keep the classic layout and larger visits fit before
    // the copy-height growth policy takes over (rows are never dropped).
    const densityClass = items.length >= 11 ? ' is-ultra' : items.length >= 6 ? ' is-compact' : '';
    const totals = jobOrderTotals(study, items);
    const money = (v) => RIS.formatCurrency(Number(v) || 0);
    const originalOf = (it) => (Number(it.original_price) > 0 ? Number(it.original_price) : (Number(it.price) || 0));
    const str = (v) => escape(String(v ?? '—'));
    // Radiology/lab pull the referring (تحويل) doctor; clinics show the treating one.
    const doctorName = mode.mode === 'clinic'
      ? (study.performing_provider_name || study.referring_doctor || '')
      : (study.referring_doctor || '');
    const copy = title => `
      <article class="configured-copy job-order-copy">
        <header class="job-order-header">
          <div class="jo-brand">
            <strong>${escape(cfg.center_name_ar || '')}</strong>
            ${cfg.center_name_en ? `<div class="jo-brand-en">${escape(cfg.center_name_en)}</div>` : ''}
          </div>
          <div class="jo-datetime">${escape(jobOrderDateTime(study.created_at))}</div>
          <div class="jo-visit">
            <span class="jo-visit-id">رقم الزيارة: <b>${str(visitId)}</b></span>
            <span class="jo-badge">${escape(title)}</span>
          </div>
        </header>
        <div class="jo-title-row">
          <span class="jo-title-box">Job Order</span>
          <span class="jo-title-id">${str(visitId)}</span>
        </div>
        <div class="jo-patient">
          <div>الاسم: <b>${str(study.full_name)}</b></div>
          <div>السن: <b>${str(study.age)}</b> <span class="jo-sep">|</span> التليفون: <b>${str(study.phone)}</b></div>
        </div>
        <table class="jo-table">
          <colgroup>
            <col style="width:12%"><col style="width:11%"><col style="width:26%"><col style="width:11%">
            <col style="width:10%"><col style="width:10%"><col style="width:10%"><col style="width:10%">
          </colgroup>
          <thead>
            <tr>
              <th>المستخدم</th>
              <th>${escape(labels.typeColumnLabel)}</th>
              <th>${escape(labels.itemColumnLabel)}</th>
              <th>الدفع</th>
              <th>السعر</th>
              <th>الخصم</th>
              <th>مدفوع</th>
              <th>متبقي</th>
            </tr>
          </thead>
          <tbody>
            ${items.map(it => `
              <tr>
                <td>${str(it.receptionist_name || study.receptionist_name)}</td>
                <td>${escape(jobOrderTypeLabel(it.modality))}</td>
                <td>${str(it.study_name)}</td>
                <td>${escape(RIS.paymentMethodLabel(it.payment_method))}</td>
                <td class="jo-num">${escape(money(originalOf(it)))}</td>
                <td class="jo-num">${escape(money(it.discount_amount))}</td>
                <td class="jo-num">${escape(money(it.paid_amount))}</td>
                <td class="jo-num">${escape(money(it.remaining_amount))}</td>
              </tr>`).join('')}
            <tr class="jo-totals">
              <td colspan="4" class="jo-total-label">المجموع</td>
              <td class="jo-num">${escape(money(totals.original_price))}</td>
              <td class="jo-num">${escape(money(totals.discount_amount))}</td>
              <td class="jo-num">${escape(money(totals.paid_amount))}</td>
              <td class="jo-num">${escape(money(totals.remaining_amount))}</td>
            </tr>
          </tbody>
        </table>
        <footer class="job-order-footer">
          <span class="jo-doctor">${escape(labels.treatingDoctorLabel)}: <b>${str(doctorName)}</b></span>
        </footer>
      </article>`;
    return `<div class="configured-receipt configured-wide ${size==='a5_half'?'is-single':''}${densityClass}" data-receipt-size="${size}">${copy('نسخة المريض')}${size==='a4_split'?'<div class="configured-cut"><span>✂ خط القص — نسخة المركز بالأسفل</span></div>'+copy('نسخة المركز'):''}</div>`;
  }
  function reportShell(study, doctor, override) {
    const cfg = settings(override), a5 = cfg.report_paper_size === 'A5';
    const wrap = document.createElement('div');
    wrap.innerHTML = legacyReport(study, doctor, cfg);
    const sheet = wrap.firstElementChild, inner = sheet.querySelector('.alamal-a4-inner');
    sheet.classList.add('configured-sheet','alamal-a4-page');
    sheet.classList.toggle('is-paper-a5', a5);
    sheet.style.setProperty('--paper-w', a5?'148mm':'210mm');
    sheet.style.setProperty('--paper-h', a5?'210mm':'297mm');
    sheet.dataset.reportSize = cfg.report_paper_size;
    const preprinted = cfg.print_mode === 'preprinted_paper';
    sheet.classList.toggle('is-preprinted', preprinted);
    if (preprinted) {
      sheet.querySelectorAll('.alamal-custom-letterhead-bg,.alamal-watermark,.alamal-dual-footer').forEach(node => node.remove());
      if (!sheet.querySelector('.contact-qr-overlay')) sheet.insertAdjacentHTML('beforeend', RIS.buildContactQrOverlayHtml(cfg));
      // Legacy header consists of a grid and its SVG divider, immediately before metadata.
      while (inner.firstElementChild && inner.firstElementChild.tagName !== 'TABLE') inner.firstElementChild.remove();
    }
    if (preprinted || (cfg.use_custom_letterhead && cfg.letterhead_path)) {
      const bottom = Math.max(Number(cfg.bottom_margin_mm) || 0, RIS.getReportQrSource(null, cfg) ? 27 : 0);
      inner.style.padding = `${cfg.top_margin_mm}mm ${a5?10:15}mm ${bottom}mm`;
      sheet.style.setProperty('--number-bottom', `${Math.max(1,bottom-4)}mm`);
    } else {
      inner.style.padding = '';
    }
    inner.lastElementChild.classList.add('configured-signature');
    const number = document.createElement('div'); number.className = 'configured-page-number'; sheet.appendChild(number);
    return sheet;
  }
  function stage() {
    const element = document.createElement('div');
    element.setAttribute('aria-hidden','true');
    element.style.cssText = 'position:absolute;left:-15000px;top:0;width:max-content;pointer-events:none;background:white;';
    document.body.appendChild(element); return element;
  }
  async function ready(element) {
    if (document.fonts?.ready) await document.fonts.ready;
    await Promise.all([...element.querySelectorAll('img')].map(image => new Promise(resolve => {
      if (image.complete) return resolve();
      image.addEventListener('load',resolve,{once:true}); image.addEventListener('error',resolve,{once:true});
    })));
    await new Promise(resolve => requestAnimationFrame(resolve));
  }
  // Range-based splitting retains inline styles, RTL text, list/table ancestors and
  // every character. Page boundaries are measured on DOM before rasterizing to PDF.
  function prefixRange(root, length) {
    const range = document.createRange(); range.selectNodeContents(root);
    if (length >= root.textContent.length) return range;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node, remaining = length;
    while ((node = walker.nextNode())) {
      if (remaining <= node.length) { range.setEnd(node,remaining); return range; }
      remaining -= node.length;
    }
    return range;
  }
  async function paginate(study, doctor, override, { reserveApprovalSpace = false } = {}) {
    const cfg = settings(override), host = stage();
    try {
      const unsignedPreview = reserveApprovalSpace && !RIS.resolveSignatureForStudy(study, doctor, cfg).signed;
      const template = reportShell(unsignedPreview ? { ...study, include_signature: true } : study, doctor, cfg);
      const source = document.createElement('div');
      source.innerHTML = RIS.sanitizeReportHtml(study.report_text || '<p>No report findings recorded.</p>');
      host.appendChild(template);
      await ready(host);
      const pages = [];
      while (source.childNodes.length) {
        const page = template.cloneNode(true), body = page.querySelector('.report-rendered');
        body.innerHTML = ''; host.appendChild(page);
        // Always reserve room for the signature; show it on the final page only.
        page.querySelector('.configured-signature').style.visibility = 'hidden';
        const fits = () => body.scrollHeight <= body.clientHeight + 1 && body.scrollWidth <= body.clientWidth + 1;
        if (body.clientHeight < 24) throw new Error('هوامش الورق لا تترك مساحة كافية للتقرير. قلّل الهوامش في إعدادات المنشأة.');
        body.innerHTML = source.innerHTML;
        if (fits()) { source.replaceChildren(); }
        else {
          const length = source.textContent.length;
          let low = 0, high = length;
          while (low < high) {
            const mid = Math.ceil((low+high)/2);
            body.replaceChildren(prefixRange(source,mid).cloneContents());
            if (fits()) low = mid; else high = mid-1;
          }
          if (low === 0) throw new Error('يوجد عنصر أو تنسيق أعرض من مساحة الصفحة؛ قلّل حجم الخط أو عرض الجدول أو الهوامش.');
          // Prefer the last paragraph/list item boundary if it uses >= half a page;
          // otherwise split on a word boundary, including very long paragraphs.
          const text = source.textContent;
          let cut = low;
          const blockWalker = document.createTreeWalker(source,NodeFilter.SHOW_TEXT);
          let textNode, offset = 0, blockEnd = 0;
          while ((textNode = blockWalker.nextNode())) {
            offset += textNode.length;
            if (offset > low) break;
            if (textNode.parentElement?.matches('p,li,h1,h2,h3,h4,td,div') && textNode === textNode.parentElement.lastChild) blockEnd = offset;
          }
          if (blockEnd > low*0.55) cut = blockEnd;
          else {
            const before = text.slice(0,low), lastSpace = Math.max(before.lastIndexOf(' '),before.lastIndexOf('\n'));
            if (lastSpace > low*0.7) cut = lastSpace+1;
          }
          const range = prefixRange(source,cut);
          body.replaceChildren(range.cloneContents()); range.deleteContents();
          // Remove empty ancestors left at the range boundary, not visible content.
          while (source.firstChild && !source.firstChild.textContent && source.firstChild.nodeType !== Node.TEXT_NODE && !source.firstChild.querySelector?.('br,hr')) source.firstChild.remove();
        }
        pages.push(page);
        if (pages.length > 300) throw new Error('التقرير يتجاوز 300 صفحة؛ قسّمه إلى تقارير أصغر.');
      }
      if (!pages.length) { const page = template.cloneNode(true); page.querySelector('.report-rendered').innerHTML=''; pages.push(page); }
      pages[pages.length-1].querySelector('.configured-signature').style.visibility = unsignedPreview ? 'hidden' : 'visible';
      const signatureName = String(doctor || '').trim();
      pages.forEach((page,index) => {
        const number = page.querySelector('.configured-page-number');
        // Footer on every printed page: radiologist signature + page X of Y.
        number.textContent = signatureName
          ? `صفحة ${index+1} من ${pages.length} · ${signatureName}`
          : `صفحة ${index+1} من ${pages.length}`;
        number.setAttribute('dir','auto');
      });
      return pages;
    } finally {host.remove();}
  }
  async function execute(html, mode) {
    const host = document.getElementById('printHost') || Object.assign(document.createElement('div'),{id:'printHost'});
    if (!host.isConnected) document.body.appendChild(host);
    host.innerHTML = html;
    const receiptEl = host.querySelector('[data-receipt-size]'), sheet = host.querySelector('[data-report-size]');
    let pageRule, className;
    document.body.classList.remove('print-mode-receipt','print-mode-receipt-58','print-mode-receipt-a4','print-mode-receipt-a5','print-mode-report','print-mode-report-a5','print-mode-pdf');
    if (mode === 'receipt') {
      const size = receiptEl?.dataset.receiptSize || settings().receipt_paper_size;
      // printHost is display:none on screen, so measure on a visible off-screen stage.
      const measure = stage(); measure.innerHTML = html;
      let height;
      try { await ready(measure); height = Math.ceil(measure.firstElementChild.scrollHeight/mm) + 2; }
      finally { measure.remove(); }
      pageRule = size === 'a4_split' ? '210mm 297mm' : size === 'a5_half' ? '210mm 148mm' : `${size==='thermal_58mm'?58:80}mm ${height}mm`;
      className = {'a4_split':'print-mode-receipt-a4','a5_half':'print-mode-receipt-a5','thermal_58mm':'print-mode-receipt-58','thermal_80mm':'print-mode-receipt'}[size];
    } else {
      const size = sheet?.dataset.reportSize || settings().report_paper_size;
      pageRule = size + ' portrait'; className = size === 'A5' ? 'print-mode-report-a5' : 'print-mode-report';
    }
    document.body.classList.add(className);
    let pageStyle = document.getElementById('dynamicPrintPageStyle');
    if (!pageStyle) {pageStyle = document.createElement('style');pageStyle.id='dynamicPrintPageStyle';document.head.appendChild(pageStyle);}
    pageStyle.textContent = `@page {size:${pageRule};margin:0;}`;
    await ready(host);
    window.print();
  }
  // Print rasterized PDF pages (canvases from RIS.renderPdfPages) exactly as they
  // will appear on paper — same approach as approved-print.html: one canvas per
  // section, @page margin 0, section width = the PDF's physical page width.
  // The preview keeps its canvases: each one is copied (drawImage) because
  // cloneNode does not duplicate bitmap content.
  async function printCanvasPages(canvases) {
    if (!Array.isArray(canvases) || !canvases.length || canvases.some(canvas => !canvas || !canvas.width)) {
      throw new Error('لا توجد صفحات جاهزة للطباعة؛ أعد فتح المعاينة.');
    }
    const host = document.getElementById('printHost') || Object.assign(document.createElement('div'),{id:'printHost'});
    if (!host.isConnected) document.body.appendChild(host);
    host.innerHTML = '';
    document.body.classList.remove('print-mode-receipt','print-mode-receipt-58','print-mode-receipt-a4','print-mode-receipt-a5','print-mode-report','print-mode-report-a5','print-mode-pdf');
    document.body.classList.add('print-mode-pdf');
    for (const source of canvases) {
      const section = document.createElement('section');
      section.className = 'print-page';
      const widthMm = Number(source.dataset?.pageWidthMm) || 210;
      section.style.setProperty('--page-width', widthMm + 'mm');
      const copy = document.createElement('canvas');
      copy.dir = 'ltr';
      copy.width = source.width;
      copy.height = source.height;
      const context = copy.getContext('2d');
      if (context) { context.direction = 'ltr'; context.drawImage(source, 0, 0); }
      section.appendChild(copy);
      host.appendChild(section);
    }
    let pageStyle = document.getElementById('dynamicPrintPageStyle');
    if (!pageStyle) {pageStyle = document.createElement('style');pageStyle.id='dynamicPrintPageStyle';document.head.appendChild(pageStyle);}
    pageStyle.textContent = `@page {size:auto;margin:0;}`;
    await ready(host);
    window.print();
    // window.print() blocks until the dialog closes: drop the canvas copies so a
    // long medical file does not keep duplicate bitmaps alive after printing.
    host.innerHTML = '';
  }
  let previewRevision = 0, closeCurrentPreview = null;
  async function preview(html, title, mode, share = null, onPrint = null) {
    if (closeCurrentPreview) closeCurrentPreview();
    const overlay = document.createElement('div'); overlay.className='configured-preview';overlay.id='configuredPrintPreview';
    overlay.setAttribute('role','dialog'); overlay.setAttribute('aria-modal','true');overlay.setAttribute('aria-label', title);
    const waButton = share ? `<button type="button" data-share-wa class="px-4 py-2 font-bold text-white bg-emerald-600 hover:bg-emerald-700 rounded-md">مشاركة واتساب</button> ` : '';
    overlay.innerHTML=`<section><nav><strong>${escape(title)}</strong><span>${waButton}<button type="button" data-print class="btn-atelier-primary px-4 py-2">طباعة</button> <button type="button" data-close class="px-4 py-2">إغلاق</button></span><small>طباعة 100% دون ترويسات المتصفح — اختر المقاس نفسه في الطابعة.</small></nav><main>${html}</main></section>`;
    const previous = document.activeElement;
    const keydown = event => {
      if (event.key==='Escape') close();
      if (event.key==='Tab') {
        const buttons=[...overlay.querySelectorAll('button')];
        if(event.shiftKey && document.activeElement===buttons[0]) {event.preventDefault();buttons.at(-1).focus();}
        else if(!event.shiftKey && document.activeElement===buttons.at(-1)) {event.preventDefault();buttons[0].focus();}
      }
    };
    const close = () => {overlay.remove();document.removeEventListener('keydown',keydown);previous?.focus();closeCurrentPreview=null;};
    closeCurrentPreview = close;
    overlay.querySelector('[data-close]').onclick=close;
    overlay.onclick=event=>{if(event.target===overlay) close();};
    // window.print() (and any afterprint event) only tells us the dialog
    // CLOSED — never that paper actually came out. Recording — and with it the
    // server-side receipt lock — therefore requires an explicit confirmation
    // after the dialog closes. A cancelled/unconfirmed attempt records
    // nothing and locks nothing; the in-flight guard + disabled button make
    // one print attempt record at most once (reprints stay authorized and
    // record again on their own confirmation).
    let printAttemptInFlight = false;
    overlay.querySelector('[data-print]').onclick=async ()=>{
      if (printAttemptInFlight) return;
      printAttemptInFlight = true;
      const printButton = overlay.querySelector('[data-print]');
      if (printButton) printButton.disabled = true;
      try {
        await execute(html,mode);
        if (typeof onPrint !== 'function') return;
        let printed = false;
        try { printed = window.confirm('هل تمت طباعة الإيصال بنجاح؟'); } catch (_) { printed = false; }
        if (!printed) {
          RIS.showToast('لم يتم تأكيد نجاح الطباعة؛ لن يتم تسجيل الطباعة أو قفل بيانات الزيارة. أعد الطباعة وضغط «نعم» عند التأكيد.', 'info', 5000);
          return;
        }
        await onPrint();
      } catch (error) {
        RIS.showToast(error.message,'error');
      } finally {
        printAttemptInFlight = false;
        if (printButton) printButton.disabled = false;
      }
    };
    // Smart WhatsApp share for the receipt: real PDF File → native share on
    // mobile / auto-download + wa.me chat on desktop (unified in common.js).
    const waShareBtn = overlay.querySelector('[data-share-wa]');
    if (waShareBtn && share) {
      waShareBtn.onclick = async (event) => {
        const button = event.currentTarget;
        const label = button.textContent;
        button.disabled = true; button.textContent = 'جاري التجهيز…';
        try {
          const result = await RIS.shareReceiptPdfViaWhatsApp({ ...share, html: share.html() });
          if (result.mode === 'shared') RIS.showToast('تمت مشاركة الإيصال عبر واتساب بنجاح', 'success');
          else if (result.mode === 'cancelled') RIS.showToast('تم إلغاء المشاركة', 'info', 2200);
          else if (result.mode === 'queued') RIS.showToast('تم حفظ الإيصال في «واتساب مؤجل» — سيُرسل عند عودة الاتصال', 'success', 4500);
        } catch (error) { RIS.showToast(error.message, 'error'); }
        finally { button.disabled = false; button.textContent = label; }
      };
    }
    document.addEventListener('keydown',keydown);document.body.appendChild(overlay);overlay.querySelector('button').focus();
  }
  const documentHtml = pages => `<div class="alamal-a4-document">${pages.map(page=>page.outerHTML).join('')}</div>`;
  async function printReport(study,doctor='',override) {
    const cfg = override ? settings(override) : settings(await RIS.loadCenterSettings(true));
    const pages = await paginate(study,doctor,cfg); await execute(documentHtml(pages),'report');
  }
  // Record a printed receipt on the server and refresh the reception table
  // through the shared ris:receipt-printed event. `scope` matches the
  // document that was issued: the visit-wide Job Order locks the whole visit,
  // while the legacy single-study thermal receipt ('study') locks only the
  // study it actually printed — siblings were never shown on that paper.
  function recordReceiptPrinted(study, options = {}) {
    if (!study || !study.id) return Promise.resolve();
    const scope = options.scope === 'study' ? 'study' : 'visit';
    const payload = { scope };
    if (options.printed_visit_total !== undefined && options.printed_visit_total !== null && options.printed_visit_total !== '') {
      payload.printed_visit_total = options.printed_visit_total;
    }
    // Pass the payload as an OBJECT: apiFetch then sets
    // `Content-Type: application/json` (a pre-stringified body would go out
    // as text/plain, express.json() would skip it, and the server would fall
    // back to scope 'visit' — locking sibling studies on a thermal receipt).
    return RIS.apiFetch(`/api/studies/${encodeURIComponent(study.id)}/receipt-printed`, {
      method: 'POST',
      body: payload
    })
      .then((resp) => {
        if (resp && resp.study) {
          study.receipt_printed_count = resp.study.receipt_printed_count;
          study.receipt_locked = resp.study.receipt_locked;
        } else {
          study.receipt_printed_count = (Number(study.receipt_printed_count) || 0) + 1;
          study.receipt_locked = true;
        }
        if (resp && resp.stale_print) {
          RIS.showToast('تنبيه: تغيرت الأسعار بعد معاينة الإيصال؛ الأوراق المطبوعة تحتوي بيانات قديمة. أعد الطباعة لتطابق الحالة.', 'warning', 6000);
        }
        window.dispatchEvent(new CustomEvent('ris:receipt-printed', { detail: { study_id: study.id, study } }));
      })
      .catch(() => {
        RIS.showToast('تمت الطباعة، لكن تعذر تسجيلها على الخادم؛ سجّل الطباعة من جديد لقفل بيانات الزيارة.', 'warning', 4500);
      });
  }
  async function previewReceipt(study,queue,override) {
    try {
      const cfg = override ? settings(override) : settings(await RIS.loadCenterSettings(true));
      const paperWidthMm = { a4_split: 210, a5_half: 210, thermal_80mm: 80, thermal_58mm: 58 }[cfg.receipt_paper_size] || 210;
      // Recording scope follows the issued PAPER: thermal always prints one
      // study (its legacy single-study layout — including right after
      // multi-item registration, where the response carries `items`, not
      // `visit_items`), while the A4/A5 Job Order prints the whole visit.
      const thermal = String(cfg.receipt_paper_size || '').startsWith('thermal');
      const scope = thermal ? 'study' : 'visit';
      const printedVisitTotal = scope === 'visit'
        ? (study.visit_totals && study.visit_totals.price !== undefined ? study.visit_totals.price : study.price)
        : study.price;
      await preview(
        receipt(study,queue,cfg),
        `معاينة الإيصال — ${cfg.receipt_paper_size}`,
        'receipt',
        { study, queue, paperWidthMm, html: () => receipt(study, queue, cfg) },
        () => recordReceiptPrinted(study, { scope, printed_visit_total: printedVisitTotal })
      );
    } catch(error) {RIS.showToast(error.message,'error');}
  }
  async function previewReport(study,doctor='') {
    try {
      const revision = ++previewRevision, cfg = settings(await RIS.loadCenterSettings(true));
      const pages = await paginate(study, doctor, cfg, { reserveApprovalSpace: true });
      if (revision===previewRevision) await preview(documentHtml(pages),`معاينة التقرير — ${cfg.report_paper_size} — ${pages.length} صفحة`,'report');
    } catch(error) {RIS.showToast(error.message,'error');}
  }
  // Unified Case PDF export — now built with the local pdf-lib merge engine
  // (print-engine.js): report pages first, then organized exam-image pages
  // (patient name + accession), then attached PDF documents — one final file.
  // The legacy html2canvas/jsPDF rasterizer was replaced by this engine.
  async function pdf(studies, options={}) {
    if (!Array.isArray(studies) || !studies.length || studies.some(study=>!study?.id)) throw new Error('بيانات الحالة غير مكتملة.');
    if (typeof RIS.buildUnifiedCasePdf !== 'function') throw new Error('مكوّن تصدير PDF الموحّد (print-engine) غير متاح. حدّث الصفحة ثم أعد المحاولة.');
    const progress = options.onProgress || (()=>{});
    const result = await RIS.buildUnifiedCasePdf(studies, { ...options, onProgress: progress });
    // Preserve the legacy download contract: download unless the caller opens
    // the blob itself (options.open === true) or explicitly opts out.
    if (options.open !== true && options.download !== false && result && result.blob) {
      const url = URL.createObjectURL(result.blob);
      const link = document.createElement('a');
      link.href = url; link.download = result.filename || 'case.pdf';
      document.body.appendChild(link); link.click(); link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    }
    return result;
  }
  // Open a generated PDF blob in a new tab for immediate printing.
  // Generate the Unified Case PDF (report + images + attached PDF pages) and open it for printing.
  RIS.openUnifiedCasePdf = async (study, options={}) => {
    const result = await pdf([study], {...options, open:true});
    if (result && result.blob) RIS.openPdfBlob(result.blob, result.filename);
    return result;
  };
  // Generate the compiled PDF blob only (no open, no browser download) — used by the Print/Export options modal.
  RIS.compileCasePdf = async (study, options={}) => pdf([study], {...options, open:true});
  const priorReportModal = RIS.openPriorReportModal;
  RIS.openPriorReportModal = (study,options) => {
    priorReportModal(study,options);
    const button=document.querySelector('#risPriorReportModal [data-prior-action="print"]');
    if(button) {
      const hasApprovedPdf = Boolean(study && study.status === 'completed' && (study.approved_pdf_revision || study.comprehensive_pdf_url));
      button.textContent = hasApprovedPdf ? 'طباعة PDF المعتمد' : 'طباعة حسب إعدادات المنشأة';
      button.addEventListener('click',event=>{
        event.stopImmediatePropagation();
        if (hasApprovedPdf) {
          RIS.openApprovedPrint(study);
          return;
        }
        printReport(study).catch(error=>RIS.showToast(error.message,'error'));
      },true);
    }
  };
  // NOTE: the smart WhatsApp delivery lives entirely in RIS.openSelectiveWhatsAppModal
  // (common.js). The page-local override that used to re-attach a second send handler
  // (stopImmediatePropagation cannot cancel the base handler — at-target listeners run
  // in registration order) caused DOUBLE sends, so it was removed.
  RIS.buildThermalReceiptHtml = receipt;
  RIS.previewThermalReceipt = previewReceipt;
  RIS.previewConfiguredReceipt = previewReceipt;
  RIS.buildA4ReportHtml = (study,doctor='',override) => reportShell(study,doctor,override).outerHTML;
  RIS.previewA4Report = previewReport;
  RIS.executePrint = execute;
  RIS.printCanvasPages = printCanvasPages;
  RIS.printConfiguredReport = printReport;
  RIS.generateUnifiedCasePdf = (study,options) => pdf([study],options);
  RIS.generateMultiStudyCasePdf = pdf;
  RIS.paginateConfiguredReport = paginate;
})();
