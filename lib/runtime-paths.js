'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const storageConfig = require('./storage-config');

const APP_ROOT = path.resolve(__dirname, '..');

function resolveMedCoreDataRoot(env = process.env, isPackaged = Boolean(process.pkg), platform = process.platform, configuredRoot = null) {
  const p = platform === 'win32' ? path.win32 : path;
  const explicit = String(env.MEDCORE_DATA_DIR || '').trim();
  if (explicit) return p.resolve(explicit);

  // Administrator-chosen storage location (storage-config.json in the stable
  // anchor directory). Takes precedence over the packaged default so a data
  // drive (e.g. D:\MK-MedCore-Data) survives upgrades and reinstalls.
  if (configuredRoot) return p.resolve(configuredRoot);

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
  const storageConfigFile = storageConfig.resolveStorageConfigFile(env, platform);
  const backupConfigFile = storageConfig.resolveBackupConfigFile(env, platform);

  // A corrupt storage configuration must never silently fall back to another
  // (possibly empty) database location; readStorageConfig throws in that case.
  const storedConfig = storageConfig.readStorageConfig(env, platform);
  const configuredRoot = storedConfig ? storedConfig.data_root : null;

  const dataRoot = resolveMedCoreDataRoot(env, isPackaged, platform, configuredRoot);
  const useManagedDataRoot = Boolean(String(env.MEDCORE_DATA_DIR || '').trim()) || Boolean(configuredRoot) || isPackaged;

  const dbPath = env.RIS_DB_PATH
    ? p.resolve(env.RIS_DB_PATH)
    : (useManagedDataRoot ? p.join(dataRoot, 'data', 'radiology.db') : path.join(APP_ROOT, 'radiology.db'));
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
    configuredDataRoot: configuredRoot,
    storageConfigFile,
    backupConfigFile,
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
