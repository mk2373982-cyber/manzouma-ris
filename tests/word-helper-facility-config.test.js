'use strict';

// License-aware Smart Helper: the Word sidebar must receive the SERVER-
// VERIFIED facility configuration (signed license mode, add-on entitlements,
// effective feature toggles) — never a client-selected mode — and see license
// renewals on the next fetch without reinstalling the helper.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { startTestServer } = require('./helpers/server');
const licensing = require('../lib/licensing');

function makeEd25519KeyPair() {
  return crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
}

test('word-addin /config serves the license-verified facility mode to the Smart Helper', { timeout: 60000 }, async (t) => {
  const devKeys = makeEd25519KeyPair();
  const env = await startTestServer(t, { RIS_LICENSE_PUBLIC_KEY: devKeys.publicKey });
  const admin = await env.login('admin', 'testadmin');

  // 1. Server-side auth: the helper config is never public.
  await env.call('/api/word-addin/config', { expected: 401 });

  // 2. Default (trial) configuration.
  const cfg = (await env.call('/api/word-addin/config', { cookie: admin })).data;
  assert.equal(cfg.facility_mode, 'radiology');
  assert.ok(cfg.license && typeof cfg.license.is_active === 'boolean', 'license state included');
  assert.equal(typeof cfg.licensed_features.prior_studies_archive, 'boolean', 'paid add-on state included');
  assert.ok(cfg.feature_toggles && typeof cfg.feature_toggles === 'object', 'effective feature toggles included');
  assert.equal(cfg.feature_toggles.enable_word_helper, true, 'Word Helper enabled by default');

  // The helper mirrors the same mode the admin settings API reports.
  const settings = (await env.call('/api/settings', { cookie: admin })).data;
  assert.equal(cfg.facility_mode, settings.facility_mode || 'radiology');

  // 3. After a SIGNED license activation the next fetch returns the new mode
  //    — configuration updates flow without any helper reinstallation.
  const hwId = (await env.call('/api/license/status', { cookie: admin })).data.hardware_id;
  const key = licensing.signLicensePayload({
    facility_name: 'مختبر تجريبي',
    facility_mode: 'lab',
    hardware_id: hwId,
    plan_type: 'lifetime',
    expires_at: null
  }, devKeys.privateKey);
  await env.call('/api/license/activate', {
    cookie: admin,
    method: 'POST',
    body: { license_key: key }
  });

  const labCfg = (await env.call('/api/word-addin/config', { cookie: admin })).data;
  assert.equal(labCfg.facility_mode, 'lab', 'helper sees the renewed license mode');
  assert.equal(labCfg.license.is_active, true);
  assert.equal(labCfg.feature_toggles.enable_word_helper, true, 'Word Helper available under the lab license');
});
