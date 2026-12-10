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

// Operational diagnostics log (startup, shutdown, backups, migrations, service
// control). Separate from server-errors.log so a routine operations review is
// not mixed with stack traces, and small enough to be tailed from the admin UI.
function createRotatingEventLogger({
  logsDir,
  fileName = 'system.log',
  maxBytes = 10 * 1024 * 1024,
  now = () => new Date()
} = {}) {
  const resolvedDir = path.resolve(logsDir || path.join(__dirname, '..', 'logs'));
  const logFilePath = path.join(resolvedDir, fileName);
  const rotatedFilePath = `${logFilePath}.1`;

  function rotateIfNeeded() {
    try {
      if (!fs.existsSync(logFilePath)) return false;
      if (fs.statSync(logFilePath).size < maxBytes) return false;
      try { fs.rmSync(rotatedFilePath, { force: true }); } catch (_) {}
      fs.renameSync(logFilePath, rotatedFilePath);
      return true;
    } catch (_) {
      return false;
    }
  }

  function log(level, event, meta = null) {
    try {
      fs.mkdirSync(resolvedDir, { recursive: true });
      rotateIfNeeded();
      const safeLevel = ['info', 'warn', 'error', 'debug'].includes(String(level)) ? level : 'info';
      const metaPart = meta ? ` ${JSON.stringify(meta)}` : '';
      fs.appendFileSync(logFilePath, `[${now().toISOString()}] [PID:${process.pid}] [${safeLevel}] ${event}${metaPart}\n`, 'utf8');
      return true;
    } catch (_) {
      return false;
    }
  }

  return { logFilePath, rotatedFilePath, maxBytes, rotateIfNeeded, log };
}

// Last N bytes of a log file as text (never throws, never reads an unbounded
// file into memory).
function readLogTail(file, maxBytes = 64 * 1024) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return '';
    const start = Math.max(0, stat.size - Math.max(1024, maxBytes));
    const length = stat.size - start;
    const buffer = Buffer.alloc(length);
    const fd = fs.openSync(file, 'r');
    try { fs.readSync(fd, buffer, 0, length, start); } finally { fs.closeSync(fd); }
    const text = buffer.toString('utf8');
    return start > 0 ? text.slice(text.indexOf('\n') + 1) : text;
  } catch (_) {
    return '';
  }
}

module.exports = {
  DEFAULT_MAX_LOG_BYTES,
  serializeErrorDetails,
  createRotatingErrorLogger,
  createRotatingEventLogger,
  readLogTail
};
