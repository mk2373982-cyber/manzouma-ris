'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { makeDocx } = require('../report-documents');
const fetch = require('./helpers/fetch');
const { startTestServer } = require('./helpers/server');

async function createDoctor(env, admin, username) {
  const password = `${username}-pass-1`;
  await env.call('/api/users', {
    cookie: admin, method: 'POST', expected: 201,
    body: { username, full_name: username, role: 'doctor', password }
  });
  const rows = await env.all('SELECT id FROM users WHERE username = ?', [username]);
  return { id: Number(rows[0].id), cookie: await env.login(username, password) };
}

async function createStudy(env, admin, name, providerId = null) {
  return (await env.call('/api/studies', {
    cookie: admin, method: 'POST', expected: 201,
    body: { full_name: name, modality: 'CT', study_name: name, price: 100,
      paid_amount: 100, payment_method: 'Cash', ...(providerId ? { performing_provider_id: providerId } : {}) }
  })).data;
}

async function wordDocument(study, text) {
  return makeDocx({
    id: study.id, patient_id: study.patient_id, full_name: study.full_name,
    patient_code: study.patient_code, modality: study.modality, study_name: study.study_name
  }, { print_mode: 'preprinted_paper' }, `<p>${text}</p>`, '', {});
}

async function assertWordImportDenied(env, id, cookie, bytes) {
  const form = new FormData();
  form.append('document', new Blob([bytes]), 'report.docx');
  const response = await fetch(`${env.base}/api/studies/${id}/word-import`, {
    method: 'POST', headers: { cookie }, body: form
  });
  const text = await response.text();
  assert.equal(response.status, 403, text);
}

async function assertWordSyncDenied(env, id, cookie, bytes) {
  const response = await fetch(`${env.base}/api/studies/${id}/word-sync`, {
    method: 'POST', headers: { cookie, 'content-type': 'application/octet-stream' }, body: bytes
  });
  const text = await response.text();
  assert.equal(response.status, 403, text);
}

test('strict provider privacy blocks report and Word access to unassigned and other-doctor studies', { timeout: 180000 }, async (t) => {
  const env = await startTestServer(t);
  const admin = await env.login('admin', 'testadmin');
  const doctor = await createDoctor(env, admin, 'release_doctor');
  const otherDoctor = await createDoctor(env, admin, 'release_other_doctor');
  const unassigned = await createStudy(env, admin, 'Unassigned RR03 Study');
  const assigned = await createStudy(env, admin, 'Assigned RR03 Study', doctor.id);
  const assignedToOther = await createStudy(env, admin, 'Other Doctor RR03 Study', otherDoctor.id);
  await env.call('/api/admin/feature-toggles', {
    cookie: admin, method: 'PUT', body: { strict_provider_privacy: true }
  });

  const original = await env.all(
    'SELECT status, report_text, assigned_doctor_id, performing_provider_id, signed_at FROM studies WHERE id = ?', [unassigned.id]
  );
  assert.equal(original[0].assigned_doctor_id, null);
  assert.equal(original[0].performing_provider_id, null);
  const unassignedDocx = await wordDocument(unassigned, 'Unauthorized unassigned report');
  const otherDoctorDocx = await wordDocument(assignedToOther, 'Unauthorized cross-provider report');

  for (const study of [unassigned, assignedToOther]) {
    const docx = study.id === unassigned.id ? unassignedDocx : otherDoctorDocx;
    await env.call(`/api/studies/${study.id}/report-preview`, {
      cookie: doctor.cookie, method: 'POST', expected: 403,
      body: { report_text: '<p>Unauthorized preview attempt</p>' }
    });
    await env.call(`/api/studies/${study.id}/report-review`, {
      cookie: doctor.cookie, method: 'POST', expected: 403,
      body: { report_text: '<p>Unauthorized review attempt</p>' }
    });
    await env.call(`/api/studies/${study.id}/word-launch-token`, {
      cookie: doctor.cookie, method: 'POST', expected: 403, body: {}
    });
    await env.call(`/api/studies/${study.id}/word-template`, {
      cookie: doctor.cookie, method: 'POST', expected: 403, body: {}
    });
    await env.call(`/api/studies/${study.id}/word-report`, {
      cookie: doctor.cookie, expected: 403
    });
    await env.call(`/api/studies/${study.id}/report`, {
      cookie: doctor.cookie, method: 'PUT', expected: 403,
      body: { status: 'completed', report_text: '<p>Unauthorized final report</p>', signature_name: 'Release Doctor' }
    });
    await assertWordImportDenied(env, study.id, doctor.cookie, docx);
    await assertWordSyncDenied(env, study.id, doctor.cookie, docx);
  }

  const afterDeniedAccess = await env.all(
    'SELECT status, report_text, assigned_doctor_id, performing_provider_id, signed_at FROM studies WHERE id = ?', [unassigned.id]
  );
  assert.deepEqual(afterDeniedAccess, original, 'denied report paths must not modify or claim an unassigned study');

  // The same workflows remain available to the explicitly assigned doctor.
  const assignedToken = await env.call(`/api/studies/${assigned.id}/word-launch-token`, {
    cookie: doctor.cookie, method: 'POST', expected: 201, body: {}
  });
  assert.match(assignedToken.data.token, /^wlt_[0-9a-f]{64}$/);
  const assignedPreview = await fetch(`${env.base}/api/studies/${assigned.id}/report-preview`, {
    method: 'POST', headers: { cookie: doctor.cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ report_text: '<p>Authorized assigned preview</p>' })
  });
  assert.equal(assignedPreview.status, 200, await assignedPreview.text());
  assert.match(assignedPreview.headers.get('content-type'), /application\/pdf/);

  // Completing a case in legacy non-strict mode may not silently claim it for
  // the completing doctor. Assignment remains an explicit reception/admin act.
  await env.call('/api/admin/feature-toggles', {
    cookie: admin, method: 'PUT', body: { strict_provider_privacy: false }
  });
  const legacyReportStudy = await createStudy(env, admin, 'Legacy unassigned report');
  await env.call(`/api/studies/${legacyReportStudy.id}/report`, {
    cookie: doctor.cookie, method: 'PUT', expected: 200,
    body: { status: 'completed', report_text: '<p>Approved without assignment mutation</p>', signature_name: 'Release Doctor' }
  });
  const reportAssignment = await env.all(
    'SELECT status, assigned_doctor_id, performing_provider_id FROM studies WHERE id = ?', [legacyReportStudy.id]
  );
  assert.equal(reportAssignment[0].status, 'completed');
  assert.equal(reportAssignment[0].assigned_doctor_id, null);
  assert.equal(reportAssignment[0].performing_provider_id, null);

  const legacyWordStudy = await createStudy(env, admin, 'Legacy unassigned Word sync');
  const legacyToken = await env.call(`/api/studies/${legacyWordStudy.id}/word-launch-token`, {
    cookie: doctor.cookie, method: 'POST', expected: 201, body: {}
  });
  const finalDocx = await wordDocument(legacyWordStudy, 'Word final without assignment mutation');
  const synced = await fetch(`${env.base}/api/studies/${legacyWordStudy.id}/word-sync?status=final`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${legacyToken.data.token}`,
      'content-type': 'application/octet-stream',
      'x-signature-name': 'Release Doctor'
    },
    body: finalDocx
  });
  const syncBody = await synced.json();
  assert.equal(synced.status, 200, JSON.stringify(syncBody));
  assert.equal(syncBody.study.status, 'completed');
  const wordAssignment = await env.all(
    'SELECT status, assigned_doctor_id, performing_provider_id FROM studies WHERE id = ?', [legacyWordStudy.id]
  );
  assert.equal(wordAssignment[0].status, 'completed');
  assert.equal(wordAssignment[0].assigned_doctor_id, null);
  assert.equal(wordAssignment[0].performing_provider_id, null);
});
