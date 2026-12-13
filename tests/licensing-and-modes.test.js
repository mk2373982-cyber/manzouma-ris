'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const pdfjsLib = require('pdfjs-dist/legacy/build/pdf.mjs');

const licensing = require('../lib/licensing');
const { startTestServer } = require('./helpers/server');
const { runPageScripts } = require('./helpers/page');
const fetch = require('./helpers/fetch');

const ROOT_DIR = path.resolve(__dirname, '..');

function makeEd25519KeyPair() {
  return crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
}

async function extractPdfText(pdfBytes) {
  const doc = await pdfjsLib.getDocument({
    data: new Uint8Array(pdfBytes),
    disableWorker: true,
    useSystemFonts: false
  }).promise;
  try {
    const pages = [];
    for (let i = 1; i <= doc.numPages; i += 1) {
      const page = await doc.getPage(i);
      const tc = await page.getTextContent();
      pages.push(tc.items.map((it) => it.str).join(' '));
    }
    return { numPages: doc.numPages, text: pages.join('\n') };
  } finally {
    await doc.destroy();
  }
}

test('licensing architecture keeps private keys out of server code and gitignore protects CLI', () => {
  const licensingSource = fs.readFileSync(path.join(ROOT_DIR, 'lib/licensing.js'), 'utf8');
  assert.match(licensingSource, /-----BEGIN PUBLIC KEY-----/);
  assert.doesNotMatch(licensingSource, /BEGIN PRIVATE KEY/);

  const gitignore = fs.readFileSync(path.join(ROOT_DIR, '.gitignore'), 'utf8');
  assert.match(gitignore, /^scripts\/generate-license\.js$/m);

  const hwA = licensing.computeHardwareId({
    motherboardUuid: 'UUID-BOARD-1111',
    processorId: 'CPU-INTEL-9999',
    hostname: 'clinic-server-01'
  });
  const hwA2 = licensing.computeHardwareId({
    motherboardUuid: 'UUID-BOARD-1111',
    processorId: 'CPU-INTEL-9999',
    hostname: 'clinic-server-01'
  });
  const hwB = licensing.computeHardwareId({
    motherboardUuid: 'UUID-BOARD-2222',
    processorId: 'CPU-INTEL-9999',
    hostname: 'clinic-server-01'
  });

  assert.match(hwA, /^MK-[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{4}$/);
  assert.equal(hwA, hwA2, 'Hardware ID must be deterministic for identical machine identity');
  assert.notEqual(hwA, hwB, 'Hardware ID must change when hardware probe differs');
});

test('Ed25519 license verifier rejects forgery, payload tampering, wrong hardware_id, and expired keys', () => {
  const devKeys = makeEd25519KeyPair();
  const attackerKeys = makeEd25519KeyPair();
  const serverHwId = 'MK-1A2B-3C4D-5E6F';

  const validKey = licensing.signLicensePayload(
    {
      hardware_id: serverHwId,
      facility_name: 'معمل النخبة للتحاليل',
      facility_mode: 'lab',
      expires_at: '2028-12-31'
    },
    devKeys.privateKey
  );

  const ok = licensing.verifyLicenseKey(validKey, {
    expectedHardwareId: serverHwId,
    publicKeyPem: devKeys.publicKey,
    nowMs: Date.parse('2026-12-06T00:00:00Z')
  });
  assert.equal(ok.valid, true);
  assert.equal(ok.facility_mode, 'lab');
  assert.equal(ok.facility_name, 'معمل النخبة للتحاليل');

  // 1. Forged signature signed by attacker private key
  const forgedKey = licensing.signLicensePayload(
    {
      hardware_id: serverHwId,
      facility_name: 'مركز مزيف',
      facility_mode: 'polyclinic',
      expires_at: 'lifetime'
    },
    attackerKeys.privateKey
  );
  const forgedRes = licensing.verifyLicenseKey(forgedKey, {
    expectedHardwareId: serverHwId,
    publicKeyPem: devKeys.publicKey
  });
  assert.equal(forgedRes.valid, false);
  assert.equal(forgedRes.code, 'LICENSE_INVALID_SIGNATURE');

  // 2. Payload tampering (swapping lab -> polyclinic while keeping original signature)
  const parts = validKey.split('.');
  const decodedPayload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  decodedPayload.facility_mode = 'polyclinic';
  const tamperedPayloadB64 = Buffer.from(JSON.stringify(decodedPayload), 'utf8').toString('base64url');
  const tamperedKey = `${parts[0]}.${tamperedPayloadB64}.${parts[2]}`;
  const tamperedRes = licensing.verifyLicenseKey(tamperedKey, {
    expectedHardwareId: serverHwId,
    publicKeyPem: devKeys.publicKey
  });
  assert.equal(tamperedRes.valid, false);
  assert.equal(tamperedRes.code, 'LICENSE_INVALID_SIGNATURE');

  // 3. Hardware mismatch (valid developer signature, but issued for another PC)
  const otherMachineRes = licensing.verifyLicenseKey(validKey, {
    expectedHardwareId: 'MK-FFFF-0000-AAAA',
    publicKeyPem: devKeys.publicKey,
    nowMs: Date.parse('2026-12-06T00:00:00Z')
  });
  assert.equal(otherMachineRes.valid, false);
  assert.equal(otherMachineRes.code, 'LICENSE_HARDWARE_MISMATCH');

  // 4. Expired key
  const expiredRes = licensing.verifyLicenseKey(validKey, {
    expectedHardwareId: serverHwId,
    publicKeyPem: devKeys.publicKey,
    nowMs: Date.parse('2029-01-02T00:00:00Z')
  });
  assert.equal(expiredRes.valid, false);
  assert.equal(expiredRes.code, 'LICENSE_EXPIRED');
});

test('fresh installs are locked; all existing plans and facility modes verify offline', () => {
  const keys = makeEd25519KeyPair();
  const hardwareId = 'MK-1234-ABCD-9876';
  const initial = licensing.resolveLicenseState({ hardwareId, nowMs: Date.parse('2026-12-10T12:00:00Z') });
  assert.equal(initial.status, 'missing');
  assert.equal(initial.is_active, false);
  assert.equal(initial.facility_mode, null);

  for (const [plan, days] of [['14d', 14], ['30d', 30], ['365d', 365], ['lifetime', null]]) {
    const key = licensing.signLicensePayload({
      hardware_id: hardwareId,
      facility_name: 'منشأة اختبار',
      facility_mode: 'polyclinic',
      issued_at: '2026-12-10T12:00:00.000Z',
      plan_type: plan,
      ...(days === null ? { expires_at: 'lifetime' } : { duration_days: days })
    }, keys.privateKey);
    const result = licensing.verifyLicenseKey(key, {
      expectedHardwareId: hardwareId,
      publicKeyPem: keys.publicKey,
      nowMs: Date.parse('2026-12-10T12:00:00Z')
    });
    assert.equal(result.valid, true, plan);
    assert.equal(result.plan_type, plan);
    assert.equal(result.is_lifetime, plan === 'lifetime');
    if (days !== null) assert.equal(result.days_remaining, days);
    const resolved = licensing.resolveLicenseState({
      hardwareId, licenseKey: key, nowMs: Date.parse('2026-12-10T12:00:00Z'), publicKeyPem: keys.publicKey
    });
    assert.equal(resolved.facility_mode, 'polyclinic');
    assert.equal(resolved.is_active, true);
  }

  for (const mode of licensing.ALLOWED_FACILITY_MODES) {
    const key = licensing.signLicensePayload({
      hardware_id: hardwareId, facility_name: 'منشأة اختبار', facility_mode: mode, expires_at: 'lifetime'
    }, keys.privateKey);
    assert.equal(licensing.verifyLicenseKey(key, {
      expectedHardwareId: hardwareId, publicKeyPem: keys.publicKey
    }).facility_mode, mode);
  }
  const expiredKey = licensing.signLicensePayload({
    hardware_id: hardwareId, facility_name: 'منشأة اختبار', facility_mode: 'clinic',
    expires_at: '2026-12-01', plan_type: '30d'
  }, keys.privateKey);
  const expired = licensing.resolveLicenseState({
    hardwareId, licenseKey: expiredKey, publicKeyPem: keys.publicKey,
    nowMs: Date.parse('2026-12-10T12:00:00Z')
  });
  assert.equal(expired.status, 'expired');
  assert.equal(expired.is_active, false, 'expiry must not retain an operational grace period');
  assert.equal(expired.facility_mode, 'clinic');
  assert.equal(licensing.hasLicensedFeature([], 'prior_studies_archive'), false);
});

test('activation screen logout uses the authenticated CSRF-protected logout endpoint', { timeout: 30000 }, async (t) => {
  const devKeys = makeEd25519KeyPair();
  const env = await startTestServer(t, { RIS_LICENSE_PUBLIC_KEY: devKeys.publicKey, disableTestLicense: true });
  const admin = await env.login('admin', 'testadmin');
  const me = (await env.call('/api/me', { cookie: admin })).data;
  const activationPage = await fetch(`${env.base}/activation.html`, { headers: { cookie: admin } });
  const html = await activationPage.text();
  assert.match(html, /fetch\('\/api\/logout'/);
  assert.match(html, /X-CSRF-Token/);

  await env.call('/api/logout', { cookie: admin, method: 'POST', expected: 403, headers: { origin: env.base, 'X-CSRF-Token': '' } });
  await env.call('/api/logout', {
    cookie: admin, method: 'POST', headers: { origin: env.base, 'X-CSRF-Token': me.csrf_token }
  });
  await env.call('/api/me', { cookie: admin, expected: 401 });
});

test('locked recovery permits administrator full restore only and leaves clinical writes locked', { timeout: 60000 }, async (t) => {
  const devKeys = makeEd25519KeyPair();
  const env = await startTestServer(t, { RIS_LICENSE_PUBLIC_KEY: devKeys.publicKey, disableTestLicense: true });
  let admin = await env.login('admin', 'testadmin');
  const before = (await env.call('/api/license/status', { cookie: admin })).data;
  const backupResponse = await fetch(`${env.base}/api/backup/full`, { headers: { cookie: admin } });
  assert.equal(backupResponse.status, 200);
  const archive = Buffer.from(await backupResponse.arrayBuffer());
  const csrf = (await env.call('/api/me', { cookie: admin })).data.csrf_token;

  await env.closeDatabase();
  const form = new FormData();
  form.append('backup', new Blob([archive], { type: 'application/zip' }), 'locked-recovery.zip');
  const restoreResponse = await fetch(`${env.base}/api/restore/full`, {
    method: 'POST', headers: { cookie: admin, 'X-CSRF-Token': csrf }, body: form
  });
  const restoreText = await restoreResponse.text();
  assert.equal(restoreResponse.status, 200, restoreText);
  assert.match(JSON.parse(restoreText).message, /تمت الاستعادة الشاملة/);

  // Restore revokes every previous session; re-authenticate and confirm no
  // activation was silently granted and patient/financial writes remain locked.
  admin = await env.login('admin', 'testadmin');
  const after = (await env.call('/api/license/status', { cookie: admin })).data;
  assert.equal(after.status, 'missing');
  assert.equal(after.hardware_id, before.hardware_id);
  const blocked = await env.call('/api/studies', {
    cookie: admin, method: 'POST', expected: 423,
    body: { full_name: 'يجب أن تبقى محظورة', modality: 'X-Ray', study_name: 'X-Ray', price: 1, paid_amount: 0 }
  });
  assert.equal(blocked.data.code, 'LICENSE_REQUIRED');
});

test('fresh installs require activation; signed licenses unlock APIs and cannot change facility mode', { timeout: 60000 }, async (t) => {
  const devKeys = makeEd25519KeyPair();
  const attackerKeys = makeEd25519KeyPair();
  const env = await startTestServer(t, {
    RIS_LICENSE_PUBLIC_KEY: devKeys.publicKey,
    disableTestLicense: true,
    NODE_ENV: 'production',
    MEDCORE_DEV_LICENSE_BYPASS: '1'
  });
  const admin = await env.login('admin', 'testadmin');
  const initial = (await env.call('/api/license/status', { cookie: admin })).data;
  assert.equal(initial.status, 'missing');
  assert.equal(initial.is_active, false);
  assert.equal(initial.facility_mode, null, 'fresh installs must not silently choose radiology');
  const activationPage = await fetch(`${env.base}/admin.html`, { headers: { cookie: admin } });
  assert.equal(activationPage.status, 200);
  const activationHtml = await activationPage.text();
  assert.match(activationHtml, /تفعيل المنظومة/);
  assert.match(activationHtml, /استعادة نسخة كاملة/);
  const csrfToken = (await env.call('/api/me', { cookie: admin })).data.csrf_token;
  const restoreHeaders = { cookie: admin, origin: env.base, 'X-CSRF-Token': csrfToken };
  const restoreWithoutArchive = await fetch(`${env.base}/api/restore/full`, { method: 'POST', headers: restoreHeaders });
  assert.equal(restoreWithoutArchive.status, 400, 'admin restore remains reachable while locked and validates uploaded archive');
  const unauthenticatedRestore = await fetch(`${env.base}/api/restore/full`, { method: 'POST', headers: { origin: env.base } });
  assert.equal(unauthenticatedRestore.status, 401, 'locked recovery still requires an administrator session');

  const deniedWrite = await env.call('/api/studies', {
    cookie: admin, method: 'POST', expected: 423,
    body: { full_name: 'يجب عدم التسجيل', modality: 'X-Ray', study_name: 'X-Ray', price: 10, paid_amount: 10 }
  });
  assert.equal(deniedWrite.data.code, 'LICENSE_REQUIRED');
  await env.call('/api/users', {
    cookie: admin, method: 'POST', expected: 423,
    body: { username: 'rec1', full_name: 'موظف الاستقبال', role: 'reception', password: 'testpass' }
  });

  const trialKey = licensing.signLicensePayload({
    hardware_id: initial.hardware_id,
    facility_name: 'مركز الاختبار',
    facility_mode: 'radiology',
    issued_at: new Date().toISOString(),
    duration_days: 14,
    plan_type: '14d'
  }, devKeys.privateKey);
  const activated = await env.call('/api/license/activate', {
    cookie: admin, method: 'POST', body: { license_key: trialKey }
  });
  assert.equal(activated.data.license.is_active, true);
  assert.equal(activated.data.license.license_type, '14d');
  assert.equal(activated.data.license.days_remaining, 14);

  const tamperMode = await env.call('/api/settings', {
    cookie: admin, method: 'POST', expected: 403,
    body: { facility_mode: 'polyclinic', center_name_ar: 'محاولة تلاعب' }
  });
  assert.equal(tamperMode.data.code, 'FACILITY_MODE_LOCKED');
  await env.run("UPDATE center_settings SET facility_type = 'polyclinic' WHERE id = 1");
  const settings = (await env.call('/api/settings')).data;
  assert.equal(settings.facility_mode, 'radiology');
  assert.equal(settings.facility_type, 'radiology');

  await env.call('/api/users', {
    cookie: admin, method: 'POST', expected: 201,
    body: { username: 'rec1', full_name: 'موظف الاستقبال', role: 'reception', password: 'testpass' }
  });
  const reception = await env.login('rec1', 'testpass');
  await env.call('/api/license/activate', {
    cookie: reception, method: 'POST', expected: 403, body: { license_key: trialKey }
  });

  const forged = licensing.signLicensePayload({
    hardware_id: initial.hardware_id, facility_name: 'مركز مزور', facility_mode: 'lab', expires_at: 'lifetime'
  }, attackerKeys.privateKey);
  const forgedResp = await env.call('/api/license/activate', {
    cookie: admin, method: 'POST', expected: 400, body: { license_key: forged }
  });
  assert.equal(forgedResp.data.code, 'LICENSE_INVALID_SIGNATURE');

  const wrongMachineKey = licensing.signLicensePayload({
    hardware_id: 'MK-AAAA-BBBB-CCCC', facility_name: 'منشأة أخرى', facility_mode: 'lab', expires_at: 'lifetime'
  }, devKeys.privateKey);
  const wrongMachineResp = await env.call('/api/license/activate', {
    cookie: admin, method: 'POST', expected: 400, body: { license_key: wrongMachineKey }
  });
  assert.equal(wrongMachineResp.data.code, 'LICENSE_HARDWARE_MISMATCH');
});

test('local development-license mode uses no commercial key and keeps auth, CSRF and add-on gates', { timeout: 60000 }, async (t) => {
  const env = await startTestServer(t, {
    disableTestLicense: true,
    NODE_ENV: 'development',
    MEDCORE_DEV_LICENSE_BYPASS: '1',
    MEDCORE_BIND_HOST: '127.0.0.1'
  });
  const admin = await env.login('admin', 'testadmin');
  const license = (await env.call('/api/license/status', { cookie: admin })).data;

  assert.equal(license.is_active, true);
  assert.equal(license.status, 'development');
  assert.equal(license.code, 'LICENSE_DEVELOPMENT_MODE');
  assert.equal(license.development_mode, true);
  assert.equal(license.facility_mode, 'radiology');
  assert.deepEqual(license.features, [], 'local mode does not grant paid add-ons');
  assert.match(license.message, /لا يمثل ترخيصاً تجارياً/);
  const storedLicense = await env.all('SELECT license_key FROM system_license WHERE id = 1');
  assert.equal(storedLicense[0].license_key, '', 'development mode must not write or fabricate a commercial key');

  const studyBody = {
    full_name: 'سجل تطوير محلي',
    modality: 'X-Ray',
    study_name: 'X-Ray',
    price: 10,
    paid_amount: 0
  };
  await env.call('/api/studies', { method: 'POST', expected: 401, body: studyBody });
  const invalidCsrf = await env.call('/api/studies', {
    cookie: admin,
    method: 'POST',
    expected: 403,
    headers: { 'X-CSRF-Token': '0'.repeat(64) },
    body: studyBody
  });
  assert.equal(invalidCsrf.data.code, 'CSRF_TOKEN');

  const me = (await env.call('/api/me', { cookie: admin })).data;
  const created = await env.call('/api/studies', {
    cookie: admin,
    method: 'POST',
    expected: 201,
    headers: { 'X-CSRF-Token': me.csrf_token },
    body: studyBody
  });
  assert.ok(created.data.id, 'an authenticated local test write should pass the license gate');
});

test('valid license activation dynamically switches Lab, Clinic (Rx PDF), and Polyclinic modes end-to-end', { timeout: 90000 }, async (t) => {
  const devKeys = makeEd25519KeyPair();
  const env = await startTestServer(t, {
    RIS_LICENSE_PUBLIC_KEY: devKeys.publicKey
  });

  const admin = await env.login('admin', 'testadmin');
  const hwid = (await env.call('/api/license/status', { cookie: admin })).data.hardware_id;
  const initialLicense = licensing.signLicensePayload({
    hardware_id: hwid,
    facility_name: 'مركز الاختبار',
    facility_mode: 'radiology',
    expires_at: 'lifetime',
    plan_type: 'lifetime'
  }, devKeys.privateKey);
  await env.call('/api/license/activate', {
    cookie: admin, method: 'POST', body: { license_key: initialLicense }
  });
  await env.call('/api/users', {
    cookie: admin,
    method: 'POST',
    expected: 201,
    body: { username: 'doc1', full_name: 'د. سارة المختبر والعيادة', role: 'doctor', password: 'testpass' }
  });
  const doctor = await env.login('doc1', 'testpass');
  const doctorId = (await env.all("SELECT id FROM users WHERE username='doc1'"))[0].id;

  // ── 1. Activate LAB Mode License ───────────────────────────────────────────
  const labKey = licensing.signLicensePayload(
    {
      hardware_id: hwid,
      facility_name: 'معمل الشفاء للتحاليل الطبية',
      facility_mode: 'lab',
      expires_at: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
    },
    devKeys.privateKey
  );
  const labActivation = await env.call('/api/license/activate', {
    cookie: admin,
    method: 'POST',
    body: { license_key: labKey }
  });
  assert.equal(labActivation.data.license.facility_mode, 'lab');
  assert.equal(labActivation.data.settings.facility_mode, 'lab');
  assert.equal(labActivation.data.license.licensed_facility_name, 'معمل الشفاء للتحاليل الطبية');

  // Radiology modality is blocked in lab mode
  const radBlocked = await env.call('/api/studies', {
    cookie: admin,
    method: 'POST',
    expected: 403,
    body: { full_name: 'مريض أشعة غير مسموح', modality: 'CT', study_name: 'CT Brain', price: 400, paid_amount: 400 }
  });
  assert.equal(radBlocked.data.code, 'MODALITY_NOT_LICENSED');

  // Register LAB case
  const labStudy = (await env.call('/api/studies', {
    cookie: admin,
    method: 'POST',
    expected: 201,
    body: {
      full_name: 'محمود عبد الله',
      age: 44,
      gender: 'ذكر',
      modality: 'LAB',
      study_name: 'Complete Blood Count (CBC)',
      price: 180,
      paid_amount: 180
    }
  })).data;

  // Word Companion is licensed in every facility mode — the lab study can mint a launch token
  const wordLaunch = await env.call(`/api/studies/${labStudy.id}/word-launch-token`, {
    cookie: doctor,
    method: 'POST',
    expected: 201,
    body: {}
  });
  assert.match(wordLaunch.data.token, /^wlt_[0-9a-f]{64}$/);

  // Finalize structured numeric Lab Report with abnormal Low & High values
  const labClinicalData = {
    department: 'lab',
    sample_type: 'Whole Blood (EDTA)',
    lab_comment: 'Microcytic anemia with mild leukocytosis.',
    lab_rows: [
      { test_name: 'Hemoglobin (Hb)', result: '9.1', unit: 'g/dL', normal_range: '12.0 - 16.0' },
      { test_name: 'WBCs Count', result: '14.8', unit: '10^3/uL', normal_range: '4.0 - 11.0' },
      { test_name: 'Platelets', result: '260', unit: '10^3/uL', normal_range: '150 - 450' }
    ]
  };
  const finalizedLab = (await env.call(`/api/studies/${labStudy.id}/report`, {
    cookie: doctor,
    method: 'PUT',
    body: {
      status: 'completed',
      report_text: '<p>CBC Results</p>',
      clinical_data: labClinicalData,
      signature_name: 'Dr. Sara Lab Specialist'
    }
  })).data;
  assert.equal(finalizedLab.status, 'completed');
  assert.equal(finalizedLab.clinical_data.lab_rows[0].flag, 'low');
  assert.equal(finalizedLab.clinical_data.lab_rows[1].flag, 'high');
  assert.equal(finalizedLab.clinical_data.lab_rows[2].flag, 'normal');

  const labPdfResp = await fetch(`${env.base}${finalizedLab.final_pdf_url}`, { headers: { cookie: doctor } });
  assert.equal(labPdfResp.status, 200);
  const labPdfParsed = await extractPdfText(await labPdfResp.arrayBuffer());
  assert.match(labPdfParsed.text, /LABORATORY REPORT/);
  assert.match(labPdfParsed.text, /Hemoglobin/);
  assert.match(labPdfParsed.text, /LOW/);
  assert.match(labPdfParsed.text, /HIGH/);

  // ── 2. Upgrade License to CLINIC Mode & Generate Official Prescription PDF ─
  const clinicKey = licensing.signLicensePayload(
    {
      hardware_id: hwid,
      facility_name: 'عيادة النور التخصصية',
      facility_mode: 'clinic',
      expires_at: 'lifetime'
    },
    devKeys.privateKey
  );
  const clinicActivation = await env.call('/api/license/activate', {
    cookie: admin,
    method: 'POST',
    body: { license_key: clinicKey }
  });
  assert.equal(clinicActivation.data.license.facility_mode, 'clinic');
  assert.equal(clinicActivation.data.license.is_lifetime, true);

  const clinicStudy = (await env.call('/api/studies', {
    cookie: admin,
    method: 'POST',
    expected: 201,
    body: {
      full_name: 'فاطمة حسن علي',
      age: 29,
      gender: 'أنثى',
      modality: 'CLINIC',
      study_name: 'كشف باطنة واستشارة',
      price: 250,
      paid_amount: 250,
      performing_provider_id: doctorId
    }
  })).data;

  const rxClinicalData = {
    department: 'clinic',
    vitals: { bp: '125/80', pulse: '78', temp: '38.2', weight: '68' },
    chief_complaint: 'Sore throat and fever for 2 days',
    diagnosis: 'Acute Bacterial Pharyngitis',
    medications: [
      { drug_name: 'Augmentin 1g Tablets', dosage: '1000mg', frequency: 'Every 12 hours after meals', duration: '7 Days' },
      { drug_name: 'Panadol Advance 500mg', dosage: '500mg', frequency: 'Every 8 hours as needed', duration: '5 Days' }
    ],
    clinical_notes: 'Warm fluids and rest.',
    follow_up: 'After 1 week'
  };

  const finalizedClinic = (await env.call(`/api/studies/${clinicStudy.id}/report`, {
    cookie: doctor,
    method: 'PUT',
    body: {
      status: 'completed',
      report_text: '<p>Medical Prescription</p>',
      clinical_data: rxClinicalData,
      signature_name: 'Dr. Sara Consultant'
    }
  })).data;
  assert.equal(finalizedClinic.status, 'completed');
  assert.equal(finalizedClinic.clinical_data.medications.length, 2);

  const rxPdfResp = await fetch(`${env.base}${finalizedClinic.final_pdf_url}`, { headers: { cookie: doctor } });
  assert.equal(rxPdfResp.status, 200);
  const rxPdfParsed = await extractPdfText(await rxPdfResp.arrayBuffer());
  assert.match(rxPdfParsed.text, /MEDICAL PRESCRIPTION/);
  assert.match(rxPdfParsed.text, /Augmentin 1g Tablets/);
  assert.match(rxPdfParsed.text, /Acute Bacterial Pharyngitis/);

  // ── 3. Upgrade License to POLYCLINIC Mode (All 3 Departments Active) ───────
  const polyKey = licensing.signLicensePayload(
    {
      hardware_id: hwid,
      facility_name: 'مجمع الشفاء الطبي المتكامل',
      facility_mode: 'polyclinic',
      expires_at: 'lifetime'
    },
    devKeys.privateKey
  );
  const polyActivation = await env.call('/api/license/activate', {
    cookie: admin,
    method: 'POST',
    body: { license_key: polyKey }
  });
  assert.equal(polyActivation.data.license.facility_mode, 'polyclinic');
  assert.deepEqual(
    polyActivation.data.license.allowed_modalities,
    ['X-Ray', 'CT', 'MRI', 'US', 'LAB', 'CLINIC', 'PHYSIO']
  );

  for (const [mod, name] of [['MRI', 'MRI Brain'], ['LAB', 'Lipid Profile'], ['CLINIC', 'Cardiology Consultation']]) {
    const created = await env.call('/api/studies', {
      cookie: admin,
      method: 'POST',
      expected: 201,
      body: { full_name: `مريض مجمع ${mod}`, modality: mod, study_name: name, price: 300, paid_amount: 300 }
    });
    assert.equal(created.data.modality, mod);
  }
});

test('UI transforms dynamically across Admin License Card, Reception, and Doctor Workstation for all 4 modes', () => {
  const adminHtml = fs.readFileSync(path.join(ROOT_DIR, 'public/admin.html'), 'utf8');
  assert.doesNotMatch(adminHtml, /id="set_facility_type"/, 'Editable facility_type select must be removed from admin.html');
  assert.match(adminHtml, /id="licenseSystemCard"/);
  assert.match(adminHtml, /ترخيص النظام ونوع المنشأة/);
  assert.match(adminHtml, /نسخ البصمة/);
  assert.match(adminHtml, /مفتاح التفعيل \/ الترقية \(License Key\)/);

  // Verify Reception & Doctor UI transformations via facility-mode.js in JSDOM
  const indexHtml = fs.readFileSync(path.join(ROOT_DIR, 'public/index.html'), 'utf8');
  const indexDom = new JSDOM(indexHtml, { url: 'http://localhost:3000/index.html', runScripts: 'outside-only' });
  runPageScripts(indexDom.window, indexHtml, {
    only: (s) => s.src === 'common.js' || s.src === 'facility-mode.js'
  });

  const fm = indexDom.window.RISFacilityMode;
  const iDoc = indexDom.window.document;

  // LAB mode in Reception: only LAB tile shown, study_name label transformed to lab test
  fm.applyReceptionModeUI(iDoc, { facility_mode: 'lab', license_active: true });
  assert.equal(iDoc.querySelector('[data-modality-pick="LAB"]').classList.contains('hidden'), false);
  assert.equal(iDoc.querySelector('[data-modality-pick="CT"]').classList.contains('hidden'), true);
  assert.match(iDoc.querySelector('label[for="study_name"]').textContent, /التحليل/);

  // CLINIC mode in Reception: only CLINIC tile shown, study_name label transformed to consultation
  fm.applyReceptionModeUI(iDoc, { facility_mode: 'clinic', license_active: true });
  assert.equal(iDoc.querySelector('[data-modality-pick="CLINIC"]').classList.contains('hidden'), false);
  assert.equal(iDoc.querySelector('[data-modality-pick="LAB"]').classList.contains('hidden'), true);
  assert.match(iDoc.querySelector('label[for="study_name"]').textContent, /الكشف/);

  // POLYCLINIC mode in Reception: all 6 tiles visible together
  fm.applyReceptionModeUI(iDoc, { facility_mode: 'polyclinic', license_active: true });
  for (const mod of ['X-Ray', 'CT', 'MRI', 'US', 'LAB', 'CLINIC']) {
    assert.equal(iDoc.querySelector(`[data-modality-pick="${mod}"]`).classList.contains('hidden'), false, `${mod} visible in polyclinic`);
  }

  // Verify Lab High/Low auto-flagging & HTML builders
  assert.equal(fm.evaluateLabFlag('17.4', '12.0 - 16.0'), 'high');
  assert.equal(fm.evaluateLabFlag('8.9', '12.0 - 16.0'), 'low');
  assert.equal(fm.evaluateLabFlag('14.2', '12.0 - 16.0'), 'normal');

  const labHtml = fm.buildLabReportHtml({
    sample_type: 'EDTA Blood',
    lab_rows: [{ test_name: 'Hb', result: '8.5', unit: 'g/dL', normal_range: '12 - 16' }]
  });
  assert.match(labHtml, /LOW ↓/);
  assert.match(labHtml, /EDTA Blood/);

  const rxHtml = fm.buildClinicPrescriptionHtml({
    diagnosis: 'Acute Bronchitis',
    medications: [{ drug_name: 'Azithromycin 500mg', frequency: 'Once daily', duration: '3 Days' }]
  });
  assert.match(rxHtml, /الروشتة الطبية/);
  assert.match(rxHtml, /Azithromycin 500mg/);

  indexDom.window.close();

  // Verify Doctor Workstation UI mode adaptation (radiology vs lab vs clinic vs polyclinic)
  const doctorHtml = fs.readFileSync(path.join(ROOT_DIR, 'public/doctor.html'), 'utf8');
  assert.match(doctorHtml, /id="polyclinicDeptTabs"/);
  assert.match(doctorHtml, /id="labStructuredPanel"/);
  assert.match(doctorHtml, /id="clinicPrescriptionPanel"/);
  assert.match(doctorHtml, /id="printPrescriptionPdfBtn"/);
});
