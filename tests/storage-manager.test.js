'use strict';

// Storage location safety: the administrator-selected medical data root must be
// validated before use, must never overwrite existing data, and must never turn
// a disconnected drive into a brand-new empty database.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sqlite3 = require('sqlite3');

const storageConfig = require('../lib/storage-config');
const { resolveRuntimePaths } = require('../lib/runtime-paths');
const { createStorageManager, integrityCheck } = require('../lib/storage-manager');

function sandbox(t, prefix = 'medcore-storage-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makePaths(root) {
  return {
    appRoot: path.join(root, 'app'),
    dataRoot: path.join(root, 'app'),
    managedDataMode: false,
    dbPath: path.join(root, 'app', 'radiology.db'),
    uploadsDir: path.join(root, 'app', 'uploads'),
    brandingDir: path.join(root, 'app', 'branding'),
    backupsDir: path.join(root, 'app', 'backups'),
    logsDir: path.join(root, 'app', 'logs')
  };
}


async function countPatients(file) {
  const connection = await new Promise((resolve, reject) => {
    const c = new sqlite3.Database(file, sqlite3.OPEN_READONLY, (err) => (err ? reject(err) : resolve(c)));
  });
  try {
    const row = await new Promise((resolve, reject) => {
      connection.get('SELECT COUNT(*) AS count FROM patients', (err, value) => (err ? reject(err) : resolve(value)));
    });
    return Number(row.count);
  } finally {
    await new Promise((resolve) => connection.close(resolve));
  }
}

async function seedDatabase(file) {
  await new Promise((resolve, reject) => {
    const connection = new sqlite3.Database(file, (err) => (err ? reject(err) : resolve(connection)));
    connection.serialize(() => {
      connection.run('CREATE TABLE IF NOT EXISTS patients (id INTEGER PRIMARY KEY, full_name TEXT)', (err) => {
        if (err) return reject(err);
        connection.run("INSERT INTO patients (full_name) VALUES ('مريض اختبار')", (err2) => {
          connection.close(() => (err2 ? reject(err2) : resolve()));
        });
      });
    });
  });
}

test('storage destination validation rejects unsafe paths and never writes to them', async (t) => {
  const root = sandbox(t);
  const paths = makePaths(root);
  for (const dir of [path.dirname(paths.dbPath), paths.uploadsDir, paths.brandingDir]) fs.mkdirSync(dir, { recursive: true });
  await seedDatabase(paths.dbPath);
  const manager = createStorageManager({ currentPaths: paths, configPath: path.join(root, 'config', 'storage-config.json'), appRoot: paths.appRoot });

  const relative = await manager.inspect('relative-folder');
  assert.equal(relative.ok, false);
  assert.match(relative.errors.join(' '), /مطلقاً/);

  const unc = await manager.inspect('\\\\server\\share\\medcore');
  assert.equal(unc.ok, false);
  assert.match(unc.errors.join(' '), /مسار شبكة/);

  const insideApp = await manager.inspect(path.join(paths.appRoot, 'data-copy'));
  assert.equal(insideApp.ok, false);
  assert.match(insideApp.errors.join(' '), /داخل مجلد التطبيق/);

  const current = await manager.inspect(paths.appRoot);
  assert.equal(current.ok, false);

  const busyTarget = path.join(root, 'busy-target');
  fs.mkdirSync(busyTarget, { recursive: true });
  fs.writeFileSync(path.join(busyTarget, 'reception-notes.docx'), 'not medcore data');
  const busy = await manager.inspect(busyTarget);
  assert.equal(busy.ok, false);
  assert.match(busy.errors.join(' '), /غير فارغ/);

  if (process.platform !== 'win32') {
    const outside = path.join(root, 'outside-target');
    const symlink = path.join(root, 'linked-target');
    fs.mkdirSync(outside, { recursive: true });
    fs.symlinkSync(outside, symlink, 'dir');
    const linked = await manager.inspect(symlink);
    assert.equal(linked.ok, false);
    assert.match(linked.errors.join(' '), /وصلة رمزية|إعادة تحليل/);
    assert.deepEqual(fs.readdirSync(outside), [], 'validation must not write through a destination symlink');
  }

  const good = await manager.inspect(path.join(root, 'D-drive-like', 'MK-MedCore-Data'));
  assert.equal(good.ok, true, JSON.stringify(good.errors));
  assert.ok(good.required_bytes > 0);
});

test('migration copies the database and files, verifies them, and switches the pointer atomically', async (t) => {
  const root = sandbox(t);
  const paths = makePaths(root);
  fs.mkdirSync(paths.uploadsDir, { recursive: true });
  fs.mkdirSync(paths.brandingDir, { recursive: true });
  fs.mkdirSync(path.dirname(paths.dbPath), { recursive: true });
  await seedDatabase(paths.dbPath);
  fs.mkdirSync(path.join(paths.uploadsDir, '1', 'study'), { recursive: true });
  fs.writeFileSync(path.join(paths.uploadsDir, '1', 'study', 'report.pdf'), Buffer.alloc(2048, 3));
  fs.writeFileSync(path.join(paths.brandingDir, 'logo.png'), Buffer.alloc(256, 7));

  const configPath = path.join(root, 'config', 'storage-config.json');
  const target = path.join(root, 'dedicated-disk', 'MK-MedCore-Data');
  const hardenedTargets = [];
  const manager = createStorageManager({
    currentPaths: paths, configPath, appRoot: paths.appRoot,
    secureWindowsTreeImpl: async (directory, options) => {
      hardenedTargets.push({ directory, platform: options.platform });
      assert.deepEqual(fs.readdirSync(directory), [], 'the DACL is secured before the migration marker or medical files are created');
    }
  });
  const report = await manager.migrate(target);

  assert.deepEqual(hardenedTargets, [{ directory: path.resolve(target), platform: process.platform }],
    'the destination DACL is hardened before medical files are copied');

  assert.equal(report.ok, true);
  assert.equal(report.restart_required, true);
  assert.equal(report.files_copied, 2);
  assert.equal(report.bytes_copied, 2048 + 256);
  assert.equal(fs.existsSync(path.join(target, 'data', 'radiology.db')), true);
  assert.equal(fs.readFileSync(path.join(target, 'uploads', '1', 'study', 'report.pdf')).length, 2048);
  assert.equal(fs.readFileSync(path.join(target, 'branding', 'logo.png')).length, 256);
  assert.equal(fs.existsSync(path.join(target, storageConfig.DATA_ROOT_MARKER)), true);
  // The source is deliberately preserved so the migration is reversible.
  assert.equal(fs.existsSync(paths.dbPath), true);

  const saved = storageConfig.readStorageConfig(configPath);
  assert.equal(path.resolve(saved.config.data_dir), path.resolve(target));
  assert.equal(path.resolve(saved.config.previous_data_dir), path.resolve(paths.dataRoot));
  assert.equal(storageConfig.readMigrationJournal(configPath), null);

  const integrity = await integrityCheck(path.join(target, 'data', 'radiology.db'));
  assert.equal(integrity.ok, true);
  assert.equal(await countPatients(path.join(target, 'data', 'radiology.db')), 1);

  // No staging leftovers and no half-moved directories.
  const leftovers = fs.readdirSync(target).filter((name) => name.startsWith('.medcore-staging-'));
  assert.deepEqual(leftovers, []);
});

test('a failed migration leaves the active data untouched and never activates the target', async (t) => {
  const root = sandbox(t);
  const paths = makePaths(root);
  fs.mkdirSync(paths.uploadsDir, { recursive: true });
  fs.mkdirSync(paths.brandingDir, { recursive: true });
  fs.mkdirSync(path.dirname(paths.dbPath), { recursive: true });
  await seedDatabase(paths.dbPath);
  const patientsBefore = await integrityCheck(paths.dbPath);
  assert.equal(patientsBefore.ok, true);

  const configPath = path.join(root, 'config', 'storage-config.json');
  const manager = createStorageManager({
    currentPaths: paths,
    configPath,
    appRoot: paths.appRoot,
    createDbSnapshot: async () => { throw new Error('محاكاة انقطاع أثناء النسخ'); }
  });
  const target = path.join(root, 'target');
  await assert.rejects(() => manager.migrate(target), /لم يتم تفعيل المسار الجديد/);
  assert.equal(storageConfig.readStorageConfig(configPath).config, null, 'pointer must not switch on failure');
  const afterFailure = await integrityCheck(paths.dbPath);
  assert.equal(afterFailure.ok, true, 'the active database stays healthy after a failed migration');
  assert.equal(await countPatients(paths.dbPath), 1, 'existing patient records are untouched');
  assert.equal(fs.existsSync(path.join(target, 'data', 'radiology.db')), false);
  assert.equal(storageConfig.readMigrationJournal(configPath), null, 'journal is cleaned after the rollback');
});

test('startup guard refuses to create an empty database when the data root once held live data', (t) => {
  const root = sandbox(t);
  const dataRoot = path.join(root, 'D', 'MK-MedCore-Data');
  fs.mkdirSync(path.join(dataRoot, 'data'), { recursive: true });
  const dbPath = path.join(dataRoot, 'data', 'radiology.db');
  storageConfig.markDataRootInitialized(dataRoot, { dbRelativePath: 'data/radiology.db' });

  assert.throws(
    () => storageConfig.assertExistingDataAvailable({ dataRoot, dbPath, env: {} }),
    (err) => err.code === 'EXISTING_DATA_UNAVAILABLE' && /تم إيقاف التشغيل لحماية بيانات المرضى/.test(err.message)
  );

  // Deliberate reset is possible, and is loudly reported.
  const allowed = storageConfig.assertExistingDataAvailable({ dataRoot, dbPath, env: { MEDCORE_ALLOW_EMPTY_DATABASE: '1' } });
  assert.equal(allowed.ok, true);
  assert.match(allowed.warning, /MEDCORE_ALLOW_EMPTY_DATABASE=1/);

  // A marker that describes some other database path must not block a custom
  // (RIS_DB_PATH) deployment.
  const ignored = storageConfig.assertExistingDataAvailable({ dataRoot, dbPath: path.join(root, 'elsewhere.sqlite'), env: {} });
  assert.equal(ignored.ok, true);

  // An existing database is always fine.
  fs.writeFileSync(dbPath, 'placeholder');
  assert.equal(storageConfig.assertExistingDataAvailable({ dataRoot, dbPath, env: {} }).ok, true);
});

test('runtime paths keep the saved pointer authoritative and fail closed when its drive disappears', (t) => {
  const root = sandbox(t);
  const configDir = path.join(root, 'config');
  const configPath = path.join(configDir, 'storage-config.json');
  const original = path.join(root, 'original');
  const target = path.join(root, 'new-location');
  for (const dir of [original, target]) {
    fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'data', 'radiology.db'), 'db');
  }
  storageConfig.markDataRootInitialized(original, { dbRelativePath: 'data/radiology.db' });
  storageConfig.markDataRootInitialized(target, { dbRelativePath: 'data/radiology.db' });
  storageConfig.writeStorageConfig(configPath, { dataDir: target, previousDataDir: original });

  const env = { MEDCORE_CONFIG_DIR: configDir };
  const resolved = resolveRuntimePaths({ env, isPackaged: false, platform: 'linux' });
  assert.equal(path.resolve(resolved.dataRoot), path.resolve(target));
  assert.equal(path.resolve(resolved.dbPath), path.resolve(path.join(target, 'data', 'radiology.db')));
  assert.equal(resolved.managedDataMode, true, 'a saved pointer switches to the managed layout');

  // Simulate the new drive being disconnected after a migration. The old
  // database remains available for recovery, but startup never opens it as the
  // active copy; the authoritative pointer is retained and the startup guard
  // refuses to run until the target returns or an operator performs rollback.
  fs.rmSync(path.join(target, 'data', 'radiology.db'));
  const unavailable = resolveRuntimePaths({ env, isPackaged: false, platform: 'linux' });
  assert.equal(path.resolve(unavailable.dataRoot), path.resolve(target));
  assert.equal(path.resolve(unavailable.dbPath), path.resolve(path.join(target, 'data', 'radiology.db')));
  assert.throws(
    () => storageConfig.assertExistingDataAvailable({
      dataRoot: unavailable.dataRoot, dbPath: unavailable.dbPath, env, configPath
    }),
    (err) => err.code === 'EXISTING_DATA_UNAVAILABLE'
  );

  // MEDCORE_DATA_DIR always wins over the saved pointer.
  const override = resolveRuntimePaths({ env: { ...env, MEDCORE_DATA_DIR: path.join(root, 'override') }, isPackaged: false, platform: 'linux' });
  assert.equal(path.resolve(override.dataRoot), path.resolve(path.join(root, 'override')));
});

test('a corrupted storage pointer is reported instead of crashing the server', (t) => {
  const root = sandbox(t);
  const configPath = path.join(root, 'storage-config.json');
  fs.writeFileSync(configPath, '{broken');
  const saved = storageConfig.readStorageConfig(configPath);
  assert.equal(saved.config, null);
  assert.match(saved.error, /تالف/);
  fs.writeFileSync(configPath, JSON.stringify({ data_dir: '' }));
  assert.match(storageConfig.readStorageConfig(configPath).error, /مسار بيانات صالح/);
});

test('a deleted data root is still refused when the saved pointer names it', (t) => {
  const root = sandbox(t);
  const configDir = path.join(root, 'config');
  const configPath = path.join(configDir, 'storage-config.json');
  const dataRoot = path.join(root, 'D', 'MK-MedCore-Data');
  const dbPath = path.join(dataRoot, 'data', 'radiology.db');

  // No marker at all: the administrator's saved choice is the only evidence,
  // and it must still block an empty database (a deleted folder takes its
  // marker with it).
  storageConfig.writeStorageConfig(configPath, { dataDir: dataRoot, previousDataDir: path.join(root, 'old') });
  assert.throws(
    () => storageConfig.assertExistingDataAvailable({ dataRoot, dbPath, env: {}, configPath }),
    (err) => err.code === 'EXISTING_DATA_UNAVAILABLE'
  );

  // A pointer for a different root (custom RIS_DB_PATH deployment) does not
  // block anything.
  assert.equal(storageConfig.assertExistingDataAvailable({ dataRoot, dbPath, env: {}, configPath: path.join(root, 'other.json') }).ok, true);
  const allowed = storageConfig.assertExistingDataAvailable({ dataRoot, dbPath, env: { MEDCORE_ALLOW_EMPTY_DATABASE: '1' }, configPath });
  assert.equal(allowed.ok, true);
});

test('an interrupted migration whose pointer already names the target is treated as committed', async (t) => {
  const root = sandbox(t);
  const configDir = path.join(root, 'config');
  const configPath = path.join(configDir, 'storage-config.json');
  const source = path.join(root, 'source');
  const target = path.join(root, 'target');
  fs.mkdirSync(path.join(target, 'data'), { recursive: true });
  fs.mkdirSync(path.join(source, 'data'), { recursive: true });
  fs.writeFileSync(path.join(target, 'data', 'radiology.db'), 'db');
  fs.writeFileSync(path.join(target, '.medcore-data-root.json'), JSON.stringify({ db_relative_path: 'data/radiology.db' }));
  const journalPath = path.join(configDir, 'storage-migration.json');
  fs.mkdirSync(configDir, { recursive: true });
  const migrationId = 'a'.repeat(24);
  const staging = path.join(target, `.medcore-staging-${migrationId}`);
  fs.mkdirSync(staging, { recursive: true });
  fs.writeFileSync(path.join(staging, 'migration-marker.json'), JSON.stringify({
    version: 1, id: migrationId, source, target
  }));
  fs.writeFileSync(journalPath, JSON.stringify({
    version: 1, id: migrationId, phase: 'moving', source, target, moved: ['data'], started_at: new Date().toISOString()
  }));
  storageConfig.writeStorageConfig(configPath, { dataDir: target, previousDataDir: source });

  const manager = createStorageManager({
    currentPaths: { ...makePaths(root), dataRoot: target, dbPath: path.join(target, 'data', 'radiology.db') },
    configPath,
    logger: { log: () => {} }
  });
  const result = await manager.recover();
  assert.equal(result.recovered, true);
  assert.equal(result.action, 'committed');
  assert.equal(fs.existsSync(path.join(target, 'data', 'radiology.db')), true, 'committed data is never deleted');
  assert.equal(fs.existsSync(journalPath), false);
});

test('storage recovery rejects an unmarked journal path without deleting target data', async (t) => {
  const root = sandbox(t);
  const source = path.join(root, 'active-data');
  const target = path.join(root, 'untrusted-target');
  const configPath = path.join(root, 'config', 'storage-config.json');
  const journalPath = path.join(root, 'config', 'storage-migration.json');
  const migrationId = 'b'.repeat(24);
  fs.mkdirSync(path.join(source, 'data'), { recursive: true });
  fs.writeFileSync(path.join(source, 'data', 'radiology.db'), 'active-database');
  fs.mkdirSync(path.join(target, 'data'), { recursive: true });
  const protectedCandidate = path.join(target, 'data', 'radiology.db');
  fs.writeFileSync(protectedCandidate, 'must-not-be-deleted');
  storageConfig.writeStorageConfig(configPath, { dataDir: source });
  fs.writeFileSync(journalPath, JSON.stringify({
    version: 1, id: migrationId, phase: 'moving', source, target, moved: ['data'], started_at: new Date().toISOString()
  }));

  const paths = { ...makePaths(root), dataRoot: source, dbPath: path.join(source, 'data', 'radiology.db') };
  const manager = createStorageManager({ currentPaths: paths, configPath, appRoot: paths.appRoot });
  const result = await manager.recover();
  assert.equal(result.recovered, false);
  assert.match(result.error, /علامة جذر التجهيز/);
  assert.equal(fs.readFileSync(protectedCandidate, 'utf8'), 'must-not-be-deleted');
  assert.equal(storageConfig.readMigrationJournal(configPath).id, migrationId, 'rejected journal remains for operator review');
});

test('a legacy previous data root is never opened when the configured target is unavailable', (t) => {
  const root = sandbox(t);
  const configDir = path.join(root, 'config');
  const configPath = path.join(configDir, 'storage-config.json');
  const legacy = path.join(root, 'legacy-app');
  const target = path.join(root, 'new-location');
  fs.mkdirSync(legacy, { recursive: true });
  fs.writeFileSync(path.join(legacy, 'radiology.db'), 'legacy-db');
  fs.mkdirSync(path.join(target, 'data'), { recursive: true });
  storageConfig.markDataRootInitialized(target, { dbRelativePath: 'data/radiology.db' });
  storageConfig.writeStorageConfig(configPath, { dataDir: target, previousDataDir: legacy });

  const env = { MEDCORE_CONFIG_DIR: configDir };
  const resolved = resolveRuntimePaths({ env, isPackaged: false, platform: 'linux' });
  assert.equal(path.resolve(resolved.dataRoot), path.resolve(target));
  assert.equal(path.resolve(resolved.dbPath), path.resolve(target, 'data', 'radiology.db'));
  assert.throws(
    () => storageConfig.assertExistingDataAvailable({
      dataRoot: resolved.dataRoot, dbPath: resolved.dbPath, env, configPath
    }),
    (err) => err.code === 'EXISTING_DATA_UNAVAILABLE'
  );
});
