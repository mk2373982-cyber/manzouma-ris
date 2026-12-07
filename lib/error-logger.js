'use strict';

const fs = require('fs');
const path = require('path');

const DEFAULT_MAX_LOG_BYTES = 5 * 1024 * 1024; // 5 MB

function serializeErrorDetails(err) {
  if (!err) return 'Unknown error';
  if (err instanceof Error) {
    return err.stack || `${err.name}: ${err.message}`;
  }
  if (typeof err === 'object') {
    try {
      return JSON.stringify(err);
    } catch (_) {
      return String(err);
    }
  }
  return String(err);
}

function createRotatingErrorLogger({
  logsDir,
  fileName = 'server-errors.log',
  maxBytes = DEFAULT_MAX_LOG_BYTES
} = {}) {
  const resolvedDir = path.resolve(logsDir || path.join(__dirname, '..', 'logs'));
  const logFilePath = path.join(resolvedDir, fileName);
  const rotatedFilePath = `${logFilePath}.1`;

  function rotateIfNeeded() {
    try {
      if (!fs.existsSync(logFilePath)) return false;
      const stat = fs.statSync(logFilePath);
      if (stat.size < maxBytes) return false;
      try { fs.rmSync(rotatedFilePath, { force: true }); } catch (_) {}
      fs.renameSync(logFilePath, rotatedFilePath);
      return true;
    } catch (_) {
      return false;
    }
  }

  function logServerError(context, err, extra = null) {
    try {
      fs.mkdirSync(resolvedDir, { recursive: true });
      rotateIfNeeded();
      const timestamp = new Date().toISOString();
      const extraPart = extra ? ` | meta=${JSON.stringify(extra)}` : '';
      const entry = `[${timestamp}] [PID:${process.pid}] [${context}]${extraPart}\n${serializeErrorDetails(err)}\n${'-'.repeat(72)}\n`;
      fs.appendFileSync(logFilePath, entry, 'utf8');
      return true;
    } catch (_) {
      return false;
    }
  }

  return {
    logsDir: resolvedDir,
    logFilePath,
    rotatedFilePath,
    maxBytes,
    rotateIfNeeded,
    logServerError
  };
}

module.exports = {
  DEFAULT_MAX_LOG_BYTES,
  serializeErrorDetails,
  createRotatingErrorLogger
};
