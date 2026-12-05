// The review dialog must preview the frozen approval PDF itself (report pages +
// image pages + attachments) so what the doctor sees is exactly what every
// printer prints — with the HTML page renderer kept only as a fallback.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const REVIEW_URL = '/api/studies/1/report-review/11111111-2222-3333-4444-555555555555.pdf';

async function openReviewDialog({ pdfFails = false } = {}) {
  const dom = new JSDOM('<div id="reportEditor"><p>Reviewed normal examination.</p></div>', {
    url: 'http://localhost/', runScripts: 'outside-only', pretendToBeVisual: true
  });
  const w = dom.window;
  const calls = { renderPdfPages: 0, paginate: 0, buildA4: 0, printCanvas: 0, executePrint: 0, api: [] };
  const prepared = { id: '11111111-2222-3333-4444-555555555555', url: REVIEW_URL, page_count: 2, sha256: 'ab', expires_in: 3600 };
  w.RIS = {
    escapeHtml: value => String(value),
    showToast: () => {},
    apiFetch: async (url, options) => {
      calls.api.push({ url, method: options?.method, body: options?.body });
      if (options?.method === 'PUT') return { id: 1, status: 'completed', approved_pdf_revision: 'r1' };
      return prepared;
    },
    renderPdfPages: async (url, options) => {
      calls.renderPdfPages += 1;
      assert.equal(url, REVIEW_URL);
      if (pdfFails) throw new Error('pdf viewer unavailable');
      const canvases = [];
      for (let number = 1; number <= 2; number++) {
        const canvas = w.document.createElement('canvas');
        canvas.width = 1190; canvas.height = 1684;
        canvas.dataset.pageWidthMm = '210';
        canvases.push(canvas);
        options.onPage(canvas, number, 2);
      }
      return canvases;
    },
    paginateConfiguredReport: async () => {
      calls.paginate += 1;
      const page = w.document.createElement('div');
      page.className = 'alamal-a4-page configured-sheet';
      page.innerHTML = '<p>HTML fallback page</p>';
      return [page];
    },
    buildA4ReportHtml: () => { calls.buildA4 += 1; return '<div class="alamal-a4-sheet">single</div>'; },
    printCanvasPages: async canvases => { calls.printCanvas += 1; calls.printedCanvases = canvases; },
    executePrint: html => { calls.executePrint += 1; calls.executePrintHtml = html; }
  };
  w.open = () => null;
  w.eval(fs.readFileSync(path.resolve(__dirname, '../public/doctor-workflow.js'), 'utf8'));
  const workflow = w.RISDoctorWorkflow.create({
    current: () => ({ id: 1, status: 'in_progress', full_name: 'Test Patient', patient_code: '1001' }),
    html: () => w.document.getElementById('reportEditor').innerHTML,
    baseline: () => '',
    signature: () => 'د. تجربة',
    onApproved: async () => {}
  });
  await workflow.review();
  const waitFor = async condition => {
    for (let i = 0; i < 200; i++) {
      if (condition()) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error('condition not met');
  };
  await waitFor(() => !w.document.querySelector('#risWorkflowDialog [data-loading]').hidden === false);
  return { w, calls, workflow, waitFor };
}

const dialog = w => w.document.getElementById('risWorkflowDialog');

test('review preview renders the frozen approval PDF pages and prints those exact pages', async () => {
  const { w, calls, waitFor } = await openReviewDialog();
  try {
    assert.equal(calls.renderPdfPages, 1, 'review must render the frozen review PDF');
    assert.equal(calls.paginate, 0, 'HTML re-rendering must not run when the PDF preview works');
    const host = dialog(w).querySelector('[data-preview]');
    const pages = host.querySelectorAll('section.print-page canvas');
    assert.equal(pages.length, 2, 'the preview shows one canvas per frozen PDF page');
    assert.match(dialog(w).querySelector('[data-summary]').textContent, /مطابقة/);
    // Printing the preview must print the same canvas pages, not re-render HTML.
    dialog(w).querySelector('[data-print-preview]').click();
    await waitFor(() => calls.printCanvas === 1);
    assert.equal(calls.printedCanvases.length, 2);
    assert.equal(calls.executePrint, 0);
  } finally { w.close(); }
});

test('when the PDF viewer cannot run, the dialog falls back to HTML pages and HTML printing', async () => {
  const { w, calls, waitFor } = await openReviewDialog({ pdfFails: true });
  try {
    assert.equal(calls.renderPdfPages, 1);
    assert.equal(calls.paginate, 1, 'fallback renders the discrete HTML pages');
    const host = dialog(w).querySelector('[data-preview]');
    assert.equal(host.querySelectorAll('.alamal-a4-page').length, 1);
    assert.equal(host.querySelectorAll('canvas').length, 0);
    dialog(w).querySelector('[data-print-preview]').click();
    await waitFor(() => calls.executePrint === 1);
    assert.equal(calls.printCanvas, 0);
    assert.match(calls.executePrintHtml, /alamal-a4-document/);
  } finally { w.close(); }
});

test('approval still commits the reviewed PDF via review_id after the PDF preview', async () => {
  const { w, calls, waitFor } = await openReviewDialog();
  try {
    const check = dialog(w).querySelector('[data-reviewed]');
    assert.equal(check.disabled, false);
    check.checked = true;
    check.dispatchEvent(new w.Event('change'));
    const approve = dialog(w).querySelector('[data-approve]');
    assert.equal(approve.disabled, false);
    approve.click();
    await waitFor(() => !dialog(w));
    const put = calls.api.find(item => item.method === 'PUT');
    assert.ok(put, 'approval must call PUT /report');
    assert.equal(put.body.review_id, '11111111-2222-3333-4444-555555555555');
    assert.equal(put.body.signature_name, 'د. تجربة');
  } finally { w.close(); }
});
