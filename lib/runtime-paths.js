'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const storageConfig = require('./storage-config');

const APP_ROOT = path.resolve(__dirname, '..');

// Precedence: MEDCORE_DATA_DIR (explicit operator override) > administrator
// selection saved from the dashboard (storage-config.json) > install default.
// The saved pointer is what makes Windows services, unattended restarts and
// upgrades keep using the same medical data location.
function resolveMedCoreDataRoot(env = process.env, isPackaged = Boolean(process.pkg), platform = process.platform) {
  const p = platform === 'win32' ? path.win32 : path;
  const explicit = String(env.MEDCORE_DATA_DIR || '').trim();
  if (explicit) return p.resolve(explicit);

  try {
    const configPath = storageConfig.resolveStorageConfigPath(env, isPackaged, platform);
    const saved = storageConfig.readStorageConfig(configPath);
    if (saved.config && saved.config.data_dir) {
      const chosen = p.resolve(saved.config.data_dir);
      const chosenDb = p.join(chosen, 'data', 'radiology.db');
      const previous = saved.config.previous_data_dir ? p.resolve(saved.config.previous_data_dir) : '';
      // After a storage migration the previous location is deliberately kept.
      // If the new drive is disconnected, start from the previous location
      // instead of failing (or worse, creating an empty database). A legacy
      // install keeps radiology.db at the root, a migrated one under data/.
      const previousHasDatabase = previous && (
        fs.existsSync(p.join(previous, 'data', 'radiology.db')) ||
        fs.existsSync(p.join(previous, 'radiology.db'))
      );
      if (!fs.existsSync(chosenDb) && previousHasDatabase && storageConfig.readDataRootMarker(chosen)) {
        console.warn(`مسار البيانات ${chosen} غير متاح حالياً؛ تم الرجوع مؤقتاً إلى ${previous} لحماية بيانات المرضى.`);
        return previous;
      }
      return chosen;
    }
  } catch (_) {
    // A broken pointer file must never crash startup; the guard in the server
    // reports it and the default location is used.
  }

  if (isPackaged) {
    if (platform === 'win32') {
      const programData = String(env.PROGRAMDATA || env.ProgramData || 'C:\\ProgramData').trim();
      return p.join(programData, 'MedCore');
    }
    return p.join(os.homedir(), '.medcore');
  }

  return APP_ROOT;
}

function resolveRuntimePaths(envOrOptions = process.env, isPackagedArg = Boolean(process.pkg), platformArg = process.platform) {
  let env = envOrOptions || process.env;
  let isPackaged = isPackagedArg;
  let platform = platformArg;

  if (
    envOrOptions &&
    typeof envOrOptions === 'object' &&
    (Object.prototype.hasOwnProperty.call(envOrOptions, 'isPackaged') ||
      Object.prototype.hasOwnProperty.call(envOrOptions, 'platform') ||
      Object.prototype.hasOwnProperty.call(envOrOptions, 'env'))
  ) {
    env = envOrOptions.env || process.env;
    isPackaged = envOrOptions.isPackaged !== undefined ? Boolean(envOrOptions.isPackaged) : Boolean(process.pkg);
    platform = envOrOptions.platform || process.platform;
  }

  const p = platform === 'win32' ? path.win32 : path;
  const dataRoot = resolveMedCoreDataRoot(env, isPackaged, platform);
  // A location saved from the dashboard is the administrator's explicit choice,
  // so it switches the layout to the managed one (data/, uploads/, branding/)
  // exactly like MEDCORE_DATA_DIR does.
  let savedDataRoot = false;
  try {
    savedDataRoot = Boolean(storageConfig.readStorageConfig(storageConfig.resolveStorageConfigPath(env, isPackaged, platform)).config);
  } catch (_) {
    savedDataRoot = false;
  }
  const useManagedDataRoot = Boolean(String(env.MEDCORE_DATA_DIR || '').trim()) || isPackaged || savedDataRoot;
  // A legacy install keeps radiology.db at the root of its folder. After a
  // migration that ends up falling back to such a root, the database is read
  // from there instead of the managed data/ subfolder that never existed.
  const legacyRootLayout = useManagedDataRoot && !env.RIS_DB_PATH &&
    !fs.existsSync(p.join(dataRoot, 'data', 'radiology.db')) && fs.existsSync(p.join(dataRoot, 'radiology.db'));

  const dbPath = env.RIS_DB_PATH
    ? p.resolve(env.RIS_DB_PATH)
    : (legacyRootLayout ? p.join(dataRoot, 'radiology.db') : (useManagedDataRoot ? p.join(dataRoot, 'data', 'radiology.db') : path.join(APP_ROOT, 'radiology.db')));
  const uploadsDir = env.RIS_UPLOADS_DIR
    ? p.resolve(env.RIS_UPLOADS_DIR)
    : (useManagedDataRoot ? p.join(dataRoot, 'uploads') : path.join(APP_ROOT, 'uploads'));
  // License-gated patient prior-studies archive (Pro Add-on) lives under the
  // managed uploads root so packaged .exe deployments resolve to
  // %PROGRAMDATA%\MedCore\uploads\patient-history\<patient_id>\ and the whole
  // tree is captured by full backup/restore automatically.
  const patientHistoryDir = p.join(uploadsDir, 'patient-history');
  const publicDir = path.resolve(APP_ROOT, 'public');
  const brandingDir = env.RIS_BRANDING_DIR
    ? p.resolve(env.RIS_BRANDING_DIR)
    : (useManagedDataRoot ? p.join(dataRoot, 'branding') : path.join(publicDir, 'uploads', 'branding'));
  const backupsDir = env.RIS_BACKUPS_DIR
    ? p.resolve(env.RIS_BACKUPS_DIR)
    : (useManagedDataRoot ? p.join(dataRoot, 'backups') : p.join(p.dirname(dbPath), 'backups'));
  const logsDir = env.RIS_LOGS_DIR
    ? p.resolve(env.RIS_LOGS_DIR)
    : (useManagedDataRoot ? p.join(dataRoot, 'logs') : path.join(APP_ROOT, 'logs'));

  return {
    appRoot: APP_ROOT,
    dataRoot,
    useManagedDataRoot,
    managedDataMode: useManagedDataRoot,
    dbPath,
    uploadsDir,
    patientHistoryDir,
    publicDir,
    brandingDir,
    backupsDir,
    logsDir
  };
}

function ensureRuntimeDirectories(pathsObj) {
  for (const dir of [
    path.dirname(pathsObj.dbPath),
    pathsObj.uploadsDir,
    pathsObj.patientHistoryDir,
    pathsObj.brandingDir,
    pathsObj.backupsDir,
    pathsObj.logsDir
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return pathsObj;
}

module.exports = {
  APP_ROOT,
  resolveMedCoreDataRoot,
  resolveRuntimePaths,
  ensureRuntimeDirectories
};
