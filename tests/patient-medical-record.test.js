'use strict';

// Permanent patient medical record — behavioural & integration tests.
//
// These tests exercise the REAL server (spawned against a temporary SQLite
// database and uploads directory) and assert the acceptance criteria:
//   1. A returning patient gets a NEW visit on the SAME permanent record.
//   2. Multiple examinations stay individually identifiable within one visit.
//   3. Authorized doctors can browse previous clinical records (record API +
//      the Word Smart Helper endpoint).
//   4. Documents are linked to their patient AND visit/study.
//   5. Unauthorized users cannot reach another patient's / department's records.
//   6. Approved reports cannot be silently overwritten.
//   7. All five licensed facility modes keep their existing workflows.
//   8. Print / share delivery capabilities are enforced server-side.
//   9. An existing database upgrades without losing clinical or financial data.
//  10. The Word Helper contract is unchanged (launch token auth still required).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { JSDOM } = require('jsdom');

const licensing = require('../lib/licensing');
const { startTestServer } = require('./helpers/server');
const fetch = require('./helpers/fetch');

const ROOT = path.resolve(__dirname, '..');

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);
const MINIMAL_PDF = Buffer.from(
  '%PDF-1.4\n1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj\n' +
  '2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj\n' +
  '3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>endobj\n' +
  'trailer<< /Size 4 /Root 1 0 R >>\nstartxref\n0\n%%EOF\n',
  'utf8'
);
// Minimal valid OOXML (ZIP) container — accepted as an OPAQUE document only.
const TINY_DOCX = Buffer.concat([
  Buffer.from([0x50, 0x4b, 0x03, 0x04]),
  Buffer.alloc(28, 0x00),
  Buffer.from('word/document.xml', 'utf8')
]);

function makeEd25519KeyPair() {
  return crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
}

function makeUploadsDir(t) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ris-record-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5 }));
  return path.join(temp, 'uploads');
}

async function activateLicense(env, adminCookie, devKeys, features, facilityMode) {
  const status = (await env.call('/api/license/status', { cookie: adminCookie })).data;
  const licenseKey = licensing.signLicensePayload({
    hardware_id: status.hardware_id,
    facility_name: 'مركز السجل الطبي الدائم',
    facility_mode: facilityMode,
    expires_at: '2030-12-31',
    features
  }, devKeys.privateKey);
  const activation = await env.call('/api/license/activate', {
    cookie: adminCookie,
    method: 'POST',
    body: { license_key: licenseKey }
  });
  assert.equal(activation.data.license.facility_mode, facilityMode);
  return activation.data.license;
}

async function createStaff(env, adminCookie, role, username) {
  await env.call('/api/users', {
    cookie: adminCookie,
    method: 'POST',
    expected: 201,
    body: { username, full_name: `موظف ${role}`, role, password: 'testpass' }
  });
  return env.login(username, 'testpass');
}

async function registerVisit(env, cookie, body) {
  const res = await env.call('/api/studies', { cookie, method: 'POST', expected: 201, body });
  return res.data;
}

/**
 * Seeds `count` studies straight into the table, each its own visit.
 *
 * The pagination tests need hundreds of rows; driving that through
 * POST /api/studies (which also runs transitions, audit rows and instance-UID
 * generation) dominated the suite runtime without testing any more than
 * buildPatientRecord's aggregation. The row shape mirrors what the endpoint
 * writes, so the projection sees exactly what production would.
 */
async function seedStudies(env, { patientId, count, modality = 'CT', namePrefix = 'CT', price = 100, paidAmount = 40, department = null, createdOffsetSeconds = 0 }) {
  const ids = [];
  for (let i = 0; i < count; i += 1) {
    const clinical = department ? JSON.stringify({ department }) : '{}';
    await env.run(
      `INSERT INTO studies (
         accession_number, patient_id, modality, study_name, price, total_amount, original_price, discount_amount,
         paid_amount, remaining_amount, debtor_type, payment_method, status, report_text, clinical_data_json,
         technician_notes, collected_by, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 'patient', 'Cash', 'waiting', '', ?, '', 1, datetime('now', ?))`,
      [
        `SEED-${patientId}-${modality}-${i}-${Math.floor(Math.random() * 1e6)}`,
        patientId, modality, `${namePrefix} ${i}`,
        price, price, price, paidAmount, Math.max(0, price - paidAmount),
        clinical, createdOffsetSeconds ? `${createdOffsetSeconds} seconds` : '0 seconds'
      ]
    );
    const [row] = await env.all('SELECT id FROM studies WHERE patient_id = ? ORDER BY id DESC LIMIT 1', [patientId]);
    const id = Number(row.id);
    // A study with no explicit visit_id is its own visit — set it explicitly so
    // grouping matches what the registration endpoint does.
    await env.run('UPDATE studies SET visit_id = id WHERE id = ?', [id]);
    ids.push({ id, visit_id: id });
  }
  return ids;
}

async function uploadDocuments(env, cookie, patientId, files, extra = {}) {
  const form = new FormData();
  for (const [name, type, bytes] of files) form.append('files', new Blob([bytes], { type }), name);
  for (const [key, value] of Object.entries(extra)) form.append(key, String(value));
  const response = await fetch(`${env.base}/api/patients/${patientId}/attachments`, {
    method: 'POST',
    headers: { cookie },
    body: form
  });
  const data = await response.json().catch(() => ({}));
  return { status: response.status, data };
}

// ── 1 & 2. One permanent record, many visits, individually identifiable exams ─
test('returning patient: a new visit links to the SAME permanent record while every examination keeps its own id', { timeout: 90000 }, async (t) => {
  const devKeys = makeEd25519KeyPair();
  const env = await startTestServer(t, { RIS_LICENSE_PUBLIC_KEY: devKeys.publicKey, RIS_UPLOADS_DIR: makeUploadsDir(t) });
  const admin = await env.login('admin', 'testadmin');
  await activateLicense(env, admin, devKeys, ['prior_studies_archive'], 'radiology');

  const patient = (await env.call('/api/patients', {
    cookie: admin, method: 'POST', expected: 201,
    body: { full_name: 'مريض عائد', age: 52, gender: 'ذكر', phone: '01011112222' }
  })).data;
  assert.match(patient.patient_code, /^\d+$/, 'stable numeric patient code');

  // First visit: two examinations registered in ONE visit.
  const visit1 = await registerVisit(env, admin, {
    patient_id: patient.id,
    items: [
      { modality: 'CT', study_name: 'CT Brain', price: 700, paid_amount: 700 },
      { modality: 'X-Ray', study_name: 'Chest X-Ray', original_price: 150, price: 150, paid_amount: 100 }
    ]
  });
  assert.equal(visit1.items.length, 2);
  assert.equal(visit1.visit_id, visit1.items[0].id, 'first item anchors the visit');
  const [examA, examB] = visit1.items;
  assert.notEqual(examA.id, examB.id, 'each examination keeps its own distinct id');
  assert.equal(examA.accession_number === examB.accession_number, false, 'distinct accession numbers');

  // Second visit for the SAME patient — must NOT create a second patient.
  const visit2 = await registerVisit(env, admin, {
    patient_id: patient.id,
    modality: 'US', study_name: 'Abdominal US', price: 300, paid_amount: 300
  });
  assert.notEqual(visit2.visit_id, visit1.visit_id, 'second visit has its own visit id');

  const patients = await env.all('SELECT COUNT(*) AS n FROM patients');
  assert.equal(patients[0].n, 1, 'a returning patient never forks into a duplicate record');

  const record = (await env.call(`/api/patients/${patient.id}/medical-record`, { cookie: admin })).data.record;
  assert.equal(record.patient.patient_code, patient.patient_code, 'record id is the stable patient code');
  assert.equal(record.summary.total_visits, 2, 'both visits are on the one permanent record');
  assert.equal(record.summary.total_examinations, 3);

  // Multiple examinations remain individually identifiable within visit 1.
  const recordVisit1 = record.visits.find((v) => Number(v.visit_id) === Number(visit1.visit_id));
  assert.equal(recordVisit1.examination_count, 2);
  const ids = recordVisit1.examinations.map((e) => e.id);
  assert.ok(ids.includes(examA.id) && ids.includes(examB.id));
  assert.equal(new Set(ids).size, ids.length, 'no examination is collapsed into another');

  // Financial records are preserved per examination.
  const finA = record.examinations.find((e) => e.id === examA.id).financial;
  assert.equal(finA.price, 700);
  assert.equal(finA.remaining_amount, 0);
  const finB = record.examinations.find((e) => e.id === examB.id).financial;
  assert.equal(finB.remaining_amount, 50, 'per-examination balance is preserved');

  // Diagnoses/notes attach to the permanent record, not to a shadow patient row.
  const note = await env.call(`/api/patients/${patient.id}/medical-record/notes`, {
    cookie: admin, method: 'POST', expected: 201,
    body: { note_type: 'diagnosis', title: 'ضغط مرتفع', body: 'يستمر على العلاج', study_id: examA.id }
  });
  assert.equal(note.data.note.patient_id, patient.id);
  assert.equal(note.data.note.study_id, examA.id);

  const refreshed = (await env.call(`/api/patients/${patient.id}/medical-record`, { cookie: admin })).data.record;
  assert.equal(refreshed.notes.length, 1);
  assert.equal(refreshed.summary.total_notes, 1);
});

// ── 3. Approved reports are immutable; doctor browses history ─────────────────
test('approved reports cannot be silently overwritten and doctors browse prior records', { timeout: 90000 }, async (t) => {
  const devKeys = makeEd25519KeyPair();
  const env = await startTestServer(t, { RIS_LICENSE_PUBLIC_KEY: devKeys.publicKey, RIS_UPLOADS_DIR: makeUploadsDir(t) });
  const admin = await env.login('admin', 'testadmin');
  await activateLicense(env, admin, devKeys, ['prior_studies_archive'], 'radiology');
  const doctor = await createStaff(env, admin, 'doctor', 'rad1');

  const patient = (await env.call('/api/patients', {
    cookie: admin, method: 'POST', expected: 201,
    body: { full_name: 'مريض التاريخ', age: 40, gender: 'ذكر' }
  })).data;

  const prior = await registerVisit(env, admin, { patient_id: patient.id, modality: 'CT', study_name: 'CT Chest', price: 0, paid_amount: 0 });
  const priorId = prior.id;
  // Doctor approves the prior report.
  await env.call(`/api/studies/${priorId}/report`, {
    cookie: doctor, method: 'PUT', expected: 200,
    body: { status: 'completed', report_text: '<p>IMPRESSION: No active disease.</p>', signature_name: 'د. سارة' }
  });
  const approvedRow = await env.all('SELECT status, signed_at, approved_pdf_revision FROM studies WHERE id = ?', [priorId]);
  assert.equal(approvedRow[0].status, 'completed');
  const revisionBefore = approvedRow[0].approved_pdf_revision;

  // Attempting to overwrite the approved report in place is refused.
  const denied = await env.call(`/api/studies/${priorId}/report`, {
    cookie: doctor, method: 'PUT', expected: 409,
    body: { status: 'in_progress', report_text: '<p>silently replaced</p>' }
  });
  assert.match(denied.data.error, /معتمد|مقفل|الانتقال/);
  const afterAttempt = await env.all('SELECT status, approved_pdf_revision, report_text FROM studies WHERE id = ?', [priorId]);
  assert.equal(afterAttempt[0].status, 'completed', 'status stayed approved');
  assert.equal(afterAttempt[0].approved_pdf_revision, revisionBefore, 'approved revision is unchanged');
  assert.match(afterAttempt[0].report_text, /No active disease/, 'report text was not overwritten');

  // A newer visit, then the doctor reads the prior record through the API.
  const current = await registerVisit(env, admin, { patient_id: patient.id, modality: 'CT', study_name: 'CT Chest follow-up', price: 0, paid_amount: 0, performing_provider_id: (await env.all("SELECT id FROM users WHERE username='rad1'"))[0].id });

  const record = (await env.call(`/api/patients/${patient.id}/medical-record?study_id=${current.id}`, { cookie: doctor })).data.record;
  assert.ok(record.reports.some((r) => r.study_id === priorId && r.immutable === true), 'approved prior report visible in history');
  assert.equal(record.current_visit_id, current.id);

  // The report text of an approved study is exposed read-only (versioned, never editable here).
  const priorExams = record.examinations.filter((e) => e.report_available);
  assert.ok(priorExams.length >= 1);
  assert.ok(priorExams.every((e) => e.report_immutable === true));

  // Smart Helper: same history, reached through the WORD launch token.
  const launch = (await env.call(`/api/studies/${current.id}/word-launch-token`, {
    cookie: doctor, method: 'POST', expected: 201, body: { signature_name: 'د. سارة' }
  })).data;

  // 9. The helper endpoints are still token-authenticated (no session = 401).
  const anonymous = await fetch(`${env.base}/api/word-addin/studies/${current.id}/patient-record`);
  assert.equal(anonymous.status, 401, 'no cookie and no token ⇒ unauthenticated');
  await anonymous.body?.cancel();

  // A token minted for ANOTHER study must not open this patient's record.
  const otherStudy = (await registerVisit(env, admin, { patient_id: patient.id, modality: 'US', study_name: 'US KUB', price: 0, paid_amount: 0, performing_provider_id: (await env.all("SELECT id FROM users WHERE username='rad1'"))[0].id })).id;
  const crossStudy = await fetch(`${env.base}/api/word-addin/studies/${otherStudy}/patient-record`, {
    headers: { Authorization: `Bearer ${launch.token}` }
  });
  // The token is bound to `current.id`, so the add-in read middleware rejects it.
  assert.ok([401, 403].includes(crossStudy.status), `study-scoped token isolation (got ${crossStudy.status})`);
  await crossStudy.body?.cancel();

  const helperResponse = await fetch(`${env.base}/api/word-addin/studies/${current.id}/patient-record`, {
    headers: { Authorization: `Bearer ${launch.token}` }
  });
  assert.equal(helperResponse.status, 200);
  const helper = await helperResponse.json();
  assert.equal(helper.record.patient.patient_code, record.patient.patient_code);
  assert.ok(helper.record.visits.length >= 2, 'helper sees every visit');
  assert.equal(helper.permissions.view_patient_record, true);

  // Prior approved report text can be copied from the helper, read-only.
  const copyRes = await fetch(`${env.base}/api/word-addin/studies/${current.id}/patient-record/prior-report/${priorId}`, {
    headers: { Authorization: `Bearer ${launch.token}` }
  });
  assert.equal(copyRes.status, 200);
  const copyData = await copyRes.json();
  assert.match(copyData.prior.report_plain_text, /No active disease/);
  assert.equal(copyData.prior.immutable, true);

  // Approval eligibility is enforced at the SHARED write boundary, so the
  // browser route now refuses exactly what the Word Helper already refused:
  // no note may be appended under an already-approved report. Previously the
  // browser created the row and merely marked it frozen, which meant the same
  // operation succeeded or failed depending on which client asked.
  const addendum = await env.call(`/api/patients/${patient.id}/medical-record/notes`, {
    cookie: doctor, method: 'POST', expected: 409,
    body: { body: 'addendum after approval', study_id: priorId }
  });
  assert.match(addendum.data.error, /معتمد|مقفل/, 'the approval gate explains itself');
  const leaked = await env.all(
    "SELECT COUNT(*) AS c FROM patient_clinical_notes WHERE body = 'addendum after approval'"
  );
  assert.equal(Number(leaked[0].c), 0, 'no note row is written under an approved report');
  // The approved report itself is untouched, byte for byte.
  const reportStillIntact = await env.all('SELECT report_text FROM studies WHERE id = ?', [priorId]);
  assert.match(reportStillIntact[0].report_text, /No active disease/);
});

// ── 4. Documents are correctly linked to their patient and visit ─────────────
test('medical documents are linked to their patient and visit and validated by content', { timeout: 90000 }, async (t) => {
  const devKeys = makeEd25519KeyPair();
  const uploadsDir = makeUploadsDir(t);
  const env = await startTestServer(t, { RIS_LICENSE_PUBLIC_KEY: devKeys.publicKey, RIS_UPLOADS_DIR: uploadsDir });
  const admin = await env.login('admin', 'testadmin');
  await activateLicense(env, admin, devKeys, ['prior_studies_archive'], 'clinic');

  const patient = (await env.call('/api/patients', {
    cookie: admin, method: 'POST', expected: 201, body: { full_name: 'مريضة المستندات', age: 30, gender: 'أنثى' }
  })).data;
  const visit = await registerVisit(env, admin, { patient_id: patient.id, modality: 'CLINIC', study_name: 'Consultation', price: 200, paid_amount: 200 });

  const uploaded = await uploadDocuments(env, admin, patient.id, [
    ['labs-2025.pdf', 'application/pdf', MINIMAL_PDF],
    ['scan.png', 'image/png', TINY_PNG],
    ['referral.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', TINY_DOCX]
  ], { study_id: visit.id, category: 'lab_report', notes: 'تحاليل خارجية' });
  assert.equal(uploaded.status, 201, JSON.stringify(uploaded.data));
  assert.equal(uploaded.data.created.length, 3);

  const rows = await env.all('SELECT patient_id, study_id, category, notes, mime_type FROM patient_attachments ORDER BY id');
  assert.equal(rows.length, 3);
  for (const row of rows) {
    assert.equal(row.patient_id, patient.id, 'every attachment records its patient id');
    assert.equal(row.study_id, visit.id, 'every attachment records its visit/study id');
    assert.equal(row.category, 'lab_report');
    assert.equal(row.notes, 'تحاليل خارجية');
  }
  assert.ok(rows.some((r) => r.mime_type === 'application/pdf'));
  assert.ok(rows.some((r) => r.mime_type === 'image/png'));
  assert.ok(rows.some((r) => r.mime_type.includes('wordprocessingml')), 'Word documents are accepted and typed');

  // Executable / arbitrary binaries are rejected by magic-byte sniffing, even
  // when the declared extension and mimetype claim PDF.
  const exe = await uploadDocuments(env, admin, patient.id,
    [['payload.pdf', 'application/pdf', Buffer.concat([Buffer.from('MZ'), Buffer.alloc(200, 0x41)])]]);
  assert.equal(exe.status, 400);
  assert.match(exe.data.error, /لا يطابق/);

  // An executable extension is rejected by the filter even when the bytes are a ZIP.
  const exeExt = await uploadDocuments(env, admin, patient.id,
    [['payload.exe', 'application/octet-stream', TINY_DOCX]]);
  assert.equal(exeExt.status, 400);

  // Attaching to a study that belongs to a DIFFERENT patient is refused.
  const otherPatient = (await env.call('/api/patients', {
    cookie: admin, method: 'POST', expected: 201, body: { full_name: 'مريض آخر', age: 20, gender: 'ذكر' }
  })).data;
  const badLink = await uploadDocuments(env, admin, otherPatient.id,
    [['x.pdf', 'application/pdf', MINIMAL_PDF]], { study_id: visit.id });
  assert.equal(badLink.status, 400);

  // Files landed under the managed patient-history root only.
  const historyDir = path.join(uploadsDir, 'patient-history', String(patient.id));
  assert.ok(fs.existsSync(historyDir));
  assert.equal(fs.readdirSync(historyDir).length, 3);

  // Rename / recategorize / annotate a document (audited).
  const attachmentId = uploaded.data.created[0].id;
  const renamed = await env.call(`/api/patients/${patient.id}/medical-record/attachments/${attachmentId}`, {
    cookie: admin, method: 'PUT', expected: 200,
    body: { title: 'تحاليل يناير', category: 'clinical_note', notes: 'مراجعة مع الطبيب' }
  });
  assert.equal(renamed.data.attachment.title, 'تحاليل يناير');
  assert.equal(renamed.data.attachment.category, 'clinical_note');

  const auditRows = await env.all('SELECT action FROM patient_record_audit WHERE patient_id = ? ORDER BY id', [patient.id]);
  assert.ok(auditRows.some((r) => r.action === 'attachment_updated'), 'document rename is audited');
});

// ── 5. Permission enforcement is server-side (not just hidden buttons) ───────
test('granular permissions, department boundaries and licensing are enforced by the API', { timeout: 120000 }, async (t) => {
  const devKeys = makeEd25519KeyPair();
  const env = await startTestServer(t, { RIS_LICENSE_PUBLIC_KEY: devKeys.publicKey, RIS_UPLOADS_DIR: makeUploadsDir(t) });
  const admin = await env.login('admin', 'testadmin');
  await activateLicense(env, admin, devKeys, ['prior_studies_archive'], 'polyclinic');

  // Two doctors in different departments; records live in one polyclinic DB.
  await createStaff(env, admin, 'doctor', 'raddoc');
  const labDoctor = await createStaff(env, admin, 'doctor', 'labdoc');
  const radId = (await env.all("SELECT id FROM users WHERE username='raddoc'"))[0].id;
  const labId = (await env.all("SELECT id FROM users WHERE username='labdoc'"))[0].id;

  // A polyclinic assigns each account its own department (admin-managed). The
  // radiology doctor is NOT restricted here so the lab doctor's redaction is
  // proven against a real department boundary rather than an absent one.
  await env.call(`/api/users/${labId}/record-permissions`, {
    cookie: admin, method: 'PUT', expected: 200,
    body: { permissions: {}, department: 'lab' }
  });

  const patient = (await env.call('/api/patients', {
    cookie: admin, method: 'POST', expected: 201, body: { full_name: 'مريض المجمع', age: 60, gender: 'ذكر' }
  })).data;
  const radVisit = await registerVisit(env, admin, { patient_id: patient.id, modality: 'CT', study_name: 'CT Abdomen', price: 0, paid_amount: 0, performing_provider_id: radId });
  const labVisit = await registerVisit(env, admin, { patient_id: patient.id, modality: 'LAB', study_name: 'CBC', price: 0, paid_amount: 0, performing_provider_id: labId, clinical_data: { department: 'lab', lab_rows: [{ test_name: 'Hb', result: '13.5', unit: 'g/dL', normal_range: '12 - 16' }] } });

  // Default (no cross-department permission): the lab doctor sees their own
  // department and the radiology department's content is redacted, not merely
  // hidden by the interface.
  const labView = (await env.call(`/api/patients/${patient.id}/medical-record`, { cookie: labDoctor })).data.record;
  assert.equal(labView.cross_department_access, false);
  const radExamInLabView = labView.examinations.find((e) => e.id === radVisit.id);
  assert.equal(radExamInLabView.restricted_department, true, 'other-department exam is flagged restricted');
  assert.equal(radExamInLabView.report_summary, '', 'restricted department report text is withheld server-side');
  assert.deepEqual(radExamInLabView.structured, {});
  assert.equal(radExamInLabView.attachments.length, 0);
  // The lab doctor's OWN department stays fully readable — the boundary hides
  // other departments, not the user's own clinical content.
  const ownExam = labView.examinations.find((e) => e.id === labVisit.id);
  assert.equal(ownExam.restricted_department, false);
  assert.equal(ownExam.department, 'lab');
  assert.equal(ownExam.structured.lab_rows[0].result, '13.5');
  assert.equal(ownExam.structured.lab_rows[0].flag, 'normal', 'server-side lab flag preserved for the owning department');
  assert.equal(labView.lab_results.some((r) => r.study_id === labVisit.id), true, 'own lab results stay structured');

  // Granting view_cross_department widens the SAME record (audited change).
  const grant = await env.call(`/api/users/${labId}/record-permissions`, {
    cookie: admin, method: 'PUT', expected: 200,
    body: { permissions: { view_cross_department: true } }
  });
  assert.equal(grant.data.record_permissions.view_cross_department, true);
  const widened = (await env.call(`/api/patients/${patient.id}/medical-record`, { cookie: labDoctor })).data.record;
  assert.equal(widened.cross_department_access, true);
  assert.equal(widened.examinations.find((e) => e.id === radVisit.id).restricted_department, false);

  // Revoke clinical-note viewing: the API returns 403 even though the browser
  // could ask for it directly.
  await env.call(`/api/users/${labId}/record-permissions`, {
    cookie: admin, method: 'PUT', expected: 200,
    body: { permissions: { view_clinical_notes: false, add_clinical_notes: false } }
  });
  const notesDenied = await env.call(`/api/patients/${patient.id}/medical-record/notes`, { cookie: labDoctor, expected: 403 });
  assert.equal(notesDenied.data.code, 'RECORD_PERMISSION_DENIED');
  assert.equal(notesDenied.data.permission, 'view_clinical_notes');
  const addDenied = await env.call(`/api/patients/${patient.id}/medical-record/notes`, {
    cookie: labDoctor, method: 'POST', expected: 403, body: { body: 'should never be saved' }
  });
  assert.equal(addDenied.data.permission, 'add_clinical_notes');

  // Revoke "view patient record" entirely: even the card is refused.
  await env.call(`/api/users/${labId}/record-permissions`, {
    cookie: admin, method: 'PUT', expected: 200, body: { permissions: { view_patient_record: false } }
  });
  const cardDenied = await env.call(`/api/patients/${patient.id}/medical-record`, { cookie: labDoctor, expected: 403 });
  assert.equal(cardDenied.data.permission, 'view_patient_record');

  // Reception never gets clinical notes by default.
  const reception = await createStaff(env, admin, 'reception', 'rec1');
  const receptionNotes = await env.call(`/api/patients/${patient.id}/medical-record`, { cookie: reception, expected: 200 });
  assert.equal(receptionNotes.data.record.notes.length, 0, 'reception cannot read clinical notes');
  assert.equal((await env.call(`/api/patients/${patient.id}/medical-record/notes`, { cookie: reception, expected: 403 })).data.code, 'RECORD_PERMISSION_DENIED');

  // Unknown permission keys are dropped, never stored.
  const junk = await env.call(`/api/users/${labId}/record-permissions`, {
    cookie: admin, method: 'PUT', expected: 200,
    body: { permissions: { __proto__polluted: true, view_patient_record: true } }
  });
  assert.equal(Object.prototype.hasOwnProperty.call(junk.data.record_permission_overrides, '__proto__polluted'), false);

  // Permissions can never bypass licensing: an expired/trial license still
  // blocks the paid attachment archive even for a fully-permissioned admin.
  const trialEnv = await startTestServer(t, { RIS_LICENSE_PUBLIC_KEY: devKeys.publicKey, RIS_UPLOADS_DIR: makeUploadsDir(t) });
  const trialAdmin = await trialEnv.login('admin', 'testadmin');
  const trialPatient = (await trialEnv.call('/api/patients', {
    cookie: trialAdmin, method: 'POST', expected: 201, body: { full_name: 'مريض ترخيص', age: 22, gender: 'ذكر' }
  })).data;
  const trialUpload = await uploadDocuments(trialEnv, trialAdmin, trialPatient.id, [['a.pdf', 'application/pdf', MINIMAL_PDF]]);
  assert.equal(trialUpload.status, 403);
  assert.equal(trialUpload.data.code, 'FEATURE_NOT_LICENSED', 'licensing outranks permissions');
});

// ── 6. All five licensed modes keep their existing workflow ──────────────────
test('every facility mode keeps its workflow while exposing the shared record', { timeout: 150000 }, async (t) => {
  const modes = [
    { mode: 'radiology', modality: 'CT', study: 'CT Brain' },
    { mode: 'lab', modality: 'LAB', study: 'CBC' },
    { mode: 'clinic', modality: 'CLINIC', study: 'Consultation' },
    { mode: 'physio', modality: 'PHYSIO', study: 'Physiotherapy session' },
    { mode: 'polyclinic', modality: 'CLINIC', study: 'Polyclinic consultation' }
  ];

  for (const spec of modes) {
    const devKeys = makeEd25519KeyPair();
    const env = await startTestServer(t, { RIS_LICENSE_PUBLIC_KEY: devKeys.publicKey, RIS_UPLOADS_DIR: makeUploadsDir(t) });
    try {
      const admin = await env.login('admin', 'testadmin');
      const license = await activateLicense(env, admin, devKeys, [], spec.mode);
      assert.equal(license.facility_mode, spec.mode);

      const patient = (await env.call('/api/patients', {
        cookie: admin, method: 'POST', expected: 201, body: { full_name: `مريض ${spec.mode}`, age: 35, gender: 'ذكر' }
      })).data;
      const visit = await registerVisit(env, admin, { patient_id: patient.id, modality: spec.modality, study_name: spec.study, price: 100, paid_amount: 100 });
      assert.equal(visit.modality, spec.modality);

      const record = (await env.call(`/api/patients/${patient.id}/medical-record`, { cookie: admin })).data.record;
      assert.equal(record.facility_mode, spec.mode);
      assert.equal(record.examinations.length, 1);
      assert.equal(record.examinations[0].department, {
        radiology: 'radiology', lab: 'lab', clinic: 'clinic', physio: 'physio', polyclinic: 'clinic'
      }[spec.mode]);
      assert.equal(record.examinations[0].licensed_department, true);

      // The Word add-in context (existing workflow) is untouched.
      const context = (await env.call(`/api/word-addin/studies/${visit.id}/context`, { cookie: admin })).data;
      assert.equal(context.study.id, visit.id);
      assert.ok(Array.isArray(context.prior_studies));

      // The facility configuration still reports the license mode.
      const config = (await env.call('/api/word-addin/config', { cookie: admin })).data;
      assert.equal(config.facility_mode, spec.mode);
    } finally {
      // startTestServer registers its own cleanup on `t`; close DB handles eagerly.
    }
  }
});

// ── 7. Existing database upgrades without data loss ─────────────────────────
test('an existing database upgrades in place without losing clinical or financial data', { timeout: 60000 }, () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ris-record-mig-'));
  const dbPath = path.join(temp, 'legacy.sqlite');
  const env = { ...process.env, RIS_DB_PATH: dbPath };
  try {
    // Phase 1: build a database that looks like the pre-upgrade schema, then
    // (simulating the customer's live install) let the new code migrate it.
    const prepare = spawnSync(process.execPath, ['-e', `
      const sqlite3 = require('sqlite3');
      const db = new sqlite3.Database(process.env.RIS_DB_PATH);
      db.serialize(() => {
        db.run("CREATE TABLE patients (id INTEGER PRIMARY KEY AUTOINCREMENT, patient_code TEXT UNIQUE NOT NULL, full_name TEXT NOT NULL, age INTEGER, gender TEXT DEFAULT 'ذكر', phone TEXT DEFAULT '', referring_doctor TEXT DEFAULT '', created_at DATETIME DEFAULT CURRENT_TIMESTAMP)");
        db.run("CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL, full_name TEXT NOT NULL, role TEXT NOT NULL, is_active INTEGER NOT NULL DEFAULT 1, must_change_password INTEGER NOT NULL DEFAULT 0, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP)");
        db.run("CREATE TABLE studies (id INTEGER PRIMARY KEY AUTOINCREMENT, accession_number TEXT UNIQUE NOT NULL, patient_id INTEGER NOT NULL, modality TEXT NOT NULL, study_name TEXT NOT NULL, price REAL NOT NULL DEFAULT 0, paid_amount REAL NOT NULL DEFAULT 0, remaining_amount REAL NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'completed', payment_method TEXT NOT NULL DEFAULT 'Cash', report_text TEXT DEFAULT '', signed_by_name TEXT NOT NULL DEFAULT '', visit_id INTEGER, created_at DATETIME DEFAULT CURRENT_TIMESTAMP)");
        db.run("CREATE TABLE patient_attachments (id INTEGER PRIMARY KEY AUTOINCREMENT, patient_id INTEGER NOT NULL, study_id INTEGER, title TEXT NOT NULL, category TEXT NOT NULL DEFAULT 'prior_studies', file_path TEXT NOT NULL, mime_type TEXT NOT NULL, file_size INTEGER NOT NULL DEFAULT 0, uploaded_by INTEGER, created_at DATETIME DEFAULT CURRENT_TIMESTAMP)");
        db.run("INSERT INTO patients (patient_code, full_name, age) VALUES ('1001', 'مريض قديم', 44)");
        db.run("INSERT INTO users (username, password_hash, full_name, role) VALUES ('legacy_admin', 'x', 'Legacy Admin', 'admin')");
        db.run("INSERT INTO studies (accession_number, patient_id, modality, study_name, price, paid_amount, remaining_amount, status, report_text, visit_id) VALUES ('ACC-LEGACY-1', 1, 'CT', 'Legacy CT', 800, 500, 300, 'completed', '<p>Legacy approved report</p>', 1)");
        db.run("INSERT INTO patient_attachments (patient_id, study_id, title, category, file_path, mime_type, file_size) VALUES (1, 1, 'Legacy doc', 'prior_studies', 'patient-history/1/legacy.pdf', 'application/pdf', 1234)");
      });
      db.close();
    `], { cwd: ROOT, env, encoding: 'utf8' });
    assert.equal(prepare.status, 0, prepare.stderr);

    // Phase 2: boot the real migration twice (idempotency) and verify the data.
    const script = `
      const db = require('./database');
      (async () => {
        await db.initDatabase();
        const patient = await db.get('SELECT * FROM patients WHERE patient_code = ?', ['1001']);
        if (!patient || patient.full_name !== 'مريض قديم') throw new Error('patient lost');
        const study = await db.get('SELECT * FROM studies WHERE accession_number = ?', ['ACC-LEGACY-1']);
        if (!study || study.price !== 800 || study.remaining_amount !== 300) throw new Error('finance lost');
        if (study.report_text !== '<p>Legacy approved report</p>') throw new Error('report lost');
        if (study.status !== 'completed') throw new Error('status lost');
        const attachment = await db.get('SELECT * FROM patient_attachments WHERE title = ?', ['Legacy doc']);
        if (!attachment) throw new Error('attachment lost');
        if (attachment.notes !== '') throw new Error('notes column must default to empty string');
        const userCols = await db.all('PRAGMA table_info(users)');
        if (!userCols.some((c) => c.name === 'record_permissions_json')) throw new Error('permission column missing');
        const legacyAdmin = await db.get('SELECT * FROM users WHERE username = ?', ['legacy_admin']);
        if (legacyAdmin.record_permissions_json !== '{}') throw new Error('existing users must keep empty overrides');
        const notesTable = await db.all("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('patient_clinical_notes','patient_record_audit')");
        if (notesTable.length !== 2) throw new Error('record tables missing');
        await db.closeConnection();
      })().catch((e) => { console.error(e); process.exit(1); });
    `;
    for (const round of ['first', 'second']) {
      const result = spawnSync(process.execPath, ['-e', script], { cwd: ROOT, env, encoding: 'utf8' });
      assert.equal(result.status, 0, `${round} migration failed: ${result.stdout}\n${result.stderr}`);
    }
  } finally {
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5 });
  }
});

// ── 8. Print / share delivery capabilities are enforced server-side ──────────
test('print and share delivery permissions are enforced on the real endpoints', { timeout: 120000 }, async (t) => {
  const devKeys = makeEd25519KeyPair();
  const env = await startTestServer(t, { RIS_LICENSE_PUBLIC_KEY: devKeys.publicKey, RIS_UPLOADS_DIR: makeUploadsDir(t) });
  const admin = await env.login('admin', 'testadmin');
  await activateLicense(env, admin, devKeys, ['prior_studies_archive'], 'radiology');
  const doctor = await createStaff(env, admin, 'doctor', 'printdoc');
  const doctorId = (await env.all("SELECT id FROM users WHERE username='printdoc'"))[0].id;

  const patient = (await env.call('/api/patients', {
    cookie: admin, method: 'POST', expected: 201, body: { full_name: 'مريض الطباعة', age: 45, gender: 'ذكر' }
  })).data;
  const visit = await registerVisit(env, admin, {
    patient_id: patient.id, modality: 'CT', study_name: 'CT Brain',
    price: 0, paid_amount: 0, performing_provider_id: doctorId
  });

  // Approve the report so an approved PDF actually exists.
  await env.call(`/api/studies/${visit.id}/report`, {
    cookie: doctor, method: 'PUT', expected: 200,
    body: { status: 'completed', report_text: '<p>IMPRESSION: normal study.</p>', signature_name: 'د. سارة' }
  });
  const approved = await env.all('SELECT approved_pdf_revision FROM studies WHERE id = ?', [visit.id]);
  const revision = approved[0].approved_pdf_revision;
  assert.ok(revision, 'approved revision exists');

  // Baseline: the doctor may deliver the approved document.
  const allowed = await fetch(`${env.base}/api/studies/${visit.id}/approved-pdf?v=${encodeURIComponent(revision)}`, {
    headers: { cookie: doctor }
  });
  assert.equal(allowed.status, 200, 'default role grants print_documents');
  await allowed.arrayBuffer();

  // Revoke print_documents: the SAME URL is refused by the server, not the UI.
  const revokePrint = await env.call(`/api/users/${doctorId}/record-permissions`, {
    cookie: admin, method: 'PUT', expected: 200, body: { permissions: { print_documents: false } }
  });
  assert.equal(revokePrint.data.record_permissions.print_documents, false);

  const denied = await fetch(`${env.base}/api/studies/${visit.id}/approved-pdf?v=${encodeURIComponent(revision)}`, {
    headers: { cookie: doctor }
  });
  assert.equal(denied.status, 403, 'print_documents is enforced on the delivery route');
  const deniedBody = await denied.json();
  assert.equal(deniedBody.code, 'RECORD_PERMISSION_DENIED');
  assert.equal(deniedBody.permission, 'print_documents');

  const deniedComprehensive = await fetch(`${env.base}/api/studies/${visit.id}/comprehensive-pdf`, {
    headers: { cookie: doctor }
  });
  assert.equal(deniedComprehensive.status, 403, 'the unified print file is gated too');
  await deniedComprehensive.body?.cancel();

  // The refusal is audited against the patient.
  const deniedAudit = await env.all(
    "SELECT action, permission FROM patient_record_audit WHERE patient_id = ? AND action = 'document_print_denied'",
    [patient.id]
  );
  assert.ok(deniedAudit.length >= 1, 'a refused print is recorded in the audit trail');
  assert.equal(deniedAudit[0].permission, 'print_documents');

  // Revoke share_documents: the existing WhatsApp delivery mechanism is closed.
  await env.call(`/api/users/${doctorId}/record-permissions`, {
    cookie: admin, method: 'PUT', expected: 200, body: { permissions: { share_documents: false } }
  });
  const shareDenied = await env.call(`/api/studies/${visit.id}/whatsapp-sent`, { cookie: doctor, method: 'POST', expected: 403 });
  assert.equal(shareDenied.data.permission, 'share_documents');
  const shareAudit = await env.all(
    "SELECT action FROM patient_record_audit WHERE patient_id = ? AND action = 'document_share_denied'",
    [patient.id]
  );
  assert.ok(shareAudit.length >= 1, 'a refused share is recorded in the audit trail');

  // Restoring the permissions restores delivery, and the approved bytes were
  // never altered by any of the refusals.
  await env.call(`/api/users/${doctorId}/record-permissions`, {
    cookie: admin, method: 'PUT', expected: 200,
    body: { permissions: { print_documents: true, share_documents: true } }
  });
  const restored = await fetch(`${env.base}/api/studies/${visit.id}/approved-pdf?v=${encodeURIComponent(revision)}`, {
    headers: { cookie: doctor }
  });
  assert.equal(restored.status, 200, 'delivery works again once the permission is restored');
  await restored.arrayBuffer();
  const shareRestored = await env.call(`/api/studies/${visit.id}/whatsapp-sent`, { cookie: doctor, method: 'POST', expected: 200 });
  assert.equal(shareRestored.data.id, visit.id);
  const revisionAfter = await env.all('SELECT approved_pdf_revision, report_text FROM studies WHERE id = ?', [visit.id]);
  assert.equal(revisionAfter[0].approved_pdf_revision, revision, 'approved revision untouched');
  assert.match(revisionAfter[0].report_text, /normal study/);
});

// ── UI wiring: the Smart Helper exposes the permanent record sections ────────
test('the Smart Helper markup and script wire the permanent record without touching the Word bridge', () => {
  const indexPath = path.join(ROOT, 'public', 'word-addin', 'index.html');
  const html = fs.readFileSync(indexPath, 'utf8');
  const dom = new JSDOM(html, { url: 'http://localhost/word-addin/index.html', runScripts: 'outside-only' });
  const doc = dom.window.document;

  // The five required sections exist as reachable controls.
  assert.ok(doc.getElementById('tabBtnRecord'), 'record tab button exists');
  assert.equal(doc.getElementById('panelRecord').hidden, true, 'record panel starts hidden');
  for (const tab of ['card', 'history', 'visits', 'documents']) {
    assert.ok(doc.querySelector(`[data-record-tab="${tab}"]`), `record sub-tab ${tab} exists`);
  }
  for (const pane of ['card', 'history', 'visits', 'documents']) {
    assert.ok(doc.querySelector(`[data-record-pane="${pane}"]`), `record pane ${pane} exists`);
  }
  assert.ok(doc.getElementById('recordNoteBody'), 'clinical note editor present');

  // Existing tabs are intact.
  for (const tab of ['templates', 'snippets', 'priors']) {
    assert.ok(doc.querySelector(`[data-addin-tab="${tab}"]`), `${tab} tab still present`);
  }

  // The taskpane calls the real record endpoints and never bypasses the token.
  const taskpane = fs.readFileSync(path.join(ROOT, 'public', 'word-addin', 'taskpane.js'), 'utf8');
  assert.match(taskpane, /\/api\/word-addin\/studies\/\$\{state\.studyId\}\/patient-record/, 'record endpoint is study-scoped');
  assert.match(taskpane, /patient-documents\/\$\{attachmentId\}/, 'documents stream through the token-authenticated route');
  assert.match(taskpane, /patient_record/, 'record quick action registered');

  // Word Helper architecture is untouched: no new bridge endpoints or ports.
  const bridge = fs.readFileSync(path.join(ROOT, 'desktop-listener', 'com-bridge.js'), 'utf8');
  assert.doesNotMatch(bridge, /patient-record|medical-record/, 'COM bridge is untouched');

  // The doctor page got a read-only entry point backed by the same API.
  const doctorHtml = fs.readFileSync(path.join(ROOT, 'public', 'doctor.html'), 'utf8');
  assert.match(doctorHtml, /docOpenRecordBtn/, 'doctor screen exposes the record button');
  assert.match(doctorHtml, /patient-record-ui\.js/, 'doctor screen loads the record viewer');
  const viewer = fs.readFileSync(path.join(ROOT, 'public', 'patient-record-ui.js'), 'utf8');
  assert.match(viewer, /\/api\/patients\/\$\{encodeURIComponent\(patientId\)\}\/medical-record/, 'viewer uses the record API');
  // The viewer mirrors the server-resolved permissions instead of offering
  // buttons the API would refuse (the API stays the only control).
  assert.match(viewer, /function can\(record, key\)/, 'viewer reads the server permission map');
  assert.match(viewer, /can\(record, 'download_attachments'\)/, 'download link is permission-mirrored');
  assert.match(viewer, /can\(record, 'view_attachments'\)/, 'preview link is permission-mirrored');

  // Admin screen exposes the granular permission editor.
  const adminHtml = fs.readFileSync(path.join(ROOT, 'public', 'admin.html'), 'utf8');
  assert.match(adminHtml, /recordPermissionsModal/);
  assert.match(adminHtml, /\/api\/users\/\$\{encodeURIComponent\(permissionState\.user\.id\)\}\/record-permissions/);
});

// ═══════════════════════════════════════════════════════════════════════════
// Regression tests for the confirmed review defects.
//
// Every test below reproduces a defect that was CONFIRMED against the code
// before it was fixed, and asserts the server refuses the operation. They are
// written as negative authorization / concurrency tests: passing means the
// bypass is closed, and each one fails if the corresponding check is removed.
// ═══════════════════════════════════════════════════════════════════════════

// Two departments in one polyclinic, each doctor assigned to their own study,
// with a document attached to the RADIOLOGY study.
async function makePolyclinicFixture(t, { features = ['prior_studies_archive'] } = {}) {
  const devKeys = makeEd25519KeyPair();
  const env = await startTestServer(t, { RIS_LICENSE_PUBLIC_KEY: devKeys.publicKey, RIS_UPLOADS_DIR: makeUploadsDir(t) });
  const admin = await env.login('admin', 'testadmin');
  await activateLicense(env, admin, devKeys, features, 'polyclinic');
  const radDoc = await createStaff(env, admin, 'doctor', 'raddoc');
  const labDoc = await createStaff(env, admin, 'doctor', 'labdoc');
  const radId = (await env.all("SELECT id FROM users WHERE username='raddoc'"))[0].id;
  const labId = (await env.all("SELECT id FROM users WHERE username='labdoc'"))[0].id;
  await env.call(`/api/users/${labId}/record-permissions`, {
    cookie: admin, method: 'PUT', expected: 200, body: { permissions: {}, department: 'lab' }
  });
  await env.call(`/api/users/${radId}/record-permissions`, {
    cookie: admin, method: 'PUT', expected: 200, body: { permissions: {}, department: 'radiology' }
  });
  const patient = (await env.call('/api/patients', {
    cookie: admin, method: 'POST', expected: 201,
    body: { full_name: 'مريض المجمع المشترك', age: 58, gender: 'ذكر' }
  })).data;
  const radVisit = await registerVisit(env, admin, {
    patient_id: patient.id, modality: 'CT', study_name: 'CT Chest',
    price: 500, paid_amount: 500, performing_provider_id: radId,
    clinical_data: { diagnosis: 'radiology-only diagnosis' }
  });
  const labVisit = await registerVisit(env, admin, {
    patient_id: patient.id, modality: 'LAB', study_name: 'CBC',
    price: 100, paid_amount: 100, performing_provider_id: labId,
    clinical_data: {
      department: 'lab',
      lab_rows: [{ test_name: 'Hb', result: '13.1', unit: 'g/dL' }],
      // A diagnosis on the OTHER visit so the derived-array narrowing is
      // genuinely exercised (an empty array would make the assertion vacuous).
      diagnosis: 'lab-visit diagnosis',
      medications: [{ name: 'حديد', dose: '1 قرص' }]
    }
  });
  // A document on the radiology study.
  const up = await uploadDocuments(env, admin, patient.id, [
    ['ct-report.pdf', 'application/pdf', MINIMAL_PDF]
  ], { study_id: radVisit.id, category: 'radiology_report', title: 'تقرير أشعة سري' });
  assert.equal(up.status, 201, JSON.stringify(up.data));
  const attachmentId = up.data.created[0].id;
  return { env, admin, radDoc, labDoc, radId, labId, patient, radVisit, labVisit, attachmentId, devKeys };
}

test('REGRESSION: revoking view_previous_visits removes reports, derived clinical data, notes and attachments — not just the visit list', { timeout: 120000 }, async (t) => {
  // SAME department across both visits, so department redaction is NOT what is
  // being tested: the previous-visit permission is the only control, which is
  // exactly the case the original defect left open.
  const devKeys = makeEd25519KeyPair();
  const env = await startTestServer(t, { RIS_LICENSE_PUBLIC_KEY: devKeys.publicKey, RIS_UPLOADS_DIR: makeUploadsDir(t) });
  const admin = await env.login('admin', 'testadmin');
  await activateLicense(env, admin, devKeys, ['prior_studies_archive'], 'radiology');
  const doctor = await createStaff(env, admin, 'doctor', 'pvdoctor');
  const doctorId = (await env.all("SELECT id FROM users WHERE username='pvdoctor'"))[0].id;

  const patient = (await env.call('/api/patients', {
    cookie: admin, method: 'POST', expected: 201, body: { full_name: 'مريض الزيارات', age: 47, gender: 'ذكر' }
  })).data;

  // Visit 1 (older): a CT with a diagnosis + prescription.
  const oldVisit = await registerVisit(env, admin, {
    patient_id: patient.id, modality: 'CT', study_name: 'CT Old', price: 200, paid_amount: 200,
    performing_provider_id: doctorId,
    clinical_data: { diagnosis: 'OLD VISIT DIAGNOSIS', medications: [{ name: 'قديم', dose: '1' }] }
  });
  // The note is written BEFORE the report is approved: approval eligibility is
  // enforced at the shared write boundary, so a note can no longer be appended
  // under an already-finalized report (see the approval test above).
  await env.call(`/api/patients/${patient.id}/medical-record/notes`, {
    cookie: admin, method: 'POST', expected: 201, body: { body: 'old visit note', study_id: oldVisit.id }
  });
  await env.call(`/api/studies/${oldVisit.id}/report`, {
    cookie: doctor, method: 'PUT', expected: 200,
    body: { status: 'completed', report_text: '<p>IMPRESSION: old visit secret</p>', signature_name: 'د. س' }
  });
  // Visit 2 (current): a different CT.
  const newVisit = await registerVisit(env, admin, {
    patient_id: patient.id, modality: 'CT', study_name: 'CT New', price: 300, paid_amount: 100,
    performing_provider_id: doctorId,
    clinical_data: { diagnosis: 'CURRENT VISIT DIAGNOSIS' }
  });
  // A document on the OLD visit.
  const up = await uploadDocuments(env, admin, patient.id, [['old.pdf', 'application/pdf', MINIMAL_PDF]], {
    study_id: oldVisit.id, category: 'radiology_report', title: 'old visit document'
  });
  assert.equal(up.status, 201);

  // Baseline with full permission: everything is visible.
  const full = (await env.call(`/api/patients/${patient.id}/medical-record?study_id=${newVisit.id}`, { cookie: doctor })).data.record;
  assert.equal(full.visits.length, 2);
  assert.equal(full.diagnoses.some((d) => d.text === 'OLD VISIT DIAGNOSIS'), true);
  assert.equal(full.reports.some((r) => r.study_id === oldVisit.id), true);

  // Revoke "view previous visits" and scope to the current study.
  await env.call(`/api/users/${doctorId}/record-permissions`, {
    cookie: admin, method: 'PUT', expected: 200, body: { permissions: { view_previous_visits: false } }
  });
  const scoped = (await env.call(`/api/patients/${patient.id}/medical-record?study_id=${newVisit.id}`, { cookie: doctor })).data.record;

  // Only the selected visit remains…
  assert.equal(scoped.visits.length, 1);
  assert.equal(scoped.visits[0].visit_id, newVisit.visit_id, 'the SELECTED visit, not the newest one');
  assert.equal(scoped.examinations.length, 1);
  assert.equal(scoped.examinations[0].id, newVisit.id);
  // …and EVERY historical projection is narrowed with it.
  assert.equal(scoped.diagnoses.some((d) => d.text === 'OLD VISIT DIAGNOSIS'), false, 'other-visit diagnoses withheld');
  assert.equal(scoped.prescriptions.some((p) => p.study_id === oldVisit.id), false, 'other-visit prescriptions withheld');
  assert.equal(scoped.reports.some((r) => r.study_id === oldVisit.id), false, 'other-visit reports withheld');
  assert.equal(scoped.notes.some((n) => n.study_id === oldVisit.id), false, 'other-visit notes withheld');
  assert.equal(scoped.attachments.some((a) => a.title === 'old visit document'), false, 'other-visit documents withheld');
  // The current visit's own content survives.
  assert.equal(scoped.diagnoses.some((d) => d.text === 'CURRENT VISIT DIAGNOSIS'), true);

  // Selecting the OLDER study scopes to THAT visit instead.
  const older = (await env.call(`/api/patients/${patient.id}/medical-record?study_id=${oldVisit.id}`, { cookie: doctor })).data.record;
  assert.equal(older.examinations.length, 1);
  assert.equal(older.examinations[0].id, oldVisit.id, 'the current visit follows the selected study');
  assert.equal(older.diagnoses.some((d) => d.text === 'CURRENT VISIT DIAGNOSIS'), false);
});

test('REGRESSION: previous-visit denial is enforced identically inside the Word Smart Helper', { timeout: 120000 }, async (t) => {
  const f = await makePolyclinicFixture(t);
  const { env, admin, radDoc, radId, patient, radVisit, labVisit } = f;
  await env.call(`/api/patients/${patient.id}/medical-record/notes`, {
    cookie: admin, method: 'POST', expected: 201, body: { body: 'lab-visit note', study_id: labVisit.id }
  });
  // The study must still be open for editing to mint a launch token, so the
  // token is taken first, then the permission is revoked and the SAME token is
  // reused — which is exactly the "still-valid token" case that matters.
  const launch = (await env.call(`/api/studies/${radVisit.id}/word-launch-token`, {
    cookie: radDoc, method: 'POST', expected: 201, body: { signature_name: 'د. ر' }
  })).data;
  await env.call(`/api/users/${radId}/record-permissions`, {
    cookie: admin, method: 'PUT', expected: 200, body: { permissions: { view_previous_visits: false }, department: 'radiology' }
  });
  const res = await fetch(`${env.base}/api/word-addin/studies/${radVisit.id}/patient-record`, {
    headers: { Authorization: `Bearer ${launch.token}` }
  });
  assert.equal(res.status, 200);
  const helper = await res.json();
  assert.equal(helper.record.examinations.length, 1, 'helper is scoped to the current study too');
  assert.equal(helper.record.examinations[0].id, radVisit.id);
  assert.equal(helper.record.lab_results.length, 0);
  assert.equal(helper.record.reports.filter((r) => r.study_id === labVisit.id).length, 0);
  assert.equal(helper.record.attachments.filter((a) => a.study_id === labVisit.id).length, 0);
});

test('REGRESSION: department restrictions hold across attachments, physio plans, derived clinical data, notes and audit', { timeout: 150000 }, async (t) => {
  const f = await makePolyclinicFixture(t);
  const { env, admin, labDoc, labId, patient, radVisit, attachmentId } = f;

  // A physiotherapy plan with a sensitive diagnosis note. Seeded directly:
  // the creation flow is licence-gated per facility mode and is not what this
  // test is asserting — the record PROJECTION is.
  await env.run(
    `INSERT INTO physio_packages (patient_id, package_code, package_name, diagnosis_notes, total_sessions, used_sessions, remaining_sessions)
     VALUES (?, 'PKG-TEST', 'خطة تأهيل', 'physio secret diagnosis', 10, 0, 10)`,
    [patient.id]
  );

  // ── Lab doctor, no cross-department grant ────────────────────────────────
  const labView = (await env.call(`/api/patients/${patient.id}/medical-record`, { cookie: labDoc })).data.record;
  assert.equal(labView.examinations.find((e) => e.id === radVisit.id).restricted_department, true);
  assert.equal(labView.examinations.find((e) => e.id === radVisit.id).report_summary, '');

  // Top-level attachment projection must not leak the CT document.
  assert.equal(labView.attachments.some((a) => Number(a.id) === Number(attachmentId)), false,
    'restricted attachment metadata is not in the top-level record');
  assert.equal(labView.attachments.some((a) => a.title === 'تقرير أشعة سري'), false);

  // Physiotherapy plans are department content.
  assert.equal(JSON.stringify(labView.physiotherapy_packages || []).includes('physio secret diagnosis'), false,
    'physio plan is not exposed to a non-physio caller');

  // The derived arrays stay clean too.
  assert.equal(labView.diagnoses.some((d) => d.study_id === radVisit.id), false);

  // ── Attachment routes: list, bytes, metadata write ───────────────────────
  const list = await env.call(`/api/patients/${patient.id}/attachments`, { cookie: labDoc });
  assert.equal(list.data.attachments.some((a) => Number(a.id) === Number(attachmentId)), false,
    'the attachment LIST excludes the other department');

  const bytes = await fetch(`${env.base}/api/patient-attachments/${attachmentId}/file`, { headers: { cookie: labDoc } });
  assert.equal(bytes.status, 403, 'the attachment BYTES are refused');
  const bytesBody = await bytes.json();
  assert.equal(bytesBody.code, 'RECORD_DEPARTMENT_DENIED');

  const rename = await env.call(`/api/patients/${patient.id}/medical-record/attachments/${attachmentId}`, {
    cookie: labDoc, method: 'PUT', expected: 403, body: { title: 'hijacked' }
  });
  assert.equal(rename.status, 403, 'another department document cannot be renamed');
  assert.equal(rename.data.code, 'RECORD_DEPARTMENT_DENIED');

  // ── Note reads: a note authored in radiology is not readable by lab ──────
  await env.call(`/api/patients/${patient.id}/medical-record/notes`, {
    cookie: admin, method: 'POST', expected: 201, body: { body: 'radiology confidential note', study_id: radVisit.id }
  });
  const notes = await env.call(`/api/patients/${patient.id}/medical-record/notes`, { cookie: labDoc });
  assert.equal(notes.data.notes.some((n) => n.body.includes('radiology confidential')), false,
    'department-scoped note reads');

  // ── Note WRITES: cannot attach or edit across departments ───────────────
  const crossAdd = await env.call(`/api/patients/${patient.id}/medical-record/notes`, {
    cookie: labDoc, method: 'POST', expected: 403, body: { body: 'unauthorized write', study_id: radVisit.id }
  });
  assert.equal(crossAdd.status, 403);
  assert.equal(crossAdd.data.code, 'RECORD_DEPARTMENT_DENIED');

  // ── Audit route: department scope applies here as well ──────────────────
  const audit = await env.call(`/api/patients/${patient.id}/medical-record/audit`, { cookie: labDoc });
  if (audit.status === 200) {
    const leaked = (audit.data.entries || []).some((e) => Number(e.study_id) === Number(radVisit.id));
    assert.equal(leaked, false, 'audit entries do not describe other departments');
  }

  // Granting cross-department READ widens reads but never the write scope.
  await env.call(`/api/users/${labId}/record-permissions`, {
    cookie: admin, method: 'PUT', expected: 200,
    body: { permissions: { view_cross_department: true }, department: 'lab' }
  });
  const widened = (await env.call(`/api/patients/${patient.id}/medical-record`, { cookie: labDoc })).data.record;
  assert.equal(widened.examinations.find((e) => e.id === radVisit.id).restricted_department, false);
  const readBytes = await fetch(`${env.base}/api/patient-attachments/${attachmentId}/file`, { headers: { cookie: labDoc } });
  assert.equal(readBytes.status, 200, 'cross-department read opens the bytes');
  await readBytes.arrayBuffer();
});

test('REGRESSION: a doctor without record access cannot read a patient audit trail (strict provider privacy)', { timeout: 120000 }, async (t) => {
  const devKeys = makeEd25519KeyPair();
  const env = await startTestServer(t, { RIS_LICENSE_PUBLIC_KEY: devKeys.publicKey, RIS_UPLOADS_DIR: makeUploadsDir(t) });
  const admin = await env.login('admin', 'testadmin');
  await activateLicense(env, admin, devKeys, ['prior_studies_archive'], 'radiology');
  // Turn ON strict provider privacy.
  await env.call('/api/admin/feature-toggles', {
    cookie: admin, method: 'PUT', body: { strict_provider_privacy: true }
  });

  const owner = await createStaff(env, admin, 'doctor', 'owner');
  const outsider = await createStaff(env, admin, 'doctor', 'outsider');
  const ownerId = (await env.all("SELECT id FROM users WHERE username='owner'"))[0].id;
  const patient = (await env.call('/api/patients', {
    cookie: admin, method: 'POST', expected: 201, body: { full_name: 'مريض الخصوصية', age: 33, gender: 'ذكر' }
  })).data;
  await registerVisit(env, admin, {
    patient_id: patient.id, modality: 'CT', study_name: 'CT Head',
    price: 0, paid_amount: 0, performing_provider_id: ownerId
  });

  // The outsider is blocked from the record itself…
  const recordRes = await fetch(`${env.base}/api/patients/${patient.id}/medical-record`, { headers: { cookie: outsider } });
  assert.equal(recordRes.status, 403);
  await recordRes.arrayBuffer();
  // …and must be blocked from its audit trail too (previously it was not).
  const auditRes = await fetch(`${env.base}/api/patients/${patient.id}/medical-record/audit`, { headers: { cookie: outsider } });
  const auditData = await auditRes.json();
  assert.equal(auditRes.status, 403, 'audit trail honours patient visibility');
  assert.equal(auditData.entries, undefined, 'no audit entries are returned');
  // The owning doctor still reads it.
  assert.equal((await env.call(`/api/patients/${patient.id}/medical-record/audit`, { cookie: owner })).status, 200);
});

test('REGRESSION: a doctor cannot upload to a chart strict provider privacy hides from them', { timeout: 120000 }, async (t) => {
  const devKeys = makeEd25519KeyPair();
  const env = await startTestServer(t, { RIS_LICENSE_PUBLIC_KEY: devKeys.publicKey, RIS_UPLOADS_DIR: makeUploadsDir(t) });
  const admin = await env.login('admin', 'testadmin');
  await activateLicense(env, admin, devKeys, ['prior_studies_archive'], 'radiology');
  await env.call('/api/admin/feature-toggles', { cookie: admin, method: 'PUT', body: { strict_provider_privacy: true } });
  const owner = await createStaff(env, admin, 'doctor', 'owner2');
  const outsider = await createStaff(env, admin, 'doctor', 'outsider2');
  const ownerId = (await env.all("SELECT id FROM users WHERE username='owner2'"))[0].id;
  const patient = (await env.call('/api/patients', {
    cookie: admin, method: 'POST', expected: 201, body: { full_name: 'مريض الرفع', age: 41, gender: 'أنثى' }
  })).data;
  await registerVisit(env, admin, {
    patient_id: patient.id, modality: 'CT', study_name: 'CT Pelvis', price: 0, paid_amount: 0, performing_provider_id: ownerId
  });

  const denied = await uploadDocuments(env, outsider, patient.id, [['x.pdf', 'application/pdf', MINIMAL_PDF]]);
  assert.equal(denied.status, 403, 'upload is refused for a non-assigned doctor');
  // Nothing was written.
  const rows = await env.all('SELECT COUNT(*) AS n FROM patient_attachments WHERE patient_id = ?', [patient.id]);
  assert.equal(rows[0].n, 0);

  // The assigned doctor can still upload.
  const allowed = await uploadDocuments(env, owner, patient.id, [['y.pdf', 'application/pdf', MINIMAL_PDF]]);
  assert.equal(allowed.status, 201);
});

test('REGRESSION: Word print, WhatsApp share and Office download bypasses are closed', { timeout: 150000 }, async (t) => {
  const devKeys = makeEd25519KeyPair();
  const env = await startTestServer(t, { RIS_LICENSE_PUBLIC_KEY: devKeys.publicKey, RIS_UPLOADS_DIR: makeUploadsDir(t) });
  const admin = await env.login('admin', 'testadmin');
  await activateLicense(env, admin, devKeys, ['prior_studies_archive'], 'radiology');
  const doctor = await createStaff(env, admin, 'doctor', 'gate');
  const doctorId = (await env.all("SELECT id FROM users WHERE username='gate'"))[0].id;
  const patient = (await env.call('/api/patients', {
    cookie: admin, method: 'POST', expected: 201, body: { full_name: 'مريض البوابات', age: 50, gender: 'ذكر' }
  })).data;
  const visit = await registerVisit(env, admin, {
    patient_id: patient.id, modality: 'CT', study_name: 'CT Brain',
    price: 0, paid_amount: 0, performing_provider_id: doctorId
  });
  // An Office document to test the opaque-document download gate.
  const office = await uploadDocuments(env, admin, patient.id, [
    ['referral.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', TINY_DOCX]
  ], { study_id: visit.id, category: 'referral' });
  assert.equal(office.status, 201, JSON.stringify(office.data));
  const docxId = office.data.created[0].id;

  // The launch token must be minted while the study is still editable.
  const launch = (await env.call(`/api/studies/${visit.id}/word-launch-token`, {
    cookie: doctor, method: 'POST', expected: 201, body: { signature_name: 'د. س' }
  })).data;
  await env.call(`/api/studies/${visit.id}/report`, {
    cookie: doctor, method: 'PUT', expected: 200,
    body: { status: 'completed', report_text: '<p>IMPRESSION: gated</p>', signature_name: 'د. س' }
  });

  await env.call(`/api/users/${doctorId}/record-permissions`, {
    cookie: admin, method: 'PUT', expected: 200,
    body: { permissions: { print_documents: false, share_documents: false, download_attachments: false } }
  });

  // 1. Word PDF delivery no longer bypasses print_documents.
  const printPdf = await fetch(`${env.base}/api/word-addin/studies/${visit.id}/print-pdf?token=${encodeURIComponent(launch.token)}`);
  assert.equal(printPdf.status, 403, 'Word print route honours print_documents');
  const printBody = await printPdf.json();
  assert.equal(printBody.permission, 'print_documents');

  // 2. DELIVERY to WhatsApp is refused without share_documents. Preparing a
  //    draft is part of the approval workflow; marking it sent is the actual
  //    delivery, and every delivery funnels through the outbox, so gating there
  //    closes the automatic path, the manual path and the browser handoff at
  //    once.
  const draft = (await env.call('/api/whatsapp-outbox/from-study', {
    cookie: doctor, method: 'POST', expected: 201,
    body: { study_id: visit.id, phone: '201000000000', message: 'تقرير' }
  })).data;
  const deliver = await fetch(`${env.base}/api/whatsapp-outbox/${draft.id}/sent`, {
    method: 'POST', headers: { cookie: doctor }
  });
  assert.equal(deliver.status, 403, 'delivery requires share_documents');
  const deliverBody = await deliver.json();
  assert.equal(deliverBody.permission, 'share_documents');
  // The send marker must NOT have been written — the draft is still pending.
  const [pending] = await env.all('SELECT COUNT(*) AS n FROM whatsapp_outbox WHERE id = ?', [draft.id]);
  assert.equal(pending.n, 1, 'a refused delivery leaves the draft un-sent');
  const [notMarked] = await env.all('SELECT whatsapp_sent_at FROM studies WHERE id = ?', [visit.id]);
  assert.equal(notMarked.whatsapp_sent_at, null, 'the study is not marked as shared');

  // 3. An Office document needs download_attachments even for a "preview".
  //    (This is the bypass: Content-Disposition is not an access control.)
  const docxPreview = await fetch(`${env.base}/api/patient-attachments/${docxId}/file`, { headers: { cookie: doctor } });
  assert.equal(docxPreview.status, 403, 'opaque Office preview requires the download grant');
  const docxBody = await docxPreview.json();
  assert.equal(docxBody.permission, 'download_attachments');

  // 4. Attachment bytes are never cached (a stale copy would outlive the check).
  const restored = await env.call(`/api/users/${doctorId}/record-permissions`, {
    cookie: admin, method: 'PUT', expected: 200,
    body: { permissions: { download_attachments: true } }
  });
  assert.equal(restored.status, 200);
  const ok = await fetch(`${env.base}/api/patient-attachments/${docxId}/file`, { headers: { cookie: doctor } });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('cache-control'), 'no-store', 'no shared cache may replay attachment bytes');
  await ok.arrayBuffer();
});

test('REGRESSION: a revoked sharer cannot retrieve the outbox PDF or reach the official provider', { timeout: 150000 }, async (t) => {
  const devKeys = makeEd25519KeyPair();
  const env = await startTestServer(t, {
    RIS_LICENSE_PUBLIC_KEY: devKeys.publicKey, RIS_UPLOADS_DIR: makeUploadsDir(t),
    // The provider is configured, so a request that reached it would attempt a
    // real network call and fail differently. A 403 proves the permission check
    // fired first.
    RIS_WA_ACCESS_TOKEN: 'test-token',
    RIS_WA_PHONE_NUMBER_ID: '1234567890'
  });
  const admin = await env.login('admin', 'testadmin');
  await activateLicense(env, admin, devKeys, ['prior_studies_archive'], 'radiology');
  const doctor = await createStaff(env, admin, 'doctor', 'sharer');
  const doctorId = (await env.all("SELECT id FROM users WHERE username='sharer'"))[0].id;
  const patient = (await env.call('/api/patients', {
    cookie: admin, method: 'POST', expected: 201, body: { full_name: 'مريض المشاركة', age: 41, gender: 'أنثى' }
  })).data;
  const visit = await registerVisit(env, admin, {
    patient_id: patient.id, modality: 'CT', study_name: 'CT Share',
    price: 0, paid_amount: 0, performing_provider_id: doctorId
  });
  // A shareable attachment on the study, so the outbox has a real PDF.
  const up = await uploadDocuments(env, admin, patient.id, [
    ['share.pdf', 'application/pdf', MINIMAL_PDF]
  ], { study_id: visit.id, category: 'radiology_report', title: 'مستند للمشاركة' });
  assert.equal(up.status, 201, JSON.stringify(up.data));
  const attachmentId = up.data.created[0].id;

  // The outbox only releases an APPROVED report, so approve it first.
  await env.call(`/api/studies/${visit.id}/report`, {
    cookie: doctor, method: 'PUT', expected: 200,
    body: { status: 'completed', report_text: '<p>IMPRESSION: shareable</p>', signature_name: 'د. م' }
  });

  // A draft may legitimately be prepared (it is part of the workflow)…
  const draft = (await env.call('/api/whatsapp-outbox/from-study', {
    cookie: doctor, method: 'POST', expected: 201,
    body: { study_id: visit.id, phone: '201000000000', message: 'تقرير' }
  })).data;
  assert.ok(draft.id, 'the draft is prepared');

  // …but once the permission is revoked, the PDF itself must not be released.
  // This is the real handoff: the operator would otherwise pass this file to
  // WhatsApp by hand and the /sent check would be pointless.
  await env.call(`/api/users/${doctorId}/record-permissions`, {
    cookie: admin, method: 'PUT', expected: 200, body: { permissions: { share_documents: false } }
  });

  const pdf = await fetch(`${env.base}/api/whatsapp-outbox/${draft.id}/attachment`, { headers: { cookie: doctor } });
  assert.equal(pdf.status, 403, 'the draft PDF is not released without share_documents');
  const pdfBody = await pdf.json();
  assert.equal(pdfBody.permission, 'share_documents');
  assert.equal(pdf.headers.get('content-type')?.includes('application/pdf'), false,
    'no PDF body was served');

  // The official provider must be refused BEFORE a dispatch is reserved, so an
  // unauthorized caller cannot consume the rate limit or reach the network.
  const before = (await env.all('SELECT COUNT(*) AS n FROM whatsapp_dispatches'))[0].n;
  const cloud = await fetch(`${env.base}/api/studies/${visit.id}/whatsapp-dispatches`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: doctor },
    body: JSON.stringify({
      phone: '201000000000', recipient: 'patient', revision: 'rev-1', consent: true,
      message: 'تقرير', request_id: '11111111-1111-1111-1111-111111111111', window_confirmed: true
    })
  });
  assert.equal(cloud.status, 403, 'official delivery requires share_documents');
  await cloud.text();
  const after = (await env.all('SELECT COUNT(*) AS n FROM whatsapp_dispatches'))[0].n;
  assert.equal(after, before, 'no dispatch row was reserved for a denied share');

  // Restoring the grant re-opens the release, proving the denial was the check.
  await env.call(`/api/users/${doctorId}/record-permissions`, {
    cookie: admin, method: 'PUT', expected: 200, body: { permissions: { share_documents: true } }
  });
  const allowed = await fetch(`${env.base}/api/whatsapp-outbox/${draft.id}/attachment`, { headers: { cookie: doctor } });
  assert.equal(allowed.status, 200, 'an authorized sharer still receives the draft PDF');
  await allowed.arrayBuffer();
  // The attachment route itself is unaffected — this is a separate capability.
  assert.ok(attachmentId);
});

test('REGRESSION: the Word record routes enforce study assignment, not just the launch token', { timeout: 120000 }, async (t) => {
  const devKeys = makeEd25519KeyPair();
  const env = await startTestServer(t, { RIS_LICENSE_PUBLIC_KEY: devKeys.publicKey, RIS_UPLOADS_DIR: makeUploadsDir(t) });
  const admin = await env.login('admin', 'testadmin');
  await activateLicense(env, admin, devKeys, ['prior_studies_archive'], 'radiology');
  const first = await createStaff(env, admin, 'doctor', 'firstdoc');
  await createStaff(env, admin, 'doctor', 'seconddoc');
  const firstId = (await env.all("SELECT id FROM users WHERE username='firstdoc'"))[0].id;
  const secondId = (await env.all("SELECT id FROM users WHERE username='seconddoc'"))[0].id;
  const patient = (await env.call('/api/patients', {
    cookie: admin, method: 'POST', expected: 201, body: { full_name: 'مريض الإسناد', age: 39, gender: 'ذكر' }
  })).data;
  const visit = await registerVisit(env, admin, {
    patient_id: patient.id, modality: 'CT', study_name: 'CT Spine',
    price: 0, paid_amount: 0, performing_provider_id: firstId, assigned_doctor_id: firstId
  });

  // A token minted while the first doctor was the effective provider, then
  // both provider fields are REASSIGNED. The still-valid token must stop
  // opening the record because the guard uses performing_provider_id first.
  const launch = (await env.call(`/api/studies/${visit.id}/word-launch-token`, {
    cookie: first, method: 'POST', expected: 201, body: { signature_name: 'د. أ' }
  })).data;
  await env.run('UPDATE studies SET assigned_doctor_id = ?, performing_provider_id = ? WHERE id = ?',
    [secondId, secondId, visit.id]);

  const revoked = await fetch(`${env.base}/api/word-addin/studies/${visit.id}/patient-record`, {
    headers: { Authorization: `Bearer ${launch.token}` }
  });
  assert.equal(revoked.status, 403, 'reassignment revokes an existing launch token for the record');
  const revokedBody = await revoked.json();
  assert.match(revokedBody.error, /طبيب آخر/);

  // The newly assigned doctor gets a fresh token and reads the record.
  const second = await env.login('seconddoc', 'testpass');
  const fresh = (await env.call(`/api/studies/${visit.id}/word-launch-token`, {
    cookie: second, method: 'POST', expected: 201, body: { signature_name: 'د. ب' }
  })).data;
  const ok = await fetch(`${env.base}/api/word-addin/studies/${visit.id}/patient-record`, {
    headers: { Authorization: `Bearer ${fresh.token}` }
  });
  assert.equal(ok.status, 200);
  await ok.arrayBuffer();
});

test('REGRESSION: the standalone notes endpoint honours the previous-visit restriction', { timeout: 120000 }, async (t) => {
  // This route is a SECOND read path onto the same notes as the record
  // projection. Before the fix it applied note permission and department scope
  // but no previous-visit decision, so it could return every visit's notes
  // including voided ones, and it did not require the record permission.
  const devKeys = makeEd25519KeyPair();
  const env = await startTestServer(t, { RIS_LICENSE_PUBLIC_KEY: devKeys.publicKey, RIS_UPLOADS_DIR: makeUploadsDir(t) });
  const admin = await env.login('admin', 'testadmin');
  await activateLicense(env, admin, devKeys, ['prior_studies_archive'], 'radiology');
  const doctor = await createStaff(env, admin, 'doctor', 'notesgate');
  const doctorId = (await env.all("SELECT id FROM users WHERE username='notesgate'"))[0].id;

  const patient = (await env.call('/api/patients', {
    cookie: admin, method: 'POST', expected: 201, body: { full_name: 'مريض ملاحظات', age: 39, gender: 'أنثى' }
  })).data;

  // Two same-department visits, so ONLY the previous-visit decision separates
  // them: department scope cannot make the assertion pass by accident.
  const earlier = await registerVisit(env, admin, {
    patient_id: patient.id, modality: 'CT', study_name: 'CT Earlier', price: 100, paid_amount: 40
  });
  const current = await registerVisit(env, admin, {
    patient_id: patient.id, modality: 'CT', study_name: 'CT Current', price: 100, paid_amount: 40
  });
  await env.call(`/api/patients/${patient.id}/medical-record/notes`, {
    cookie: admin, method: 'POST', expected: 201, body: { body: 'EARLIER VISIT NOTE', study_id: earlier.id }
  });
  await env.call(`/api/patients/${patient.id}/medical-record/notes`, {
    cookie: admin, method: 'POST', expected: 201, body: { body: 'CURRENT VISIT NOTE', study_id: current.id }
  });
  await env.call(`/api/users/${doctorId}/record-permissions`, {
    cookie: admin, method: 'PUT', expected: 200,
    body: { permissions: { view_clinical_notes: true, view_previous_visits: false }, department: 'radiology' }
  });

  // With a study context, only the notes of THAT visit come back.
  const scoped = await env.call(
    `/api/patients/${patient.id}/medical-record/notes?study_id=${current.id}`, { cookie: doctor }
  );
  assert.equal(scoped.status, 200);
  const bodies = scoped.data.notes.map((n) => n.body);
  assert.equal(bodies.includes('CURRENT VISIT NOTE'), true, 'the authorized visit keeps its notes');
  assert.equal(bodies.includes('EARLIER VISIT NOTE'), false, 'the earlier visit is withheld');
  // The record projection must agree — same rule, both paths.
  const record = (await env.call(
    `/api/patients/${patient.id}/medical-record?study_id=${current.id}`, { cookie: doctor }
  )).data.record;
  assert.equal(record.notes.some((n) => n.body === 'EARLIER VISIT NOTE'), false,
    'the projection withholds the same note');

  // No study context means no authorized window at all: fail closed.
  const contextless = await env.call(`/api/patients/${patient.id}/medical-record/notes`, { cookie: doctor });
  assert.equal(contextless.status, 200);
  assert.equal(contextless.data.notes.length, 0, 'no current visit resolves ⇒ no history is returned');

  // A study id belonging to someone else grants no window either.
  const otherPatient = (await env.call('/api/patients', {
    cookie: admin, method: 'POST', expected: 201, body: { full_name: 'مريض آخر', age: 30, gender: 'ذكر' }
  })).data;
  const foreign = await registerVisit(env, admin, {
    patient_id: otherPatient.id, modality: 'CT', study_name: 'CT Foreign', price: 100, paid_amount: 40
  });
  const foreignScope = await env.call(
    `/api/patients/${patient.id}/medical-record/notes?study_id=${foreign.id}`, { cookie: doctor }
  );
  assert.equal(foreignScope.status, 200);
  assert.equal(foreignScope.data.notes.length, 0, 'another patient\'s study id is not a window');

  // With the permission restored, every note is visible again.
  await env.call(`/api/users/${doctorId}/record-permissions`, {
    cookie: admin, method: 'PUT', expected: 200,
    body: { permissions: { view_clinical_notes: true, view_previous_visits: true }, department: 'radiology' }
  });
  const full = await env.call(`/api/patients/${patient.id}/medical-record/notes`, { cookie: doctor });
  assert.equal(full.data.notes.some((n) => n.body === 'EARLIER VISIT NOTE'), true,
    'the history returns once the permission is granted');
});

test('REGRESSION: a study-linked note is authorized by its owning study on every path', { timeout: 150000 }, async (t) => {
  const f = await makePolyclinicFixture(t);
  const { env, admin, radDoc, patient, labVisit } = f;

  // A note written by LAB on a LAB study. Its stored label says "lab".
  const labNote = (await env.call(`/api/patients/${patient.id}/medical-record/notes`, {
    cookie: admin, method: 'POST', expected: 201, body: { body: 'lab-owned note', study_id: labVisit.id }
  })).data.note;
  assert.equal(labNote.department, 'lab', 'the note is stamped with its owning study department');

  // ── (1) The Word Helper note route applies the same WRITE scope ─────────
  // A doctor whose account department is RADIOLOGY becomes both the assigned
  // and performing provider for a LAB study. Provider authorization passes,
  // so only the department write scope can refuse: the browser route does,
  // and the sidebar must not be a second door.
  const crossDoc = await createStaff(env, admin, 'doctor', 'crossauthor');
  const crossDocId = (await env.all("SELECT id FROM users WHERE username='crossauthor'"))[0].id;
  await env.call(`/api/users/${crossDocId}/record-permissions`, {
    cookie: admin, method: 'PUT', expected: 200,
    body: { permissions: { add_clinical_notes: true }, department: 'radiology' }
  });
  await env.run('UPDATE studies SET assigned_doctor_id = ?, performing_provider_id = ? WHERE id = ?',
    [crossDocId, crossDocId, labVisit.id]);

  const launch = (await env.call(`/api/studies/${labVisit.id}/word-launch-token`, {
    cookie: crossDoc, method: 'POST', expected: 201, body: { signature_name: 'د. أشعة' }
  })).data;
  const wordCross = await fetch(`${env.base}/api/word-addin/studies/${labVisit.id}/patient-record/notes`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', Authorization: `Bearer ${launch.token}` },
    body: JSON.stringify({ body: 'cross-department write via word' })
  });
  const wordCrossBody = await wordCross.json();
  assert.equal(wordCross.status, 403, 'the Word Helper cannot file a note on another department study');
  assert.equal(wordCrossBody.code, 'RECORD_DEPARTMENT_DENIED');
  const wordNotes = await env.all('SELECT COUNT(*) AS c FROM patient_clinical_notes WHERE body = ?',
    ['cross-department write via word']);
  assert.equal(Number(wordNotes[0].c), 0, 'no note row was written by the refused request');

  // ── (2) Correcting/voiding a note follows its OWNING STUDY, not its label ─
  // Force the stored label to claim radiology. If mutation authority were read
  // from the label, a radiology editor could rewrite a lab-owned note.
  await env.run("UPDATE patient_clinical_notes SET department = 'radiology' WHERE id = ?", [labNote.id]);
  await env.call(`/api/users/${(await env.all("SELECT id FROM users WHERE username='raddoc'"))[0].id}/record-permissions`, {
    cookie: admin, method: 'PUT', expected: 200,
    body: { permissions: { edit_clinical_notes: true }, department: 'radiology' }
  });
  const staleCorrect = await fetch(`${env.base}/api/patients/${patient.id}/medical-record/notes/${labNote.id}/correct`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: radDoc },
    body: JSON.stringify({ body: 'hijacked via stale label', reason: 'x' })
  });
  await staleCorrect.text();
  assert.equal(staleCorrect.status, 403, 'a stale label cannot authorize a correction');
  const staleVoid = await fetch(`${env.base}/api/patients/${patient.id}/medical-record/notes/${labNote.id}`, {
    method: 'DELETE', headers: { cookie: radDoc }
  });
  await staleVoid.text();
  assert.equal(staleVoid.status, 403, 'a stale label cannot authorize a void');
  const stillActive = (await env.all('SELECT status, body FROM patient_clinical_notes WHERE id = ?', [labNote.id]))[0];
  assert.equal(stillActive.status, 'active', 'the lab-owned note was not touched');
  assert.equal(stillActive.body, 'lab-owned note');

  // ── (3) A linked note whose owning study cannot be resolved is withheld ──
  // Dangle the authority for one note. The read must fail CLOSED: it must not
  // reappear on the strength of its label alone.
  const ghost = (await env.call(`/api/patients/${patient.id}/medical-record/notes`, {
    cookie: admin, method: 'POST', expected: 201, body: { body: 'ghost-linked note', study_id: f.radVisit.id }
  })).data.note;
  await env.run('UPDATE patient_clinical_notes SET study_id = 999999 WHERE id = ?', [ghost.id]);
  const notesAfter = await env.call(`/api/patients/${patient.id}/medical-record/notes`, { cookie: radDoc });
  assert.equal(notesAfter.status, 200);
  assert.equal(notesAfter.data.notes.some((n) => n.id === ghost.id), false,
    'a note whose owning study does not resolve is not projected');
});

test('REGRESSION: view_cross_department grants reading but never writing', { timeout: 150000 }, async (t) => {
  const f = await makePolyclinicFixture(t);
  const { env, admin, radDoc, radId, patient, labVisit } = f;

  // Give the RADIOLOGY doctor the cross-department READ grant.
  await env.call(`/api/users/${radId}/record-permissions`, {
    cookie: admin, method: 'PUT', expected: 200,
    body: { permissions: { view_cross_department: true }, department: 'radiology' }
  });

  const record = (await env.call(`/api/patients/${patient.id}/medical-record`, { cookie: radDoc })).data.record;
  // READING across the boundary now works…
  assert.equal(record.examinations.find((e) => e.id === labVisit.id).restricted_department, false,
    'the cross-department READ grant widens reads');
  assert.equal(record.examinations.find((e) => e.id === labVisit.id).structured.lab_rows?.length, 1,
    'and reveals the linked clinical content of that study');

  // …but WRITING into the lab department must still be refused.
  const labNote = (await env.call(`/api/patients/${patient.id}/medical-record/notes`, {
    cookie: admin, method: 'POST', expected: 201, body: { body: 'lab note', study_id: labVisit.id }
  })).data.note;

  // (a) A note linked to a lab study.
  const linkedWrite = await fetch(`${env.base}/api/patients/${patient.id}/medical-record/notes`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: radDoc },
    body: JSON.stringify({ body: 'cross-department write', study_id: labVisit.id })
  });
  const linkedBody = await linkedWrite.json();
  assert.equal(linkedWrite.status, 403, 'a cross-department reader cannot add a note on a lab study');
  assert.equal(linkedBody.code, 'RECORD_DEPARTMENT_DENIED');

  // (b) Correcting a lab note.
  const correct = await fetch(`${env.base}/api/patients/${patient.id}/medical-record/notes/${labNote.id}/correct`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: radDoc },
    body: JSON.stringify({ body: 'hijacked', reason: 'x' })
  });
  await correct.text();
  assert.equal(correct.status, 403, 'a cross-department reader cannot correct a lab note');

  // (c) Voiding a lab note.
  const voidIt = await fetch(`${env.base}/api/patients/${patient.id}/medical-record/notes/${labNote.id}`, {
    method: 'DELETE', headers: { cookie: radDoc }
  });
  await voidIt.text();
  assert.equal(voidIt.status, 403, 'a cross-department reader cannot void a lab note');

  // (d) Uploading a document onto a lab study.
  const upload = await uploadDocuments(env, radDoc, patient.id, [
    ['x.pdf', 'application/pdf', MINIMAL_PDF]
  ], { study_id: labVisit.id, category: 'radiology_report', title: 'cross write' });
  assert.equal(upload.status, 403, 'a cross-department reader cannot file a document on a lab study');
  assert.equal(upload.data.code, 'RECORD_DEPARTMENT_DENIED');

  // (e) Renaming a lab document.
  const labDoc = (await env.call('/api/patients/' + patient.id + '/attachments', { cookie: admin })).data.attachments
    .find((a) => Number(a.study_id) === Number(labVisit.id));
  if (labDoc) {
    const rename = await fetch(`${env.base}/api/patients/${patient.id}/medical-record/attachments/${labDoc.id}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: radDoc },
      body: JSON.stringify({ title: 'hijacked' })
    });
    await rename.text();
    assert.equal(rename.status, 403, 'a cross-department reader cannot rename a lab document');
  }

  // Nothing was actually written.
  const [labNotes] = await env.all(
    'SELECT COUNT(*) AS n FROM patient_clinical_notes WHERE study_id = ?', [labVisit.id]
  );
  assert.equal(labNotes.n, 1, 'the lab study still has exactly its original note');
  const [radNotes] = await env.all(
    'SELECT COUNT(*) AS n FROM patient_clinical_notes WHERE patient_id = ? AND department = ?',
    [patient.id, 'radiology']
  );
  assert.equal(radNotes.n, 0, 'no note was filed under radiology by the denied writes');
});

test('REGRESSION: visits and studies are ownership-checked before clinical content is attached', { timeout: 120000 }, async (t) => {
  const devKeys = makeEd25519KeyPair();
  const env = await startTestServer(t, { RIS_LICENSE_PUBLIC_KEY: devKeys.publicKey, RIS_UPLOADS_DIR: makeUploadsDir(t) });
  const admin = await env.login('admin', 'testadmin');
  await activateLicense(env, admin, devKeys, [], 'radiology');

  const mine = (await env.call('/api/patients', {
    cookie: admin, method: 'POST', expected: 201, body: { full_name: 'مريضي', age: 30, gender: 'ذكر' }
  })).data;
  const theirs = (await env.call('/api/patients', {
    cookie: admin, method: 'POST', expected: 201, body: { full_name: 'مريض آخر', age: 31, gender: 'ذكر' }
  })).data;
  const theirVisit = await registerVisit(env, admin, {
    patient_id: theirs.id, modality: 'CT', study_name: 'CT Other', price: 0, paid_amount: 0
  });

  // A visit belonging to ANOTHER patient is rejected…
  const foreignVisit = await env.call(`/api/patients/${mine.id}/medical-record/notes`, {
    cookie: admin, method: 'POST', expected: 400, body: { body: 'misattributed', visit_id: theirVisit.id }
  });
  assert.equal(foreignVisit.status, 400, 'foreign visit_id is rejected');
  // …as is a visit that does not exist.
  const ghostVisit = await env.call(`/api/patients/${mine.id}/medical-record/notes`, {
    cookie: admin, method: 'POST', expected: 400, body: { body: 'ghost', visit_id: 987654 }
  });
  assert.equal(ghostVisit.status, 400);
  // A study belonging to another patient is rejected (existing rule, kept).
  const foreignStudy = await env.call(`/api/patients/${mine.id}/medical-record/notes`, {
    cookie: admin, method: 'POST', expected: 400, body: { body: 'wrong study', study_id: theirVisit.id }
  });
  assert.equal(foreignStudy.status, 400);

  // The patient's OWN visit still works.
  const ownVisit = await registerVisit(env, admin, {
    patient_id: mine.id, modality: 'CT', study_name: 'CT Mine', price: 0, paid_amount: 0
  });
  const ok = await env.call(`/api/patients/${mine.id}/medical-record/notes`, {
    cookie: admin, method: 'POST', expected: 201, body: { body: 'valid note', visit_id: ownVisit.visit_id }
  });
  assert.equal(ok.data.note.visit_id, ownVisit.visit_id);

  // The grouping key is COALESCE(visit_id, id): an EXAMINATION id that belongs
  // to a DIFFERENT visit must not be accepted as a visit id. Without that, a
  // note could be filed under the wrong visit of the same patient.
  const otherVisit = await registerVisit(env, admin, {
    patient_id: mine.id, modality: 'CT', study_name: 'CT Other Visit', price: 0, paid_amount: 0
  });
  // Group a SECOND study under the FIRST visit, so that study's id differs from
  // that visit's key — which is what makes the distinction observable.
  const sameVisitStudy = await registerVisit(env, admin, {
    patient_id: mine.id, modality: 'US', study_name: 'US Same Visit', price: 0, paid_amount: 0
  });
  await env.run('UPDATE studies SET visit_id = ? WHERE id = ?', [ownVisit.visit_id, sameVisitStudy.id]);
  const [grouped] = await env.all('SELECT id, visit_id FROM studies WHERE id = ?', [sameVisitStudy.id]);
  assert.notEqual(Number(grouped.id), Number(grouped.visit_id),
    `the study id (${grouped.id}) must differ from its grouping key`);
  const wrongGroup = await env.call(`/api/patients/${mine.id}/medical-record/notes`, {
    cookie: admin, method: 'POST', expected: 400,
    body: { body: 'wrong grouping', visit_id: sameVisitStudy.id }
  });
  assert.equal(wrongGroup.status, 400, 'an examination id is not a visit id');
  // …while the real grouping key of that visit is accepted.
  const rightGroup = await env.call(`/api/patients/${mine.id}/medical-record/notes`, {
    cookie: admin, method: 'POST', expected: 201,
    body: { body: 'right grouping', visit_id: ownVisit.visit_id }
  });
  assert.equal(rightGroup.data.note.visit_id, ownVisit.visit_id);
  assert.notEqual(otherVisit.visit_id, ownVisit.visit_id, 'two distinct visits');
  // A LEGACY study with no visit_id is its own visit, so its id IS the key.
  const legacy = await registerVisit(env, admin, {
    patient_id: mine.id, modality: 'CT', study_name: 'CT Legacy', price: 0, paid_amount: 0
  });
  await env.run('UPDATE studies SET visit_id = NULL WHERE id = ?', [legacy.id]);
  const legacyNote = await env.call(`/api/patients/${mine.id}/medical-record/notes`, {
    cookie: admin, method: 'POST', expected: 201, body: { body: 'legacy visit note', visit_id: legacy.id }
  });
  assert.equal(legacyNote.status, 201, 'a legacy ungrouped study stays addressable');
  // No note was ever written against the other patient's visit.
  const leaked = await env.all('SELECT COUNT(*) AS n FROM patient_clinical_notes WHERE patient_id = ?', [theirs.id]);
  assert.equal(leaked[0].n, 0);
});

test('REGRESSION: concurrent note corrections cannot create two active replacements', { timeout: 120000 }, async (t) => {
  const devKeys = makeEd25519KeyPair();
  const env = await startTestServer(t, { RIS_LICENSE_PUBLIC_KEY: devKeys.publicKey, RIS_UPLOADS_DIR: makeUploadsDir(t) });
  const admin = await env.login('admin', 'testadmin');
  await activateLicense(env, admin, devKeys, [], 'radiology');
  const patient = (await env.call('/api/patients', {
    cookie: admin, method: 'POST', expected: 201, body: { full_name: 'مريض التزامن', age: 44, gender: 'ذكر' }
  })).data;
  const note = (await env.call(`/api/patients/${patient.id}/medical-record/notes`, {
    cookie: admin, method: 'POST', expected: 201, body: { body: 'original note' }
  })).data.note;

  // Fire two corrections at the same note simultaneously.
  // Raw fetch (not env.call) because the outcome of a race is what is under
  // test: exactly one request may win.
  const results = await Promise.all([1, 2].map(async (n) => {
    const response = await fetch(`${env.base}/api/patients/${patient.id}/medical-record/notes/${note.id}/correct`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: admin },
      body: JSON.stringify({ body: `correction ${n}`, reason: 'concurrent' })
    });
    await response.json().catch(() => ({}));
    return { status: response.status };
  }));
  // Schedule-dependent assertions are avoided on purpose: under a different
  // event loop (or a SQLITE_BUSY retry) the loser may report 409 either way
  // round. What must NEVER vary is the invariant below, plus the absence of a
  // server error — a 5xx here would mean a lost update rather than a conflict.
  assert.equal(results.filter((r) => r.status >= 500).length, 0,
    `no request may fail with a server error (got ${results.map((r) => r.status).join(',')})`);
  assert.equal(results.filter((r) => r.status === 201).length, 1,
    'exactly one correction is accepted');
  assert.equal(results.filter((r) => r.status === 409).length, 1,
    'the loser sees a conflict, not a silent double-write');

  // Exactly ONE active replacement exists, and the original points at it.
  const active = await env.all(
    "SELECT id, superseded_by, status FROM patient_clinical_notes WHERE patient_id = ? AND status = 'active'",
    [patient.id]
  );
  assert.equal(active.length, 1, 'a single active note version remains');
  const original = (await env.all('SELECT status, superseded_by FROM patient_clinical_notes WHERE id = ?', [note.id]))[0];
  assert.equal(original.status, 'corrected');
  assert.equal(Number(original.superseded_by), Number(active[0].id), 'original points at the surviving version');

  // Deterministic form of the same rule, with no scheduling involved: once the
  // original has been superseded, another correction of it can never succeed.
  const again = await env.call(`/api/patients/${patient.id}/medical-record/notes/${note.id}/correct`, {
    cookie: admin, method: 'POST', expected: 409, body: { body: 'third', reason: 'again' }
  });
  assert.equal(again.status, 409);
  const stillOne = await env.all(
    "SELECT id FROM patient_clinical_notes WHERE patient_id = ? AND status = 'active'", [patient.id]
  );
  assert.equal(stillOne.length, 1, 'still exactly one active version after the retry');
});

test('REGRESSION: a queued note mutation cannot commit after the report is approved', { timeout: 120000 }, async (t) => {
  const devKeys = makeEd25519KeyPair();
  const env = await startTestServer(t, { RIS_LICENSE_PUBLIC_KEY: devKeys.publicKey, RIS_UPLOADS_DIR: makeUploadsDir(t) });
  const admin = await env.login('admin', 'testadmin');
  await activateLicense(env, admin, devKeys, [], 'radiology');
  const doctor = await createStaff(env, admin, 'doctor', 'racer');
  const doctorId = (await env.all("SELECT id FROM users WHERE username='racer'"))[0].id;
  const patient = (await env.call('/api/patients', {
    cookie: admin, method: 'POST', expected: 201, body: { full_name: 'مريض الاعتماد', age: 36, gender: 'ذكر' }
  })).data;
  const visit = await registerVisit(env, admin, {
    patient_id: patient.id, modality: 'CT', study_name: 'CT Race',
    price: 0, paid_amount: 0, performing_provider_id: doctorId
  });
  const note = (await env.call(`/api/patients/${patient.id}/medical-record/notes`, {
    cookie: admin, method: 'POST', expected: 201, body: { body: 'draft note', study_id: visit.id }
  })).data.note;

  // Approve the report first, then try to void/correct the note.
  await env.call(`/api/studies/${visit.id}/report`, {
    cookie: doctor, method: 'PUT', expected: 200,
    body: { status: 'completed', report_text: '<p>IMPRESSION: final</p>', signature_name: 'د. س' }
  });

  const voidAttempt = await env.call(`/api/patients/${patient.id}/medical-record/notes/${note.id}`, {
    cookie: doctor, method: 'DELETE', expected: 409
  });
  assert.equal(voidAttempt.status, 409, 'a note under an approved report cannot be voided');
  assert.match(voidAttempt.data.error, /معتمد|مقفل/);

  const correctAttempt = await env.call(`/api/patients/${patient.id}/medical-record/notes/${note.id}/correct`, {
    cookie: doctor, method: 'POST', expected: 409, body: { body: 'rewrite', reason: 'nope' }
  });
  assert.equal(correctAttempt.status, 409);
  const still = (await env.all('SELECT status, body FROM patient_clinical_notes WHERE id = ?', [note.id]))[0];
  assert.equal(still.status, 'active', 'the note was not mutated');
  assert.equal(still.body, 'draft note');
});

test('REGRESSION: the administrator permission write is atomic and validates its input', { timeout: 120000 }, async (t) => {
  const devKeys = makeEd25519KeyPair();
  const env = await startTestServer(t, { RIS_LICENSE_PUBLIC_KEY: devKeys.publicKey, RIS_UPLOADS_DIR: makeUploadsDir(t) });
  const admin = await env.login('admin', 'testadmin');
  await activateLicense(env, admin, devKeys, [], 'polyclinic');
  await createStaff(env, admin, 'doctor', 'policy');
  const staffId = (await env.all("SELECT id FROM users WHERE username='policy'"))[0].id;
  await env.call(`/api/users/${staffId}/record-permissions`, {
    cookie: admin, method: 'PUT', expected: 200, body: { permissions: {}, department: 'lab' }
  });

  // A NON-STRING department is rejected, and the boundary is NOT cleared.
  for (const bad of [null, 42, { d: 'radiology' }, ['radiology']]) {
    const res = await env.call(`/api/users/${staffId}/record-permissions`, {
      cookie: admin, method: 'PUT', expected: 400, body: { permissions: {}, department: bad }
    });
    assert.equal(res.status, 400, `department ${JSON.stringify(bad)} must be rejected`);
  }
  const unchanged = (await env.all('SELECT department FROM users WHERE id = ?', [staffId]))[0];
  assert.equal(unchanged.department, 'lab', 'rejected input never mutates the stored boundary');

  // An unknown string is rejected too.
  assert.equal((await env.call(`/api/users/${staffId}/record-permissions`, {
    cookie: admin, method: 'PUT', expected: 400, body: { permissions: {}, department: 'cardiology' }
  })).status, 400);

  // A successful save commits BOTH the overrides and the department together.
  const ok = await env.call(`/api/users/${staffId}/record-permissions`, {
    cookie: admin, method: 'PUT', expected: 200,
    body: { permissions: { view_cross_department: true }, department: 'radiology' }
  });
  assert.equal(ok.data.department, 'radiology');
  assert.equal(ok.data.record_permissions.view_cross_department, true);
  const stored = (await env.all('SELECT department, record_permissions_json FROM users WHERE id = ?', [staffId]))[0];
  assert.equal(stored.department, 'radiology');
  assert.equal(JSON.parse(stored.record_permissions_json).view_cross_department, true);
  // The audit row was written in the same transaction.
  const audit = await env.all("SELECT reason FROM study_audit_logs WHERE reason LIKE 'record_permissions_updated%' ORDER BY id DESC LIMIT 1");
  assert.ok(audit.length >= 1, 'the policy change is audited');

  // Clearing the boundary with an explicit empty string is still supported.
  const cleared = await env.call(`/api/users/${staffId}/record-permissions`, {
    cookie: admin, method: 'PUT', expected: 200, body: { permissions: {}, department: '' }
  });
  assert.equal(cleared.data.department, '');
});

test('REGRESSION: concurrent policy writes record their true prior state, not a stale read', { timeout: 120000 }, async (t) => {
  const devKeys = makeEd25519KeyPair();
  const env = await startTestServer(t, { RIS_LICENSE_PUBLIC_KEY: devKeys.publicKey, RIS_UPLOADS_DIR: makeUploadsDir(t) });
  const admin = await env.login('admin', 'testadmin');
  await activateLicense(env, admin, devKeys, [], 'polyclinic');
  await createStaff(env, admin, 'doctor', 'atomic');
  const staffId = (await env.all("SELECT id FROM users WHERE username='atomic'"))[0].id;

  // Establish a known baseline policy.
  await env.call(`/api/users/${staffId}/record-permissions`, {
    cookie: admin, method: 'PUT', expected: 200,
    body: { permissions: { view_cross_department: false }, department: 'radiology' }
  });

  // Two administrators flip the SAME flag in opposite directions at once. The
  // final stored policy must equal exactly one of the two, and the audit trail
  // must contain the genuine transition — never a "before" that was read
  // outside the transaction and is therefore detached from reality.
  const results = await Promise.all([
    fetch(`${env.base}/api/users/${staffId}/record-permissions`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: admin },
      body: JSON.stringify({ permissions: { view_cross_department: true }, department: 'radiology' })
    }).then(async (r) => ({ status: r.status, data: await r.json().catch(() => ({})) })),
    fetch(`${env.base}/api/users/${staffId}/record-permissions`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: admin },
      body: JSON.stringify({ permissions: { view_cross_department: false }, department: 'lab' })
    }).then(async (r) => ({ status: r.status, data: await r.json().catch(() => ({})) }))
  ]);

  assert.equal(results.filter((r) => r.status >= 500).length, 0,
    `no policy write may fail with a server error (got ${results.map((r) => r.status).join(',')})`);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 200], 'both writes succeed and serialise');

  // The stored row is internally CONSISTENT: the department and the override
  // come from the same write, never a mixture of both requests.
  const stored = (await env.all('SELECT department, record_permissions_json FROM users WHERE id = ?', [staffId]))[0];
  const storedOverrides = JSON.parse(stored.record_permissions_json || '{}');
  const pairs = [
    { department: 'radiology', cross: true },
    { department: 'lab', cross: false }
  ];
  const matching = pairs.filter((p) => p.department === stored.department
    && Boolean(storedOverrides.view_cross_department) === p.cross);
  assert.equal(matching.length, 1, `stored policy must be one whole request, got ${stored.department}/${storedOverrides.view_cross_department}`);

  // Every audit row for this user names the department that was in force at the
  // time, and the LAST row's new_values agree with what is stored now.
  const rows = await env.all(
    `SELECT old_values, new_values FROM study_audit_logs
     WHERE reason LIKE 'record_permissions_updated%' ORDER BY id ASC`
  );
  assert.ok(rows.length >= 3, 'each policy change is audited');
  const last = JSON.parse(rows[rows.length - 1].new_values);
  assert.equal(last.department, stored.department, 'the audit trail ends where the row is');
  assert.equal(Boolean(last.view_cross_department), Boolean(storedOverrides.view_cross_department));
  // Each row's old_values must equal the PREVIOUS row's new_values: a chain
  // with no gaps is only possible if the prior state was read in-transaction.
  for (let i = 1; i < rows.length; i += 1) {
    const prevNew = JSON.parse(rows[i - 1].new_values);
    const thisOld = JSON.parse(rows[i].old_values);
    assert.equal(thisOld.department, prevNew.department,
      `audit chain broken at row ${i}: prior department was not the committed one`);
    assert.equal(Boolean(thisOld.view_cross_department), Boolean(prevNew.view_cross_department),
      `audit chain broken at row ${i}: prior permission was not the committed one`);
  }
});

test('REGRESSION: lifetime totals are accurate past the page window and respect visibility', { timeout: 180000 }, async (t) => {
  const devKeys = makeEd25519KeyPair();
  const env = await startTestServer(t, { RIS_LICENSE_PUBLIC_KEY: devKeys.publicKey, RIS_UPLOADS_DIR: makeUploadsDir(t) });
  const admin = await env.login('admin', 'testadmin');
  await activateLicense(env, admin, devKeys, [], 'radiology');
  const patient = (await env.call('/api/patients', {
    cookie: admin, method: 'POST', expected: 201, body: { full_name: 'مريض طويل', age: 60, gender: 'ذكر' }
  })).data;

  // 250 studies — deliberately MORE than the 200-study display page, which is
  // the only way to prove the totals are not a sum of the page.
  const N = 250;
  await seedStudies(env, { patientId: patient.id, count: N, price: 100, paidAmount: 40 });

  const record = (await env.call(`/api/patients/${patient.id}/medical-record`, { cookie: admin })).data.record;

  // The page itself is capped…
  assert.equal(record.examinations.length, 200, 'the display page is capped at 200');
  // …but the totals describe the whole authorized history.
  assert.equal(record.summary.total_examinations, N, 'lifetime count, not the page length');
  assert.equal(record.summary.total_visits, N);
  assert.equal(record.summary.total_price, N * 100, 'lifetime price, not a page sum');
  assert.equal(record.summary.total_paid, N * 40);
  assert.equal(record.summary.total_remaining, N * 60);
  assert.equal(record.summary.truncated, true, 'the page is honestly marked truncated');

  // The totals agree with a direct SQL aggregate over the patient's own rows.
  const agg = (await env.all(
    'SELECT COUNT(*) AS n, SUM(price) AS p, SUM(paid_amount) AS pa FROM studies WHERE patient_id = ?', [patient.id]
  ))[0];
  assert.equal(record.summary.total_examinations, Number(agg.n));
  assert.equal(record.summary.total_price, Number(agg.p));
  assert.equal(record.summary.total_paid, Number(agg.pa));

  // first_visit_at is the true oldest study, not the last row of the page.
  const oldest = (await env.all('SELECT MIN(created_at) AS m FROM studies WHERE patient_id = ?', [patient.id]))[0];
  assert.equal(record.summary.first_visit_at, oldest.m);
});

test('REGRESSION: lifetime totals exclude another department but still cover that department\'s own full history', { timeout: 180000 }, async (t) => {
  const devKeys = makeEd25519KeyPair();
  const env = await startTestServer(t, { RIS_LICENSE_PUBLIC_KEY: devKeys.publicKey, RIS_UPLOADS_DIR: makeUploadsDir(t) });
  const admin = await env.login('admin', 'testadmin');
  await activateLicense(env, admin, devKeys, [], 'polyclinic');
  const radDoc = await createStaff(env, admin, 'doctor', 'totrad');
  const radId = (await env.all("SELECT id FROM users WHERE username='totrad'"))[0].id;
  await env.call(`/api/users/${radId}/record-permissions`, {
    cookie: admin, method: 'PUT', expected: 200,
    body: { permissions: { view_previous_visits: true }, department: 'radiology' }
  });
  await env.call('/api/admin/feature-toggles', {
    cookie: admin, method: 'PUT', body: { strict_provider_privacy: false }
  });

  const patient = (await env.call('/api/patients', {
    cookie: admin, method: 'POST', expected: 201, body: { full_name: 'مريض مختلط', age: 44, gender: 'أنثى' }
  })).data;

  // 210 radiology studies (past the page) and 210 lab studies (another
  // department). The doctor's totals must cover ALL 210 of their own and none
  // of the other department's — while the page only shows 200 rows.
  await seedStudies(env, { patientId: patient.id, count: 210, modality: 'CT', namePrefix: 'CT', price: 10, paidAmount: 4 });
  await seedStudies(env, { patientId: patient.id, count: 210, modality: 'LAB', namePrefix: 'LAB', price: 7, paidAmount: 7, department: 'lab' });

  const record = (await env.call(`/api/patients/${patient.id}/medical-record`, { cookie: radDoc })).data.record;
  assert.equal(record.examinations.length, 200, 'page capped');
  assert.equal(record.summary.total_examinations, 210, 'only the visible department, but ALL of it');
  assert.equal(record.summary.total_price, 2100, 'radiology money only');
  assert.equal(record.summary.total_paid, 840);
  // The lifetime date bounds must also describe only authorized studies.
  const radOldest = (await env.all(
    "SELECT MIN(created_at) AS m FROM studies WHERE patient_id = ? AND modality = 'CT'", [patient.id]
  ))[0];
  assert.equal(record.summary.first_visit_at, radOldest.m);
});

test('REGRESSION: a selected visit older than the history page is still resolved and scoped', { timeout: 180000 }, async (t) => {
  const devKeys = makeEd25519KeyPair();
  const env = await startTestServer(t, { RIS_LICENSE_PUBLIC_KEY: devKeys.publicKey, RIS_UPLOADS_DIR: makeUploadsDir(t) });
  const admin = await env.login('admin', 'testadmin');
  await activateLicense(env, admin, devKeys, ['prior_studies_archive'], 'radiology');
  const doctor = await createStaff(env, admin, 'doctor', 'pageguy');
  const doctorId = (await env.all("SELECT id FROM users WHERE username='pageguy'"))[0].id;

  const patient = (await env.call('/api/patients', {
    cookie: admin, method: 'POST', expected: 201, body: { full_name: 'مريض قديم', age: 71, gender: 'ذكر' }
  })).data;

  // An OLD visit, written first, with content that must follow it.
  const oldVisit = await registerVisit(env, admin, {
    patient_id: patient.id, modality: 'CT', study_name: 'CT Old Visit',
    price: 100, paid_amount: 20,
    clinical_data: { diagnosis: 'DIAGNOSIS OF THE OLD VISIT' }
  });
  await env.call(`/api/patients/${patient.id}/medical-record/notes`, {
    cookie: admin, method: 'POST', expected: 201,
    body: { body: 'note on the old visit', study_id: oldVisit.id }
  });
  // Then push it well past the 200-study page.
  await seedStudies(env, { patientId: patient.id, count: 240, price: 10, paidAmount: 5 });

  // A NEWER visit carrying its own diagnosis. The exclusion assertion below is
  // only meaningful if a competing diagnosis actually EXISTS: the bulk seeder
  // writes no clinical data, so without this row "no other visit's diagnosis is
  // visible" would hold trivially and could never fail. It is registered
  // explicitly (rather than seeded) so its clinical_data is real.
  await registerVisit(env, admin, {
    patient_id: patient.id, modality: 'CT', study_name: 'CT Newer Visit',
    price: 100, paid_amount: 20,
    clinical_data: { diagnosis: 'DIAGNOSIS OF THE NEWER VISIT' }
  });

  // Revert "previous visits" so the caller is scoped to ONE visit.
  await env.call(`/api/users/${doctorId}/record-permissions`, {
    cookie: admin, method: 'PUT', expected: 200, body: { permissions: { view_previous_visits: false } }
  });

  // Selecting the OLD study — which is NOT in the 200-study page — must scope
  // the record to THAT visit. If the selection were resolved from the page, the
  // visit would be unresolvable and the caller would see an empty record.
  const oldRecord = (await env.call(
    `/api/patients/${patient.id}/medical-record?study_id=${oldVisit.id}`, { cookie: doctor }
  )).data.record;

  assert.equal(oldRecord.current_visit_id, oldVisit.visit_id, 'the selected visit resolves outside the page');
  assert.equal(oldRecord.examinations.length, 1);
  assert.equal(oldRecord.examinations[0].id, oldVisit.id, 'the selected study, not a page member');
  assert.equal(oldRecord.diagnoses.some((d) => d.text === 'DIAGNOSIS OF THE OLD VISIT'), true,
    'the selected visit\'s own content survives');
  // The competing diagnosis is genuinely present in the database, so the
  // narrowing below is a real exclusion rather than a vacuous one.
  const newerSeeded = (await env.all(
    "SELECT COUNT(*) AS c FROM studies WHERE patient_id = ? AND clinical_data_json LIKE '%DIAGNOSIS OF THE NEWER VISIT%'",
    [patient.id]
  ))[0];
  assert.equal(Number(newerSeeded.c), 1, 'the fixture seeded a competing newer-visit diagnosis');
  assert.equal(oldRecord.diagnoses.some((d) => d.text === 'DIAGNOSIS OF THE NEWER VISIT'), false,
    'a newer visit\'s content stays hidden');
  assert.equal(oldRecord.diagnoses.some((d) => /^DIAGNOSIS \d+$/.test(String(d.text || ''))), false,
    'other visits stay hidden');
  assert.equal(oldRecord.notes.length, 1, 'the selected visit\'s note is included');
  // The summary describes only the selected visit, not the 241-study history.
  assert.equal(oldRecord.summary.total_examinations, 1);
  assert.equal(oldRecord.summary.total_price, 100);
  assert.equal(oldRecord.summary.truncated, false);
});

test('REGRESSION: same-department historical visits stay hidden when previous-visit access is revoked', { timeout: 180000 }, async (t) => {
  // Identical department, identical modality: the ONLY control is
  // view_previous_visits. This is the case where department scoping cannot
  // accidentally make the assertion pass.
  const devKeys = makeEd25519KeyPair();
  const env = await startTestServer(t, { RIS_LICENSE_PUBLIC_KEY: devKeys.publicKey, RIS_UPLOADS_DIR: makeUploadsDir(t) });
  const admin = await env.login('admin', 'testadmin');
  await activateLicense(env, admin, devKeys, ['prior_studies_archive'], 'radiology');
  const doctor = await createStaff(env, admin, 'doctor', 'samedept');
  const doctorId = (await env.all("SELECT id FROM users WHERE username='samedept'"))[0].id;

  const patient = (await env.call('/api/patients', {
    cookie: admin, method: 'POST', expected: 201, body: { full_name: 'مريض نفس القسم', age: 33, gender: 'أنثى' }
  })).data;

  const earlier = await registerVisit(env, admin, {
    patient_id: patient.id, modality: 'CT', study_name: 'CT Earlier',
    price: 400, paid_amount: 100, clinical_data: { diagnosis: 'EARLIER VISIT DIAGNOSIS' }
  });
  await env.call(`/api/patients/${patient.id}/medical-record/notes`, {
    cookie: admin, method: 'POST', expected: 201, body: { body: 'earlier visit note', study_id: earlier.id }
  });
  const current = await registerVisit(env, admin, {
    patient_id: patient.id, modality: 'CT', study_name: 'CT Current',
    price: 250, paid_amount: 250, clinical_data: { diagnosis: 'CURRENT VISIT DIAGNOSIS' }
  });

  await env.call(`/api/users/${doctorId}/record-permissions`, {
    cookie: admin, method: 'PUT', expected: 200, body: { permissions: { view_previous_visits: false } }
  });

  const scoped = (await env.call(
    `/api/patients/${patient.id}/medical-record?study_id=${current.id}`, { cookie: doctor }
  )).data.record;

  assert.equal(scoped.examinations.length, 1);
  assert.equal(scoped.examinations[0].id, current.id);
  assert.equal(scoped.diagnoses.some((d) => d.text === 'EARLIER VISIT DIAGNOSIS'), false,
    'the earlier SAME-department visit is hidden');
  assert.equal(scoped.diagnoses.some((d) => d.text === 'CURRENT VISIT DIAGNOSIS'), true);
  assert.equal(scoped.notes.some((n) => n.study_id === earlier.id), false, 'its note is hidden too');
  // Money and history bounds must describe the selected visit only.
  // The withheld summary must not describe the full history either: no lifetime
  // page metadata, and the counts describe only the allowed visit.
  assert.equal(scoped.summary.page_size, undefined, 'no page metadata leaks the history size');
  assert.equal(scoped.summary.total_price, 250, 'the earlier visit\'s money is not counted');
  assert.equal(scoped.summary.total_paid, 250);
  assert.equal(scoped.summary.total_examinations, 1);
  assert.equal(scoped.summary.total_visits, 1);
});

test('REGRESSION: deleting a study never turns its linked notes into standalone notes', { timeout: 150000 }, async (t) => {
  // `patient_clinical_notes.study_id` is ON DELETE SET NULL, so notes outlive
  // the examination they belong to. Without a recorded owner such a note looks
  // standalone and would be scoped by its author-supplied label.
  const f = await makePolyclinicFixture(t);
  const { env, admin, radDoc, labDoc, patient, labVisit } = f;

  // A study with NO financial rows: a paid study cannot be deleted at all
  // ("linked to preserved financial movements"), and the point here is the note
  // surviving a successful deletion.
  const freeVisit = await registerVisit(env, admin, {
    patient_id: patient.id, modality: 'CT', study_name: 'CT Deletable', price: 0, paid_amount: 0,
    performing_provider_id: f.radId
  });
  // A LEGACY row: written before owner_study_id existed, so it carries a live
  // study link but no recorded owner. The deletion path must still stamp the
  // owner from that link, otherwise the row becomes a standalone note.
  await env.run(
    `INSERT INTO patient_clinical_notes
       (patient_id, study_id, visit_id, note_type, title, body, specialty_fields_json,
        author_id, author_name, department, version, status, owner_study_id, owner_department)
     VALUES (?, ?, ?, 'clinical_note', '', 'note that outlives its study', '{}', NULL, 'admin', 'radiology', 1, 'active', NULL, '')`,
    [patient.id, freeVisit.id, freeVisit.visit_id]
  );
  const note = (await env.all(
    'SELECT id, owner_study_id, owner_department FROM patient_clinical_notes WHERE body = ?',
    ['note that outlives its study']
  ))[0];
  assert.equal(note.owner_study_id, null, 'the legacy row starts with no recorded owner');

  // Lab could NOT see it while the study existed…
  const beforeLab = (await env.call(`/api/patients/${patient.id}/medical-record/notes`, { cookie: labDoc })).data.notes;
  assert.equal(beforeLab.some((n) => n.id === note.id), false);

  // …and deleting the owning study must not hand it to them.
  const del = await fetch(`${env.base}/api/studies/${freeVisit.id}`, {
    method: 'DELETE', headers: { cookie: admin, 'content-type': 'application/json' }
  });
  const delBody = await del.text();
  assert.equal(del.status, 200, `the manager-authorized deletion succeeds: ${delBody.slice(0, 300)}`);

  const row = (await env.all(
    'SELECT study_id, owner_study_id, owner_department, status FROM patient_clinical_notes WHERE id = ?',
    [note.id]
  ))[0];
  assert.equal(row.study_id, null, 'the live link is cleared by the foreign key');
  assert.equal(row.owner_study_id, freeVisit.id, 'but the original owner is preserved');
  assert.equal(row.owner_department, 'radiology', 'and so is its department');
  assert.equal(row.status, 'active', 'the note itself is retained, not deleted');

  const afterLab = (await env.call(`/api/patients/${patient.id}/medical-record/notes`, { cookie: labDoc })).data.notes;
  assert.equal(afterLab.some((n) => n.id === note.id), false,
    'the orphaned note did not become a standalone lab note');

  // No one may edit it: the authority it was written under is gone.
  const editAttempt = await fetch(`${env.base}/api/patients/${patient.id}/medical-record/notes/${note.id}/correct`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: radDoc },
    body: JSON.stringify({ body: 'rewriting an orphan', reason: 'x' })
  });
  await editAttempt.text();
  assert.equal(editAttempt.status, 409, 'an orphaned note cannot be corrected');

  // A genuinely standalone note still follows the label rule — the fix is not
  // "hide every unlinked note".
  const standalone = (await env.call(`/api/patients/${patient.id}/medical-record/notes`, {
    cookie: admin, method: 'POST', expected: 201, body: { body: 'true standalone note', department: 'lab' }
  })).data.note;
  assert.equal(standalone.owner_study_id, null, 'a note written without a study has no owner');
  const labAfter = (await env.call(`/api/patients/${patient.id}/medical-record/notes`, { cookie: labDoc })).data.notes;
  assert.equal(labAfter.some((n) => n.id === standalone.id), true,
    'an unowned note in the caller own department stays visible');
  void labVisit;
});

test('REGRESSION: note authority follows a reclassified study, not a stale snapshot', { timeout: 150000 }, async (t) => {
  const f = await makePolyclinicFixture(t);
  const { env, admin, radDoc, labDoc, patient, labVisit } = f;

  // A note written against a LAB study by an admin.
  const note = (await env.call(`/api/patients/${patient.id}/medical-record/notes`, {
    cookie: admin, method: 'POST', expected: 201, body: { body: 'reclassification subject', study_id: labVisit.id }
  })).data.note;
  assert.equal(note.owner_department, 'lab');

  // The radiology doctor may not touch it while it is a lab study.
  const before = await fetch(`${env.base}/api/patients/${patient.id}/medical-record/notes/${note.id}/correct`, {
    method: 'POST', headers: { 'content-type': 'application/json', cookie: radDoc },
    body: JSON.stringify({ body: 'hijack before reclass', reason: 'x' })
  });
  await before.text();
  assert.equal(before.status, 403, 'a cross-department note is refused');

  // Reclassify the study into radiology. The LABEL on the note stays "lab", so
  // answering from the note's own column would still refuse — the authority
  // must come from the study row read inside the transaction.
  await env.run("UPDATE studies SET modality = 'CT', clinical_data_json = '{}' WHERE id = ?", [labVisit.id]);
  const after = await fetch(`${env.base}/api/patients/${patient.id}/medical-record/notes/${note.id}/correct`, {
    method: 'POST', headers: { 'content-type': 'application/json', cookie: radDoc },
    body: JSON.stringify({ body: 'now legitimately radiology', reason: 'reclassified' })
  });
  const afterBody = await after.json();
  assert.equal(after.status, 201, `the owning study now authorizes it (got ${after.status} ${JSON.stringify(afterBody)})`);
  assert.equal(afterBody.note.body, 'now legitimately radiology');
  // The lab doctor has lost it, because the study they owned left their scope.
  const labView = (await env.call(`/api/patients/${patient.id}/medical-record/notes`, { cookie: labDoc })).data.notes;
  assert.equal(labView.some((n) => n.id === afterBody.note.id), false,
    'the reclassified study no longer grants lab access');
});

test('REGRESSION: a note write re-checks its owner after a concurrent reclassification', { timeout: 150000 }, async (t) => {
  // The owning study is reclassified from radiology to lab WHILE the note
  // correction is being prepared. Authorization must be read inside the write
  // transaction, so the correction is judged against the study as it stands at
  // commit time — never against a snapshot taken before the change.
  const f = await makePolyclinicFixture(t);
  const { env, admin, radDoc, patient, radVisit } = f;

  const note = (await env.call(`/api/patients/${patient.id}/medical-record/notes`, {
    cookie: admin, method: 'POST', expected: 201, body: { body: 'racing note', study_id: radVisit.id }
  })).data.note;
  assert.equal(note.owner_department, 'radiology');

  // Issue MANY corrections while the study genuinely changes underneath them.
  // Whichever way the interleaving lands, every committed version must have
  // been authorized against a study that was radiology at that moment; once the
  // study is lab, no further version may be written.
  const corrections = [];
  for (let i = 0; i < 5; i += 1) {
    corrections.push(fetch(`${env.base}/api/patients/${patient.id}/medical-record/notes/${note.id}/correct`, {
      method: 'POST', headers: { 'content-type': 'application/json', cookie: radDoc },
      body: JSON.stringify({ body: `racing version ${i}`, reason: 'race' })
    }));
  }
  // Flip the study to the lab department directly, so no study-edit authorization
  // path is involved and the change is unambiguous.
  await env.run('UPDATE studies SET modality = ?, clinical_data_json = ? WHERE id = ?', ['LAB', JSON.stringify({ department: 'lab' }), radVisit.id]);
  const results = await Promise.all(corrections);
  const statuses = [];
  for (const r of results) { statuses.push(r.status); await r.text(); }

  const finalModality = (await env.all('SELECT modality FROM studies WHERE id = ?', [radVisit.id]))[0].modality;
  assert.equal(finalModality, 'LAB', 'the study really is lab now');

  // Whatever committed before the flip is legitimate history; what matters is
  // that the LATEST state cannot be extended once the owner moved away.
  const afterFlip = await fetch(`${env.base}/api/patients/${patient.id}/medical-record/notes/${note.id}/correct`, {
    method: 'POST', headers: { 'content-type': 'application/json', cookie: radDoc },
    body: JSON.stringify({ body: 'after the study moved to lab', reason: 'post-flip' })
  });
  await afterFlip.text();
  assert.equal(afterFlip.status, 403, `a correction after the owner moved is refused (got ${afterFlip.status})`);
  const leaked = await env.all(
    "SELECT COUNT(*) AS c FROM patient_clinical_notes WHERE body = 'after the study moved to lab'"
  );
  assert.equal(Number(leaked[0].c), 0, 'no version was written against the old authority');
  // Every concurrent attempt resolved to a definite verdict, never a 500.
  assert.ok(statuses.every((st) => [200, 201, 403, 409].includes(st)),
    `concurrent corrections returned definite verdicts, got ${JSON.stringify(statuses)}`);

  // The transaction boundary itself: the study is reclassified from CT to LAB
  // and back between two writes. A note written while it is LAB must be judged
  // by the row at commit time, not by any earlier reading of it.
  await env.run("UPDATE studies SET modality = 'CT', clinical_data_json = '{}' WHERE id = ?", [radVisit.id]);
  const beforeFlip = await fetch(`${env.base}/api/patients/${patient.id}/medical-record/notes/${note.id}/correct`, {
    method: 'POST', headers: { 'content-type': 'application/json', cookie: radDoc },
    body: JSON.stringify({ body: 'radiology again', reason: 'back to CT' })
  });
  await beforeFlip.text();
  assert.equal(beforeFlip.status, 201, 'radiology may write again once the study is CT');
  await env.run('UPDATE studies SET modality = ?, clinical_data_json = ? WHERE id = ?', ['LAB', JSON.stringify({ department: 'lab' }), radVisit.id]);
  const afterSecondFlip = await fetch(`${env.base}/api/patients/${patient.id}/medical-record/notes/${note.id}/correct`, {
    method: 'POST', headers: { 'content-type': 'application/json', cookie: radDoc },
    body: JSON.stringify({ body: 'lab now refuses', reason: 'second flip' })
  });
  await afterSecondFlip.text();
  assert.equal(afterSecondFlip.status, 403, 'the same note is refused once the owner moves away again');
});

test('REGRESSION: strict provider privacy also gates the selected-visit note window', { timeout: 150000 }, async (t) => {
  // The record-opening guard already refuses a doctor with no assignment when
  // strict privacy is on, so the window rule is proven where THAT guard passes:
  // the doctor is assigned to one study of the patient but must not open the
  // visit window of a DIFFERENT provider's study.
  const devKeys = makeEd25519KeyPair();
  const env = await startTestServer(t, { RIS_LICENSE_PUBLIC_KEY: devKeys.publicKey, RIS_UPLOADS_DIR: makeUploadsDir(t) });
  const admin = await env.login('admin', 'testadmin');
  await activateLicense(env, admin, devKeys, ['prior_studies_archive'], 'radiology');
  const mine = await createStaff(env, admin, 'doctor', 'minedoc');
  const mineId = (await env.all("SELECT id FROM users WHERE username='minedoc'"))[0].id;
  const other = await createStaff(env, admin, 'doctor', 'otherdoc');
  const otherId = (await env.all("SELECT id FROM users WHERE username='otherdoc'"))[0].id;

  const patient = (await env.call('/api/patients', {
    cookie: admin, method: 'POST', expected: 201, body: { full_name: 'مريض خصوصية', age: 51, gender: 'ذكر' }
  })).data;

  // One study assigned to each provider on the SAME patient.
  const myVisit = await registerVisit(env, admin, {
    patient_id: patient.id, modality: 'CT', study_name: 'CT Mine',
    price: 100, paid_amount: 40, performing_provider_id: mineId
  });
  const otherVisit = await registerVisit(env, admin, {
    patient_id: patient.id, modality: 'CT', study_name: 'CT Other',
    price: 100, paid_amount: 40, performing_provider_id: otherId
  });
  await env.call(`/api/patients/${patient.id}/medical-record/notes`, {
    cookie: admin, method: 'POST', expected: 201, body: { body: 'my visit note', study_id: myVisit.id }
  });
  await env.call(`/api/patients/${patient.id}/medical-record/notes`, {
    cookie: admin, method: 'POST', expected: 201, body: { body: 'other provider note', study_id: otherVisit.id }
  });
  for (const id of [mineId, otherId]) {
    await env.call(`/api/users/${id}/record-permissions`, {
      cookie: admin, method: 'PUT', expected: 200,
      body: { permissions: { view_clinical_notes: true, view_previous_visits: false }, department: 'radiology' }
    });
  }
  await env.call('/api/admin/feature-toggles', {
    cookie: admin, method: 'PUT', body: { strict_provider_privacy: true }
  });

  // My own study opens a window with my own note.
  const ownWindow = await env.call(
    `/api/patients/${patient.id}/medical-record/notes?study_id=${myVisit.id}`, { cookie: mine }
  );
  assert.equal(ownWindow.status, 200);
  assert.equal(ownWindow.data.notes.some((n) => n.body === 'my visit note'), true,
    'the assigned provider reads their own visit notes');

  // Another provider's study is not a window I may open, even though I hold
  // every note permission and can reach this patient's card through my own work.
  const foreignWindow = await env.call(
    `/api/patients/${patient.id}/medical-record/notes?study_id=${otherVisit.id}`, { cookie: mine }
  );
  assert.equal(foreignWindow.status, 200);
  assert.equal(foreignWindow.data.notes.length, 0,
    'a study the doctor cannot open grants no note window');
  assert.equal(foreignWindow.data.notes.some((n) => n.body === 'other provider note'), false);

  // With strict privacy off, another provider's study is open again — proving
  // the refusal above is the privacy policy and not a blanket denial. The
  // previous-visit permission is granted too, because with it FALSE the window
  // rule would exclude the note for an unrelated reason.
  await env.call('/api/admin/feature-toggles', {
    cookie: admin, method: 'PUT', body: { strict_provider_privacy: false }
  });
  await env.call(`/api/users/${mineId}/record-permissions`, {
    cookie: admin, method: 'PUT', expected: 200,
    body: { permissions: { view_clinical_notes: true, view_previous_visits: true }, department: 'radiology' }
  });
  const relaxed = await env.call(
    `/api/patients/${patient.id}/medical-record/notes?study_id=${otherVisit.id}`, { cookie: mine }
  );
  assert.equal(relaxed.data.notes.some((n) => n.body === 'other provider note'), true,
    'the toggle is what makes the difference');
  void other;
});

test('REGRESSION: reading notes requires BOTH the record and the notes grant', { timeout: 120000 }, async (t) => {
  const devKeys = makeEd25519KeyPair();
  const env = await startTestServer(t, { RIS_LICENSE_PUBLIC_KEY: devKeys.publicKey, RIS_UPLOADS_DIR: makeUploadsDir(t) });
  const admin = await env.login('admin', 'testadmin');
  await activateLicense(env, admin, devKeys, ['prior_studies_archive'], 'radiology');
  const doctor = await createStaff(env, admin, 'doctor', 'notesonly');
  const doctorId = (await env.all("SELECT id FROM users WHERE username='notesonly'"))[0].id;

  const patient = (await env.call('/api/patients', {
    cookie: admin, method: 'POST', expected: 201, body: { full_name: 'مريض تصريح', age: 44, gender: 'أنثى' }
  })).data;
  const visit = await registerVisit(env, admin, {
    patient_id: patient.id, modality: 'CT', study_name: 'CT Permit', price: 100, paid_amount: 100
  });
  await env.call(`/api/patients/${patient.id}/medical-record/notes`, {
    cookie: admin, method: 'POST', expected: 201, body: { body: 'gated note body', study_id: visit.id }
  });

  // Notes granted, record denied: BOTH paths must refuse.
  await env.call(`/api/users/${doctorId}/record-permissions`, {
    cookie: admin, method: 'PUT', expected: 200,
    body: { permissions: { view_patient_record: false, view_clinical_notes: true, view_previous_visits: true },
      department: 'radiology' }
  });
  const standalone = await env.call(`/api/patients/${patient.id}/medical-record/notes`, { cookie: doctor, expected: 403 });
  assert.equal(standalone.status, 403, `the standalone notes route requires the record grant; got ${JSON.stringify(standalone.data)}`);
  assert.equal(standalone.data.code, 'RECORD_PERMISSION_DENIED');
  assert.equal(standalone.data.permission, 'view_patient_record');

  const record = await env.call(`/api/patients/${patient.id}/medical-record`, { cookie: doctor, expected: 403 });
  assert.equal(record.status, 403, 'the record route refuses too — one rule, not two');

  // Both granted: the same caller now reads the note through both paths.
  await env.call(`/api/users/${doctorId}/record-permissions`, {
    cookie: admin, method: 'PUT', expected: 200,
    body: { permissions: { view_patient_record: true, view_clinical_notes: true, view_previous_visits: true },
      department: 'radiology' }
  });
  const okStandaloneRes = await env.call(`/api/patients/${patient.id}/medical-record/notes`, { cookie: doctor });
  assert.equal(okStandaloneRes.status, 200, `after restoring both grants the route must serve notes; got ${JSON.stringify(okStandaloneRes.data)}`);
  const okStandalone = okStandaloneRes.data.notes;
  assert.equal(okStandalone.some((n) => n.body === 'gated note body'), true);
  const okRecord = (await env.call(`/api/patients/${patient.id}/medical-record`, { cookie: doctor })).data.record;
  assert.equal(okRecord.notes.some((n) => n.body === 'gated note body'), true);

  // Revoking the NOTES grant alone hides them again on both paths.
  await env.call(`/api/users/${doctorId}/record-permissions`, {
    cookie: admin, method: 'PUT', expected: 200,
    body: { permissions: { view_patient_record: true, view_clinical_notes: false, view_previous_visits: true },
      department: 'radiology' }
  });
  const revoked = await env.call(`/api/patients/${patient.id}/medical-record/notes`, { cookie: doctor, expected: 403 });
  assert.equal(revoked.status, 403, 'the notes grant is still required');
  const recordNoNotes = (await env.call(`/api/patients/${patient.id}/medical-record`, { cookie: doctor })).data.record;
  assert.equal(recordNoNotes.notes.length, 0, 'the record simply omits notes when that grant is gone');
});

test('REGRESSION: a study-linked note is scoped by its owning study, not its stored label', { timeout: 120000 }, async (t) => {
  const f = await makePolyclinicFixture(t);
  const { env, labDoc, patient, radVisit } = f;

  // A note sitting on the RADIOLOGY study, but LABELLED "lab" — the kind of
  // mismatch an account without a department (or a department change) leaves
  // behind. Its stored label would let a lab doctor read it; its owning study
  // says otherwise.
  await env.run(
    `INSERT INTO patient_clinical_notes
       (patient_id, study_id, visit_id, note_type, title, body, specialty_fields_json, author_id, author_name, department, version, status)
     VALUES (?, ?, ?, 'clinical_note', '', 'radiology note mislabelled as lab', '{}', NULL, 'admin', 'lab', 1, 'active')`,
    [patient.id, radVisit.id, radVisit.visit_id]
  );

  const labNotes = (await env.call(`/api/patients/${patient.id}/medical-record/notes`, { cookie: labDoc })).data;
  const labBodies = (labNotes.notes || []).map((n) => n.body);
  assert.equal(labBodies.some((b) => String(b).includes('mislabelled as lab')), false,
    'the stored label must not be trusted over the owning study');

  // A genuinely unlabelled note with no study still follows the label rule.
  await env.run(
    `INSERT INTO patient_clinical_notes
       (patient_id, study_id, visit_id, note_type, title, body, specialty_fields_json, author_id, author_name, department, version, status)
     VALUES (?, NULL, NULL, 'clinical_note', '', 'standalone lab note', '{}', NULL, 'admin', 'lab', 1, 'active')`,
    [patient.id]
  );
  const labNotes2 = (await env.call(`/api/patients/${patient.id}/medical-record/notes`, { cookie: labDoc })).data;
  assert.equal((labNotes2.notes || []).some((n) => String(n.body).includes('standalone lab note')), true,
    'an unlinked note in the caller\'s own department stays visible');

  // And the radiology doctor sees the mislabelled note, because the STUDY is
  // what authorizes it — proving we did not simply hide it from everyone.
  const radDocCookie = f.radDoc;
  const radNotes = (await env.call(`/api/patients/${patient.id}/medical-record/notes`, { cookie: radDocCookie })).data;
  assert.equal((radNotes.notes || []).some((n) => String(n.body).includes('mislabelled as lab')), true,
    'the owning department still sees its own note');
});

test('REGRESSION: the paid archive add-on gates attachment metadata while the rest of the record stays available', { timeout: 120000 }, async (t) => {
  const devKeys = makeEd25519KeyPair();
  const uploads = makeUploadsDir(t);
  const env = await startTestServer(t, { RIS_LICENSE_PUBLIC_KEY: devKeys.publicKey, RIS_UPLOADS_DIR: uploads });
  const admin = await env.login('admin', 'testadmin');
  // Licence WITHOUT the archive add-on.
  await activateLicense(env, admin, devKeys, [], 'radiology');
  const patient = (await env.call('/api/patients', {
    cookie: admin, method: 'POST', expected: 201, body: { full_name: 'مريض الترخيص', age: 29, gender: 'ذكر' }
  })).data;
  const visit = await registerVisit(env, admin, {
    patient_id: patient.id, modality: 'CT', study_name: 'CT Basic', price: 200, paid_amount: 200
  });
  // With no add-on the upload itself is refused, so seed the row directly.
  await env.run(
    `INSERT INTO patient_attachments (patient_id, study_id, title, category, file_path, mime_type, file_size)
     VALUES (?, ?, 'legacy secret title', 'radiology_report', 'patient-history/x/a.pdf', 'application/pdf', 10)`,
    [patient.id, visit.id]
  );

  const record = (await env.call(`/api/patients/${patient.id}/medical-record`, { cookie: admin })).data.record;
  // The clinical record remains fully usable…
  assert.equal(record.examinations.length, 1);
  assert.equal(record.patient.full_name, 'مريض الترخيص');
  // …but attachment METADATA does not leak without the paid add-on.
  assert.equal(record.attachments.length, 0, 'attachment metadata needs the archive add-on');
  assert.equal(JSON.stringify(record).includes('legacy secret title'), false);
});

test('REGRESSION: the record entry point exists for a first visit and the viewer drops stale responses', () => {
  const doctorHtml = fs.readFileSync(path.join(ROOT, 'public', 'doctor.html'), 'utf8');
  const dom = new JSDOM(doctorHtml, { url: 'http://localhost/doctor.html', runScripts: 'outside-only' });
  const doc = dom.window.document;

  // The permanent-record button must NOT live inside the prior-history bar,
  // which is hidden whenever the patient has no earlier studies.
  const btn = doc.getElementById('docOpenRecordBtn');
  assert.ok(btn, 'record button exists');
  const alertBar = doc.getElementById('docPriorHistoryAlertBar');
  assert.equal(alertBar.contains(btn), false,
    'the record button is reachable on a first visit (outside the prior-history bar)');
  const toolbar = doc.getElementById('docRecordToolbar');
  assert.ok(toolbar && toolbar.contains(btn), 'the button has its own toolbar');

  const viewer = fs.readFileSync(path.join(ROOT, 'public', 'patient-record-ui.js'), 'utf8');
  // Stale asynchronous responses must not render another patient's data.
  assert.match(viewer, /generation/, 'viewer tracks a request generation');
  assert.match(viewer, /generation !== state\.generation/, 'stale responses are discarded');
  assert.match(viewer, /state\.generation \+= 1/, 'close() invalidates in-flight loads');
});
