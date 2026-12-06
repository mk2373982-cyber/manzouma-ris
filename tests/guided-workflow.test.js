const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const { PDFDocument } = require('pdf-lib');
const sharp = require('sharp');
const { unzipSync, strFromU8 } = require('fflate');
const fetch = require('./helpers/fetch');
const { startTestServer } = require('./helpers/server');
const { runPageScripts } = require('./helpers/page');

async function staff(t) {
  const env = await startTestServer(t, { RIS_SOFFICE_PATH:'/nonexistent/soffice' });
  const admin = await env.login('admin', 'testadmin');
  for (const role of ['reception', 'doctor']) await env.call('/api/users', { cookie:admin, method:'POST', expected:201, body:{ username:role, full_name:role, role, password:'testpass' } });
  const rec = await env.login('reception'), doctor = await env.login('doctor');
  const create = async body => (await env.call('/api/studies', { cookie:rec, method:'POST', expected:201, body:{ full_name:'Archive Patient', phone:'01012345678', modality:'CT', study_name:'CT head', price:0, paid_amount:0, ...body } })).data;
  return { ...env, admin, rec, doctor, create };
}
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

test('review binds exact archived PDF bytes, owner, demographics, attachments and expiration', { timeout:60000 }, async t => {
  const { create, call, doctor, rec, admin, base, run } = await staff(t);
  const study = await create();
  const route = `/api/studies/${study.id}`;
  const report = '<p>Normal findings — نتيجة طبيعية</p>';
  const prepare = () => call(route + '/report-review', { cookie:doctor, method:'POST', body:{ report_text:report, expected_report_text:'' } });
  await call(route + '/report-review', { cookie:rec, method:'POST', expected:403, body:{report_text:report} });
  let review = (await prepare()).data;
  assert.equal(review.page_count, 1);
  assert.equal((await fetch(base + review.url, { headers:{cookie:rec} })).status, 403);
  assert.equal((await fetch(base + review.url, { headers:{cookie:admin} })).status, 404);
  await call(route + '/report', { cookie:admin, method:'PUT', expected:409, body:{ status:'completed',report_text:report,review_id:review.id } });
  await call(route + '/report', { cookie:doctor, method:'PUT', expected:409, body:{ status:'completed',report_text:'<p>Different</p>',review_id:review.id } });
  await call(`/api/patients/${study.patient_id}`, { cookie:rec, method:'PUT', body:{ phone:'01011111111' } });
  await call(route + '/report', { cookie:doctor, method:'PUT', expected:409, body:{ status:'completed',report_text:report,review_id:review.id } });
  review = (await prepare()).data;
  await run("UPDATE report_reviews SET created_at=datetime('now','-2 hours') WHERE id=?", [review.id]);
  await call(route + '/report', { cookie:doctor, method:'PUT', expected:409, body:{ status:'completed',report_text:report,review_id:review.id } });
  review = (await prepare()).data;
  const attachment = await PDFDocument.create(); attachment.addPage();
  const form = new FormData();
  form.append('images', new Blob([await attachment.save()], {type:'application/pdf'}), 'attachment.pdf');
  const png = await sharp({create:{width:20,height:20,channels:3,background:'#38b2ac'}}).png().toBuffer();
  form.append('images', new Blob([png], {type:'image/png'}), 'scan.png');
  const upload = await fetch(base + route + '/images', {method:'POST',headers:{cookie:doctor},body:form});
  assert.equal(upload.status,201);
  await call(route + '/report', { cookie:doctor, method:'PUT', expected:409, body:{ status:'completed',report_text:report,review_id:review.id } });
  review = (await prepare()).data;
  assert.equal(review.page_count,3);
  const preview = Buffer.from(await (await fetch(base + review.url, {headers:{cookie:doctor}})).arrayBuffer());
  assert.equal(hash(preview), review.sha256);
  const final = (await call(route + '/report', { cookie:doctor, method:'PUT', body:{status:'completed',report_text:report,review_id:review.id,expected_report_text:''} })).data;
  const archived = Buffer.from(await (await fetch(base + final.comprehensive_pdf_url,{headers:{cookie:rec}})).arrayBuffer());
  assert.deepEqual(archived,preview);
  const revisit = await create({patient_id:study.patient_id});
  assert.equal(revisit.patient_code, study.patient_code);
  const dossier = (await call(`/api/patients/${study.patient_id}/history`,{cookie:rec})).data;
  assert.equal(dossier.studies.length,2);
  assert.ok(dossier.studies.some(item => item.id === study.id && item.comprehensive_pdf_url));
  await call(route + '/report', {cookie:doctor,method:'PUT',expected:409,body:{status:'completed',report_text:report,review_id:review.id}});
  // Word can start from the current draft without an obligatory template.
  const word = await fetch(`${base}/api/studies/${revisit.id}/word-template`, {method:'POST',headers:{cookie:doctor,'content-type':'application/json'},body:JSON.stringify({report_text:'<p>Existing draft content</p>'})});
  assert.equal(word.status,200);
  const xml = strFromU8(unzipSync(new Uint8Array(await word.arrayBuffer()))['word/document.xml']);
  assert.match(xml,/Existing draft content/);
  const config = (await call('/api/whatsapp-cloud/status',{cookie:rec})).data;
  assert.equal(config.configured,false);
  await call(route + '/whatsapp-dispatches',{cookie:rec,method:'POST',expected:503,body:{}});
});

test('real doctor UI offers editor choice and reviews, approves and opens the same PDF', {timeout:60000}, async t => {
  const { create, call, doctor, rec, base } = await staff(t);
  const study = await create();
  const html = fs.readFileSync(path.resolve(__dirname,'../public/doctor.html'),'utf8');
  const dom = new JSDOM(html,{url:base+'/doctor.html',runScripts:'outside-only',pretendToBeVisual:true});
  const w = dom.window, errors = [], opened = [];
  w.addEventListener('error', event => errors.push(String(event.error || event.message)));
  w.fetch = (url,options={}) => fetch(new URL(url,base),{...options,headers:{...options.headers,cookie:doctor}});
  w.EventSource = class { addEventListener() {} close() {} };
  w.open = () => { const result = {opener:null,document:{title:''},location:{replace(url) { opened.push(url); }},close() {}}; return result; };
  async function waitFor(fn) {
    for (let i=0; i<200; i++) { if (fn()) return; await new Promise(resolve => setTimeout(resolve,25)); }
    throw new Error('UI timeout: '+ errors.join('; '));
  }
  try {
    runPageScripts(w,html);
    await waitFor(() => w.document.querySelector(`[data-study-id="${study.id}"]`));
    w.document.querySelector(`[data-study-id="${study.id}"]`).click();
    assert.ok(w.document.querySelector('[data-editor="word-direct"]'));
    assert.ok(w.document.querySelector('[data-editor="system"]'));
    assert.equal(w.document.querySelector('[data-editor="word"]'), null, 'manual docx choice removed from UI');
    w.document.querySelector('[data-editor="system"]').click();
    const editor = w.document.getElementById('reportEditor');
    editor.innerHTML = '<p>Reviewed normal examination.</p>';
    const signature = w.document.getElementById('doctorSignatureInput');
    assert.equal(signature.disabled, false);
    assert.equal(signature.readOnly, false);
    signature.value = 'Dr. Draft Name';
    signature.dispatchEvent(new w.Event('input', { bubbles: true }));
    w.document.getElementById('saveDraftBtn').click();
    await waitFor(() => !w.document.getElementById('saveDraftBtn').disabled);
    signature.value = 'د. أحمد محمد';
    signature.dispatchEvent(new w.Event('input', { bubbles: true }));
    // Polling/realtime refresh must not overwrite a name being edited with the
    // older signature saved on the study row.
    const originalFetch = w.fetch;
    const refreshed = new Promise(resolve => {
      w.fetch = async (url, options) => {
        const response = await originalFetch(url, options);
        if (String(url).startsWith('/api/studies')) w.setTimeout(resolve, 50);
        return response;
      };
    });
    w.document.getElementById('topRefreshBtn').click();
    await refreshed;
    w.fetch = originalFetch;
    assert.equal(signature.value, 'د. أحمد محمد');
    w.document.getElementById('approveReportBtn').click();
    await waitFor(() => w.document.querySelector('[data-reviewed]:not(:disabled)'));
    // The review shows a discrete-page HTML preview (not a raw PDF iframe),
    // so no browser download menu appears and printing is one click.
    const previewHost = w.document.querySelector('#risWorkflowDialog [data-preview]');
    assert.ok(previewHost, 'preview host should exist');
    await waitFor(() => previewHost.querySelectorAll('.alamal-a4-page').length > 0);
    const previewPages = previewHost.querySelectorAll('.alamal-a4-page').length;
    assert.ok(previewPages >= 1, `preview should render discrete pages (got ${previewPages})`);
    assert.ok(w.document.querySelector('#risWorkflowDialog [data-print-preview]'), 'print button should exist');
    assert.equal(w.document.querySelector('[data-approve]').disabled,true);
    const check = w.document.querySelector('[data-reviewed]');
    check.checked = true; check.dispatchEvent(new w.Event('change'));
    w.document.querySelector('[data-approve]').click();
    await waitFor(() => opened.length === 1 && !w.document.getElementById('risWorkflowDialog'));
    const final = (await call(`/api/studies/${study.id}`,{cookie:rec})).data;
    assert.equal(final.status,'completed');
    assert.equal(final.signed_by_name,'د. أحمد محمد');
    assert.equal(signature.disabled,true);
    assert.equal(signature.value,'د. أحمد محمد');
    assert.match(opened[0], /^\/approved-print.html\?study=/);
    assert.ok(opened[0].includes(final.approved_pdf_revision));
    assert.equal((await fetch(base+opened[0],{headers:{cookie:rec}})).status,200);
    const archivedPdf = Buffer.from(await (await fetch(base+final.comprehensive_pdf_url,{headers:{cookie:rec}})).arrayBuffer());
    assert.ok(archivedPdf.length > 0, 'archived PDF should not be empty');
    assert.equal(archivedPdf.slice(0,4).toString(), '%PDF', 'archived PDF should be a valid PDF');
    assert.equal(editor.contentEditable,'false');
    assert.deepEqual(errors,[]);
  } finally { dom.window.close(); }
});

test('review and approval work with an uploaded opaque JPEG logo and archive the exact preview', { timeout: 30000 }, async t => {
  const { create, call, doctor, rec, admin, base } = await staff(t);
  const logo = await sharp({ create: { width: 30, height: 30, channels: 3, background: '#167b92' } }).jpeg().toBuffer();
  const form = new FormData();
  form.append('logo', new Blob([logo], { type: 'image/jpeg' }), 'logo.jpg');
  const uploaded = await fetch(base + '/api/settings', { method: 'POST', headers: { cookie: admin }, body: form });
  assert.equal(uploaded.status, 200, await uploaded.text());
  const study = await create();
  const route = `/api/studies/${study.id}`;
  const body = { report_text: '<p>Normal findings — نتيجة طبيعية</p>', expected_report_text: '', signature_name: 'Dr Test' };
  const review = (await call(route + '/report-review', { cookie: doctor, method: 'POST', body })).data;
  assert.ok(review.page_count > 0);
  const previewResponse = await fetch(base + review.url, { headers: { cookie: doctor } });
  assert.equal(previewResponse.status, 200);
  const preview = Buffer.from(await previewResponse.arrayBuffer());
  assert.equal(hash(preview), review.sha256);
  const final = (await call(route + '/report', { cookie: doctor, method: 'PUT', body: { ...body, status: 'completed', review_id: review.id } })).data;
  assert.equal(final.status, 'completed');
  const archive = await fetch(base + final.comprehensive_pdf_url, { headers: { cookie: rec } });
  assert.equal(archive.status, 200);
  assert.deepEqual(Buffer.from(await archive.arrayBuffer()), preview);
});

test('failed review stops the loading message and never enables approval or changes the draft', async () => {
  const dom = new JSDOM('<div id="reportEditor"><p>Unsaved draft</p></div>', { runScripts: 'outside-only', url: 'http://localhost' });
  const w = dom.window;
  try {
    let calls = 0;
    w.RIS = {
      escapeHtml: value => String(value),
      apiFetch: async () => { calls++; throw new Error('تعذر تجهيز المعاينة النهائية.'); }
    };
    w.eval(fs.readFileSync(path.resolve(__dirname, '../public/doctor-workflow.js'), 'utf8'));
    const editor = w.document.getElementById('reportEditor');
    const original = editor.innerHTML;
    const workflow = w.RISDoctorWorkflow.create({ current: () => ({ id: 1, status: 'pending', full_name: 'Test', patient_code: '1001' }),
      html: () => editor.innerHTML, baseline: () => '', signature: () => 'Dr Test' });
    await workflow.review();
    assert.equal(calls, 1);
    assert.match(w.document.querySelector('[data-error]').textContent, /تعذر تجهيز/);
    assert.doesNotMatch(w.document.querySelector('[data-loading]').textContent, /جاري/);
    assert.match(w.document.querySelector('[data-summary]').textContent, /لم يتم اعتماد/);
    assert.equal(w.document.querySelector('[data-reviewed]').disabled, true);
    assert.equal(w.document.querySelector('[data-approve]').disabled, true);
    assert.equal(editor.innerHTML, original);
    w.document.querySelector('[data-close]').click();
    assert.equal(w.document.getElementById('risWorkflowDialog'), null);
  } finally { w.close(); }
});
