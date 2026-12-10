'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const licensing = require('../lib/licensing');
const {
  DEVELOPMENT_LICENSE_MODE_ENV,
  isDevelopmentLicenseModeEnabled,
  createDevelopmentLicenseState
} = require('../lib/development-license-mode');

const localDevEnv = (overrides = {}) => ({
  NODE_ENV: 'development',
  [DEVELOPMENT_LICENSE_MODE_ENV]: '1',
  MEDCORE_BIND_HOST: '127.0.0.1',
  ...overrides
});

test('license development mode requires an explicit source-development opt-in on loopback', () => {
  assert.equal(isDevelopmentLicenseModeEnabled({ env: localDevEnv() }), true);
  const unconfiguredBindEnv = localDevEnv();
  delete unconfiguredBindEnv.MEDCORE_BIND_HOST;
  assert.equal(isDevelopmentLicenseModeEnabled({ env: unconfiguredBindEnv }), false,
    'do not assume the legacy server default is loopback');
  assert.equal(isDevelopmentLicenseModeEnabled({ env: localDevEnv({ MEDCORE_BIND_HOST: 'localhost' }) }), true);
  assert.equal(isDevelopmentLicenseModeEnabled({ env: localDevEnv({ MEDCORE_BIND_HOST: '127.0.0.2' }) }), true);
  assert.equal(isDevelopmentLicenseModeEnabled({ env: localDevEnv({ MEDCORE_BIND_HOST: '127.256.0.1' }) }), false);
  assert.equal(isDevelopmentLicenseModeEnabled({ env: localDevEnv({ [DEVELOPMENT_LICENSE_MODE_ENV]: '' }) }), false);
  assert.equal(isDevelopmentLicenseModeEnabled({ env: localDevEnv({ [DEVELOPMENT_LICENSE_MODE_ENV]: 'true' }) }), false);
  assert.equal(isDevelopmentLicenseModeEnabled({ env: localDevEnv({ NODE_ENV: 'production' }) }), false);
  assert.equal(isDevelopmentLicenseModeEnabled({ env: localDevEnv(), isPackaged: true }), false);
  assert.equal(isDevelopmentLicenseModeEnabled({ env: localDevEnv({ MEDCORE_SERVICE_MODE: '1' }) }), false);
  assert.equal(isDevelopmentLicenseModeEnabled({ env: localDevEnv({ MEDCORE_BIND_HOST: '192.168.1.20' }) }), false);
  assert.equal(isDevelopmentLicenseModeEnabled({ env: localDevEnv({
    MEDCORE_BIND_HOST: '192.168.1.20',
    MEDCORE_ALLOW_INSECURE_LAN_HTTP: '1'
  }) }), false);
  assert.equal(isDevelopmentLicenseModeEnabled({ env: localDevEnv({ MEDCORE_BIND_HOST: '0.0.0.0' }) }), false);
});

test('development state is clearly non-commercial and can only replace a missing key', () => {
  const missing = licensing.resolveLicenseState({
    hardwareId: 'MK-0000-1111-2222',
    nowMs: Date.parse('2026-12-10T12:00:00.000Z')
  });
  assert.equal(missing.status, 'missing');
  const development = createDevelopmentLicenseState(missing);
  assert.equal(development.is_active, true);
  assert.equal(development.status, 'development');
  assert.equal(development.code, 'LICENSE_DEVELOPMENT_MODE');
  assert.equal(development.facility_mode, 'radiology');
  assert.equal(development.licensed_facility_name, 'بيئة تطوير محلية');
  assert.deepEqual(development.features, [], 'development mode grants no paid add-ons');
  assert.equal(development.plan_type, 'development');
  assert.equal(development.development_mode, true);
  assert.match(development.message, /لا يمثل ترخيصاً تجارياً/);

  for (const status of ['licensed', 'expired', 'invalid', 'clock_rollback']) {
    const existing = { status, is_active: status === 'licensed' };
    assert.equal(createDevelopmentLicenseState(existing), existing, `${status} states remain under normal verification`);
  }
});
