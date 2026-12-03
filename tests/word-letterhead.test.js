'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { unzipSync, strFromU8 } = require('fflate');
const sharp = require('sharp');
const { makeDocx, importDocx } = require('../report-documents');
const { sanitizeHtml } = require('../lib/sanitize');
const { startTestServer } = require('./helpers/server');
const fetch = require('./helpers/fetch');

const study = { id: 7, full_name: 'Patient أحمد', age: 0, gender: 'ذكر', patient_code: '1007', accession_number: 'ACC-7',
  study_name: 'CT Head', modality: 'CT', referring_doctor: 'Dr Referrer', created_at: '2026-12-03 10:00:00' };
const settings = { center_name_ar: 'مركز الاختبار', center_name_en: 'Test Center', tagline: 'Trusted care',
  address: 'Center address', phones: '01012345678', report_paper_size: 'A4', print_mode: 'digital_letterhead',
  social_qr_mode: 'image', social_qr_label: 'Contact center', default_doctor_name: 'Do not sign this draft' };
const pixel = color => sharp({ create: { width: 60, height: 100, channels: 4, background: color } }).png().toBuffer();
function parts(bytes) {
  const zip = unzipSync(bytes);
  const xml = pattern => Object.keys(zip).filter(name => pattern.test(name)).map(name => strFromU8(zip[name])).join('\n');
  return { zip, document: xml(/^word\/document\.xml$/), header: xml(/^word\/header\d+\.xml$/), footer: xml(/^word\/footer\d+\.xml$/),
    rels: xml(/\.rels$/), media: Object.keys(zip).filter(name => /^word\/media\//.test(name)) };
}

test('Word embeds native letterhead, logo/watermark, full patient grid and contact footer offline', async () => {
  const docx = await makeDocx(study, settings, '<p><strong>Findings</strong>: نتيجة طبيعية</p>', '', { logo: await pixel('#123456'), qr: await pixel('#ffffff') });
  const result = parts(docx);
  for (const value of [study.full_name, study.patient_code, study.accession_number, study.study_name, study.referring_doctor,
    settings.center_name_ar, settings.center_name_en, settings.tagline, '0 Y / Male', 'RADIOLOGY REPORT']) assert.ok(result.header.includes(value), value);
  for (const value of [settings.address, settings.phones, settings.social_qr_label]) assert.ok(result.footer.includes(value), value);
  assert.match(result.header, /behindDoc="1"/);
  assert.match(result.header, /relativeFrom="page"/);
  assert.match(result.header, /<w:tbl>/);
  assert.match(result.document, /Findings/);
  assert.doesNotMatch(result.document, /Do not sign this draft|Signed by|Patient Name/);
  assert.doesNotMatch(result.rels, /TargetMode="External"/);
  assert.ok(result.media.length >= 3);
  assert.match(result.document, /w:w="11906"/); // A4 width in twips
  const html = await importDocx(docx, sanitizeHtml);
  assert.match(html, /Findings/);
  assert.doesNotMatch(html, /Patient Name|Dr Referrer|Test Center|Contact center/);
});

test('Word export accepts opaque and transparent logos and scales only watermark alpha', async t => {
  const rgb = Buffer.from([24, 80, 160, 40, 120, 200, 60, 140, 220]);
  const rgba = Buffer.from([24, 80, 160, 255, 40, 120, 200, 128, 60, 140, 220, 0]);
  const fixtures = {
    'RGB PNG': await sharp(rgb, { raw: { width: 3, height: 1, channels: 3 } }).png().toBuffer(),
    'RGB JPEG': await sharp(rgb, { raw: { width: 3, height: 1, channels: 3 } }).jpeg().toBuffer(),
    'grayscale PNG': await sharp(Buffer.from([30, 120, 220]), { raw: { width: 3, height: 1, channels: 1 } }).toColourspace('b-w').png().toBuffer(),
    'RGBA PNG': await sharp(rgba, { raw: { width: 3, height: 1, channels: 4 } }).png().toBuffer()
  };
  for (const [name, logo] of Object.entries(fixtures)) await t.test(name, async () => {
    const docx = await makeDocx(study, settings, '<p>Editable findings نتيجة طبيعية</p>', '', { logo });
    const result = parts(docx);
    assert.match(result.header, /Center watermark/);
    assert.match(await importDocx(docx, sanitizeHtml), /Editable findings/);
    const original = await sharp(logo).rotate().resize({ width: 600, height: 600, fit: 'inside', withoutEnlargement: true }).png().toBuffer();
    const expected = await sharp(original).toColourspace('srgb').ensureAlpha().raw().toBuffer();
    for (let offset = 3; offset < expected.length; offset += 4) expected[offset] = Math.round(expected[offset] * 0.05);
    const images = await Promise.all(result.media.map(name => sharp(Buffer.from(result.zip[name])).ensureAlpha().raw().toBuffer()));
    assert.ok(images.some(data => data.equals(expected)), 'embedded watermark preserves colours and scales existing alpha to 5%');
    const originalPixels = await sharp(original).ensureAlpha().raw().toBuffer();
    assert.ok(images.some(data => data.equals(originalPixels)), 'header logo remains unchanged');
  });
  await t.test('built-in SVG logo', async () => {
    const result = parts(await makeDocx(study, settings, '<p>Default logo draft</p>', '', {}));
    assert.match(result.header, /Center logo/);
    assert.match(result.header, /Center watermark/);
    assert.match(result.document, /Default logo draft/);
  });
});

test('custom form repeats behind content without duplicating the built-in branding; A5 and margins are retained', async () => {
  const docx = await makeDocx(study, { ...settings, report_paper_size: 'A5', use_custom_letterhead: 1,
    letterhead_path: '/uploads/branding/form.png', top_margin_mm: 30, bottom_margin_mm: 31 }, '<p>Editable findings</p>', '',
  { letterhead: await pixel('#ff0000'), logo: await pixel('#00ff00'), qr: await pixel('#ffffff') });
  const result = parts(docx);
  assert.match(result.header, /Report letterhead/);
  assert.match(result.header, /behindDoc="1"/);
  assert.doesNotMatch(result.header, /Center logo|Center watermark|Test Center/);
  assert.match(result.header, /CT Head/);
  assert.match(result.footer, /Center contact QR/);
  assert.match(result.document, /w:w="8391"/); // A5 width
  assert.match(result.document, /w:header="1701"/); // 30 mm
  assert.match(result.document, /w:bottom="1757"/); // 31 mm
  assert.match(await importDocx(docx, sanitizeHtml), /Editable findings/);
});

test('preprinted mode omits digital background and logo, while preserving metadata and content', async () => {
  const result = parts(await makeDocx(study, { ...settings, print_mode: 'preprinted_paper', use_custom_letterhead: 1,
    letterhead_path: '/uploads/branding/form.png' }, '<p>Findings</p>', '', {}));
  assert.equal(result.media.length, 0);
  assert.match(result.header, /Patient أحمد/);
  assert.doesNotMatch(result.header, /Report letterhead|Center logo|Center watermark|Test Center/);
});

test('Word endpoint loads managed assets and refuses missing branding instead of silently exporting a blank form', { timeout: 30000 }, async t => {
  const { base, call, login, run } = await startTestServer(t);
  const cookie = await login('admin', 'testadmin');
  const image = await pixel('#ff0000');
  const form = new FormData();
  form.append('letterhead', new Blob([image], { type: 'image/png' }), 'form.png');
  form.append('use_custom_letterhead', '1');
  form.append('center_name_en', 'Managed Branding');
  const update = await fetch(base + '/api/settings', { method: 'POST', headers: { cookie }, body: form });
  assert.equal(update.status, 200, await update.text());
  const created = (await call('/api/studies', { cookie, method: 'POST', expected: 201,
    body: { full_name: 'Word patient', modality: 'CT', study_name: 'CT brain', price: 0, paid_amount: 0 } })).data;
  const exportWord = () => fetch(base + `/api/studies/${created.id}/word-template`, { method: 'POST',
    headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ report_text: '<p>Current unsaved draft</p>' }) });
  const response = await exportWord();
  assert.equal(response.status, 200);
  const result = parts(Buffer.from(await response.arrayBuffer()));
  assert.match(result.header, /Report letterhead/);
  assert.match(result.document, /Current unsaved draft/);
  await run("UPDATE center_settings SET letterhead_path='/uploads/branding/missing.png' WHERE id=1");
  const missing = await exportWord();
  assert.equal(missing.status, 409);
  assert.match((await missing.json()).error, /أعد رفعه/);
  assert.equal((await call(`/api/studies/${created.id}`, { cookie })).data.status, 'waiting');
});
