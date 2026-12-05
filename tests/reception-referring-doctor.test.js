const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const fetch = require('./helpers/fetch');
const { startTestServer } = require('./helpers/server');
const { runPageScripts } = require('./helpers/page');

const publicDir = path.resolve(__dirname, '../public');
const html = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');

test('referring doctor inputs use a responsive grid rather than competing flex widths', () => {
  const dom = new JSDOM(html);
  try {
    const { document } = dom.window;
    const style = document.createElement('style');
    style.textContent = fs.readFileSync(path.join(publicDir, 'styles.css'), 'utf8');
    document.head.append(style);
    const name = document.getElementById('referring_doctor');
    const phone = document.getElementById('referring_doctor_phone');
    assert.equal(name.parentElement, phone.parentElement);
    assert.equal(name.disabled || name.readOnly, false);
    const layout = dom.window.getComputedStyle(name.parentElement);
    assert.equal(layout.display, 'grid');
    assert.equal(layout.gridTemplateColumns, 'minmax(0, 1fr)');
    assert.equal(dom.window.getComputedStyle(name).minWidth, '0');
    const desktop = [...style.sheet.cssRules].find(rule =>
      rule.conditionText === '(min-width: 640px)' &&
      [...rule.cssRules].some(child => child.selectorText === '.referring-doctor-fields'));
    assert.ok(desktop);
    assert.equal(desktop.cssRules[0].style.getPropertyValue('grid-template-columns'), 'minmax(0, 1fr) 9rem');
  } finally { dom.window.close(); }
});

test('reception saves doctor name and WhatsApp through the API after resetting the form', { timeout: 60000 }, async t => {
  const { base, call, login } = await startTestServer(t);
  const admin = await login('admin', 'testadmin');
  await call('/api/users', { cookie: admin, method: 'POST', expected: 201,
    body: { username: 'rec', full_name: 'Reception', role: 'reception', password: 'testpass' } });
  const cookie = await login('rec');
  const dom = new JSDOM(html, { url: base + '/', runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  const errors = [];
  w.addEventListener('error', event => errors.push(event.error || event.message));
  w.fetch = (url, options = {}) => fetch(new URL(url, base), { ...options, headers: { ...options.headers, cookie } });
  w.EventSource = class { addEventListener() {} close() {} };
  async function waitFor(fn) {
    for (let i = 0; i < 150; i++) {
      if (fn()) return;
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    throw new Error('Timed out waiting for reception UI: ' + errors.map(String).join('; '));
  }
  try {
    runPageScripts(w, html);
    const el = id => w.document.getElementById(id);
    await waitFor(() => !el('studiesTableBody').textContent.includes('جاري التحميل'));
    const receipts = [];
    w.RIS.previewThermalReceipt = study => receipts.push(study);
    // Load the empty list first, so registration must invalidate that cache.
    let lookups = 0;
    const originalFetch = w.fetch;
    w.fetch = async (url, options) => {
      const response = await originalFetch(url, options);
      if (String(url).includes('/api/referring-doctors')) lookups++;
      return response;
    };
    el('referring_doctor').dispatchEvent(new w.Event('focus'));
    await waitFor(() => lookups === 1);
    for (const [doctor, phone] of [['د. أحمد اختبار', '01012345678'], ['د. منى اختبار', '']]) {
      el('full_name').value = 'مريض اختبار';
      el('study_name').value = 'Chest';
      el('original_price').value = '100';
      el('paid_amount').value = '100';
      el('referring_doctor').value = doctor;
      el('referring_doctor_phone').value = phone;
      el('referring_doctor_phone').dispatchEvent(new w.Event('input'));
      el('studyForm').dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
      await waitFor(() => receipts.some(study => study.referring_doctor === doctor) && !el('submitStudyBtn').disabled);
      assert.equal(el('referring_doctor').value, '');
      const contact = (await call('/api/referring-doctor-contacts?name=' + encodeURIComponent(doctor), { cookie })).data;
      assert.equal(contact.doctor_name, doctor);
      assert.equal(contact.whatsapp_phone, phone);
      const before = lookups;
      el('referring_doctor').dispatchEvent(new w.Event('focus'));
      await waitFor(() => [...el('referringDoctorSuggestions').options].some(option => option.value === doctor));
      assert.ok(lookups > before);
    }
    el('referring_doctor').value = 'د. أحمد اختبار';
    el('referring_doctor').dispatchEvent(new w.Event('input'));
    assert.equal(el('referring_doctor_phone').value, '01012345678');
    assert.deepEqual(errors, []);
  } finally { dom.window.close(); }
});
