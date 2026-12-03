const { test } = require('node:test');
const assert = require('node:assert/strict');
const { unzipSync, strFromU8 } = require('fflate');
const { PDFDocument, PDFName, PDFDict } = require('pdf-lib');
const sharp = require('sharp');
const fetch = require('./helpers/fetch');
const { startTestServer } = require('./helpers/server');

test('Word round trip, unified sign-off and recipient delivery are revision-bound', {timeout:60000}, async t => {
  const { call, login, all, base } = await startTestServer(t, { RIS_SOFFICE_PATH: '/nonexistent/soffice' });
  const admin = await login('admin', 'testadmin');
  for (const [username, role] of [['reception','reception'], ['doc1','doctor'], ['doc2','doctor']]) {
    await call('/api/users', {cookie:admin, method:'POST', expected:201,
      body:{username, role, full_name:username, password:'testpass'}});
  }
  const reception = await login('reception'), doctor = await login('doc1'), otherDoctor = await login('doc2');
  const users = (await call('/api/users', {cookie:admin})).data;
  const doctorId = users.find(user => user.username === 'doc1').id;
  await call('/api/admin/social-qr', {cookie:admin,method:'PUT',body:{mode:'url',url:'https://example.com/contact',label:'Contact'}});
  const study = (await call('/api/studies', {cookie:reception, method:'POST', expected:201,
    body:{full_name:'Case Example', age:37, gender:'ذكر', phone:'01012345678', referring_doctor:'Dr Ref',
      modality:'CT', study_name:'CT head', price:0, paid_amount:0}})).data;
  await call(`/api/studies/${study.id}/send-to-doctor`, {cookie:reception, method:'POST', body:{assigned_doctor_id:doctorId}});
  const tpl = (await call('/api/templates', {cookie:doctor, method:'POST', expected:201,
    body:{title:'CT head', modality:'CT', template_body:'<p><strong>Findings</strong> distinctive result</p><table><tr><td>One</td><td>Two</td></tr></table>'}})).data;
  const template = await fetch(`${base}/api/studies/${study.id}/word-template`, {method:'POST',
    headers:{cookie:doctor, 'content-type':'application/json'}, body:JSON.stringify({template_id:tpl.id})});
  assert.equal(template.status, 200);
  const docx = Buffer.from(await template.arrayBuffer());
  const parts = unzipSync(docx);
  assert.match(strFromU8(parts['word/document.xml']), /distinctive result/);
  assert.match(strFromU8(parts['word/document.xml']), /<w:tbl>/);
  const header = Object.keys(parts).find(name => /^word\/header\d+\.xml$/.test(name));
  const headerText = strFromU8(parts[header]);
  for (const expected of ['Case Example','37','CT head',study.accession_number,study.patient_code]) assert.ok(headerText.includes(expected));
  const denied = await fetch(`${base}/api/studies/${study.id}/word-template`, {method:'POST',
    headers:{cookie:otherDoctor,'content-type':'application/json'},body:JSON.stringify({template_id:tpl.id})});
  assert.equal(denied.status,403);

  const image = await sharp({create:{width:30,height:30,channels:3,background:'#ff0000'}}).png().toBuffer();
  const doc = await PDFDocument.create(); doc.addPage(); const attachment = await doc.save();
  const uploads = new FormData();
  uploads.append('images', new Blob([image], {type:'image/png'}), 'image.png');
  uploads.append('images', new Blob([attachment], {type:'application/pdf'}), 'attachment.pdf');
  let response = await fetch(`${base}/api/studies/${study.id}/images`, {method:'POST',headers:{cookie:doctor},body:uploads});
  assert.equal(response.status,201, await response.text());
  const form = new FormData(); form.append('document',new Blob([docx]),'edited.docx');
  response = await fetch(`${base}/api/studies/${study.id}/word-import`, {method:'POST',headers:{cookie:doctor},body:form});
  assert.equal(response.status,200); const imported = await response.json();
  assert.equal(imported.renderer,'fallback');
  assert.match(imported.study.report_text,/distinctive result/);
  assert.match(imported.study.draft_pdf_url,/draft-pdf/);
  const draft = await fetch(base + imported.study.draft_pdf_url,{headers:{cookie:doctor}});
  assert.equal(draft.status,200);
  assert.equal((await PDFDocument.load(await draft.arrayBuffer())).getPageCount(),3);
  const preview = await fetch(`${base}/api/studies/${study.id}/report-preview`,{method:'POST',headers:{cookie:doctor,'content-type':'application/json'},body:JSON.stringify({report_text:imported.study.report_text})});
  assert.equal(preview.status,200); assert.equal((await PDFDocument.load(await preview.arrayBuffer())).getPageCount(),3);
  assert.equal((await call(`/api/studies/${study.id}`,{cookie:doctor})).data.status,'in_progress');
  assert.equal((await fetch(base + imported.study.draft_pdf_url,{headers:{cookie:reception}})).status,403);
  assert.ok((await call('/api/studies?q=distinctive%20result',{cookie:reception})).data.some(row=>row.id===study.id));
  await call(`/api/studies/${study.id}/report`, {cookie:otherDoctor,method:'PUT',expected:403,
    body:{status:'completed',report_text:'<p>Other doctor</p>',signature_name:'doc1'}});
  await call(`/api/studies/${study.id}/report`, {cookie:doctor,method:'PUT',expected:409,
    body:{status:'completed',report_text:imported.study.report_text,expected_report_text:'stale'}});
  const signed = (await call(`/api/studies/${study.id}/report`, {cookie:doctor,method:'PUT',
    body:{status:'completed',report_text:imported.study.report_text,expected_report_text:imported.study.report_text,signature_name:'Dr. Ahmed Radiologist'}})).data;
  assert.equal(signed.signed_by_name,'Dr. Ahmed Radiologist'); assert.ok(signed.signed_at);
  assert.ok(signed.comprehensive_pdf_url);
  response = await fetch(base + signed.comprehensive_pdf_url,{headers:{cookie:reception}});
  assert.equal(response.status,200); const original = Buffer.from(await response.arrayBuffer());
  const finalDocument = await PDFDocument.load(original);
  assert.equal(finalDocument.getPageCount(),3);
  const firstResources = finalDocument.getPage(0).node.Resources();
  const imageResources = firstResources.lookup(PDFName.of('XObject'), PDFDict);
  assert.ok(imageResources && imageResources.keys().length > 0, 'contact QR is embedded on the report page');
  response = await fetch(`${base}/api/studies/${study.id}/comprehensive-pdf`, {method:'POST',headers:{cookie:reception,'content-type':'application/pdf'},body:Buffer.from('%PDF-fake')});
  assert.equal(response.status,403);
  await call(`/api/studies/${study.id}/report`, {cookie:doctor,method:'PUT',expected:409,body:{status:'completed',report_text:'Changed'}});
  assert.equal((await fetch(`${base}/api/studies/${study.id}/images`,{method:'POST',headers:{cookie:doctor},body:new FormData()})).status,409);
  assert.deepEqual(Buffer.from(await (await fetch(base+signed.comprehensive_pdf_url,{headers:{cookie:reception}})).arrayBuffer()),original);

  for (const recipient of ['patient','doctor','custom']) {
    await call(`/api/studies/${study.id}/deliveries`, {cookie:reception,method:'POST',expected:201,
      body:{sent_to:recipient,phone:'201012345678',revision:signed.approved_pdf_revision}});
  }
  await call(`/api/studies/${study.id}/deliveries`, {cookie:doctor,method:'POST',expected:403,
    body:{sent_to:'patient',phone:'201012345678',revision:signed.approved_pdf_revision}});
  await call(`/api/studies/${study.id}/deliveries`, {cookie:reception,method:'POST',expected:409,
    body:{sent_to:'patient',phone:'201012345678',revision:'stale'}});
  const history = (await call(`/api/studies/${study.id}/deliveries`,{cookie:reception})).data;
  assert.deepEqual(history.map(row=>row.sent_to),['custom','doctor','patient']);
  assert.ok(history.every(row=>row.user_name === 'reception' && row.created_at));
  const updated=(await call(`/api/studies/${study.id}`,{cookie:reception})).data;
  assert.equal(updated.delivered_to_patient,1); assert.equal(updated.delivered_to_doctor,1);
  assert.equal((await all("SELECT id FROM study_audit_logs WHERE study_id=? AND reason='whatsapp_delivery_initiated'",[study.id])).length,3);
});

test('invalid Word and unmergeable attachments do not commit approval', {timeout:60000}, async t => {
  const {call,login,base} = await startTestServer(t,{RIS_SOFFICE_PATH:'/nonexistent/soffice'});
  const admin=await login('admin','testadmin');
  const study=(await call('/api/studies',{cookie:admin,method:'POST',expected:201,
    body:{full_name:'Rollback',modality:'CT',study_name:'CT',price:0,paid_amount:0}})).data;
  const badWord = new FormData(); badWord.append('document',new Blob(['not a zip']),'bad.docx');
  let response=await fetch(`${base}/api/studies/${study.id}/word-import`,{method:'POST',headers:{cookie:admin},body:badWord});
  assert.equal(response.status,400);
  const invalidPdf=new FormData(); invalidPdf.append('images',new Blob(['%PDF-not-valid'],{type:'application/pdf'}),'bad.pdf');
  response=await fetch(`${base}/api/studies/${study.id}/images`,{method:'POST',headers:{cookie:admin},body:invalidPdf});
  assert.equal(response.status,201);
  await call(`/api/studies/${study.id}/report`,{cookie:admin,method:'PUT',expected:500,body:{status:'completed',report_text:'<p>test</p>'}});
  const after=(await call(`/api/studies/${study.id}`,{cookie:admin})).data;
  assert.equal(after.status,'waiting'); assert.equal(after.signed_at,null); assert.equal(after.comprehensive_pdf_url,null);
});

test('recipient selector prepares the approved file, doctor number and initiation log', async () => {
  const { JSDOM } = require('jsdom');
  const fs = require('node:fs');
  const path = require('node:path');
  const dom = new JSDOM('<!doctype html><body></body>', {url:'http://localhost/',runScripts:'outside-only'});
  const w = dom.window, calls = [], opened = [], downloads = [];
  try {
    w.URL.createObjectURL = () => 'blob:test'; w.URL.revokeObjectURL = () => {};
    w.HTMLAnchorElement.prototype.click = function () { downloads.push(this.download); };
    w.open = url => { opened.push(url); return {opener:null}; };
    w.fetch = async (target, options = {}) => {
      const url = String(target); calls.push({url,options});
      if (url.includes('comprehensive-pdf')) return new Response('%PDF-example',{headers:{'content-type':'application/pdf'}});
      if (url.includes('referring-doctor-contacts')) return Response.json({whatsapp_phone:'01012345678'});
      if (url.endsWith('/deliveries') && options.method === 'POST') return Response.json({id:7},{status:201});
      if (url.endsWith('/deliveries')) return Response.json([]);
      if (url === '/api/me') return Response.json({csrf_token:'test-token'});
      return Response.json({});
    };
    w.eval(fs.readFileSync(path.join(__dirname,'../public/common.js'),'utf8'));
    const study = {id:1,status:'completed',full_name:'Test Patient',study_name:'CT head',phone:'01099999999',
      referring_doctor:'Dr Ref',comprehensive_pdf_url:'/api/studies/1/comprehensive-pdf',approved_pdf_revision:'revision'};
    await w.RIS.openApprovedRecipientModal(study);
    const modal = w.document.getElementById('risApprovedRecipient');
    assert.equal(modal.querySelector('[data-phone]').value,'01099999999');
    const select = modal.querySelector('[data-recipient]'); select.value='doctor';
    select.dispatchEvent(new w.Event('change'));
    assert.equal(modal.querySelector('[data-phone]').value,'01012345678');
    assert.match(modal.querySelector('[data-message]').value,/Dr Ref/);
    modal.querySelector('[data-send]').click();
    await new Promise(resolve => setTimeout(resolve,30));
    assert.match(opened[0], /^https:\/\/web\.whatsapp\.com\/send\?phone=201012345678&text=/);
    assert.equal(downloads[0],'Test_Patient-CT_head-1.pdf');
    const logged = calls.find(item => item.url.endsWith('/deliveries') && item.options.method === 'POST');
    assert.deepEqual(JSON.parse(logged.options.body),{sent_to:'doctor',phone:'201012345678',revision:'revision'});
    assert.ok(w.document.getElementById('risApprovedRecipient'));
    assert.match(modal.querySelector('[data-hint]').textContent,/لم يتم تأكيد/);
    modal.querySelector('[data-close]').click();
    assert.equal(w.document.getElementById('risApprovedRecipient'),null);
  } finally { dom.window.close(); }
});

test('concurrent final approvals produce one immutable artifact', {timeout:60000}, async t => {
  const {call,login,base} = await startTestServer(t,{RIS_SOFFICE_PATH:'/nonexistent/soffice'});
  const admin=await login('admin','testadmin');
  const study=(await call('/api/studies',{cookie:admin,method:'POST',expected:201,
    body:{full_name:'Concurrent sign',modality:'CT',study_name:'CT',price:0,paid_amount:0}})).data;
  const send = text => fetch(`${base}/api/studies/${study.id}/report`,{method:'PUT',headers:{cookie:admin,'content-type':'application/json'},
    body:JSON.stringify({status:'completed',report_text:`<p>${text}</p>`})});
  const responses = await Promise.all([send('one'),send('two')]);
  assert.deepEqual(responses.map(r=>r.status).sort(),[200,409]);
  const final=(await call(`/api/studies/${study.id}`,{cookie:admin})).data;
  assert.equal(final.status,'completed'); assert.ok(final.comprehensive_pdf_url);
  const histories=await call(`/api/studies/${study.id}/deliveries`,{cookie:admin});
  assert.equal(histories.data.length,0);
});
