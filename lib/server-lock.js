'use strict';
// Duplicate-instance protection.
//
// The HTTP probe in server.js closes the race after a port is bound; this lock
// file closes the window before listening (two service restarts, a scheduled
// task plus a desktop shortcut). A stale lock (crashed process, recycled PID)
// is detected and taken over automatically so an unexpected shutdown never
// leaves the centre unable to start.

const fs = require('fs');
const path = require('path');

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function readLock(lockPath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      pid: Number(parsed.pid) || 0,
      port: Number(parsed.port) || 0,
      started_at: typeof parsed.started_at === 'string' ? parsed.started_at : '',
      host: typeof parsed.host === 'string' ? parsed.host : ''
    };
  } catch (_) {
    return null;
  }
}

// Atomic exclusive creation (O_EXCL). Two processes racing for an absent lock
// can never both win: the kernel lets exactly one open() succeed.
function createLockExclusive(lockPath, record) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  let fd;
  try {
    fd = fs.openSync(lockPath, 'wx', 0o600);
  } catch (err) {
    if (err.code === 'EEXIST') return false;
    throw err;
  }
  try {
    fs.writeSync(fd, JSON.stringify(record));
    try { fs.fsyncSync(fd); } catch (_) {}
  } finally {
    fs.closeSync(fd);
  }
  return true;
}

function removeLockIfOwned(lockPath, pid) {
  const current = readLock(lockPath);
  if (current && current.pid !== pid) return false;
  try {
    fs.rmSync(lockPath, { force: true });
    return true;
  } catch (_) {
    return false;
  }
}

function acquireServerLock({
  lockPath,
  port = 0,
  host = '0.0.0.0',
  logger = null,
  now = () => new Date(),
  // Only set after the caller verified that the recorded PID is alive but no
  // MedCore server answers on its port (a recycled PID, e.g. after a reboot).
  assumeStale = false
} = {}) {
  if (!lockPath) throw new Error('lockPath مطلوب');
  const log = (level, event, meta) => {
    if (logger && typeof logger.log === 'function') logger.log(level, event, meta);
  };
  const record = { pid: process.pid, port, host, started_at: now().toISOString() };
  let existing = readLock(lockPath);
  let created = false;
  for (let attempt = 0; attempt < 3 && !created; attempt += 1) {
    if (existing && existing.pid !== process.pid && isProcessAlive(existing.pid) && !assumeStale) {
      const error = new Error(
        `يوجد خادم MedCore آخر يعمل بالفعل (PID ${existing.pid}${existing.port ? `، المنفذ ${existing.port}` : ''}). ` +
        'أغلق النسخة الأخرى أو أوقف خدمة MedCoreService ثم أعد المحاولة.'
      );
      error.code = 'INSTANCE_RUNNING';
      error.existing = existing;
      throw error;
    }
    created = createLockExclusive(lockPath, record);
    if (!created) {
      // Another process won the race (or a stale file is still there).
      existing = readLock(lockPath);
      if (existing && existing.pid !== process.pid && isProcessAlive(existing.pid) && !assumeStale) {
        const error = new Error(
          `يوجد خادم MedCore آخر يعمل بالفعل (PID ${existing.pid}${existing.port ? `، المنفذ ${existing.port}` : ''}). ` +
          'أغلق النسخة الأخرى أو أوقف خدمة MedCoreService ثم أعد المحاولة.'
        );
        error.code = 'INSTANCE_RUNNING';
        error.existing = existing;
        throw error;
      }
      try { fs.rmSync(lockPath, { force: true }); } catch (_) {}
    }
  }
  if (!created) throw new Error('تعذر إنشاء ملف قفل الخادم. تحقق من صلاحيات مجلد السجلات.');
  if (existing) log('warn', 'server.lock.stale', { pid: existing.pid, port: existing.port, assume_stale: assumeStale });
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    try { removeLockIfOwned(lockPath, process.pid); } catch (_) {}
  };
  return {
    acquired: true,
    lockPath,
    record,
    stale_takeover: Boolean(existing),
    release
  };
}

module.exports = {
  acquireServerLock,
  isProcessAlive,
  readLock,
  removeLockIfOwned
};
