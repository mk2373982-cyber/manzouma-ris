'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const { makeDocx } = require('../report-documents');
const { startTestServer } = require('./helpers/server');
const { runPageScripts } = require('./helpers/page');
const fetch = require('./helpers/fetch');

test('doctor accepts Word drops in editor, import button and attachment zone through the Word importer', { timeout: 60000 }, async t => {
  const { base, call, login } = await startTestServer(t, { RIS_SOFFICE_PATH: '/nonexistent/soffice' });
  const cookie = await login('admin', 'testadmin');
  const study = (await call('/api/studies', { cookie, method: 'POST', expected: 201,
    body: { full_name: 'Word drop test', modality: 'CT', study_name: 'CT head', price: 0, paid_amount: 0 } })).data;
  const html = fs.readFileSync(path.resolve(__dirname, '../public/doctor.html'), 'utf8');
  const dom = new JSDOM(html, { url: base + '/doctor.html', runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window, errors = [], toasts = [], requests = [];
  w.addEventListener('error', event => errors.push(String(event.error || event.message)));
  w.FormData = FormData;
  w.fetch = (url, options = {}) => {
    if ((options.method || 'GET').toUpperCase() !== 'GET') requests.push(String(url));
    return fetch(new URL(url, base), { ...options, headers: { ...options.headers, cookie } });
  };
  w.EventSource = class { addEventListener() {} close() {} };
  async function waitFor(fn) {
    for (let i = 0; i < 400; i++) {
      if (fn()) return;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error('UI timeout: ' + errors.join('; ') + ' / ' + JSON.stringify(toasts));
  }
  function drop(id, files) {
    const event = new w.Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'dataTransfer', { value: { files, types: ['Files'] } });
    w.document.getElementById(id).dispatchEvent(event);
    assert.equal(event.defaultPrevented, true);
  }
  const countImports = () => requests.filter(url => url.endsWith('/word-import')).length;
  try {
    runPageScripts(w, html);
    await waitFor(() => w.document.querySelector(`[data-study-id="${study.id}"]`));
    w.document.querySelector(`[data-study-id="${study.id}"]`).click();
    w.document.querySelector('[data-editor="system"]').click();
    w.RIS.showToast = (...args) => toasts.push(args);
    w.RIS.showConfirmModal = async () => true;
    const editor = w.document.getElementById('reportEditor');
    editor.innerHTML = '<p>Existing unsaved text</p>';
    for (const [index, target] of ['reportEditor', 'importDocxBtn', 'docDropzone'].entries()) {
      const marker = `Imported Word result ${index}`;
      const bytes = await makeDocx(study, { print_mode: 'preprinted_paper' }, `<p>${marker}</p>`, '', {});
      const file = new File([bytes], 'edited.DOCX', { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
      const before = countImports();
      drop(target, [file]);
      await waitFor(() => editor.textContent.includes(marker) && !w.document.getElementById('importDocxBtn').disabled);
      assert.equal(countImports(), before + 1);
      assert.equal((await call(`/api/studies/${study.id}`, { cookie })).data.report_text.includes(marker), true);
    }
    assert.equal(requests.filter(url => url.endsWith('/images')).length, 0, 'DOCX never enters attachment upload');
    const before = countImports(), original = editor.innerHTML;
    drop('docDropzone', [new File(['x'], 'one.docx'), new File(['x'], 'scan.pdf')]);
    assert.match(toasts.at(-1)[0], /واحدًا فقط/);
    drop('reportEditor', [new File(['x'], 'legacy.doc')]);
    assert.match(toasts.at(-1)[0], /docx/);
    drop('importDocxBtn', [new File([new Uint8Array(10 * 1024 * 1024 + 1)], 'large.docx')]);
    assert.match(toasts.at(-1)[0], /10/);
    w.RIS.showConfirmModal = async () => false;
    drop('reportEditor', [new File(['x'], 'cancelled.docx')]);
    await waitFor(() => !w.document.getElementById('importDocxBtn').disabled);
    assert.equal(countImports(), before);
    assert.equal(editor.innerHTML, original);
    let resolveConfirmation;
    w.RIS.showConfirmModal = () => new Promise(resolve => { resolveConfirmation = resolve; });
    drop('reportEditor', [new File(['x'], 'waiting.docx')]);
    drop('docDropzone', [new File(['x'], 'duplicate.docx')]);
    assert.match(toasts.at(-1)[0], /انتظر/);
    resolveConfirmation(false);
    await waitFor(() => !w.document.getElementById('importDocxBtn').disabled);
    assert.equal(countImports(), before);
    // A failed request is visible and cannot destroy the current draft.
    w.RIS.showConfirmModal = async () => true;
    drop('reportEditor', [new File(['not a ZIP'], 'invalid.docx')]);
    await waitFor(() => !w.document.getElementById('importDocxBtn').disabled);
    assert.equal(countImports(), before + 1);
    assert.match(toasts.at(-1)[0], /تعذر قراءة/);
    assert.equal(editor.innerHTML, original);
    assert.deepEqual(errors, []);
  } finally { w.close(); }
});
