const { test } = require('node:test');
const assert = require('node:assert/strict');
const { renderReport } = require('../report-documents');

async function fallback(html, settings = {}) {
  const previous = process.env.RIS_SOFFICE_PATH;
  process.env.RIS_SOFFICE_PATH = '/nonexistent/soffice';
  try {
    const result = await renderReport({ full_name:'محمد علي', age:42, gender:'ذكر', modality:'MRI',
      study_name:'فحص الركبة', patient_code:'P123', accession_number:'A456', created_at:'2026-12-01' },
    { center_name_ar:'مركز الأشعة', ...settings }, html, 'د. أحمد');
    assert.equal(result.renderer, 'fallback');
    return result.bytes;
  } finally {
    if (previous === undefined) delete process.env.RIS_SOFFICE_PATH;
    else process.env.RIS_SOFFICE_PATH = previous;
  }
}

async function pdfPages(bytes) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const pdf = await pdfjs.getDocument({ data:new Uint8Array(bytes) }).promise;
  try {
    const pages = [];
    for (let index = 1; index <= pdf.numPages; index++) pages.push((await (await pdf.getPage(index)).getTextContent()).items);
    return pages;
  } finally { await pdf.destroy(); }
}

test('fallback shapes Arabic and positions mixed-direction runs with word spaces', async () => {
  const pages = await pdfPages(await fallback('<p>لا توجد علامات مرضية</p><p>فحص MRI على الركبة 123</p><p>اختبار (MRI 123) الركبة</p>'));
  const items = pages.flat().filter(item => item.str);
  for (const phrase of ['مركز الأشعة', 'محمد علي', 'لا توجد علامات مرضية', 'د. أحمد']) {
    assert.ok(items.some(item => item.str.includes(phrase)), `missing or damaged Arabic: ${phrase}`);
  }
  // PDF.js returns direction changes as separate text items and strips boundary
  // spaces. Assert logical item order AND their actual on-page gaps, rather than
  // inventing spaces by blindly joining unrelated items.
  const first = items.findIndex(item => item.str === 'فحص');
  const mixed = items.slice(first, first + 4);
  assert.deepEqual(mixed.map(item => item.str), ['فحص', 'MRI', 'على الركبة', '123']);
  assert.ok(mixed.every(item => Math.abs(item.transform[5] - mixed[0].transform[5]) < 0.01));
  for (let i = 0; i < mixed.length - 1; i++) {
    const right = mixed[i], left = mixed[i + 1];
    const gap = right.transform[4] - (left.transform[4] + left.width);
    assert.ok(gap > 2 && gap < 5, `missing or excessive word space: ${gap}`);
  }
  const parenthesis = items.filter(item => item.transform[5] < mixed[0].transform[5] && item.transform[5] > mixed[0].transform[5] - 20);
  assert.ok(parenthesis.some(item => item.str === 'MRI 123'), 'Latin term and numbers must remain LTR');
  assert.ok(parenthesis.some(item => item.str.includes('اختبار')) && parenthesis.some(item => item.str.includes('الركبة')));
});

test('fallback wraps Arabic by logical line and paginates without dropping report text', async () => {
  const paragraphs = Array.from({length:90}, (_, i) => `<p>فحص MRI على الركبة رقم ${i + 100}</p>`).join('');
  const pages = await pdfPages(await fallback(paragraphs, {report_paper_size:'A5'}));
  assert.ok(pages.length > 1);
  const items = pages.flat().filter(item => item.str);
  assert.equal(items.filter(item => item.str.includes('الركبة')).length, 90); // report body keeps every paragraph
  assert.equal(items.filter(item => item.str.includes('Knee')).length, pages.length); // English examination repeats on every report page
  for (let i = 100; i < 190; i++) assert.ok(items.some(item => item.str.includes(String(i))), `missing ${i}`);
});

test('a single mixed Arabic paragraph wraps within the page without losing terms or numbers', async () => {
  const phrase = 'فحص MRI على الركبة رقم 123، ولا توجد علامات مرضية. ';
  const pages = await pdfPages(await fallback(`<p>${phrase.repeat(12)}</p>`, {report_paper_size:'A5'}));
  const body = pages.flatMap(items => {
    const heading = items.find(item => item.str === 'RADIOLOGY REPORT');
    assert.ok(heading);
    return items.filter(item => item.str && item.transform[5] < heading.transform[5] - 8 && item.transform[5] > 80);
  });
  assert.equal(body.filter(item => item.str === 'MRI').length, 12);
  assert.equal(body.filter(item => item.str === '123').length, 12);
  assert.ok(new Set(body.map(item => Math.round(item.transform[5]))).size > 2, 'paragraph should wrap over multiple lines');
  for (const item of body) {
    assert.ok(item.transform[4] >= 44 && item.transform[4] + item.width <= 376, `text exceeds page margins: ${item.str}`);
  }
});
