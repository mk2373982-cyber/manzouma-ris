// Shared printing layer: one print-ui.js for every page, and a unified case PDF
// that refuses to save an incomplete medical file.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const { runPageScripts } = require('./helpers/page');

const root = path.resolve(__dirname, '..');
const PAGES = ['index.html', 'doctor.html', 'admin.html'];
const read = file => fs.readFileSync(path.join(root, 'public', file), 'utf8');

// A window with the page's own scripts (common.js, print-engine.js, print-ui.js)
// and small stand-ins for the vendor bundles that jsdom cannot run.
function printWindow(page, { fetchImpl } = {}) {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/', runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  const added = [];
  w.fetch = fetchImpl || (async () => new w.Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }));
  w.html2canvas = async () => ({ width: 10, height: 10, toBlob: cb => cb({ arrayBuffer: async () => new Uint8Array([0xff, 0xd8]).buffer }) });
  w.PDFLib = { PDFDocument: {
    create: async () => ({
      embedJpg: async () => ({}),
      addPage: page => { const p = page && !Array.isArray(page) ? page : { getWidth: () => 1, getHeight: () => 1, drawImage() {} }; added.push(p); return p; },
      copyPages: async (_doc, indices) => indices.map(i => ({ copied: i })),
      save: async () => new Uint8Array([37, 80, 68, 70])
    }),
    load: async bytes => {
      if (!bytes.length || bytes[0] !== 37) throw new Error('bad pdf');
      return { getPageIndices: () => [0, 1] };
    }
  } };
  // jsdom never decodes images: treat "ok" URLs as loaded, everything else as broken.
  Object.defineProperty(w.HTMLImageElement.prototype, 'naturalWidth', { configurable: true, get() { return /\/ok-\d/.test(this.src) ? 100 : 0; } });
  Object.defineProperty(w.HTMLImageElement.prototype, 'complete', { configurable: true, get() { return true; } });
  runPageScripts(w, read(page), { only: script => Boolean(script.src) });
  return { w, dom, added };
}

test('every page loads the single shared print layer and no page-local copy', () => {
  const engine = read('print-engine.js'), ui = read('print-ui.js');
  assert.match(ui, /function reportShell/);
  for (const page of PAGES) {
    const html = read(page);
    assert.doesNotMatch(html, /function reportShell|function paginate\(/, `${page} must not embed its own print adapter`);
    const order = ['common.js', '/vendor/pdf-lib.js', 'print-engine.js', 'print-ui.js'].map(src => html.indexOf(`<script src="${src}"></script>`));
    assert.ok(order.every(index => index > 0), `${page} loads ${order}`);
    assert.ok(order[0] < order[2] && order[2] < order[3], `${page}: common.js → print-engine.js → print-ui.js`);
  }
  assert.ok(engine.includes('buildUnifiedCasePdf'));
});

test('report and receipt markup is identical whichever page prints it', () => {
  const study = { id: 7, full_name: 'مريض تجريبي', accession_number: 'ACC-7', study_name: 'CT', modality: 'CT', status: 'completed',
    report_text: '<p>Findings</p>', price: 100, paid_amount: 40, created_at: '2026-12-02 08:00:00' };
  const cfg = { center_name: 'Center', report_paper_size: 'A4', receipt_paper_size: 'thermal_80mm', print_mode: 'preprinted_paper',
    social_qr_mode: 'url', social_qr_path: '/uploads/branding/qr.png', top_margin_mm: 30, bottom_margin_mm: 10 };
  const outputs = PAGES.map(page => {
    const { w, dom } = printWindow(page);
    try {
      for (const name of ['printConfiguredReport', 'previewA4Report', 'paginateConfiguredReport', 'generateUnifiedCasePdf',
        'generateMultiStudyCasePdf', 'compileCasePdf', 'openUnifiedCasePdf', 'previewConfiguredReceipt', 'executePrint']) {
        assert.equal(typeof w.RIS[name], 'function', `${page}: RIS.${name}`);
      }
      return { report: w.RIS.buildA4ReportHtml(study, 'Dr. A', cfg), receipt: w.RIS.buildThermalReceiptHtml(study, 3, cfg) };
    } finally { dom.window.close(); }
  });
  assert.match(outputs[0].report, /contact-qr-overlay/);
  for (let i = 1; i < outputs.length; i++) assert.deepEqual(outputs[i], outputs[0], `${PAGES[i]} differs from ${PAGES[0]}`);
});

test('unified PDF refuses to save when an exam image or archive file cannot be included', async () => {
  const study = { id: 3, full_name: 'Patient', accession_number: 'A-3', study_name: 'MRI', status: 'completed' };
  const pdfBytes = new Uint8Array([37, 80, 68, 70, 45]);
  const fetchImpl = async url => String(url).includes('missing')
    ? new Response('gone', { status: 404 })
    : new Response(pdfBytes, { status: 200, headers: { 'content-type': 'application/pdf' } });
  for (const page of PAGES) {
    const { w, dom } = printWindow(page, { fetchImpl });
    try {
      const ok = await w.RIS.compileCasePdf(study, { content: 'images', images: [{ url: '/api/studies/3/images/ok-1.webp' }, { url: '/api/studies/3/images/ok-2.webp' }],
        documents: [] });
      assert.equal(ok.imageCount, 2, page);
      assert.equal(ok.filename, 'Patient_MRI.pdf');

      await assert.rejects(w.RIS.compileCasePdf(study, { content: 'images', images: [{ url: '/api/studies/3/images/ok-1.webp' }, { url: '/api/studies/3/images/damaged.webp' }],
        documents: [] }), /تعذر تحميل إحدى صور الفحص/, `${page}: broken image`);

      const withArchive = await w.RIS.compileCasePdf(study, { content: 'documents', images: [], documents: [],
        extraDocuments: [{ url: '/api/patients/1/archives/old.pdf' }] });
      assert.equal(withArchive.documentCount, 1, page);
      assert.equal(withArchive.pageCount, 2, page);

      await assert.rejects(w.RIS.compileCasePdf(study, { content: 'documents', images: [], documents: [],
        extraDocuments: [{ url: '/api/patients/1/archives/old.pdf' }, { url: '/api/patients/1/archives/missing.pdf' }] }),
      /تعذر دمج أحد ملفات أرشيف المريض/, `${page}: missing archive file`);
    } finally { dom.window.close(); }
  }
});

test('frozen-PDF canvas pages print one canvas per page at true paper size', async () => {
  const { w, dom } = printWindow('doctor.html');
  try {
    let prints = 0;
    w.print = () => {
      prints++;
      const host = w.document.getElementById('printHost');
      const sections = [...host.querySelectorAll('section.print-page')];
      assert.equal(sections.length, 2);
      assert.match(w.document.getElementById('dynamicPrintPageStyle').textContent, /@page \{size:auto;margin:0;\}/);
      assert.equal(w.document.body.classList.contains('print-mode-pdf'), true);
    };
    const canvases = [0, 1].map(() => {
      const canvas = w.document.createElement('canvas');
      canvas.width = 1190; canvas.height = 1684;
      canvas.dataset.pageWidthMm = '210';
      return canvas;
    });
    await w.RIS.printCanvasPages(canvases);
    assert.equal(prints, 1);
    // Duplicate bitmaps are dropped once the (blocking) print dialog closes.
    assert.equal(w.document.getElementById('printHost').children.length, 0);
    // The preview keeps its own canvases intact for further review.
    assert.equal(canvases.every(canvas => canvas.width === 1190), true);
  } finally { dom.window.close(); }
});

test('printCanvasPages refuses to print an empty or broken preview', async () => {
  const { w, dom } = printWindow('doctor.html');
  try {
    await assert.rejects(w.RIS.printCanvasPages([]), /لا توجد صفحات جاهزة للطباعة/);
    const broken = w.document.createElement('canvas');
    broken.width = 0;
    await assert.rejects(w.RIS.printCanvasPages([broken]), /لا توجد صفحات جاهزة للطباعة/);
  } finally { dom.window.close(); }
});
