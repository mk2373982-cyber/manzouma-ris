const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PDFDocument, PDFName, PDFDict, PDFNumber, PDFRawStream } = require('pdf-lib');
const sharp = require('sharp');
const { renderReport } = require('../report-documents');

const study = { full_name: 'Patient أحمد', age: 0, gender: 'ذكر', patient_code: 'CASE-7', accession_number: 'ACC-7',
  study_name: 'CT Head', modality: 'CT', referring_doctor: 'Dr Referrer', created_at: '2026-12-03' };
const settings = { center_name_ar: 'مركز الاختبار', center_name_en: 'Test Center', tagline: 'Care and precision',
  address: 'Footer address', phones: '01012345678', report_paper_size: 'A4', social_qr_label: 'Contact center' };
const pixel = color => sharp({ create: { width: 60, height: 60, channels: 4, background: color } }).png().toBuffer();
async function fallback(config, html, qr, logo, form) {
  const previous = process.env.RIS_SOFFICE_PATH;
  process.env.RIS_SOFFICE_PATH = '/nonexistent/soffice';
  try { return (await renderReport(study, { ...settings, ...config }, html, 'Dr. Test', qr, logo, form)).bytes; }
  finally {
    if (previous === undefined) delete process.env.RIS_SOFFICE_PATH;
    else process.env.RIS_SOFFICE_PATH = previous;
  }
}
async function pages(bytes) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const pdf = await pdfjs.getDocument({ data: new Uint8Array(bytes) }).promise;
  try {
    const output = [];
    for (let number = 1; number <= pdf.numPages; number++) {
      const page = await pdf.getPage(number);
      output.push({ height: page.getViewport({ scale: 1 }).height, items: (await page.getTextContent()).items.filter(item => item.str.trim()) });
    }
    return output;
  } finally { await pdf.destroy(); }
}
function images(page) {
  const xobjects = page.node.Resources().lookupMaybe(PDFName.of('XObject'), PDFDict);
  return xobjects ? xobjects.keys().filter(key => xobjects.lookup(key, PDFRawStream).dict.get(PDFName.of('Subtype')) === PDFName.of('Image')).length : 0;
}

test('report pages repeat separated header, patient grid, watermark and bottom contact/QR without body collisions', async () => {
  for (const report_paper_size of ['A4', 'A5']) {
    const lines = Array.from({ length: 85 }, (_, index) => `<p>BODY-LINE-${String(index).padStart(3, '0')} normal findings.</p>`).join('');
    const bytes = await fallback({ report_paper_size }, lines, await pixel('#111111'), await pixel('#168a8a'));
    const rendered = await pages(bytes);
    assert.ok(rendered.length > 1);
    const seen = [];
    for (const { height, items } of rendered) {
      const heading = items.find(item => item.str === 'RADIOLOGY REPORT');
      const footer = items.find(item => item.str === 'Footer address');
      assert.ok(heading && footer);
      const footerY = footer.transform[5];
      assert.ok(footerY < height * .15, 'address belongs at the physical page bottom');
      assert.ok(items.find(item => item.str === 'Test Center').transform[5] > height * .8);
      assert.ok(items.some(item => item.str === '0 Y / Male'), 'age zero is retained');
      assert.ok(items.some(item => item.str === 'Dr Referrer'));
      const qrLabel = items.find(item => item.str === 'Contact center');
      assert.ok(qrLabel);
      const footerCeiling = qrLabel.transform[5] + 18 * 72 / 25.4 + 12;
      const body = items.filter(item => item.str.includes('BODY-LINE-'));
      assert.ok(body.length);
      for (const item of body) {
        assert.ok(item.transform[5] < heading.transform[5] - 8, 'body must start below title and metadata');
        assert.ok(item.transform[5] > footerCeiling, 'body must stay above footer and QR');
        assert.ok(item.transform[4] >= 44 && item.transform[4] + item.width <= (report_paper_size === 'A5' ? 376 : 552));
        seen.push(...item.str.matchAll(/BODY-LINE-(\d+)/g));
      }
      assert.ok(items.some(item => item.str === 'Contact center'));
    }
    assert.deepEqual(seen.map(match => Number(match[1])), Array.from({ length: 85 }, (_, index) => index));
    const document = await PDFDocument.load(bytes);
    for (const page of document.getPages()) {
      assert.ok(images(page) >= 2, 'logo/watermark and QR are embedded on each report page');
      const states = page.node.Resources().lookup(PDFName.of('ExtGState'), PDFDict);
      assert.ok(states.keys().some(key => states.lookup(key, PDFDict).lookupMaybe(PDFName.of('ca'), PDFNumber)?.asNumber() === .05), 'watermark uses real 5% PDF opacity');
    }
  }
});

test('custom stationery and preprinted mode do not duplicate built-in branding; QR stays at the bottom', async () => {
  const form = await pixel('#ff0000'), logo = await pixel('#00ff00'), qr = await pixel('#111111');
  const config = { use_custom_letterhead: 1, letterhead_path: '/managed-form.png', top_margin_mm: 35, bottom_margin_mm: 31 };
  const custom = await fallback(config, '<p>CUSTOM-BODY</p>', qr, logo, form);
  const customPage = (await pages(custom))[0];
  assert.ok(!customPage.items.some(item => /Test Center|Footer address|مركز الاختبار/.test(item.str)));
  assert.ok(customPage.items.find(item => item.str === 'Patient Name ·').transform[5] < customPage.height - 35 * 72 / 25.4);
  assert.ok(customPage.items.find(item => item.str === 'Contact center').transform[5] < 80);
  assert.equal(images((await PDFDocument.load(custom)).getPage(0)), 2, 'custom form plus QR only');
  const preprinted = await fallback({ ...config, print_mode: 'preprinted_paper' }, '<p>PREPRINTED-BODY</p>', undefined, logo, form);
  const page = (await pages(preprinted))[0];
  assert.equal(images((await PDFDocument.load(preprinted)).getPage(0)), 0);
  assert.ok(page.items.some(item => item.str === 'PREPRINTED-BODY'));
  assert.ok(!page.items.some(item => /Test Center|Footer address/.test(item.str)));
});

test('long center and patient fields wrap safely or reject impossible page margins rather than overlap', async () => {
  const bytes = await fallback({ center_name_en: 'Long center name repeated '.repeat(4), center_name_ar: 'مركز الاختبار الطبي '.repeat(3),
    address: 'A long contact address '.repeat(4), report_paper_size: 'A5' }, '<p>WRAPPED-BODY</p>');
  const [{ items }] = await pages(bytes);
  const body = items.find(item => item.str === 'WRAPPED-BODY'), heading = items.find(item => item.str === 'RADIOLOGY REPORT');
  assert.ok(body.transform[5] < heading.transform[5] - 8);
  await assert.rejects(() => fallback({ report_paper_size: 'A5', print_mode: 'preprinted_paper', top_margin_mm: 80, bottom_margin_mm: 80 }, '<p>Cannot fit</p>'), /مساحة التقرير/);
});

test('LibreOffice conversion receives native repeating stationery and does not add a duplicate cover page', async () => {
  const childProcess = require('node:child_process'), fs = require('node:fs/promises'), path = require('node:path');
  const { unzipSync, strFromU8 } = require('fflate');
  const modulePath = require.resolve('../report-documents'), cached = require.cache[modulePath];
  const converted = await PDFDocument.create(); converted.addPage();
  const output = await converted.save();
  let headers = '', footers = '';
  const originalExecFile = childProcess.execFile;
  childProcess.execFile = (_command, args, _options, callback) => {
    const input = args.at(-1);
    (async () => {
      const zip = unzipSync(await fs.readFile(input));
      headers = Object.keys(zip).filter(name => /^word\/header\d+\.xml$/.test(name)).map(name => strFromU8(zip[name])).join('');
      footers = Object.keys(zip).filter(name => /^word\/footer\d+\.xml$/.test(name)).map(name => strFromU8(zip[name])).join('');
      await fs.writeFile(path.join(path.dirname(input), 'report.pdf'), output);
    })().then(() => callback(null, '', ''), callback);
  };
  delete require.cache[modulePath];
  try {
    const result = await require('../report-documents').renderReport(study, settings, '<p>Body</p>', 'Dr Test', await pixel('#111111'), await pixel('#168a8a'));
    assert.equal(result.renderer, 'libreoffice');
    assert.equal((await PDFDocument.load(result.bytes)).getPageCount(), 1, 'conversion output is not prefixed with an empty extra report');
    assert.match(headers, /Center watermark/);
    assert.match(headers, /Patient أحمد/);
    assert.doesNotMatch(headers, /Footer address/);
    assert.match(footers, /Footer address/);
    assert.match(footers, /Center contact QR/);
  } finally { childProcess.execFile = originalExecFile; require.cache[modulePath] = cached; }
});

test('Word build failure still produces a branded PDF through the independent fallback', async () => {
  const word = require('../lib/word-letterhead');
  const original = word.makeBrandedWord;
  word.makeBrandedWord = async () => { throw new Error('Band expansion using linear is unsupported'); };
  try {
    const result = await renderReport(study, settings, '<p>RECOVERED-BODY</p>', 'Dr Test', await pixel('#111111'), await pixel('#168a8a'));
    assert.equal(result.renderer, 'fallback');
    const [{ items }] = await pages(result.bytes);
    for (const value of ['RECOVERED-BODY', 'RADIOLOGY REPORT', 'Footer address', 'Contact center', 'Signed by: Dr Test']) {
      assert.ok(items.some(item => item.str === value), value);
    }
    // The fallback must still reject unavailable stationery, never silently omit it.
    await assert.rejects(() => renderReport(study, { ...settings, use_custom_letterhead: 1, letterhead_path: '/missing-form.png' },
      '<p>Body</p>', '', undefined, undefined, undefined), /letterhead is unavailable/);
  } finally { word.makeBrandedWord = original; }
});
