const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const sqlite3 = require('sqlite3');
const { configuration, createProvider, registerWebhook, registerRoutes } = require('../lib/whatsapp-cloud');

const config = configuration({ RIS_WA_ACCESS_TOKEN:'test-secret-not-real',RIS_WA_PHONE_NUMBER_ID:'12345',RIS_WA_TEMPLATE_NAME:'medical_report',RIS_WA_APP_SECRET:'webhook-test',RIS_WA_VERIFY_TOKEN:'verify-test' });

test('official provider uploads the PDF privately and sends one document template with message', async () => {
  const calls = [];
  let sending = false;
  const provider = createProvider(config, async (url, options) => {
    calls.push({url,options});
    return {ok:true,json:async () => url.endsWith('/media') ? {id:'1111'} : {messages:[{id:'wamid.example'}]}};
  });
  const result = await provider({bytes:Buffer.from('%PDF-private'),filename:'report-1001.pdf',phone:'201012345678',message:'Hello patient',onSending:() => {sending=true;}});
  assert.equal(result,'wamid.example'); assert.ok(sending); assert.equal(calls.length,2);
  assert.equal(calls[0].url,'https://graph.facebook.com/v23.0/12345/media');
  assert.equal(await calls[0].options.body.get('file').text(),'%PDF-private');
  const payload = JSON.parse(calls[1].options.body);
  assert.equal(payload.type,'template'); assert.equal(payload.to,'201012345678');
  assert.equal(payload.template.components[0].parameters[0].document.id,'1111');
  assert.equal(payload.template.components[1].parameters[0].text,'Hello patient');
  assert.ok(!JSON.stringify(payload).includes('http')); // no public report URL
  assert.equal(calls[0].options.redirect,'error');
});

test('session mode uses a document caption and requires explicit 24-hour confirmation', async () => {
  let calls = 0, message;
  const session = createProvider({...config,template:''},async (url,options) => {
    calls++; if (url.endsWith('/messages')) message=JSON.parse(options.body);
    return {ok:true,json:async () => url.endsWith('/media') ? {id:'222'} : {messages:[{id:'sent'}]}};
  });
  const input = {bytes:Buffer.from('%PDF'),filename:'file.pdf',phone:'201012345678',message:'Caption',onSending:()=>{}};
  await assert.rejects(session(input),error => error.status === 400);
  assert.equal(calls,0);
  await session({...input,windowConfirmed:true});
  assert.equal(message.document.caption,'Caption'); assert.equal(message.type,'document');
  assert.equal(configuration({RIS_WA_PHONE_NUMBER_ID:'https://invalid'}).enabled,false);
});

async function harness(t, provider) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(),'ris-cloud-'));
  const pdf = path.join(temp,'approved.pdf'); fs.writeFileSync(pdf,'%PDF-final');
  const sqlite = new sqlite3.Database(':memory:');
  const run = (sql,params=[]) => new Promise((resolve,reject) => sqlite.run(sql,params,function(error) { if(error) reject(error); else resolve({lastID:this.lastID,changes:this.changes}); }));
  const get = (sql,params=[]) => new Promise((resolve,reject) => sqlite.get(sql,params,(error,row) => error ? reject(error) : resolve(row)));
  const all = (sql,params=[]) => new Promise((resolve,reject) => sqlite.all(sql,params,(error,rows) => error ? reject(error) : resolve(rows)));
  let tail=Promise.resolve();
  const db = {run,get,all,createAuditLog:async()=>{},withTransaction:fn => {
    const work=tail.then(async () => { await run('BEGIN'); try { const result=await fn(db); await run('COMMIT'); return result; } catch(error) { await run('ROLLBACK'); throw error; } });
    tail=work.catch(()=>{}); return work;
  }};
  await run(`CREATE TABLE whatsapp_dispatches(id TEXT PRIMARY KEY,study_id INTEGER,user_id INTEGER,recipient TEXT,phone TEXT,revision TEXT,request_hash TEXT,status TEXT DEFAULT 'sending',provider_id TEXT,created_at TEXT DEFAULT CURRENT_TIMESTAMP,updated_at TEXT DEFAULT CURRENT_TIMESTAMP)`);
  await run(`CREATE TABLE whatsapp_receipts(provider_id TEXT PRIMARY KEY,status TEXT,updated_at TEXT DEFAULT CURRENT_TIMESTAMP)`);
  const app=express();
  registerWebhook(app,db,config);
  app.use(express.json());
  const study={id:7,patient_code:'1001',status:'completed',approved_pdf_revision:'approved-revision'};
  registerRoutes(app,{db,config,provider, requireRoles:(...roles) => (req,res,next) => {
    const role=req.get('x-role'); if(!roles.includes(role)) return res.sendStatus(403);
    req.user={id:1,role}; next();
  },lock:(_req,_res,next)=>next(),reportStudy:async (_db,id)=>id === 7 ? study : null,
  assertAuthor:(_study,user)=>{if(user.role==='doctor') throw Object.assign(new Error('Not assigned'),{status:403});},
  getPdf:item=>item.status === 'completed' ? pdf : null,financeFail:(res,error)=>res.status(error.status||500).json({error:error.message}),broadcastEvent:()=>{}});
  const server=app.listen(0,'127.0.0.1'); await new Promise(resolve=>server.once('listening',resolve));
  t.after(async () => { await new Promise(resolve=>server.close(resolve)); await new Promise(resolve=>sqlite.close(resolve)); fs.rmSync(temp,{recursive:true,force:true}); });
  const base=`http://127.0.0.1:${server.address().port}`;
  const send=async (body,role='reception') => {
    const result=await fetch(base+'/api/studies/7/whatsapp-dispatches',{method:'POST',headers:{'content-type':'application/json','x-role':role},body:JSON.stringify(body)});
    return {status:result.status,body:await result.json().catch(()=>({}))};
  };
  const input=()=>({request_id:crypto.randomUUID(),phone:'201012345678',recipient:'patient',revision:'approved-revision',message:'Private medical file',consent:true});
  return {db,base,send,input,study};
}

test('official route validates consent/revision/role and durably deduplicates sends', async t => {
  let requests=0;
  const {send,input,db} = await harness(t,async ({onSending})=>{requests++;onSending();return 'wamid.accepted';});
  const body=input();
  assert.equal((await send({...body,consent:false})).status,400);
  assert.equal((await send({...body,revision:'old'})).status,409);
  assert.equal((await send(body,'doctor')).status,403);
  const first=await send(body);
  assert.equal(first.status,201); assert.equal(first.body.status,'accepted');
  assert.equal((await send(body)).body.duplicate,true);
  assert.equal((await send({...body,message:'changed'})).status,409);
  assert.equal((await send(input())).status,409);
  assert.equal(requests,1);
  assert.equal((await db.get('SELECT COUNT(*) AS total FROM whatsapp_dispatches')).total,1);
});

test('lost provider acknowledgement is unknown, with no automatic retry or false delivery', async t => {
  let requests=0;
  const {send,input,db}=await harness(t,async ({onSending})=>{requests++;onSending();throw new Error('timeout');});
  const body=input();
  const result=await send(body);
  assert.equal(result.status,502); assert.equal(result.body.status,'unknown');
  assert.equal((await send(body)).body.status,'unknown');
  assert.equal(requests,1);
  assert.equal((await db.get('SELECT status FROM whatsapp_dispatches')).status,'unknown');
});

test('signed webhook tracks delivery without out-of-order downgrades and retains early receipts', async t => {
  const {base,send,input,db}=await harness(t,async ({onSending})=>{onSending();return 'wamid.receipt';});
  const webhook=async (status,signature=true,id='wamid.receipt')=>{
    const raw=JSON.stringify({entry:[{changes:[{value:{metadata:{phone_number_id:'12345'},statuses:[{id,status}]}}]}]});
    const result=await fetch(base+'/integrations/whatsapp',{method:'POST',headers:{'content-type':'application/json','x-hub-signature-256':signature ? 'sha256='+crypto.createHmac('sha256',config.appSecret).update(raw).digest('hex') : 'sha256=invalid'},body:raw});
    return result.status;
  };
  assert.equal(await webhook('delivered',false),403);
  assert.equal(await webhook('delivered'),200); // receipt arrives before HTTP send acknowledgement
  const result=await send(input()); assert.equal(result.body.status,'delivered');
  assert.equal(await webhook('sent'),200);
  assert.equal((await db.get('SELECT status FROM whatsapp_dispatches')).status,'delivered');
  await webhook('read'); await webhook('failed');
  assert.equal((await db.get('SELECT status FROM whatsapp_dispatches')).status,'read');
  assert.equal((await fetch(base+'/integrations/whatsapp?hub.mode=subscribe&hub.verify_token=wrong')).status,403);
  const challenge=await fetch(base+'/integrations/whatsapp?hub.mode=subscribe&hub.verify_token=verify-test&hub.challenge=123');
  assert.equal(await challenge.text(),'123');
});

test('recipient UI official send posts one operation without downloading or opening a chat', async () => {
  const { JSDOM } = require('jsdom');
  const dom = new JSDOM('<!doctype html><body></body>', {url:'http://example.test/',runScripts:'outside-only'});
  const w = dom.window, calls = [];
  let downloads=0, opened=0;
  w.open=()=>{opened++;return {};};
  w.HTMLAnchorElement.prototype.click=()=>{downloads++;};
  w.fetch=async (target,options={})=>{
    const url=String(target); calls.push({url,options});
    if(url.includes('comprehensive-pdf')) return new Response('%PDF-private',{headers:{'content-type':'application/pdf'}});
    if(url==='/api/whatsapp-cloud/status') return Response.json({configured:true,mode:'template',receipt_tracking:true});
    if(url.endsWith('/whatsapp-dispatches')) return options.method==='POST' ? Response.json({id:'dispatch',status:'accepted'},{status:201}) : Response.json([]);
    if(url.endsWith('/deliveries')) return Response.json([]);
    if(url==='/api/me') return Response.json({csrf_token:'test-csrf'});
    return Response.json({});
  };
  try {
    w.eval(fs.readFileSync(path.resolve(__dirname,'../public/common.js'),'utf8'));
    await w.RIS.openOfficialRecipientModal({id:7,status:'completed',approved_pdf_revision:'revision',comprehensive_pdf_url:'/api/studies/7/comprehensive-pdf',phone:'01012345678',full_name:'Synthetic Patient',study_name:'CT'});
    const modal=w.document.getElementById('risApprovedRecipient');
    const send=modal.querySelector('[data-cloud-send]');
    assert.equal(send.disabled,true);
    const consent=modal.querySelector('[data-consent]'); consent.checked=true;consent.dispatchEvent(new w.Event('change'));
    assert.equal(send.disabled,false);
    send.click(); send.click();
    for(let i=0;i<50;i++){if(modal.querySelector('[data-cloud-info]').textContent.includes('قبله واتساب')) break;await new Promise(resolve=>setTimeout(resolve,10));}
    const posts=calls.filter(call=>call.url.endsWith('/whatsapp-dispatches')&&call.options.method==='POST');
    assert.equal(posts.length,1);
    const body=JSON.parse(posts[0].options.body);
    assert.equal(body.consent,true);assert.equal(body.revision,'revision');assert.equal(body.phone,'201012345678');
    assert.match(body.message,/Synthetic Patient/);
    assert.equal(opened,0);assert.equal(downloads,0);assert.equal(send.disabled,true);
  } finally {dom.window.close();}
});
