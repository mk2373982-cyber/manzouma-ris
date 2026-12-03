const { test } = require('node:test');
const assert = require('node:assert/strict');
const { resolveReportSignature } = require('../lib/report-signature');
const { startTestServer } = require('./helpers/server');
const fetch = require('./helpers/fetch');

test('display signature validates names without changing the authenticated identity', () => {
  const user = { id: 42, full_name: 'Account name', username: 'doctor' };
  assert.equal(resolveReportSignature(undefined, user), 'Account name');
  assert.equal(resolveReportSignature('  د. أحمد محمد  ', user), 'د. أحمد محمد');
  for (const name of ['', '   ', '\u200b', null, 42, {}, 'a'.repeat(161), 'Name\nOther', '<b>Name</b>', 'Name\u202eOther']) {
    assert.throws(() => resolveReportSignature(name, user), error => error.status === 400);
  }
  assert.equal(user.id, 42);
  assert.equal(user.full_name, 'Account name');
});

test('typed signature binds the review PDF, final name and audit actor independently', { timeout: 30000 }, async t => {
  const { call, login, all, base } = await startTestServer(t, { RIS_SOFFICE_PATH: '/nonexistent/soffice' });
  const admin = await login('admin', 'testadmin');
  const doctorRow = (await call('/api/users', { cookie: admin, method: 'POST', expected: 201,
    body: { username: 'doctor', full_name: 'Doctor account', role: 'doctor', password: 'testpass' } })).data;
  const doctor = await login('doctor');
  const study = (await call('/api/studies', { cookie: admin, method: 'POST', expected: 201,
    body: { full_name: 'Signature test patient', modality: 'CT', study_name: 'CT', price: 0, paid_amount: 0 } })).data;
  const route = `/api/studies/${study.id}`, name = 'د. أحمد محمد', report = '<p>Signature layout test.</p>';
  const draft = (await call(route + '/report', { cookie: doctor, method: 'PUT',
    body: { status: 'in_progress', report_text: report, signature_name: name } })).data;
  assert.equal(draft.signed_by_name, name);
  assert.equal(draft.signed_at, null);
  await call(route + '/report-review', { cookie: doctor, method: 'POST', expected: 400,
    body: { report_text: report, signature_name: '' } });
  const review = (await call(route + '/report-review', { cookie: doctor, method: 'POST',
    body: { report_text: report, signature_name: name } })).data;
  assert.equal(review.signature_name, name);
  const preview = Buffer.from(await (await fetch(base + review.url, { headers: { cookie: doctor } })).arrayBuffer());
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const pdf = await pdfjs.getDocument({ data: new Uint8Array(preview) }).promise;
  try {
    const items = (await (await pdf.getPage(1)).getTextContent()).items;
    assert.ok(items.some(item => item.str.includes(name)), 'typed Arabic name appears in the reviewed PDF');
  } finally { await pdf.destroy(); }
  for (const signature_name of ['Another name', undefined]) {
    await call(route + '/report', { cookie: doctor, method: 'PUT', expected: 409,
      body: { status: 'completed', report_text: report, review_id: review.id, signature_name } });
  }
  const completed = (await call(route + '/report', { cookie: doctor, method: 'PUT',
    body: { status: 'completed', report_text: report, review_id: review.id, signature_name: name, changed_by: 999 } })).data;
  assert.equal(completed.signed_by_name, name);
  assert.ok(completed.signed_at);
  const archived = Buffer.from(await (await fetch(base + completed.comprehensive_pdf_url, { headers: { cookie: admin } })).arrayBuffer());
  assert.deepEqual(archived, preview);
  const logs = await all("SELECT changed_by,new_values FROM study_audit_logs WHERE study_id=? AND reason='status_transition:report:accepted' ORDER BY id DESC", [study.id]);
  assert.equal(logs[0].changed_by, doctorRow.id);
  assert.equal(JSON.parse(logs[0].new_values).signature_name, name);
  const account = (await all('SELECT full_name FROM users WHERE id=?', [doctorRow.id]))[0];
  assert.equal(account.full_name, 'Doctor account');
  await call(route + '/report', { cookie: doctor, method: 'PUT', expected: 409,
    body: { status: 'completed', report_text: report, signature_name: 'Replacement' } });
  assert.equal((await call(route, { cookie: admin })).data.signed_by_name, name);
});

test('changing the displayed name after review requires a new preview before approval', async t => {
  const fs = require('node:fs'), path = require('node:path');
  const { JSDOM } = require('jsdom');
  const dom = new JSDOM('<!doctype html><body><div id="reportEditor">Findings</div></body>', { url: 'http://example.test/', runScripts: 'outside-only' });
  t.after(() => dom.window.close());
  const w = dom.window, calls = [];
  let name = 'Dr. Ahmed';
  w.RIS = {
    escapeHtml: value => String(value), showToast() {},
    apiFetch: async (url, options) => { calls.push({ url, options }); return { id: 'review', url: '/preview.pdf', page_count: 1 }; }
  };
  w.open = () => { throw new Error('Must not open print before re-review'); };
  w.eval(fs.readFileSync(path.join(__dirname, '../public/doctor-workflow.js'), 'utf8'));
  const workflow = w.RISDoctorWorkflow.create({
    current: () => ({ id: 7, status: 'in_progress', full_name: 'Test', patient_code: '7', study_name: 'CT' }),
    html: () => '<p>Findings</p>', baseline: () => '', signature: () => name,
    exportWord() {}, onApproved() { throw new Error('Must not approve'); }
  });
  await workflow.review();
  assert.equal(calls[0].options.body.signature_name, 'Dr. Ahmed');
  name = 'Dr. Mohamed';
  const check = w.document.querySelector('[data-reviewed]');
  check.checked = true;
  check.dispatchEvent(new w.Event('change'));
  w.document.querySelector('[data-approve]').click();
  assert.equal(calls.length, 1);
  assert.match(w.document.querySelector('[data-error]').textContent, /اسم التوقيع/);
  assert.equal(w.document.querySelector('[data-approve]').disabled, true);
});
