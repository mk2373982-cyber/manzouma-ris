'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer } = require('./helpers/server');

test('temporary development mode bypasses licensing and hides activation UI', { timeout: 60000 }, async (t) => {
  const env = await startTestServer(t, {
    RIS_LICENSE_ENFORCEMENT: 'false',
    disableTestLicense: true
  });

  const settings = await env.call('/api/settings');
  assert.equal(settings.data.license_active, true);
  assert.equal(settings.data.license_status, 'disabled');
  assert.equal(settings.data.license_enforcement_enabled, false);
  assert.equal(settings.data.facility_mode, 'polyclinic');
  assert.ok(settings.data.licensed_features.includes('prior_studies_archive'));

  const admin = await env.login('admin', 'testadmin');
  const page = await fetch(`${env.base}/admin.html`, { headers: { cookie: admin } });
  assert.equal(page.status, 200);
  assert.match(await page.text(), /id="licenseSystemCard" class="hidden/);

  await env.call('/api/license/status', { cookie: admin, expected: 404 });
  await env.call('/api/license/activate', {
    cookie: admin,
    method: 'POST',
    body: { license_key: 'not-used-in-development-mode' },
    expected: 404
  });

  // A normal protected admin mutation still passes the global license gate.
  await env.call('/api/admin/feature-toggles', {
    cookie: admin,
    method: 'PUT',
    body: { feature_toggles: {} },
    expected: 200
  });
});
