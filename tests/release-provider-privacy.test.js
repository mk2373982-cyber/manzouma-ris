'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fetch = require('./helpers/fetch');
const { startTestServer } = require('./helpers/server');

async function addDoctor(env, admin, username) {
  await env.call('/api/users', {
    cookie: admin, method: 'POST', expected: 201,
    body: { username, full_name: username, role: 'doctor', password: 'doctor-pass-1' }
  });
  const rows = await env.all('SELECT id FROM users WHERE username = ?', [username]);
  return { id: Number(rows[0].id), cookie: await env.login(username, 'doctor-pass-1') };
}

async function addPatientAndStudy(env, admin, providerId, name) {
  const patient = (await env.call('/api/patients', {
    cookie: admin, method: 'POST', expected: 201,
    body: { full_name: name, phone: `555${String(Date.now()).slice(-7)}` }
  })).data;
  const study = (await env.call('/api/studies', {
    cookie: admin, method: 'POST', expected: 201,
    body: { patient_id: patient.id, modality: 'CT', study_name: `${name} CT`, price: 100,
      paid_amount: 100, payment_method: 'Cash', performing_provider_id: providerId }
  })).data;
  return { patient, study };
}

test('strict provider privacy scopes patient, case-history, archive, and study-media routes', { timeout: 150000 }, async (t) => {
  const env = await startTestServer(t);
  const admin = await env.login('admin', 'testadmin');
  const owner = await addDoctor(env, admin, 'scope_owner');
  const outsider = await addDoctor(env, admin, 'scope_outsider');
  const own = await addPatientAndStudy(env, admin, owner.id, 'Assigned Patient');
  const foreign = await addPatientAndStudy(env, admin, outsider.id, 'Private Patient RR02');
  await env.call('/api/admin/feature-toggles', {
    cookie: admin, method: 'PUT', body: { strict_provider_privacy: true }
  });

  const patients = (await env.call('/api/patients', { cookie: owner.cookie })).data;
  assert.ok(patients.some((row) => row.id === own.patient.id));
  assert.equal(patients.some((row) => row.id === foreign.patient.id), false);
  const duplicates = (await env.call('/api/patients/check-duplicate?name=Private%20Patient%20RR02', {
    cookie: owner.cookie
  })).data;
  assert.deepEqual(duplicates.matches, []);
  await env.call(`/api/patients/${foreign.patient.id}`, { cookie: owner.cookie, expected: 403 });
  await env.call(`/api/patients/${foreign.patient.id}/history`, { cookie: owner.cookie, expected: 403 });
  await env.call(`/api/cases/lookup?q=${encodeURIComponent(foreign.patient.patient_code)}`, {
    cookie: owner.cookie, expected: 404
  });

  const archiveDir = path.join(env.env.RIS_UPLOADS_DIR, `patient_${foreign.patient.id}_archive`);
  fs.mkdirSync(archiveDir, { recursive: true });
  fs.writeFileSync(path.join(archiveDir, 'private.pdf'), '%PDF-private');
  await env.call(`/api/patients/${foreign.patient.id}/archives`, { cookie: owner.cookie, expected: 403 });
  await env.call(`/api/patients/${foreign.patient.id}/archives/private.pdf`, { cookie: owner.cookie, expected: 403 });
  await env.call(`/api/studies/${foreign.study.id}/images`, {
    cookie: owner.cookie, expected: 403
  });
  await env.call(`/api/studies/${foreign.study.id}/download-zip`, {
    cookie: owner.cookie, expected: 403
  });

  const ownDetails = await env.call(`/api/patients/${own.patient.id}`, { cookie: owner.cookie });
  assert.deepEqual(ownDetails.data.studies.map((row) => row.id), [own.study.id]);
  const ownDossier = (await env.call(`/api/cases/lookup?q=${encodeURIComponent(own.patient.patient_code)}`, {
    cookie: owner.cookie
  })).data;
  assert.deepEqual(ownDossier.studies.map((row) => row.id), [own.study.id]);
});

test('strict provider privacy filters SSE patient events per connected doctor', { timeout: 150000 }, async (t) => {
  const env = await startTestServer(t);
  const admin = await env.login('admin', 'testadmin');
  const owner = await addDoctor(env, admin, 'sse_owner');
  const outsider = await addDoctor(env, admin, 'sse_outsider');
  await env.call('/api/admin/feature-toggles', {
    cookie: admin, method: 'PUT', body: { strict_provider_privacy: true }
  });

  const abort = new AbortController();
  t.after(() => abort.abort());
  const response = await fetch(`${env.base}/api/events`, {
    headers: { cookie: owner.cookie }, signal: abort.signal
  });
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const connected = decoder.decode((await reader.read()).value);
  assert.match(connected, /event: connected/);

  const foreignFrame = reader.read().then(({ value }) => ({ type: 'frame', text: decoder.decode(value) }));
  await addPatientAndStudy(env, admin, outsider.id, 'SSE Private Patient');
  const foreignResult = await Promise.race([
    foreignFrame,
    new Promise((resolve) => setTimeout(() => resolve({ type: 'timeout' }), 300))
  ]);
  assert.equal(foreignResult.type, 'timeout', `foreign patient event leaked: ${foreignResult.text || ''}`);

  const ownFrame = foreignFrame;
  const created = await addPatientAndStudy(env, admin, owner.id, 'SSE Assigned Patient');
  const ownResult = await Promise.race([
    ownFrame,
    new Promise((resolve) => setTimeout(() => resolve({ type: 'timeout' }), 3000))
  ]);
  assert.equal(ownResult.type, 'frame', 'assigned study events remain available');
  assert.match(ownResult.text, /event: study:created/);
  assert.ok(ownResult.text.includes(`"study_id":${created.study.id}`));
});
