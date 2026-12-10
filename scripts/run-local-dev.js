'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const licensing = require('../lib/licensing');
const { DEVELOPMENT_FACILITY_MODE_ENV } = require('../lib/development-license-mode');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const SANDBOX_DIR_NAME = '.medcore-dev';
const DEFAULT_FACILITY_MODE = 'radiology';

function resolveDevelopmentMode(args = process.argv.slice(2), env = process.env) {
  let argumentMode;
  for (let index = 0; index < args.length; index += 1) {
    const arg = String(args[index]);
    if (arg === '--mode') {
      const value = args[index + 1];
      if (!value || String(value).startsWith('--')) {
        throw new Error(`Missing value for --mode. ${usageText()}`);
      }
      argumentMode = String(value);
      index += 1;
    } else if (arg.startsWith('--mode=')) {
      argumentMode = arg.slice('--mode='.length);
    } else {
      throw new Error(`Unknown development option "${arg}". ${usageText()}`);
    }
  }

  const requestedMode = argumentMode === undefined
    ? (env && env[DEVELOPMENT_FACILITY_MODE_ENV]) || DEFAULT_FACILITY_MODE
    : argumentMode;
  const mode = licensing.normalizeFacilityMode(requestedMode);
  if (!mode) {
    throw new Error(`Invalid facility mode "${requestedMode}". Allowed: ${licensing.ALLOWED_FACILITY_MODES.join(', ')}.`);
  }
  return mode;
}

function resolveDevelopmentDataRoot(projectRoot, mode, existsSync = fs.existsSync) {
  const sandboxRoot = path.join(projectRoot, SANDBOX_DIR_NAME);
  const modeRoot = path.join(sandboxRoot, mode);
  const legacyRadiologyDb = path.join(sandboxRoot, 'radiology.db');
  const modeRadiologyDb = path.join(modeRoot, 'radiology.db');

  // Preserve the original local radiology sandbox created by dev:license v1.
  // Other modes always get their own subdirectory, and a new radiology profile
  // takes precedence once it has its own database. No data is moved or deleted.
  if (mode === 'radiology' && existsSync(legacyRadiologyDb) && !existsSync(modeRadiologyDb)) {
    return sandboxRoot;
  }
  return modeRoot;
}

function createDevelopmentEnvironment({ root = PROJECT_ROOT, mode, env = process.env } = {}) {
  const selectedMode = mode === undefined
    ? resolveDevelopmentMode([], env)
    : licensing.normalizeFacilityMode(mode);
  if (!selectedMode) {
    throw new Error(`Invalid facility mode "${mode}". Allowed: ${licensing.ALLOWED_FACILITY_MODES.join(', ')}.`);
  }

  const dataRoot = resolveDevelopmentDataRoot(root, selectedMode);
  return {
    ...env,
    NODE_ENV: 'development',
    MEDCORE_DEV_LICENSE_BYPASS: '1',
    [DEVELOPMENT_FACILITY_MODE_ENV]: selectedMode,
    MEDCORE_SERVICE_MODE: '',
    MEDCORE_BIND_HOST: '127.0.0.1',
    MEDCORE_ALLOW_INSECURE_LAN_HTTP: '',
    RIS_TRUST_PROXY: 'false',
    RIS_PUBLIC_ORIGIN: '',
    PORT: env.MEDCORE_DEV_PORT || env.PORT || '3000',
    MEDCORE_DATA_DIR: dataRoot,
    RIS_DB_PATH: path.join(dataRoot, `${selectedMode}.db`),
    RIS_UPLOADS_DIR: path.join(dataRoot, 'uploads'),
    RIS_BRANDING_DIR: path.join(dataRoot, 'branding'),
    RIS_BACKUPS_DIR: path.join(dataRoot, 'backups'),
    RIS_LOGS_DIR: path.join(dataRoot, 'logs'),
    MEDCORE_CONFIG_DIR: path.join(dataRoot, 'config')
  };
}

function usageText() {
  return `Usage: npm run dev:license -- --mode <${licensing.ALLOWED_FACILITY_MODES.join('|')}> (default: ${DEFAULT_FACILITY_MODE})`;
}

function startLocalDevelopment({ args = process.argv.slice(2), env = process.env, root = PROJECT_ROOT } = {}) {
  const mode = resolveDevelopmentMode(args, env);
  const childEnv = createDevelopmentEnvironment({ root, mode, env });
  const child = spawn(process.execPath, ['--watch', '--env-file-if-exists=.env', 'server.js'], {
    cwd: root,
    env: childEnv,
    stdio: 'inherit'
  });

  child.once('error', (error) => {
    console.error(`Could not start the local development server: ${error.message}`);
    process.exitCode = 1;
  });
  child.once('exit', (code, signal) => {
    process.exitCode = Number.isInteger(code) ? code : (signal ? 1 : 0);
  });

  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => {
      if (!child.killed) child.kill(signal);
    });
  }
  return child;
}

if (require.main === module) {
  try {
    startLocalDevelopment();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = {
  DEFAULT_FACILITY_MODE,
  resolveDevelopmentMode,
  resolveDevelopmentDataRoot,
  createDevelopmentEnvironment,
  usageText,
  startLocalDevelopment
};
