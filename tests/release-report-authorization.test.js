'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer } = require('./helpers/server');

async function createDoctor(env, admin) {
  await env.call('/api/users', {
    cookie: admin, method: 'POST', expected: 201,
    body: { username: 'release_doctor', full_name: 'Release Doctor', role: 'doctor', password: 'doctor-pass-1' }
  });
  const rows = await env.all("SELECT id FROM users WHERE username = 'release_doctor'");
  return { id: Number(rows[0].id), cookie: await env.login('release_doctor', 'doctor-pass-1') };
}

async function createStudy(env, admin, name, providerId = null) {
  return (await env.call('/api/studies', {
    cookie: admin, method: 'POST', expected: 201,
    body: { full_name: name, modality: 'CT', study_name: name, price: 100,
      paid_amount: 100, payment_method: 'Cash', ...(providerId ? { performing_provider_id: providerId } : {}) }
  })).data;
}

test('strict provider privacy blocks preview, Word access, and finalizing unassigned studies', { timeout: 180000 }, async (t) => {
  const env = await startTestServer(t);
  const admin = await env.login('admin', 'testadmin');
  const doctor = await createDoctor(env, admin);
  const unassigned = await createStudy(env, admin, 'Unassigned RR03 Study');
  const assigned = await createStudy(env, admin, 'Assigned RR03 Study', doctor.id);
  await env.call('/api/admin/feature-toggles', {
    cookie: admin, method: 'PUT', body: { strict_provider_privacy: true }
  });

  const original = await env.all(
    'SELECT status, report_text, assigned_doctor_id, signed_at FROM studies WHERE id = ?', [unassigned.id]
  );
  assert.equal(original[0].assigned_doctor_id, null);

  await env.call(`/api/studies/${unassigned.id}/report-preview`, {
    cookie: doctor.cookie, method: 'POST', expected: 403,
    body: { report_text: '<p>Unauthorized preview attempt</p>' }
  });
  await env.call(`/api/studies/${unassigned.id}/report-review`, {
    cookie: doctor.cookie, method: 'POST', expected: 403,
    body: { report_text: '<p>Unauthorized review attempt</p>' }
  });
  await env.call(`/api/studies/${unassigned.id}/word-launch-token`, {
    cookie: doctor.cookie, method: 'POST', expected: 403, body: {}
  });
  await env.call(`/api/studies/${unassigned.id}/word-template`, {
    cookie: doctor.cookie, method: 'POST', expected: 403, body: {}
  });
  await env.call(`/api/studies/${unassigned.id}/word-report`, {
    cookie: doctor.cookie, expected: 403
  });
  await env.call(`/api/studies/${unassigned.id}/report`, {
    cookie: doctor.cookie, method: 'PUT', expected: 403,
    body: { status: 'completed', report_text: '<p>Unauthorized final report</p>', signature_name: 'Release Doctor' }
  });

  const after = await env.all(
    'SELECT status, report_text, assigned_doctor_id, signed_at FROM studies WHERE id = ?', [unassigned.id]
  );
  assert.deepEqual(after, original, 'denied report paths must not modify or claim the study');

  const assignedToken = await env.call(`/api/studies/${assigned.id}/word-launch-token`, {
    cookie: doctor.cookie, method: 'POST', expected: 201, body: {}
  });
  assert.match(assignedToken.data.token, /^wlt_[0-9a-f]{64}$/);
});
