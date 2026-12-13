'use strict';

// Central-server operations: administration dashboard data, storage relocation,
// backup/restore lifecycle, duplicate-instance protection, restart durability
// and the "never create an empty database" guard.
//
// These are automated tests against the real HTTP server and real SQLite files.
// Physical Windows testing (service registration, firewall rules, unattended
// startup) cannot be performed here and is tracked in docs/SERVER-OPERATIONS.md.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const sqlite3 = require('sqlite3');

const fetch = require('./helpers/fetch');
const { startTestServer } = require('./helpers/server');
const { createTestLicenseKeys, activateTestLicense } = require('./helpers/license-fixture');

const ROOT_DIR = path.resolve(__dirname, '..');

function tempDir(t, prefix = 'medcore-sys-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function reservePort() {
  const listener = net.createServer();
  await new Promise((resolve, reject) => listener.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = listener.address().port;
  await new Promise((resolve) => listener.close(resolve));
  return port;
}

async function startManualServer(t, overrides = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'medcore-manual-'));
  const port = await reservePort();
  const licenseKeys = createTestLicenseKeys();
  const env = {
    ...process.env,
    RIS_LICENSE_ENFORCEMENT: 'true',
    PORT: String(port),
    RIS_LICENSE_PUBLIC_KEY: licenseKeys.publicKey,
    RIS_DB_PATH: path.join(temp, 'db.sqlite'),
    RIS_UPLOADS_DIR: path.join(temp, 'uploads'),
    RIS_BRANDING_DIR: path.join(temp, 'branding'),
    RIS_BACKUPS_DIR: path.join(temp, 'backups'),
    RIS_LOGS_DIR: path.join(temp, 'logs'),
    MEDCORE_CONFIG_DIR: path.join(temp, 'config'),
    DEFAULT_ADMIN_PASSWORD: 'testadmin',
    RIS_TRUST_PROXY: 'false',
    RIS_PUBLIC_ORIGIN: '',
    MEDCORE_BIND_HOST: '127.0.0.1',
    MEDCORE_ALLOW_INSECURE_LAN_HTTP: '',
    ...overrides
  };
  const servers = [];
  t.after(async () => {
    for (const child of servers) {
      if (child && child.exitCode === null) {
        child.kill('SIGTERM');
        await new Promise((resolve) => child.once('close', resolve));
      }
    }
    fs.rmSync(temp, { recursive: true, force: true });
  });

  async function start() {
    const child = spawn(process.execPath, ['server.js'], { cwd: ROOT_DIR, env, stdio: ['ignore', 'pipe', 'pipe'] });
    servers.push(child);
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    const closed = new Promise((resolve) => child.once('close', (code) => resolve(code)));
    const base = `http://127.0.0.1:${port}`;
    let ready = false;
    for (let i = 0; i < 120 && !ready; i += 1) {
      if (child.exitCode !== null) break;
      try {
        const response = await fetch(base + '/api/ping');
        ready = response.ok;
      } catch (_) {
        ready = false;
      }
      if (!ready) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return { child, base, ready, closed, getOutput: () => output };
  }

  async function stop(instance) {
    if (!instance || instance.child.exitCode !== null) return instance && instance.closed;
    instance.child.kill('SIGTERM');
    return instance.closed;
  }

  return { env, temp, port, start, stop, licenseKeys };
}

async function login(base, username, password) {
  const response = await fetch(base + '/api/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password })
  });
  assert.equal(response.status, 200, await response.text());
  return response.headers.get('set-cookie').split(';')[0];
}

async function countPatientsInFile(file) {
  const connection = await new Promise((resolve, reject) => {
    const c = new sqlite3.Database(file, sqlite3.OPEN_READONLY, (err) => (err ? reject(err) : resolve(c)));
  });
  try {
    return await new Promise((resolve, reject) => {
      connection.all('SELECT full_name FROM patients ORDER BY id', (err, rows) => (err ? reject(err) : resolve(rows || [])));
    });
  } finally {
    await new Promise((resolve) => connection.close(resolve));
  }
}

test('administration dashboard exposes server, network, sessions and storage state to admins only', { timeout: 120000 }, async (t) => {
  const env = await startTestServer(t);
  const admin = await env.login('admin', 'testadmin');

  const overview = (await env.call('/api/admin/system/overview', { cookie: admin })).data;
  assert.equal(overview.app.name, 'MedCore');
  assert.equal(overview.app.version, require('../package.json').version);
  assert.equal(overview.server.port, Number(env.port));
  assert.equal(overview.server.bind_host, '127.0.0.1');
  assert.equal(overview.server.proxy_required_for_lan_access, true);
  assert.equal(overview.server.public_origin, '');
  assert.equal(overview.server.urls.reception, `http://localhost:${env.port}/`);
  assert.ok(overview.network.addresses.every((item) => !item.listening && !item.reachable_from_lan));
  assert.equal(overview.health.database_ok, true);
  const networkInfo = (await env.call('/api/network-info', { cookie: admin })).data;
  assert.equal(networkInfo.bind_host, '127.0.0.1');
  assert.equal(networkInfo.public_origin, '');
  assert.ok(networkInfo.lan_addresses.every((item) => !item.listening && item.reception_url === ''));
  assert.ok(overview.sessions.active_users >= 1);
  assert.equal(overview.sessions.users[0].username, 'admin');
  assert.equal(overview.storage.db_path, env.env.RIS_DB_PATH);
  assert.ok(overview.storage.database.total_bytes > 0);
  assert.ok(Array.isArray(overview.network.addresses));
  assert.equal(typeof overview.network.public_exposure_detected, 'boolean');
  assert.ok(overview.backup && typeof overview.backup === 'object');
  assert.equal(overview.service.platform, process.platform);
  assert.ok(Array.isArray(overview.warnings));

  // Non-admin staff cannot read the dashboard or trigger system actions.
  await env.call('/api/users', {
    cookie: admin, method: 'POST', expected: 201,
    body: { username: 'doctor', full_name: 'طبيب تجريبي', role: 'doctor', password: 'testdoc1' }
  });
  const doctor = await env.login('doctor', 'testdoc1');
  await env.call('/api/admin/system/overview', { cookie: doctor, expected: 403 });
  await env.call('/api/admin/system/backup', { cookie: doctor, expected: 403 });
  await env.call('/api/admin/system/storage/validate', { cookie: doctor, method: 'POST', body: { path: '/tmp/x' }, expected: 403 });
  await env.call('/api/admin/system/service', { cookie: doctor, expected: 403 });

  // Connectivity probe is public, database-free and CORS-limited to LAN origins.
  const lanPing = await fetch(env.base + '/api/ping', { headers: { origin: 'http://192.168.1.50:3000' } });
  assert.equal(lanPing.status, 200);
  assert.equal(lanPing.headers.get('access-control-allow-origin'), 'http://192.168.1.50:3000');
  const pingBody = await lanPing.json();
  assert.equal(pingBody.ok, true);
  assert.equal(pingBody.app, 'MedCore');
  const publicPing = await fetch(env.base + '/api/ping', { headers: { origin: 'https://imaging-portal.example.com' } });
  assert.equal(publicPing.headers.get('access-control-allow-origin'), null);
  await publicPing.text();
  const preflight = await fetch(env.base + '/api/ping', { method: 'OPTIONS', headers: { origin: 'http://127.0.0.1:3000' } });
  assert.equal(preflight.status, 204);

  // The SQLite files and backup folders are never served over HTTP.
  const dbResponse = await fetch(env.base + '/radiology.db');
  assert.equal(dbResponse.status, 404);
  await dbResponse.text();
  const walResponse = await fetch(env.base + '/db.sqlite-wal');
  assert.equal(walResponse.status, 404);
  await walResponse.text();
  const backupResponse = await fetch(env.base + '/backups/medcore-full-2020-01-01_000000.zip');
  assert.equal(backupResponse.status, 404);
  await backupResponse.text();

  // Diagnostics: operational state only, never patient records.
  const diagnostics = (await env.call('/api/admin/system/diagnostics', { cookie: admin })).data;
  assert.equal(diagnostics.database.quick_check, 'ok');
  assert.ok(diagnostics.database.counts.patients >= 0);
  assert.match(diagnostics.logs.system, /server\.started/);
  assert.ok(!JSON.stringify(diagnostics).includes('full_name'));
  const download = await fetch(env.base + '/api/admin/system/diagnostics?download=1', { headers: { cookie: admin } });
  assert.equal(download.status, 200);
  assert.match(download.headers.get('content-disposition'), /medcore-diagnostics/);
  assert.match(await download.text(), /MedCore diagnostics/);

  // Windows service controls degrade honestly on non-Windows hosts.
  const service = (await env.call('/api/admin/system/service', { cookie: admin })).data;
  assert.equal(service.supported, process.platform === 'win32');
  if (process.platform !== 'win32') {
    await env.call('/api/admin/system/service/restart', { cookie: admin, method: 'POST', body: {}, expected: 501 });
  }
});

test('HTTPS reverse-proxy origin is shown as the client URL and allowed by the connection probe', { timeout: 120000 }, async (t) => {
  const publicOrigin = 'https://medcore.example.test';
  const env = await startTestServer(t, {
    RIS_PUBLIC_ORIGIN: publicOrigin,
    RIS_TRUST_PROXY: 'loopback'
  });
  const admin = await env.login('admin', 'testadmin', { origin: publicOrigin });
  const overview = (await env.call('/api/admin/system/overview', { cookie: admin })).data;
  assert.equal(overview.server.public_origin, publicOrigin);
  assert.equal(overview.server.urls.reception, `${publicOrigin}/`);
  assert.equal(overview.server.urls.doctor, `${publicOrigin}/doctor.html`);
  const ping = await fetch(env.base + '/api/ping', { headers: { origin: publicOrigin } });
  assert.equal(ping.status, 200);
  assert.equal(ping.headers.get('access-control-allow-origin'), publicOrigin);
  await ping.text();
});

test('backup lifecycle: manual full and database backups, integrity verification, retention and failure warnings', { timeout: 180000 }, async (t) => {
  const env = await startTestServer(t);
  const admin = await env.login('admin', 'testadmin');
  const destination = tempDir(t, 'medcore-backups-');

  const saved = (await env.call('/api/admin/system/backup/config', {
    cookie: admin, method: 'PUT',
    body: { enabled: true, mode: 'full', time: '02:30', retention_days: 3, destination }
  })).data;
  assert.equal(saved.config.enabled, true);
  assert.equal(saved.config.time, '02:30');
  assert.equal(saved.config.retention_days, 3);

  // Full backup: SQLite-consistent snapshot + uploads + branding, verified.
  fs.mkdirSync(path.join(env.env.RIS_UPLOADS_DIR, '1', 'study', 'images'), { recursive: true });
  fs.writeFileSync(path.join(env.env.RIS_UPLOADS_DIR, '1', 'study', 'images', 'scan.png'), Buffer.alloc(1024, 9));
  const full = (await env.call('/api/admin/system/backup/run', { cookie: admin, method: 'POST', body: { kind: 'full' }, expected: 201 })).data;
  assert.match(full.file, /^medcore-full-\d{4}-\d{2}-\d{2}_\d{6}\.zip$/);
  assert.equal(full.verified, true);
  const fullPath = path.join(destination, full.file);
  assert.equal(fs.existsSync(fullPath), true);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(fullPath).mode & 0o777, 0o600, 'backup archives are owner-only');
  }
  assert.equal(fs.existsSync(`${fullPath}.sha256`), true);

  // Database-only backup.
  const dbBackup = (await env.call('/api/admin/system/backup/run', { cookie: admin, method: 'POST', body: { kind: 'database' }, expected: 201 })).data;
  assert.match(dbBackup.file, /^medcore-db-\d{4}-\d{2}-\d{2}_\d{6}\.db$/);

  const status = (await env.call('/api/admin/system/backup', { cookie: admin })).data;
  assert.ok(status.last_success);
  assert.equal(status.last_success.file, dbBackup.file);
  assert.equal(status.destination_status.ok, true);
  assert.ok(status.next_scheduled_backup);
  assert.ok(Array.isArray(status.backups) && status.backups.length >= 2);
  assert.equal(status.backups.find((item) => item.file === full.file).restorable, true);
  assert.equal(status.backups.find((item) => item.file === dbBackup.file).restorable, false);

  // Verification of the stored archive and detection of corruption.
  const verified = (await env.call('/api/admin/system/backup/verify', { cookie: admin, method: 'POST', body: { file: full.file } })).data;
  assert.equal(verified.ok, true);
  assert.equal(verified.sidecar_ok, true);
  const corruptName = 'medcore-full-2020-01-01_000000.zip';
  const original = fs.readFileSync(fullPath);
  const corrupt = Buffer.from(original);
  corrupt[Math.floor(corrupt.length / 2)] ^= 0xff;
  fs.writeFileSync(path.join(destination, corruptName), corrupt);
  const corruptReport = (await env.call('/api/admin/system/backup/verify', {
    cookie: admin, method: 'POST', body: { file: corruptName }, expected: 422
  })).data;
  assert.equal(corruptReport.ok, false);
  await env.call('/api/admin/system/backup/verify', { cookie: admin, method: 'POST', body: { file: '../etc/passwd' }, expected: 400 });

  // Retention: old manager-created archives are pruned, newest two are kept.
  const oldFull = path.join(destination, 'medcore-full-2020-01-02_000000.zip');
  const oldDb = path.join(destination, 'medcore-db-2020-01-02_000000.db');
  for (const file of [oldFull, oldDb]) {
    fs.writeFileSync(file, 'old');
    const tenDaysAgo = new Date(Date.now() - 10 * 86400 * 1000);
    fs.utimesSync(file, tenDaysAgo, tenDaysAgo);
  }
  const afterPrune = (await env.call('/api/admin/system/backup/run', { cookie: admin, method: 'POST', body: { kind: 'database' }, expected: 201 })).data;
  assert.ok(afterPrune.pruned.includes(path.basename(oldFull)) || afterPrune.pruned.includes(path.basename(oldDb)));
  assert.equal(fs.existsSync(oldFull), false);
  assert.equal(fs.existsSync(oldDb), false);
  assert.equal(fs.existsSync(fullPath), true, 'recent backups survive pruning');

  // A destination that is a file (not a folder) is rejected when saving.
  const notADirectory = path.join(destination, 'not-a-folder');
  fs.writeFileSync(notADirectory, 'file');
  await env.call('/api/admin/system/backup/config', {
    cookie: admin, method: 'PUT', body: { destination: notADirectory }, expected: 400
  });

  // A destination that becomes unavailable later (disconnected external drive)
  // fails loudly, is recorded in the history and raises a dashboard warning.
  const removable = tempDir(t, 'medcore-removable-');
  await env.call('/api/admin/system/backup/config', {
    cookie: admin, method: 'PUT', body: { destination: removable }
  });
  await env.call('/api/admin/system/backup/run', { cookie: admin, method: 'POST', body: { kind: 'database' }, expected: 201 });
  fs.rmSync(removable, { recursive: true, force: true });
  fs.writeFileSync(removable, 'disconnected drive placeholder');
  const failed = (await env.call('/api/admin/system/backup/run', {
    cookie: admin, method: 'POST', body: { kind: 'full' }, expected: 409
  })).data;
  assert.match(failed.error, /غير متاح|ملف وليس مجلداً|تعذر إنشاء مجلد النسخ الاحتياطية/);
  const failedStatus = (await env.call('/api/admin/system/backup', { cookie: admin })).data;
  assert.equal(failedStatus.last_failure.status, 'failed');
  assert.ok(failedStatus.warnings.some((warning) => /غير متاحة|ملف وليس مجلداً|تعذر الوصول|تعذر إنشاء مجلد/.test(warning)));

  // Destination validation endpoint reports the same problem before saving.
  const invalidDestination = await env.call('/api/admin/system/backup/validate-destination', {
    cookie: admin, method: 'POST', body: { path: notADirectory }, expected: 400
  });
  assert.equal(invalidDestination.data.ok, false);

  // A web-served folder can never hold medical backups: anything under public/
  // (including the branding folder) is refused before it is created.
  const publicDestination = path.join(ROOT_DIR, 'public', 'uploads', 'branding', 'backups');
  const rejectedPublic = await env.call('/api/admin/system/backup/config', {
    cookie: admin, method: 'PUT', body: { destination: publicDestination }, expected: 400
  });
  assert.match(rejectedPublic.data.error, /يخدمه الخادم عبر الويب/);
  await env.call('/api/admin/system/backup/validate-destination', {
    cookie: admin, method: 'POST', body: { path: publicDestination }, expected: 400
  });
  assert.equal(fs.existsSync(publicDestination), false, 'no folder is created in a published directory');
  await env.call('/api/admin/system/backup/config', {
    cookie: admin, method: 'PUT', body: { destination }
  });

  // Restore the good destination once the placeholder is removed.
  fs.rmSync(removable, { force: true });
  await env.call('/api/admin/system/backup/config', { cookie: admin, method: 'PUT', body: { destination } });
});

test('backup path aliases into served roots are rejected and branding symlinks cannot serve archives', { timeout: 90000 }, async (t) => {
  const env = await startTestServer(t);
  const admin = await env.login('admin', 'testadmin');
  const brandingDir = env.env.RIS_BRANDING_DIR;
  const servedChild = path.join(brandingDir, 'protected-backups');
  fs.mkdirSync(servedChild, { recursive: true });
  const alias = path.join(env.temp, 'backup-alias');
  fs.symlinkSync(servedChild, alias, process.platform === 'win32' ? 'junction' : 'dir');

  const rejected = await env.call('/api/admin/system/backup/config', {
    cookie: admin, method: 'PUT', body: { destination: alias }, expected: 400
  });
  assert.match(rejected.data.error, /يتداخل|الويب/);
  const validation = await env.call('/api/admin/system/backup/validate-destination', {
    cookie: admin, method: 'POST', body: { path: alias }, expected: 400
  });
  assert.equal(validation.data.ok_to_use, false);

  const outsideBackups = tempDir(t, 'medcore-external-backups-');
  const archiveName = 'medcore-full-2026-12-10_120000.zip';
  fs.writeFileSync(path.join(outsideBackups, archiveName), Buffer.from('synthetic backup'));
  const brandingAlias = path.join(brandingDir, 'external-backups');
  fs.symlinkSync(outsideBackups, brandingAlias, process.platform === 'win32' ? 'junction' : 'dir');
  const exposed = await fetch(`${env.base}/uploads/branding/external-backups/${archiveName}`);
  await exposed.arrayBuffer();
  assert.equal(exposed.status, 404, 'a public branding symlink must never expose an archive');
});

test('restoring a stored full backup keeps a safety copy and rolls back on invalid archives', { timeout: 180000 }, async (t) => {
  const env = await startTestServer(t);
  let admin = await env.login('admin', 'testadmin');
  const destination = tempDir(t, 'medcore-restore-');
  await env.call('/api/admin/system/backup/config', {
    cookie: admin, method: 'PUT',
    body: { enabled: false, destination }
  });

  await env.call('/api/patients', { cookie: admin, method: 'POST', body: { full_name: 'مريض قبل النسخة' }, expected: 201 });
  const backup = (await env.call('/api/admin/system/backup/run', { cookie: admin, method: 'POST', body: { kind: 'full' }, expected: 201 })).data;
  await env.call('/api/patients', { cookie: admin, method: 'POST', body: { full_name: 'مريض بعد النسخة' }, expected: 201 });

  const beforeRestore = await countPatientsInFile(env.env.RIS_DB_PATH);
  assert.equal(beforeRestore.length, 2);
  await env.closeDatabase();

  // Cutting the archive makes restoration fail without touching live data.
  const brokenName = 'medcore-full-2021-01-01_000000.zip';
  fs.writeFileSync(path.join(destination, brokenName), Buffer.from('PK\u0003\u0004broken'));
  await env.call('/api/admin/system/backup/restore', {
    cookie: admin, method: 'POST', body: { file: brokenName, confirm: 'RESTORE' }, expected: 400
  });
  assert.equal((await countPatientsInFile(env.env.RIS_DB_PATH)).length, 2, 'live data is untouched after a failed restore');

  // Confirmation is mandatory.
  await env.call('/api/admin/system/backup/restore', {
    cookie: admin, method: 'POST', body: { file: backup.file }, expected: 400
  });

  const restored = await env.call('/api/admin/system/backup/restore', {
    cookie: admin, method: 'POST', body: { file: backup.file, confirm: 'RESTORE' }
  });
  assert.match(restored.data.message, /تمت الاستعادة الشاملة/);
  assert.equal(restored.data.safety_backup, 'db.sqlite.pre-restore-full.zip');
  assert.equal(fs.existsSync(`${env.env.RIS_DB_PATH}.pre-restore-full.zip`), true, 'safety archive exists before the swap');
  const afterRestore = await countPatientsInFile(env.env.RIS_DB_PATH);
  assert.deepEqual(afterRestore.map((row) => row.full_name), ['مريض قبل النسخة']);

  // Sessions are revoked after a restore.
  await env.call('/api/admin/system/overview', { cookie: admin, expected: 401 });
  admin = await env.login('admin', 'testadmin');
  const overview = (await env.call('/api/admin/system/overview', { cookie: admin })).data;
  assert.equal(overview.health.database_ok, true);

  // Database-only backups cannot be restored from the dashboard.
  const dbFile = fs.readdirSync(destination).find((name) => /^medcore-db-/.test(name));
  if (dbFile) {
    await env.call('/api/admin/system/backup/restore', {
      cookie: admin, method: 'POST', body: { file: dbFile, confirm: 'RESTORE' }, expected: 400
    });
  }
});

test('storage relocation validates destinations, copies data and requires a restart to activate', { timeout: 180000 }, async (t) => {
  const env = await startTestServer(t);
  const admin = await env.login('admin', 'testadmin');
  const target = path.join(tempDir(t, 'medcore-newdisk-'), 'MK-MedCore-Data');

  // The application folder is never a valid medical data destination.
  const rejected = await env.call('/api/admin/system/storage/validate', {
    cookie: admin, method: 'POST', body: { path: ROOT_DIR }, expected: 400
  });
  assert.equal(rejected.data.ok, false);
  assert.match(rejected.data.errors.join(' '), /داخل مجلد التطبيق/);
  await env.call('/api/admin/system/storage/validate', { cookie: admin, method: 'POST', body: { path: 'relative/path' }, expected: 400 });

  const validation = (await env.call('/api/admin/system/storage/validate', {
    cookie: admin, method: 'POST', body: { path: target }
  })).data;
  assert.equal(validation.ok, true);

  await env.call('/api/admin/system/storage/migrate', {
    cookie: admin, method: 'POST', body: { path: target }, expected: 400
  });
  fs.mkdirSync(path.join(env.env.RIS_UPLOADS_DIR, '7', 'study'), { recursive: true });
  fs.writeFileSync(path.join(env.env.RIS_UPLOADS_DIR, '7', 'study', 'report.pdf'), Buffer.alloc(512, 4));
  await env.call('/api/patients', { cookie: admin, method: 'POST', body: { full_name: 'مريض النقل' }, expected: 201 });

  const migrated = (await env.call('/api/admin/system/storage/migrate', {
    cookie: admin, method: 'POST', body: { path: target, confirm: 'MIGRATE' }
  })).data;
  assert.equal(migrated.ok, true);
  assert.equal(migrated.restart_required, true);
  assert.equal(migrated.previous_data_dir, ROOT_DIR, 'the previous data root is recorded for rollback');
  assert.equal(fs.existsSync(path.join(target, 'data', 'radiology.db')), true);
  assert.equal(fs.readFileSync(path.join(target, 'uploads', '7', 'study', 'report.pdf')).length, 512);
  assert.equal(fs.existsSync(path.join(env.env.RIS_DB_PATH)), true, 'the original data is preserved');

  const configFile = path.join(env.env.MEDCORE_CONFIG_DIR, 'storage-config.json');
  const saved = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  assert.equal(path.resolve(saved.data_dir), path.resolve(target));
  assert.equal(fs.existsSync(path.join(env.env.MEDCORE_CONFIG_DIR, 'storage-migration.json')), false);

  const storageStatus = (await env.call('/api/admin/system/storage', { cookie: admin })).data;
  assert.equal(storageStatus.pending_restart, true);
  assert.equal(storageStatus.config_error, null);

  // A second migration cannot overwrite the populated target.
  await env.call('/api/admin/system/storage/migrate', {
    cookie: admin, method: 'POST', body: { path: target, confirm: 'MIGRATE' }, expected: 400
  });

  // Until the restart activates the new root, clinical writes would land in the
  // old database and vanish on activation: they are refused with a clear code.
  const blockedWrite = await env.call('/api/patients', {
    cookie: admin, method: 'POST', body: { full_name: 'مريض بعد النقل' }, expected: 409
  });
  assert.equal(blockedWrite.data.code, 'STORAGE_RESTART_REQUIRED');
  assert.match(blockedWrite.data.error, /أعد تشغيل الخادم/);
  // Reads and administration keep working.
  await env.call('/api/admin/system/storage', { cookie: admin });
  const patientsRead = await fetch(env.base + '/api/patients', { headers: { cookie: admin } });
  assert.ok([200, 304].includes(patientsRead.status));

  // ...and the running server keeps serving the original database.
  const overview = (await env.call('/api/admin/system/overview', { cookie: admin })).data;
  assert.equal(overview.health.database_ok, true);
});

test('a database backup taken during active writes is consistent', { timeout: 180000 }, async (t) => {
  const env = await startTestServer(t);
  const admin = await env.login('admin', 'testadmin');
  const destination = tempDir(t, 'medcore-concurrent-');
  await env.call('/api/admin/system/backup/config', { cookie: admin, method: 'PUT', body: { enabled: false, destination } });

  const writes = [];
  for (let i = 0; i < 12; i += 1) {
    writes.push(env.call('/api/patients', {
      cookie: admin, method: 'POST', body: { full_name: `مريض متزامن ${i}` }, expected: 201
    }));
  }
  const backupPromise = env.call('/api/admin/system/backup/run', {
    cookie: admin, method: 'POST', body: { kind: 'database' }, expected: 201
  });
  await Promise.all(writes);
  const backup = (await backupPromise).data;
  assert.equal(backup.verified, true);

  const verified = (await env.call('/api/admin/system/backup/verify', {
    cookie: admin, method: 'POST', body: { file: backup.file }
  })).data;
  assert.equal(verified.ok, true);
  const liveCount = (await env.all('SELECT COUNT(*) AS count FROM patients'))[0].count;
  assert.equal(liveCount, 12);
  const backupRows = await countPatientsInFile(path.join(destination, backup.file));
  assert.ok(backupRows.length <= 12, 'snapshot cannot contain more rows than were ever written');
  assert.equal(new Set(backupRows.map((row) => row.full_name)).size, backupRows.length, 'snapshot has no duplicated rows');
});

test('duplicate instances are refused, and a restart keeps every record', { timeout: 180000 }, async (t) => {
  const harness = await startManualServer(t);
  const first = await harness.start();
  assert.equal(first.ready, true, first.getOutput());

  const admin = await login(first.base, 'admin', 'testadmin');
  await activateTestLicense(fetch, first.base, admin, harness.licenseKeys);
  const create = await fetch(first.base + '/api/patients', {
    method: 'POST', headers: { 'content-type': 'application/json', cookie: admin },
    body: JSON.stringify({ full_name: 'مريض بعد إعادة التشغيل' })
  });
  assert.equal(create.status, 201, await create.text());

  // A second server on the same port must exit without disturbing the first.
  const duplicate = spawn(process.execPath, ['server.js'], {
    cwd: ROOT_DIR, env: { ...harness.env }, stdio: ['ignore', 'pipe', 'pipe']
  });
  let duplicateOutput = '';
  duplicate.stdout.on('data', (chunk) => { duplicateOutput += chunk; });
  duplicate.stderr.on('data', (chunk) => { duplicateOutput += chunk; });
  const duplicateCode = await new Promise((resolve) => duplicate.once('close', resolve));
  assert.equal(duplicateCode, 0);
  assert.match(duplicateOutput, /تعمل بالفعل/);
  assert.equal((await fetch(first.base + '/api/ping')).status, 200);

  // A second server sharing the same data root but a different port is refused
  // by the lock file, not by an EADDRINUSE race.
  const otherPort = await reservePort();
  const lockDuplicate = spawn(process.execPath, ['server.js'], {
    cwd: ROOT_DIR, env: { ...harness.env, PORT: String(otherPort) }, stdio: ['ignore', 'pipe', 'pipe']
  });
  let lockOutput = '';
  lockDuplicate.stdout.on('data', (chunk) => { lockOutput += chunk; });
  lockDuplicate.stderr.on('data', (chunk) => { lockOutput += chunk; });
  const lockCode = await new Promise((resolve) => lockDuplicate.once('close', resolve));
  assert.equal(lockCode, 0);
  assert.match(lockOutput, /يوجد خادم MedCore آخر يعمل بالفعل/);

  // Simulated network interruption: the server is gone, then it comes back.
  await harness.stop(first);
  await assert.rejects(() => fetch(first.base + '/api/ping'));

  const second = await harness.start();
  assert.equal(second.ready, true, second.getOutput());
  const rows = await countPatientsInFile(harness.env.RIS_DB_PATH);
  assert.deepEqual(rows.map((row) => row.full_name), ['مريض بعد إعادة التشغيل']);
  const relogin = await login(second.base, 'admin', 'testadmin');
  const overview = await fetch(second.base + '/api/admin/system/overview', { headers: { cookie: relogin } });
  assert.equal(overview.status, 200);
  await overview.text();
});

test('server refuses to start when a previously initialized data root lost its database', { timeout: 180000 }, async (t) => {
  const harness = await startManualServer(t, {
    RIS_DB_PATH: '',
    MEDCORE_DATA_DIR: path.join(os.tmpdir(), 'unused-placeholder')
  });
  // Managed layout: everything (database, uploads, marker) under MEDCORE_DATA_DIR.
  const dataRoot = path.join(harness.temp, 'medical-data');
  fs.mkdirSync(dataRoot, { recursive: true });
  harness.env.MEDCORE_DATA_DIR = dataRoot;

  const first = await harness.start();
  assert.equal(first.ready, true, first.getOutput());
  await harness.stop(first);

  const dbFile = path.join(dataRoot, 'data', 'radiology.db');
  assert.equal(fs.existsSync(dbFile), true);
  assert.equal(fs.existsSync(path.join(dataRoot, '.medcore-data-root.json')), true);
  fs.rmSync(dbFile);
  for (const suffix of ['-wal', '-shm']) {
    try { fs.rmSync(dbFile + suffix); } catch (_) {}
  }

  const blocked = await harness.start();
  assert.equal(blocked.ready, false, 'the server must not silently create an empty database');
  const blockedCode = await blocked.closed;
  assert.notEqual(blockedCode, 0);
  assert.match(blocked.getOutput(), /تم إيقاف التشغيل لحماية بيانات المرضى/);
  assert.equal(fs.existsSync(dbFile), false, 'no empty database was created');

  // Explicit, documented escape hatch for a deliberate reset.
  harness.env.MEDCORE_ALLOW_EMPTY_DATABASE = '1';
  const allowed = await harness.start();
  assert.equal(allowed.ready, true, allowed.getOutput());
  assert.equal(fs.existsSync(dbFile), true);
});

test('after relocation the restarted server reads and writes the new data root', { timeout: 180000 }, async (t) => {
  const env = await startTestServer(t);
  const admin = await env.login('admin', 'testadmin');
  const target = path.join(tempDir(t, 'medcore-activate-'), 'MK-MedCore-Data');
  await env.call('/api/patients', { cookie: admin, method: 'POST', body: { full_name: 'مريض على القرص الجديد' }, expected: 201 });
  await env.call('/api/admin/system/storage/migrate', {
    cookie: admin, method: 'POST', body: { path: target, confirm: 'MIGRATE' }
  });

  // Restart exactly as the service would: same config directory, no RIS_* path
  // overrides, so the saved pointer decides where medical data lives. A real
  // restart has stopped the previous process, so the fresh instance uses its own
  // lock/log folder here to keep both servers alive in one test.
  const port = await reservePort();
  const logsDir = path.join(env.temp, 'logs-after-restart');
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT_DIR,
    env: {
      ...env.env,
      PORT: String(port),
      RIS_DB_PATH: '',
      RIS_UPLOADS_DIR: '',
      RIS_BRANDING_DIR: '',
      RIS_BACKUPS_DIR: '',
      RIS_LOGS_DIR: logsDir
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise((resolve) => child.once('close', resolve));
    }
  });
  const base = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 150 && !ready; i += 1) {
    if (child.exitCode !== null) break;
    try { ready = (await fetch(base + '/api/ping')).ok; } catch (_) { ready = false; }
    if (!ready) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(ready, true, output);

  const cookie = await login(base, 'admin', 'testadmin');
  const overviewResponse = await fetch(base + '/api/admin/system/overview', { headers: { cookie } });
  assert.equal(overviewResponse.status, 200);
  const overview = await overviewResponse.json();
  assert.equal(path.resolve(overview.storage.db_path), path.resolve(path.join(target, 'data', 'radiology.db')));
  assert.equal(overview.storage.data_dir, target);
  assert.equal(overview.storage.pending_restart, false);

  const created = await fetch(base + '/api/patients', {
    method: 'POST', headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ full_name: 'مريض بعد التفعيل' })
  });
  assert.equal(created.status, 201, await created.text());
  const names = (await countPatientsInFile(path.join(target, 'data', 'radiology.db'))).map((row) => row.full_name);
  assert.deepEqual(names, ['مريض على القرص الجديد', 'مريض بعد التفعيل']);
});
