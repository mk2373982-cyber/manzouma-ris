'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const os = require('node:os');
const { unzipSync } = require('fflate');

const licensing = require('../lib/licensing');
const { startTestServer } = require('./helpers/server');
const fetch = require('./helpers/fetch');

const TINY_PNG_BUFFER = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

const MINIMAL_PDF_BUFFER = Buffer.from(
  '%PDF-1.4\n1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj\n' +
  '2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj\n' +
  '3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>endobj\n' +
  'xref\n0 4\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \n0000000115 00000 n \n' +
  'trailer<< /Size 4 /Root 1 0 R >>\nstartxref\n184\n%%EOF\n',
  'utf8'
);

function makeEd25519KeyPair() {
  return crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
}

function makeManagedUploadsDir(t) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ris-patth-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5 }));
  return path.join(temp, 'uploads');
}

async function activateLicense(env, adminCookie, devKeys, features = []) {
  const status = (await env.call('/api/license/status', { cookie: adminCookie })).data;
  const licenseKey = licensing.signLicensePayload(
    {
      hardware_id: status.hardware_id,
      facility_name: 'مركز اختبار أرشيف الفحوصات',
      facility_mode: 'polyclinic',
      expires_at: '2030-12-31',
      features
    },
    devKeys.privateKey
  );
  await env.call('/api/license/activate', {
    cookie: adminCookie,
    method: 'POST',
    body: { license_key: licenseKey }
  });
}

async function uploadPatientAttachments(env, cookie, patientId, parts, { expected = 201, category, studyId, title } = {}) {
  const form = new FormData();
  for (const [name, type, bytes] of parts) form.append('files', new Blob([bytes], { type }), name);
  if (category) form.append('category', category);
  if (studyId !== undefined) form.append('study_id', String(studyId));
  if (title) form.append('title', title);
  const response = await fetch(`${env.base}/api/patients/${patientId}/attachments`, {
    method: 'POST',
    headers: { cookie, origin: env.env.RIS_PUBLIC_ORIGIN || env.base },
    body: form
  });
  const data = await response.json().catch(() => ({}));
  assert.equal(response.status, expected, `POST attachments: ${JSON.stringify(data)}`);
  return data;
}

test('trial license without prior_studies_archive feature blocks every attachment API with FEATURE_NOT_LICENSED (403)', { timeout: 60000 }, async (t) => {
  const devKeys = makeEd25519KeyPair();
  const uploadsDir = makeManagedUploadsDir(t);
  const env = await startTestServer(t, { RIS_LICENSE_PUBLIC_KEY: devKeys.publicKey, RIS_UPLOADS_DIR: uploadsDir });
  const admin = await env.login('admin', 'testadmin');

  const settings = (await env.call('/api/settings')).data;
  assert.deepEqual(settings.licensed_features, []);

  const patient = (await env.call('/api/patients', {
    cookie: admin,
    method: 'POST',
    expected: 201,
    body: { full_name: 'مريض بلا ميزة', age: 40, gender: 'ذكر' }
  })).data;

  // Upload attempt on trial → 403 with clear Arabic message + feature code
  const blocked = await uploadPatientAttachments(env, admin, patient.id,
    [['report.pdf', 'application/pdf', MINIMAL_PDF_BUFFER]], { expected: 403 });
  assert.equal(blocked.code, 'FEATURE_NOT_LICENSED');
  assert.equal(blocked.feature, 'prior_studies_archive');
  assert.match(blocked.error, /الترخيص|الميزة/);

  // List and QR token issuing are equally blocked
  const listBlocked = await env.call(`/api/patients/${patient.id}/attachments`, { cookie: admin, expected: 403 });
  assert.equal(listBlocked.data.code, 'FEATURE_NOT_LICENSED');

  await env.call(`/api/patients/${patient.id}/mobile-scan-token`, { cookie: admin, method: 'POST', body: {}, expected: 403 });

  const publicInfo = await fetch(`${env.base}/api/mobile-scan/not-a-real-token/info`);
  assert.equal(publicInfo.status, 404);
  await publicInfo.body?.cancel();

  // No files were persisted (folder may pre-exist from boot-time mkdir) and DB rows stay empty
  const historyRoot = path.join(uploadsDir, 'patient-history');
  const persistedFiles = fs.existsSync(historyRoot) ? fs.readdirSync(historyRoot) : [];
  assert.equal(persistedFiles.length, 0, 'no patient-history files may be persisted for unlicensed uploads');
  const rows = await env.all('SELECT COUNT(*) AS count FROM patient_attachments');
  assert.equal(rows[0].count, 0);
});

test('loopback deployments require a configured HTTPS origin before issuing mobile scan links', { timeout: 60000 }, async (t) => {
  const devKeys = makeEd25519KeyPair();
  const env = await startTestServer(t, { RIS_LICENSE_PUBLIC_KEY: devKeys.publicKey });
  const admin = await env.login('admin', 'testadmin');
  await activateLicense(env, admin, devKeys, ['prior_studies_archive']);
  const patient = (await env.call('/api/patients', {
    cookie: admin,
    method: 'POST',
    expected: 201,
    body: { full_name: 'اختبار رابط تصوير آمن', age: 30, gender: 'ذكر' }
  })).data;

  const result = await env.call(`/api/patients/${patient.id}/mobile-scan-token`, {
    cookie: admin, method: 'POST', body: {}, expected: 503
  });
  assert.match(result.data.error, /RIS_PUBLIC_ORIGIN|HTTPS/);
});

test('licensed facility: full attachment flow — magic-byte validation, 15MB cap, storage layout, serving, deletion and mobile-scan upload', { timeout: 90000 }, async (t) => {
  const devKeys = makeEd25519KeyPair();
  const uploadsDir = makeManagedUploadsDir(t);
  const publicOrigin = 'https://medcore.example.test';
  const env = await startTestServer(t, {
    RIS_LICENSE_PUBLIC_KEY: devKeys.publicKey,
    RIS_UPLOADS_DIR: uploadsDir,
    RIS_PUBLIC_ORIGIN: publicOrigin,
    RIS_TRUST_PROXY: 'loopback'
  });
  const admin = await env.login('admin', 'testadmin');
  await activateLicense(env, admin, devKeys, ['prior_studies_archive']);

  const settings = (await env.call('/api/settings')).data;
  assert.deepEqual(settings.licensed_features, ['prior_studies_archive']);

  const patient = (await env.call('/api/patients', {
    cookie: admin,
    method: 'POST',
    expected: 201,
    body: { full_name: 'مريض الأرشيف الكامل', age: 55, gender: 'أنثى' }
  })).data;
  const historyDir = path.join(uploadsDir, 'patient-history', String(patient.id));

  // 1. Real PDF + PNG pass the magic-byte check and land in patient-history/<pid>/
  const uploaded = await uploadPatientAttachments(env, admin, patient.id, [
    ['liver-panel-2024.pdf', 'application/pdf', MINIMAL_PDF_BUFFER],
    ['ultrasound.png', 'image/png', TINY_PNG_BUFFER]
  ], { category: 'prior_studies', title: 'تحليل الكبد ٢٠٢٤' });
  assert.equal(uploaded.count, 2);
  assert.equal(uploaded.created.length, 2);
  assert.match(uploaded.message, /بنجاح/);
  const [pdfAtt, pngAtt] = uploaded.created;
  assert.equal(pdfAtt.title, 'تحليل الكبد ٢٠٢٤');
  assert.equal(pdfAtt.category, 'prior_studies');
  assert.equal(pdfAtt.file_size, MINIMAL_PDF_BUFFER.length);
  assert.match(pdfAtt.file, /^att-\d+-[0-9a-f]{10}-.*\.pdf$/);

  const storedFiles = fs.readdirSync(historyDir);
  assert.equal(storedFiles.length, 2);
  assert.ok(storedFiles.every((name) => /^att-\d+-[0-9a-f]{10}-/.test(name)), `unexpected storage names: ${storedFiles}`);

  // 2. Content spoofing (text renamed .pdf) is rejected by REAL magic bytes
  const spoof = await uploadPatientAttachments(env, admin, patient.id,
    [['fake.pdf', 'application/pdf', Buffer.from('this is definitely not a pdf', 'utf8')]], { expected: 400 });
  assert.match(spoof.error, /لا يطابق/);

  // 3. Oversized file (>15MB) rejected with FILE_TOO_LARGE before any disk write
  const oversized = await uploadPatientAttachments(env, admin, patient.id,
    [['huge.png', 'image/png', Buffer.alloc(15 * 1024 * 1024 + 1, 0x41)]], { expected: 400 });
  assert.equal(oversized.code, 'FILE_TOO_LARGE');

  // 4. Unknown categories fall back safely; study ownership is validated
  const unknownCategory = await uploadPatientAttachments(env, admin, patient.id,
    [['cat.pdf', 'application/pdf', MINIMAL_PDF_BUFFER]], { category: 'hacked_category' });
  assert.equal(unknownCategory.created[0].category, 'prior_studies');
  const badStudy = await uploadPatientAttachments(env, admin, patient.id,
    [['x.pdf', 'application/pdf', MINIMAL_PDF_BUFFER]], { studyId: 9000, expected: 400 });
  assert.match(badStudy.error, /الحالة/);

  const study = (await env.call('/api/studies', {
    cookie: admin,
    method: 'POST',
    expected: 201,
    body: { full_name: 'مريض الأرشيف الكامل', patient_id: patient.id, modality: 'CT', study_name: 'CT Chest', price: 0, paid_amount: 0 }
  })).data;
  const withStudy = await uploadPatientAttachments(env, admin, patient.id,
    [['referral.pdf', 'application/pdf', MINIMAL_PDF_BUFFER]], { studyId: study.id, category: 'radiology_report' });
  assert.equal(withStudy.created.length, 1);
  const studyLinkRows = await env.all('SELECT study_id, category FROM patient_attachments WHERE title = ?', ['referral']);
  assert.equal(studyLinkRows.length, 1);
  assert.equal(studyLinkRows[0].study_id, study.id);
  assert.equal(studyLinkRows[0].category, 'radiology_report');

  // 5. Listing exposes safe metadata only (no disk paths, but image flags + urls)
  const list = (await env.call(`/api/patients/${patient.id}/attachments`, { cookie: admin })).data;
  assert.equal(list.count, 4);
  assert.ok(list.attachments.every((att) => att.file_path === undefined && att.id && att.title && att.category));
  const listedPdf = list.attachments.find((att) => att.id === pdfAtt.id);
  assert.equal(listedPdf.is_image, false);
  const listedPng = list.attachments.find((att) => att.id === pngAtt.id);
  assert.equal(listedPng.is_image, true);
  assert.equal(typeof listedPdf.url, 'string');
  assert.equal(typeof listedPdf.download_url, 'string');

  // 6. File serving returns exact bytes; download flag forces attachment disposition; auth required
  const served = await fetch(`${env.base}${listedPdf.url}`, { headers: { cookie: admin } });
  assert.equal(served.status, 200);
  assert.equal(served.headers.get('content-type'), 'application/pdf');
  assert.deepEqual(Buffer.from(await served.arrayBuffer()), MINIMAL_PDF_BUFFER);
  const download = await fetch(`${env.base}${listedPdf.download_url}`, { headers: { cookie: admin } });
  assert.match(download.headers.get('content-disposition'), /attachment/);
  await download.body?.cancel();
  const anonymous = await fetch(`${env.base}${listedPdf.url}`);
  assert.equal(anonymous.status, 401);
  await anonymous.body?.cancel();

  // 7. Mobile scan token issues a real QR + public token upload from the "phone"
  const tokenRes = await env.call(`/api/patients/${patient.id}/mobile-scan-token`, {
    cookie: admin,
    method: 'POST',
    expected: 201,
    headers: { 'x-forwarded-host': 'attacker.example.test' },
    body: {}
  });
  assert.match(tokenRes.data.upload_url, /^https:\/\/medcore\.example\.test\/mobile-upload\.html\?token=/, 'mobile bearer-token URLs use the trusted HTTPS origin');
  assert.doesNotMatch(tokenRes.data.upload_url, /attacker\.example\.test/);
  assert.match(tokenRes.data.qr_data_url, /^data:image\/png;base64,/);
  assert.ok(Date.parse(tokenRes.data.expires_at) > Date.now());

  const infoNoSession = await fetch(`${env.base}/api/mobile-scan/${tokenRes.data.token}/info`);
  assert.equal(infoNoSession.status, 200);
  const infoData = await infoNoSession.json();
  assert.equal(infoData.patient.id, patient.id);
  assert.equal(infoData.max_files, 200);

  const phoneForm = new FormData();
  phoneForm.append('files', new Blob([TINY_PNG_BUFFER], { type: 'image/png' }), 'phone-capture.png');
  const phoneUpload = await fetch(`${env.base}/api/mobile-scan/${tokenRes.data.token}/attachments`, {
    method: 'POST',
    body: phoneForm
  });
  assert.equal(phoneUpload.status, 201);
  const phoneData = await phoneUpload.json();
  assert.equal(phoneData.created.length, 1);
  assert.equal(phoneData.remaining_files, 199);

  const bogusInfo = await fetch(`${env.base}/api/mobile-scan/definitely-invalid-token/info`);
  assert.equal(bogusInfo.status, 404);
  await bogusInfo.body?.cancel();

  // 8. Reception role may upload; deletion removes the DB row AND the disk file
  await env.call('/api/users', {
    cookie: admin,
    method: 'POST',
    expected: 201,
    body: { username: 'rec_arch', full_name: 'موظفة الأرشيف', role: 'reception', password: 'testpass' }
  });
  const reception = await env.login('rec_arch', 'testpass');
  const receptionUpload = await uploadPatientAttachments(env, reception, patient.id,
    [['reception-scan.pdf', 'application/pdf', MINIMAL_PDF_BUFFER]], { category: 'lab_report' });
  assert.equal(receptionUpload.created.length, 1);
  assert.equal(receptionUpload.created[0].category, 'lab_report');

  const finalList = (await env.call(`/api/patients/${patient.id}/attachments`, { cookie: admin })).data;
  assert.equal(finalList.count, 6);
  const deleted = await env.call(`/api/patient-attachments/${pdfAtt.id}`, { cookie: admin, method: 'DELETE' });
  assert.match(deleted.data.message, /حذف/);
  const afterDelete = (await env.call(`/api/patients/${patient.id}/attachments`, { cookie: admin })).data;
  assert.equal(afterDelete.count, 5);
  assert.ok(!afterDelete.attachments.some((att) => att.id === pdfAtt.id), 'deleted row must disappear from list');
  assert.ok(!fs.existsSync(path.join(historyDir, pdfAtt.file)), 'deleted file must be removed from disk');
  assert.equal(fs.readdirSync(historyDir).length, afterDelete.count, 'disk and DB stay in sync');

  const doubleDelete = await env.call(`/api/patient-attachments/${pdfAtt.id}`, { cookie: admin, method: 'DELETE', expected: 404 });
  assert.match(doubleDelete.data.error, /غير موجود/);
});

test('smart image-only pruning deletes study raw images but NEVER touches the patient-history archive folder', { timeout: 90000 }, async (t) => {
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

  const devKeys = makeEd25519KeyPair();
  const uploadsDir = makeManagedUploadsDir(t);
  const env = await startTestServer(t, {
    RIS_LICENSE_PUBLIC_KEY: devKeys.publicKey,
    RIS_UPLOADS_DIR: uploadsDir,
    ORTHANC_URL: `http://127.0.0.1:${orthancPort}`
  });
  const admin = await env.login('admin', 'testadmin');
  await activateLicense(env, admin, devKeys, ['prior_studies_archive']);

  await env.call('/api/admin/storage-pruning/settings', {
    cookie: admin,
    method: 'PUT',
    body: { auto_prune_images: true, min_free_disk_gb: 15, prune_min_age_days: 180 }
  });

  const study = (await env.call('/api/studies', {
    cookie: admin,
    method: 'POST',
    expected: 201,
    body: {
      full_name: 'مريض التقليم الذكي',
      age: 61,
      gender: 'ذكر',
      phone: '01000000000',
      modality: 'CT',
      study_name: 'CT Brain',
      price: 900,
      paid_amount: 900
    }
  })).data;
  const studyId = study.id;
  const patientId = study.patient_id;

  // Study raw image + PDF document in the study folder
  const studyForm = new FormData();
  studyForm.append('images', new Blob([TINY_PNG_BUFFER], { type: 'image/png' }), 'slice-01.png');
  studyForm.append('images', new Blob([MINIMAL_PDF_BUFFER], { type: 'application/pdf' }), 'prior-referral.pdf');
  const studyUpload = await fetch(`${env.base}/api/studies/${studyId}/images`, {
    method: 'POST',
    headers: { cookie: admin },
    body: studyForm
  });
  assert.equal(studyUpload.status, 201);

  // Patient prior-studies archive entry (the folder that MUST be exempt from pruning)
  const archiveUpload = await uploadPatientAttachments(env, admin, patientId,
    [['old-lab-panel.pdf', 'application/pdf', MINIMAL_PDF_BUFFER]], { category: 'lab_report' });
  assert.equal(archiveUpload.created.length, 1);
  const archiveAbsPath = path.join(uploadsDir, 'patient-history', String(patientId), archiveUpload.created[0].file);
  assert.ok(fs.existsSync(archiveAbsPath), 'archive file must exist before pruning');

  // Finalize & approve report so the study becomes prunable, then backdate it
  await env.call(`/api/studies/${studyId}/report`, {
    cookie: admin,
    method: 'PUT',
    body: { report_text: '<p>CT brain without acute findings.</p>', status: 'completed' }
  });
  await env.run(
    `UPDATE studies SET created_at = datetime('now', '-210 days'), orthanc_study_id = 'orthanc-archive-case' WHERE id = ?`,
    [studyId]
  );

  const pruneRun = await env.call('/api/admin/storage-pruning/run', {
    cookie: admin,
    method: 'POST',
    body: { manual: false, respect_threshold: true, simulated_free_gb: 8 }
  });
  assert.equal(pruneRun.data.skipped, false);
  assert.equal(pruneRun.data.pruned_count, 1);
  assert.deepEqual(pruneRun.data.pruned_study_ids, [studyId]);
  assert.deepEqual(deletedOrthancIds, ['orthanc-archive-case']);

  const afterImages = await env.call(`/api/studies/${studyId}/images`, { cookie: admin });
  assert.equal(afterImages.data.image_count, 0);
  assert.equal(afterImages.data.images_purged, true);

  // The patient-history archive survives pruning 100% intact
  assert.ok(fs.existsSync(archiveAbsPath), 'patient-history file must survive smart pruning');
  assert.deepEqual(fs.readFileSync(archiveAbsPath), MINIMAL_PDF_BUFFER);
  const archiveList = (await env.call(`/api/patients/${patientId}/attachments`, { cookie: admin })).data;
  assert.equal(archiveList.count, 1);
  assert.equal(archiveList.attachments[0].file_path, undefined);
});

test('patient-history archive is included in the full backup archive alongside uploads', { timeout: 90000 }, async (t) => {
  const devKeys = makeEd25519KeyPair();
  const env = await startTestServer(t, { RIS_LICENSE_PUBLIC_KEY: devKeys.publicKey });
  const admin = await env.login('admin', 'testadmin');
  await activateLicense(env, admin, devKeys, ['prior_studies_archive']);

  const patient = (await env.call('/api/patients', {
    cookie: admin,
    method: 'POST',
    expected: 201,
    body: { full_name: 'مريض النسخة الاحتياطية', age: 33, gender: 'أنثى' }
  })).data;
  await uploadPatientAttachments(env, admin, patient.id,
    [['backup-me.pdf', 'application/pdf', MINIMAL_PDF_BUFFER]], { category: 'other' });

  const backupResponse = await fetch(`${env.base}/api/backup/full`, { headers: { cookie: admin } });
  assert.equal(backupResponse.status, 200);
  const archive = unzipSync(new Uint8Array(await backupResponse.arrayBuffer()));
  const archiveKeys = Object.keys(archive).filter((key) => key.startsWith('uploads/patient-history/'));
  assert.equal(archiveKeys.length, 1, `expected one patient-history entry, got: ${archiveKeys}`);
  assert.match(archiveKeys[0], /^uploads\/patient-history\/\d+\/att-\d+-[0-9a-f]{10}-.*\.pdf$/);
  assert.deepEqual(Buffer.from(archive[archiveKeys[0]]), MINIMAL_PDF_BUFFER);
});
