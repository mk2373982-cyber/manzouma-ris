// Central server management acceptance coverage: admin dashboard status,
// Windows service controls, backup destination/retention/history with
// integrity verification, storage validation + crash-safe migration, restart
// persistence and the never-init-an-empty-database startup guard.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const fetch = require('./helpers/fetch');
const { startTestServer } = require('./helpers/server');

const root = path.resolve(__dirname, '..');

function reserveRandomPort() {
  return 32000 + Math.floor(Math.random() * 20000);
}

async function spawnServer(t, envOverrides, { expectExit = false } = {}) {
  const env = { ...process.env, ...envOverrides };
  const child = spawn(process.execPath, ['server.js'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = new Promise((resolve) => child.once('close', resolve));
  let output = '';
  child.stdout.on('data', (b) => { output += b; });
  child.stderr.on('data', (b) => { output += b; });
  const base = `http://127.0.0.1:${envOverrides.PORT}`;
  const stop = async () => {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await closed;
    }
  };
  if (!expectExit) t.after(stop);
  return {
    child,
    base,
    getOutput: () => output,
    closed,
    async waitReady(attempts = 150) {
      for (let i = 0; i < attempts; i++) {
        if (child.exitCode !== null) throw new Error(output);
        try {
          if ((await fetch(`${base}/api/settings`)).ok) return;
        } catch (_) { /* not up yet */ }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error(`server did not become ready\n${output}`);
    },
    async waitExit(timeoutMs = 15000) {
      const timer = new Promise((_, reject) => setTimeout(() => reject(new Error(`server did not exit\n${output}`)), timeoutMs));
      await Promise.race([closed, timer]);
      return output;
    },
    stop
  };
}

function makeCall(base) {
  return async function call(url, { cookie, method = 'GET', body, expected = 200 } = {}) {
    const response = await fetch(base + url, {
      method,
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {})
    });
    const data = await response.json().catch(() => ({}));
    assert.equal(response.status, expected, `${method} ${url}: ${JSON.stringify(data)}\n${JSON.stringify(data)}`);
    return { data, cookie: response.headers.get('set-cookie')?.split(';')[0] };
  };
}

test('admin system status, LAN addresses, sessions and Windows service controls', { timeout: 90000 }, async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ris-sys-status-'));
  const env = await startTestServer(t, {
    MEDCORE_STORAGE_CONFIG: path.join(temp, 'config', 'storage-config.json')
  });
  const admin = await env.login('admin', 'testadmin');
  assert.ok(admin, 'admin session expected');

  const status = (await env.call('/api/admin/system/status', { cookie: admin })).data;
  assert.equal(status.app, 'MedCore');
  assert.match(status.version, /^\d+\.\d+\.\d+$/);
  assert.ok(status.port > 0);
  assert.ok(status.uptime_sec >= 0);
  assert.ok(Array.isArray(status.network.lan_addresses));
  assert.ok(status.network.localhost.startsWith('http://localhost:'));
  assert.ok(typeof status.sessions.active_logins === 'number');
  assert.ok(status.sessions.active_logins >= 1);
  assert.ok(status.storage.data_root);
  assert.equal(status.storage.storage_config_file, path.join(temp, 'config', 'storage-config.json'));
  assert.ok(status.database.size_bytes > 0);
  assert.ok(Number.isInteger(status.database.schema_version));
  assert.equal(status.database.journal_mode, 'wal');
  assert.ok(typeof status.backup.destination === 'string');
  assert.ok(status.backup.destination_available === true);
  assert.ok(status.backup.retention_days >= 1);
  assert.ok(status.backup.next_check_at || status.backup.auto_backup_enabled === false);
  assert.equal(status.maintenance, false);
  assert.equal(typeof status.service.supported, 'boolean');
  assert.equal(status.service.supported, process.platform === 'win32');
  if (process.platform !== 'win32') {
    assert.equal(status.service.state, 'unsupported');
    assert.match(status.service.message, /ويندوز/);
  }

  // Storage endpoint mirrors the dashboard data.
  const storage = (await env.call('/api/admin/system/storage', { cookie: admin })).data;
  assert.equal(storage.storage_config_file, status.storage.storage_config_file);
  assert.ok(storage.db_size_bytes > 0);
  assert.ok(storage.disk.total_bytes >= 0);
  assert.equal(storage.migration_supported, true);

  // Sensitive endpoints are admin-only.
  await env.call('/api/users', {
    cookie: admin,
    method: 'POST',
    expected: 201,
    body: { username: 'reception', full_name: 'Reception', role: 'reception', password: 'testpass' }
  });
  const reception = await env.login('reception', 'testpass');
  await env.call('/api/admin/system/status', { cookie: reception, expected: 403 });
  await env.call('/api/admin/system/service', { cookie: reception, method: 'POST', expected: 403, body: { action: 'start' } });
  await env.call('/api/admin/system/storage/validate', { cookie: reception, method: 'POST', expected: 403, body: { path: '/tmp/x' } });
  await env.call('/api/admin/system/status', { expected: 401 });

  if (process.platform !== 'win32') {
    const unsupported = await env.call('/api/admin/system/service', {
      cookie: admin, method: 'POST', expected: 501, body: { action: 'start' }
    });
    assert.equal(unsupported.data.code, 'UNSUPPORTED_PLATFORM');
    assert.match(unsupported.data.error, /ويندوز/);
  }
  const invalidAction = await env.call('/api/admin/system/service', {
    cookie: admin, method: 'POST', expected: 400, body: { action: 'explode' }
  });
  assert.equal(invalidAction.data.code, 'INVALID_SERVICE_ACTION');
});

test('backup destination config, verified snapshots, history and unavailable-drive warnings', { timeout: 90000 }, async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ris-sys-backup-'));
  const destination = path.join(temp, 'external-drive');
  const env = await startTestServer(t, {
    MEDCORE_STORAGE_CONFIG: path.join(temp, 'config', 'storage-config.json')
  });
  const admin = await env.login('admin', 'testadmin');

  // Invalid retention and non-absolute destination are rejected in Arabic.
  const badRetention = await env.call('/api/admin/system/backup/config', {
    cookie: admin, method: 'PUT', expected: 400, body: { retention_days: 0 }
  });
  assert.match(badRetention.data.error, /مدة الاحتفاظ/);
  const badDestination = await env.call('/api/admin/system/backup/config', {
    cookie: admin, method: 'PUT', expected: 400, body: { destination: 'relative/path' }
  });
  assert.match(badDestination.data.error, /مساراً كاملاً/);

  // Valid configuration: external destination + 30-day retention.
  const saved = await env.call('/api/admin/system/backup/config', {
    cookie: admin, method: 'PUT', body: { destination, retention_days: 30 }
  });
  assert.equal(saved.data.destination, destination);
  assert.equal(saved.data.retention_days, 30);
  assert.equal(saved.data.destination_available, true);
  assert.match(saved.data.message, /تم حفظ/);

  // Manual run produces a verified snapshot recorded in the history.
  const snap = await env.call('/api/admin/backups/run-now', {
    cookie: admin, method: 'POST', expected: 201, body: {}
  });
  assert.match(snap.data.filename, /^radiology-manual-\d{4}-\d{2}-\d{2}-\d{6}\.db$/);
  assert.equal(snap.data.verified, true);
  assert.ok(fs.existsSync(path.join(destination, 'auto', snap.data.filename)));

  const backupStatus = (await env.call('/api/admin/system/backup', { cookie: admin })).data;
  assert.equal(backupStatus.destination, destination);
  assert.equal(backupStatus.destination_available, true);
  assert.equal(backupStatus.retention_days, 30);
  assert.equal(backupStatus.has_today_backup, true);
  assert.ok(backupStatus.last_success);
  assert.equal(backupStatus.last_success.filename, snap.data.filename);
  assert.equal(backupStatus.last_success.verified, true);
  assert.ok(backupStatus.history.some((entry) => entry.filename === snap.data.filename && entry.status === 'ok'));

  // Independent integrity verification of the stored file.
  const verified = await env.call('/api/admin/system/backup/verify', {
    cookie: admin, method: 'POST', body: { filename: snap.data.filename }
  });
  assert.equal(verified.data.ok, true);
  assert.equal(verified.data.integrity, 'ok');
  assert.ok(Number.isInteger(verified.data.schema_version));
  assert.match(verified.data.message, /سليمة/);

  const badVerify = await env.call('/api/admin/system/backup/verify', {
    cookie: admin, method: 'POST', expected: 400, body: { filename: '../../etc/passwd' }
  });
  assert.match(badVerify.data.error, /غير صالح/);

  // Simulate a disconnected external drive: destination path becomes a file.
  fs.rmSync(destination, { recursive: true, force: true });
  fs.writeFileSync(destination, 'this is not a directory');
  const offlineStatus = (await env.call('/api/admin/system/backup', { cookie: admin })).data;
  assert.equal(offlineStatus.destination_available, false);
  assert.match(offlineStatus.warning, /غير متاحة/);

  const offlineList = (await env.call('/api/admin/backups', { cookie: admin })).data;
  assert.equal(offlineList.destination_available, false);
  assert.match(offlineList.destination_warning, /غير متاحة/);

  const offlineRun = await env.call('/api/admin/backups/run-now', {
    cookie: admin, method: 'POST', expected: 500, body: {}
  });
  assert.equal(offlineRun.data.code, 'BACKUP_DESTINATION_UNAVAILABLE');
  assert.match(offlineRun.data.error, /غير متاحة/);

  // The failure is recorded in the app-side history (survives the drive loss).
  const afterFailure = (await env.call('/api/admin/system/backup', { cookie: admin })).data;
  assert.ok(afterFailure.last_failure);
  assert.equal(afterFailure.last_failure.status, 'failed');
});

test('storage validation, crash-safe migration, restart persistence and empty-db startup guard', { timeout: 180000 }, async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ris-sys-migrate-'));
  const configPath = path.join(temp, 'config', 'storage-config.json');
  const sourceDir = path.join(temp, 'source');
  const destination = path.join(temp, 'new-data-root');
  const portA = reserveRandomPort();

  // Server A runs from explicit env paths (legacy/dev style) with the storage
  // config anchor pointing at a not-yet-existing file.
  const serverA = await spawnServer(t, {
    PORT: String(portA),
    RIS_DB_PATH: path.join(sourceDir, 'db.sqlite'),
    RIS_UPLOADS_DIR: path.join(sourceDir, 'uploads'),
    RIS_BRANDING_DIR: path.join(sourceDir, 'branding'),
    DEFAULT_ADMIN_PASSWORD: 'testadmin',
    MEDCORE_STORAGE_CONFIG: configPath
  });
  await serverA.waitReady();
  const callA = makeCall(serverA.base);
  const loginA = (await callA('/api/login', { method: 'POST', body: { username: 'admin', password: 'testadmin' } })).cookie;
  const study = (await callA('/api/studies', {
    cookie: loginA, method: 'POST', expected: 201,
    body: { full_name: 'Migration Patient', modality: 'CT', study_name: 'CT', price: 100, paid_amount: 100 }
  })).data;

  // Validation rejects relative paths, system dirs and overlap with the tree.
  const relative = (await callA('/api/admin/system/storage/validate', {
    cookie: loginA, method: 'POST', body: { path: 'some/relative/path' }
  })).data;
  assert.equal(relative.ok, false);
  assert.ok(relative.errors.length > 0);
  const systemPath = (await callA('/api/admin/system/storage/validate', {
    cookie: loginA, method: 'POST', body: { path: process.platform === 'win32' ? 'C:\\Windows\\Temp' : '/etc/medcore' }
  })).data;
  assert.equal(systemPath.ok, false);

  const good = (await callA('/api/admin/system/storage/validate', {
    cookie: loginA, method: 'POST', body: { path: destination }
  })).data;
  assert.equal(good.ok, true, JSON.stringify(good.errors));
  assert.ok(good.checks.every((check) => check.ok));
  assert.ok(good.required_bytes > 0);

  // Migrate: consistent copy + config rewrite; source data is preserved.
  const migrated = (await callA('/api/admin/system/storage/migrate', {
    cookie: loginA, method: 'POST', body: { path: destination }
  })).data;
  assert.equal(migrated.restart_required, true);
  assert.equal(migrated.new_data_root, destination);
  assert.ok(fs.existsSync(path.join(destination, 'data', 'radiology.db')));
  assert.ok(fs.existsSync(path.join(destination, 'uploads')));
  assert.ok(fs.existsSync(path.join(destination, 'branding')));
  assert.ok(fs.existsSync(path.join(sourceDir, 'db.sqlite')), 'source database must be preserved');
  const writtenConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  assert.equal(path.resolve(writtenConfig.data_root), destination);

  await serverA.stop();

  // Server B boots from the rewritten storage configuration alone.
  const portB = reserveRandomPort();
  const serverB = await spawnServer(t, {
    PORT: String(portB),
    DEFAULT_ADMIN_PASSWORD: 'testadmin',
    MEDCORE_STORAGE_CONFIG: configPath
  });
  await serverB.waitReady();
  const callB = makeCall(serverB.base);
  const loginB = (await callB('/api/login', { method: 'POST', body: { username: 'admin', password: 'testadmin' } })).cookie;
  const studies = (await callB('/api/studies', { cookie: loginB })).data;
  assert.ok(Array.isArray(studies));
  assert.ok(studies.some((item) => item.id === study.id), 'study must survive migration + restart');
  const storageB = (await callB('/api/admin/system/storage', { cookie: loginB })).data;
  assert.equal(storageB.source, 'administrator_config');
  assert.equal(storageB.data_root, destination);
  await serverB.stop();

  // Startup guard: a configured root without its database must refuse to
  // initialize an empty database, with actionable Arabic instructions.
  const emptyRoot = path.join(temp, 'missing-drive-root');
  fs.mkdirSync(emptyRoot, { recursive: true });
  const guardConfig = path.join(temp, 'guard-config', 'storage-config.json');
  fs.mkdirSync(path.dirname(guardConfig), { recursive: true });
  fs.writeFileSync(guardConfig, JSON.stringify({ version: 1, data_root: emptyRoot }));
  const portC = reserveRandomPort();
  const guarded = await spawnServer(t, {
    PORT: String(portC),
    MEDCORE_STORAGE_CONFIG: guardConfig
  }, { expectExit: true });
  const guardOutput = await guarded.waitExit();
  assert.notEqual(guarded.child.exitCode, 0, guardOutput);
  assert.match(guardOutput, /لم يتم إنشاء قاعدة بيانات فارغة/);
  assert.ok(guardOutput.includes(emptyRoot), 'error must name the configured location');
  assert.equal(fs.existsSync(path.join(emptyRoot, 'data', 'radiology.db')), false, 'no empty database may be created');
});

test('server restart without data loss (single-computer operation)', { timeout: 120000 }, async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ris-sys-restart-'));
  const configPath = path.join(temp, 'config', 'storage-config.json');
  const sharedPaths = {
    RIS_DB_PATH: path.join(temp, 'db.sqlite'),
    RIS_UPLOADS_DIR: path.join(temp, 'uploads'),
    RIS_BRANDING_DIR: path.join(temp, 'branding'),
    DEFAULT_ADMIN_PASSWORD: 'testadmin',
    MEDCORE_STORAGE_CONFIG: configPath
  };

  const firstPort = reserveRandomPort();
  const first = await spawnServer(t, { PORT: String(firstPort), ...sharedPaths });
  await first.waitReady();
  const callFirst = makeCall(first.base);
  const cookie = (await callFirst('/api/login', { method: 'POST', body: { username: 'admin', password: 'testadmin' } })).cookie;
  const created = (await callFirst('/api/studies', {
    cookie, method: 'POST', expected: 201,
    body: { full_name: 'Restart Patient', modality: 'X-Ray', study_name: 'Chest', price: 50, paid_amount: 50 }
  })).data;
  await first.stop();

  // A fresh process over the same paths must see the exact same data.
  const secondPort = reserveRandomPort();
  const second = await spawnServer(t, { PORT: String(secondPort), ...sharedPaths });
  await second.waitReady();
  const callSecond = makeCall(second.base);
  const cookie2 = (await callSecond('/api/login', { method: 'POST', body: { username: 'admin', password: 'testadmin' } })).cookie;
  const studies = (await callSecond('/api/studies', { cookie: cookie2 })).data;
  assert.ok(studies.some((item) => item.id === created.id), 'study must survive a server restart');
});
