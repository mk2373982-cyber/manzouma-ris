'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const licensing = require('../lib/licensing');
const { createVendorPortalApp } = require('../vendor-portal/server');
const { startTestServer } = require('./helpers/server');
const fetch = require('./helpers/fetch');

const ROOT_DIR = path.resolve(__dirname, '..');
const FACILITY_MODES = licensing.ALLOWED_FACILITY_MODES;

function makeEd25519KeyPair() {
  return crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
}

function jsonResponse(value) {
  return {
    ok: true,
    status: 200,
    json: async () => value
  };
}

test('vendor dashboard offers all five facility modes for issuing and renewal/upgrade selection', { timeout: 30000 }, async (t) => {
  const keyPair = makeEd25519KeyPair();
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'medcore-facility-dashboard-'));
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

  const app = createVendorPortalApp({
    customersFilePath: path.join(tempRoot, 'customers.json'),
    keysDir: path.join(tempRoot, 'keys'),
    privateKeyPem: keyPair.privateKey,
    clientPublicKeyPem: keyPair.publicKey
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;

  const summary = await (await fetch(`${base}/api/studio/summary`)).json();
  assert.deepEqual(summary.modes.map((mode) => mode.key), FACILITY_MODES);
  const html = await (await fetch(`${base}/`)).text();
  const dom = new JSDOM(html, { url: `${base}/`, runScripts: 'outside-only' });
  const issueSelect = dom.window.document.getElementById('custFacilityMode');
  assert.deepEqual(Array.from(issueSelect.options, (option) => option.value), FACILITY_MODES);

  const customers = FACILITY_MODES.map((mode) => ({
    id: `customer-${mode}`,
    facility_name: `Test ${mode}`,
    doctor_name: '',
    governorate: '',
    whatsapp_phone: '',
    hardware_id: 'MK-1111-2222-3333',
    facility_mode: mode,
    facility_mode_label_ar: licensing.FACILITY_MODE_META[mode].labelAr,
    features: [],
    expires_at: 'lifetime',
    last_license_key: 'MRIS1.payload.signature',
    whatsapp_url: '',
    radar: { radar_status: 'lifetime', radar_label_ar: 'مدى الحياة', badge_color: 'emerald' }
  }));
  dom.window.fetch = async (url) => {
    if (url === '/api/studio/summary') return jsonResponse(summary);
    if (String(url).startsWith('/api/customers?')) return jsonResponse({ ok: true, customers });
    throw new Error(`Unexpected dashboard request ${url}`);
  };
  dom.window.eval(fs.readFileSync(path.join(ROOT_DIR, 'vendor-portal/public/dashboard.js'), 'utf8'));

  for (let attempt = 0; attempt < 30; attempt += 1) {
    if (dom.window.document.querySelectorAll('select[data-upgrade-select]').length === FACILITY_MODES.length) break;
    await new Promise((resolve) => setImmediate(resolve));
  }
  const renewalModeSelects = Array.from(dom.window.document.querySelectorAll('select[data-upgrade-select]'));
  assert.equal(renewalModeSelects.length, FACILITY_MODES.length, 'one mode selector is rendered for each customer');
  for (const select of renewalModeSelects) {
    assert.deepEqual(Array.from(select.options, (option) => option.value), FACILITY_MODES);
    assert.equal(select.value, customers.find((customer) => customer.id === select.dataset.upgradeSelect).facility_mode);
  }
  dom.window.close();
});

test('local dev server displays every selected mode without creating a commercial license', { timeout: 120000 }, async (t) => {
  for (const facilityMode of FACILITY_MODES) {
    const env = await startTestServer(t, {
      NODE_ENV: 'development',
      MEDCORE_DEV_LICENSE_BYPASS: '1',
      MEDCORE_DEV_FACILITY_MODE: facilityMode,
      MEDCORE_BIND_HOST: '127.0.0.1',
      disableTestLicense: true
    });
    const adminCookie = await env.login('admin', 'testadmin');
    const status = (await env.call('/api/license/status', { cookie: adminCookie })).data;
    const expectedMode = licensing.FACILITY_MODE_META[facilityMode];
    assert.equal(status.status, 'development', facilityMode);
    assert.equal(status.facility_mode, facilityMode);
    assert.equal(status.facility_mode_label_ar, expectedMode.labelAr);
    assert.deepEqual(status.capabilities, expectedMode.capabilities);
    const storedLicense = await env.all('SELECT license_key FROM system_license WHERE id = 1');
    assert.equal(storedLicense[0].license_key, '', 'development mode does not manufacture or store a signed customer key');
  }
});

test('issue, renewal, signature verification and activation preserve each of the five facility modes', { timeout: 120000 }, async (t) => {
  const keyPair = makeEd25519KeyPair();
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'medcore-vendor-issuance-'));
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
  const vendor = createVendorPortalApp({
    customersFilePath: path.join(tempRoot, 'customers.json'),
    keysDir: path.join(tempRoot, 'keys'),
    privateKeyPem: keyPair.privateKey,
    clientPublicKeyPem: keyPair.publicKey,
    getNowMs: () => Date.now()
  });
  const vendorServer = vendor.listen(0, '127.0.0.1');
  await new Promise((resolve) => vendorServer.once('listening', resolve));
  t.after(() => new Promise((resolve) => vendorServer.close(resolve)));
  const vendorBase = `http://127.0.0.1:${vendorServer.address().port}`;

  const client = await startTestServer(t, {
    RIS_LICENSE_PUBLIC_KEY: keyPair.publicKey,
    NODE_ENV: 'production',
    MEDCORE_DEV_LICENSE_BYPASS: '1',
    disableTestLicense: true
  });
  const adminCookie = await client.login('admin', 'testadmin');
  const initialLicense = (await client.call('/api/license/status', { cookie: adminCookie })).data;
  assert.equal(initialLicense.status, 'missing', 'production remains locked despite the dev opt-in variable');
  assert.equal(initialLicense.is_active, false);

  const invalidIssue = await fetch(`${vendorBase}/api/customers`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      facility_name: 'Invalid test mode',
      hardware_id: initialLicense.hardware_id,
      facility_mode: 'dental',
      plan_type: '30d'
    })
  });
  assert.equal(invalidIssue.status, 400, 'unsupported issue modes must not silently become radiology');
  assert.equal((await invalidIssue.json()).code, 'INVALID_FACILITY_MODE');

  for (const facilityMode of FACILITY_MODES) {
    const createResponse = await fetch(`${vendorBase}/api/customers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        facility_name: `Test ${facilityMode}`,
        hardware_id: initialLicense.hardware_id,
        facility_mode: facilityMode,
        plan_type: '30d'
      })
    });
    assert.equal(createResponse.status, 201, facilityMode);
    const created = await createResponse.json();
    assert.equal(created.customer.facility_mode, facilityMode);
    assert.equal(created.customer.history.at(-1).facility_mode, facilityMode);

    const issuedPayload = JSON.parse(Buffer.from(created.license_key.split('.')[1], 'base64url').toString('utf8'));
    assert.equal(issuedPayload.facility_mode, facilityMode, 'the signed issue payload names the selected facility mode');
    const issuedVerification = licensing.verifyLicenseKey(created.license_key, {
      expectedHardwareId: initialLicense.hardware_id,
      publicKeyPem: keyPair.publicKey
    });
    assert.equal(issuedVerification.valid, true, facilityMode);
    assert.equal(issuedVerification.facility_mode, facilityMode);

    const activatedIssue = await client.call('/api/license/activate', {
      cookie: adminCookie,
      method: 'POST',
      body: { license_key: created.license_key }
    });
    assert.equal(activatedIssue.data.license.facility_mode, facilityMode);
    assert.equal(activatedIssue.data.settings.facility_mode, facilityMode);
    assert.equal(activatedIssue.data.license.facility_mode_label_en, licensing.FACILITY_MODE_META[facilityMode].labelEn);

    const invalidRenewal = await fetch(`${vendorBase}/api/customers/${encodeURIComponent(created.customer.id)}/issue-key`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ facility_mode: 'dental', plan_type: '90d' })
    });
    assert.equal(invalidRenewal.status, 400, 'unsupported explicit modes must be rejected, never converted to radiology');
    assert.equal((await invalidRenewal.json()).code, 'INVALID_FACILITY_MODE');

    // The dashboard's one-click renewal omits facility_mode; this must retain
    // the customer's signed mode rather than reverting to a product default.
    const renewalResponse = await fetch(`${vendorBase}/api/customers/${encodeURIComponent(created.customer.id)}/issue-key`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ plan_type: '90d' })
    });
    assert.equal(renewalResponse.status, 200, facilityMode);
    const renewed = await renewalResponse.json();
    assert.equal(renewed.customer.facility_mode, facilityMode);
    assert.equal(renewed.customer.history.at(-1).facility_mode, facilityMode);
    const renewedPayload = JSON.parse(Buffer.from(renewed.license_key.split('.')[1], 'base64url').toString('utf8'));
    assert.equal(renewedPayload.facility_mode, facilityMode, 'renewal signs the existing facility mode');

    const renewedVerification = licensing.verifyLicenseKey(renewed.license_key, {
      expectedHardwareId: initialLicense.hardware_id,
      publicKeyPem: keyPair.publicKey
    });
    assert.equal(renewedVerification.valid, true, facilityMode);
    assert.equal(renewedVerification.facility_mode, facilityMode);

    const activatedRenewal = await client.call('/api/license/activate', {
      cookie: adminCookie,
      method: 'POST',
      body: { license_key: renewed.license_key }
    });
    assert.equal(activatedRenewal.data.license.facility_mode, facilityMode);
    assert.equal(activatedRenewal.data.settings.facility_mode, facilityMode);
    const current = (await client.call('/api/license/status', { cookie: adminCookie })).data;
    assert.equal(current.facility_mode, facilityMode);
    assert.equal(current.facility_mode_label_ar, licensing.FACILITY_MODE_META[facilityMode].labelAr);
    assert.deepEqual(current.capabilities, licensing.FACILITY_MODE_META[facilityMode].capabilities);

    // Match the dashboard's facility selector: reissue while explicitly
    // selecting another licensed type. Cycling targets all five destination
    // modes through the same single MedCore application.
    const selectedMode = FACILITY_MODES[(FACILITY_MODES.indexOf(facilityMode) + 1) % FACILITY_MODES.length];
    const selectedModeRenewal = await fetch(`${vendorBase}/api/customers/${encodeURIComponent(created.customer.id)}/issue-key`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ facility_mode: selectedMode, extend_from_current: false })
    });
    assert.equal(selectedModeRenewal.status, 200, `${facilityMode} -> ${selectedMode}`);
    const upgraded = await selectedModeRenewal.json();
    assert.equal(upgraded.customer.facility_mode, selectedMode);
    const upgradedVerification = licensing.verifyLicenseKey(upgraded.license_key, {
      expectedHardwareId: initialLicense.hardware_id,
      publicKeyPem: keyPair.publicKey
    });
    assert.equal(upgradedVerification.valid, true);
    assert.equal(upgradedVerification.facility_mode, selectedMode);
    const activatedUpgrade = await client.call('/api/license/activate', {
      cookie: adminCookie,
      method: 'POST',
      body: { license_key: upgraded.license_key }
    });
    assert.equal(activatedUpgrade.data.license.facility_mode, selectedMode);
    assert.equal(activatedUpgrade.data.settings.facility_mode, selectedMode);
  }
});
