'use strict';

// Advanced stress, security & resilience suite (non-destructive audit addendum):
//   1. Concurrency & SQLite WAL: 20 simultaneous writes (registrations, debt
//      collections, report approvals) with zero SQLITE_BUSY and exact balances.
//   2. Privilege escalation attempts for reception & doctor role boundaries.
//   3. Boundary & input hardening: negative money, over-discount, XSS payloads.
//   4. Legacy schema upgrade: old DB without modern columns migrates losslessly.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const fetch = require('./helpers/fetch');
const { startTestServer } = require('./helpers/server');
const licensing = require('../lib/licensing');

const root = path.resolve(__dirname, '..');

function makeEd25519KeyPair() {
  return crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
}

// Raw request that returns status + parsed body without asserting, so burst
// responses can be audited for SQLITE_BUSY / database-is-locked artefacts.
async function rawJson(base, url, { cookie, method = 'GET', body } = {}) {
  const response = await fetch(base + url, {
    method,
    headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  });
  const text = await response.text();
  let data = null;
  try { data = JSON.parse(text); } catch (_) { /* non-JSON response body */ }
  return { status: response.status, data, text };
}

function assertNotDatabaseLocked(results, label) {
  for (const result of results) {
    assert.doesNotMatch(result.text, /SQLITE_BUSY|database is locked/i,
      `${label}: a concurrent write surfaced a SQLite lock error`);
  }
}

test('Concurrency & SQLite WAL: 20 simultaneous operations succeed with exact financial balances', { timeout: 120000 }, async (t) => {
  const env = await startTestServer(t);
  const admin = await env.login('admin', 'testadmin');
  await env.call('/api/users', { cookie: admin, method: 'POST', expected: 201,
    body: { username: 'rec_stress', full_name: 'موظف الاستقبال الضغط', role: 'reception', password: 'stresspass1' } });
  await env.call('/api/users', { cookie: admin, method: 'POST', expected: 201,
    body: { username: 'doc_stress', full_name: 'د. الضغط', role: 'doctor', password: 'stresspass2' } });
  const reception = await env.login('rec_stress', 'stresspass1');
  const doctor = await env.login('doc_stress', 'stresspass2');

  // 6 partially-paid studies (remaining 300 each) for concurrent debt collection
  const debtorStudies = [];
  for (let i = 0; i < 6; i += 1) {
    debtorStudies.push((await env.call('/api/studies', { cookie: reception, method: 'POST', expected: 201,
      body: { full_name: `مديونية متزامنة ${i + 1}`, modality: 'CT', study_name: 'CT Stress',
        price: 400, paid_amount: 100, payment_method: 'Cash' } })).data);
  }
  // One shared partially-paid study (remaining 400) hit by TWO simultaneous collections (300 + 100)
  const sharedStudy = (await env.call('/api/studies', { cookie: reception, method: 'POST', expected: 201,
    body: { full_name: 'مديونية مشتركة', modality: 'CT', study_name: 'CT Shared',
      price: 500, paid_amount: 100, payment_method: 'Cash' } })).data;
  // 4 draft studies for concurrent report approvals
  const reportStudies = [];
  for (let i = 0; i < 4; i += 1) {
    const study = (await env.call('/api/studies', { cookie: reception, method: 'POST', expected: 201,
      body: { full_name: `تقرير متزامن ${i + 1}`, modality: 'CT', study_name: 'CT Report',
        price: 250, paid_amount: 250, payment_method: 'Card' } })).data;
    await env.call(`/api/studies/${study.id}/report`, { cookie: doctor, method: 'PUT',
      body: { status: 'in_progress', report_text: `<p>مسودة أولية ${i + 1}</p>` } });
    reportStudies.push(study);
  }

  // ── Fire exactly 20 mutating operations in the same instant ──
  const burst = [];
  for (let i = 0; i < 8; i += 1) {
    burst.push(rawJson(env.base, '/api/studies', { cookie: reception, method: 'POST',
      body: { full_name: `حالة ضغط ${i + 1}`, modality: 'CT', study_name: 'CT Burst',
        price: 300 + i, paid_amount: 300 + i, payment_method: 'Cash' } }));
  }
  for (const study of debtorStudies) {
    burst.push(rawJson(env.base, '/api/debts/collect', { cookie: reception, method: 'POST',
      body: { study_id: study.id, amount: 300, payment_method: 'Cash' } }));
  }
  burst.push(rawJson(env.base, '/api/debts/collect', { cookie: reception, method: 'POST',
    body: { study_id: sharedStudy.id, amount: 300, payment_method: 'Cash' } }));
  burst.push(rawJson(env.base, '/api/debts/collect', { cookie: reception, method: 'POST',
    body: { study_id: sharedStudy.id, amount: 100, payment_method: 'Wallet' } }));
  for (const study of reportStudies) {
    burst.push(rawJson(env.base, `/api/studies/${study.id}/report`, { cookie: doctor, method: 'PUT',
      body: { status: 'completed', report_text: `<p>نتائج نهائية للحالة ${study.id}</p>` } }));
  }
  assert.equal(burst.length, 20);
  const results = await Promise.all(burst);

  // No SQLITE_BUSY / lock artefacts, and every operation landed on its success code
  assertNotDatabaseLocked(results, 'concurrent burst');
  for (let i = 0; i < 8; i += 1) assert.equal(results[i].status, 201, `burst registration #${i + 1}`);
  for (let i = 8; i < 16; i += 1) assert.equal(results[i].status, 201, `burst collection #${i - 7}`);
  for (let i = 16; i < 20; i += 1) assert.equal(results[i].status, 200, `burst approval #${i - 15}`);

  // Both same-study collections serialized cleanly, and each receipt reports the
  // balance AFTER its own installments — never a shared/lost-update snapshot.
  //
  // The two collections are pushed in a KNOWN request order (300 at index 14,
  // then 100 at index 15) and are NOT re-sorted: a receipt must stay bound to
  // the request that produced it, otherwise a receipt issued before its own
  // request's payment could slip through a set comparison.
  //
  // Which request acquires the write lock first is decided by HTTP arrival
  // order, so exactly TWO outcomes are possible for this request order:
  //   300 wins -> 300 gets 100+300=400/100, then 100 gets 400+100=500/0
  //               => paid [400, 500], remaining [100, 0]
  //   100 wins -> 100 gets 100+100=200/300, then 300 gets 200+300=500/0
  //               => paid [500, 200], remaining [0, 300]
  // Note the second pair is NOT ascending: the 100 request is answered first,
  // so ITS receipt carries the mid-settlement balance. Both are financially
  // correct; asserting only one asserts a race outcome.
  const validOutcomes = [
    { paid: [400, 500], remaining: [100, 0] },
    { paid: [500, 200], remaining: [0, 300] }
  ];
  const outcome = {
    paid: results.slice(14, 16).map((r) => Number(r.data.receipt.paid_amount_after)),
    remaining: results.slice(14, 16).map((r) => Number(r.data.receipt.remaining_amount_after))
  };

  // Every receipt must be internally consistent with the study total (500),
  // whichever request it answers.
  for (let i = 0; i < 2; i += 1) {
    assert.equal(outcome.paid[i] + outcome.remaining[i], 500,
      `receipt #${i} balances must sum to the study total, got paid=${outcome.paid[i]} remaining=${outcome.remaining[i]}`);
  }
  // The request-ordered pair must be exactly one of the two valid outcomes,
  // in order — receipts stay bound to the request that produced them.
  const matched = validOutcomes.find((v) => v.paid.join() === outcome.paid.join()
    && v.remaining.join() === outcome.remaining.join());
  assert.ok(
    matched,
    `receipts must match a valid request-ordered outcome ${JSON.stringify(validOutcomes)}, got ${JSON.stringify(outcome)}`
  );
  // The study must be fully settled: the higher receipt reaches 500 and the
  // receipt that ran second leaves nothing outstanding.
  assert.equal(Math.max(...outcome.paid), 500, 'one receipt reaches the fully-settled balance');
  assert.equal(Math.min(...outcome.remaining), 0, 'the settling receipt leaves nothing outstanding');
  // The two receipts must differ by exactly one of the two installment amounts,
  // so neither can report a shared or duplicated balance.
  const step = Math.abs(outcome.paid[0] - outcome.paid[1]);
  assert.ok([100, 300].includes(step),
    `the receipts must differ by exactly one installment amount, got a step of ${step}`);

  assert.equal(outcome.remaining[0], 500 - outcome.paid[0],
    'the 300 receipt reports the balance its own amount did not cover');

  const createdIds = results.slice(0, 8).map(r => r.data.id);
  assert.ok(createdIds.every(id => Number.isInteger(id) && id > 0), 'all burst registrations returned study ids');
  assert.equal(new Set(createdIds).size, 8, 'each burst registration created a distinct study');

  // ── 100% exact balances after the burst ──
  for (let i = 0; i < 8; i += 1) {
    const row = (await env.all('SELECT price, paid_amount, remaining_amount FROM studies WHERE id = ?', [createdIds[i]]))[0];
    assert.equal(Number(row.price), 300 + i);
    assert.equal(Number(row.paid_amount), 300 + i);
    assert.equal(Number(row.remaining_amount), 0);
  }
  for (const study of debtorStudies) {
    const row = (await env.all('SELECT paid_amount, remaining_amount FROM studies WHERE id = ?', [study.id]))[0];
    assert.equal(Number(row.paid_amount), 400, `debtor study ${study.id} fully settled`);
    assert.equal(Number(row.remaining_amount), 0);
    const ledger = await env.all('SELECT amount FROM payments_ledger WHERE study_id = ?', [study.id]);
    assert.equal(ledger.reduce((sum, r) => sum + Number(r.amount), 0), 400);
    assert.equal(ledger.length, 2, `debtor study ${study.id} has initial + collection ledger rows`);
  }
  const sharedRows = await env.all('SELECT amount, payment_method FROM payments_ledger WHERE study_id = ? ORDER BY id', [sharedStudy.id]);
  assert.equal(sharedRows.length, 3);
  assert.equal(sharedRows.reduce((sum, r) => sum + Number(r.amount), 0), 500);
  const sharedStudyRow = (await env.all('SELECT paid_amount, remaining_amount FROM studies WHERE id = ?', [sharedStudy.id]))[0];
  assert.equal(Number(sharedStudyRow.paid_amount), 500);
  assert.equal(Number(sharedStudyRow.remaining_amount), 0);
  for (const study of reportStudies) {
    const row = (await env.all('SELECT status, signed_at, approved_pdf_revision, paid_amount FROM studies WHERE id = ?', [study.id]))[0];
    assert.equal(row.status, 'completed');
    assert.ok(row.signed_at && row.approved_pdf_revision, `report study ${study.id} approved atomically`);
    assert.equal(Number(row.paid_amount), 250);
  }
  const totals = (await env.all('SELECT (SELECT COALESCE(SUM(paid_amount),0) FROM studies) AS paid, (SELECT COALESCE(SUM(amount),0) FROM payments_ledger) AS ledger'))[0];
  assert.equal(Number(totals.paid), Number(totals.ledger), 'studies balance equals ledger sum after the burst');
  const health = await env.call('/api/health');
  assert.equal(health.data.ok, true);
});

test('Privilege escalation: reception & doctor cannot reach admin surfaces or other doctors\' cases (403)', { timeout: 120000 }, async (t) => {
  const keys = makeEd25519KeyPair();
  const env = await startTestServer(t, { RIS_LICENSE_PUBLIC_KEY: keys.publicKey });
  const admin = await env.login('admin', 'testadmin');
  await env.call('/api/admin/manager-pin', { cookie: admin, method: 'PUT', body: { manager_pin: '1357' } });
  await env.call('/api/users', { cookie: admin, method: 'POST', expected: 201,
    body: { username: 'rec_sec', full_name: 'موظف الصلاحيات', role: 'reception', password: 'secpass1' } });
  await env.call('/api/users', { cookie: admin, method: 'POST', expected: 201,
    body: { username: 'dr_alpha', full_name: 'د. علاء', role: 'doctor', password: 'alphapass1' } });
  await env.call('/api/users', { cookie: admin, method: 'POST', expected: 201,
    body: { username: 'dr_beta', full_name: 'د. بيلاء', role: 'doctor', password: 'betapass1' } });
  const reception = await env.login('rec_sec', 'secpass1');
  const drAlpha = await env.login('dr_alpha', 'alphapass1');
  const drBetaId = (await env.call('/api/users', { cookie: admin })).data.find(u => u.username === 'dr_beta').id;

  // Polyclinic mode + strict provider privacy
  const hwId = (await env.call('/api/license/status', { cookie: admin })).data.hardware_id;
  const polyKey = licensing.signLicensePayload(
    { hardware_id: hwId, facility_name: 'مجمع الاختبار الطبي الشامل', facility_mode: 'polyclinic', expires_at: '2030-12-31' },
    keys.privateKey
  );
  await env.call('/api/license/activate', { cookie: admin, method: 'POST', body: { license_key: polyKey } });
  await env.call('/api/admin/feature-toggles', { cookie: admin, method: 'PUT',
    body: { feature_toggles: { strict_provider_privacy: true } } });

  const studyBeta = (await env.call('/api/studies', { cookie: reception, method: 'POST', expected: 201,
    body: { full_name: 'حالة د. بيلاء', modality: 'LAB', study_name: 'Full Panel',
      performing_provider_id: drBetaId, price: 400, paid_amount: 400, payment_method: 'Card' } })).data;
  const studyUnassigned = (await env.call('/api/studies', { cookie: reception, method: 'POST', expected: 201,
    body: { full_name: 'حالة الإيصال المقفل', modality: 'X-Ray', study_name: 'Chest PA',
      price: 250, paid_amount: 250, payment_method: 'Cash' } })).data;

  // Reception prints the receipt, then every escalation path must be refused
  const printed = await env.call(`/api/studies/${studyUnassigned.id}/receipt-printed`, { cookie: reception, method: 'POST', body: {} });
  assert.equal(printed.data.receipt_locked, true);
  const lockedEdit = await env.call(`/api/studies/${studyUnassigned.id}/edit-details`, { cookie: reception, method: 'PUT', expected: 403,
    body: { manager_pin: '1357', reason: 'محاولة رفع السعر بعد الطباعة', original_price: 999, discount_amount: 0 } });
  assert.equal(lockedEdit.data.code, 'RECEIPT_LOCKED');
  await env.call(`/api/studies/${studyUnassigned.id}`, { cookie: reception, method: 'DELETE', expected: 403 });
  const untouched = (await env.call(`/api/studies/${studyUnassigned.id}`, { cookie: admin })).data;
  assert.equal(Number(untouched.price), 250, 'receipt lock really blocked the price change');

  const forbiddenForReception = [
    { url: '/api/admin/feature-toggles', method: 'PUT', body: { feature_toggles: { strict_provider_privacy: false } } },
    { url: '/api/admin/manager-pin', method: 'PUT', body: { manager_pin: '0000' } },
    { url: '/api/admin/storage-pruning/settings', method: 'PUT', body: { auto_prune_images: true } },
    { url: '/api/commissions/statement', method: 'GET' },
    { url: '/api/commissions/statement-pdf', method: 'GET' },
    { url: '/api/finance/doctors', method: 'GET' },
    { url: '/api/expenses', method: 'POST', body: { title: 'تسريب', amount: 1, category: 'نثريات أخرى' } }
  ];
  for (const attempt of forbiddenForReception) {
    const res = await rawJson(env.base, attempt.url, { cookie: reception, method: attempt.method, body: attempt.body });
    assert.equal(res.status, 403, `reception escalation on ${attempt.method} ${attempt.url}: ${res.text}`);
    assert.equal(res.data.code, 'FORBIDDEN');
  }

  // Doctor boundaries in polyclinic strict privacy
  const alphaQueue = (await env.call('/api/studies', { cookie: drAlpha })).data;
  assert.ok(!alphaQueue.some(s => s.id === studyBeta.id), 'Dr. Alpha queue never lists Dr. Beta case');
  const crossGet = await rawJson(env.base, `/api/studies/${studyBeta.id}`, { cookie: drAlpha });
  assert.equal(crossGet.status, 403);
  assert.equal(crossGet.data.code, 'PROVIDER_PRIVACY_LOCKED');
  const crossReport = await rawJson(env.base, `/api/studies/${studyBeta.id}/report`, { cookie: drAlpha, method: 'PUT',
    body: { status: 'in_progress', report_text: '<p>تقرير مزوّر</p>' } });
  assert.equal(crossReport.status, 403, 'Dr. Alpha cannot write Dr. Beta report');
  assert.match(crossReport.data.error, /لطبيب آخر/);
  for (const url of [`/api/studies/${studyBeta.id}/edit-details`, `/api/studies/${studyBeta.id}`]) {
    const res = await rawJson(env.base, url, { cookie: drAlpha, method: 'PUT', body: { study_name: 'hack' } });
    assert.equal(res.status, 403, `doctor escalation on PUT ${url}`);
  }
  const doctorForbidden = [
    { url: '/api/debts/collect', method: 'POST', body: { study_id: studyUnassigned.id, amount: 1 } },
    { url: '/api/commissions/statement', method: 'GET' },
    { url: '/api/finance/doctors', method: 'GET' },
    { url: '/api/admin/feature-toggles', method: 'PUT', body: { feature_toggles: {} } }
  ];
  for (const attempt of doctorForbidden) {
    const res = await rawJson(env.base, attempt.url, { cookie: drAlpha, method: attempt.method, body: attempt.body });
    assert.equal(res.status, 403, `doctor escalation on ${attempt.method} ${attempt.url}: ${res.text}`);
  }
  const lockAudit = await env.all("SELECT reason FROM study_audit_logs WHERE reason = 'blocked_price_edit_after_receipt_print'");
  assert.ok(lockAudit.length >= 1, 'blocked price escalation is audited');

  // Positive control: admin keeps full access to the same surfaces
  assert.equal((await env.call('/api/finance/doctors', { cookie: admin })).status, 200);
  assert.equal((await env.call(`/api/studies/${studyBeta.id}`, { cookie: admin })).status, 200);
  const adminToggles = await env.call('/api/admin/feature-toggles', { cookie: admin, method: 'PUT',
    body: { feature_toggles: { strict_provider_privacy: true } } });
  assert.equal(adminToggles.data.feature_toggles.strict_provider_privacy, true);
});

test('Boundary & input hardening: negative money, over-discount and XSS payloads are rejected or neutralized', { timeout: 90000 }, async (t) => {
  const env = await startTestServer(t);
  const admin = await env.login('admin', 'testadmin');
  await env.call('/api/users', { cookie: admin, method: 'POST', expected: 201,
    body: { username: 'rec_edge', full_name: 'موظف الحدود', role: 'reception', password: 'edgepass1' } });
  await env.call('/api/users', { cookie: admin, method: 'POST', expected: 201,
    body: { username: 'doc_edge', full_name: 'د. الحدود', role: 'doctor', password: 'edgepass2' } });
  const reception = await env.login('rec_edge', 'edgepass1');
  const doctor = await env.login('doc_edge', 'edgepass2');

  // Negative amounts and impossible discounts must be rejected without side effects
  const rejections = [
    { url: '/api/studies', body: { full_name: 'سالب', modality: 'CT', study_name: 'CT', price: -5, paid_amount: 0 }, match: /التكلفة/ },
    { url: '/api/studies', body: { full_name: 'سالب', modality: 'CT', study_name: 'CT', price: 100, paid_amount: -3 }, match: /المدفوع/ },
    { url: '/api/studies', body: { full_name: 'سالب', modality: 'CT', study_name: 'CT', price: 100, original_price: -1 }, match: /السعر الأصلي/ },
    { url: '/api/studies', body: { full_name: 'خصم زائد', modality: 'CT', study_name: 'CT', price: 100, original_price: 500, discount_amount: 700 }, match: /الخصم/ },
    { url: '/api/studies', body: { full_name: 'مدفوع زائد', modality: 'CT', study_name: 'CT', price: 100, paid_amount: 150 }, match: /المدفوع/ }
  ];
  for (const attempt of rejections) {
    const res = await rawJson(env.base, attempt.url, { cookie: reception, method: 'POST', body: attempt.body });
    assert.equal(res.status, 400, `negative/over-discount rejected: ${JSON.stringify(attempt.body)} -> ${res.text}`);
    assert.match(res.data.error, attempt.match);
  }
  assert.equal((await env.call('/api/studies', { cookie: admin })).data.length, 0, 'no rejected study was persisted');

  // XSS payloads in patient demographics stay inert data (no crash, exact round-trip)
  const xssName = '<script>alert(1)</script><img src=x onerror=alert(1)>مريض الحقن';
  const xssStudyName = 'فحص <b onmouseover=alert(1)>خبيث</b>';
  const xssStudy = (await env.call('/api/studies', { cookie: reception, method: 'POST', expected: 201,
    body: { full_name: xssName, modality: 'CT', study_name: xssStudyName, price: 200, paid_amount: 200, payment_method: 'Cash' } })).data;
  assert.equal(xssStudy.full_name, xssName, 'patient name stored as inert data, never executed');
  const refetched = (await env.call(`/api/studies/${xssStudy.id}`, { cookie: admin })).data;
  assert.equal(refetched.full_name, xssName);
  assert.equal(refetched.study_name, xssStudyName);

  // XSS in report content is stripped server-side by the sanitizer
  const maliciousReport = '<script>alert(1)</script><p>نتيجة سليمة</p><img src=x onerror=alert(1)><a href="javascript:alert(1)">رابط</a><p style="position:absolute">تنسيق</p>';
  await env.call(`/api/studies/${xssStudy.id}/report`, { cookie: doctor, method: 'PUT',
    body: { status: 'in_progress', report_text: maliciousReport } });
  const draft = (await env.call(`/api/studies/${xssStudy.id}`, { cookie: admin })).data;
  assert.doesNotMatch(draft.report_text, /<script/i, 'script tags stripped from stored report');
  assert.doesNotMatch(draft.report_text, /onerror|alert\(/i, 'event handlers stripped from stored report');
  assert.doesNotMatch(draft.report_text, /javascript:/i, 'javascript URLs stripped from stored report');
  assert.doesNotMatch(draft.report_text, /position\s*:\s*absolute/i, 'dangerous CSS stripped from stored report');
  assert.match(draft.report_text, /<p>نتيجة سليمة<\/p>/, 'legitimate report content preserved');

  // Approval still works after hostile input, and the server stays healthy
  const approved = await env.call(`/api/studies/${xssStudy.id}/report`, { cookie: doctor, method: 'PUT',
    body: { status: 'completed', report_text: '<p>نتيجة نهائية معتمدة بعد تعقيم الحقن</p>' } });
  assert.equal(approved.data.status, 'completed');
  assert.ok(approved.data.approved_pdf_revision);
  const debtPayload = { study_id: xssStudy.id, amount: -50, payment_method: 'Cash' };
  const negativeCollect = await rawJson(env.base, '/api/debts/collect', { cookie: reception, method: 'POST', body: debtPayload });
  assert.equal(negativeCollect.status, 400, 'negative collection refused');
  assert.match(negativeCollect.data.error, /مبلغ الدفعة/);
  const health = await env.call('/api/health');
  assert.equal(health.data.ok, true);
  const normalAfter = await env.call('/api/studies', { cookie: reception, method: 'POST', expected: 201,
    body: { full_name: 'مريض بعد الحقن', modality: 'CT', study_name: 'CT Follow-up', price: 100, paid_amount: 100, payment_method: 'Cash' } });
  assert.ok(normalAfter.data.id > 0, 'server accepts clean traffic after hostile payloads');
});

test('Legacy schema upgrade: database missing images_purged / performing_provider_id / last_activity_at migrates losslessly', { timeout: 60000 }, () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ris-stress-legacy-'));
  const env = { ...process.env, RIS_DB_PATH: path.join(temp, 'legacy.sqlite'), DEFAULT_ADMIN_PASSWORD: 'testadmin' };
  const script = `
    const db = require('./database');
    (async () => {
      if (process.argv[1] === 'prepare') {
        await db.initDatabase();
        await db.run("INSERT INTO users(username, password_hash, full_name, role) VALUES ('legacydoc', 'hash', 'د. قديم', 'doctor')");
        await db.run("INSERT INTO patients(patient_code, full_name) VALUES ('L-100', 'مريض قديم')");
        await db.run("INSERT INTO studies(accession_number, patient_id, modality, study_name, price, total_amount, paid_amount, remaining_amount, status, assigned_doctor_id, collected_by) VALUES ('ACC-LEGACY-1', 1, 'CT', 'CT قديم', 350, 350, 350, 0, 'completed', (SELECT id FROM users WHERE username = 'legacydoc'), (SELECT id FROM users WHERE username = 'legacydoc'))");
        // Drop the finance triggers AFTER the data exists (ledger row already
        // materialized) so the rename below cannot leave dangling trigger bodies.
        await db.run('DROP TRIGGER IF EXISTS finance_payment_insert');
        await db.run('DROP TRIGGER IF EXISTS finance_payment_update');
        await db.run('DROP TRIGGER IF EXISTS finance_sync_payments_ledger');
        await db.run('DROP TRIGGER IF EXISTS finance_settled_study');
        // Downgrade studies to a previous-version shape without the modern columns
        const modern = (await db.all("SELECT sql FROM sqlite_master WHERE type='table' AND name='studies'"))[0].sql;
        const legacySql = modern
          .replace(/,\\s*performing_provider_id\\s+INTEGER\\s+DEFAULT\\s+NULL\\s+REFERENCES\\s+users\\(id\\)\\s+ON\\s+DELETE\\s+SET\\s+NULL/i, '')
          .replace(/,\\s*images_purged\\s+INTEGER\\s+DEFAULT\\s+0/i, '')
          .replace(/,\\s*images_purged_at\\s+TEXT/i, '');
        const kept = (await db.all('PRAGMA table_info(studies)')).map(c => c.name)
          .filter(n => !['performing_provider_id', 'images_purged', 'images_purged_at'].includes(n));
        // legacy_alter_table keeps the OTHER tables' "REFERENCES studies(id)"
        // clauses intact during the rename (modern SQLite would otherwise
        // rewrite them to the backup name, leaving dangling FK references).
        await db.run('PRAGMA foreign_keys = OFF');
        await db.run('PRAGMA legacy_alter_table = ON');
        await db.run('ALTER TABLE studies RENAME TO studies_modern_backup');
        await db.run(legacySql);
        await db.run('INSERT INTO studies (' + kept.join(',') + ') SELECT ' + kept.join(',') + ' FROM studies_modern_backup');
        await db.run('DROP TABLE studies_modern_backup');
        // Downgrade system_license to a shape without last_activity_at
        await db.run('ALTER TABLE system_license RENAME TO license_modern_backup');
        await db.run("CREATE TABLE system_license (id INTEGER PRIMARY KEY CHECK (id = 1), license_key TEXT NOT NULL DEFAULT '', trial_started_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, activated_at DATETIME DEFAULT NULL, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP)");
        await db.run("INSERT INTO system_license (id, license_key, activated_at) SELECT id, license_key, activated_at FROM license_modern_backup");
        await db.run('DROP TABLE license_modern_backup');
        await db.run('PRAGMA legacy_alter_table = OFF');
        await db.run('PRAGMA foreign_keys = ON');
        const downgraded = (await db.all('PRAGMA table_info(studies)')).map(c => c.name);
        if (downgraded.includes('images_purged') || downgraded.includes('performing_provider_id')) throw Error('downgrade failed');
        await db.closeConnection();
        return;
      }
      await db.initDatabase();
      await db.initDatabase(); // second pass proves idempotency
      const cols = new Set((await db.all('PRAGMA table_info(studies)')).map(c => c.name));
      for (const col of ['performing_provider_id', 'images_purged', 'images_purged_at']) {
        if (!cols.has(col)) throw Error('modern column missing after upgrade: ' + col);
      }
      const licCols = new Set((await db.all('PRAGMA table_info(system_license)')).map(c => c.name));
      if (!licCols.has('last_activity_at')) throw Error('system_license.last_activity_at missing after upgrade');
      const legacyDoc = await db.get("SELECT id FROM users WHERE username = 'legacydoc'");
      const study = await db.get('SELECT performing_provider_id, images_purged, price, paid_amount, remaining_amount, status, signed_by_name FROM studies WHERE accession_number = ?', ['ACC-LEGACY-1']);
      if (!study || Number(study.price) !== 350 || Number(study.paid_amount) !== 350 || Number(study.remaining_amount) !== 0
        || study.status !== 'completed' || Number(study.images_purged) !== 0) throw Error('legacy study data lost: ' + JSON.stringify(study));
      if (Number(study.performing_provider_id) !== Number(legacyDoc.id)) throw Error('performing_provider_id not backfilled from assigned_doctor_id');
      const patient = await db.get('SELECT full_name FROM patients WHERE patient_code = ?', ['L-100']);
      if (!patient || patient.full_name !== 'مريض قديم') throw Error('legacy patient lost');
      const ledger = await db.get('SELECT COUNT(*) AS n, COALESCE(SUM(amount),0) AS total FROM payments_ledger WHERE study_id = (SELECT id FROM studies WHERE accession_number = ?)', ['ACC-LEGACY-1']);
      if (Number(ledger.total) !== 350) throw Error('legacy financial ledger lost: ' + JSON.stringify(ledger));
      if ((await db.all('PRAGMA foreign_key_check')).length) throw Error('foreign keys invalid after upgrade');
      const triggers = await db.get("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='trigger' AND name IN ('finance_payment_insert','finance_payment_update','finance_sync_payments_ledger','finance_settled_study')");
      if (Number(triggers.n) !== 4) throw Error('finance triggers not rebuilt after upgrade');
      const wal = await db.get('PRAGMA journal_mode');
      if (String(wal.journal_mode).toLowerCase() !== 'wal') throw Error('WAL not re-applied on upgraded database');
      const lic = await db.getSystemLicenseState();
      if (typeof lic.is_active !== 'boolean') throw Error('license state unreadable after upgrade');
      await db.run("UPDATE system_license SET last_activity_at = '2026-12-07T10:00:00.000Z' WHERE id = 1");
      const back = await db.get('SELECT last_activity_at FROM system_license WHERE id = 1');
      if (back.last_activity_at !== '2026-12-07T10:00:00.000Z') throw Error('last_activity_at not writable after upgrade');
      await db.closeConnection();
    })().catch(e => { console.error(e); process.exitCode = 1; });
  `;
  try {
    for (const step of ['prepare', 'verify', 'verify']) {
      const result = spawnSync(process.execPath, ['-e', script, step], { cwd: root, env, encoding: 'utf8' });
      assert.equal(result.status, 0, `${step}: ${result.stdout}\n${result.stderr}`);
    }
  } finally {
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5 });
  }
});
