'use strict';

const crypto = require('node:crypto');
const licensing = require('../../lib/licensing');

function createTestLicenseKeys() {
  return crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
}

async function activateTestLicense(fetch, base, cookie, keys, {
  facilityName = 'Automated Test Facility', facilityMode = 'radiology', planType = 'lifetime', expiresAt = 'lifetime'
} = {}) {
  const statusResponse = await fetch(`${base}/api/license/status`, { headers: { cookie } });
  if (!statusResponse.ok) throw new Error(`Unable to read test license status (${statusResponse.status})`);
  const status = await statusResponse.json();
  // Licensing is disabled for local use: the server is already active and
  // licence activation is unnecessary (and its pseudo hardware id is not signable).
  if (status.is_active) return { licenseKey: null, license: status };
  const licenseKey = licensing.signLicensePayload({
    hardware_id: status.hardware_id,
    facility_name: facilityName,
    facility_mode: facilityMode,
    plan_type: planType,
    expires_at: expiresAt
  }, keys.privateKey);
  const response = await fetch(`${base}/api/license/activate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ license_key: licenseKey })
  });
  if (!response.ok) throw new Error(`Unable to activate test license: ${response.status} ${await response.text()}`);
  return { licenseKey, license: (await response.json()).license };
}

module.exports = { createTestLicenseKeys, activateTestLicense };
