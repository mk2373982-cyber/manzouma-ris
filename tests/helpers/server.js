const fetch = require('./fetch');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const sqlite3 = require('sqlite3');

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
  const env = { ...process.env, PORT: String(port), RIS_DB_PATH: path.join(temp, 'db.sqlite'),
    RIS_UPLOADS_DIR: path.join(temp, 'uploads'), RIS_BRANDING_DIR: path.join(temp, 'branding'), DEFAULT_ADMIN_PASSWORD: 'testadmin',
    // Keep storage pointer, logs and backups inside the test sandbox so one test
    // can never influence the developer's real data root.
    MEDCORE_CONFIG_DIR: path.join(temp, 'config'), RIS_LOGS_DIR: path.join(temp, 'logs'),
    RIS_BACKUPS_DIR: path.join(temp, 'backups'),
    RIS_TRUST_PROXY: 'false', RIS_PUBLIC_ORIGIN: '', ...overrides };
  const child = spawn(process.execPath, ['server.js'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = new Promise(resolve => child.once('close', resolve));
  let output = '', raw;
  child.stdout.on('data', b => output += b); child.stderr.on('data', b => output += b);
  t.after(async () => {
    if (raw) await new Promise(resolve => raw.close(resolve));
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
  async function login(username, password = 'testpass') {
    return (await call('/api/login', { method: 'POST', body: { username, password } })).cookie;
  }
  return { call, login, all, run, base, env, temp, port };
}
module.exports = { startTestServer };
