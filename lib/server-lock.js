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

// Atomic exclusive creation WITH content.
//
// Creating the file and writing the JSON in two steps leaves a window where a
// competitor reads an empty file, concludes "stale lock", deletes it and both
// processes end up owning the lock. The payload is therefore written to a
// private temp file first and published with link(2)/linkSync, which is atomic
// and fails with EEXIST exactly like an exclusive create — and unlike rename it
// can never replace an existing lock.
function writeLockRecordExclusive(lockPath, payload) {
  const dir = path.dirname(lockPath);
  const tmp = path.join(dir, `.${path.basename(lockPath)}.${process.pid}.${Date.now()}.tmp`);
  fs.writeFileSync(tmp, payload, { mode: 0o600, flag: 'wx' });
  try {
    fs.linkSync(tmp, lockPath);
    return true;
  } catch (err) {
    if (err.code === 'EEXIST') return false;
    if (!['EPERM', 'ENOSYS', 'EOPNOTSUPP', 'ENOTSUP'].includes(err.code)) throw err;
  } finally {
    try { fs.rmSync(tmp, { force: true }); } catch (_) {}
  }
  // Filesystems without hard links (some network/FAT volumes): fall back to an
  // exclusive create. The temp-file write above already proved the payload can
  // be written, so the exposed window is a single open()+write().
  let fd;
  try {
    fd = fs.openSync(lockPath, 'wx', 0o600);
  } catch (err) {
    if (err.code === 'EEXIST') return false;
    throw err;
  }
  try {
    fs.writeSync(fd, payload);
    try { fs.fsyncSync(fd); } catch (_) {}
  } finally {
    fs.closeSync(fd);
  }
  return true;
}

function createLockExclusive(lockPath, record) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  return writeLockRecordExclusive(lockPath, JSON.stringify(record));
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch (_) {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* spin: only used on exotic runtimes */ }
  }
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
  const instanceRunning = (owner) => {
    const error = new Error(
      `يوجد خادم MedCore آخر يعمل بالفعل (PID ${owner.pid}${owner.port ? `، المنفذ ${owner.port}` : ''}). ` +
      'أغلق النسخة الأخرى أو أوقف خدمة MedCoreService ثم أعد المحاولة.'
    );
    error.code = 'INSTANCE_RUNNING';
    error.existing = owner;
    return error;
  };
  const unreadableLock = () => {
    const error = new Error(
      'ملف قفل الخادم موجود لكنه غير مقروء، لذلك لن يُعتبر قديماً تلقائياً. ' +
      'تأكد من عدم وجود نسخة أخرى تعمل، ثم احذف الملف يدوياً وأعد التشغيل: ' + lockPath
    );
    error.code = 'INSTANCE_RUNNING';
    error.existing = null;
    return error;
  };
  let existing = readLock(lockPath);
  let created = false;
  let tookOver = false;
  for (let attempt = 0; attempt < 5 && !created; attempt += 1) {
    if (existing && existing.pid !== process.pid && isProcessAlive(existing.pid) && !assumeStale) {
      throw instanceRunning(existing);
    }
    created = createLockExclusive(lockPath, record);
    if (!created) {
      // Another process won the race (or a stale file is still there).
      existing = readLock(lockPath);
      if (existing && existing.pid !== process.pid && isProcessAlive(existing.pid) && !assumeStale) {
        throw instanceRunning(existing);
      }
      if (!existing) {
        // The file exists but holds no parsable record. Give a writer that is
        // still filling it in a moment to finish (filesystems without hard
        // links publish the lock with open() + write()), and only remove it
        // once it has stayed unreadable for long enough that no live writer
        // could still own it.
        let size = 0;
        for (let wait = 0; wait < 3 && !existing; wait += 1) {
          sleepSync(500);
          existing = readLock(lockPath);
          try { size = fs.statSync(lockPath).size; } catch (_) { size = 0; }
        }
        if (existing) continue;
        if (size === 0) {
          // An empty lock file is a writer that has created the file but has not
          // published its record yet (filesystems without hard links). It cannot
          // be an abandoned record: every released/crashed lock still holds its
          // JSON. Refuse instead of stealing the lock from a live process.
          throw unreadableLock();
        }
        // Non-empty but unparsable: a truncated record from a crash. Never let a
        // corrupt file keep the medical centre offline.
        try { fs.rmSync(lockPath, { force: true }); } catch (_) {}
        tookOver = true;
        existing = null;
        continue;
      }
      // A parsable record whose owner is gone (crash, reboot): take it over.
      try { fs.rmSync(lockPath, { force: true }); } catch (_) {}
      tookOver = true;
      existing = null;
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
    stale_takeover: tookOver || Boolean(existing),
    release
  };
}

module.exports = {
  acquireServerLock,
  isProcessAlive,
  readLock,
  removeLockIfOwned
};
