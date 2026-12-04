'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { unzipSync, zipSync, strToU8, strFromU8 } = require('fflate');
const { makeDocx, importDocx } = require('../report-documents');
const { sanitizeHtml } = require('../lib/sanitize');
const { WordImportError } = require('../lib/word-import-error');
const { startTestServer } = require('./helpers/server');
const fetch = require('./helpers/fetch');

const study = { full_name: 'Synthetic Word test', study_name: 'CT head', modality: 'CT' };
const body = '<p>Clinical findings نتيجة طبيعية</p><table><tr><td>Right</td><td>Normal</td></tr></table>';
const baseDocx = () => makeDocx(study, { print_mode: 'preprinted_paper' }, body, '', {});
function edited(bytes, change) {
  const zip = unzipSync(bytes);
  change(zip);
  return Buffer.from(zipSync(zip));
}
function addBody(bytes, xml) {
  return edited(bytes, zip => {
    zip['word/document.xml'] = strToU8(strFromU8(zip['word/document.xml']).replace('<w:body>', '<w:body>' + xml));
  });
}
function withPrinterSettings(bytes) {
  return edited(bytes, zip => {
    // Synthetic DEVMODE payload; the importer must not interpret these bytes.
    zip['word/printerSettings/printerSettings1.bin'] = new Uint8Array([0, 255, 31, 77]);
    const rels = 'word/_rels/document.xml.rels';
    zip[rels] = strToU8(strFromU8(zip[rels]).replace('</Relationships>',
      '<Relationship Id="rIdPrinter" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/printerSettings" Target="printerSettings/printerSettings1.bin"/></Relationships>'));
    zip['[Content_Types].xml'] = strToU8(strFromU8(zip['[Content_Types].xml']).replace('</Types>',
      '<Override PartName="/word/printerSettings/printerSettings1.bin" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.printerSettings"/></Types>'));
  });
}

test('Word saved printer settings are ignored without losing clinical text or tables', async () => {
  const original = await baseDocx();
  assert.equal(await importDocx(withPrinterSettings(original), sanitizeHtml), await importDocx(original, sanitizeHtml));
  assert.match(await importDocx(withPrinterSettings(original), sanitizeHtml), /<table>/);
});

test('Word validation identifies unsupported content and still rejects unsafe binaries', async () => {
  const original = await baseDocx();
  const cases = [
    ['WORD_INVALID_ARCHIVE', Buffer.from('not a ZIP: secret report text')],
    ['WORD_EMPTY_REPORT', await makeDocx(study, {}, '<p></p>', '', {})],
    ['WORD_BODY_IMAGES', addBody(original, '<w:p><w:r><w:drawing/></w:r></w:p>')],
    ['WORD_BODY_IMAGES', addBody(original, '<w:p><w:r><w:object/></w:r></w:p>')],
    ['WORD_BODY_FIELDS', addBody(original, '<w:p><w:r><w:instrText>DATE</w:instrText></w:r></w:p>')],
    ['WORD_BODY_FIELDS', addBody(original, '<w:p><w:fldSimple w:instr="PAGE"><w:r><w:t>1</w:t></w:r></w:fldSimple></w:p>')],
    ['WORD_BODY_EQUATIONS', addBody(original, '<w:p><m:oMath/></w:p>')],
    ['WORD_EXTERNAL_LINKS', edited(original, zip => {
      zip['word/_rels/header1.xml.rels'] = strToU8('<Relationships><Relationship TargetMode="External" Target="https://example.com/private"/></Relationships>');
    })]
  ];
  for (const name of ['word/vbaProject.bin', 'word/embeddings/oleObject1.bin', 'word/activeX/activeX1.bin',
    'word/printerSettings/other.bin', 'word/printerSettings/printerSettings1.bin.exe']) {
    cases.push(['WORD_UNSAFE_ARCHIVE', edited(original, zip => { zip[name] = new Uint8Array([0, 1]); })]);
  }
  for (const [code, bytes] of cases) await assert.rejects(() => importDocx(bytes, sanitizeHtml), error => {
    assert.ok(error instanceof WordImportError);
    assert.equal(error.code, code);
    assert.equal(error.status, 400);
    assert.doesNotMatch(error.message, /secret report text|Clinical findings|https:\/\/|word\//);
    return true;
  });
});

test('Word import endpoint accepts printer settings and reports precise safe errors without changing saved drafts', { timeout: 30000 }, async t => {
  const { base, login, call, all } = await startTestServer(t, { RIS_SOFFICE_PATH: '/nonexistent/soffice' });
  const cookie = await login('admin', 'testadmin');
  const created = (await call('/api/studies', { cookie, method: 'POST', expected: 201,
    body: { ...study, price: 0, paid_amount: 0 } })).data;
  const route = `/api/studies/${created.id}`;
  async function upload(bytes) {
    const form = new FormData();
    form.append('document', new Blob([bytes]), 'edited.docx');
    return fetch(base + route + '/word-import', { method: 'POST', headers: { cookie }, body: form });
  }
  const original = await baseDocx();
  const response = await upload(withPrinterSettings(original));
  assert.equal(response.status, 200, response.status === 200 ? '' : await response.text());
  const saved = (await response.json()).study;
  assert.match(saved.report_text, /Clinical findings/);
  assert.match(saved.report_text, /<table>/);
  assert.ok(saved.draft_pdf_revision);
  const auditCount = async () => (await all("SELECT id FROM study_audit_logs WHERE study_id=? AND reason='word_import'", [created.id])).length;
  assert.equal(await auditCount(), 1);
  for (const [bytes, code, message] of [
    [Buffer.from('invalid'), 'WORD_INVALID_ARCHIVE', /تعذر قراءة/],
    [addBody(original, '<w:p><w:r><w:drawing/></w:r></w:p>'), 'WORD_BODY_IMAGES', /صور أو أشكال/],
    [addBody(original, '<w:p><w:fldSimple w:instr="PAGE"/></w:p>'), 'WORD_BODY_FIELDS', /حقول آلية/]
  ]) {
    const rejected = await upload(bytes);
    assert.equal(rejected.status, 400);
    const result = await rejected.json();
    assert.equal(result.code, code);
    assert.match(result.error, message);
    const after = (await call(route, { cookie })).data;
    assert.equal(after.report_text, saved.report_text);
    assert.equal(after.draft_pdf_revision, saved.draft_pdf_revision);
    assert.equal(after.status, 'in_progress');
    assert.equal(await auditCount(), 1);
  }
});

test('disconnected Word import does not overwrite the draft before a retry', { timeout: 30000 }, async t => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ris-word-disconnect-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const marker = path.join(temp, 'render-started');
  const preload = path.join(temp, 'slow-render.cjs');
  const modulePath = path.resolve(__dirname, '../report-documents.js');
  fs.writeFileSync(preload, `const fs = require('node:fs');
    const documents = require(${JSON.stringify(modulePath)});
    const original = documents.renderReport;
    documents.renderReport = async (...args) => {
      if (!fs.existsSync(${JSON.stringify(marker)})) {
        fs.writeFileSync(${JSON.stringify(marker)}, 'started');
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
      return original(...args);
    };`);
  const { base, login, call, all } = await startTestServer(t, {
    RIS_SOFFICE_PATH: '/nonexistent/soffice', NODE_OPTIONS: `--require="${preload}"`
  });
  const cookie = await login('admin', 'testadmin');
  const created = (await call('/api/studies', { cookie, method: 'POST', expected: 201,
    body: { ...study, price: 0, paid_amount: 0 } })).data;
  const url = `${base}/api/studies/${created.id}/word-import`;
  const formFor = bytes => {
    const form = new FormData();
    form.append('document', new Blob([bytes]), 'report.docx');
    return form;
  };
  const abortedDoc = await makeDocx(study, {}, '<p>Cancelled import</p>', '', {});
  const retryDoc = await makeDocx(study, {}, '<p>Retry succeeds</p>', '', {});
  const controller = new AbortController();
  const first = fetch(url, { method: 'POST', headers: { cookie }, body: formFor(abortedDoc), signal: controller.signal });
  first.catch(() => {});
  const deadline = Date.now() + 10000;
  while (!fs.existsSync(marker) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(fs.existsSync(marker), 'first import reached PDF rendering');
  controller.abort();
  await assert.rejects(first, error => error.name === 'AbortError');
  const retry = await fetch(url, { method: 'POST', headers: { cookie }, body: formFor(retryDoc) });
  assert.equal(retry.status, 200, retry.status === 200 ? '' : await retry.text());
  const saved = (await retry.json()).study;
  assert.match(saved.report_text, /Retry succeeds/);
  assert.doesNotMatch(saved.report_text, /Cancelled import/);
  assert.equal((await all("SELECT id FROM study_audit_logs WHERE study_id=? AND reason='word_import'", [created.id])).length, 1);
});
