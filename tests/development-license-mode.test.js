'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const licensing = require('../lib/licensing');
const {
  DEVELOPMENT_LICENSE_MODE_ENV,
  DEVELOPMENT_FACILITY_MODE_ENV,
  isDevelopmentLicenseModeEnabled,
  createDevelopmentLicenseState
} = require('../lib/development-license-mode');
const {
  resolveDevelopmentMode,
  createDevelopmentEnvironment
} = require('../scripts/run-local-dev');

const localDevEnv = (overrides = {}) => ({
  NODE_ENV: 'development',
  [DEVELOPMENT_LICENSE_MODE_ENV]: '1',
  MEDCORE_BIND_HOST: '127.0.0.1',
  ...overrides
});

test('license development mode requires an explicit source-development opt-in on loopback', () => {
  assert.equal(isDevelopmentLicenseModeEnabled({ env: localDevEnv() }), true);
  for (const mode of licensing.ALLOWED_FACILITY_MODES) {
    assert.equal(isDevelopmentLicenseModeEnabled({ env: localDevEnv({ [DEVELOPMENT_FACILITY_MODE_ENV]: mode }) }), true, mode);
  }
  assert.equal(isDevelopmentLicenseModeEnabled({ env: localDevEnv({ [DEVELOPMENT_FACILITY_MODE_ENV]: 'dental' }) }), false);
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
  const defaultDevelopment = createDevelopmentLicenseState(missing, 'radiology');
  assert.equal(defaultDevelopment.facility_mode, 'radiology');

  for (const facilityMode of licensing.ALLOWED_FACILITY_MODES) {
    const modeMeta = licensing.FACILITY_MODE_META[facilityMode];
    const development = createDevelopmentLicenseState(missing, facilityMode);
    assert.equal(development.is_active, true, facilityMode);
    assert.equal(development.status, 'development', facilityMode);
    assert.equal(development.code, 'LICENSE_DEVELOPMENT_MODE', facilityMode);
    assert.equal(development.facility_mode, facilityMode);
    assert.equal(development.facility_mode_label_ar, modeMeta.labelAr);
    assert.equal(development.facility_mode_label_en, modeMeta.labelEn);
    assert.equal(development.facility_mode_badge_ar, modeMeta.badgeAr);
    assert.deepEqual(development.allowed_modalities, [...modeMeta.modalities]);
    assert.deepEqual(development.capabilities, { ...modeMeta.capabilities });
    assert.equal(development.licensed_facility_name, 'بيئة تطوير محلية');
    assert.deepEqual(development.features, [], 'development mode grants no paid add-ons');
    assert.equal(development.plan_type, 'development');
    assert.equal(development.development_mode, true);
    assert.match(development.message, /لا يمثل ترخيصاً تجارياً/);
  }
  assert.equal(createDevelopmentLicenseState(missing, 'dental'), missing,
    'an unsupported development mode must not be silently converted to radiology');

  for (const status of ['licensed', 'expired', 'invalid', 'clock_rollback']) {
    const existing = { status, is_active: status === 'licensed' };
    assert.equal(createDevelopmentLicenseState(existing), existing, `${status} states remain under normal verification`);
  }
});

test('dev:license selects all five modes and assigns an isolated persistent sandbox and database per mode', () => {
  const projectRoot = path.join(os.tmpdir(), 'medcore-dev-mode-path-test');
  assert.equal(resolveDevelopmentMode([], {}), 'radiology');
  assert.equal(resolveDevelopmentMode([], { [DEVELOPMENT_FACILITY_MODE_ENV]: 'lab' }), 'lab');
  assert.equal(resolveDevelopmentMode(['--mode', 'clinic'], { [DEVELOPMENT_FACILITY_MODE_ENV]: 'lab' }), 'clinic');
  assert.equal(resolveDevelopmentMode(['--mode=physio'], {}), 'physio');
  assert.equal(resolveDevelopmentMode(['--mode=polyclinic'], {}), 'polyclinic');
  assert.throws(() => resolveDevelopmentMode(['--mode', 'dental'], {}), /Invalid facility mode/);
  assert.throws(() => resolveDevelopmentMode(['--mode'], {}), /Missing value for --mode/);

  const profiles = licensing.ALLOWED_FACILITY_MODES.map((mode) => ({
    mode,
    env: createDevelopmentEnvironment({ root: projectRoot, mode, env: { PATH: 'test-path' } })
  }));
  assert.equal(new Set(profiles.map(({ env }) => env.MEDCORE_DATA_DIR)).size, 5);
  assert.equal(new Set(profiles.map(({ env }) => env.RIS_DB_PATH)).size, 5);
  for (const { mode, env } of profiles) {
    assert.equal(env[DEVELOPMENT_FACILITY_MODE_ENV], mode);
    assert.equal(env.MEDCORE_DATA_DIR, path.join(projectRoot, '.medcore-dev', mode));
    assert.equal(env.RIS_DB_PATH, path.join(env.MEDCORE_DATA_DIR, `${mode}.db`));
    for (const dirName of ['RIS_UPLOADS_DIR', 'RIS_BRANDING_DIR', 'RIS_BACKUPS_DIR', 'RIS_LOGS_DIR', 'MEDCORE_CONFIG_DIR']) {
      assert.equal(path.dirname(env[dirName]), env.MEDCORE_DATA_DIR, `${mode} ${dirName} stays in its profile`);
    }
    assert.equal(env.MEDCORE_BIND_HOST, '127.0.0.1');
    assert.equal(env.NODE_ENV, 'development');
  }

  const legacyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'medcore-dev-legacy-'));
  try {
    const legacySandbox = path.join(legacyRoot, '.medcore-dev');
    fs.mkdirSync(legacySandbox, { recursive: true });
    const legacyDatabase = path.join(legacySandbox, 'radiology.db');
    fs.writeFileSync(legacyDatabase, 'legacy local database must be retained');
    const radiologyEnv = createDevelopmentEnvironment({ root: legacyRoot, mode: 'radiology', env: {} });
    const labEnv = createDevelopmentEnvironment({ root: legacyRoot, mode: 'lab', env: {} });
    assert.equal(radiologyEnv.MEDCORE_DATA_DIR, legacySandbox,
      'existing radiology dev data remains in use instead of being moved or reset');
    assert.equal(radiologyEnv.RIS_DB_PATH, legacyDatabase);
    assert.equal(fs.readFileSync(legacyDatabase, 'utf8'), 'legacy local database must be retained');
    assert.equal(labEnv.MEDCORE_DATA_DIR, path.join(legacySandbox, 'lab'));
    assert.notEqual(labEnv.RIS_DB_PATH, radiologyEnv.RIS_DB_PATH);
  } finally {
    fs.rmSync(legacyRoot, { recursive: true, force: true });
  }
});
