// Regression tests for the hardening pass: request errors, security headers,
// manager PIN storage, forced password change, session-bound event streams,
// HL7/DICOM export, path handling, status workflow, login throttling, shutdown
// and PDF rendering outside the SQLite write lock.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn, spawnSync } = require('node:child_process');
const { JSDOM, VirtualConsole } = require('jsdom');
const fetch = require('./helpers/fetch');
const { startTestServer } = require('./helpers/server');
const { runPageScripts } = require('./helpers/page');

const root = path.resolve(__dirname, '..');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const browserHeaders = base => ({ origin: base, 'x-requested-with': 'XMLHttpRequest', 'content-type': 'application/json' });

async function setupStaff(call, login) {
  const admin = await login('admin', 'testadmin');
  for (const [username, role] of [['reception', 'reception'], ['doc1', 'doctor']]) {
    await call('/api/users', { cookie: admin, method: 'POST', expected: 201,
      body: { username, role, full_name: username, password: 'testpass' } });
  }
  const users = (await call('/api/users', { cookie: admin })).data;
  return { admin, reception: await login('reception'), doctor: await login('doc1'),
    doctorId: users.find(user => user.username === 'doc1').id, receptionId: users.find(user => user.username === 'reception').id };
}

// Read an SSE response until it ends (server closed it) or the timeout passes.
function readStream(response, timeoutMs) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  const done = (async () => {
    try {
      for (;;) {
        const { value, done: finished } = await reader.read();
        if (finished) return { ended: true, text };
        text += decoder.decode(value);
      }
    } catch { return { ended: true, text }; }
  })();
  return Promise.race([done, sleep(timeoutMs).then(() => { reader.cancel().catch(() => {}); return { ended: false, text }; })]);
}

test('request errors keep 4xx statuses and responses carry security headers', { timeout: 30000 }, async t => {
  const { base } = await startTestServer(t);
  let response = await globalThis.fetch(base + '/api/login', { method: 'POST', headers: browserHeaders(base), body: '{bad json' });
  assert.equal(response.status, 400);
  assert.equal((await response.json()).code, 'entity.parse.failed');
  response = await globalThis.fetch(base + '/api/login', { method: 'POST', headers: browserHeaders(base),
    body: JSON.stringify({ username: 'x'.repeat(6 * 1024 * 1024) }) });
  assert.equal(response.status, 413);
  assert.equal((await response.json()).code, 'entity.too.large');

  for (const url of ['/login.html', '/api/settings']) {
    response = await globalThis.fetch(base + url);
    await response.body?.cancel();
    assert.equal(response.headers.get('x-powered-by'), null, url);
    assert.equal(response.headers.get('x-frame-options'), 'SAMEORIGIN', url);
    assert.equal(response.headers.get('content-security-policy'), "frame-ancestors 'self'", url);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff', url);
    assert.equal(response.headers.get('referrer-policy'), 'same-origin', url);
  }
});

test('manager PIN is stored hashed, never accepted from the URL, and changes are audited', { timeout: 30000 }, async t => {
  const { call, login, all, base } = await startTestServer(t);
  const { admin, reception, receptionId } = await setupStaff(call, login);
  await call('/api/admin/manager-pin', { cookie: admin, method: 'PUT', body: { manager_pin: '8391' } });
  const [{ manager_pin: stored }] = await all('SELECT manager_pin FROM center_settings WHERE id = 1');
  assert.match(stored, /^scrypt\$/);
  assert.ok(!stored.includes('8391'));
  assert.equal((await call('/api/settings')).data.manager_pin_set, true);
  const audit = await all("SELECT changed_by, new_values FROM study_audit_logs WHERE reason = 'manager_pin_changed'");
  assert.equal(audit.length, 1);
  assert.ok(!audit[0].new_values.includes('8391'));

  const expense = (await call('/api/daily-expenses', { cookie: reception, method: 'POST', expected: 201,
    body: { amount: 10, category: 'صيانة', description: 'pin test' } })).data.expense;
  const viaQuery = await fetch(`${base}/api/daily-expenses/${expense.id}?manager_pin=8391`, { method: 'DELETE', headers: { cookie: reception } });
  assert.equal(viaQuery.status, 403);
  assert.equal((await viaQuery.json()).code, 'MANAGER_PIN_REQUIRED');
  await call(`/api/daily-expenses/${expense.id}`, { cookie: reception, method: 'DELETE', expected: 403, body: { manager_pin: '8390' } });
  const viaHeader = await fetch(`${base}/api/daily-expenses/${expense.id}`, { method: 'DELETE', headers: { cookie: reception, 'x-manager-pin': '8391' } });
  assert.equal(viaHeader.status, 200);
  assert.ok(receptionId);
});

test('default admin can use the system immediately and optionally change the password', { timeout: 30000 }, async t => {
  const { call, base } = await startTestServer(t, { DEFAULT_ADMIN_PASSWORD: '' });
  const login = await call('/api/login', { method: 'POST', body: { username: 'admin', password: 'admin123' } });
  const admin = login.cookie;
  assert.equal(login.data.user.must_change_password, false);
  assert.equal((await call('/api/me', { cookie: admin })).data.user.must_change_password, false);
  await call('/api/users', { cookie: admin });
  const page = await globalThis.fetch(base + '/admin.html', { headers: { cookie: admin }, redirect: 'manual' });
  assert.equal(page.status, 200);
  await page.body?.cancel();
  const loginPage = await globalThis.fetch(base + '/login.html', { headers: { cookie: admin }, redirect: 'manual' });
  assert.equal(loginPage.status, 302);
  assert.equal(loginPage.headers.get('location'), '/admin.html');
  await loginPage.body?.cancel();
  const changePage = await globalThis.fetch(base + '/login.html?change=1', { headers: { cookie: admin }, redirect: 'manual' });
  assert.equal(changePage.status, 200);
  await changePage.body?.cancel();

  await call('/api/me/password', { cookie: admin, method: 'POST', expected: 403, body: { current_password: 'wrong-one', new_password: 'n3w-strong-pass' } });
  await call('/api/me/password', { cookie: admin, method: 'POST', expected: 400, body: { current_password: 'admin123', new_password: 'short' } });
  await call('/api/me/password', { cookie: admin, method: 'POST', expected: 400, body: { current_password: 'admin123', new_password: 'ADMIN123' } });
  await call('/api/me/password', { cookie: admin, method: 'POST', body: { current_password: 'admin123', new_password: 'n3w-strong-pass' } });
  assert.equal((await call('/api/me', { cookie: admin })).data.user.must_change_password, false);
  await call('/api/users', { cookie: admin });
  await call('/api/login', { method: 'POST', expected: 401, body: { username: 'admin', password: 'admin123' } });
  await call('/api/users', { cookie: admin, method: 'POST', expected: 400,
    body: { username: 'weakuser', role: 'reception', full_name: 'Weak', password: 'seven77' } });
});

test('login page changes the password only when explicitly requested', { timeout: 30000 }, async t => {
  const { call, base } = await startTestServer(t, { DEFAULT_ADMIN_PASSWORD: '' });
  const html = fs.readFileSync(path.join(root, 'public', 'login.html'), 'utf8');
  const virtualConsole = new VirtualConsole(); // jsdom cannot navigate; ignore "not implemented" notices
  const dom = new JSDOM(html, { url: base + '/login.html?change=1', runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole });
  const win = dom.window, errors = [], calls = [];
  let cookie = '';
  win.addEventListener('error', event => errors.push(event.error || event.message));
  win.fetch = async (url, options = {}) => {
    const response = await fetch(new URL(url, base), { ...options, headers: { ...options.headers, ...(cookie ? { cookie } : {}) } });
    const setCookie = response.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';')[0];
    calls.push({ url: String(url), status: response.status });
    return response;
  };
  win.EventSource = class { addEventListener() {} close() {} };
  t.after(() => dom.window.close());
  runPageScripts(win, html);
  const waitFor = async predicate => {
    for (let i = 0; i < 150; i++) { if (predicate()) return; await sleep(30); }
    throw new Error('UI operation timed out');
  };
  const doc = win.document;
  await waitFor(() => calls.some(call => call.url.includes('/api/me')));
  doc.getElementById('username').value = 'admin';
  doc.getElementById('password').value = 'admin123';
  doc.getElementById('loginForm').dispatchEvent(new win.Event('submit', { bubbles: true, cancelable: true }));
  await waitFor(() => !doc.getElementById('changePasswordForm').classList.contains('hidden'));
  assert.ok(doc.getElementById('loginForm').classList.contains('hidden'));
  assert.equal(doc.getElementById('currentPassword').value, 'admin123');

  doc.getElementById('newPassword').value = 'n3w-strong-pass';
  doc.getElementById('confirmNewPassword').value = 'mismatch-pass';
  doc.getElementById('changePasswordForm').dispatchEvent(new win.Event('submit', { bubbles: true, cancelable: true }));
  assert.match(doc.getElementById('loginErrorBox').textContent, /غير مطابق/);
  assert.ok(!calls.some(call => call.url.includes('/api/me/password')));

  doc.getElementById('confirmNewPassword').value = 'n3w-strong-pass';
  doc.getElementById('changePasswordForm').dispatchEvent(new win.Event('submit', { bubbles: true, cancelable: true }));
  await waitFor(() => calls.some(call => call.url.includes('/api/me/password')));
  assert.equal(calls.find(call => call.url.includes('/api/me/password')).status, 200);
  assert.equal((await call('/api/me', { cookie })).data.user.must_change_password, false);
  assert.deepEqual(errors, []);
});

test('normal login ignores legacy forced-change flags and does not open the change form', { timeout: 30000 }, async t => {
  const { call, base, run } = await startTestServer(t, { DEFAULT_ADMIN_PASSWORD: '' });
  // Model an old flag present on a running installation, not just a new database.
  await run("UPDATE users SET must_change_password=1 WHERE username='admin'");
  const html = fs.readFileSync(path.join(root, 'public', 'login.html'), 'utf8');
  const dom = new JSDOM(html, { url: base + '/login.html', runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole: new VirtualConsole() });
  t.after(() => dom.window.close());
  const win = dom.window, calls = [];
  let cookie = '';
  win.fetch = async (url, options = {}) => {
    const response = await fetch(new URL(url, base), { ...options, headers: { ...options.headers, ...(cookie ? { cookie } : {}) } });
    const value = response.headers.get('set-cookie');
    if (value) cookie = value.split(';')[0];
    calls.push({ url: String(url), status: response.status });
    return response;
  };
  runPageScripts(win, html);
  for (let i = 0; i < 100 && !calls.some(item => item.url === '/api/me'); i++) await sleep(20);
  win.document.getElementById('username').value = 'admin';
  win.document.getElementById('password').value = 'admin123';
  win.document.getElementById('loginForm').dispatchEvent(new win.Event('submit', { bubbles:true, cancelable:true }));
  for (let i = 0; i < 100 && !cookie; i++) await sleep(20);
  assert.ok(cookie);
  const user = (await call('/api/me', { cookie })).data.user;
  assert.equal(user.must_change_password, false);
  assert.equal(win.document.getElementById('changePasswordForm').classList.contains('hidden'), true);
  assert.ok(!calls.some(item => item.url === '/api/me/password'));
  await call('/api/users', { cookie });
  const page = await globalThis.fetch(base + '/admin.html', { headers:{ cookie }, redirect:'manual' });
  assert.equal(page.status, 200);
  await page.body?.cancel();
});

test('event streams end on logout, account disable and password reset', { timeout: 30000 }, async t => {
  const { call, login, base } = await startTestServer(t);
  const { admin, reception, receptionId, doctorId } = await setupStaff(call, login);

  let stream = await globalThis.fetch(base + '/api/events', { headers: { cookie: reception } });
  assert.equal(stream.status, 200);
  let pending = readStream(stream, 5000);
  await call('/api/logout', { cookie: reception, method: 'POST' });
  let result = await pending;
  assert.ok(result.ended, 'stream should close after logout');
  assert.match(result.text, /event: session:ended/);

  const reception2 = await login('reception');
  stream = await globalThis.fetch(base + '/api/events', { headers: { cookie: reception2 } });
  pending = readStream(stream, 5000);
  await call(`/api/users/${receptionId}/toggle`, { cookie: admin, method: 'PUT', body: { is_active: 0 } });
  result = await pending;
  assert.ok(result.ended, 'stream should close when the account is disabled');
  await call('/api/me', { cookie: reception2, expected: 401 });

  const doctor = await login('doc1');
  stream = await globalThis.fetch(base + '/api/events', { headers: { cookie: doctor } });
  pending = readStream(stream, 5000);
  await call(`/api/users/${doctorId}/password`, { cookie: admin, method: 'PUT', body: { password: 'another-pass' } });
  result = await pending;
  assert.ok(result.ended, 'stream should close when an admin resets the password');
  await call('/api/me', { cookie: doctor, expected: 401 });
  await call(`/api/users/${doctorId}/password`, { cookie: admin, method: 'PUT', expected: 400, body: { password: 'short' } });
});

test('HL7 export escapes delimiters and line breaks and uses correct local times', { timeout: 30000 }, async t => {
  // Etc/GMT-3 is UTC+3 (POSIX sign convention), like Egypt in summer.
  const { call, login, all, base } = await startTestServer(t, { TZ: 'Etc/GMT-3' });
  const { reception } = await setupStaff(call, login);
  const study = (await call('/api/studies', { cookie: reception, method: 'POST', expected: 201,
    body: { full_name: 'Ali|Hassan^X~Y\\Z&W\r\nMSH|evil', age: 40, gender: 'ذكر', phone: '0100|123',
      referring_doctor: 'Dr|Ref', modality: 'CT', study_name: 'CT|head', price: 0, paid_amount: 0 } })).data;
  const response = await globalThis.fetch(`${base}/api/dicom/worklist-export?format=hl7&study_id=${study.id}`, { headers: { cookie: reception } });
  assert.equal(response.status, 200);
  const hl7 = await response.text();
  const segments = hl7.split('\r\n');
  assert.deepEqual(segments.map(line => line.slice(0, 3)), ['MSH', 'PID', 'PV1', 'ORC', 'OBR']);
  const pid = segments[1].split('|');
  assert.equal(pid[5], 'Ali\\F\\Hassan\\S\\X\\R\\Y\\E\\Z\\T\\W MSH\\F\\evil');
  assert.equal(pid[13], '0100\\F\\123');
  assert.match(segments[4], /CT\^CT\\F\\head/);

  const [{ created_at: createdAt }] = await all('SELECT created_at FROM studies WHERE id = ?', [study.id]);
  const local = new Date(Date.parse(createdAt.replace(' ', 'T') + 'Z') + 3 * 3600 * 1000);
  const expected = local.toISOString().replace(/[-:T]/g, '').slice(0, 14);
  assert.equal(segments[0].split('|')[6], expected, 'MSH-7 must be the UTC timestamp shown in server-local time');

  const json = (await call(`/api/dicom/worklist-export?study_id=${study.id}`, { cookie: reception })).data;
  const item = json.worklist[0];
  const mwl = item.dicom_mwl;
  assert.match(mwl['0020000D'].Value[0], /^2\.25\.\d{1,39}$/);
  assert.equal(mwl['00400100'].Value[0]['00400002'].Value[0], expected.slice(0, 8));
  assert.ok(!mwl['00100010'].Value[0].Alphabetic.includes('^'));
  const again = (await call(`/api/dicom/worklist-export?study_id=${study.id}`, { cookie: reception })).data;
  const againItem = again.worklist[0];
  assert.equal(againItem.dicom_mwl['0020000D'].Value[0], mwl['0020000D'].Value[0], 'Study UID is stable across exports');
});

test('status workflow, path handling and upload type checks', { timeout: 30000 }, async t => {
  const { call, login, base } = await startTestServer(t);
  const { reception, doctor } = await setupStaff(call, login);
  const study = (await call('/api/studies', { cookie: reception, method: 'POST', expected: 201,
    body: { full_name: 'Status Case', modality: 'US', study_name: 'US abdomen', price: 0, paid_amount: 0 } })).data;
  await call(`/api/studies/${study.id}/status`, { cookie: doctor, method: 'PUT', expected: 403, body: { status: 'in_progress' } });
  await call(`/api/studies/${study.id}/status`, { cookie: reception, method: 'PUT', expected: 400, body: { status: 'bogus' } });
  await call(`/api/studies/${study.id}/status`, { cookie: reception, method: 'PUT', expected: 403, body: { status: 'completed' } });
  const moved = await call(`/api/studies/${study.id}/status`, { cookie: reception, method: 'PUT', body: { status: 'in_progress' } });
  assert.equal(moved.data.status, 'in_progress');
  await call('/api/studies/999999/status', { cookie: reception, method: 'PUT', expected: 404, body: { status: 'in_progress' } });

  for (const url of [
    `/api/studies/${study.id}/images/..%2F..%2Fdb.sqlite`,
    `/api/studies/${study.id}/images/notes.txt`,
    `/api/studies/${study.id}/document-content?file=../secret.pdf`,
    `/api/patients/${study.patient_id}/archive-content?file=..%2F..%2Fsecret.pdf`,
    `/api/patients/${study.patient_id}/archives/..%2Fsecret.pdf`
  ]) {
    const response = await globalThis.fetch(base + url, { headers: { cookie: reception } });
    assert.ok([400, 403, 404].includes(response.status), `${url} -> ${response.status}`);
    assert.notEqual(response.status, 200);
    await response.body?.cancel();
  }

  const form = new FormData();
  form.append('images', new Blob([Buffer.from('BM fake bitmap')], { type: 'image/bmp' }), 'scan.bmp');
  const upload = await fetch(`${base}/api/studies/${study.id}/images`, { method: 'POST', headers: { cookie: reception }, body: form });
  assert.equal(upload.status, 400);
});

test('patient data is never cached by the browser, and logout clears the cache', { timeout: 30000 }, async t => {
  const uploads = fs.mkdtempSync(path.join(os.tmpdir(), 'ris-cache-'));
  t.after(() => fs.rmSync(uploads, { recursive: true, force: true }));
  const { call, login, base } = await startTestServer(t, { RIS_UPLOADS_DIR: uploads });
  const admin = await login('admin', 'testadmin');
  const patient = (await call('/api/patients', { cookie: admin, method: 'POST', expected: 201, body: { full_name: 'Cache Case' } })).data;
  const archiveDir = path.join(uploads, `patient_${patient.id}_archive`);
  fs.mkdirSync(archiveDir, { recursive: true });
  fs.writeFileSync(path.join(archiveDir, 'old-report.pdf'), '%PDF-1.4\n%%EOF\n');

  for (const url of [
    `/api/patients/${patient.id}/archives/old-report.pdf`,
    `/api/patients/${patient.id}/archive-content?file=old-report.pdf`
  ]) {
    const response = await globalThis.fetch(base + url, { headers: { cookie: admin } });
    assert.equal(response.status, 200, url);
    assert.match(response.headers.get('cache-control'), /no-store/, url);
    assert.doesNotMatch(response.headers.get('cache-control'), /max-age/, url);
    await response.arrayBuffer();
  }
  // Default for every API response, including JSON lists and errors.
  for (const url of ['/api/patients', `/api/patients/${patient.id}/archives`, '/api/patients/999999/archives/x.pdf']) {
    const response = await globalThis.fetch(base + url, { headers: { cookie: admin } });
    assert.match(response.headers.get('cache-control') || '', /no-store/, url);
    await response.arrayBuffer();
  }
  const logout = await fetch(`${base}/api/logout`, { method: 'POST', headers: { ...browserHeaders(base), cookie: admin } });
  assert.equal(logout.status, 200);
  assert.equal(logout.headers.get('clear-site-data'), '"cache"');
});

test('login attempts are also limited per client address', { timeout: 60000 }, async t => {
  const { call } = await startTestServer(t);
  // 5 usernames x 12 failures = the 60-attempt per-IP budget.
  for (let user = 0; user < 5; user++) {
    for (let attempt = 0; attempt < 12; attempt++) {
      await call('/api/login', { method: 'POST', expected: 401, body: { username: `ghost${user}`, password: 'nope-nope' } });
    }
  }
  await call('/api/login', { method: 'POST', expected: 429, body: { username: 'another-ghost', password: 'nope-nope' } });
});

test('report approval renders outside the SQLite write lock and rejects stale renders', { timeout: 90000 }, async t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ris-slow-soffice-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const soffice = path.join(temp, 'soffice');
  // Slower than the 5 s SQLite busy timeout, then fail so the fallback renderer is used.
  fs.writeFileSync(soffice, '#!/bin/sh\nsleep 6\nexit 1\n', { mode: 0o755 });
  const { call, login } = await startTestServer(t, { RIS_SOFFICE_PATH: soffice });
  const { admin, reception, doctor, doctorId } = await setupStaff(call, login);
  const newStudy = name => call('/api/studies', { cookie: reception, method: 'POST', expected: 201,
    body: { full_name: name, modality: 'CT', study_name: 'CT chest', price: 0, paid_amount: 0 } });

  const first = (await newStudy('Approve Case')).data;
  await call(`/api/studies/${first.id}/send-to-doctor`, { cookie: reception, method: 'POST', body: { assigned_doctor_id: doctorId } });
  const approval = call(`/api/studies/${first.id}/report`, { cookie: doctor, method: 'PUT',
    body: { status: 'completed', report_text: '<p>Normal study.</p>' } });
  await sleep(1000);
  const started = Date.now();
  await newStudy('Walk-in during approval');
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 3000, `reception write waited ${elapsed} ms for the report renderer`);
  const approved = (await approval).data;
  assert.equal(approved.status, 'completed');
  assert.ok(approved.comprehensive_pdf_url);

  const second = (await newStudy('Edited During Render')).data;
  await call(`/api/studies/${second.id}/send-to-doctor`, { cookie: reception, method: 'POST', body: { assigned_doctor_id: doctorId } });
  const staleApproval = call(`/api/studies/${second.id}/report`, { cookie: doctor, method: 'PUT', expected: 409,
    body: { status: 'completed', report_text: '<p>Rendered with the old study name.</p>' } });
  await sleep(1000);
  await call(`/api/studies/${second.id}/edit-details`, { cookie: admin, method: 'PUT', body: { reason: 'correct exam', study_name: 'CT abdomen' } });
  await staleApproval;
  const after = (await call(`/api/studies/${second.id}`, { cookie: doctor })).data;
  assert.notEqual(after.status, 'completed');
  assert.equal(after.signed_at, null);
  assert.equal(after.comprehensive_pdf_url || null, null);
});

test('server shuts down cleanly on SIGTERM and explains a busy port', { timeout: 30000 }, async t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ris-shutdown-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const listener = net.createServer();
  await new Promise(resolve => listener.listen(0, '0.0.0.0', resolve));
  const port = listener.address().port;
  const env = { ...process.env, PORT: String(port), RIS_DB_PATH: path.join(temp, 'db.sqlite'),
    RIS_UPLOADS_DIR: path.join(temp, 'uploads'), RIS_BRANDING_DIR: path.join(temp, 'branding'), DEFAULT_ADMIN_PASSWORD: 'testadmin' };
  const busy = spawnSync(process.execPath, ['server.js'], { cwd: root, env, encoding: 'utf8', timeout: 20000 });
  await new Promise(resolve => listener.close(resolve));
  assert.equal(busy.status, 1);
  assert.match(busy.stderr, new RegExp(`المنفذ ${port} مستخدم`));

  const child = spawn(process.execPath, ['server.js'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  const exited = new Promise(resolve => child.once('exit', code => resolve(code)));
  let ready = false;
  for (let i = 0; i < 100 && !ready; i++) {
    try { ready = (await globalThis.fetch(`http://127.0.0.1:${port}/api/settings`)).ok; } catch { await sleep(100); }
  }
  assert.ok(ready, output);
  child.kill('SIGTERM');
  assert.equal(await exited, 0, output);
  assert.match(output, /SIGTERM received/);
});

test('migration hashes a plain-text manager PIN and clears obsolete forced-password flags', { timeout: 30000 }, () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ris-migration-hardening-'));
  try {
    const env = { ...process.env, RIS_DB_PATH: path.join(temp, 'old.sqlite'), DEFAULT_ADMIN_PASSWORD: '' };
    const script = `
      const db = require('./database');
      (async () => {
        await db.initDatabase();
        if (process.argv[1] === 'prepare') {
          // Model an older installation: plain-text PIN, no must_change_password column.
          await db.run("UPDATE center_settings SET manager_pin = '4321' WHERE id = 1");
          await db.run("INSERT INTO users (username, password_hash, full_name, role) VALUES ('rec', ?, 'Rec', 'reception')", [db.hashPassword('strong-password')]);
          await db.run('ALTER TABLE users DROP COLUMN must_change_password');
        } else {
          const pin = (await db.get('SELECT manager_pin FROM center_settings WHERE id = 1')).manager_pin;
          if (!pin.startsWith('scrypt$') || pin.includes('4321')) throw Error('PIN not hashed: ' + pin);
          if (!(await db.verifyManagerPin('4321')) || await db.verifyManagerPin('1234')) throw Error('PIN verification failed');
          const flags = await db.all('SELECT username, must_change_password FROM users ORDER BY username');
          if (JSON.stringify(flags) !== JSON.stringify([{ username: 'admin', must_change_password: 0 }, { username: 'rec', must_change_password: 0 }])) throw Error(JSON.stringify(flags));
          if (!db.verifyPassword('admin123', (await db.get("SELECT password_hash FROM users WHERE username='admin'")).password_hash)) throw Error('Existing password was changed');
          // Next restart must also unlock an existing column with a legacy flag.
          await db.run("UPDATE users SET must_change_password=1 WHERE username='admin'");
        }
        await db.closeConnection();
      })().catch(error => { console.error(error); process.exit(1); });`;
    for (const phase of ['prepare', 'verify', 'verify']) {
      const result = spawnSync(process.execPath, ['-e', script, phase], { cwd: root, env, encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr + result.stdout);
    }
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
