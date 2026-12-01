const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const vm = require('node:vm');
const root = path.resolve(__dirname, '..');

test('all JavaScript and inline scripts parse and have no conflict markers', () => {
  const conflictMarker = /^(?:<{7} |={7}\s*$|>{7} )/m;
  for (const file of ['server.js', 'database.js', 'full-backup.js', 'full-restore.js', 'whatsapp-outbox.js', 'public/common.js']) {
    assert.doesNotMatch(fs.readFileSync(path.join(root, file), 'utf8'), conflictMarker, file);
    const result = spawnSync(process.execPath, ['--check', file], { cwd: root });
    assert.equal(result.status, 0, String(result.stderr));
  }
  for (const file of ['public/index.html', 'public/admin.html', 'public/doctor.html', 'public/login.html']) {
    const html = fs.readFileSync(path.join(root, file), 'utf8');
    assert.doesNotMatch(html, conflictMarker, file);
    for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
      if (!/\bsrc\s*=/.test(match[1])) new vm.Script(match[2], { filename: file });
    }
  }
});

test('API, permissions, audit, approvals, expenses and realtime', { timeout: 60000 }, async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ris-audit-'));
  const port = 32000 + Math.floor(Math.random() * 20000);
  const env = { ...process.env, PORT: String(port), RIS_DB_PATH: path.join(temp, 'db.sqlite'), RIS_UPLOADS_DIR: path.join(temp, 'uploads'), DEFAULT_ADMIN_PASSWORD: 'testadmin', DEFAULT_RECEPTION_PASSWORD: 'testrec' };
  const child = spawn(process.execPath, ['server.js'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const childClosed = new Promise(resolve => child.once('close', resolve));
  let output = ''; child.stdout.on('data', b => output += b); child.stderr.on('data', b => output += b);
  const base = `http://127.0.0.1:${port}`;
  try {
    let ready = false;
    for (let i = 0; i < 100 && !ready; i++) {
      if (child.exitCode !== null) throw new Error(output);
      try { ready = (await fetch(base + '/api/settings')).ok; } catch {}
      if (!ready) await new Promise(r => setTimeout(r, 100));
    }
    assert.ok(ready, output);
    async function call(url, { cookie, method = 'GET', body, expected = 200 } = {}) {
      const res = await fetch(base + url, {method, headers: {'content-type':'application/json', ...(cookie ? {cookie} : {})}, ...(body ? {body:JSON.stringify(body)} : {})});
      const data = await res.json();
      assert.equal(res.status, expected, `${method} ${url}: ${JSON.stringify(data)}\n${output}`);
      return {data, cookie: res.headers.get('set-cookie')?.split(';')[0]};
    }
    const admin = (await call('/api/login', {method:'POST', body:{username:'admin',password:'testadmin'}})).cookie;
    const freshUsers = (await call('/api/users', {cookie:admin})).data;
    assert.deepEqual(freshUsers.map(u => u.username), ['admin']);
    const freshSettings = (await call('/api/settings')).data;
    for (const field of ['center_name_ar', 'center_name_en', 'tagline', 'address', 'phones', 'logo_path', 'default_doctor_name', 'default_doctor_title', 'receipt_footer_note']) assert.equal(freshSettings[field], '', field);
    const sqlite3 = require('sqlite3');
    const raw = new sqlite3.Database(env.RIS_DB_PATH, sqlite3.OPEN_READONLY);
    try {
      for (const table of ['patients', 'studies', 'daily_expenses', 'expenses', 'referring_doctor_contacts', 'exam_presets', 'report_templates']) {
        const row = await new Promise((resolve, reject) => raw.get(`SELECT COUNT(*) AS count FROM ${table}`, (err, value) => err ? reject(err) : resolve(value)));
        assert.equal(row.count, 0, table);
      }
    } finally { await new Promise(resolve => raw.close(resolve)); }
    await call('/api/users', {cookie:admin, method:'POST', expected:201, body:{username:'reception',full_name:'موظف الاستقبال',role:'reception',password:'testrec'}});
    await call('/api/users', {cookie:admin, method:'POST', expected:201, body:{username:'doctor',full_name:'طبيب',role:'doctor',password:'testdoctor'}});
    const rec = (await call('/api/login', {method:'POST', body:{username:'reception',password:'testrec'}})).cookie;
    const doctor = (await call('/api/login', {method:'POST', body:{username:'doctor',password:'testdoctor'}})).cookie;
    await call('/api/admin/manager-pin', {cookie:admin, method:'PUT', body:{manager_pin:'8391'}});
    const settings = (await call('/api/settings')).data;
    assert.equal(settings.manager_pin, undefined); assert.equal(settings.manager_pin_set, true);
    const ac = new AbortController();
    const stream = await fetch(base + '/api/events', {headers:{cookie: rec}, signal: ac.signal});
    assert.equal(stream.status, 200);
    const reader = stream.body.getReader();
    const expense = (await call('/api/daily-expenses', {cookie:rec, method:'POST', expected:201, body:{amount:35,category:'صيانة',description:'test'}})).data.expense;
    let frames = ''; while (!frames.includes('expense:created')) { const {value,done} = await reader.read(); assert.ok(!done); frames += Buffer.from(value).toString(); }
    ac.abort();
    assert.equal((await call('/api/daily-expenses', {cookie:rec})).data.total, 35);
    assert.equal((await call('/api/stats', {cookie:rec})).data.net_cash, -35);
    await call('/api/daily-expenses/'+expense.id, {cookie:rec, method:'DELETE', body:{}, expected:403});
    await call('/api/daily-expenses/'+expense.id, {cookie:rec, method:'DELETE', body:{manager_pin:'8391'}});
    assert.equal((await call('/api/daily-expenses', {cookie:rec})).data.total, 0);
    const study = (await call('/api/studies', {cookie:rec, method:'POST', expected:201, body:{full_name:'مريض اختبار',modality:'CT',study_name:'CT',price:100,paid_amount:50}})).data;
    assert.ok(study.id);
    for (const asset of ['/tailwind.css', '/fonts.css', '/vendor/fonts/cairo/index.css',
      '/vendor/html2canvas.js', '/vendor/jspdf.js', '/vendor/pdf-lib.js', '/vendor/fflate.js', '/vendor/pdfjs/pdf.worker.min.mjs']) {
      const assetResponse = await fetch(base + asset);
      assert.equal(assetResponse.status, 200, asset);
      await assetResponse.body.cancel();
    }

    const attachment = Buffer.from('%PDF-1.7\n');
    const studyFiles = new FormData();
    studyFiles.set('images', new Blob([attachment], {type:'application/pdf'}), 'report.pdf');
    const sentFiles = await fetch(base + `/api/studies/${study.id}/images`, {method:'POST', headers:{cookie:rec}, body:studyFiles});
    assert.equal(sentFiles.status, 201);
    const {documents} = await sentFiles.json();
    const rawPdf = await fetch(base + `/api/studies/${study.id}/document-content?file=${encodeURIComponent(documents[0].filename)}`, {headers:{cookie:rec}});
    assert.equal(rawPdf.headers.get('content-type'), 'application/octet-stream');
    assert.deepEqual(Buffer.from(await rawPdf.arrayBuffer()), attachment);

    const draftBody = new FormData();
    draftBody.set('phone', '201012345678');
    draftBody.set('message', 'رسالة اختبار مؤجلة');
    draftBody.set('study_ids', JSON.stringify([study.id]));
    draftBody.set('pdf', new Blob([attachment], {type:'application/pdf'}), 'تقرير.pdf');
    const outbox = '/api/whatsapp-outbox';
    const queued = await fetch(base + outbox, {method:'POST', headers:{cookie:rec}, body:draftBody});
    assert.equal(queued.status, 201, output);
    const {id: draftId} = await queued.json();
    assert.equal((await call(outbox, {cookie:rec})).data.drafts[0].pdf_name, 'تقرير.pdf');
    assert.deepEqual((await call(outbox, {cookie:doctor})).data.drafts, []);
    await call(`${outbox}/${draftId}/attachment`, {cookie:doctor, expected:404});
    await call(`${outbox}/${draftId}/sent`, {cookie:doctor, method:'POST', expected:404});
    const localPdf = await fetch(base + `${outbox}/${draftId}/attachment`, {headers:{cookie:rec}});
    assert.equal(localPdf.status, 200);
    assert.deepEqual(Buffer.from(await localPdf.arrayBuffer()), attachment);
    assert.equal((await call(`/api/studies/${study.id}`, {cookie:rec})).data.whatsapp_sent_at, null);
    await call(`${outbox}/${draftId}/sent`, {cookie:rec, method:'POST'});
    assert.ok((await call(`/api/studies/${study.id}`, {cookie:rec})).data.whatsapp_sent_at);
    assert.deepEqual((await call(outbox, {cookie:rec})).data.drafts, []);
    assert.deepEqual(fs.readdirSync(path.join(env.RIS_UPLOADS_DIR, 'whatsapp-outbox')), []);
    // Execute the real reception scripts against the isolated API, not just parse them.
    const { JSDOM } = require('jsdom');
    const html = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
    const dom = new JSDOM(html, {url:base + '/', runScripts:'outside-only', pretendToBeVisual:true});
    const w = dom.window, errors = [];
    w.addEventListener('error', event => errors.push(event.error || event.message));
    w.fetch = (url, options = {}) => fetch(new URL(url, base), {...options, headers:{...options.headers, cookie:rec}});
    w.EventSource = class { addEventListener() {} close() {} };
    w.eval(fs.readFileSync(path.join(root, 'public/common.js'), 'utf8'));
    for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
      if (!/\bsrc\s*=/.test(match[1])) w.eval(match[2]);
    }
    async function waitFor(fn) {
      for (let i=0; i<100; i++) { if (fn()) return; await new Promise(r => setTimeout(r, 30)); }
      throw Error('Timed out waiting for UI: ' + errors.map(String).join('; '));
    }
    try {
      await waitFor(() => w.document.querySelector(`[data-action="request-change"][data-id="${study.id}"]`));
      let printed = false, whatsapp = false;
      w.RIS.previewThermalReceipt = () => { printed = true; };
      w.RIS.openSelectiveWhatsAppModal = () => { whatsapp = true; };
      w.document.querySelector(`[data-action="receipt"][data-id="${study.id}"]`).click();
      w.document.querySelector(`[data-action="whatsapp"][data-id="${study.id}"]`).click();
      assert.ok(printed && whatsapp);
      w.document.querySelector(`[data-action="folder"][data-id="${study.id}"]`).click();
      await waitFor(() => !w.document.getElementById('studyFolderModal').classList.contains('hidden'));
      w.document.getElementById('closeFolderModalBtn').click();
      w.document.getElementById('openExpenseModalBtn').click();
      assert.equal(w.document.getElementById('expenseModal').classList.contains('hidden'), false);
      w.document.getElementById('expense_amount').value = '12';
      w.document.getElementById('expenseForm').dispatchEvent(new w.Event('submit',{bubbles:true,cancelable:true}));
      await waitFor(() => w.document.getElementById('expenseModal').classList.contains('hidden'));
      await waitFor(() => w.document.getElementById('expenseModalTotal').textContent.includes('12'));
      const uiExpense = (await call('/api/daily-expenses', {cookie:rec})).data.expenses[0];
      await call(`/api/daily-expenses/${uiExpense.id}`,{cookie:admin,method:'DELETE',body:{}});
      w.document.querySelector(`[data-action="request-change"][data-id="${study.id}"]`).click();
      assert.equal(w.document.getElementById('requestChangeModal').classList.contains('hidden'), false);
      assert.equal(w.document.getElementById('rcManagerPinRow').classList.contains('hidden'), false);
      const approvalMode = w.document.querySelector('input[name="rc_mode"][value="approval"]');
      approvalMode.click();
      assert.equal(w.document.getElementById('rcManagerPinRow').classList.contains('hidden'), true);
      w.document.getElementById('closeRequestChangeModalBtn').click();
      assert.equal(w.document.getElementById('requestChangeModal').classList.contains('hidden'), true);
      assert.deepEqual(errors, []);
    } finally { dom.window.close(); }
    // Smoke-test startup of the other two pages with their real role sessions.
    for (const [file, cookie] of [['admin.html', admin], ['doctor.html', doctor]]) {
      const markup = fs.readFileSync(path.join(root, 'public', file), 'utf8');
      const page = new JSDOM(markup, {url:base + '/' + file, runScripts:'outside-only', pretendToBeVisual:true});
      const win = page.window, pageErrors = [];
      win.addEventListener('error', e => pageErrors.push(e.error || e.message));
      win.fetch = (url, options = {}) => fetch(new URL(url, base), {...options, headers:{...options.headers, cookie}});
      win.EventSource = class { addEventListener() {} close() {} };
      try {
        win.eval(fs.readFileSync(path.join(root, 'public/common.js'), 'utf8'));
        for (const match of markup.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
          if (!/\bsrc\s*=/.test(match[1])) win.eval(match[2]);
        }
        await new Promise(r => setTimeout(r, 300));
        assert.deepEqual(pageErrors, [], file + ': ' + pageErrors.map(String).join('; '));
      } finally { win.close(); }
    }
    await call(`/api/studies/${study.id}/edit-details`, {cookie:rec, method:'PUT', expected:403, body:{study_name:'x'}});
    await call(`/api/studies/${study.id}/edit-details`, {cookie:rec, method:'PUT', body:{manager_pin:'8391',reason:'test',study_name:'instant edit'}});
    await call(`/api/studies/${study.id}/reschedule`, {cookie:rec, method:'POST', body:{manager_pin:'8391',reason:'test',scheduled_date:'2027-01-30'}});
    const makeRequest = async body => (await call(`/api/studies/${study.id}/request-change`, {cookie:rec,method:'POST',expected:201,body})).data.request;
    await call(`/api/studies/${study.id}/request-change`, {cookie:rec, method:'POST', expected:400, body:{request_type:'reschedule',reason:'test',scheduled_date:''}});
    const edit = await makeRequest({request_type:'edit',reason:'test',study_name:'CT revised'});
    const decisions = await Promise.all([1, 2].map(() => fetch(base + `/api/admin/approvals/${edit.id}/approve`, {
      method:'POST', headers:{cookie:admin, 'content-type':'application/json'}
    })));
    assert.deepEqual(decisions.map(r => r.status).sort(), [200, 409]);
    await call(`/api/admin/approvals/${edit.id}/approve`, {cookie:admin,method:'POST',expected:409});
    const schedule = await makeRequest({request_type:'reschedule',reason:'test',scheduled_date:'2027-02-01'});
    await call(`/api/admin/approvals/${schedule.id}/reject`, {cookie:admin,method:'POST'});
    const cancel = await makeRequest({request_type:'cancel',reason:'test',refund_amount:20});
    await call(`/api/admin/approvals/${cancel.id}/approve`, {cookie:admin,method:'POST'});
    const stats = (await call('/api/stats', {cookie:rec})).data;
    assert.equal(stats.refunds, 20); assert.equal(stats.net_cash, 30);
    await call('/api/studies', {cookie:rec,method:'POST',expected:201,body:{full_name:'تحويل',modality:'CT',study_name:'CT',price:70,paid_amount:70,payment_method:'InstaPay'}});
    const mixed = (await call('/api/stats', {cookie:rec})).data;
    assert.equal(mixed.total_collection, 100); assert.equal(mixed.cash_collection, 30); assert.equal(mixed.net_cash, 30);
    assert.ok((await call('/api/admin/audit-logs', {cookie:admin})).data.logs.length >= 5);
    await call(`/api/studies/${study.id}`, {cookie:admin,method:'DELETE',expected:409,body:{}});
    const free = (await call('/api/studies', {cookie:rec,method:'POST',expected:201,body:{full_name:'مريض مجاني',modality:'CT',study_name:'CT',price:0,paid_amount:0}})).data;
    await call(`/api/studies/${free.id}`, {cookie:rec,method:'DELETE',expected:403,body:{}});
    await call(`/api/studies/${free.id}`, {cookie:rec,method:'DELETE',body:{manager_pin:'8391'}});
    const logs = (await call('/api/admin/audit-logs',{cookie:admin})).data.logs;
    assert.ok(logs.some(l => l.action_type === 'delete' && JSON.parse(l.old_values).study_id === free.id));

    const patients = await Promise.all(Array.from({length: 4}, (_, index) =>
      call('/api/patients', {cookie:rec, method:'POST', expected:201, body:{full_name:`Concurrent patient ${index}`}})
    ));
    assert.equal(new Set(patients.map(({data}) => data.patient_code)).size, patients.length);

    const studies = await Promise.all(Array.from({length: 4}, (_, index) =>
      call('/api/studies', {cookie:rec, method:'POST', expected:201, body:{
        full_name:`Concurrent study patient ${index}`, modality:'CT', study_name:'CT', price:25, paid_amount:10
      }})
    ));
    assert.equal(new Set(studies.map(({data}) => data.accession_number)).size, studies.length);
    assert.equal(new Set(studies.map(({data}) => data.patient_code)).size, studies.length);

    const backup = await fetch(base + '/api/backup', {headers:{cookie:admin}});
    assert.equal(backup.status, 200);
    assert.equal(backup.headers.get('cache-control'), 'no-store');
    const snapshot = Buffer.from(await backup.arrayBuffer());
    assert.equal(snapshot.subarray(0, 16).toString(), 'SQLite format 3\0');

    const fullBackup = await fetch(base + '/api/backup/full', {headers:{cookie:admin}});
    assert.equal(fullBackup.status, 200);
    const zip = Buffer.from(await fullBackup.arrayBuffer());
    assert.equal(zip.readUInt32LE(0), 0x04034b50);
    assert.ok(zip.includes('radiology.db') && zip.includes('backup-manifest.json'));

    const invalidPath = path.join(temp, 'incompatible.sqlite');
    const invalid = new sqlite3.Database(invalidPath);
    try {
      await new Promise((resolve, reject) => invalid.run('CREATE TABLE users (id INTEGER PRIMARY KEY)',
        error => error ? reject(error) : resolve()));
    } finally {
      await new Promise((resolve, reject) => invalid.close(error => error ? reject(error) : resolve()));
    }
    async function restore(body, expected) {
      const response = await fetch(base + '/api/restore', {
        method:'POST', headers:{cookie:admin, 'content-type':'application/octet-stream'}, body
      });
      assert.equal(response.status, expected, await response.text());
    }

    await restore(fs.readFileSync(invalidPath), 400);
    const lastStudyId = studies.at(-1).data.id;
    assert.equal((await call(`/api/studies/${lastStudyId}`, {cookie:admin})).data.id, lastStudyId);

    const laterPatient = (await call('/api/patients', {
      cookie:rec, method:'POST', expected:201, body:{full_name:'Created after the snapshot'}
    })).data;
    await restore(snapshot, 200);
    assert.equal((await call(`/api/studies/${lastStudyId}`, {cookie:admin})).data.id, lastStudyId);
    await call(`/api/patients/${laterPatient.id}`, {cookie:admin, expected:404});
    assert.ok(fs.existsSync(`${env.RIS_DB_PATH}.pre-restore.bak`));
    assert.deepEqual(fs.readdirSync(temp).filter(name => name.startsWith('.restore-')), []);

    const reportUrl = `/api/studies/${lastStudyId}/report`;
    const report = await call(reportUrl, {cookie:doctor, method:'PUT', body:{report_text:'<p>Approved version</p>', status:'completed'}});
    assert.ok(report.data.approved_pdf_revision);
    assert.equal(report.data.approved_pdf_url, null);
    const approvedUrl = study => `/api/studies/${study.id}/approved-pdf?v=${study.approved_pdf_revision}`;
    const firstPdfUrl = approvedUrl(report.data);
    await call(firstPdfUrl, {cookie:rec, expected:404});
    async function publish(url, cookie) {
      return fetch(base + url, {
        method:'PUT', headers:{cookie, 'content-type':'application/pdf'}, body:attachment
      });
    }
    assert.equal((await publish(firstPdfUrl, rec)).status, 403);
    assert.equal((await publish(firstPdfUrl, doctor)).status, 200);
    assert.equal((await publish(firstPdfUrl, doctor)).status, 200);
    const readyStudy = (await call(`/api/studies/${lastStudyId}`, {cookie:rec})).data;
    assert.equal(readyStudy.approved_pdf_url, firstPdfUrl);
    assert.equal(readyStudy.document_count, 0);
    const approvedPdf = await fetch(base + firstPdfUrl, {headers:{cookie:rec}});
    assert.equal(approvedPdf.status, 200);
    assert.deepEqual(Buffer.from(await approvedPdf.arrayBuffer()), attachment);

    const newerReport = await call(reportUrl, {cookie:doctor, method:'PUT', body:{report_text:'<p>Reapproved version</p>', status:'completed'}});
    assert.notEqual(newerReport.data.approved_pdf_revision, report.data.approved_pdf_revision);
    await call(firstPdfUrl, {cookie:rec, expected:404});
    assert.equal((await publish(firstPdfUrl, doctor)).status, 409);
    assert.equal((await publish(approvedUrl(newerReport.data), doctor)).status, 200);
  } finally {
    child.kill('SIGTERM');
    await childClosed;
    fs.rmSync(temp, {recursive:true,force:true,maxRetries:5});
  }
});

test('old status constraints migrate idempotently without breaking dependent foreign keys', {timeout: 30000}, () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ris-migration-'));
  const env = {...process.env, RIS_DB_PATH:path.join(temp, 'old.sqlite')};
  const script = `
    const db = require('./database');
    (async () => {
      await db.initDatabase();
      if (process.argv[1] === 'prepare') {
        await db.run("INSERT INTO patients (patient_code,full_name) VALUES ('legacy-patient','Legacy')");
        await db.run("INSERT INTO studies (accession_number,patient_id,modality,study_name,price,paid_amount,remaining_amount,signed_by_name,refund_amount) VALUES ('legacy-study',1,'CT','Legacy',10,0,10,'kept',3)");
        await db.run("INSERT INTO approval_requests(study_id,request_type) VALUES (1,'edit')");
        await db.run("INSERT INTO study_audit_logs(study_id,action_type) VALUES (1,'edit')");
        // Model the older NOT NULL / CASCADE audit schema too.
        await db.run('PRAGMA foreign_keys = OFF');
        await db.run('ALTER TABLE study_audit_logs RENAME TO audit_before');
        await db.run(\`CREATE TABLE study_audit_logs (
          id INTEGER PRIMARY KEY AUTOINCREMENT, study_id INTEGER NOT NULL REFERENCES studies(id) ON DELETE CASCADE,
          action_type TEXT NOT NULL, old_values TEXT DEFAULT '{}', new_values TEXT DEFAULT '{}', reason TEXT DEFAULT '',
          changed_by INTEGER, approved_by INTEGER, created_at DATETIME DEFAULT CURRENT_TIMESTAMP)\`);
        await db.run('INSERT INTO study_audit_logs SELECT * FROM audit_before');
        await db.run('DROP TABLE audit_before');
        await db.run('PRAGMA foreign_keys = ON');
        await db.run('PRAGMA writable_schema = ON');
        await db.run("UPDATE sqlite_master SET sql = replace(sql, char(39)||'ready_for_review'||char(39)||', ', '') WHERE type='table' AND name='studies'");
        await db.run('PRAGMA writable_schema = OFF');
      } else {
        const row = await db.get('SELECT signed_by_name,refund_amount FROM studies WHERE id=1');
        if (row.signed_by_name !== 'kept' || row.refund_amount !== 3) throw Error('lost legacy data');
        const invalid = await db.all('PRAGMA foreign_key_check');
        if (invalid.length) throw Error(JSON.stringify(invalid));
        const auditFk = await db.all('PRAGMA foreign_key_list(study_audit_logs)');
        if (!auditFk.some(f => f.table === 'studies' && f.on_delete === 'SET NULL')) throw Error('audit FK not migrated');
        if (!(await db.get('SELECT id FROM study_audit_logs WHERE study_id = 1'))) throw Error('audit data lost');
        const fks = await db.all('PRAGMA foreign_key_list(approval_requests)');
        if (!fks.some(f => f.table === 'studies')) throw Error('approval FK not migrated');
        await db.run("UPDATE studies SET status='ready_for_review' WHERE id=1");
      }
      await db.closeConnection();
    })().catch(e => { console.error(e); process.exitCode=1 });
  `;
  try {
    for (const step of ['prepare', 'verify', 'verify']) {
      const result = spawnSync(process.execPath, ['-e', script, step], {cwd:root,env,encoding:'utf8'});
      assert.equal(result.status, 0, `${step}: ${result.stdout}\n${result.stderr}`);
    }
  } finally { fs.rmSync(temp,{recursive:true,force:true}); }
});

test('very old flat studies database migrates on first and subsequent startup', {timeout: 30000}, () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ris-flat-'));
  const env = {...process.env, RIS_DB_PATH:path.join(temp, 'old.sqlite')};
  const script = `
    const db = require('./database');
    (async () => {
      if (process.argv[1] === 'prepare') {
        await db.openConnection();
        await db.run("CREATE TABLE studies (id INTEGER PRIMARY KEY, patient_name TEXT, patient_age INTEGER, patient_gender TEXT, phone TEXT, modality TEXT, study_name TEXT, price REAL, status TEXT, report_text TEXT, created_at TEXT)");
        await db.run("INSERT INTO studies VALUES (1,'Legacy',30,'ذكر','', 'CT','Legacy CT',50,'waiting','','2024-01-01')");
        await db.closeConnection();
      }
      await db.initDatabase();
      const rows = await db.all('SELECT s.study_name, p.full_name FROM studies s JOIN patients p ON p.id = s.patient_id');
      if (rows.length !== 1 || rows[0].full_name !== 'Legacy' || rows[0].study_name !== 'Legacy CT') throw Error('legacy data lost');
      if ((await db.all('PRAGMA foreign_key_check')).length) throw Error('foreign keys invalid');
      await db.closeConnection();
    })().catch(e => { console.error(e); process.exitCode = 1 });
  `;
  try {
    for (const step of ['prepare', 'verify']) {
      const result = spawnSync(process.execPath, ['-e', script, step], {cwd:root, env, encoding:'utf8'});
      assert.equal(result.status, 0, `${step}: ${result.stdout}\n${result.stderr}`);
    }
  } finally { fs.rmSync(temp, {recursive:true,force:true}); }
});

test('restart preserves existing data and never repopulates deleted presets or users', {timeout:30000}, () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ris-restart-'));
  const env = {...process.env, RIS_DB_PATH:path.join(temp, 'db.sqlite'), DEFAULT_ADMIN_PASSWORD:'testadmin'};
  const script = `
    const db = require('./database');
    (async () => {
      await db.initDatabase();
      if (process.argv[1] === 'prepare') {
        await db.run("UPDATE center_settings SET center_name_ar = 'مركز قائم' WHERE id = 1");
        await db.run("INSERT INTO patients(patient_code, full_name) VALUES ('1001', 'مريض قائم')");
        await db.run("INSERT INTO daily_expenses(amount, category, expense_date) VALUES (20, 'صيانة', '2025-01-01')");
        await db.run("INSERT INTO referring_doctor_contacts(doctor_name) VALUES ('طبيب قائم')");
        await db.run("INSERT INTO users(username, password_hash, full_name, role) VALUES ('existingdoc', 'hash', 'طبيب قائم', 'doctor')");
      } else {
        for (const table of ['patients','daily_expenses','referring_doctor_contacts']) {
          if ((await db.get('SELECT COUNT(*) AS n FROM ' + table)).n !== 1) throw Error('lost ' + table);
        }
        if ((await db.get('SELECT COUNT(*) AS n FROM users')).n !== 2) throw Error('unexpected users');
        for (const table of ['studies','exam_presets','report_templates']) {
          if ((await db.get('SELECT COUNT(*) AS n FROM ' + table)).n !== 0) throw Error('reseeded ' + table);
        }
        if ((await db.getCenterSettings()).center_name_ar !== 'مركز قائم') throw Error('settings overwritten');
      }
      await db.closeConnection();
    })().catch(e => {console.error(e); process.exitCode=1});
  `;
  try {
    for (const step of ['prepare','verify','verify']) {
      const result = spawnSync(process.execPath, ['-e', script, step], {cwd:root,env,encoding:'utf8'});
      assert.equal(result.status,0,`${step}: ${result.stdout}\n${result.stderr}`);
    }
  } finally { fs.rmSync(temp,{recursive:true,force:true}); }
});

test('study transitions are role- and workflow-gated, terminal and audited', { timeout: 60000 }, async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ris-transitions-'));
  const port = 32000 + Math.floor(Math.random() * 20000);
  const env = { ...process.env, PORT: String(port), RIS_DB_PATH: path.join(temp, 'db.sqlite'),
    RIS_UPLOADS_DIR: path.join(temp, 'uploads'), DEFAULT_ADMIN_PASSWORD: 'testadmin' };
  const child = spawn(process.execPath, ['server.js'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = new Promise(resolve => child.once('close', resolve));
  let output = '';
  child.stdout.on('data', b => output += b);
  child.stderr.on('data', b => output += b);
  const base = `http://127.0.0.1:${port}`;
  try {
    let ready = false;
    for (let i = 0; i < 100 && !ready; i++) {
      if (child.exitCode !== null) throw new Error(output);
      try { ready = (await fetch(base + '/api/settings')).ok; } catch {}
      if (!ready) await new Promise(r => setTimeout(r, 100));
    }
    assert.ok(ready, output);
    async function call(url, { cookie, method = 'GET', body, expected = 200 } = {}) {
      const response = await fetch(base + url, {
        method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {})
      });
      const data = await response.json();
      assert.equal(response.status, expected, `${method} ${url}: ${JSON.stringify(data)}\n${output}`);
      return { data, cookie: response.headers.get('set-cookie')?.split(';')[0] };
    }
    const admin = (await call('/api/login', { method: 'POST', body: { username: 'admin', password: 'testadmin' } })).cookie;
    for (const role of ['reception', 'doctor']) {
      await call('/api/users', { cookie: admin, method: 'POST', expected: 201,
        body: { username: role, full_name: role, role, password: 'testpass' } });
    }
    const reception = (await call('/api/login', { method: 'POST', body: { username: 'reception', password: 'testpass' } })).cookie;
    const doctor = (await call('/api/login', { method: 'POST', body: { username: 'doctor', password: 'testpass' } })).cookie;
    const users = (await call('/api/users', { cookie: admin })).data;
    const userId = role => users.find(user => user.role === role).id;
    await call('/api/admin/manager-pin', { cookie: admin, method: 'PUT', body: { manager_pin: '8391' } });
    async function createStudy(name) {
      return (await call('/api/studies', { cookie: reception, method: 'POST', expected: 201,
        body: { full_name: name, modality: 'CT', study_name: 'CT', price: 0, paid_amount: 0 } })).data;
    }
    const study = await createStudy('Transition test');
    const url = `/api/studies/${study.id}`;
    assert.equal(study.status, 'waiting'); // The schema's equivalent of "pending".
    for (const status of ['completed', 'approved', 'reported', 'cancelled']) {
      await call(`${url}/status`, { cookie: reception, method: 'PUT', expected: 403, body: { status } });
      await call(url, { cookie: reception, method: 'PUT', expected: 403, body: { status } });
    }
    await call(`${url}/report`, { cookie: reception, method: 'PUT', expected: 403,
      body: { status: 'completed', report_text: '<p>Impersonated report</p>', signature_name: 'Doctor' } });
    await call(`${url}/status`, { cookie: admin, method: 'PUT', expected: 403, body: { status: 'completed' } });
    await call(`${url}/status`, { cookie: doctor, method: 'PUT', expected: 403, body: { status: 'completed' } });
    await call(url, { cookie: doctor, method: 'PUT', expected: 403, body: { status: 'completed' } });
    await call(`${url}/cancel`, { cookie: doctor, method: 'POST', expected: 403,
      body: { manager_pin: '8391', reason: 'unauthorized', refund_amount: 0 } });
    for (const cookie of [doctor, admin]) {
      for (const report_text of ['', '<p><br>&nbsp;&#x200b;</p>']) {
        await call(`${url}/report`, { cookie, method: 'PUT', expected: 400, body: { status: 'completed', report_text } });
      }
      await call(`${url}/report`, { cookie, method: 'PUT', expected: 400, body: { report_text: '<p>Missing explicit status</p>' } });
      for (const status of ['cancelled', 'rescheduled', 'waiting', 'approved']) {
        await call(`${url}/report`, { cookie, method: 'PUT', expected: 403, body: { status, report_text: '<p>Test</p>' } });
      }
    }
    let current = (await call(url, { cookie: reception })).data;
    assert.equal(current.status, 'waiting');
    assert.equal(current.signed_at, null);
    await call(`${url}/status`, { cookie: reception, method: 'PUT', body: { status: 'in_progress' } });
    await call(`${url}/send-to-doctor`, { cookie: reception, method: 'POST', body: {} });
    await call(`${url}/report`, { cookie: doctor, method: 'PUT', body: { status: 'in_progress', report_text: '<p>Draft</p>' } });
    current = (await call(`${url}/report`, { cookie: doctor, method: 'PUT',
      body: { status: 'completed', report_text: '<p>Signed findings</p>' } })).data;
    assert.equal(current.status, 'completed');
    assert.equal(current.signed_by_name, 'doctor');
    assert.ok(current.signed_at && current.approved_pdf_revision);
    for (const cookie of [reception, admin]) {
      await call(`${url}/cancel`, { cookie, method: 'POST', expected: 409,
        body: { manager_pin: '8391', reason: 'test', refund_amount: 0 } });
      await call(`${url}/send-to-doctor`, { cookie, method: 'POST', expected: 409, body: {} });
    }
    await call(`${url}/report`, { cookie: doctor, method: 'PUT', expected: 409,
      body: { status: 'in_progress', report_text: '<p>Draft overwrite</p>' } });
    current = (await call(url, { cookie: admin })).data;
    assert.equal(current.status, 'completed');
    assert.ok(current.signed_at);
    assert.equal(current.report_text, '<p>Signed findings</p>');

    const cancelled = await createStudy('Cancelled study');
    const cancelledUrl = `/api/studies/${cancelled.id}`;
    const pendingRequest = (await call(`${cancelledUrl}/request-change`, { cookie: reception, method: 'POST', expected: 201,
      body: { request_type: 'reschedule', reason: 'later', scheduled_date: '2027-01-30' } })).data.request;
    await call(`${cancelledUrl}/cancel`, { cookie: reception, method: 'POST',
      body: { manager_pin: '8391', reason: 'cancel', refund_amount: 0 } });
    for (const cookie of [reception, doctor, admin]) {
      for (const status of ['pending', 'waiting', 'in_progress', 'completed']) {
        await call(`${cancelledUrl}/status`, { cookie, method: 'PUT', expected: 409, body: { status } });
        await call(`${cancelledUrl}/report`, { cookie, method: 'PUT', expected: 409,
          body: { status, report_text: '<p>Cannot revive</p>' } });
      }
    }
    for (const cookie of [reception, admin]) {
      await call(cancelledUrl, { cookie, method: 'PUT', expected: 409, body: { status: 'in_progress' } });
      await call(`${cancelledUrl}/send-to-doctor`, { cookie, method: 'POST', expected: 409, body: {} });
      await call(`${cancelledUrl}/reschedule`, { cookie, method: 'POST', expected: 409,
        body: { manager_pin: '8391', scheduled_date: '2027-02-01' } });
    }
    await call(`/api/admin/approvals/${pendingRequest.id}/approve`, { cookie: admin, method: 'POST', expected: 409, body: {} });
    current = (await call(cancelledUrl, { cookie: admin })).data;
    assert.equal(current.status, 'cancelled');
    assert.equal(current.signed_at, null);

    // An admin is an authorized signing role, but still needs a report payload.
    const adminStudy = await createStudy('Admin signed report');
    const adminSigned = (await call(`/api/studies/${adminStudy.id}/report`, { cookie: admin, method: 'PUT',
      body: { status: 'completed', report_text: '<p>Admin findings</p>' } })).data;
    assert.equal(adminSigned.status, 'completed');
    assert.ok(adminSigned.signed_at && adminSigned.approved_pdf_revision);

    // The transition check and write must be serialized: whichever operation
    // wins, the other must not revive a cancellation or cancel a signed report.
    const raced = await createStudy('Concurrent signing and cancellation');
    const raceUrl = `/api/studies/${raced.id}`;
    const requests = [
      fetch(base + `${raceUrl}/cancel`, { method: 'POST', headers: { cookie: admin, 'content-type': 'application/json' },
        body: JSON.stringify({ reason: 'race', refund_amount: 0 }) }),
      fetch(base + `${raceUrl}/report`, { method: 'PUT', headers: { cookie: doctor, 'content-type': 'application/json' },
        body: JSON.stringify({ status: 'completed', report_text: '<p>Race report</p>' }) })
    ];
    const responses = await Promise.all(requests);
    assert.deepEqual(responses.map(response => response.status).sort(), [200, 409]);
    const raceResult = (await call(raceUrl, { cookie: admin })).data;
    if (raceResult.status === 'completed') assert.ok(raceResult.signed_at);
    else { assert.equal(raceResult.status, 'cancelled'); assert.equal(raceResult.signed_at, null); }

    const transitions = (await call(`/api/admin/audit-logs?study_id=${study.id}`, { cookie: admin })).data.logs
      .filter(log => log.reason.startsWith('status_transition:'));
    function assertLog(oldStatus, newStatus, role, workflow, outcome) {
      const row = transitions.find(log => JSON.parse(log.old_values).status === oldStatus &&
        JSON.parse(log.new_values).status === newStatus && JSON.parse(log.new_values).role === role &&
        JSON.parse(log.new_values).workflow === workflow && JSON.parse(log.new_values).outcome === outcome);
      assert.ok(row, `${oldStatus} -> ${newStatus}, ${role}, ${workflow}, ${outcome}`);
      assert.equal(row.changed_by, userId(role));
      assert.ok(row.created_at);
    }
    assertLog(null, 'waiting', 'reception', 'register', 'accepted');
    assertLog('waiting', 'completed', 'reception', 'status', 'rejected');
    assertLog('waiting', 'completed', 'reception', 'report', 'rejected');
    assertLog('waiting', 'completed', 'doctor', 'update', 'rejected');
    assertLog('waiting', 'cancelled', 'doctor', 'cancel', 'rejected');
    assertLog('waiting', 'in_progress', 'reception', 'status', 'accepted');
    assertLog('in_progress', 'in_review', 'reception', 'send', 'accepted');
    assertLog('in_review', 'in_progress', 'doctor', 'report', 'accepted');
    assertLog('in_progress', 'completed', 'doctor', 'report', 'accepted');
    const cancelLogs = (await call(`/api/admin/audit-logs?study_id=${cancelled.id}`, { cookie: admin })).data.logs;
    assert.ok(cancelLogs.some(log => log.reason === 'status_transition:cancel:accepted' &&
      log.changed_by === userId('reception') && JSON.parse(log.new_values).role === 'reception'));
  } finally {
    child.kill('SIGTERM');
    await closed;
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('sensitive study edits require authorization and preserve finance and audit invariants', { timeout: 60000 }, async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ris-sensitive-edits-'));
  const port = 32000 + Math.floor(Math.random() * 20000);
  const env = { ...process.env, PORT: String(port), RIS_DB_PATH: path.join(temp, 'db.sqlite'),
    RIS_UPLOADS_DIR: path.join(temp, 'uploads'), DEFAULT_ADMIN_PASSWORD: 'testadmin' };
  const child = spawn(process.execPath, ['server.js'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = new Promise(resolve => child.once('close', resolve));
  let output = '';
  child.stdout.on('data', b => output += b);
  child.stderr.on('data', b => output += b);
  const base = `http://127.0.0.1:${port}`;
  try {
    let ready = false;
    for (let i = 0; i < 100 && !ready; i++) {
      if (child.exitCode !== null) throw new Error(output);
      try { ready = (await fetch(base + '/api/settings')).ok; } catch {}
      if (!ready) await new Promise(r => setTimeout(r, 100));
    }
    assert.ok(ready, output);
    async function call(url, { cookie, method = 'GET', body, expected = 200 } = {}) {
      const response = await fetch(base + url, {
        method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {})
      });
      const data = await response.json();
      assert.equal(response.status, expected, `${method} ${url}: ${JSON.stringify(data)}\n${output}`);
      return { data, cookie: response.headers.get('set-cookie')?.split(';')[0] };
    }
    const admin = (await call('/api/login', { method: 'POST', body: { username: 'admin', password: 'testadmin' } })).cookie;
    for (const role of ['reception', 'doctor']) {
      await call('/api/users', { cookie: admin, method: 'POST', expected: 201,
        body: { username: role, full_name: role, role, password: 'testpass' } });
    }
    const rec = (await call('/api/login', { method: 'POST', body: { username: 'reception', password: 'testpass' } })).cookie;
    const doctor = (await call('/api/login', { method: 'POST', body: { username: 'doctor', password: 'testpass' } })).cookie;
    const users = (await call('/api/users', { cookie: admin })).data;
    const adminId = users.find(user => user.role === 'admin').id;
    const recId = users.find(user => user.role === 'reception').id;
    await call('/api/admin/manager-pin', { cookie: admin, method: 'PUT', body: { manager_pin: '8391' } });
    const study = (await call('/api/studies', { cookie: rec, method: 'POST', expected: 201,
      body: { full_name: 'Protected study', modality: 'CT', study_name: 'CT scan', price: 100, paid_amount: 0, phone: '111' } })).data;
    const url = `/api/studies/${study.id}`;

    // Both general methods reject supported financial fields and unsupported
    // aliases, even if a valid PIN is included or safe metadata is mixed in.
    for (const method of ['PUT', 'PATCH']) {
      for (const body of [
        { price: 1 }, { study_name: 'Changed exam' }, { modality: 'MRI' },
        { exam_name: 'Changed exam' }, { exam_id: 9 }, { discount: 90 },
        { total_amount: 1 }, { net_amount: 1 }, { referring_doctor: 'Changed' },
        { paid_amount: 20 }, { payment_method: 'InstaPay' }, { remaining_amount: 0 },
        { price: 1, technician_notes: 'must not be saved' }, { price: 1, manager_pin: '8391' }
      ]) {
        await call(url, { cookie: rec, method, body, expected: 403 });
      }
      await call(url, { cookie: admin, method, body: { price: 1 }, expected: 403 });
    }
    let current = (await call(url, { cookie: rec })).data;
    assert.equal(current.price, 100); assert.equal(current.study_name, 'CT scan');
    assert.equal(current.modality, 'CT'); assert.equal(current.paid_amount, 0);
    assert.equal(current.technician_notes, '');
    await call(url, { cookie: rec, method: 'PATCH', body: { technician_notes: 'Metadata only' } });
    assert.equal((await call(url, { cookie: rec })).data.technician_notes, 'Metadata only');

    const protectedUrl = `${url}/edit-details`;
    for (const manager_pin of [undefined, 'wrong']) {
      await call(protectedUrl, { cookie: rec, method: 'PUT', expected: 403,
        body: { price: 120, study_name: 'MRI scan', ...(manager_pin ? { manager_pin } : {}) } });
    }
    await call(protectedUrl, { cookie: doctor, method: 'PUT', expected: 403,
      body: { manager_pin: '8391', price: 120 } });
    await call(protectedUrl, { cookie: rec, method: 'PUT', expected: 400,
      body: { manager_pin: '8391', discount: 50, price: 120 } });
    current = (await call(url, { cookie: rec })).data;
    assert.equal(current.price, 100); assert.equal(current.study_name, 'CT scan');

    await call(protectedUrl, { cookie: rec, method: 'PUT',
      body: { manager_pin: '8391', reason: 'correct exam', price: 120, modality: 'MRI', study_name: 'MRI scan', phone: '222' } });
    current = (await call(url, { cookie: rec })).data;
    assert.equal(current.price, 120); assert.equal(current.study_name, 'MRI scan');
    assert.equal(current.modality, 'MRI'); assert.equal(current.phone, '222');
    let logs = (await call(`/api/admin/audit-logs?study_id=${study.id}`, { cookie: admin })).data.logs;
    const pinLog = logs.find(log => log.reason === 'correct exam');
    assert.ok(pinLog); assert.equal(pinLog.changed_by, recId); assert.equal(pinLog.approved_by, null);
    assert.ok(pinLog.created_at);
    const before = JSON.parse(pinLog.old_values), after = JSON.parse(pinLog.new_values);
    assert.equal(before.price, 100); assert.equal(after.price, 120);
    assert.equal(before.study_name, 'CT scan'); assert.equal(after.study_name, 'MRI scan');
    assert.equal(before.patient.phone, '111'); assert.equal(after.patient.phone, '222');
    assert.equal(after.actor_role, 'reception');
    assert.deepEqual(after.authorization, { method: 'shared_manager_pin', manager_id: null });
    assert.ok(!JSON.stringify(pinLog).includes('8391'));

    // Payment is still possible through the protected workflow and is atomic
    // with its ledger entry, including optimistic balance/price checks.
    await call(protectedUrl, { cookie: rec, method: 'PUT', body: { manager_pin: '8391',
      reason: 'collect', paid_amount: 50, expected_paid_amount: 0, expected_price: 120 } });
    for (const body of [
      { paid_amount: 60, expected_paid_amount: 0 },
      { paid_amount: 60, expected_price: 100 },
      { paid_amount: 60, payment_method: 'InstaPay' }
    ]) await call(protectedUrl, { cookie: rec, method: 'PUT', expected: 409, body: { manager_pin: '8391', ...body } });
    await call(protectedUrl, { cookie: rec, method: 'PUT', expected: 403,
      body: { manager_pin: '8391', paid_amount: 30 } });
    current = (await call(url, { cookie: rec })).data;
    assert.equal(current.paid_amount, 50); assert.equal(current.remaining_amount, 70);
    const raw = new (require('sqlite3').Database)(env.RIS_DB_PATH, require('sqlite3').OPEN_READONLY);
    try {
      const payments = await new Promise((resolve, reject) => raw.all('SELECT * FROM study_payments WHERE study_id = ?', [study.id], (err, rows) => err ? reject(err) : resolve(rows)));
      assert.equal(payments.length, 1); assert.equal(payments[0].amount, 50); assert.equal(payments[0].collected_by, recId);
    } finally { await new Promise(resolve => raw.close(resolve)); }

    await call(protectedUrl, { cookie: admin, method: 'PUT', body: { price: 130, reason: 'admin edit' } });
    logs = (await call(`/api/admin/audit-logs?study_id=${study.id}`, { cookie: admin })).data.logs;
    const adminLog = logs.find(log => log.reason === 'admin edit');
    assert.equal(adminLog.changed_by, adminId); assert.equal(adminLog.approved_by, adminId);
    assert.equal(JSON.parse(adminLog.new_values).actor_role, 'admin');
    assert.deepEqual(JSON.parse(adminLog.new_values).authorization, { method: 'admin_session', manager_id: adminId });

    const request = (await call(`${url}/request-change`, { cookie: rec, method: 'POST', expected: 201,
      body: { request_type: 'edit', reason: 'approval requested', study_name: 'Requested exam' } })).data.request;
    await call(`/api/admin/approvals/${request.id}/approve`, { cookie: admin, method: 'POST', body: {} });
    logs = (await call(`/api/admin/audit-logs?study_id=${study.id}`, { cookie: admin })).data.logs;
    const approvalLog = logs.find(log => log.reason === 'approval requested');
    assert.equal(approvalLog.changed_by, recId); assert.equal(approvalLog.approved_by, adminId);
    assert.equal(JSON.parse(approvalLog.new_values).actor_role, 'reception');
    assert.deepEqual(JSON.parse(approvalLog.new_values).authorization, { method: 'admin_approval', manager_id: adminId });
    assert.equal(JSON.parse(approvalLog.old_values).study_name, 'MRI scan');
    assert.equal(JSON.parse(approvalLog.new_values).study_name, 'Requested exam');
    const stale = (await call(`${url}/request-change`, { cookie: rec, method: 'POST', expected: 201,
      body: { request_type: 'edit', reason: 'stale request', price: 140 } })).data.request;
    await call(protectedUrl, { cookie: admin, method: 'PUT', body: { price: 150 } });
    await call(`/api/admin/approvals/${stale.id}/approve`, { cookie: admin, method: 'POST', expected: 409, body: {} });
    assert.equal((await call(url, { cookie: rec })).data.price, 150);

    // Exercise the real reception payment form and its PIN prompt end to end.
    const uiStudy = (await call('/api/studies', { cookie: rec, method: 'POST', expected: 201,
      body: { full_name: 'Payment UI', modality: 'CT', study_name: 'CT', price: 70, paid_amount: 0 } })).data;
    const { JSDOM } = require('jsdom');
    const html = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
    const dom = new JSDOM(html, { url: base + '/', runScripts: 'outside-only', pretendToBeVisual: true });
    const win = dom.window, errors = [];
    win.addEventListener('error', event => errors.push(event.error || event.message));
    win.fetch = (url, options = {}) => fetch(new URL(url, base), { ...options, headers: { ...options.headers, cookie: rec } });
    win.EventSource = class { addEventListener() {} close() {} };
    async function waitFor(predicate) {
      for (let i = 0; i < 150; i++) {
        if (predicate()) return;
        await new Promise(resolve => setTimeout(resolve, 30));
      }
      throw Error('Timed out waiting for payment UI: ' + errors.map(String).join('; '));
    }
    try {
      win.eval(fs.readFileSync(path.join(root, 'public/common.js'), 'utf8'));
      for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
        if (!/\bsrc\s*=/.test(match[1])) win.eval(match[2]);
      }
      await waitFor(() => win.document.querySelector(`[data-action="pay"][data-id="${uiStudy.id}"]`));
      win.document.querySelector(`[data-action="pay"][data-id="${uiStudy.id}"]`).click();
      win.document.getElementById('paymentUpdateForm').dispatchEvent(new win.Event('submit', { bubbles: true, cancelable: true }));
      await waitFor(() => !win.document.getElementById('managerPinModal').classList.contains('hidden'));
      assert.equal((await call(`/api/studies/${uiStudy.id}`, { cookie: rec })).data.paid_amount, 0);
      win.document.getElementById('manager_pin_input').value = '8391';
      win.document.getElementById('managerPinForm').dispatchEvent(new win.Event('submit', { bubbles: true, cancelable: true }));
      await waitFor(() => win.document.getElementById('managerPinModal').classList.contains('hidden'));
      assert.equal((await call(`/api/studies/${uiStudy.id}`, { cookie: rec })).data.paid_amount, 70);
      assert.deepEqual(errors, []);
    } finally { dom.window.close(); }
  } finally {
    child.kill('SIGTERM');
    await closed;
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('refunds reconcile with the executing shift and transaction-date dashboard', { timeout: 60000 }, async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ris-refunds-'));
  const port = 32000 + Math.floor(Math.random() * 20000);
  const env = { ...process.env, PORT: String(port), RIS_DB_PATH: path.join(temp, 'db.sqlite'),
    RIS_UPLOADS_DIR: path.join(temp, 'uploads'), DEFAULT_ADMIN_PASSWORD: 'testadmin' };
  const child = spawn(process.execPath, ['server.js'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = new Promise(resolve => child.once('close', resolve));
  let output = ''; child.stdout.on('data', b => output += b); child.stderr.on('data', b => output += b);
  const base = `http://127.0.0.1:${port}`;
  const sqlite3 = require('sqlite3');
  let raw;
  try {
    let ready = false;
    for (let i = 0; i < 100 && !ready; i++) {
      if (child.exitCode !== null) throw new Error(output);
      try { ready = (await fetch(base + '/api/settings')).ok; } catch {}
      if (!ready) await new Promise(r => setTimeout(r, 100));
    }
    assert.ok(ready, output);
    async function call(url, { cookie, method = 'GET', body, expected = 200 } = {}) {
      const response = await fetch(base + url, { method,
        headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      const data = await response.json();
      assert.equal(response.status, expected, `${method} ${url}: ${JSON.stringify(data)}\n${output}`);
      return { data, cookie: response.headers.get('set-cookie')?.split(';')[0] };
    }
    const admin = (await call('/api/login', { method: 'POST', body: { username: 'admin', password: 'testadmin' } })).cookie;
    await call('/api/users', { cookie: admin, method: 'POST', expected: 201,
      body: { username: 'reception', full_name: 'Reception', role: 'reception', password: 'testpass' } });
    const rec = (await call('/api/login', { method: 'POST', body: { username: 'reception', password: 'testpass' } })).cookie;
    await call('/api/admin/manager-pin', { cookie: admin, method: 'PUT', body: { manager_pin: '8391' } });
    const users = (await call('/api/users', { cookie: admin })).data;
    const recId = users.find(user => user.role === 'reception').id;
    const adminId = users.find(user => user.role === 'admin').id;
    raw = new sqlite3.Database(env.RIS_DB_PATH);
    const all = (sql, params = []) => new Promise((resolve, reject) => raw.all(sql, params, (err, rows) => err ? reject(err) : resolve(rows)));
    const run = (sql, params = []) => new Promise((resolve, reject) => raw.run(sql, params, err => err ? reject(err) : resolve()));
    async function create(name, price, method = 'Cash') {
      return (await call('/api/studies', { cookie: rec, method: 'POST', expected: 201,
        body: { full_name: name, modality: 'CT', study_name: 'CT', price, paid_amount: price, payment_method: method } })).data;
    }
    async function shifts() { return (await call('/api/finance/shifts', { cookie: admin })).data.shifts; }
    const study = await create('Cash refund', 100);
    let shift = (await shifts()).find(row => row.employee_id === recId && !row.closed_at);
    assert.equal(shift.cash_total, 100);
    const cancelUrl = `/api/studies/${study.id}/cancel`;
    await call(cancelUrl, { cookie: rec, method: 'POST', expected: 400,
      body: { manager_pin: '8391', reason: 'too much', refund_amount: 100.01 } });
    await call(cancelUrl, { cookie: rec, method: 'POST', expected: 400,
      body: { manager_pin: '8391', reason: 'bad precision', refund_amount: 1.001 } });
    assert.equal((await call(`/api/studies/${study.id}`, { cookie: rec })).data.status, 'waiting');
    await call(cancelUrl, { cookie: rec, method: 'POST',
      body: { manager_pin: '8391', reason: 'partial refund', refund_amount: 25.25 } });
    let ledger = await all('SELECT * FROM study_payments WHERE study_id=? ORDER BY id', [study.id]);
    assert.equal(ledger.length, 2);
    assert.equal(ledger[1].kind, 'refund'); assert.equal(ledger[1].amount, -25.25);
    assert.equal(ledger[1].payment_method, 'Cash'); assert.equal(ledger[1].collected_by, recId);
    assert.equal(ledger[1].shift_id, shift.id); assert.ok(ledger[1].created_at);
    shift = (await shifts()).find(row => row.id === shift.id);
    assert.equal(shift.cash_total, 74.75); assert.equal(shift.collected_total, 74.75);
    assert.equal(shift.payments_count, 2);
    let stats = (await call('/api/stats', { cookie: admin })).data;
    assert.equal(stats.refunds, 25.25); assert.equal(stats.cash_collection, shift.cash_total);
    assert.equal(stats.total_collection, 74.75); assert.equal(stats.net_cash, 74.75);
    assert.equal(stats.net_profit, 74.75); assert.equal(stats.by_payment_method.Cash.collected, 74.75);
    await call(cancelUrl, { cookie: rec, method: 'POST', expected: 409,
      body: { manager_pin: '8391', reason: 'repeat', refund_amount: 1 } });
    await call(`/api/studies/${study.id}/edit-details`, { cookie: admin, method: 'PUT', expected: 409, body: { paid_amount: 1 } });
    assert.equal((await all('SELECT * FROM study_payments WHERE study_id=?', [study.id])).length, 2);

    // The old shift remains immutable; a refund after close opens a new shift.
    const later = await create('Refund after close', 30);
    const oldShift = (await shifts()).find(row => row.id === shift.id);
    await call(`/api/finance/shifts/${shift.id}/close`, { cookie: admin, method: 'POST',
      body: { handed_amount: oldShift.cash_total, expected_cash: oldShift.cash_total, payments_count: oldShift.payments_count } });
    await call(`/api/studies/${later.id}/cancel`, { cookie: rec, method: 'POST',
      body: { manager_pin: '8391', reason: 'after close', refund_amount: 30 } });
    const allShifts = await shifts();
    const historical = allShifts.find(row => row.id === shift.id);
    const current = allShifts.find(row => row.employee_id === recId && !row.closed_at);
    assert.equal(historical.cash_total, oldShift.cash_total); assert.equal(historical.payments_count, oldShift.payments_count);
    assert.notEqual(current.id, historical.id); assert.equal(current.cash_total, -30);
    ledger = await all('SELECT * FROM study_payments WHERE study_id=? ORDER BY id', [later.id]);
    assert.equal(ledger[1].shift_id, current.id); assert.equal(ledger[1].collected_by, recId);
    await call(`/api/finance/shifts/${current.id}/close`, { cookie: admin, method: 'POST',
      body: { handed_amount: 0, expected_cash: -30, payments_count: 1 } });

    // Approval is executed by the reviewing admin, not the requesting employee.
    const transfer = await create('Transfer refund', 80, 'InstaPay');
    const request = (await call(`/api/studies/${transfer.id}/request-change`, { cookie: rec, method: 'POST', expected: 201,
      body: { request_type: 'cancel', reason: 'transfer refund', refund_amount: 40 } })).data.request;
    await call(`/api/admin/approvals/${request.id}/approve`, { cookie: admin, method: 'POST', body: {} });
    ledger = await all('SELECT * FROM study_payments WHERE study_id=? ORDER BY id', [transfer.id]);
    assert.equal(ledger.length, 2); assert.equal(ledger[1].amount, -40); assert.equal(ledger[1].payment_method, 'InstaPay');
    assert.equal(ledger[1].collected_by, adminId);
    const adminShift = (await shifts()).find(row => row.id === ledger[1].shift_id);
    assert.equal(adminShift.employee_id, adminId); assert.equal(adminShift.cash_total, 0); assert.equal(adminShift.electronic_total, -40);
    stats = (await call('/api/stats', { cookie: admin })).data;
    assert.equal(stats.total_collection, 114.75); assert.equal(stats.cash_collection, 74.75);
    assert.equal(stats.refunds, 95.25); assert.equal(stats.by_payment_method.InstaPay.collected, 40);
    assert.equal(stats.cash_collection, (await shifts()).reduce((sum, row) => sum + row.cash_total, 0));

    // The ledger insertion and study cancellation must roll back together on failure.
    const failed = await create('Rollback', 10);
    await run("CREATE TRIGGER reject_refund_test BEFORE INSERT ON study_payments WHEN NEW.kind='refund' BEGIN SELECT RAISE(ABORT,'test_refund_failure'); END");
    await call(`/api/studies/${failed.id}/cancel`, { cookie: rec, method: 'POST', expected: 500,
      body: { manager_pin: '8391', reason: 'fail ledger', refund_amount: 5 } });
    assert.equal((await call(`/api/studies/${failed.id}`, { cookie: rec })).data.status, 'waiting');
    assert.equal((await all('SELECT * FROM study_payments WHERE study_id=?', [failed.id])).length, 1);
    await run('DROP TRIGGER reject_refund_test');

    // Parallel cancellation attempts must never create two refund movements.
    const concurrent = await create('Concurrent refund', 10);
    const responses = await Promise.all([1, 2].map(() => fetch(base + `/api/studies/${concurrent.id}/cancel`, {
      method: 'POST', headers: { cookie: rec, 'content-type': 'application/json' },
      body: JSON.stringify({ manager_pin: '8391', reason: 'race', refund_amount: 5 })
    })));
    assert.deepEqual(responses.map(response => response.status).sort(), [200, 409]);
    assert.equal((await all("SELECT * FROM study_payments WHERE study_id=? AND kind='refund'", [concurrent.id])).length, 1);

    // A prior partial payment correction reduces the refundable balance. A
    // stale approved request cannot refund more than remains actually paid.
    const corrected = await create('Correction and stale request', 100);
    const staleRequest = (await call(`/api/studies/${corrected.id}/request-change`, { cookie: rec, method: 'POST', expected: 201,
      body: { request_type: 'cancel', reason: 'stale', refund_amount: 80 } })).data.request;
    await call(`/api/studies/${corrected.id}/edit-details`, { cookie: admin, method: 'PUT',
      body: { reason: 'partial refund correction', paid_amount: 60 } });
    await call(`/api/admin/approvals/${staleRequest.id}/approve`, { cookie: admin, method: 'POST', expected: 400, body: {} });
    assert.equal((await call(`/api/studies/${corrected.id}`, { cookie: rec })).data.status, 'waiting');
    await call(`/api/studies/${corrected.id}/cancel`, { cookie: admin, method: 'POST',
      body: { reason: 'refund remaining paid amount', refund_amount: 60 } });
    ledger = await all('SELECT * FROM study_payments WHERE study_id=? ORDER BY id', [corrected.id]);
    assert.deepEqual(ledger.map(row => [row.kind, row.amount]), [['collection', 100], ['correction', -40], ['refund', -60]]);
    assert.equal(ledger.reduce((sum, row) => sum + row.amount, 0), 0);

    // A refund today for yesterday's collection is counted today, not on the
    // study's creation date. Period totals and whole-shift totals are distinct.
    const priorStats = (await call('/api/stats', { cookie: admin })).data;
    const prior = await create('Previous day collection', 90);
    const immutableSql = (await all("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='finance_immutable_study_payments_update'"))[0].sql;
    await run('DROP TRIGGER finance_immutable_study_payments_update');
    try {
      await run("UPDATE study_payments SET created_at=datetime('now','-1 day') WHERE study_id=?", [prior.id]);
    } finally { await run(immutableSql); }
    await run("UPDATE studies SET created_at=datetime('now','-1 day') WHERE id=?", [prior.id]);
    assert.equal((await call('/api/stats', { cookie: admin })).data.cash_collection, priorStats.cash_collection);
    await call(`/api/studies/${prior.id}/cancel`, { cookie: rec, method: 'POST',
      body: { manager_pin: '8391', reason: 'new day refund', refund_amount: 25 } });
    const todayStats = (await call('/api/stats', { cookie: admin })).data;
    const allStats = (await call('/api/stats?period=all', { cookie: admin })).data;
    assert.equal(todayStats.cash_collection, priorStats.cash_collection - 25);
    assert.equal(todayStats.refunds, priorStats.refunds + 25);
    assert.equal(allStats.cash_collection, todayStats.cash_collection + 90);

    // A transfer payment may be refunded in cash; record the actual method,
    // including in pending approvals, rather than assuming the original method.
    const alternate = await create('Cash refund of transfer', 50, 'InstaPay');
    const alternateUrl = `/api/studies/${alternate.id}/cancel`;
    await call(alternateUrl, { cookie: rec, method: 'POST', expected: 400,
      body: { manager_pin: '8391', reason: 'invalid method', refund_amount: 20, refund_payment_method: 'unknown' } });
    assert.equal((await call(`/api/studies/${alternate.id}`, { cookie: rec })).data.status, 'waiting');
    const beforeCashRefund = (await call('/api/stats', { cookie: admin })).data;
    await call(alternateUrl, { cookie: rec, method: 'POST',
      body: { manager_pin: '8391', reason: 'cash issued', refund_amount: 20, refund_payment_method: 'Cash' } });
    ledger = await all('SELECT * FROM study_payments WHERE study_id=? ORDER BY id', [alternate.id]);
    assert.equal(ledger[1].payment_method, 'Cash');
    assert.equal((await call('/api/stats', { cookie: admin })).data.cash_collection, beforeCashRefund.cash_collection - 20);
    const cashLog = (await call(`/api/admin/audit-logs?study_id=${alternate.id}`, { cookie: admin })).data.logs.find(row => row.action_type === 'cancel');
    assert.equal(JSON.parse(cashLog.new_values).refund_payment_method, 'Cash');
    const alternateApproval = await create('Approved cash refund of transfer', 20, 'InstaPay');
    const pending = (await call(`/api/studies/${alternateApproval.id}/request-change`, { cookie: rec, method: 'POST', expected: 201,
      body: { request_type: 'cancel', reason: 'cash approval', refund_amount: 10, refund_payment_method: 'Cash' } })).data.request;
    await call(`/api/admin/approvals/${pending.id}/approve`, { cookie: admin, method: 'POST', body: {} });
    ledger = await all('SELECT * FROM study_payments WHERE study_id=? ORDER BY id', [alternateApproval.id]);
    assert.equal(ledger[1].payment_method, 'Cash'); assert.equal(ledger[1].collected_by, adminId);
  } finally {
    if (raw) await new Promise(resolve => raw.close(resolve));
    child.kill('SIGTERM'); await closed;
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('existing payment ledgers migrate once and backfill historical refunds without inventing shifts', { timeout: 30000 }, () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ris-refund-migration-'));
  const env = { ...process.env, RIS_DB_PATH: path.join(temp, 'old.sqlite'), DEFAULT_ADMIN_PASSWORD: 'testadmin' };
  const script = `
    const db = require('./database');
    (async () => {
      await db.initDatabase();
      if (process.argv[1] === 'prepare') {
        await db.run("INSERT INTO patients (patient_code,full_name) VALUES ('1001','Legacy patient')");
        await db.run("INSERT INTO studies (accession_number,patient_id,modality,study_name,price,paid_amount,remaining_amount,payment_method,collected_by) VALUES ('legacy-refund-study',1,'CT','CT',100,100,0,'Cash',1)");
        await db.run("UPDATE studies SET status='cancelled',refund_amount=25,cancelled_at='2025-02-03 10:11:12' WHERE id=1");
        await db.run("UPDATE finance_shifts SET closed_at=CURRENT_TIMESTAMP,closed_by=1,expected_cash=100,handed_amount=100,difference=0 WHERE id=1");
        const triggerNames = ['finance_payment_insert','finance_payment_update','finance_immutable_study_payments_update','finance_immutable_study_payments_delete','finance_payments_open_shift'];
        const triggers = [];
        for (const name of triggerNames) {
          const trigger = await db.get("SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?", [name]);
          if (trigger) triggers.push(trigger.sql);
        }
        await db.run('DROP TRIGGER finance_payment_insert');
        await db.run('DROP TRIGGER finance_payment_update');
        await db.run(\`CREATE TABLE old_payment_ledger (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          study_id INTEGER NOT NULL REFERENCES studies(id) ON DELETE RESTRICT,
          collected_by INTEGER REFERENCES users(id) ON DELETE RESTRICT,
          shift_id INTEGER REFERENCES finance_shifts(id) ON DELETE RESTRICT,
          amount REAL NOT NULL CHECK(amount != 0),
          payment_method TEXT NOT NULL CHECK(payment_method IN ('Cash','InstaPay','Vodafone Cash','Insurance')),
          kind TEXT NOT NULL DEFAULT 'collection' CHECK(kind IN ('collection','correction','legacy')),
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)\`);
        await db.run('INSERT INTO old_payment_ledger SELECT * FROM study_payments');
        await db.run('DROP TABLE study_payments');
        await db.run('ALTER TABLE old_payment_ledger RENAME TO study_payments');
        // Restore the old triggers, including references from the studies table.
        for (const sql of triggers) await db.run(sql);
        await db.run("DELETE FROM finance_migrations WHERE name='refund-ledger-v1'");
      } else {
        const rows = await db.all('SELECT * FROM study_payments ORDER BY id');
        if (rows.length !== 2) throw Error('refund duplicated or missing: '+JSON.stringify(rows));
        if (rows[0].id !== 1 || rows[0].amount !== 100 || rows[0].shift_id !== 1 || rows[0].collected_by !== 1) throw Error('original payment damaged');
        if (rows[1].kind !== 'legacy_refund' || rows[1].amount !== -25 || rows[1].shift_id !== null || rows[1].collected_by !== null || rows[1].created_at !== '2025-02-03 10:11:12') throw Error('incorrect legacy refund: '+JSON.stringify(rows[1]));
        const shift = await db.get('SELECT closed_at, expected_cash, handed_amount FROM finance_shifts WHERE id=1');
        if (!shift.closed_at || shift.expected_cash !== 100 || shift.handed_amount !== 100) throw Error('closed shift changed');
        if ((await db.all('PRAGMA foreign_key_check')).length) throw Error('broken foreign keys');
        if (!(await db.get("SELECT name FROM finance_migrations WHERE name='refund-ledger-v1'"))) throw Error('missing migration marker');
        try { await db.run('UPDATE study_payments SET amount=9 WHERE id=1'); throw Error('ledger is mutable'); }
        catch (e) { if (!String(e.message).includes('finance_immutable_record')) throw e; }
        const triggers = await db.all("SELECT name FROM sqlite_master WHERE type='trigger' AND name IN ('finance_payment_insert','finance_payment_update','finance_payments_open_shift','finance_refund_sign')");
        if (triggers.length !== 4) throw Error('missing triggers: '+JSON.stringify(triggers));
      }
      await db.closeConnection();
    })().catch(e => { console.error(e); process.exitCode = 1 });
  `;
  try {
    for (const step of ['prepare', 'verify', 'verify']) {
      const result = spawnSync(process.execPath, ['-e', script, step], { cwd: root, env, encoding: 'utf8' });
      assert.equal(result.status, 0, `${step}: ${result.stdout}\n${result.stderr}`);
    }
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
});

test('image attachments retain exact originals, serve labelled derivatives and survive backups', { timeout: 60000 }, async () => {
  const sharp = require('sharp');
  const { unzipSync, strFromU8 } = require('fflate');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ris-images-'));
  const port = 32000 + Math.floor(Math.random() * 20000);
  const env = { ...process.env, PORT: String(port), RIS_DB_PATH: path.join(temp, 'db.sqlite'),
    RIS_UPLOADS_DIR: path.join(temp, 'uploads'), DEFAULT_ADMIN_PASSWORD: 'testadmin' };
  const child = spawn(process.execPath, ['server.js'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = new Promise(resolve => child.once('close', resolve));
  let output = '';
  child.stdout.on('data', b => output += b); child.stderr.on('data', b => output += b);
  const base = `http://127.0.0.1:${port}`;
  try {
    let ready = false;
    for (let i = 0; i < 100 && !ready; i++) {
      if (child.exitCode !== null) throw new Error(output);
      try { ready = (await fetch(base + '/api/settings')).ok; } catch {}
      if (!ready) await new Promise(r => setTimeout(r, 100));
    }
    assert.ok(ready, output);
    async function json(url, { cookie, method = 'GET', body, expected = 200 } = {}) {
      const r = await fetch(base + url, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      const data = await r.json();
      assert.equal(r.status, expected, `${method} ${url}: ${JSON.stringify(data)}\n${output}`);
      return { data, cookie: r.headers.get('set-cookie')?.split(';')[0] };
    }
    const admin = (await json('/api/login', { method: 'POST', body: { username: 'admin', password: 'testadmin' } })).cookie;
    const study = (await json('/api/studies', { cookie: admin, method: 'POST', expected: 201,
      body: { full_name: 'Images test', modality: 'CT', study_name: 'CT', price: 0, paid_amount: 0 } })).data;
    const endpoint = `/api/studies/${study.id}/images`;
    // Original contains EXIF and exceeds the preview dimensions in both axes.
    const original = await sharp({ create: { width: 3100, height: 2400, channels: 3, background: '#648db7' } })
      .png().withMetadata({ orientation: 1 }).toBuffer();
    async function upload(parts, expected = 201) {
      const form = new FormData();
      for (const [name, type, bytes] of parts) form.append('images', new Blob([bytes], { type }), name);
      const r = await fetch(base + endpoint, { method: 'POST', headers: { cookie: admin }, body: form });
      const data = await r.json();
      assert.equal(r.status, expected, JSON.stringify(data) + '\n' + output);
      return data;
    }
    const result = await upload([['scan.png', 'image/png', original]]);
    const image = result.images[0];
    assert.equal(image.original_available, true); assert.equal(image.legacy, false);
    assert.equal(image.original_name, 'scan.png');
    assert.match(image.original_path, /^images\/[a-f0-9]{32}\/original\.png$/);
    assert.match(image.display_path, /^images\/[a-f0-9]{32}\/display\.webp$/);
    const dir = path.join(env.RIS_UPLOADS_DIR, result.folder_path.replace(/^uploads\//, ''));
    // folder_path may be relative to the configured uploads root rather than its parent.
    const studyDir = fs.existsSync(path.join(dir, image.original_path)) ? dir : path.join(env.RIS_UPLOADS_DIR, `patient_${study.patient_id}_study_${study.id}`);
    assert.deepEqual(fs.readFileSync(path.join(studyDir, image.original_path)), original);
    const preview = fs.readFileSync(path.join(studyDir, image.display_path));
    const manifestFile = path.join(path.dirname(path.join(studyDir, image.original_path)), 'attachment.json');
    const manifest = JSON.parse(fs.readFileSync(manifestFile));
    assert.equal(result.stored_bytes, original.length + preview.length + fs.statSync(manifestFile).size);
    assert.equal(manifest.original_width, 3100); assert.equal(manifest.original_height, 2400);
    const displayMetadata = await sharp(preview).metadata();
    assert.equal(displayMetadata.format, 'webp'); assert.equal(displayMetadata.width, 2048);
    assert.ok(displayMetadata.height <= 2048);
    const gallery = await fetch(base + image.url, { headers: { cookie: admin } });
    assert.equal(gallery.headers.get('content-type'), 'image/webp');
    assert.deepEqual(Buffer.from(await gallery.arrayBuffer()), preview);
    const download = await fetch(base + image.original_url, { headers: { cookie: admin } });
    assert.equal(download.status, 200); assert.match(download.headers.get('content-disposition'), /attachment/);
    assert.equal(download.headers.get('content-type'), 'image/png');
    const originalDownload = Buffer.from(await download.arrayBuffer());
    assert.deepEqual(originalDownload, original);
    const originalMetadata = await sharp(originalDownload).metadata();
    assert.equal(originalMetadata.width, 3100); assert.equal(originalMetadata.height, 2400);
    assert.notEqual((await fetch(base + image.original_url)).status, 200);
    await json(`${image.url}?quality=invalid`, { cookie: admin, expected: 400 });
    await json(`${endpoint}/${encodeURIComponent('../original.png')}`, { cookie: admin, expected: 400 });

    // Previously stored flat images remain visible but cannot claim an original.
    fs.writeFileSync(path.join(studyDir, 'legacy.webp'), preview);
    const list = (await json(endpoint, { cookie: admin })).data;
    const legacy = list.images.find(item => item.filename === 'legacy.webp');
    assert.equal(legacy.legacy, true); assert.equal(legacy.original_url, null);
    assert.equal((await fetch(base + legacy.url, { headers: { cookie: admin } })).status, 200);
    const unavailable = (await json(`${legacy.url}?quality=original`, { cookie: admin, expected: 404 })).data;
    assert.equal(unavailable.code, 'ORIGINAL_UNAVAILABLE');

    const exportResponse = await fetch(base + `/api/studies/${study.id}/download-zip`, { headers: { cookie: admin } });
    assert.equal(exportResponse.status, 200);
    const exported = unzipSync(new Uint8Array(await exportResponse.arrayBuffer()));
    const info = JSON.parse(strFromU8(exported['Study_Info.json']));
    const item = info.image_attachments.find(i => i.filename === image.filename);
    assert.deepEqual(Buffer.from(exported[item.original]), original);
    assert.deepEqual(Buffer.from(exported[item.display]), preview);
    assert.equal(info.image_attachments.find(i => i.filename === legacy.filename).original, null);
    const backupResponse = await fetch(base + '/api/backup/full', { headers: { cookie: admin } });
    assert.equal(backupResponse.status, 200);
    const backup = unzipSync(new Uint8Array(await backupResponse.arrayBuffer()));
    const originalKey = Object.keys(backup).find(k => k.endsWith(`/patient_${study.patient_id}_study_${study.id}/${image.original_path}`));
    const previewKey = Object.keys(backup).find(k => k.endsWith(`/patient_${study.patient_id}_study_${study.id}/${image.display_path}`));
    assert.ok(originalKey && previewKey, Object.keys(backup).join('\n'));
    assert.deepEqual(Buffer.from(backup[originalKey]), original); assert.deepEqual(Buffer.from(backup[previewKey]), preview);

    // A later corrupt or mismatched image rolls back earlier completed attachments.
    const before = fs.readdirSync(path.join(studyDir, 'images')).sort();
    await upload([['good.png', 'image/png', original], ['bad.png', 'image/png', Buffer.from('not an image')]], 400);
    await upload([['wrong.jpg', 'image/jpeg', original]], 400);
    assert.deepEqual(fs.readdirSync(path.join(studyDir, 'images')).sort(), before);
    assert.equal((await json(endpoint, { cookie: admin })).data.image_count, 2);
    // If the display is lost, the original remains downloadable and listed.
    fs.unlinkSync(path.join(studyDir, image.display_path));
    const missing = (await json(endpoint, { cookie: admin })).data.images.find(i => i.filename === image.filename);
    assert.equal(missing.display_available, false); assert.equal(missing.original_available, true);
    assert.equal((await fetch(base + image.url, { headers: { cookie: admin } })).status, 404);
    assert.deepEqual(Buffer.from(await (await fetch(base + image.original_url, { headers: { cookie: admin } })).arrayBuffer()), original);
    await json(image.url, { cookie: admin, method: 'DELETE' });
    assert.equal(fs.existsSync(path.join(studyDir, image.original_path)), false);
    await json(legacy.url, { cookie: admin, method: 'DELETE' });
    assert.equal(fs.existsSync(path.join(studyDir, 'legacy.webp')), false);
    const jpeg = await sharp({ create: { width: 100, height: 80, channels: 3, background: '#335577' } }).jpeg().toBuffer();
    const another = (await upload([['scan.jpg', 'image/jpeg', jpeg]])).images[0];
    assert.deepEqual(fs.readFileSync(path.join(studyDir, another.original_path)), jpeg);
    const smallDisplay = await sharp(path.join(studyDir, another.display_path)).metadata();
    assert.equal(smallDisplay.width, 100); assert.equal(smallDisplay.height, 80);
    const jpegResponse = await fetch(base + another.original_url, { headers: { cookie: admin } });
    assert.equal(jpegResponse.headers.get('content-type'), 'image/jpeg');
    assert.deepEqual(Buffer.from(await jpegResponse.arrayBuffer()), jpeg);
    fs.unlinkSync(path.join(studyDir, another.original_path));
    const noOriginal = (await json(endpoint, { cookie: admin })).data.images[0];
    assert.equal(noOriginal.original_available, false); assert.equal(noOriginal.original_url, null);
    await json(`${another.url}?quality=original`, { cookie: admin, expected: 404 });
    assert.equal((await fetch(base + another.url, { headers: { cookie: admin } })).status, 200);
    await json(`/api/studies/${study.id}`, { cookie: admin, method: 'DELETE', body: {} });
    assert.equal(fs.existsSync(studyDir), false);
  } finally {
    child.kill(); await closed; fs.rmSync(temp, { recursive: true, force: true });
  }
});


test('image lightbox distinguishes original downloads from previews and legacy files', () => {
  const { JSDOM } = require('jsdom');
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/', runScripts: 'outside-only' });
  try {
    const w = dom.window;
    w.eval(fs.readFileSync(path.join(root, 'public/common.js'), 'utf8'));
    w.RIS.openImageLightbox([
      { filename: 'display.webp', url: '/preview', size: 100, original_available: true, original_url: '/original?quality=original', original_name: 'scan.png' },
      { filename: 'legacy.webp', url: '/legacy', size: 10, original_available: false, original_url: null }
    ]);
    const modal = w.document.getElementById('risLightboxModal');
    const original = modal.querySelector('#lbOriginal');
    assert.equal(original.hidden, false); assert.equal(original.getAttribute('href'), '/original?quality=original');
    assert.equal(original.getAttribute('download'), 'scan.png');
    assert.equal(modal.querySelector('#lbDownload').getAttribute('href'), '/preview');
    assert.match(modal.querySelector('#lbMeta').textContent, /غير تشخيصية/);
    modal.querySelector('[data-lb="next"]').click();
    assert.equal(original.hidden, true); assert.equal(original.hasAttribute('href'), false);
    assert.match(modal.querySelector('#lbMeta').textContent, /الأصل غير متوفر/);
    modal.querySelector('[data-lb="close"]').click();
  } finally { dom.window.close(); }
});

test('full backup and restore roll back database, originals, previews and branding together', { timeout: 90000 }, async () => {
  const sharp = require('sharp');
  const http = require('node:http');
  const crypto = require('node:crypto');
  const { unzipSync, zipSync, strFromU8, strToU8 } = require('fflate');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ris-full-roundtrip-'));
  const port = 32000 + Math.floor(Math.random() * 20000);
  const env = { ...process.env, PORT: String(port), RIS_DB_PATH: path.join(temp, 'db.sqlite'),
    RIS_UPLOADS_DIR: path.join(temp, 'uploads'), RIS_BRANDING_DIR: path.join(temp, 'branding'), DEFAULT_ADMIN_PASSWORD: 'testadmin' };
  const child = spawn(process.execPath, ['server.js'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = new Promise(resolve => child.once('close', resolve));
  let output = ''; child.stdout.on('data', b => output += b); child.stderr.on('data', b => output += b);
  const base = `http://127.0.0.1:${port}`;
  try {
    let ready = false;
    for (let i = 0; i < 100 && !ready; i++) {
      if (child.exitCode !== null) throw new Error(output);
      try { ready = (await fetch(base + '/api/settings')).ok; } catch {}
      if (!ready) await new Promise(r => setTimeout(r, 100));
    }
    assert.ok(ready, output);
    async function json(url, { cookie, method = 'GET', body, expected = 200 } = {}) {
      const r = await fetch(base + url, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      const data = await r.json();
      assert.equal(r.status, expected, `${method} ${url}: ${JSON.stringify(data)}\n${output}`);
      return { data, cookie: r.headers.get('set-cookie')?.split(';')[0] };
    }
    let admin = (await json('/api/login', { method: 'POST', body: { username: 'admin', password: 'testadmin' } })).cookie;
    assert.notEqual((await fetch(base + '/api/backup/full')).status, 200);
    assert.notEqual((await fetch(base + '/api/restore/full', { method: 'POST' })).status, 200);
    const createStudy = async name => (await json('/api/studies', { cookie: admin, method: 'POST', expected: 201,
      body: { full_name: name, modality: 'CT', study_name: 'CT', price: 0, paid_amount: 0 } })).data;
    const image = await sharp({ create: { width: 2200, height: 1600, channels: 3, background: '#4182a0' } }).png().toBuffer();
    const brand1 = await sharp({ create: { width: 30, height: 30, channels: 3, background: '#05aa22' } }).png().toBuffer();
    const brand2 = await sharp({ create: { width: 30, height: 30, channels: 3, background: '#dd2211' } }).png().toBuffer();
    async function setBrand(bytes, label) {
      const data = new FormData(); data.set('logo', new Blob([bytes], { type: 'image/png' }), 'logo.png'); data.set('center_name_en', label);
      const r = await fetch(base + '/api/settings', { method: 'POST', headers: { cookie: admin }, body: data });
      assert.equal(r.status, 200, await r.text());
      return (await json('/api/settings')).data;
    }
    const beforeBrand = await setBrand(brand1, 'Before');
    const originalStudy = await createStudy('Original patient');
    const imageUrl = `/api/studies/${originalStudy.id}/images`;

    // An upload already in progress must finish before the DB/files snapshot.
    const boundary = 'ris-test-boundary';
    const prefix = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="images"; filename="original.png"\r\nContent-Type: image/png\r\n\r\n`);
    const suffix = Buffer.from(`\r\n--${boundary}--\r\n`);
    let req;
    const uploadDone = new Promise((resolve, reject) => {
      req = http.request(base + imageUrl, { method: 'POST', headers: { cookie: admin,
        'content-type': `multipart/form-data; boundary=${boundary}`, 'content-length': prefix.length + image.length + suffix.length } },
      response => { const parts = []; response.on('data', b => parts.push(b)); response.on('end', () => resolve({ status: response.statusCode, body: Buffer.concat(parts).toString() })); });
      req.on('error', reject);
    });
    req.write(prefix); req.write(image.subarray(0, Math.floor(image.length / 2)));
    await new Promise(r => setTimeout(r, 150));
    let backupFinished = false;
    const backupPromise = fetch(base + '/api/backup/full', { headers: { cookie: admin } }).then(r => { backupFinished = true; return r; });
    await new Promise(r => setTimeout(r, 250));
    assert.equal(backupFinished, false, 'backup must wait for the ongoing image upload');
    assert.equal((await fetch(base + '/api/settings')).status, 503, 'maintenance rejects new requests while draining');
    req.end(Buffer.concat([image.subarray(Math.floor(image.length / 2)), suffix]));
    const uploaded = await uploadDone;
    assert.equal(uploaded.status, 201, uploaded.body + output);
    const firstImage = JSON.parse(uploaded.body).images[0];
    const response = await backupPromise;
    assert.equal(response.status, 200, output);
    const snapshot = Buffer.from(await response.arrayBuffer());
    const archive = unzipSync(snapshot);
    const manifest = JSON.parse(strFromU8(archive['backup-manifest.json']));
    assert.equal(manifest.format, 'ris-full-backup'); assert.equal(manifest.format_version, 1);
    assert.equal(manifest.file_count, Object.keys(archive).length - 1);
    assert.ok(Number.isInteger(manifest.schema_version)); assert.ok(Number.isFinite(Date.parse(manifest.created_at)));
    for (const entry of manifest.files) {
      assert.equal(entry.size, archive[entry.path].length);
      assert.equal(entry.sha256, crypto.createHash('sha256').update(archive[entry.path]).digest('hex'));
    }
    const firstFolder = `patient_${originalStudy.patient_id}_study_${originalStudy.id}`;
    const originalKey = `uploads/${firstFolder}/${firstImage.original_path}`;
    const displayKey = `uploads/${firstFolder}/${firstImage.display_path}`;
    assert.deepEqual(Buffer.from(archive[originalKey]), image);
    assert.equal((await sharp(archive[displayKey]).metadata()).format, 'webp');
    assert.deepEqual(Buffer.from(archive[`public${beforeBrand.logo_path}`]), brand1);

    const newer = await createStudy('Newer patient');
    const data = new FormData(); data.set('images', new Blob([image], { type: 'image/png' }), 'newer.png');
    const newUpload = await fetch(base + `/api/studies/${newer.id}/images`, { method: 'POST', headers: { cookie: admin }, body: data });
    assert.equal(newUpload.status, 201); const newerImage = (await newUpload.json()).images[0];
    const newBrand = await setBrand(brand2, 'After');
    // A changed file in an existing study must also be reverted, not merely removed for new studies.
    fs.writeFileSync(path.join(env.RIS_UPLOADS_DIR, firstFolder, firstImage.original_path), Buffer.from('modified'));
    const newerFolder = path.join(env.RIS_UPLOADS_DIR, `patient_${newer.patient_id}_study_${newer.id}`);
    assert.ok(fs.existsSync(newerFolder));
    async function restoreArchive(bytes, expected) {
      const body = new FormData(); body.set('backup', new Blob([bytes], { type: 'application/zip' }), 'backup.zip');
      const r = await fetch(base + '/api/restore/full', { method: 'POST', headers: { cookie: admin }, body });
      const text = await r.text(); assert.equal(r.status, expected, `${text}\n${output}`);
      if (expected === 200) {
        assert.notEqual((await fetch(base + '/api/users', { headers: { cookie: admin } })).status, 200);
        admin = (await json('/api/login', { method: 'POST', body: { username: 'admin', password: 'testadmin' } })).cookie;
      }
      return JSON.parse(text);
    }
    // Corruption, extra paths and traversal are rejected before any live files change.
    const damaged = { ...archive, [originalKey]: strToU8('tampered') };
    await restoreArchive(zipSync(damaged), 400);
    await restoreArchive(zipSync({ ...archive, '../escape': strToU8('evil') }), 400);
    await restoreArchive(zipSync({ ...archive, 'uploads/extra.txt': strToU8('unlisted') }), 400);
    assert.equal((await json(`/api/studies/${newer.id}`, { cookie: admin })).data.id, newer.id);
    assert.equal(fs.readFileSync(path.join(env.RIS_UPLOADS_DIR, firstFolder, firstImage.original_path), 'utf8'), 'modified');
    assert.equal(fs.existsSync(`${env.RIS_DB_PATH}.pre-restore-full.zip`), false);
    // This archive passes checksums and SQLite quick_check, but cannot be migrated.
    // A failure after swapping must put all three live targets back.
    const sqlite3 = require('sqlite3');
    const badFile = path.join(temp, 'bad.sqlite');
    const badDb = new sqlite3.Database(badFile);
    await new Promise((resolve, reject) => badDb.run('CREATE TABLE users (id INTEGER PRIMARY KEY)', err => err ? reject(err) : resolve()));
    await new Promise((resolve, reject) => badDb.close(err => err ? reject(err) : resolve()));
    const badBytes = fs.readFileSync(badFile);
    const badManifest = JSON.parse(JSON.stringify(manifest));
    const dbEntry = badManifest.files.find(f => f.path === 'radiology.db');
    badManifest.total_bytes += badBytes.length - dbEntry.size;
    dbEntry.size = badBytes.length; dbEntry.sha256 = crypto.createHash('sha256').update(badBytes).digest('hex');
    const incompatible = { ...archive, 'radiology.db': badBytes, 'backup-manifest.json': strToU8(JSON.stringify(badManifest)) };
    await restoreArchive(zipSync(incompatible), 400);
    assert.equal((await json(`/api/studies/${newer.id}`, { cookie: admin })).data.id, newer.id);
    assert.equal(fs.readFileSync(path.join(env.RIS_UPLOADS_DIR, firstFolder, firstImage.original_path), 'utf8'), 'modified');
    assert.deepEqual(fs.readFileSync(path.join(env.RIS_BRANDING_DIR, path.basename(newBrand.logo_path))), brand2);
    assert.equal(fs.existsSync(path.join(temp, '.ris-full-restore-journal.json')), false);
    assert.ok(fs.existsSync(`${env.RIS_DB_PATH}.pre-restore-full.zip`));

    const events = await fetch(base + '/api/events', { headers: { cookie: admin }, signal: AbortSignal.timeout(10000) });
    assert.equal(events.status, 200);
    const eventText = events.text();
    const restored = await restoreArchive(snapshot, 200);
    assert.match(await eventText, /event: system:restored/);
    assert.equal(restored.safety_backup, 'db.sqlite.pre-restore-full.zip');
    const safety = fs.readFileSync(`${env.RIS_DB_PATH}.pre-restore-full.zip`);
    const safetyArchive = unzipSync(safety);
    assert.equal(Buffer.from(safetyArchive[originalKey]).toString(), 'modified');
    assert.deepEqual(Buffer.from(safetyArchive[`public${newBrand.logo_path}`]), brand2);
    assert.ok(safetyArchive[`uploads/patient_${newer.patient_id}_study_${newer.id}/${newerImage.original_path}`]);
    await json(`/api/studies/${newer.id}`, { cookie: admin, expected: 404 });
    assert.equal(fs.existsSync(newerFolder), false);
    assert.deepEqual(fs.readFileSync(path.join(env.RIS_UPLOADS_DIR, firstFolder, firstImage.original_path)), image);
    assert.deepEqual(fs.readFileSync(path.join(env.RIS_UPLOADS_DIR, firstFolder, firstImage.display_path)), Buffer.from(archive[displayKey]));
    const currentBrand = (await json('/api/settings')).data;
    assert.equal(currentBrand.center_name_en, 'Before'); assert.equal(currentBrand.logo_path, beforeBrand.logo_path);
    assert.deepEqual(Buffer.from(await (await fetch(base + currentBrand.logo_path)).arrayBuffer()), brand1);
    assert.equal(fs.existsSync(path.join(env.RIS_BRANDING_DIR, path.basename(newBrand.logo_path))), false);
    assert.equal((await fetch(base + newBrand.logo_path)).status, 404);
    const reused = await createStudy('Reused ID patient');
    assert.equal(reused.id, newer.id); assert.equal(reused.patient_id, newer.patient_id);
    assert.equal((await json(`/api/studies/${reused.id}/images`, { cookie: admin })).data.image_count, 0);
    // The safety archive itself is a valid full backup and restores the pre-restore state.
    await restoreArchive(safety, 200);
    assert.equal((await json(`/api/studies/${newer.id}`, { cookie: admin })).data.full_name, 'Newer patient');
    assert.equal((await json(`/api/studies/${newer.id}/images`, { cookie: admin })).data.image_count, 1);
    assert.deepEqual(fs.readFileSync(path.join(env.RIS_BRANDING_DIR, path.basename(newBrand.logo_path))), brand2);
    assert.equal(fs.existsSync(path.join(temp, '.ris-full-restore-journal.json')), false);
    assert.equal(fs.readdirSync(temp).some(name => /^\.ris-(restore|previous)-/.test(name)), false);
  } finally {
    child.kill(); await closed; fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('full restore journal recovers interrupted swaps and preserves committed swaps', async () => {
  const restore = require('../full-restore');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ris-restore-journal-'));
  try {
    const targets = [path.join(temp, 'db'), path.join(temp, 'uploads'), path.join(temp, 'branding')];
    fs.writeFileSync(targets[0], 'old-db'); fs.mkdirSync(targets[1]); fs.mkdirSync(targets[2]);
    fs.writeFileSync(path.join(targets[1], 'old'), 'old-image'); fs.writeFileSync(path.join(targets[2], 'old'), 'old-logo');
    const extracted = path.join(temp, 'extract');
    fs.mkdirSync(path.join(extracted, 'uploads'), { recursive: true });
    fs.mkdirSync(path.join(extracted, 'public/uploads/branding'), { recursive: true });
    fs.writeFileSync(path.join(extracted, 'radiology.db'), 'new-db');
    fs.writeFileSync(path.join(extracted, 'uploads', 'new'), 'new-image');
    fs.writeFileSync(path.join(extracted, 'public/uploads/branding', 'new'), 'new-logo');
    let plan = await restore.prepare(extracted, targets);
    // Simulate interruption after only one original directory has been renamed.
    fs.writeFileSync(plan.journal, JSON.stringify({ version: 1, id: plan.id, state: 'swapping' }));
    fs.renameSync(plan.items[0].live, plan.items[0].old);
    restore.recover(targets);
    assert.equal(fs.readFileSync(targets[0], 'utf8'), 'old-db');
    assert.equal(fs.readFileSync(path.join(targets[1], 'old'), 'utf8'), 'old-image');
    assert.equal(fs.existsSync(plan.journal), false);
    plan = await restore.prepare(extracted, targets);
    restore.begin(plan); restore.recover(targets);
    assert.equal(fs.readFileSync(targets[0], 'utf8'), 'old-db');
    assert.equal(fs.readFileSync(path.join(targets[2], 'old'), 'utf8'), 'old-logo');
    plan = await restore.prepare(extracted, targets);
    restore.begin(plan); restore.commit(plan); restore.recover(targets);
    assert.equal(fs.readFileSync(targets[0], 'utf8'), 'new-db');
    assert.equal(fs.readFileSync(path.join(targets[1], 'new'), 'utf8'), 'new-image');
    assert.equal(fs.existsSync(plan.items[0].old), false);
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
});

test('admin contact QR settings, legacy verification retirement and full backup round trip', { timeout: 60000 }, async () => {
  const sharp = require('sharp');
  const qrcode = require('qrcode');
  const crypto = require('node:crypto');
  const sqlite3 = require('sqlite3');
  const { unzipSync } = require('fflate');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ris-social-qr-'));
  const port = 32000 + Math.floor(Math.random() * 20000);
  const env = { ...process.env, PORT: String(port), RIS_DB_PATH: path.join(temp, 'db.sqlite'),
    RIS_UPLOADS_DIR: path.join(temp, 'uploads'), RIS_BRANDING_DIR: path.join(temp, 'branding'), DEFAULT_ADMIN_PASSWORD: 'testadmin' };
  const child = spawn(process.execPath, ['server.js'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = new Promise(resolve => child.once('close', resolve));
  let output = ''; child.stdout.on('data', b => output += b); child.stderr.on('data', b => output += b);
  const base = `http://127.0.0.1:${port}`;
  try {
    let ready = false;
    for (let i = 0; i < 100 && !ready; i++) {
      if (child.exitCode !== null) throw new Error(output);
      try { ready = (await fetch(base + '/api/settings')).ok; } catch {}
      if (!ready) await new Promise(r => setTimeout(r, 100));
    }
    assert.ok(ready, output);
    async function call(url, { cookie, method = 'GET', body, expected = 200 } = {}) {
      const res = await fetch(base + url, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      const data = await res.json(); assert.equal(res.status, expected, `${method} ${url}: ${JSON.stringify(data)}\n${output}`);
      return { data, cookie: res.headers.get('set-cookie')?.split(';')[0] };
    }
    let admin = (await call('/api/login', { method: 'POST', body: { username: 'admin', password: 'testadmin' } })).cookie;
    for (const role of ['doctor', 'reception']) await call('/api/users', { cookie: admin, method: 'POST', expected: 201,
      body: { username: role, full_name: role, role, password: 'testpass' } });
    const doctor = (await call('/api/login', { method: 'POST', body: { username: 'doctor', password: 'testpass' } })).cookie;
    const reception = (await call('/api/login', { method: 'POST', body: { username: 'reception', password: 'testpass' } })).cookie;
    const study = (await call('/api/studies', { cookie: admin, method: 'POST', expected: 201,
      body: { full_name: 'Private patient', modality: 'CT', study_name: 'CT', price: 0, paid_amount: 0 } })).data;
    const initial = (await call('/api/settings')).data;
    assert.equal(initial.social_qr_mode, 'disabled'); assert.equal(initial.social_qr_path, '');
    const url = 'https://wa.me/201012345678?text=Hello';
    for (const cookie of [doctor, reception]) {
      await call('/api/admin/social-qr', { cookie, method: 'PUT', expected: 403, body: { mode: 'url', url, label: 'x' } });
      await call('/api/settings', { cookie, method: 'POST', expected: 403, body: { social_qr_mode: 'url', social_qr_url: url } });
      const form = new FormData(); form.set('mode', 'image'); form.set('label', 'x');
      form.set('qr_image', new Blob([Buffer.from('image')], { type: 'image/png' }), 'qr.png');
      const res = await fetch(base + '/api/admin/social-qr', { method: 'PUT', headers: { cookie }, body: form });
      assert.equal(res.status, 403);
    }
    assert.equal((await call('/api/settings')).data.social_qr_mode, 'disabled');
    for (const invalid of ['javascript:alert(1)', 'file:///etc/passwd', 'https://user:password@example.com/', 'https://test/contains space']) {
      await call('/api/admin/social-qr', { cookie: admin, method: 'PUT', expected: 400, body: { mode: 'url', url: invalid, label: 'hello' } });
    }
    await call('/api/admin/social-qr', { cookie: admin, method: 'PUT', expected: 400, body: { mode: 'url', url, label: 'x'.repeat(101) } });
    const generated = (await call('/api/admin/social-qr', { cookie: admin, method: 'PUT',
      body: { mode: 'url', url, label: 'تواصل عبر واتساب' } })).data;
    assert.equal(generated.social_qr_mode, 'url'); assert.equal(generated.social_qr_url, url);
    assert.equal(generated.social_qr_label, 'تواصل عبر واتساب');
    assert.match(generated.social_qr_path, /^\/uploads\/branding\/social-qr-[a-f0-9]{32}\.png$/);
    const generatedBytes = Buffer.from(await (await fetch(base + generated.social_qr_path)).arrayBuffer());
    assert.deepEqual(generatedBytes, await qrcode.toBuffer(url, { type: 'png', width: 512, margin: 4, errorCorrectionLevel: 'M' }));

    async function setImage(bytes, name = 'contact.png', type = 'image/png', expected = 200) {
      const form = new FormData(); form.set('mode', 'image'); form.set('label', 'صفحتنا على فيسبوك');
      form.set('qr_image', new Blob([bytes], { type }), name);
      const res = await fetch(base + '/api/admin/social-qr', { method: 'PUT', headers: { cookie: admin }, body: form });
      const data = await res.json(); assert.equal(res.status, expected, JSON.stringify(data) + output); return data;
    }
    const img = await sharp({ create: { width: 150, height: 150, channels: 3, background: '#224466' } }).png().toBuffer();
    await setImage(Buffer.from('invalid'), 'contact.png', 'image/png', 400);
    await setImage(img, 'contact.jpg', 'image/jpeg', 400);
    await setImage(img, 'contact.svg', 'image/svg+xml', 400);
    assert.equal((await call('/api/settings')).data.social_qr_path, generated.social_qr_path);
    for (const [name, type, bytes] of [
      ['contact.jpg', 'image/jpeg', await sharp(img).jpeg().toBuffer()],
      ['contact.webp', 'image/webp', await sharp(img).webp().toBuffer()]
    ]) {
      const saved = await setImage(bytes, name, type);
      assert.deepEqual(fs.readFileSync(path.join(env.RIS_BRANDING_DIR, path.basename(saved.social_qr_path))), bytes);
    }
    const uploaded = await setImage(img);
    assert.equal(uploaded.social_qr_mode, 'image'); assert.equal(uploaded.social_qr_url, '');
    assert.equal(uploaded.social_qr_label, 'صفحتنا على فيسبوك');
    assert.deepEqual(fs.readFileSync(path.join(env.RIS_BRANDING_DIR, path.basename(uploaded.social_qr_path))), img);
    await call('/api/settings', { cookie: admin, method: 'POST', body: { logo_path: uploaded.social_qr_path } });
    await call('/api/settings', { cookie: admin, method: 'POST', body: { remove_logo: true } });
    assert.deepEqual(fs.readFileSync(path.join(env.RIS_BRANDING_DIR, path.basename(uploaded.social_qr_path))), img);
    assert.equal(fs.existsSync(path.join(env.RIS_BRANDING_DIR, path.basename(generated.social_qr_path))), false);
    const relabel = (await call('/api/admin/social-qr', { cookie: admin, method: 'PUT', body: { mode: 'image', label: 'اسم جديد' } })).data;
    assert.equal(relabel.social_qr_path, uploaded.social_qr_path);
    assert.equal(relabel.social_qr_label, 'اسم جديد');
    const backupRes = await fetch(base + '/api/backup/full', { headers: { cookie: admin } });
    assert.equal(backupRes.status, 200);
    const archive = Buffer.from(await backupRes.arrayBuffer());
    const zip = unzipSync(archive);
    assert.deepEqual(Buffer.from(zip[`public${uploaded.social_qr_path}`]), img);
    await call('/api/admin/social-qr', { cookie: admin, method: 'PUT', body: { mode: 'url', url, label: 'Changed' } });
    assert.equal(fs.existsSync(path.join(env.RIS_BRANDING_DIR, path.basename(uploaded.social_qr_path))), false);
    const form = new FormData(); form.set('backup', new Blob([archive], { type: 'application/zip' }), 'full.zip');
    const restore = await fetch(base + '/api/restore/full', { method: 'POST', headers: { cookie: admin }, body: form });
    assert.equal(restore.status, 200, await restore.text());
    admin = (await call('/api/login', { method: 'POST', body: { username: 'admin', password: 'testadmin' } })).cookie;
    const restored = (await call('/api/settings')).data;
    assert.equal(restored.social_qr_mode, 'image'); assert.equal(restored.social_qr_path, uploaded.social_qr_path);
    assert.equal(restored.social_qr_label, 'اسم جديد');
    assert.deepEqual(Buffer.from(await (await fetch(base + restored.social_qr_path)).arrayBuffer()), img);
    // Manufacture an old, genuinely valid HMAC and a completed record. Neither route may disclose or certify it.
    const secret = 'old-test-secret';
    const raw = new sqlite3.Database(env.RIS_DB_PATH);
    await new Promise((resolve, reject) => raw.run('INSERT OR REPLACE INTO app_meta(key,value) VALUES(?,?)', ['report_verify_secret', secret], err => err ? reject(err) : resolve()));
    await new Promise((resolve, reject) => raw.run("UPDATE studies SET status='completed' WHERE id=?", [study.id], err => err ? reject(err) : resolve()));
    await new Promise(resolve => raw.close(resolve));
    const token = crypto.createHmac('sha256', secret).update(`report-verify:${study.accession_number}`).digest('base64url').slice(0, 22);
    const legacy = await fetch(base + `/verify/${study.accession_number}?t=${token}`);
    assert.equal(legacy.status, 410); assert.equal(legacy.headers.get('cache-control'), 'no-store');
    const message = await legacy.text();
    assert.doesNotMatch(message, /Private patient|معتمد|موثّق|verified|approved/i);
    assert.equal((await fetch(base + `/api/studies/${study.id}/verify-qr.png`, { headers: { cookie: admin } })).status, 410);
    const disabled = (await call('/api/admin/social-qr', { cookie: admin, method: 'PUT', body: { mode: 'url', url: '', label: 'x' } })).data;
    assert.equal(disabled.social_qr_mode, 'disabled'); assert.equal(disabled.social_qr_path, '');
    assert.equal(fs.existsSync(path.join(env.RIS_BRANDING_DIR, path.basename(uploaded.social_qr_path))), false);
    // Exercise the actual admin form and its independent save button.
    const { JSDOM } = require('jsdom');
    const markup = fs.readFileSync(path.join(root, 'public/admin.html'), 'utf8');
    const page = new JSDOM(markup, { url: base + '/admin.html', runScripts: 'outside-only', pretendToBeVisual: true });
    try {
      const w = page.window, errors = [];
      w.addEventListener('error', e => errors.push(e.error || e.message));
      w.FormData = FormData;
      w.fetch = (target, options = {}) => fetch(new URL(target, base), { ...options, headers: { ...options.headers, cookie: admin } });
      w.EventSource = class { addEventListener() {} close() {} };
      w.eval(fs.readFileSync(path.join(root, 'public/common.js'), 'utf8'));
      for (const match of markup.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
        if (!/\bsrc\s*=/.test(match[1])) w.eval(match[2]);
      }
      await new Promise(r => setTimeout(r, 300));
      const mode = w.document.getElementById('socialQrMode');
      assert.equal(mode.value, 'disabled');
      mode.value = 'url'; mode.dispatchEvent(new w.Event('change', { bubbles: true }));
      assert.equal(w.document.getElementById('socialQrUrlRow').classList.contains('hidden'), false);
      w.document.getElementById('socialQrUrl').value = url;
      w.document.getElementById('socialQrLabel').value = 'إعداد من لوحة الإدارة';
      w.document.getElementById('socialQrForm').dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
      let saved;
      for (let i = 0; i < 100; i++) {
        saved = (await call('/api/settings')).data;
        if (saved.social_qr_label === 'إعداد من لوحة الإدارة') break;
        await new Promise(r => setTimeout(r, 30));
      }
      assert.equal(saved.social_qr_mode, 'url'); assert.equal(saved.social_qr_label, 'إعداد من لوحة الإدارة');
      assert.deepEqual(errors, []);
    } finally { page.window.close(); }
  } finally { child.kill(); await closed; fs.rmSync(temp, { recursive: true, force: true }); }
});

test('report templates use the configured contact QR without verification claims in every paper mode', () => {
  const { JSDOM } = require('jsdom');
  const settings = { social_qr_mode: 'url', social_qr_path: '/uploads/branding/social-qr.png',
    social_qr_label: 'تواصل & <معنا>', report_paper_size: 'A4', top_margin_mm: 10, bottom_margin_mm: 5 };
  const study = { id: 1, full_name: 'Patient', status: 'completed', report_text: '<p>Report</p>' };
  for (const file of ['public/index.html', 'public/doctor.html']) {
    const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/', runScripts: 'outside-only', pretendToBeVisual: true });
    try {
      const w = dom.window;
      w.fetch = async () => ({ ok: true, headers: { get: () => 'application/json' }, json: async () => ({}) });
      w.eval(fs.readFileSync(path.join(root, 'public/common.js'), 'utf8'));
      const html = fs.readFileSync(path.join(root, file), 'utf8');
      const adapter = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)].find(m => m[2].includes('function reportShell'));
      assert.ok(adapter, file); w.eval(adapter[2]);
      for (const mode of ['default', 'custom', 'preprinted']) {
        const cfg = { ...settings, print_mode: mode === 'preprinted' ? 'preprinted_paper' : 'digital_letterhead',
          use_custom_letterhead: mode === 'custom' ? 1 : 0, letterhead_path: mode === 'custom' ? '/letterhead.png' : '' };
        const container = w.document.createElement('div'); container.innerHTML = w.RIS.buildA4ReportHtml(study, 'Doctor', cfg);
        assert.equal(container.querySelectorAll('.lh-footer-qr img').length, 1, `${file} ${mode}`);
        assert.equal(container.querySelector('.lh-footer-qr img').getAttribute('src'), settings.social_qr_path);
        assert.equal(container.querySelector('.lh-footer-qr-label').textContent, settings.social_qr_label);
        assert.equal(container.querySelector('.lh-footer-qr-label').querySelector('معنا'), null);
        assert.equal(container.querySelectorAll('.contact-qr-overlay').length, mode === 'default' ? 0 : 1);
        if (mode !== 'default') assert.match(container.querySelector('.alamal-a4-inner').style.padding, /27mm/);
        assert.doesNotMatch(container.textContent, /verification|verified|verify|التحقق|موثّق/i);
      }
      const disabled = w.RIS.buildA4ReportHtml(study, 'Doctor', { ...settings, social_qr_mode: 'disabled', social_qr_path: '' });
      assert.doesNotMatch(disabled, /lh-footer-qr|verify-qr|Verification QR/i);
    } finally { dom.window.close(); }
  }
});

test('social QR settings migration is idempotent and leaves existing settings intact', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ris-qr-migrate-'));
  try {
    const env = { ...process.env, RIS_DB_PATH: path.join(temp, 'db.sqlite'), DEFAULT_ADMIN_PASSWORD: 'testadmin' };
    const script = `const db = require('./database'); (async () => {
      await db.initDatabase();
      if (process.argv[1] === 'prepare') {
        await db.run("UPDATE center_settings SET center_name_ar='Existing Center'");
        for (const name of ['social_qr_mode','social_qr_url','social_qr_path','social_qr_label']) await db.run('ALTER TABLE center_settings DROP COLUMN ' + name);
      } else {
        const s = await db.getCenterSettings();
        if (s.center_name_ar !== 'Existing Center' || s.social_qr_mode !== 'disabled' || s.social_qr_path !== '' || s.social_qr_url !== '' || s.social_qr_label !== '') throw Error('migration lost settings');
      }
      await db.closeConnection();
    })().catch(e => { console.error(e); process.exit(1); });`;
    for (const step of ['prepare', 'verify', 'verify']) {
      const result = spawnSync(process.execPath, ['-e', script, step], { cwd: root, env, encoding: 'utf8' });
      assert.equal(result.status, 0, `${step}: ${result.stdout}\n${result.stderr}`);
    }
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
});
