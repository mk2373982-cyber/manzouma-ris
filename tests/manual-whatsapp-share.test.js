const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const first = {id:1,patient_id:8,patient_code:'1001',full_name:'Demo Patient',phone:'01011111111',referring_doctor:'Dr First',status:'completed',approved_pdf_revision:'rev-one',approved_pdf_url:'/api/studies/1/approved-pdf?v=rev-one',study_name:'CT Brain',accession_number:'CT-001',created_at:'2026-12-01T10:00:00Z'};
const second = {...first,id:2,study_name:'CT Chest',accession_number:'CT-002',referring_doctor:'Dr Second',approved_pdf_revision:'rev-two',approved_pdf_url:'/api/studies/2/approved-pdf?v=rev-two'};
const draft = {...first,id:3,status:'in_progress',study_name:'Unapproved draft'};
const otherPatient = {...first,id:4,patient_id:9,study_name:'Other patient'};

function setup({rows=[first,second,draft,otherPatient],fetchPdf=null,historyFails=false}={}) {
  const dom = new JSDOM('<!doctype html><body><button id="origin">Share</button></body>',{url:'http://example.test/',runScripts:'outside-only'});
  const w=dom.window, calls=[], opened=[], downloads=[], created=[], revoked=[];
  w.URL.createObjectURL=blob=>{const url='blob:preview-'+created.length;created.push({blob,url});return url;};
  w.URL.revokeObjectURL=url=>revoked.push(url);
  w.HTMLAnchorElement.prototype.click=function(){downloads.push({name:this.download,url:this.href});};
  w.open=(url,target)=>{opened.push({url,target});return {opener:null};};
  w.fetch=async (target,options={})=>{
    const url=String(target); calls.push({url,options});
    if(url==='/api/patients/8/history') return historyFails ? Response.json({error:'Unavailable'},{status:500}) : Response.json({patient:{id:8},studies:rows});
    if(url.includes('/approved-pdf')) return fetchPdf ? fetchPdf(url) : new Response('%PDF-demo '+url,{headers:{'content-type':'application/octet-stream'}});
    if(url.includes('/referring-doctor-contacts')) return Response.json({whatsapp_phone:url.includes('Second')?'01022222222':'01033333333'});
    if(url.endsWith('/deliveries')) return options.method==='POST' ? Response.json({id:1},{status:201}) : Response.json([]);
    if(url==='/api/me') return Response.json({csrf_token:'test-csrf'});
    return Response.json({});
  };
  w.eval(fs.readFileSync(path.resolve(__dirname,'../public/common.js'),'utf8'));
  const query=selector=>w.document.querySelector('#risApprovedRecipient '+selector);
  async function waitFor(fn){for(let i=0;i<100;i++){if(fn())return;await new Promise(resolve=>setTimeout(resolve,10));}throw new Error('Sharing UI timeout');}
  return {dom,w,calls,opened,downloads,created,revoked,query,waitFor};
}

test('manual share lists only this patient’s approved exams and previews the selected archived PDF',async()=>{
  const h=setup();
  try {
    await h.w.RIS.openApprovedRecipientModal(first);
    const {query:q}=h;
    assert.deepEqual([...q('[data-study]').options].map(item=>item.value),['1','2']);
    assert.equal(q('[data-preview]').getAttribute('src'),'blob:preview-0');
    assert.equal(h.created[0].blob.type,'application/pdf');
    assert.equal(q('[data-phone]').value,'01011111111');
    assert.equal(q('[data-download]').disabled,false);
    assert.equal(q('[data-send]').disabled,false);
    assert.equal(q('[data-cloud-send]'),null);
    assert.ok(!h.calls.some(item=>item.url.includes('whatsapp-cloud')||item.url.includes('whatsapp-dispatches')));
    q('[data-recipient]').value='doctor';q('[data-recipient]').dispatchEvent(new h.w.Event('change'));
    assert.equal(q('[data-phone]').value,'01033333333');
    q('[data-study]').value='2';q('[data-study]').dispatchEvent(new h.w.Event('change'));
    assert.equal(q('[data-download]').disabled,true);
    await h.waitFor(()=>!q('[data-download]').disabled);
    assert.equal(q('[data-phone]').value,'01022222222');
    assert.match(q('[data-message]').value,/Dr Second/);assert.match(q('[data-message]').value,/CT Chest/);
    assert.ok(h.revoked.includes('blob:preview-0'));
    q('[data-download]').click();
    assert.equal(h.opened.length,0);
    assert.equal(h.downloads[0].name,'Demo_Patient-CT_Chest-CT-002.pdf');
    q('[data-send]').click();
    await h.waitFor(()=>h.calls.some(item=>item.options.method==='POST'&&item.url.endsWith('/deliveries')));
    assert.equal(h.downloads.length,1); // already downloaded, no duplicate download
    const opened=new URL(h.opened[0].url);
    assert.equal(opened.origin,'https://web.whatsapp.com');
    assert.equal(opened.searchParams.get('phone'),'201022222222');
    assert.match(opened.searchParams.get('text'),/CT Chest/);
    assert.equal(h.opened[0].target,'ris_whatsapp');
    const logged=h.calls.find(item=>item.options.method==='POST'&&item.url.endsWith('/deliveries'));
    assert.equal(logged.url,'/api/studies/2/deliveries');
    assert.deepEqual(JSON.parse(logged.options.body),{sent_to:'doctor',phone:'201022222222',revision:'rev-two'});
    assert.ok(h.w.document.getElementById('risApprovedRecipient'));
    assert.match(q('[data-hint]').textContent,/لم يتم تأكيد/);
    q('[data-close]').click();
    assert.ok(h.revoked.includes('blob:preview-1'));
  } finally {h.dom.window.close();}
});

test('a draft opens its patient archive for selecting a previously approved exam',async()=>{
  const h=setup();
  try {
    await h.w.RIS.openApprovedRecipientModal(draft);
    assert.equal(h.query('[data-study]').value,'1');
    assert.equal(h.query('[data-download]').disabled,false);
  } finally {h.dom.window.close();}
});

test('no approved exams or a missing PDF never enable sharing a wrong or partial file',async()=>{
  for(const options of [{rows:[draft,otherPatient]},{fetchPdf:async()=>new Response('Missing',{status:404})},{fetchPdf:async()=>Response.json({error:'Unexpected'})}]) {
    const h=setup(options);
    try {
      await h.w.RIS.openApprovedRecipientModal(first);
      assert.equal(h.query('[data-send]').disabled,true);
      assert.equal(h.query('[data-download]').disabled,true);
      assert.equal(h.opened.length,0);assert.equal(h.downloads.length,0);
    } finally {h.dom.window.close();}
  }
});

test('an old PDF fetch cannot replace the preview or recipient after switching exams',async()=>{
  let resolveFirst;
  const delayed=new Promise(resolve=>{resolveFirst=resolve;});
  const h=setup({fetchPdf:async url=>url.includes('/1/')?delayed:new Response('%PDF-second')});
  try {
    const opening=h.w.RIS.openApprovedRecipientModal(first);
    await h.waitFor(()=>h.query('[data-study]')?.options.length===2);
    h.query('[data-study]').value='2';h.query('[data-study]').dispatchEvent(new h.w.Event('change'));
    await h.waitFor(()=>h.query('[data-download]')?.disabled===false);
    resolveFirst(new Response('%PDF-late-first'));await opening;
    assert.match(h.query('[data-file-name]').textContent,/CT_Chest/);
    assert.match(h.query('[data-message]').value,/CT Chest/);
    assert.equal(h.created.length,1);
  } finally {resolveFirst(new Response('%PDF-first'));h.dom.window.close();}
});

test('invalid recipient cannot download/share, and unavailable history preserves the current approved exam',async()=>{
  const h=setup({historyFails:true});
  try {
    await h.w.RIS.openApprovedRecipientModal(first);
    assert.match(h.query('[data-list-hint]').textContent,/تعذر تحميل/);
    h.query('[data-phone]').value='bad';h.query('[data-send]').click();
    assert.equal(h.downloads.length,0);assert.equal(h.opened.length,0);
    assert.match(h.query('[data-hint]').textContent,/رقم واتساب صحيح/);
  } finally {h.dom.window.close();}
});
