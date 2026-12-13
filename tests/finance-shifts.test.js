const fetch = require('./helpers/fetch');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createTestLicenseKeys, activateTestLicense } = require('./helpers/license-fixture');
const root = path.resolve(__dirname, '..');

test('refunds reconcile with the executing shift and transaction-date dashboard', { timeout: 60000 }, async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ris-refunds-'));
  const port = 32000 + Math.floor(Math.random() * 20000);
  const licenseKeys = createTestLicenseKeys();
  const env = { ...process.env, PORT: String(port), RIS_LICENSE_ENFORCEMENT: 'true', RIS_LICENSE_PUBLIC_KEY: licenseKeys.publicKey, RIS_DB_PATH: path.join(temp, 'db.sqlite'),
    RIS_UPLOADS_DIR: path.join(temp, 'uploads'), RIS_BRANDING_DIR: path.join(temp, 'branding'), DEFAULT_ADMIN_PASSWORD: 'testadmin' };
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
    await activateTestLicense(fetch, base, admin, licenseKeys);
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
    await call(`/api/studies/${study.id}/edit-details`, { cookie: admin, method: 'PUT', expected: 409, body: { paid_amount: 1, expected_paid_amount: 100 } });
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
      body: { reason: 'partial refund correction', paid_amount: 60, expected_paid_amount: 100 } });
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

test('doctor payouts are exactly-once across replay, concurrent keys and database rollback', { timeout: 60000 }, async t => {
  const { startTestServer } = require('./helpers/server');
  const { call, login, all, run, base } = await startTestServer(t);
  const admin = await login('admin', 'testadmin');
  for (const role of ['doctor', 'reception']) await call('/api/users', { cookie: admin, method: 'POST', expected: 201,
    body: { username: role, full_name: role, role, password: 'testpass' } });
  const doctor = await login('doctor'), reception = await login('reception');
  const doctorId = (await call('/api/users', { cookie: admin })).data.find(u => u.role === 'doctor').id;
  await call(`/api/users/${doctorId}/commission`, { cookie: admin, method: 'PUT', body: { commission_type: 'percentage', commission_value: 20 } });
  async function approved(name, price) {
    const study = (await call('/api/studies', { cookie: reception, method: 'POST', expected: 201,
      body: { full_name: name, modality: 'CT', study_name: 'CT', price, paid_amount: 0 } })).data;
    await call(`/api/studies/${study.id}/send-to-doctor`, { cookie: reception, method: 'POST', body: { assigned_doctor_id: doctorId } });
    await call(`/api/studies/${study.id}/report`, { cookie: doctor, method: 'PUT', body: { status: 'completed', report_text: '<p>Approved</p>' } });
    return study;
  }
  const one = await approved('Payout one', 100), two = await approved('Payout two', 55);
  const payload = { doctor_id: doctorId, request_key: 'first_payout_unique_key_001', period_note: 'settlement', amount: 31, cases_count: 2 };
  await call('/api/doctor-payouts', { cookie: doctor, method: 'POST', body: payload, expected: 403 });
  await call('/api/doctor-payouts', { cookie: admin, method: 'POST', body: { ...payload, amount: 30 }, expected: 409 });
  assert.equal((await all('SELECT * FROM expenses')).length, 0);
  const request = body => fetch(base + '/api/doctor-payouts', { method: 'POST', headers: { cookie: admin, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const simultaneous = await Promise.all([request(payload), request(payload)]);
  assert.deepEqual(simultaneous.map(r => r.status).sort(), [200, 201]);
  const payouts = await Promise.all(simultaneous.map(r => r.json()));
  assert.equal(payouts[0].id, payouts[1].id); assert.equal(payouts[0].expense_id, payouts[1].expense_id);
  assert.equal(payouts.filter(p => p.replayed).length, 1);
  const payout = payouts[0];
  const replay = (await call('/api/doctor-payouts', { cookie: admin, method: 'POST', body: payload })).data;
  assert.equal(replay.replayed, true); assert.equal(replay.id, payout.id);
  await call('/api/doctor-payouts', { cookie: admin, method: 'POST', expected: 409, body: { ...payload, period_note: 'different' } });
  await call('/api/doctor-payouts', { cookie: admin, method: 'POST', expected: 409, body: { ...payload, amount: 32 } });
  await call('/api/doctor-payouts', { cookie: admin, method: 'POST', expected: 409, body: { ...payload, cases_count: 1 } });
  await call('/api/doctor-payouts', { cookie: admin, method: 'POST', expected: 409, body: { ...payload, from: '2020-01-01', to: '2020-12-31' } });
  const headerReplay = (await call('/api/doctor-payouts', { cookie: admin, method: 'POST',
    headers: { 'Idempotency-Key': payload.request_key }, body: { ...payload, request_key: 'ignored_payout_key_00000' } })).data;
  assert.equal(headerReplay.id, payout.id); assert.equal(headerReplay.replayed, true);
  await call('/api/doctor-payouts', { cookie: admin, method: 'POST', expected: 409, body: { ...payload, request_key: 'another_payout_unique_key_02' } });
  assert.equal((await all('SELECT * FROM doctor_payouts')).length, 1);
  assert.equal((await all('SELECT * FROM expenses')).length, 1);
  const cases = await all('SELECT * FROM doctor_payout_cases ORDER BY study_id');
  assert.deepEqual(cases.map(c => c.study_id), [one.id, two.id]);
  assert.deepEqual(cases.map(c => c.amount), [20, 11]);
  await call(`/api/expenses/${payout.expense_id}`, { cookie: admin, method: 'PUT', expected: 409, body: { amount: 1 } });
  await call(`/api/expenses/${payout.expense_id}`, { cookie: admin, method: 'DELETE', expected: 409 });
  await assert.rejects(run('UPDATE doctor_payouts SET amount=1 WHERE id=?', [payout.id]), /finance_immutable_record/);
  await assert.rejects(run('DELETE FROM doctor_payout_cases WHERE study_id=?', [one.id]), /finance_immutable_record/);

  const three = await approved('Rollback case', 50);
  const four = await approved('Rollback second case', 50);
  const failedKey = 'rollback_payout_unique_key_003';
  await run(`CREATE TRIGGER test_payout_failure BEFORE INSERT ON doctor_payout_cases WHEN NEW.study_id=${four.id} BEGIN SELECT RAISE(ABORT,'injected payout failure'); END`);
  await call('/api/doctor-payouts', { cookie: admin, method: 'POST', expected: 500,
    body: { doctor_id: doctorId, request_key: failedKey, amount: 20, cases_count: 2 } });
  assert.equal((await all('SELECT * FROM doctor_payouts')).length, 1);
  assert.equal((await all('SELECT * FROM expenses')).length, 1);
  assert.equal((await all('SELECT * FROM doctor_payout_cases WHERE study_id IN (?,?)', [three.id, four.id])).length, 0);
  const summary = (await call('/api/finance/doctors', { cookie: admin })).data.doctors.find(d => d.id === doctorId);
  assert.equal(summary.unpaid_cases, 2); assert.equal(summary.due_amount, 20);
  await run('DROP TRIGGER test_payout_failure');
  const retry = (await call('/api/doctor-payouts', { cookie: admin, method: 'POST', expected: 201,
    body: { doctor_id: doctorId, request_key: failedKey, amount: 20, cases_count: 2 } })).data;
  assert.equal(retry.amount, 20);
  assert.equal((await all('SELECT * FROM expenses')).length, 2);

  await approved('Concurrent different keys', 75);
  const racers = await Promise.all(['race_payout_unique_key_0001', 'race_payout_unique_key_0002']
    .map(request_key => request({ doctor_id: doctorId, request_key, amount: 15, cases_count: 1 })));
  assert.deepEqual(racers.map(r => r.status).sort(), [201, 409]);
  for (const response of racers) await response.json();
  assert.equal((await all('SELECT * FROM doctor_payouts')).length, 3);
  assert.equal((await all('SELECT * FROM expenses')).length, 3);
  assert.equal((await all('SELECT * FROM doctor_payout_cases')).length, 5);
});

test('shift closing reconciles cash, rejects stale and failed writes, and isolates the next shift', { timeout: 60000 }, async t => {
  const { startTestServer } = require('./helpers/server');
  const { call, login, all, run, base } = await startTestServer(t);
  const admin = await login('admin', 'testadmin');
  for (const username of ['reception', 'reception2']) await call('/api/users', { cookie: admin, method: 'POST', expected: 201,
    body: { username, full_name: username, role: 'reception', password: 'testpass' } });
  const rec = await login('reception'), other = await login('reception2');
  const recId = (await call('/api/users', { cookie: admin })).data.find(u => u.username === 'reception').id;
  async function collect(cookie, name, amount, method = 'Cash') {
    return (await call('/api/studies', { cookie, method: 'POST', expected: 201,
      body: { full_name: name, modality: 'CT', study_name: 'CT', price: amount, paid_amount: amount, payment_method: method } })).data;
  }
  const first = await collect(rec, 'Cash drawer one', 100);
  await collect(rec, 'Transfer excluded from drawer', 40, 'InstaPay');
  await collect(other, 'Other employee drawer', 25);
  const getShifts = async () => (await call('/api/finance/shifts', { cookie: admin })).data.shifts;
  const initial = (await getShifts()).find(s => s.employee_id === recId && !s.closed_at);
  assert.equal(initial.cash_total, 100); assert.equal(initial.electronic_total, 40);
  assert.equal(initial.collected_total, 140); assert.equal(initial.payments_count, 2);
  const closeBody = { handed_amount: 95, expected_cash: 100, payments_count: 2, note: 'drawer short' };
  const closeUrl = `/api/finance/shifts/${initial.id}/close`;
  await call(closeUrl, { cookie: rec, method: 'POST', body: closeBody, expected: 403 });
  await call(closeUrl, { cookie: admin, method: 'POST', body: { ...closeBody, expected_cash: 99 }, expected: 409 });
  await call(closeUrl, { cookie: admin, method: 'POST', body: { ...closeBody, payments_count: 1 }, expected: 409 });
  await run("CREATE TRIGGER test_shift_failure BEFORE UPDATE ON finance_shifts WHEN NEW.closed_at IS NOT NULL BEGIN SELECT RAISE(ABORT,'injected shift failure'); END");
  await call(closeUrl, { cookie: admin, method: 'POST', body: closeBody, expected: 500 });
  assert.equal((await getShifts()).find(s => s.id === initial.id).closed_at, null);
  await run('DROP TRIGGER test_shift_failure');
  const sendClose = body => fetch(base + closeUrl, { method: 'POST', headers: { cookie: admin, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const race = await Promise.all([sendClose(closeBody), sendClose({ ...closeBody, handed_amount: 96 })]);
  assert.deepEqual(race.map(r => r.status).sort(), [200, 409]);
  const winning = race.find(r => r.status === 200), result = await winning.json();
  const successfulBody = { ...closeBody, handed_amount: result.handed_amount };
  for (const response of race) if (response !== winning) await response.json();
  assert.equal(result.expected_cash, 100); assert.equal(result.difference, result.handed_amount - 100);
  assert.equal((await call(closeUrl, { cookie: admin, method: 'POST', body: successfulBody })).data.replayed, true);
  await call(closeUrl, { cookie: admin, method: 'POST', body: { ...successfulBody, note: 'changed' }, expected: 409 });
  await assert.rejects(run('UPDATE finance_shifts SET handed_amount=0 WHERE id=?', [initial.id]), /finance_closed_shift/);
  await assert.rejects(run('DELETE FROM finance_shifts WHERE id=?', [initial.id]), /finance_immutable_record/);
  await assert.rejects(run("INSERT INTO study_payments(study_id,collected_by,shift_id,amount,payment_method,kind) VALUES (?,?,?,?,?,?)",
    [first.id, recId, initial.id, 1, 'Cash', 'collection']), /finance_closed_shift/);
  const next = await collect(rec, 'Next shift only', 35);
  const shifts = await getShifts();
  const historical = shifts.find(s => s.id === initial.id), open = shifts.find(s => s.employee_id === recId && !s.closed_at);
  assert.ok(open && open.id !== historical.id);
  assert.equal(historical.cash_total, 100); assert.equal(historical.electronic_total, 40);
  assert.equal(historical.payments_count, 2); assert.equal(historical.handed_amount, result.handed_amount);
  assert.equal(open.cash_total, 35); assert.equal(open.payments_count, 1);
  assert.equal((await all('SELECT shift_id FROM study_payments WHERE study_id=?', [next.id]))[0].shift_id, open.id);
  const otherShift = shifts.find(s => s.employee_id !== recId && !s.closed_at);
  assert.equal(otherShift.cash_total, 25); assert.equal(otherShift.payments_count, 1);
  const nextCloseUrl = `/api/finance/shifts/${open.id}/close`;
  const nextCloseBody = { handed_amount: 35, expected_cash: 35, payments_count: 1 };
  const sameClose = await Promise.all([1, 2].map(() => fetch(base + nextCloseUrl, { method: 'POST',
    headers: { cookie: admin, 'content-type': 'application/json' }, body: JSON.stringify(nextCloseBody) })));
  assert.deepEqual(sameClose.map(r => r.status), [200, 200]);
  const results = await Promise.all(sameClose.map(r => r.json()));
  assert.equal(results.filter(r => r.replayed).length, 1);
  assert.equal(results[0].id, results[1].id); assert.equal(results[0].difference, 0);
});
