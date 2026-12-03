const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM, VirtualConsole } = require('jsdom');
const { startTestServer } = require('./helpers/server');
const fetch = require('./helpers/fetch');
const { runPageScripts } = require('./helpers/page');
const root = path.resolve(__dirname, '..');

async function setup(t) {
  const env = await startTestServer(t);
  const admin = await env.login('admin', 'testadmin');
  async function create(username, role = 'reception') {
    return (await env.call('/api/users', { cookie: admin, method: 'POST', expected: 201,
      body: { username, full_name: username, role, password: 'testpass' } })).data;
  }
  return { ...env, admin, create };
}

test('only administrators manage passwords and permanently delete unused active or disabled accounts', { timeout: 30000 }, async t => {
  const { call, login, all, admin, create, base } = await setup(t);
  const adminId = (await call('/api/users', { cookie: admin })).data[0].id;
  const reception = await create('rec'), doctor = await create('doc', 'doctor');
  const victim = await create('unused');
  const victimCookie = await login('unused');
  for (const username of ['rec', 'doc']) {
    const cookie = await login(username);
    const denied = await call('/api/me/password', { cookie, method: 'POST', expected: 403,
      body: { current_password: 'testpass', new_password: 'newpass123' } });
    assert.equal(denied.data.code, 'ADMIN_PASSWORD_MANAGEMENT_ONLY');
    await call(`/api/users/${victim.id}/password`, { cookie, method: 'PUT', expected: 403, body: { password: 'newpass123' } });
    await call(`/api/users/${victim.id}`, { cookie, method: 'DELETE', expected: 403 });
    const page = await globalThis.fetch(base + '/login.html?change=1', { headers: { cookie }, redirect: 'manual' });
    assert.equal(page.status, 302);
    await page.body?.cancel();
  }
  await call(`/api/users/${victim.id}`, { method: 'DELETE', expected: 401 });
  await call(`/api/users/${adminId}`, { cookie: admin, method: 'DELETE', expected: 400 });
  await call('/api/users/not-an-id', { cookie: admin, method: 'DELETE', expected: 400 });
  await call('/api/users/999999', { cookie: admin, method: 'DELETE', expected: 404 });
  // A forged cross-site request must not delete an account.
  const csrf = await globalThis.fetch(base + `/api/users/${victim.id}`, { method: 'DELETE', headers: { cookie: admin, origin: 'https://attacker.invalid' } });
  assert.equal(csrf.status, 403); await csrf.body?.cancel();
  await call(`/api/users/${victim.id}`, { cookie: admin, method: 'DELETE' });
  assert.deepEqual(await all('SELECT id FROM users WHERE id=?', [victim.id]), []);
  assert.deepEqual(await all('SELECT id FROM user_sessions WHERE user_id=?', [victim.id]), []);
  await call('/api/me', { cookie: victimCookie, expected: 401 });
  await call('/api/login', { method: 'POST', expected: 401, body: { username: 'unused', password: 'testpass' } });
  await call(`/api/users/${doctor.id}/toggle`, { cookie: admin, method: 'PUT', body: { is_active: 0 } });
  await call(`/api/users/${doctor.id}`, { cookie: admin, method: 'DELETE' });
  assert.deepEqual(await all('SELECT id FROM users WHERE id=?', [doctor.id]), []);
  const recCookie = await login('rec');
  await call(`/api/users/${reception.id}/password`, { cookie: admin, method: 'PUT', body: { password: 'resetpass123' } });
  await call('/api/me', { cookie: recCookie, expected: 401 });
  await login('rec', 'resetpass123');
});

test('deletion refuses clinical, financial and legacy audit references without erasing history', { timeout: 30000 }, async t => {
  const { call, all, run, admin, create } = await setup(t);
  const study = (await call('/api/studies', { cookie: admin, method: 'POST', expected: 201,
    body: { full_name: 'History patient', modality: 'CT', study_name: 'CT', price: 0, paid_amount: 0 } })).data;
  const cases = [
    ['studies', 'UPDATE studies SET assigned_doctor_id=? WHERE id=?', id => [id, study.id]],
    ['studies', 'UPDATE studies SET collected_by=? WHERE id=?', id => [id, study.id]],
    ['study_audit_logs', "INSERT INTO study_audit_logs(action_type,changed_by,reason) VALUES('edit',?,'preserve')", id => [id]],
    ['study_audit_logs', "INSERT INTO study_audit_logs(action_type,approved_by,reason) VALUES('edit',?,'preserve')", id => [id]],
    ['approval_requests', "INSERT INTO approval_requests(study_id,request_type,requested_by) VALUES(?,'edit',?)", id => [study.id, id]],
    ['approval_requests', "INSERT INTO approval_requests(study_id,request_type,reviewed_by) VALUES(?,'edit',?)", id => [study.id, id]],
    ['report_reviews', "INSERT INTO report_reviews(id,study_id,user_id,source_hash,report_text,pdf_hash) VALUES('review',?,?,'source','report','pdf')", id => [study.id, id]],
    ['finance_shifts', 'INSERT INTO finance_shifts(employee_id) VALUES(?)', id => [id]],
    ['finance_shifts', 'INSERT INTO finance_shifts(employee_id,closed_by,closed_at,handed_amount) VALUES(1,?,CURRENT_TIMESTAMP,0)', id => [id]],
    ['study_payments', "INSERT INTO study_payments(study_id,collected_by,amount,payment_method,kind) VALUES(?,?,10,'Cash','legacy')", id => [study.id, id]],
    ['report_deliveries', "INSERT INTO report_deliveries(study_id,sent_to,phone,revision,user_id) VALUES(?,'patient','0100','revision',?)", id => [study.id, id]],
    ['whatsapp_dispatches', "INSERT INTO whatsapp_dispatches(id,study_id,user_id,recipient,phone,revision,request_hash) VALUES('dispatch',?,?,'patient','0100','revision','hash')", id => [study.id, id]]
  ];
  for (const [index, [table, sql, params]] of cases.entries()) {
    const target = await create('linked' + index, 'doctor');
    await run(sql, params(target.id));
    const before = await all(`SELECT * FROM ${table}`);
    const response = await call(`/api/users/${target.id}`, { cookie: admin, method: 'DELETE', expected: 409 });
    assert.equal(response.data.code, 'USER_HAS_HISTORY', table);
    assert.deepEqual(await all(`SELECT * FROM ${table}`), before, table);
    assert.equal((await all('SELECT id FROM users WHERE id=?', [target.id])).length, 1);
  }
  for (const column of ['doctor_id', 'paid_by']) {
    const target = await create('payout_' + column, 'doctor');
    await run("INSERT INTO expenses(title,amount) VALUES('payout',10)");
    const expense = (await all('SELECT MAX(id) AS id FROM expenses'))[0].id;
    await run('INSERT INTO doctor_payouts(doctor_id,paid_by,amount,cases_count,expense_id,request_key) VALUES(?,?,10,1,?,?)',
      [column === 'doctor_id' ? target.id : 1, column === 'paid_by' ? target.id : 1, expense, column]);
    const before = await all('SELECT * FROM doctor_payouts');
    await call(`/api/users/${target.id}`, { cookie: admin, method: 'DELETE', expected: 409 });
    assert.deepEqual(await all('SELECT * FROM doctor_payouts'), before);
  }

});

test('concurrent administrator deletions cannot remove the last active administrator', { timeout: 30000 }, async t => {
  const { call, login, all, admin, create, base } = await setup(t);
  const first = (await call('/api/users', { cookie: admin })).data[0];
  const second = await create('admin2', 'admin');
  const cookie2 = await login('admin2');
  const responses = await Promise.all([
    fetch(base + `/api/users/${second.id}`, { method: 'DELETE', headers: { cookie: admin } }),
    fetch(base + `/api/users/${first.id}`, { method: 'DELETE', headers: { cookie: cookie2 } })
  ]);
  for (const response of responses) await response.body?.cancel();
  assert.equal(responses.filter(response => response.status === 200).length, 1);
  assert.ok(responses.every(response => [200, 401, 403].includes(response.status)));
  assert.equal((await all("SELECT id FROM users WHERE role='admin' AND is_active=1")).length, 1);
});

test('admin deletion UI requires confirmation, reloads after success and keeps failed rows', { timeout: 30000 }, async t => {
  const { admin, create, base, all } = await setup(t);
  const target = await create('ui_unused');
  const markup = fs.readFileSync(path.join(root, 'public/admin.html'), 'utf8');
  const dom = new JSDOM(markup, { url: base + '/admin.html', runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole: new VirtualConsole() });
  t.after(() => dom.window.close());
  const win = dom.window, errors = [], requests = [], confirmations = [];
  win.addEventListener('error', event => errors.push(event.error || event.message));
  win.fetch = async (url, options = {}) => {
    requests.push({ url: String(url), method: options.method || 'GET' });
    return fetch(new URL(url, base), { ...options, headers: { ...options.headers, cookie: admin } });
  };
  win.EventSource = class { addEventListener() {} close() {} };
  let confirm = false;
  runPageScripts(win, markup);
  win.RIS.showConfirmModal = async options => { confirmations.push(options); return confirm; };
  const waitFor = async predicate => {
    for (let i = 0; i < 150; i++) { if (predicate()) return; await new Promise(resolve => setTimeout(resolve, 20)); }
    throw new Error('UI operation timed out');
  };
  await waitFor(() => win.document.querySelector(`[data-user-delete="${target.id}"]`));
  assert.equal(win.document.querySelector('#risAuthBar a[href*="change=1"]'), null);
  const self = win.document.querySelector('[data-user-pwd="1"]').closest('tr');
  assert.equal(self.querySelector('[data-user-delete]'), null);
  const button = win.document.querySelector(`[data-user-delete="${target.id}"]`);
  button.click(); await waitFor(() => confirmations.length === 1 && !button.disabled);
  assert.equal(requests.filter(request => request.method === 'DELETE').length, 0);
  confirm = true;
  button.click();
  await waitFor(() => !win.document.querySelector(`[data-user-delete="${target.id}"]`));
  assert.equal(confirmations[1].dangerous, true);
  assert.deepEqual(await all('SELECT id FROM users WHERE id=?', [target.id]), []);
  const linked = await create('ui_linked');
  // Verify the UI reports backend refusal using a self-contained API stub.
  const originalFetch = win.RIS.apiFetch;
  win.document.getElementById('reloadUsersBtn').click();
  await waitFor(() => win.document.querySelector(`[data-user-delete="${linked.id}"]`));
  const notices = [];
  win.RIS.showToast = message => notices.push(message);
  win.RIS.apiFetch = async (url, options) => {
    if (options?.method === 'DELETE') throw new Error('الحساب مرتبط بسجلات');
    return originalFetch(url, options);
  };
  const refused = win.document.querySelector(`[data-user-delete="${linked.id}"]`);
  refused.click(); await waitFor(() => notices.length > 0 && !refused.disabled);
  assert.match(notices[0], /مرتبط/);
  assert.ok(win.document.querySelector(`[data-user-delete="${linked.id}"]`));
  assert.deepEqual(errors, []);
});
