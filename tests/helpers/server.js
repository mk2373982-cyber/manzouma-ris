const fetch = require('./fetch');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const sqlite3 = require('sqlite3');
const crypto = require('node:crypto');
const licensing = require('../../lib/licensing');

// Retain ephemeral Ed25519 test private keys keyed by their public PEM so a
// server fixture can install a signed test license without exposing keys to
// production code or hard-coding a signing secret in the suite.
const testPrivateKeysByPublicPem = globalThis.__medcoreTestPrivateKeysByPublicPem || new Map();
globalThis.__medcoreTestPrivateKeysByPublicPem = testPrivateKeysByPublicPem;
if (!crypto.__medcoreTestKeyRegistryPatched) {
  const generateKeyPairSync = crypto.generateKeyPairSync.bind(crypto);
  crypto.generateKeyPairSync = function generateRegisteredKeyPairSync(type, options) {
    const pair = generateKeyPairSync(type, options);
    if (type === 'ed25519' && options?.publicKeyEncoding?.format === 'pem' && options?.privateKeyEncoding?.format === 'pem') {
      testPrivateKeysByPublicPem.set(String(pair.publicKey).trim(), pair.privateKey);
    }
    return pair;
  };
  Object.defineProperty(crypto, '__medcoreTestKeyRegistryPatched', { value: true });
}

const root = path.resolve(__dirname, '../..');
async function reservePort() {
  const listener = net.createServer();
  await new Promise((resolve, reject) => listener.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  return port;
}

async function startTestServer(t, overrides = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ris-test-'));
  const port = await reservePort();
  const configuredPublicKey = String(overrides.RIS_LICENSE_PUBLIC_KEY || '').trim();
  const configuredPrivateKey = configuredPublicKey ? testPrivateKeysByPublicPem.get(configuredPublicKey) : null;
  const testLicenseKeys = overrides.disableTestLicense
    ? null
    : (configuredPrivateKey
      ? { publicKey: configuredPublicKey, privateKey: configuredPrivateKey }
      : (configuredPublicKey ? null : crypto.generateKeyPairSync('ed25519', {
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
      })));
  const env = { ...process.env, PORT: String(port), RIS_DB_PATH: path.join(temp, 'db.sqlite'),
    RIS_UPLOADS_DIR: path.join(temp, 'uploads'), RIS_BRANDING_DIR: path.join(temp, 'branding'), DEFAULT_ADMIN_PASSWORD: 'testadmin',
    // Keep storage pointer, logs and backups inside the test sandbox so one test
    // can never influence the developer's real data root.
    MEDCORE_CONFIG_DIR: path.join(temp, 'config'), RIS_LOGS_DIR: path.join(temp, 'logs'),
    RIS_BACKUPS_DIR: path.join(temp, 'backups'),
    RIS_TRUST_PROXY: 'false', RIS_PUBLIC_ORIGIN: '',
    ...(testLicenseKeys ? { RIS_LICENSE_PUBLIC_KEY: testLicenseKeys.publicKey } : {}),
    ...overrides };
  const child = spawn(process.execPath, ['server.js'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = new Promise(resolve => child.once('close', resolve));
  let output = '', raw;
  child.stdout.on('data', b => output += b); child.stderr.on('data', b => output += b);
  async function closeDatabase() {
    if (!raw) return;
    const connection = raw;
    raw = null;
    await new Promise(resolve => connection.close(resolve));
  }
  t.after(async () => {
    await closeDatabase();
    child.kill('SIGTERM'); await closed;
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5 });
  });
  const base = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 100 && !ready; i++) {
    if (child.exitCode !== null) throw new Error(output);
    try { ready = (await fetch(base + '/api/settings')).ok; } catch {}
    if (!ready) await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.ok(ready, output);
  raw = new sqlite3.Database(env.RIS_DB_PATH);
  const all = (sql, params = []) => new Promise((resolve, reject) => raw.all(sql, params, (err, rows) => err ? reject(err) : resolve(rows)));
  const run = (sql, params = []) => new Promise((resolve, reject) => raw.run(sql, params, err => err ? reject(err) : resolve()));
  async function call(url, { cookie, method = 'GET', body, expected = 200, headers = {} } = {}) {
    const response = await fetch(base + url, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const data = await response.json();
    assert.equal(response.status, expected, `${method} ${url}: ${JSON.stringify(data)}\n${output}`);
    return { data, status: response.status, cookie: response.headers.get('set-cookie')?.split(';')[0] };
  }
  async function login(username, password = 'testpass', headers = {}) {
    return (await call('/api/login', { method: 'POST', body: { username, password }, headers })).cookie;
  }
  if (testLicenseKeys) {
    // Most feature tests need a normal licensed facility. The ephemeral
    // signing key exists only in this test process; dedicated activation
    // tests pass their own public key and exercise the genuinely locked state.
    const fixtureLoginPassword = Object.hasOwn(overrides, 'DEFAULT_ADMIN_PASSWORD')
      ? (overrides.DEFAULT_ADMIN_PASSWORD || 'admin123')
      : 'testadmin';
    const fixtureHeaders = env.RIS_PUBLIC_ORIGIN ? { origin: env.RIS_PUBLIC_ORIGIN } : {};
    const cookie = await login('admin', fixtureLoginPassword, fixtureHeaders);
    const status = (await call('/api/license/status', { cookie })).data;
    // Licensing is disabled for local use: the server already reports an
    // active licensed state, so there is nothing to activate with fixture keys.
    if (!status.is_active) {
      const fixtureKey = licensing.signLicensePayload({
        hardware_id: status.hardware_id,
        facility_name: 'Automated Test Facility',
        facility_mode: 'radiology',
        expires_at: 'lifetime',
        plan_type: 'lifetime'
      }, testLicenseKeys.privateKey);
      await call('/api/license/activate', { cookie, method: 'POST', body: { license_key: fixtureKey }, headers: fixtureHeaders });
    }
    // Do not leak fixture branding into tests that verify initial settings.
    await run("UPDATE center_settings SET center_name_ar = '' WHERE id = 1");
  }
  return { call, login, all, run, closeDatabase, base, env, temp, port };
}
module.exports = { startTestServer };
