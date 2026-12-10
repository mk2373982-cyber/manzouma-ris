'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { JSDOM } = require('jsdom');

const licensing = require('../lib/licensing');
const { resolveRuntimePaths } = require('../lib/runtime-paths');
const { createRotatingErrorLogger } = require('../lib/error-logger');
const { createPdfLetterhead } = require('../lib/pdf-letterhead');
const {
  createVendorPortalApp,
  evaluateRenewalRadar,
  normalizeEgyptWhatsAppPhone
} = require('../vendor-portal/server');
const {
  stageCleanClientBundle,
  auditStagedClientTree
} = require('../scripts/build-medcore');
const { startTestServer } = require('./helpers/server');
const fetch = require('./helpers/fetch');

const ROOT_DIR = path.resolve(__dirname, '..');

function makeEd25519KeyPair() {
  return crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
}

// 1x1 valid PNG buffer for test image upload
const TINY_PNG_BUFFER = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

// Minimal valid 1-page PDF buffer for test document upload
const MINIMAL_PDF_BUFFER = Buffer.from(
  '%PDF-1.4\n1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj\n' +
  '2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj\n' +
  '3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>endobj\n' +
  'xref\n0 4\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \n0000000115 00000 n \n' +
  'trailer<< /Size 4 /Root 1 0 R >>\nstartxref\n184\n%%EOF\n',
  'utf8'
);

test('SQLite WAL + NORMAL sync + foreign keys + busy_timeout, /api/health fault isolation, Single-Instance Lock, and rotating error logs', { timeout: 60000 }, async (t) => {
  // Spin up a slow/unreachable mock Orthanc server that stalls > 4.5s to prove AbortSignal.timeout(4000) isolates it
  const stalledSockets = new Set();
  const stalledOrthanc = http.createServer((_req, _res) => {
    // Deliberately never respond to simulate hung PACS network
  });
  stalledOrthanc.on('connection', (sock) => {
    stalledSockets.add(sock);
    sock.on('close', () => stalledSockets.delete(sock));
  });
  await new Promise((resolve) => stalledOrthanc.listen(0, '127.0.0.1', resolve));
  const stalledPort = stalledOrthanc.address().port;
  t.after(async () => {
    for (const sock of stalledSockets) sock.destroy();
    await new Promise((resolve) => stalledOrthanc.close(resolve));
  });

  const env = await startTestServer(t, {
    ORTHANC_URL: `http://127.0.0.1:${stalledPort}`
  });

  const startedMs = Date.now();
  const healthRes = await fetch(`${env.base}/api/health`);
  const elapsedMs = Date.now() - startedMs;
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();

  assert.equal(health.ok, true);
  assert.equal(health.app, 'MedCore');
  assert.equal(health.powered_by, 'Powered by MK');
  assert.equal(health.database.ok, true);
  assert.equal(health.database.journal_mode, 'wal');
  assert.equal(health.database.synchronous, 1); // 1 === NORMAL
  assert.equal(health.database.foreign_keys, true);
  assert.equal(health.database.busy_timeout_ms, 5000);
  assert.equal(typeof health.storage.free_gb, 'number');
  assert.equal(health.services.orthanc_pacs.reachable, false);
  assert.equal(health.services.orthanc_pacs.status, 'offline');
  assert.equal(health.services.word_helper, undefined, 'the on-demand-only helper has no background process to probe');
  // Stalled Orthanc must time out cleanly around 4s and never hang the server
  assert.ok(elapsedMs < 6500, `Expected isolated ~4s timeout, took ${elapsedMs}ms`);

  // Verify default MedCore manifest branding when center_name_ar is blank
  const manifestRes = await fetch(`${env.base}/manifest.json`);
  assert.equal(manifestRes.status, 200);
  const manifest = await manifestRes.json();
  assert.equal(manifest.short_name, 'MedCore');
  assert.match(manifest.name, /MedCore/);

  // Verify Single-Instance Lock: launching a second server on the exact same PORT exits 0 cleanly without EADDRINUSE crash
  const port = new URL(env.base).port;
  const secondProc = spawn(process.execPath, ['server.js'], {
    cwd: ROOT_DIR,
    env: {
      ...process.env,
      PORT: String(port),
      RIS_NO_AUTO_BROWSER: '1'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let secondOut = '';
  secondProc.stdout.on('data', (b) => { secondOut += b; });
  secondProc.stderr.on('data', (b) => { secondOut += b; });
  const exitCode = await new Promise((resolve) => secondProc.once('close', resolve));
  assert.equal(exitCode, 0, `Second instance should exit 0 cleanly, got ${exitCode}: ${secondOut}`);
  assert.match(secondOut, /MedCore تعمل بالفعل/);

  // Verify 5MB auto-rotating error logger rotates cleanly when maxBytes is exceeded
  const tmpLogDir = fs.mkdtempSync(path.join(os.tmpdir(), 'medcore-log-test-'));
  t.after(() => fs.rmSync(tmpLogDir, { recursive: true, force: true }));
  const logger = createRotatingErrorLogger({ logsDir: tmpLogDir, maxBytes: 512 });
  for (let i = 0; i < 6; i += 1) {
    logger.logServerError('unitTestFault', new Error(`Simulated isolated error #${i} ${'X'.repeat(120)}`));
  }
  assert.ok(fs.existsSync(logger.logFilePath));
  assert.ok(fs.existsSync(`${logger.logFilePath}.1`), 'Expected rotated backup log server-errors.log.1');
});

test('Smart Image-Only Pruning deletes raw local + Orthanc images ONLY while preserving reports, PDFs, patients, and finances', { timeout: 90000 }, async (t) => {
  const deletedOrthancIds = [];
  const mockOrthanc = http.createServer((req, res) => {
    if (req.method === 'DELETE' && req.url.startsWith('/studies/')) {
      deletedOrthancIds.push(decodeURIComponent(req.url.slice('/studies/'.length)));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === 'GET' && req.url === '/system') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ Version: '1.12.0' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => mockOrthanc.listen(0, '127.0.0.1', resolve));
  const orthancPort = mockOrthanc.address().port;
  t.after(() => new Promise((resolve) => mockOrthanc.close(resolve)));

  const env = await startTestServer(t, {
    ORTHANC_URL: `http://127.0.0.1:${orthancPort}`
  });

  const adminCookie = await env.login('admin', 'testadmin');

  // Configure Smart Image-Only Pruning settings
  const saveCfg = await env.call('/api/admin/storage-pruning/settings', {
    cookie: adminCookie,
    method: 'PUT',
    body: {
      auto_prune_images: true,
      min_free_disk_gb: 15,
      prune_min_age_days: 180
    }
  });
  assert.equal(saveCfg.data.auto_prune_images, true);
  assert.equal(saveCfg.data.min_free_disk_gb, 15);
  assert.equal(saveCfg.data.prune_min_age_days, 180);

  // Create a study with financial payment
  const created = await env.call('/api/studies', {
    cookie: adminCookie,
    method: 'POST',
    expected: 201,
    body: {
      full_name: 'مريض اختبار الأرشفة الذكية',
      age: 48,
      gender: 'ذكر',
      phone: '01098765432',
      modality: 'CT',
      study_name: 'CT Chest High Resolution',
      price: 850,
      paid_amount: 850,
      payment_method: 'Cash'
    }
  });
  const studyId = created.data.id;

  // Upload both a raw PNG image AND an attached PDF document to the study folder
  const form = new FormData();
  form.append('images', new Blob([TINY_PNG_BUFFER], { type: 'image/png' }), 'slice-01.png');
  form.append('images', new Blob([MINIMAL_PDF_BUFFER], { type: 'application/pdf' }), 'prior-referral.pdf');
  const uploadRes = await fetch(`${env.base}/api/studies/${studyId}/images`, {
    method: 'POST',
    headers: { cookie: adminCookie },
    body: form
  });
  assert.equal(uploadRes.status, 201);
  const uploadedData = await uploadRes.json();
  assert.equal(uploadedData.images.length, 1);
  assert.equal(uploadedData.documents.length, 1);

  // Finalize & approve the written medical report (generates immutable approved PDF)
  const reportHtml = '<h3>FINDINGS</h3><p>Clear bilateral lung fields with preserved vascularity.</p><h3>IMPRESSION</h3><p><b>Normal HRCT Chest.</b></p>';
  const approved = await env.call(`/api/studies/${studyId}/report`, {
    cookie: adminCookie,
    method: 'PUT',
    body: {
      report_text: reportHtml,
      status: 'completed'
    }
  });
  assert.equal(approved.data.status, 'completed');

  // Backdate study created_at to 210 days ago and attach an Orthanc study ID
  await env.run(
    `UPDATE studies
     SET created_at = datetime('now', '-210 days'),
         orthanc_study_id = 'orthanc-study-abc123'
     WHERE id = ?`,
    [studyId]
  );

  // 1. When simulated free disk is 25 GB (>= 15 GB threshold) and respect_threshold=true, nothing is deleted
  const skippedRun = await env.call('/api/admin/storage-pruning/run', {
    cookie: adminCookie,
    method: 'POST',
    body: {
      manual: false,
      respect_threshold: true,
      simulated_free_gb: 25
    }
  });
  assert.equal(skippedRun.data.skipped, true);
  assert.equal(skippedRun.data.pruned_count, 0);

  // 2. When free disk drops below threshold (8 GB < 15 GB), raw images + Orthanc study are pruned!
  const activeRun = await env.call('/api/admin/storage-pruning/run', {
    cookie: adminCookie,
    method: 'POST',
    body: {
      manual: false,
      respect_threshold: true,
      simulated_free_gb: 8
    }
  });
  assert.equal(activeRun.data.skipped, false);
  assert.equal(activeRun.data.pruned_count, 1);
  assert.deepEqual(activeRun.data.pruned_study_ids, [studyId]);
  assert.deepEqual(deletedOrthancIds, ['orthanc-study-abc123']);

  // 3. Verify raw images are gone & images_purged = true + reassuring Arabic message is returned
  const afterImages = await env.call(`/api/studies/${studyId}/images`, { cookie: adminCookie });
  assert.equal(afterImages.data.image_count, 0);
  assert.equal(afterImages.data.images_purged, true);
  assert.equal(
    afterImages.data.images_purged_notice_ar,
    'ملف المريض والتقرير الطبي مكتملان، وتمت أرشفة الصور الخام تلقائياً لتوفير المساحة'
  );
  // Attached PDF document MUST still exist untouched!
  assert.equal(afterImages.data.document_count, 1);

  // 4. Verify written report, approved PDF, patient record, and financial ledger are 100% untouched!
  const studiesList = await env.call('/api/studies', { cookie: adminCookie });
  const studyAfter = studiesList.data.find((s) => s.id === studyId);
  assert.ok(studyAfter);
  assert.equal(studyAfter.images_purged, true);
  assert.match(studyAfter.report_text, /Normal HRCT Chest/);
  assert.equal(studyAfter.paid_amount, 850);

  const compPdfRes = await fetch(`${env.base}/api/studies/${studyId}/comprehensive-pdf`, {
    headers: { cookie: adminCookie }
  });
  assert.equal(compPdfRes.status, 200);
  const pdfBuf = Buffer.from(await compPdfRes.arrayBuffer());
  assert.ok(pdfBuf.subarray(0, 5).toString('ascii') === '%PDF-', 'Approved PDF must remain intact after image pruning');

  const ledgerRows = await env.all('SELECT amount FROM payments_ledger WHERE study_id = ?', [studyId]);
  const ledgerTotal = ledgerRows.reduce((acc, r) => acc + Number(r.amount || 0), 0);
  assert.equal(ledgerTotal, 850, 'Financial ledger records must remain 100% untouched');
});

test('Time-bound licenses, 15-day Admin-only reminder, immediate expiry lock, read-only archive, and Anti-Clock-Rollback', { timeout: 90000 }, async (t) => {
  const keys = makeEd25519KeyPair();
  const baseNowMs = Date.UTC(2026, 11, 6, 12, 0, 0); // 2026-12-06

  // Unit verification of exact duration_days (30d), 15-day warning, immediate expiry lock, and Anti-Clock-Rollback
  const key30d = licensing.signLicensePayload(
    {
      hardware_id: 'MK-ABCD-1111-2222',
      facility_mode: 'clinic',
      facility_name: 'عيادة النخبة التخصصية',
      issued_at: '2026-12-06',
      duration_days: 30
    },
    keys.privateKey
  );

  // Day 20 (10 days remaining <= 15 days): active + renewal_warning: true
  const day20Ms = baseNowMs + 20 * 86400000;
  const warningState = licensing.resolveLicenseState({
    licenseKey: key30d,
    hardwareId: 'MK-ABCD-1111-2222',
    publicKeyPem: keys.publicKey,
    nowMs: day20Ms
  });
  assert.equal(warningState.is_active, true);
  assert.equal(warningState.status, 'licensed');
  assert.equal(warningState.renewal_warning, true);
  assert.ok(warningState.days_remaining <= 15 && warningState.days_remaining > 0);

  // Verify UI: 15-day warning shows calm banner ONLY in Admin, NEVER in Reception or Doctor portals
  const dom = new JSDOM('<!DOCTYPE html><html dir="rtl"><body><header></header><main></main></body></html>', {
    url: 'http://localhost:3000/',
    runScripts: 'outside-only'
  });
  const facilityModeScript = fs.readFileSync(path.join(ROOT_DIR, 'public/facility-mode.js'), 'utf8');
  dom.window.eval(facilityModeScript);
  const fm = dom.window.RISFacilityMode;
  const uiSettings = {
    facility_mode: 'clinic',
    license_active: true,
    license_expires_at: warningState.expires_at,
    license_days_remaining: warningState.days_remaining,
    license_renewal_warning: true,
    license_in_grace_period: false
  };
  fm.applyReceptionModeUI(dom.window.document, uiSettings);
  assert.equal(dom.window.document.getElementById('adminRenewalNoticeBanner'), null);
  fm.applyDoctorModeUI(dom.window.document, uiSettings);
  assert.equal(dom.window.document.getElementById('adminRenewalNoticeBanner'), null);
  fm.applyAdminModeUI(dom.window.document, uiSettings);
  const adminBanner = dom.window.document.getElementById('adminRenewalNoticeBanner');
  assert.ok(adminBanner && !adminBanner.classList.contains('hidden'));
  assert.match(adminBanner.textContent, /تذكير هادئ للإدارة/);
  dom.window.close();

  // Expired subscriptions lock immediately; read-only access remains separate from operational validity.
  const graceMs = Date.UTC(2027, 0, 9, 12, 0, 0); // after the 2027-01-05 expiry
  const graceState = licensing.resolveLicenseState({
    licenseKey: key30d,
    hardwareId: 'MK-ABCD-1111-2222',
    publicKeyPem: keys.publicKey,
    nowMs: graceMs
  });
  assert.equal(graceState.is_active, false);
  assert.equal(graceState.status, 'expired');
  assert.equal(graceState.in_grace_period, false);

  // Further beyond expiry remains locked and preserves the signed mode for archive access
  const expiredPostGraceMs = Date.UTC(2027, 0, 15, 12, 0, 0);
  const postGraceState = licensing.resolveLicenseState({
    licenseKey: key30d,
    hardwareId: 'MK-ABCD-1111-2222',
    publicKeyPem: keys.publicKey,
    nowMs: expiredPostGraceMs
  });
  assert.equal(postGraceState.is_active, false);
  assert.equal(postGraceState.status, 'expired');
  assert.equal(postGraceState.facility_mode, 'clinic');

  // Anti-Clock-Rollback: rolling system clock backward behind lastActivityMs rejects validation immediately!
  const rolledBackState = licensing.resolveLicenseState({
    licenseKey: key30d,
    hardwareId: 'MK-ABCD-1111-2222',
    publicKeyPem: keys.publicKey,
    nowMs: Date.UTC(2026, 11, 10, 10, 0, 0),
    lastActivityMs: Date.UTC(2026, 11, 15, 10, 0, 0) // 5 days ahead of rolled-back clock
  });
  assert.equal(rolledBackState.is_active, false);
  assert.equal(rolledBackState.status, 'clock_rollback');
  assert.equal(rolledBackState.code, 'LICENSE_CLOCK_ROLLBACK');
  assert.equal(rolledBackState.clock_rollback, true);

  // End-to-end live server check: Anti-Clock-Rollback & Post-Grace Read-Only Patient Archive.
  // The simulated clock is pinned to "now" (not a hard-coded calendar date): the
  // licence table also records real-clock activity, so a fixed future-free date
  // makes the suite fail the moment that date becomes "the past".
  const liveNow = new Date();
  const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);
  const liveIssued = isoDay(liveNow.getTime() - 24 * 3600 * 1000);
  const liveExpiry = isoDay(liveNow.getTime() + 30 * 24 * 3600 * 1000);
  const futureActivity = new Date(liveNow.getTime() + 8 * 24 * 3600 * 1000).toISOString();
  const env = await startTestServer(t, {
    RIS_LICENSE_PUBLIC_KEY: keys.publicKey,
    RIS_TRIAL_DAYS: '0',
    RIS_TRIAL_MAX_STUDIES: '0',
    RIS_SYSTEM_CLOCK_NOW_ISO: liveNow.toISOString()
  });
  const adminCookie = await env.login('admin', 'testadmin');
  const statusRes = await env.call('/api/license/status', { cookie: adminCookie });
  const hwId = statusRes.data.hardware_id;

  const liveKey = licensing.signLicensePayload(
    {
      hardware_id: hwId,
      facility_mode: 'radiology',
      facility_name: 'مركز الشفاء للأشعة',
      issued_at: liveIssued,
      expires_at: liveExpiry
    },
    keys.privateKey
  );

  await env.call('/api/license/activate', {
    cookie: adminCookie,
    method: 'POST',
    body: { license_key: liveKey }
  });

  // Register a patient while license is valid
  const createdStudy = await env.call('/api/studies', {
    cookie: adminCookie,
    method: 'POST',
    expected: 201,
    body: {
      full_name: 'مريض الأرشيف الدائم',
      age: 55,
      gender: 'ذكر',
      modality: 'X-Ray',
      study_name: 'Chest PA',
      price: 300,
      paid_amount: 300
    }
  });
  assert.equal(createdStudy.data.full_name, 'مريض الأرشيف الدائم');

  // Simulate future activity (the Windows clock was later rolled backward).
  await env.run(`UPDATE system_license SET last_activity_at = '${futureActivity}' WHERE id = 1`);

  const rollbackStatus = await env.call('/api/license/status', { cookie: adminCookie });
  assert.equal(rollbackStatus.data.is_active, false);
  assert.equal(rollbackStatus.data.code, 'LICENSE_CLOCK_ROLLBACK');

  // New study creation is blocked during clock rollback
  const blockedCreate = await env.call('/api/studies', {
    cookie: adminCookie,
    method: 'POST',
    expected: 423,
    body: {
      full_name: 'حالة مرفوضة بسبب تلاعب الساعة',
      age: 30,
      gender: 'أنثى',
      modality: 'X-Ray',
      study_name: 'Hand X-Ray',
      price: 200,
      paid_amount: 200
    }
  });
  assert.equal(blockedCreate.data.code, 'LICENSE_REQUIRED');

  // Historical patient archive & studies remain 100% readable!
  const archiveStudies = await env.call('/api/studies', { cookie: adminCookie });
  assert.equal(archiveStudies.data.length, 1);
  assert.equal(archiveStudies.data[0].full_name, 'مريض الأرشيف الدائم');
});

test('MK License Dashboard (vendor-portal) manages customers, Renewal Radar, WhatsApp links, renewals, and niche upgrades', { timeout: 60000 }, async (t) => {
  const devKeys = makeEd25519KeyPair();
  const tmpStudioDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mk-studio-test-'));
  t.after(() => fs.rmSync(tmpStudioDir, { recursive: true, force: true }));

  const fixedNowMs = Date.UTC(2026, 11, 6, 12, 0, 0);
  const studioApp = createVendorPortalApp({
    customersFilePath: path.join(tmpStudioDir, 'customers.json'),
    keysDir: path.join(tmpStudioDir, 'keys'),
    privateKeyPem: devKeys.privateKey,
    clientPublicKeyPem: devKeys.publicKey.replace(/\n/g, '\r\n'),
    getNowMs: () => fixedNowMs
  });

  const studioServer = studioApp.listen(0, '127.0.0.1');
  await new Promise((resolve) => studioServer.once('listening', resolve));
  const studioBase = `http://127.0.0.1:${studioServer.address().port}`;
  t.after(() => new Promise((resolve) => studioServer.close(resolve)));

  // Spin up a client MedCore server using devKeys.publicKey to prove Studio-generated keys activate it!
  const clientEnv = await startTestServer(t, {
    RIS_LICENSE_PUBLIC_KEY: devKeys.publicKey
  });
  const adminCookie = await clientEnv.login('admin', 'testadmin');
  const clientLic = await clientEnv.call('/api/license/status', { cookie: adminCookie });
  const clientHwId = clientLic.data.hardware_id;

  // 1. Create a customer with 30-day plan via MK License Dashboard
  const createRes = await fetch(`${studioBase}/api/customers`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      facility_name: 'معمل الدقة للتحاليل الطبية',
      doctor_name: 'د. سارة نبيل',
      governorate: 'الجيزة',
      whatsapp_phone: '01012345678',
      hardware_id: clientHwId,
      facility_mode: 'lab',
      plan_type: '30d'
    })
  });
  assert.equal(createRes.status, 201);
  const created = await createRes.json();
  assert.equal(created.ok, true);
  assert.equal(created.customer.features.length, 0);
  assert.match(created.license_key, /^MRIS1\./);
  const dashboardPayload = JSON.parse(Buffer.from(created.license_key.split('.')[1], 'base64url').toString('utf8'));
  assert.equal(dashboardPayload.plan_type, '30d');
  assert.equal(dashboardPayload.facility_mode, 'lab');
  assert.equal(dashboardPayload.hardware_id, clientHwId);
  assert.equal(licensing.verifyLicenseKey(created.license_key, {
    expectedHardwareId: clientHwId, publicKeyPem: devKeys.publicKey, nowMs: fixedNowMs
  }).valid, true, 'Dashboard token signature and exact client key are compatible');
  assert.equal(normalizeEgyptWhatsAppPhone('01012345678'), '201012345678');
  assert.match(created.whatsapp_url, /^https:\/\/wa\.me\/201012345678\?text=/);

  // Activate the key on the live client MedCore server!
  const activatedLab = await clientEnv.call('/api/license/activate', {
    cookie: adminCookie,
    method: 'POST',
    body: { license_key: created.license_key }
  });
  assert.equal(activatedLab.data.license.facility_mode, 'lab');
  assert.equal(activatedLab.data.license.is_active, true);

  // 2. Test Renewal Radar badges (expiring within 15 days vs expired vs lifetime)
  const soonRadar = evaluateRenewalRadar({ expires_at: '2026-12-15' }, fixedNowMs);
  assert.equal(soonRadar.radar_status, 'expiring_soon');
  assert.equal(soonRadar.badge_color, 'amber');

  const expiredRadar = evaluateRenewalRadar({ expires_at: '2026-11-25' }, fixedNowMs);
  assert.equal(expiredRadar.radar_status, 'expired');
  assert.equal(expiredRadar.badge_color, 'rose');

  // 3. One-click niche upgrade to Polyclinic + Lifetime renewal!
  const upgradeRes = await fetch(`${studioBase}/api/customers/${created.customer.id}/issue-key`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      facility_mode: 'polyclinic',
      plan_type: 'lifetime'
    })
  });
  assert.equal(upgradeRes.status, 200);
  const upgraded = await upgradeRes.json();
  assert.equal(upgraded.customer.facility_mode, 'polyclinic');
  assert.equal(upgraded.customer.expires_at, 'lifetime');

  const activatedPoly = await clientEnv.call('/api/license/activate', {
    cookie: adminCookie,
    method: 'POST',
    body: { license_key: upgraded.license_key }
  });
  assert.equal(activatedPoly.data.license.facility_mode, 'polyclinic');
  assert.equal(activatedPoly.data.license.is_lifetime, true);

  // A Dashboard signing key that does not match MedCore's trusted public key
  // must fail closed rather than issue a token that clients will reject.
  const otherKeys = makeEd25519KeyPair();
  const syncedLicensingFile = path.join(tmpStudioDir, 'synced-licensing.js');
  fs.copyFileSync(path.join(ROOT_DIR, 'lib/licensing.js'), syncedLicensingFile);
  const mismatchApp = createVendorPortalApp({
    customersFilePath: path.join(tmpStudioDir, 'mismatch-customers.json'),
    keysDir: path.join(tmpStudioDir, 'mismatch-keys'),
    licensingFilePath: syncedLicensingFile,
    privateKeyPem: devKeys.privateKey,
    clientPublicKeyPem: otherKeys.publicKey,
    getNowMs: () => fixedNowMs
  });
  const mismatchServer = mismatchApp.listen(0, '127.0.0.1');
  await new Promise((resolve) => mismatchServer.once('listening', resolve));
  t.after(() => new Promise((resolve) => mismatchServer.close(resolve)));
  const mismatchSummary = await (await fetch(`http://127.0.0.1:${mismatchServer.address().port}/api/studio/summary`)).json();
  assert.equal(mismatchSummary.keypair.matches_client_public_key, false);
  const refusedIssue = await fetch(`http://127.0.0.1:${mismatchServer.address().port}/api/customers`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ facility_name: 'مركز لا يجب إصدار مفتاح له', hardware_id: clientHwId, facility_mode: 'lab', plan_type: '30d' })
  });
  assert.equal(refusedIssue.status, 503);
  assert.equal((await refusedIssue.json()).code, 'LICENSE_SIGNING_KEY_MISMATCH');

  const synced = await fetch(`http://127.0.0.1:${mismatchServer.address().port}/api/keypair/sync-public-key`, { method: 'POST' });
  assert.equal(synced.status, 200);
  const syncResult = await synced.json();
  assert.match(syncResult.message, /لم يتغير مفتاح التوقيع الخاص/);
  assert.equal((await (await fetch(`http://127.0.0.1:${mismatchServer.address().port}/api/studio/summary`)).json()).keypair.matches_client_public_key, true,
    'sync refreshes the in-process comparison key immediately');
  const afterSync = await fetch(`http://127.0.0.1:${mismatchServer.address().port}/api/customers`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ facility_name: 'مركز بعد المزامنة', hardware_id: clientHwId, facility_mode: 'lab', plan_type: '30d' })
  });
  assert.equal(afterSync.status, 201);
  const afterSyncBody = await afterSync.json();
  assert.equal(licensing.verifyLicenseKey(afterSyncBody.license_key, {
    expectedHardwareId: clientHwId, publicKeyPem: devKeys.publicKey, nowMs: fixedNowMs
  }).valid, true, 'sync updates the public-key trust anchor but does not replace the signing private key');
  assert.equal(licensing.verifyLicenseKey(afterSyncBody.license_key, {
    expectedHardwareId: clientHwId, publicKeyPem: otherKeys.publicKey, nowMs: fixedNowMs
  }).valid, false);
});

test('Pre-printed Letterhead hides header/footer and applies exact custom millimeter margins in HTML & PDF', async () => {
  const commonSource = fs.readFileSync(path.join(ROOT_DIR, 'public/common.js'), 'utf8');
  const dom = new JSDOM('<!DOCTYPE html><html dir="rtl"><body><header><a href="index.html">brand</a></header></body></html>', {
    url: 'http://localhost:3000/',
    runScripts: 'outside-only'
  });
  dom.window.fetch = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => 'application/json' },
    json: async () => ({ center_name_ar: '', print_mode: 'digital_letterhead' })
  });
  dom.window.eval(commonSource);
  const RIS = dom.window.RIS;

  // Default branding falls back to MedCore + Powered by MK footer
  RIS.applyNavbarBranding({ center_name_ar: '' });
  assert.equal(dom.window.document.querySelector('header a').textContent, 'MedCore');
  assert.match(dom.window.document.getElementById('medcorePoweredFooter').textContent, /Powered by MK/);

  const sampleStudy = {
    full_name: 'مريض تجربة الورق المطبوع',
    age: 36,
    gender: 'ذكر',
    accession_number: 'ACC-9001',
    modality: 'US',
    study_name: 'Abdominal Ultrasound',
    report_text: '<p>Normal hepatobiliary sonography.</p>'
  };

  const preprintedHtml = RIS.buildA4ReportHtml(
    sampleStudy,
    'د. طارق منصور',
    {
      center_name_ar: 'مركز النيل للأشعة',
      print_mode: 'preprinted_paper',
      top_margin_mm: 58,
      bottom_margin_mm: 34,
      social_qr_mode: 'disabled'
    },
    { showMarginGuides: true }
  );

  assert.match(preprintedHtml, /is-preprinted-paper/);
  assert.match(preprintedHtml, /padding:\s*58mm 15mm 34mm 15mm/);
  assert.match(preprintedHtml, /الهامش العلوي: 58 mm/);
  assert.doesNotMatch(preprintedHtml, /alamal-header/);
  assert.doesNotMatch(preprintedHtml, /alamal-watermark/);
  assert.doesNotMatch(preprintedHtml, /alamal-footer/);
  dom.window.close();

  // Verify server-side PDF letterhead layout (`createPdfLetterhead`) honors preprinted margins up to 120mm
  const mockDoc = {
    page: { width: 595.28, height: 841.89 },
    fontSize() { return this; },
    fillColor() { return this; },
    strokeColor() { return this; },
    lineWidth() { return this; },
    moveTo() { return this; },
    lineTo() { return this; },
    stroke() { return this; },
    rect() { return this; },
    fillAndStroke() { return this; }
  };
  const pdfLayout = await createPdfLetterhead(
    mockDoc,
    sampleStudy,
    {
      print_mode: 'preprinted_paper',
      top_margin_mm: 95,
      bottom_margin_mm: 40,
      social_qr_mode: 'disabled'
    },
    {},
    {
      text: () => {},
      height: () => 10
    }
  );
  const minTopPt = (95 * 72) / 25.4;
  const expectedBottomPt = 841.89 - ((40 * 72) / 25.4);
  assert.ok(pdfLayout.bodyTop > minTopPt, `Expected bodyTop (${pdfLayout.bodyTop}) > 95mm (${minTopPt})`);
  assert.ok(Math.abs(pdfLayout.bodyBottom - expectedBottomPt) < 0.5);
});

test('MedCore commercial packaging stages clean bundle, enforces %PROGRAMDATA%\\MedCore, excludes vendor-portal & private keys, and validates Inno Setup script', () => {
  // 1. Verify %PROGRAMDATA%\MedCore resolution when running as packaged executable
  const winPaths = resolveRuntimePaths({
    isPackaged: true,
    platform: 'win32',
    env: { PROGRAMDATA: 'C:\\ProgramData' }
  });
  assert.equal(winPaths.managedDataMode, true);
  assert.match(winPaths.dataRoot, /ProgramData[\\/]MedCore$/);
  assert.match(winPaths.dbPath, /MedCore[\\/]data[\\/]radiology\.db$/);
  assert.match(winPaths.logsDir, /MedCore[\\/]logs$/);

  // 2. Stage clean client bundle into a temporary directory and run strict security audit
  const tmpDist = fs.mkdtempSync(path.join(os.tmpdir(), 'medcore-stage-test-'));
  try {
    const stageDir = path.join(tmpDist, 'stage');
    const releaseDir = path.join(tmpDist, 'release');
    const result = stageCleanClientBundle({ stageDir, releaseDir });
    assert.equal(result.ok, true);
    assert.ok(result.auditedFiles > 10);
    assert.equal(fs.existsSync(path.join(stageDir, 'vendor-portal')), false);
    assert.equal(fs.existsSync(path.join(stageDir, 'tests')), false);
    assert.equal(fs.existsSync(path.join(stageDir, 'scripts', 'run-local-dev.js')), false,
      'the local development launcher must never enter the commercial bundle');

    // Prove auditStagedClientTree rejects planted private keys or vendor-portal files
    const leakedDir = path.join(stageDir, 'vendor-portal');
    fs.mkdirSync(leakedDir, { recursive: true });
    fs.writeFileSync(path.join(leakedDir, 'customers.json'), '[]', 'utf8');
    assert.throws(() => auditStagedClientTree(stageDir), /Forbidden developer\/secret file/);
    fs.rmSync(leakedDir, { recursive: true, force: true });

    const leakedPem = path.join(stageDir, 'lib', 'ed25519-private.pem');
    fs.writeFileSync(leakedPem, '-----BEGIN PRIVATE KEY-----\nSECRET\n-----END PRIVATE KEY-----', 'utf8');
    assert.throws(() => auditStagedClientTree(stageDir), /Security Audit Failed/);
  } finally {
    fs.rmSync(tmpDist, { recursive: true, force: true });
  }

  // 3. Validate Inno Setup installer (`installer/medcore-setup.iss`) requirements
  const issContent = fs.readFileSync(path.join(ROOT_DIR, 'installer', 'medcore-setup.iss'), 'utf8');
  assert.match(issContent, /OutputBaseFilename=MK-MedCore-Server-Setup/);
  assert.doesNotMatch(issContent, /MEDCORE_DEV_LICENSE_BYPASS/);
  assert.match(issContent, /\{commonappdata\}\\MedCore/);
  assert.match(issContent, /sc\.exe.*create \{#MyServiceName\}.*start= auto/);
  assert.match(issContent, /sc\.exe.*failure \{#MyServiceName\}.*restart\/5000/);
  assert.doesNotMatch(issContent, /netsh\.exe.*advfirewall firewall add rule/);
  assert.match(issContent, /netsh\.exe.*advfirewall firewall delete rule/);
  assert.match(issContent, /\{commondesktop\}\\\{#MyAppName\}/);
  assert.match(issContent, /\[UninstallRun\]/);
});
