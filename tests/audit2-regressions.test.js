const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const sharp = require('sharp');
const { JSDOM } = require('jsdom');
const fetch = require('./helpers/fetch');
const { startTestServer } = require('./helpers/server');

async function waitFor(predicate) {
  for (let i = 0; i < 150; i++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  throw new Error('UI operation timed out');
}
function openPage(file, base, cookie) {
  const root = path.resolve(__dirname, '..'), html = fs.readFileSync(path.join(root, 'public', file), 'utf8');
  const dom = new JSDOM(html, {url:base + '/' + file, runScripts:'outside-only', pretendToBeVisual:true});
  const win = dom.window, errors = [];
  win.addEventListener('error', event => errors.push(event.error || event.message));
  win.fetch = (url, options = {}) => fetch(new URL(url, base), {...options, headers:{...options.headers, cookie}});
  win.EventSource = class { addEventListener() {} close() {} };
  win.eval(fs.readFileSync(path.join(root, 'public/common.js'), 'utf8'));
  for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) if (!/\bsrc\s*=/.test(match[1])) win.eval(match[2]);
  return {dom, win, errors};
}

test('legacy database-only restore is disabled for raw and multipart uploads', {timeout:60000}, async t => {
  const {base, call, login} = await startTestServer(t);
  const admin = await login('admin','testadmin');
  const backup = await fetch(base + '/api/backup', {headers:{cookie:admin}});
  const bytes = Buffer.from(await backup.arrayBuffer());
  const patient = (await call('/api/patients',{cookie:admin,method:'POST',expected:201,body:{full_name:'Still here'}})).data;
  let r = await fetch(base + '/api/restore',{method:'POST',headers:{cookie:admin,'content-type':'application/octet-stream'},body:bytes});
  assert.equal(r.status,410);
  const form = new FormData(); form.append('database',new Blob([bytes]),'backup.db');
  r = await fetch(base + '/api/restore',{method:'POST',headers:{cookie:admin},body:form});
  assert.equal(r.status,410);
  assert.equal((await call(`/api/patients/${patient.id}`,{cookie:admin})).data.full_name,'Still here');
  const html = fs.readFileSync(path.join(__dirname,'../public/admin.html'),'utf8');
  assert.match(html, /id="restoreFileInput" accept="\.zip"/);
  assert.doesNotMatch(html, /apiFetch\(['"]\/api\/restore['"]/);
});

test('financial edits require an observed balance and reject stale simultaneous submissions', {timeout:60000}, async t => {
  const {base, call, login, all} = await startTestServer(t);
  const admin = await login('admin','testadmin');
  const study = (await call('/api/studies',{cookie:admin,method:'POST',expected:201,
    body:{full_name:'Concurrent',modality:'CT',study_name:'CT',price:100,paid_amount:0}})).data;
  const url = `/api/studies/${study.id}/edit-details`;
  await call(url,{cookie:admin,method:'PUT',expected:400,body:{paid_amount:50}});
  await call(`/api/studies/${study.id}/request-change`,{cookie:admin,method:'POST',expected:400,
    body:{request_type:'edit',reason:'missing baseline',paid_amount:50}});
  const request = amount => fetch(base+url,{method:'PUT',headers:{cookie:admin,'content-type':'application/json'},
    body:JSON.stringify({paid_amount:amount,expected_paid_amount:0})});
  const responses = await Promise.all([request(50),request(80)]);
  assert.deepEqual(responses.map(r=>r.status).sort(),[200,409]);
  const actual = (await call(`/api/studies/${study.id}`,{cookie:admin})).data.paid_amount;
  assert.ok([50,80].includes(actual));
  const movements = await all('SELECT amount FROM study_payments WHERE study_id=?',[study.id]);
  assert.deepEqual(movements.map(row=>row.amount),[actual]);
  await call(`/api/studies/${study.id}/request-change`,{cookie:admin,method:'POST',expected:409,
    body:{request_type:'edit',reason:'stale',paid_amount:90,expected_paid_amount:0}});
});

test('attachment deletion requires manager authorization and audit, with rollback on audit failure', {timeout:60000}, async t => {
  const {base,call,login,all,run} = await startTestServer(t);
  const admin=await login('admin','testadmin');
  await call('/api/admin/manager-pin',{cookie:admin,method:'PUT',body:{manager_pin:'8391'}});
  await call('/api/users',{cookie:admin,method:'POST',expected:201,body:{username:'rec',role:'reception',full_name:'Reception',password:'testpass'}});
  const rec=await login('rec');
  const study=(await call('/api/studies',{cookie:rec,method:'POST',expected:201,
    body:{full_name:'Attachment',modality:'CT',study_name:'CT',price:0,paid_amount:0}})).data;
  const png=await sharp({create:{width:10,height:10,channels:3,background:'#f00'}}).png().toBuffer();
  const form=new FormData(); form.append('images',new Blob([png],{type:'image/png'}),'scan.png');
  form.append('images',new Blob(['%PDF-1.4\nexample'],{type:'application/pdf'}),'document.pdf');
  const upload=await fetch(`${base}/api/studies/${study.id}/images`,{method:'POST',headers:{cookie:rec},body:form});
  assert.equal(upload.status,201); const result=await upload.json();
  const img=result.images[0], doc=result.documents[0];
  await call(img.url,{cookie:rec,method:'DELETE',expected:403,body:{}});
  await call(img.url,{cookie:rec,method:'DELETE',expected:403,body:{manager_pin:'wrong'}});
  assert.equal((await fetch(base+img.url,{headers:{cookie:rec}})).status,200);
  await run("CREATE TRIGGER reject_attachment_audit BEFORE INSERT ON study_audit_logs WHEN NEW.reason='attachment_deleted' BEGIN SELECT RAISE(ABORT,'audit fail'); END");
  await call(img.url,{cookie:admin,method:'DELETE',expected:500,body:{}});
  assert.equal((await fetch(base+img.url,{headers:{cookie:rec}})).status,200);
  await run('DROP TRIGGER reject_attachment_audit');
  await call(img.url,{cookie:rec,method:'DELETE',body:{manager_pin:'8391'}});
  await call(doc.url,{cookie:admin,method:'DELETE',body:{}});
  const logs=await all("SELECT * FROM study_audit_logs WHERE study_id=? AND reason='attachment_deleted' ORDER BY id",[study.id]);
  assert.equal(logs.length,2);
  assert.equal(JSON.parse(logs[0].old_values).attachment,img.filename);
  assert.deepEqual(JSON.parse(logs[0].new_values).authorization,{method:'shared_manager_pin',manager_id:null});
  assert.equal(JSON.parse(logs[1].old_values).type,'pdf');
  assert.equal(JSON.parse(logs[1].new_values).authorization.method,'admin_session');
  assert.ok(!JSON.stringify(logs).includes('8391'));
  const saved=await fetch(`${base}/api/studies/${study.id}/save-compiled`,{method:'POST',headers:{cookie:rec,'content-type':'application/pdf'},body:Buffer.from('%PDF-1.4\narchive')});
  assert.equal(saved.status,200); const archive=(await saved.json()).archive;
  await call(archive.url,{cookie:rec,method:'DELETE',expected:403,body:{}});
  await call(archive.url,{cookie:rec,method:'DELETE',body:{manager_pin:'8391'}});
  const archiveLogs=await all("SELECT * FROM study_audit_logs WHERE reason='attachment_deleted' AND study_id IS NULL");
  assert.equal(archiveLogs.length,1); assert.equal(JSON.parse(archiveLogs[0].old_values).patient_id,study.patient_id);
  assert.equal(JSON.parse(archiveLogs[0].old_values).type,'patient_archive_pdf');
});

test('period summaries, displayed ledger and CSV reconcile dated movements and both expense sources', {timeout:60000}, async t => {
  const {base,call,login,run} = await startTestServer(t);
  const admin=await login('admin','testadmin');
  const study=(await call('/api/studies',{cookie:admin,method:'POST',expected:201,
    body:{full_name:'Ledger person',modality:'CT',study_name:'CT',price:100,paid_amount:20,payment_method:'Cash'}})).data;
  // The study was registered years ago but all actual movements below are today.
  await run("UPDATE studies SET created_at='2000-01-01 10:00:00' WHERE id=?",[study.id]);
  await run("INSERT INTO study_payments(study_id,amount,payment_method,kind,created_at) VALUES(?,17,'InstaPay','legacy','2000-01-01 10:00:00')",[study.id]);
  await call(`/api/studies/${study.id}/edit-details`,{cookie:admin,method:'PUT',body:{paid_amount:50,expected_paid_amount:20}});
  await call(`/api/studies/${study.id}/edit-details`,{cookie:admin,method:'PUT',body:{paid_amount:40,expected_paid_amount:50}});
  await call(`/api/studies/${study.id}/cancel`,{cookie:admin,method:'POST',body:{reason:'refund',refund_amount:15}});
  await call('/api/expenses',{cookie:admin,method:'POST',expected:201,body:{title:'General expense',amount:5,category:'عام'}});
  await call('/api/daily-expenses',{cookie:admin,method:'POST',expected:201,body:{description:'Daily expense',amount:7,category:'نثريات أخرى'}});
  const day = new Date();
  const today = `${day.getFullYear()}-${String(day.getMonth()+1).padStart(2,'0')}-${String(day.getDate()).padStart(2,'0')}`;
  const url=`/api/admin/finance-period?from=${today}&to=${today}`;
  const data=(await call(url,{cookie:admin})).data;
  assert.equal(data.complete,true); assert.equal(data.totals.total_collection,25);
  assert.equal(data.totals.cash_collection,25); assert.equal(data.totals.refunds,15);
  assert.equal(data.totals.total_expenses,12); assert.equal(data.totals.net_profit,13); assert.equal(data.totals.net_cash,13);
  assert.equal(data.totals.studies_count,0);
  assert.deepEqual(data.ledger.filter(row=>row.source==='payment').map(row=>row.amount).sort((a,b)=>a-b),[-15,-10,20,30]);
  assert.equal(data.ledger.filter(row=>row.source==='expense').length,1);
  assert.equal(data.ledger.filter(row=>row.source==='daily_expense').length,1);
  const historical=(await call('/api/admin/finance-period?from=2000-01-01&to=2000-01-01',{cookie:admin})).data;
  assert.equal(historical.totals.total_collection,17); assert.equal(historical.ledger[0].kind,'legacy');
  await call('/api/admin/finance-period?from=2000-01-01&to=2002-01-01',{cookie:admin,expected:400});
  const {dom,win,errors}=openPage('admin.html',base,admin);
  try {
    await waitFor(()=>win.document.querySelector('#ledgerBody')?.textContent.includes('Ledger person'));
    const rows=win.document.querySelectorAll('#ledgerBody tr');
    assert.equal(rows.length,6);
    assert.ok(win.document.querySelector('#ledgerBody').textContent.includes('General expense'));
    assert.ok(win.document.querySelector('#ledgerBody').textContent.includes('Daily expense'));
    assert.ok(win.document.querySelector('#statRefunds').textContent.includes('15'));
    win.document.querySelector('[data-period="week"]').click();
    await waitFor(()=>win.document.querySelector('[data-period="week"]').getAttribute('aria-pressed')==='true');
    assert.equal(win.document.querySelectorAll('#ledgerBody tr').length,6);
    win.document.getElementById('financeFrom').value=today;
    win.document.getElementById('financeTo').value=today;
    win.document.getElementById('customDateForm').dispatchEvent(new win.Event('submit',{bubbles:true,cancelable:true}));
    await waitFor(()=>win.document.querySelector('[data-period="custom"]').getAttribute('aria-pressed')==='true');
    let blob;
    win.URL.createObjectURL = value => { blob=value; return 'blob:test'; };
    win.URL.revokeObjectURL = () => {};
    win.HTMLAnchorElement.prototype.click = () => {};
    win.document.getElementById('exportLedgerBtn').click();
    assert.ok(blob);
    const csv=await new Promise((resolve,reject)=>{const reader=new win.FileReader();reader.onload=()=>resolve(reader.result);reader.onerror=reject;reader.readAsText(blob);});
    assert.ok(csv.includes('Ledger person')); assert.ok(csv.includes('General expense')); assert.ok(csv.includes('Daily expense'));
    assert.equal(csv.trim().split(/\r?\n/).length,7);
    assert.deepEqual(errors,[]);
  } finally {dom.window.close();}
});

test('reception edit form sends its original balance for instant and approval modes', {timeout:60000}, async t => {
  const {base,call,login} = await startTestServer(t);
  const admin=await login('admin','testadmin');
  await call('/api/admin/manager-pin',{cookie:admin,method:'PUT',body:{manager_pin:'8391'}});
  await call('/api/users',{cookie:admin,method:'POST',expected:201,body:{username:'rec',role:'reception',full_name:'Reception',password:'testpass'}});
  const rec=await login('rec');
  const study=(await call('/api/studies',{cookie:rec,method:'POST',expected:201,
    body:{full_name:'Form stale',modality:'CT',study_name:'CT',price:100,paid_amount:0}})).data;
  const {dom,win,errors}=openPage('index.html',base,rec);
  const calls=[]; const original=win.fetch;
  win.fetch=async (url,options={}) => {
    const response=await original(url,options);
    if (/\/edit-details$|\/request-change$/.test(String(url))) calls.push({url,body:JSON.parse(options.body),status:response.status});
    return response;
  };
  try {
    await waitFor(()=>win.document.querySelector(`[data-action="request-change"][data-id="${study.id}"]`));
    win.document.querySelector(`[data-action="request-change"][data-id="${study.id}"]`).click();
    await call(`/api/studies/${study.id}/edit-details`,{cookie:admin,method:'PUT',body:{paid_amount:50,expected_paid_amount:0}});
    win.document.getElementById('rc_reason').value='stale form';
    win.document.getElementById('rc_manager_pin').value='8391';
    win.document.getElementById('rc_paid').value='80';
    win.document.getElementById('requestChangeForm').dispatchEvent(new win.Event('submit',{bubbles:true,cancelable:true}));
    await waitFor(()=>calls.length===1);
    assert.equal(calls[0].status,409); assert.equal(calls[0].body.expected_paid_amount,0);
    win.document.querySelector('input[name="rc_mode"][value="approval"]').click();
    win.document.getElementById('requestChangeForm').dispatchEvent(new win.Event('submit',{bubbles:true,cancelable:true}));
    await waitFor(()=>calls.length===2);
    assert.equal(calls[1].status,409); assert.equal(calls[1].body.expected_paid_amount,0);
    assert.equal((await call(`/api/studies/${study.id}`,{cookie:admin})).data.paid_amount,50);
    assert.deepEqual(errors,[]);
  } finally {dom.window.close();}
});

test('period ledger reports truncation and complete totals above its row limit', {timeout:60000}, async t => {
  const {call,login,run} = await startTestServer(t);
  const admin=await login('admin','testadmin');
  const study=(await call('/api/studies',{cookie:admin,method:'POST',expected:201,
    body:{full_name:'Large ledger',modality:'CT',study_name:'CT',price:0,paid_amount:0}})).data;
  await run(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<10001)
    INSERT INTO study_payments(study_id,amount,payment_method,kind,created_at)
    SELECT ?,1,'Cash','legacy','2000-01-01 10:00:00' FROM n`,[study.id]);
  const data=(await call('/api/admin/finance-period?from=2000-01-01&to=2000-01-01',{cookie:admin})).data;
  assert.equal(data.complete,false); assert.equal(data.ledger.length,10000);
  assert.equal(data.totals.total_collection,10001); assert.equal(data.totals.cash_collection,10001);
});

test('reception attachment UI prompts for a manager PIN before deletion', {timeout:60000}, async t => {
  const {base,call,login,all} = await startTestServer(t);
  const admin=await login('admin','testadmin');
  await call('/api/admin/manager-pin',{cookie:admin,method:'PUT',body:{manager_pin:'8391'}});
  await call('/api/users',{cookie:admin,method:'POST',expected:201,body:{username:'rec',role:'reception',full_name:'Reception',password:'testpass'}});
  const rec=await login('rec');
  const study=(await call('/api/studies',{cookie:rec,method:'POST',expected:201,
    body:{full_name:'UI image',modality:'CT',study_name:'CT',price:0,paid_amount:0}})).data;
  const png=await sharp({create:{width:8,height:8,channels:3,background:'#0f0'}}).png().toBuffer();
  const form=new FormData();form.append('images',new Blob([png],{type:'image/png'}),'scan.png');
  const uploaded=await fetch(`${base}/api/studies/${study.id}/images`,{method:'POST',headers:{cookie:rec},body:form});
  assert.equal(uploaded.status,201);
  const {dom,win,errors}=openPage('index.html',base,rec);
  try {
    await waitFor(()=>win.document.querySelector(`[data-action="folder"][data-id="${study.id}"]`));
    win.document.querySelector(`[data-action="folder"][data-id="${study.id}"]`).click();
    await waitFor(()=>win.document.querySelector('[data-img-delete]'));
    win.RIS.showConfirmModal=async()=>true;
    win.document.querySelector('[data-img-delete]').click();
    await waitFor(()=>!win.document.getElementById('managerPinModal').classList.contains('hidden'));
    win.document.getElementById('manager_pin_input').value='8391';
    win.document.getElementById('managerPinForm').dispatchEvent(new win.Event('submit',{bubbles:true,cancelable:true}));
    await waitFor(()=>win.document.getElementById('managerPinModal').classList.contains('hidden'));
    assert.equal((await all("SELECT id FROM study_audit_logs WHERE study_id=? AND reason='attachment_deleted'",[study.id])).length,1);
    assert.deepEqual(errors,[]);
  } finally {dom.window.close();}
});
