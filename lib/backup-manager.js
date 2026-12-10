'use strict';
// Administrator-controlled backup system.
//
// * Manual and scheduled daily backups, to a configurable destination.
// * SQLite-consistent database capture (VACUUM INTO through db.createSnapshot),
//   never a blind copy of the live file.
// * Every artefact is verified before it is published under its final name:
//     - .db  -> PRAGMA integrity_check + schema version
//     - .zip -> manifest, entry sizes and CRC32 of every file (full-backup)
// * A SHA-256 sidecar is written next to each artefact so later tampering or
//   bit rot can be detected without restoring.
// * Retention pruning only ever deletes files this manager created, and never
//   the newest two.
// * Failures (disconnected drive, full disk, verification error) are recorded
//   and surfaced as Arabic warnings instead of failing silently.
//
// Settings and history live in app_meta so they travel with the database.

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const sqlite3 = require('sqlite3');

const CONFIG_KEY = 'backup_config';
const HISTORY_KEY = 'backup_history';
const HISTORY_LIMIT = 200;
const CONFIG_VERSION = 1;

const FULL_NAME_RE = /^medcore-full-\d{4}-\d{2}-\d{2}_\d{6}(?:-\d+)?\.zip$/;
const DB_NAME_RE = /^medcore-db-\d{4}-\d{2}-\d{2}_\d{6}(?:-\d+)?\.db$/;
const SIDECAR_RE = /^medcore-(?:full|db)-\d{4}-\d{2}-\d{2}_\d{6}(?:-\d+)?\.(?:zip|db)\.sha256$/;

const DEFAULT_CONFIG = Object.freeze({
  version: CONFIG_VERSION,
  enabled: true,
  mode: 'full',
  time: '02:00',
  retention_days: 30,
  destination: '',
  verify: true
});

function clampInt(value, min, max, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.round(num)));
}

function normalizeTime(value) {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(value || '').trim());
  if (!match) return DEFAULT_CONFIG.time;
  return `${String(Number(match[1])).padStart(2, '0')}:${match[2]}`;
}

function normalizeConfig(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    version: CONFIG_VERSION,
    enabled: source.enabled === undefined ? DEFAULT_CONFIG.enabled : Boolean(source.enabled),
    mode: source.mode === 'database' ? 'database' : 'full',
    time: normalizeTime(source.time),
    retention_days: clampInt(source.retention_days, 1, 3650, DEFAULT_CONFIG.retention_days),
    destination: typeof source.destination === 'string' ? source.destination.trim() : '',
    verify: source.verify === undefined ? DEFAULT_CONFIG.verify : Boolean(source.verify)
  };
}

function scheduledFor(date, time) {
  const [hours, minutes] = normalizeTime(time).split(':').map(Number);
  const at = new Date(date);
  at.setHours(hours, minutes, 0, 0);
  return at;
}

// The scheduled instant that is currently pending: overdue schedules stay
// "due" until a backup succeeds, instead of silently skipping the day.
function nextRunAt(config, now = new Date(), lastSuccessAt = null) {
  const cfg = normalizeConfig(config);
  if (!cfg.enabled) return null;
  const today = scheduledFor(now, cfg.time);
  if (now < today) return today.toISOString();
  const last = lastSuccessAt ? new Date(lastSuccessAt) : null;
  if (!last || Number.isNaN(last.getTime()) || last < today) return today.toISOString();
  const tomorrow = scheduledFor(new Date(now.getTime() + 24 * 3600 * 1000), cfg.time);
  return tomorrow.toISOString();
}

function isDue(config, now = new Date(), lastSuccessAt = null) {
  const cfg = normalizeConfig(config);
  if (!cfg.enabled) return false;
  const today = scheduledFor(now, cfg.time);
  if (now < today) return false;
  const last = lastSuccessAt ? new Date(lastSuccessAt) : null;
  return !last || Number.isNaN(last.getTime()) || last < today;
}

function isBackupName(name) {
  return typeof name === 'string' && (FULL_NAME_RE.test(name) || DB_NAME_RE.test(name));
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function fsyncFile(file) {
  try {
    const fd = fs.openSync(file, 'r+');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } catch (_) {
    // Windows may refuse FlushFileBuffers on some handles; the rename below
    // still publishes the file atomically.
  }
}

function openReadOnly(file) {
  return new Promise((resolve, reject) => {
    const connection = new sqlite3.Database(file, sqlite3.OPEN_READONLY, (err) => (err ? reject(err) : resolve(connection)));
  });
}

function verifyDatabaseFile(file, { expectedUserVersion = null } = {}) {
  return openReadOnly(file).then(async (connection) => {
    try {
      const integrity = await new Promise((resolve, reject) => {
        connection.get('PRAGMA integrity_check', (err, row) => (err ? reject(err) : resolve(row)));
      });
      const version = await new Promise((resolve, reject) => {
        connection.get('PRAGMA user_version', (err, row) => (err ? reject(err) : resolve(row)));
      });
      const users = await new Promise((resolve, reject) => {
        connection.get('SELECT COUNT(*) AS count FROM users', (err, row) => (err ? reject(err) : resolve(row)));
      });
      const detail = integrity ? String(Object.values(integrity)[0]) : '';
      const schemaVersion = Number(version?.user_version) || 0;
      const ok = detail.toLowerCase() === 'ok' && (expectedUserVersion === null || schemaVersion === expectedUserVersion);
      return {
        ok,
        detail: ok ? 'ok' : (expectedUserVersion !== null && schemaVersion !== expectedUserVersion
          ? `إصدار المخطط ${schemaVersion} لا يطابق المتوقع ${expectedUserVersion}`
          : detail || 'فشل فحص السلامة'),
        schema_version: schemaVersion,
        users: Number(users?.count) || 0
      };
    } finally {
      await new Promise((resolve) => connection.close(resolve));
    }
  });
}

function sidecarFor(file) {
  return `${file}.sha256`;
}

function timestamp(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function createBackupManager({
  db,
  paths,
  fullBackup,
  createDbSnapshot,
  createFullBackup,
  logger = null,
  now = () => new Date()
} = {}) {
  if (!db || typeof db.get !== 'function') throw new Error('db مطلوب');
  if (!paths || !paths.backupsDir) throw new Error('paths.backupsDir مطلوب');
  if (typeof createDbSnapshot !== 'function') throw new Error('createDbSnapshot مطلوب');
  if (fullBackup && typeof fullBackup.verifyArchive !== 'function') throw new Error('fullBackup.verifyArchive مطلوب');

  let running = null;
  let timer = null;
  let initialTimer = null;

  const log = (level, event, meta) => {
    if (logger && typeof logger.log === 'function') logger.log(level, event, meta);
  };

  async function readMeta(key, fallback) {
    try {
      const row = await db.get('SELECT value FROM app_meta WHERE key = ?', [key]);
      if (!row || typeof row.value !== 'string') return fallback;
      return JSON.parse(row.value);
    } catch (_) {
      return fallback;
    }
  }

  async function writeMeta(key, value) {
    await db.run(
      `INSERT INTO app_meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`,
      [key, JSON.stringify(value)]
    );
  }

  async function getConfig() {
    return normalizeConfig(await readMeta(CONFIG_KEY, DEFAULT_CONFIG));
  }

  async function saveConfig(patch) {
    const merged = normalizeConfig({ ...(await getConfig()), ...(patch || {}) });
    await writeMeta(CONFIG_KEY, merged);
    return merged;
  }

  function resolveDestination(config) {
    if (config.destination) return path.resolve(config.destination);
    return path.resolve(path.join(paths.backupsDir, 'managed'));
  }

  function destinationStatus(dest) {
    const platform = process.platform;
    let driveOk = true;
    if (platform === 'win32') {
      const root = path.win32.parse(dest).root;
      driveOk = Boolean(root) && !/^[\\/]{2}/.test(root) && fs.existsSync(root);
    }
    let exists = false;
    let writable = false;
    let freeBytes = null;
    let totalBytes = null;
    let error = '';
    try {
      const stat = fs.statSync(dest);
      exists = stat.isDirectory();
      if (!exists) error = 'المسار المحدد ملف وليس مجلداً.';
    } catch (err) {
      if (err.code !== 'ENOENT') error = `تعذر الوصول إلى مجلد النسخ الاحتياطية: ${err.message}`;
    }
    if (!driveOk) {
      error = 'القرص المخصص للنسخ الاحتياطية غير متصل. وصّل القرص الخارجي أو اختر مساراً آخر.';
    } else if (exists && !error) {
      try {
        const probe = path.join(dest, `.medcore-write-test-${process.pid}-${Date.now()}`);
        fs.writeFileSync(probe, 'ok', { flag: 'wx', mode: 0o600 });
        fs.rmSync(probe, { force: true });
        writable = true;
      } catch (err) {
        error = `لا توجد صلاحية كتابة في مجلد النسخ الاحتياطية (${err.code || err.message}).`;
      }
    }
    try {
      if (typeof fs.statfsSync === 'function') {
        let stat;
        try { stat = fs.statfsSync(dest); } catch (_) {
          let probe = path.resolve(dest);
          while (!fs.existsSync(probe) && path.dirname(probe) !== probe) probe = path.dirname(probe);
          stat = fs.statfsSync(probe);
        }
        const block = Number(stat.bsize) || 4096;
        freeBytes = (Number(stat.bavail ?? stat.bfree) || 0) * block;
        totalBytes = (Number(stat.blocks) || 0) * block;
      }
    } catch (_) {}
    return { path: dest, exists, writable, drive_ok: driveOk, free_bytes: freeBytes, total_bytes: totalBytes, ok: driveOk && writable, error };
  }

  async function ensureDestination(dest) {
    const status = destinationStatus(dest);
    if (!status.drive_ok) return status;
    if (!status.exists) {
      try {
        await fsp.mkdir(dest, { recursive: true, mode: 0o700 });
      } catch (err) {
        return { ...status, ok: false, error: `تعذر إنشاء مجلد النسخ الاحتياطية: ${err.message}` };
      }
      return destinationStatus(dest);
    }
    return status;
  }

  async function getHistory() {
    const history = await readMeta(HISTORY_KEY, []);
    return Array.isArray(history) ? history : [];
  }

  async function appendHistory(entry) {
    const history = await getHistory();
    const next = [entry, ...history].slice(0, HISTORY_LIMIT);
    try {
      await writeMeta(HISTORY_KEY, next);
    } catch (err) {
      log('error', 'backup.history-write-failed', { message: err.message });
    }
    return next;
  }

  function lastBy(history, predicate) {
    return history.find(predicate) || null;
  }

  function listBackupFiles(dest) {
    let entries = [];
    try {
      entries = fs.readdirSync(dest, { withFileTypes: true });
    } catch (_) {
      return [];
    }
    const files = [];
    for (const entry of entries) {
      if (!entry.isFile() || !isBackupName(entry.name)) continue;
      const full = path.join(dest, entry.name);
      let stat;
      try { stat = fs.statSync(full); } catch (_) { continue; }
      files.push({
        file: entry.name,
        kind: FULL_NAME_RE.test(entry.name) ? 'full' : 'database',
        bytes: stat.size,
        created_at: stat.mtime.toISOString(),
        restorable: FULL_NAME_RE.test(entry.name),
        has_sidecar: fs.existsSync(sidecarFor(full))
      });
    }
    return files.sort((a, b) => b.created_at.localeCompare(a.created_at));
  }

  async function prune(dest, retentionDays) {
    const cutoff = now().getTime() - retentionDays * 86400 * 1000;
    const files = listBackupFiles(dest);
    const removed = [];
    // Always keep the two newest archives regardless of age.
    for (const item of files.slice(2)) {
      if (Date.parse(item.created_at) >= cutoff) continue;
      try {
        fs.rmSync(path.join(dest, item.file), { force: true });
        fs.rmSync(sidecarFor(path.join(dest, item.file)), { force: true });
        removed.push(item.file);
      } catch (err) {
        log('warn', 'backup.prune-failed', { file: item.file, message: err.message });
      }
    }
    return removed;
  }

  async function uniqueTarget(dest, baseName) {
    let candidate = path.join(dest, baseName);
    if (!fs.existsSync(candidate)) return candidate;
    const stem = baseName.replace(/\.(zip|db)$/, '');
    const ext = path.extname(baseName);
    for (let i = 1; i < 1000; i += 1) {
      candidate = path.join(dest, `${stem}-${i}${ext}`);
      if (!fs.existsSync(candidate)) return candidate;
    }
    throw new Error('تعذر اختيار اسم فريد للنسخة الاحتياطية.');
  }

  async function execute({ trigger = 'manual', kind = null, req = null } = {}) {
    const config = await getConfig();
    const chosenKind = kind === 'database' || kind === 'full' ? kind : config.mode;
    const dest = resolveDestination(config);
    const startedAt = now();
    const historyBefore = await getHistory();
    const previousSuccess = lastBy(historyBefore, (entry) => entry.status === 'success');
    const fail = async (message, code) => {
      const entry = {
        id: `${startedAt.getTime()}-${crypto.randomBytes(4).toString('hex')}`,
        status: 'failed',
        kind: chosenKind,
        trigger,
        file: '',
        bytes: 0,
        created_at: startedAt.toISOString(),
        duration_ms: Date.now() - startedAt.getTime(),
        destination: dest,
        error: message,
        code: code || ''
      };
      await appendHistory(entry);
      log('error', 'backup.failed', { message, code, trigger, kind: chosenKind });
      throw Object.assign(new Error(message), { status: code === 'DESTINATION_UNAVAILABLE' ? 409 : 500 });
    };

    const destStatus = await ensureDestination(dest);
    if (!destStatus.ok) {
      await fail(`${destStatus.error || 'مجلد النسخ الاحتياطية غير متاح.'} لم يتم إنشاء أي نسخة احتياطية.`, 'DESTINATION_UNAVAILABLE');
    }

    const stamp = timestamp(startedAt);
    const baseName = chosenKind === 'full' ? `medcore-full-${stamp}.zip` : `medcore-db-${stamp}.db`;
    const finalPath = await uniqueTarget(dest, baseName);
    const tempPath = path.join(dest, `.${path.basename(finalPath)}.${process.pid}.tmp`);
    let verified = false;
    let detail = '';

    try {
      if (chosenKind === 'full') {
        if (typeof createFullBackup !== 'function') throw new Error('إنشاء النسخة الشاملة غير متاح على هذا الخادم.');
        await createFullBackup(tempPath, { req });
        if (config.verify) {
          const report = await fullBackup.verifyArchive(tempPath);
          if (!report.ok) throw new Error(report.error || 'النسخة الشاملة لم تجتز التحقق.');
          verified = true;
          detail = report.detail || '';
        }
      } else {
        await createDbSnapshot(tempPath);
        const live = await db.get('PRAGMA user_version').catch(() => null);
        if (config.verify) {
          const report = await verifyDatabaseFile(tempPath, { expectedUserVersion: live ? Number(live.user_version) : null });
          if (!report.ok) throw new Error(report.detail || 'النسخة الاحتياطية لقاعدة البيانات لم تجتز فحص السلامة.');
          verified = true;
          detail = report.detail;
        }
      }
      fsyncFile(tempPath);
      const hash = await sha256File(tempPath);
      fs.renameSync(tempPath, finalPath);
      await fsp.writeFile(sidecarFor(finalPath), `${hash}  ${path.basename(finalPath)}\n`, { mode: 0o600 });
      const stat = fs.statSync(finalPath);
      const entry = {
        id: `${startedAt.getTime()}-${crypto.randomBytes(4).toString('hex')}`,
        status: 'success',
        kind: chosenKind,
        trigger,
        file: path.basename(finalPath),
        bytes: stat.size,
        sha256: hash,
        verified,
        detail,
        created_at: new Date().toISOString(),
        duration_ms: Date.now() - startedAt.getTime(),
        destination: dest
      };
      await appendHistory(entry);
      const pruned = await prune(dest, config.retention_days);
      log('info', 'backup.succeeded', { file: entry.file, bytes: entry.bytes, verified, trigger, kind: chosenKind, pruned });
      return { ...entry, pruned, destination_status: destStatus };
    } catch (err) {
      try { fs.rmSync(tempPath, { force: true }); } catch (_) {}
      try { fs.rmSync(finalPath, { force: true }); } catch (_) {}
      const message = err.status ? err.message : `تعذر إنشاء النسخة الاحتياطية: ${err.message}`;
      const entry = {
        id: `${startedAt.getTime()}-${crypto.randomBytes(4).toString('hex')}`,
        status: 'failed',
        kind: chosenKind,
        trigger,
        file: '',
        bytes: 0,
        created_at: new Date().toISOString(),
        duration_ms: Date.now() - startedAt.getTime(),
        destination: dest,
        error: message,
        code: err.code || 'BACKUP_FAILED',
        previous_success: previousSuccess ? previousSuccess.created_at : null
      };
      await appendHistory(entry);
      log('error', 'backup.failed', { message, trigger, kind: chosenKind });
      throw Object.assign(new Error(message), { status: err.status || 500 });
    }
  }

  async function run(options = {}) {
    if (running) return running;
    running = (async () => {
      try {
        return await execute(options);
      } finally {
        running = null;
      }
    })();
    return running;
  }

  async function verifyBackup(name) {
    if (!isBackupName(name)) throw Object.assign(new Error('اسم ملف النسخة الاحتياطية غير صالح.'), { status: 400 });
    const config = await getConfig();
    const dest = resolveDestination(config);
    const full = path.join(dest, name);
    if (!fs.existsSync(full)) throw Object.assign(new Error('ملف النسخة الاحتياطية غير موجود في المجلد الحالي.'), { status: 404 });
    const sidecar = sidecarFor(full);
    let sidecarOk = null;
    if (fs.existsSync(sidecar)) {
      try {
        const expected = String(fs.readFileSync(sidecar, 'utf8')).trim().split(/\s+/)[0];
        const actual = await sha256File(full);
        sidecarOk = Boolean(expected) && expected === actual;
      } catch (_) {
        sidecarOk = false;
      }
    }
    if (sidecarOk === false) {
      return { ok: false, file: name, sidecar_ok: false, error: 'بصمة الملف لا تطابق السجل (قد يكون الملف تالفاً أو تم تعديله).' };
    }
    let report;
    if (FULL_NAME_RE.test(name)) {
      report = await fullBackup.verifyArchive(full);
    } else {
      const live = await db.get('PRAGMA user_version').catch(() => null);
      const dbReport = await verifyDatabaseFile(full, { expectedUserVersion: live ? Number(live.user_version) : null });
      report = { ok: dbReport.ok, error: dbReport.ok ? '' : dbReport.detail, detail: dbReport.detail, schema_version: dbReport.schema_version };
    }
    return { ...report, file: name, bytes: fs.statSync(full).size, sidecar_ok: sidecarOk, checked_at: new Date().toISOString() };
  }

  async function restoreTargetPath(name) {
    if (!FULL_NAME_RE.test(String(name || ''))) {
      throw Object.assign(new Error('الاستعادة متاحة فقط لنسخة شاملة بصيغة ZIP تحتوي قاعدة البيانات والمرفقات.'), { status: 400 });
    }
    const config = await getConfig();
    const dest = resolveDestination(config);
    const full = path.join(dest, path.basename(name));
    if (!fs.existsSync(full)) throw Object.assign(new Error('ملف النسخة الاحتياطية غير موجود.'), { status: 404 });
    return full;
  }

  async function getStatus() {
    const config = await getConfig();
    const dest = resolveDestination(config);
    const history = await getHistory();
    const files = listBackupFiles(dest);
    const lastSuccess = lastBy(history, (entry) => entry.status === 'success');
    const lastFailure = lastBy(history, (entry) => entry.status === 'failed');
    const destStatus = destinationStatus(dest);
    const next = nextRunAt(config, now(), lastSuccess ? lastSuccess.created_at : null);
    const due = isDue(config, now(), lastSuccess ? lastSuccess.created_at : null);
    const warnings = [];
    if (!destStatus.ok) warnings.push(`تحذير: وجهة النسخ الاحتياطية غير متاحة حالياً — ${destStatus.error || 'تحقق من توصيل القرص الخارجي.'} لن يتم إنشاء نسخة احتياطية حتى تعود الوجهة للعمل.`);
    if (lastFailure && (!lastSuccess || lastFailure.created_at > lastSuccess.created_at)) {
      warnings.push(`آخر محاولة نسخ احتياطي فشلت في ${lastFailure.created_at}: ${lastFailure.error || 'خطأ غير معروف'}`);
    }
    const newestSuccess = lastSuccess ? Date.parse(lastSuccess.created_at) : 0;
    if (config.enabled && newestSuccess && Date.now() - newestSuccess > 48 * 3600 * 1000) {
      warnings.push('مرت أكثر من 48 ساعة دون نسخة احتياطية ناجحة. راجع الوجهة أو نفّذ نسخة يدوية الآن.');
    }
    if (config.enabled && !newestSuccess) warnings.push('لا توجد نسخة احتياطية ناجحة مسجلة بعد. نفّذ نسخة احتياطية الآن.');
    if (destStatus.free_bytes !== null && destStatus.free_bytes < 1024 ** 3) {
      warnings.push('المساحة الحرة في وجهة النسخ الاحتياطية أقل من 1 جيجابايت.');
    }
    if (due && config.enabled) warnings.push('موعد النسخة الاحتياطية اليومية قد حان ولم تُنفَّذ بعد.');
    return {
      config,
      destination: dest,
      destination_status: destStatus,
      last_success: lastSuccess,
      last_failure: lastFailure,
      last_successful_backup: lastSuccess ? lastSuccess.created_at : null,
      next_scheduled_backup: next,
      due,
      running: Boolean(running),
      backups: files.slice(0, 20),
      history: history.slice(0, 20),
      warnings
    };
  }

  async function checkDue() {
    const config = await getConfig();
    const history = await getHistory();
    const lastSuccess = lastBy(history, (entry) => entry.status === 'success');
    if (!isDue(config, now(), lastSuccess ? lastSuccess.created_at : null)) return { ran: false };
    try {
      const result = await run({ trigger: 'scheduled', kind: config.mode });
      return { ran: true, ok: true, result };
    } catch (err) {
      return { ran: true, ok: false, error: err.message };
    }
  }

  function start() {
    if (timer) return;
    // Check five minutes after startup (never block boot), then every 5 minutes.
    initialTimer = setTimeout(() => {
      initialTimer = null;
      checkDue().catch((err) => log('warn', 'backup.scheduler-error', { message: err.message }));
    }, 60 * 1000);
    if (initialTimer.unref) initialTimer.unref();
    timer = setInterval(() => {
      checkDue().catch((err) => log('warn', 'backup.scheduler-error', { message: err.message }));
    }, 5 * 60 * 1000);
    if (timer.unref) timer.unref();
  }

  function stop() {
    if (timer) { clearInterval(timer); timer = null; }
    if (initialTimer) { clearTimeout(initialTimer); initialTimer = null; }
  }

  return {
    getConfig,
    saveConfig,
    getStatus,
    run,
    verifyBackup,
    restoreTargetPath,
    listBackupFiles,
    checkDue,
    start,
    stop,
    resolveDestination,
    destinationStatus,
    isRunning: () => Boolean(running)
  };
}

module.exports = {
  createBackupManager,
  normalizeConfig,
  isDue,
  nextRunAt,
  isBackupName,
  verifyDatabaseFile,
  sha256File,
  DEFAULT_CONFIG,
  FULL_NAME_RE,
  DB_NAME_RE,
  SIDECAR_RE
};
