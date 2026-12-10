'use strict';

const path = require('node:path');
const { spawn } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const dataRoot = path.join(root, '.medcore-dev');
const env = {
  ...process.env,
  NODE_ENV: 'development',
  MEDCORE_DEV_LICENSE_BYPASS: '1',
  MEDCORE_SERVICE_MODE: '',
  MEDCORE_BIND_HOST: '127.0.0.1',
  MEDCORE_ALLOW_INSECURE_LAN_HTTP: '',
  RIS_TRUST_PROXY: 'false',
  RIS_PUBLIC_ORIGIN: '',
  PORT: process.env.MEDCORE_DEV_PORT || process.env.PORT || '3000',
  MEDCORE_DATA_DIR: dataRoot,
  RIS_DB_PATH: path.join(dataRoot, 'radiology.db'),
  RIS_UPLOADS_DIR: path.join(dataRoot, 'uploads'),
  RIS_BRANDING_DIR: path.join(dataRoot, 'branding'),
  RIS_BACKUPS_DIR: path.join(dataRoot, 'backups'),
  RIS_LOGS_DIR: path.join(dataRoot, 'logs'),
  MEDCORE_CONFIG_DIR: path.join(dataRoot, 'config')
};

// Keep local development isolated from the regular MedCore database, uploads,
// branding, backups, logs and storage pointer. Nothing here removes or resets
// the sandbox: it persists between development runs.
const child = spawn(process.execPath, ['--watch', '--env-file-if-exists=.env', 'server.js'], {
  cwd: root,
  env,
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
