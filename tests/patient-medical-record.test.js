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

  // A new note may be appended to an approved study (an addendum is new
  // content), but it is born locked: it can never be corrected in place while
  // the report stays approved, and the approved report text itself is intact.
  const addendum = (await env.call(`/api/patients/${patient.id}/medical-record/notes`, {
    cookie: doctor, method: 'POST', expected: 201,
    body: { body: 'addendum after approval', study_id: priorId }
  })).data.note;
  assert.equal(addendum.editable, false, 'notes under an approved report are frozen');
  assert.equal(addendum.study_approved, true);
  const lockedCorrection = await env.call(`/api/patients/${patient.id}/medical-record/notes/${addendum.id}/correct`, {
    cookie: doctor, method: 'POST', expected: 409,
    body: { body: 'trying to rewrite the addendum', reason: 'correction' }
  });
  assert.match(lockedCorrection.data.error, /معتمد|مقفل/);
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
