'use strict';
// Persistent pointer to the medical data root.
//
// The SQLite database location cannot be stored inside the database itself, so
// the administrator-selected storage location lives in a small JSON file in a
// fixed bootstrap directory (never in the data root it points at). The file is
// written atomically and carries the previous location for manual rollback.
//
// Windows 7/8.1 compatibility: Node 18-safe APIs only (no fs.cpSync, no
// structuredClone, no Promise.withResolvers).

const fs = require('fs');
const os = require('os');
const path = require('path');

const CONFIG_FILENAME = 'storage-config.json';
const DATA_ROOT_MARKER = '.medcore-data-root.json';
const MIGRATION_JOURNAL = 'storage-migration.json';
const CONFIG_VERSION = 1;

const APP_ROOT = path.resolve(__dirname, '..');

// Where the pointer file itself may live. ProgramData is writable by the
// installed service (LocalSystem) and readable by administrators; the
// developer/portable layout keeps it next to the application.
function resolveConfigDir(env = process.env, isPackaged = Boolean(process.pkg), platform = process.platform) {
  const explicit = String(env.MEDCORE_CONFIG_DIR || '').trim();
  if (explicit) return path.resolve(explicit);
  if (isPackaged) {
    if (platform === 'win32') {
      const programData = String(env.PROGRAMDATA || env.ProgramData || 'C:\\ProgramData').trim();
      return path.join(programData, 'MedCore');
    }
    return path.join(os.homedir(), '.medcore');
  }
  return path.join(APP_ROOT, '.medcore');
}

function resolveStorageConfigPath(env = process.env, isPackaged = Boolean(process.pkg), platform = process.platform) {
  return path.join(resolveConfigDir(env, isPackaged, platform), CONFIG_FILENAME);
}

function emptyResult(configPath) {
  return { path: configPath, exists: false, config: null, error: null };
}

// Never throws: a corrupt or unreadable pointer must not crash the server, but
// it must be reported so the administrator can repair it.
function readStorageConfig(configPath = resolveStorageConfigPath()) {
  let raw;
  try {
    raw = fs.readFileSync(configPath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return emptyResult(configPath);
    return { path: configPath, exists: true, config: null, error: `تعذر قراءة ملف إعدادات التخزين: ${err.message}` };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (_) {
    return { path: configPath, exists: true, config: null, error: 'ملف إعدادات التخزين تالف (JSON غير صالح)؛ لم يتم استخدامه.' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { path: configPath, exists: true, config: null, error: 'ملف إعدادات التخزين غير صالح؛ لم يتم استخدامه.' };
  }
  const dataDir = String(parsed.data_dir || '').trim();
  if (!dataDir) {
    return { path: configPath, exists: true, config: null, error: 'ملف إعدادات التخزين لا يحتوي على مسار بيانات صالح؛ لم يتم استخدامه.' };
  }
  const config = {
    version: Number(parsed.version) || CONFIG_VERSION,
    data_dir: path.resolve(dataDir),
    previous_data_dir: parsed.previous_data_dir ? path.resolve(String(parsed.previous_data_dir)) : '',
    migration_id: typeof parsed.migration_id === 'string' ? parsed.migration_id : '',
    updated_at: typeof parsed.updated_at === 'string' ? parsed.updated_at : ''
  };
  return { path: configPath, exists: true, config, error: null };
}

function syncFile(file) {
  try {
    const fd = fs.openSync(file, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } catch (_) {
    // Windows denies FlushFileBuffers on some handles; the rename below is
    // still atomic, which is what protects against a half-written pointer.
  }
}

function writeJsonAtomic(file, value, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 2), { mode });
  syncFile(temp);
  fs.renameSync(temp, file);
}

function writeStorageConfig(configPath, { dataDir, previousDataDir = '', migrationId = '', now = new Date() }) {
  const resolved = path.resolve(String(dataDir || ''));
  if (!dataDir) throw new Error('مسار البيانات مطلوب.');
  writeJsonAtomic(configPath, {
    version: CONFIG_VERSION,
    data_dir: resolved,
    previous_data_dir: previousDataDir ? path.resolve(previousDataDir) : '',
    migration_id: migrationId || '',
    updated_at: now.toISOString()
  });
  return readStorageConfig(configPath);
}

function markerPath(dataRoot) {
  return path.join(dataRoot, DATA_ROOT_MARKER);
}

// Written only after the database has been opened successfully, so its presence
// proves "this location once held live medical data".
function markDataRootInitialized(dataRoot, meta = {}) {
  if (!dataRoot) return false;
  // The marker only describes a database that lives inside this data root.
  // A custom RIS_DB_PATH elsewhere is the operator's responsibility.
  const relative = meta.dbRelativePath ? String(meta.dbRelativePath).replace(/\\/g, '/') : '';
  if (!relative || path.isAbsolute(relative) || relative.split('/').includes('..')) return false;
  const file = markerPath(dataRoot);
  const existing = readDataRootMarker(dataRoot);
  writeJsonAtomic(file, {
    version: 1,
    initialized_at: existing?.initialized_at || meta.initialized_at || new Date().toISOString(),
    last_opened_at: new Date().toISOString(),
    app_version: meta.appVersion || '',
    db_relative_path: meta.dbRelativePath || 'data/radiology.db'
  }, 0o600);
  return true;
}

function readDataRootMarker(dataRoot) {
  if (!dataRoot) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(markerPath(dataRoot), 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (_) {
    return null;
  }
}

// The migration journal lives next to the pointer file (the bootstrap
// directory), so it stays readable even when the target drive is disconnected.
function migrationJournalPath(configPath = resolveStorageConfigPath()) {
  return path.join(path.dirname(configPath), MIGRATION_JOURNAL);
}

function readMigrationJournal(configPath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(migrationJournalPath(configPath), 'utf8'));
    if (!parsed || typeof parsed !== 'object' || !parsed.id || !parsed.target) return null;
    return parsed;
  } catch (_) {
    return null;
  }
}

function writeMigrationJournal(configPath, value) {
  writeJsonAtomic(migrationJournalPath(configPath), value);
}

function clearMigrationJournal(configPath) {
  try { fs.rmSync(migrationJournalPath(configPath), { force: true }); } catch (_) {}
}

// Guardrail: never let a missing/disconnected drive turn into a brand-new empty
// medical database. If the marker proves the location was initialized but the
// database file is gone, startup stops with an actionable Arabic message.
function assertExistingDataAvailable({ dataRoot, dbPath, env = process.env, configPath = '' } = {}) {
  if (!dataRoot || !dbPath) return { ok: true };
  if (fs.existsSync(dbPath)) return { ok: true, existed: true };
  const marker = readDataRootMarker(dataRoot);
  // The pointer file is only ever written after data existed (a completed
  // migration). If the whole chosen folder disappeared, the marker went with
  // it — that must still block an empty database, not look like a new install.
  let pointerSelectsThisRoot = false;
  if (!marker && configPath) {
    try {
      const saved = readStorageConfig(configPath);
      pointerSelectsThisRoot = Boolean(saved.config && saved.config.data_dir &&
        path.resolve(saved.config.data_dir) === path.resolve(dataRoot));
    } catch (_) {
      pointerSelectsThisRoot = false;
    }
  }
  if (!marker && !pointerSelectsThisRoot) return { ok: true, existed: false };

  let since = 'اختيار المسار من لوحة الإدارة';
  if (marker) {
    // The marker describes the managed layout (<dataRoot>/<db_relative_path>).
    // When the operator overrides the database path (RIS_DB_PATH, custom
    // layouts), the marker does not speak for that file.
    const markerRelative = marker.db_relative_path ? String(marker.db_relative_path).replace(/\\/g, '/') : '';
    if (!markerRelative || path.isAbsolute(markerRelative) || markerRelative.split('/').includes('..')) {
      return { ok: true, existed: false, ignored: 'marker-not-managed' };
    }
    if (path.resolve(dataRoot, markerRelative) !== path.resolve(dbPath)) {
      return { ok: true, existed: false, ignored: 'db-path-override' };
    }
    since = marker.initialized_at || 'تاريخ غير معروف';
  }

  if (String(env.MEDCORE_ALLOW_EMPTY_DATABASE || '').trim() === '1') {
    return {
      ok: true,
      existed: false,
      warning: `تم تجاهل حماية البيانات: MEDCORE_ALLOW_EMPTY_DATABASE=1 وملف قاعدة البيانات غير موجود في ${dataRoot}.`
    };
  }
  const backupsDir = path.join(dataRoot, 'backups');
  let backupHint = '';
  try {
    if (fs.existsSync(backupsDir)) {
      const found = fs.readdirSync(backupsDir).filter((name) => /\.(?:zip|db)$/i.test(name)).slice(0, 3);
      if (found.length) backupHint = ` توجد نسخ احتياطية محتملة في ${backupsDir}: ${found.join('، ')}.`;
    }
  } catch (_) {}
  const error = new Error(
    `تم إيقاف التشغيل لحماية بيانات المرضى: مسار البيانات ${dataRoot} كان يحتوي قاعدة بيانات (${since}) ` +
    `ولكن ملف قاعدة البيانات مفقود الآن (${dbPath}).${backupHint} ` +
    'تحقق من توصيل القرص أو استعادة المسار الصحيح من إعدادات الخادم، ثم أعد التشغيل. ' +
    'لإنشاء قاعدة بيانات جديدة فارغة بشكل متعمد فقط: MEDCORE_ALLOW_EMPTY_DATABASE=1.'
  );
  error.code = 'EXISTING_DATA_UNAVAILABLE';
  error.dataRoot = dataRoot;
  error.dbPath = dbPath;
  throw error;
}

module.exports = {
  APP_ROOT,
  CONFIG_FILENAME,
  DATA_ROOT_MARKER,
  MIGRATION_JOURNAL,
  resolveConfigDir,
  resolveStorageConfigPath,
  readStorageConfig,
  writeStorageConfig,
  writeJsonAtomic,
  markerPath,
  markDataRootInitialized,
  readDataRootMarker,
  migrationJournalPath,
  readMigrationJournal,
  writeMigrationJournal,
  clearMigrationJournal,
  assertExistingDataAvailable
};
