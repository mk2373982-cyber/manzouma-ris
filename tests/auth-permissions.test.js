const fetch = require('./helpers/fetch');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const licensing = require('../lib/licensing');
const { runPageScripts } = require('./helpers/page');
const root = path.resolve(__dirname, '..');
async function activateTestLicense(call, cookie, privateKey) {
  const status = (await call('/api/license/status', { cookie })).data;
  const key = licensing.signLicensePayload({
    hardware_id: status.hardware_id,
    facility_name: 'Automated Test Facility',
    facility_mode: 'radiology',
    expires_at: 'lifetime',
    plan_type: 'lifetime'
  }, privateKey);
  await call('/api/license/activate', { cookie, method: 'POST', body: { license_key: key } });
}

test('study transitions are role- and workflow-gated, terminal and audited', { timeout: 60000 }, async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ris-transitions-'));
  const port = 32000 + Math.floor(Math.random() * 20000);
  const testKeys = crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
  const env = { ...process.env, PORT: String(port), RIS_LICENSE_ENFORCEMENT: 'true', RIS_LICENSE_PUBLIC_KEY: testKeys.publicKey, RIS_DB_PATH: path.join(temp, 'db.sqlite'),
    RIS_UPLOADS_DIR: path.join(temp, 'uploads'), RIS_BRANDING_DIR: path.join(temp, 'branding'), DEFAULT_ADMIN_PASSWORD: 'testadmin' };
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
    await activateTestLicense(call, admin, testKeys.privateKey);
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
  const testKeys = crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
  const env = { ...process.env, PORT: String(port), RIS_LICENSE_ENFORCEMENT: 'true', RIS_LICENSE_PUBLIC_KEY: testKeys.publicKey, RIS_DB_PATH: path.join(temp, 'db.sqlite'),
    RIS_UPLOADS_DIR: path.join(temp, 'uploads'), RIS_BRANDING_DIR: path.join(temp, 'branding'), DEFAULT_ADMIN_PASSWORD: 'testadmin' };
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
    await activateTestLicense(call, admin, testKeys.privateKey);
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
      { paid_amount: 60, expected_paid_amount: 50, expected_price: 100 },
      { paid_amount: 60, expected_paid_amount: 50, payment_method: 'InstaPay' }
    ]) await call(protectedUrl, { cookie: rec, method: 'PUT', expected: 409, body: { manager_pin: '8391', ...body } });
    await call(protectedUrl, { cookie: rec, method: 'PUT', expected: 403,
      body: { manager_pin: '8391', paid_amount: 30, expected_paid_amount: 50 } });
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
      runPageScripts(win, html);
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
