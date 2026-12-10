'use strict';

// Persistent administrator configuration for the medical data storage location
// and the backup destination. Both files live in a STABLE anchor directory that
// never moves with the data itself:
//   Windows (packaged): %PROGRAMDATA%\MedCore\storage-config.json + backup-config.json
//   elsewhere:          ~/.medcore/storage-config.json + backup-config.json
//   override:           MEDCORE_STORAGE_CONFIG=/path/to/storage-config.json
// The anchor is resolved BEFORE the data root, so the configuration always
// describes where the data lives without depending on it.

const fs = require('fs');
const os = require('os');
const path = require('path');

const STORAGE_CONFIG_VERSION = 1;
const BACKUP_CONFIG_VERSION = 1;
const MIN_RETENTION_DAYS = 1;
const MAX_RETENTION_DAYS = 365;

function resolveConfigDir(env = process.env, platform = process.platform) {
  const explicitFile = String(env.MEDCORE_STORAGE_CONFIG || '').trim();
  if (explicitFile) return path.dirname(path.resolve(explicitFile));
  const p = platform === 'win32' ? path.win32 : path;
  if (platform === 'win32') {
    const programData = String(env.PROGRAMDATA || env.ProgramData || 'C:\\ProgramData').trim();
    return p.join(programData, 'MedCore');
  }
  return path.join(os.homedir(), '.medcore');
}

function resolveStorageConfigFile(env, platform) {
  return path.join(resolveConfigDir(env, platform), 'storage-config.json');
}

function resolveBackupConfigFile(env, platform) {
  return path.join(resolveConfigDir(env, platform), 'backup-config.json');
}

function readJsonFile(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw new Error(`تعذر قراءة ملف الإعدادات "${file}": ${err.message}`);
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    return parsed;
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw new Error(
      `ملف الإعدادات "${file}" تالف وغير قابل للقراءة. ` +
      'لا يمكن تجاهل ذلك خوفاً من تهيئة قاعدة بيانات فارغة بالخطأ؛ ' +
      'صحّح الملف يدوياً أو احذفه فقط بعد التأكد من عدم وجود بيانات طبية مطلوبة.'
    );
  }
}

function writeJsonFileAtomic(file, value) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const temp = `${file}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 2), { mode: 0o600 });
  try {
    const fd = fs.openSync(temp, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } catch (err) {
    if (process.platform !== 'win32') throw err;
  }
  fs.renameSync(temp, file);
  try {
    const dfd = fs.openSync(dir, 'r');
    try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); }
  } catch (_) {
    // Directory fsync is unavailable on Windows.
  }
}

function normalizeDataRoot(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('\0')) return null;
  const resolved = path.resolve(trimmed);
  return resolved === path.parse(resolved).root ? null : resolved;
}

// Returns { data_root, updated_at } or null when no configuration exists.
// Throws when the file exists but is corrupt — a corrupt configuration must
// never fall back silently to a fresh empty database location.
function readStorageConfig(env, platform) {
  const parsed = readJsonFile(resolveStorageConfigFile(env, platform));
  if (!parsed) return null;
  const dataRoot = normalizeDataRoot(parsed.data_root);
  if (!dataRoot) {
    throw new Error(
      `ملف إعدادات التخزين "${resolveStorageConfigFile(env, platform)}" لا يحتوي على مسار تخزين صالح (data_root). ` +
      'صحّح المسار يدوياً؛ لن يتم تشغيل الخادم على موقع تخزين غير معروف.'
    );
  }
  return {
    version: STORAGE_CONFIG_VERSION,
    data_root: dataRoot,
    updated_at: typeof parsed.updated_at === 'string' ? parsed.updated_at : null
  };
}

function writeStorageConfig(dataRoot, env, platform) {
  const normalized = normalizeDataRoot(dataRoot);
  if (!normalized) throw new Error('مسار التخزين غير صالح.');
  const file = resolveStorageConfigFile(env, platform);
  writeJsonFileAtomic(file, {
    version: STORAGE_CONFIG_VERSION,
    data_root: normalized,
    updated_at: new Date().toISOString()
  });
  return { file, data_root: normalized };
}

// Returns { destination, retention_days, updated_at } or null (defaults apply:
// runtime backups directory, 14 days). destination === '' means default.
function readBackupConfig(env, platform) {
  const parsed = readJsonFile(resolveBackupConfigFile(env, platform));
  if (!parsed) return null;
  const destination = typeof parsed.destination === 'string' ? parsed.destination.trim() : '';
  let retentionDays = Number(parsed.retention_days);
  if (!Number.isInteger(retentionDays) || retentionDays < MIN_RETENTION_DAYS || retentionDays > MAX_RETENTION_DAYS) {
    retentionDays = 14;
  }
  return {
    version: BACKUP_CONFIG_VERSION,
    destination,
    retention_days: retentionDays,
    updated_at: typeof parsed.updated_at === 'string' ? parsed.updated_at : null
  };
}

function writeBackupConfig({ destination = '', retention_days: retentionDays = 14 }, env, platform) {
  const normalizedDestination = typeof destination === 'string' ? destination.trim() : '';
  if (normalizedDestination && !path.resolve(normalizedDestination)) {
    throw new Error('وجهة النسخ الاحتياطي غير صالحة.');
  }
  const retention = Number(retentionDays);
  if (!Number.isInteger(retention) || retention < MIN_RETENTION_DAYS || retention > MAX_RETENTION_DAYS) {
    throw new Error(`مدة الاحتفاظ بالنسخ يجب أن تكون بين ${MIN_RETENTION_DAYS} و ${MAX_RETENTION_DAYS} يوماً.`);
  }
  const file = resolveBackupConfigFile(env, platform);
  writeJsonFileAtomic(file, {
    version: BACKUP_CONFIG_VERSION,
    destination: normalizedDestination ? path.resolve(normalizedDestination) : '',
    retention_days: retention,
    updated_at: new Date().toISOString()
  });
  return { file, destination: normalizedDestination ? path.resolve(normalizedDestination) : '', retention_days: retention };
}

module.exports = {
  STORAGE_CONFIG_VERSION,
  BACKUP_CONFIG_VERSION,
  MIN_RETENTION_DAYS,
  MAX_RETENTION_DAYS,
  resolveConfigDir,
  resolveStorageConfigFile,
  resolveBackupConfigFile,
  readStorageConfig,
  writeStorageConfig,
  readBackupConfig,
  writeBackupConfig
};
