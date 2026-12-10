'use strict';
// Safe, recoverable relocation of the medical data root.
//
// The live data root is never modified or deleted by a migration. A verified
// copy is staged inside the destination, moved into place, and only then the
// pointer file is switched. Every step writes a journal next to the pointer, so
// an interruption at any point is recoverable by the next startup:
//
//   copying -> copied -> moving -> switched
//
// * failure before "switched": the destination copy is removed, the source is
//   untouched and still active;
// * failure after "switched": the pointer already names the destination, whose
//   data was verified before the switch; if it disappears, recovery points the
//   server back to the source.
//
// SQLite is never copied file-by-file while live: the database is snapshotted
// with VACUUM INTO (a consistent snapshot) and checked with PRAGMA integrity_check.

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const { pipeline } = require('stream/promises');
const { Transform } = require('stream');
const sqlite3 = require('sqlite3');
const storageConfig = require('./storage-config');

const MIN_HEADROOM_BYTES = 256 * 1024 * 1024;
const SPACE_FACTOR = 1.15;
const DATA_ITEMS = ['data', 'uploads', 'branding'];
const STAGING_PREFIX = '.medcore-staging-';

function isSubPath(parent, candidate) {
  const rel = path.relative(path.resolve(parent), path.resolve(candidate));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function overlaps(a, b) {
  return isSubPath(a, b) || isSubPath(b, a);
}

function diskSpace(target) {
  try {
    if (typeof fs.statfsSync !== 'function') return null;
    let stat;
    try {
      stat = fs.statfsSync(target);
    } catch (_) {
      // Target may not exist yet: measure the closest existing parent.
      let probe = path.resolve(target);
      while (!fs.existsSync(probe) && path.dirname(probe) !== probe) probe = path.dirname(probe);
      stat = fs.statfsSync(probe);
    }
    const blockSize = Number(stat.bsize) || 4096;
    const free = (Number(stat.bavail ?? stat.bfree) || 0) * blockSize;
    const total = (Number(stat.blocks) || 0) * blockSize;
    return { free_bytes: free, total_bytes: total };
  } catch (_) {
    return null;
  }
}

function directoryBytes(target) {
  let total = 0;
  let deepestError = null;
  const walk = (current) => {
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch (err) {
      deepestError = err;
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        try { total += fs.statSync(full).size; } catch (_) {}
      }
    }
  };
  walk(target);
  return { bytes: total, error: deepestError };
}

function isUncPath(raw) {
  return /^[\\/]{2}[^\\/]/.test(raw);
}

function defaultDriveAvailable(rawPath, platform = process.platform) {
  if (platform !== 'win32') return true;
  const root = path.win32.parse(rawPath).root;
  if (!root || /^[\\/]{2}/.test(root)) return false;
  return fs.existsSync(root);
}

async function writeTestFile(dir) {
  const probe = path.join(dir, `.medcore-write-test-${process.pid}-${Date.now()}`);
  await fsp.writeFile(probe, 'ok', { flag: 'wx', mode: 0o600 });
  await fsp.rm(probe, { force: true });
}

async function sha256File(file) {
  const hash = crypto.createHash('sha256');
  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(file);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', resolve);
  });
  return hash.digest('hex');
}

async function copyTreeVerified(src, dst) {
  const stat = await fsp.lstat(src);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`مسار غير آمن: ${src}`);
  await fsp.mkdir(dst, { recursive: true, mode: 0o700 });
  let files = 0;
  let bytes = 0;
  return (async function walk(from, to) {
    for (const entry of await fsp.readdir(from, { withFileTypes: true })) {
      const source = path.join(from, entry.name);
      const target = path.join(to, entry.name);
      if (entry.isDirectory()) {
        await fsp.mkdir(target, { recursive: true, mode: 0o700 });
        await walk(source, target);
      } else if (entry.isFile()) {
        // Hash the source while it is written, then re-hash the copy: a short
        // write or a silently dropped chunk aborts the migration.
        const sourceHash = crypto.createHash('sha256');
        const hasher = new Transform({
          transform(chunk, _encoding, callback) {
            sourceHash.update(chunk);
            callback(null, chunk);
          }
        });
        await pipeline(fs.createReadStream(source), hasher, fs.createWriteStream(target, { flags: 'wx', mode: 0o600 }));
        const expected = sourceHash.digest('hex');
        const actual = await sha256File(target);
        if (expected !== actual) throw new Error(`فشل التحقق من نسخة الملف: ${entry.name}`);
        await fsp.chmod(target, 0o600).catch(() => {});
        const size = (await fsp.stat(target)).size;
        files += 1;
        bytes += size;
      } else {
        throw new Error(`نوع ملف غير مدعوم أثناء نقل البيانات: ${entry.name}`);
      }
    }
    return { files, bytes };
  })(src, dst);
}

function openReadOnly(file) {
  return new Promise((resolve, reject) => {
    const connection = new sqlite3.Database(file, sqlite3.OPEN_READONLY, (err) => (err ? reject(err) : resolve(connection)));
  });
}

async function integrityCheck(file) {
  const connection = await openReadOnly(file);
  try {
    const check = await new Promise((resolve, reject) => {
      connection.get('PRAGMA integrity_check', (err, row) => (err ? reject(err) : resolve(row)));
    });
    const version = await new Promise((resolve, reject) => {
      connection.get('PRAGMA user_version', (err, row) => (err ? reject(err) : resolve(row)));
    });
    const first = check ? Object.values(check)[0] : '';
    return { ok: String(first).toLowerCase() === 'ok', detail: String(first), user_version: Number(version?.user_version) || 0 };
  } finally {
    await new Promise((resolve) => connection.close(resolve));
  }
}

function createStorageManager({
  currentPaths,
  configPath = storageConfig.resolveStorageConfigPath(),
  appRoot = storageConfig.APP_ROOT,
  platform = process.platform,
  createDbSnapshot = null,
  logger = null,
  now = () => new Date()
} = {}) {
  if (!currentPaths || !currentPaths.dataRoot) throw new Error('currentPaths.dataRoot مطلوب');
  let inProgress = null;

  const log = (level, event, meta) => {
    if (logger && typeof logger.log === 'function') logger.log(level, event, meta);
  };

  function resolveTarget(raw) {
    const text = String(raw || '').trim().replace(/^"|"$/g, '');
    if (!text) return { error: 'أدخل مسار مجلد البيانات أولاً.' };
    if (text.includes('\u0000')) return { error: 'المسار يحتوي رموزاً غير صالحة.' };
    if (isUncPath(text)) {
      return { error: 'لا يمكن وضع قاعدة بيانات MedCore على مسار شبكة (\\\\server\\share). استخدم قرصاً داخلياً أو قرصاً خارجياً متصلاً مباشرة.' };
    }
    if (!path.isAbsolute(text)) return { error: 'يجب أن يكون المسار مطلقاً، مثال: D:\\MK-MedCore-Data' };
    const target = path.resolve(text);
    if (overlaps(target, appRoot)) {
      return { error: 'لا يجوز وضع بيانات المرضى داخل مجلد التطبيق نفسه. اختر قرصاً أو مجلداً منفصلاً، مثال: D:\\MK-MedCore-Data' };
    }
    if (overlaps(target, currentPaths.dataRoot)) {
      return { error: 'المسار الجديد متداخل مع مسار البيانات الحالي. اختر مساراً مستقلاً تماماً.' };
    }
    if (!defaultDriveAvailable(target, platform)) {
      return { error: 'القرص المحدد غير متصل بالجهاز. وصّل القرص أو اختر مساراً آخر.' };
    }
    return { target };
  }

  async function inspect(raw) {
    const resolved = resolveTarget(raw);
    if (resolved.error) {
      return { ok: false, errors: [resolved.error], warnings: [], target: '', current_data_dir: currentPaths.dataRoot };
    }
    const target = resolved.target;
    const errors = [];
    const warnings = [];
    let exists = false;
    let entries = [];
    try {
      const stat = await fsp.stat(target);
      exists = true;
      if (!stat.isDirectory()) errors.push('المسار المحدد ملف وليس مجلداً.');
      else entries = await fsp.readdir(target);
    } catch (err) {
      if (err.code !== 'ENOENT') errors.push(`تعذر الوصول إلى المسار: ${err.message}`);
    }
    if (exists && entries.length) {
      const foreign = entries.filter((name) => !name.startsWith(STAGING_PREFIX) && name !== storageConfig.DATA_ROOT_MARKER);
      if (foreign.length) {
        errors.push('المجلد المحدد غير فارغ. استخدم مجلداً مخصصاً لبيانات MedCore حتى لا تختلط ملفات أخرى ببيانات المرضى.');
      }
    }
    const existingDb = path.join(target, 'data', 'radiology.db');
    if (fs.existsSync(existingDb)) {
      errors.push('المجلد يحتوي بالفعل قاعدة بيانات MedCore. لا يمكن استخدامه كهدف للنقل لتجنب الكتابة فوق بيانات موجودة.');
    }
    // Permission probe: create the folder (or the closest parent) and write.
    try {
      await fsp.mkdir(target, { recursive: true, mode: 0o700 });
      await writeTestFile(target);
    } catch (err) {
      errors.push(`لا توجد صلاحية كتابة في المسار المحدد (${err.code || err.message}). شغّل الخادم بحساب مسؤول أو اختر مساراً قابلاً للكتابة.`);
    }
    const currentDb = currentPaths.dbPath;
    let required = 0;
    for (const item of [currentDb, currentPaths.uploadsDir, currentPaths.brandingDir]) {
      if (!item) continue;
      try {
        const stat = await fsp.stat(item);
        if (stat.isDirectory()) required += directoryBytes(item).bytes;
        else if (stat.isFile()) required += stat.size;
      } catch (_) {}
    }
    required = Math.ceil(required * SPACE_FACTOR + MIN_HEADROOM_BYTES);
    const space = diskSpace(target);
    if (space) {
      if (space.free_bytes < required) {
        errors.push(`المساحة الحرة غير كافية: المتاح ${(space.free_bytes / 1024 ** 3).toFixed(2)} جيجابايت والمطلوب ${(required / 1024 ** 3).toFixed(2)} جيجابايت (يشمل هامش أمان).`);
      } else if (space.free_bytes < required * 1.5) {
        warnings.push('المساحة الحرة قريبة من الحد المطلوب؛ يُفضّل توفير مساحة إضافية قبل النقل.');
      }
    }
    if (currentPaths.dataRoot === appRoot) {
      warnings.push('البيانات حالياً داخل مجلد التطبيق؛ النقل إلى قرص مخصص يحمي البيانات أثناء الترقيات.');
    }
    return {
      ok: errors.length === 0,
      target,
      exists,
      errors,
      warnings,
      required_bytes: required,
      free_bytes: space ? space.free_bytes : null,
      total_bytes: space ? space.total_bytes : null,
      current_data_dir: currentPaths.dataRoot
    };
  }

  async function snapshotDatabase(destination) {
    if (typeof createDbSnapshot === 'function') {
      await createDbSnapshot(destination);
      return;
    }
    // Default: consistent snapshot straight from SQLite (safe while running).
    await new Promise((resolve, reject) => {
      const connection = new sqlite3.Database(currentPaths.dbPath, sqlite3.OPEN_READONLY, (err) => (err ? reject(err) : resolve(connection)));
    }).then((connection) => new Promise((resolve, reject) => {
      connection.run('VACUUM INTO ?', [destination], (err) => {
        connection.close(() => (err ? reject(err) : resolve()));
      });
    }));
  }

  function readJournal() {
    return storageConfig.readMigrationJournal(configPath);
  }

  async function cleanupStaging(target) {
    if (!target) return;
    let entries = [];
    try { entries = await fsp.readdir(target); } catch (_) { return; }
    for (const name of entries) {
      if (!name.startsWith(STAGING_PREFIX)) continue;
      await fsp.rm(path.join(target, name), { recursive: true, force: true }).catch(() => {});
    }
  }

  // Startup recovery. Runs before the database is opened, so a half-finished
  // migration can never be mistaken for "no data".
  async function recover() {
    const journal = readJournal();
    if (!journal) return { recovered: false };
    const saved = storageConfig.readStorageConfig(configPath);
    const activeDir = saved.config ? saved.config.data_dir : '';
    try {
      // The pointer commits the migration. If it already names the target (the
      // process died between writing the pointer and clearing the journal), the
      // target is authoritative and must never be cleaned up.
      const targetDb = journal.target ? path.join(path.resolve(journal.target), 'data', 'radiology.db') : '';
      if (activeDir && journal.target && path.resolve(activeDir) === path.resolve(journal.target) &&
          targetDb && fs.existsSync(targetDb)) {
        storageConfig.clearMigrationJournal(configPath);
        log('info', 'storage.migration.recovery-committed', { journal, activeDir });
        return { recovered: true, action: 'committed', dataDir: path.resolve(activeDir) };
      }
      if (journal.phase === 'switched') {
        const targetDb = path.join(path.resolve(journal.target), 'data', 'radiology.db');
        if (!fs.existsSync(targetDb) && journal.source && fs.existsSync(path.join(path.resolve(journal.source), 'data', 'radiology.db'))) {
          storageConfig.writeStorageConfig(configPath, {
            dataDir: journal.source,
            previousDataDir: journal.target,
            migrationId: journal.id || '',
            now: now()
          });
          log('warn', 'storage.migration.rolled-back', { journal, activeDir });
          await cleanupStaging(path.resolve(journal.target));
          storageConfig.clearMigrationJournal(configPath);
          return { recovered: true, action: 'rolled-back', dataDir: path.resolve(journal.source) };
        }
        await cleanupStaging(path.resolve(journal.target));
        storageConfig.clearMigrationJournal(configPath);
        return { recovered: true, action: 'completed' };
      }
      // Not yet switched: the source is still authoritative. Remove only the
      // exact items the journal says were moved into a previously empty target.
      const target = path.resolve(journal.target || '');
      for (const item of Array.isArray(journal.moved) ? journal.moved : []) {
        if (!DATA_ITEMS.includes(item)) continue;
        const full = path.join(target, item);
        if (isSubPath(target, full)) await fsp.rm(full, { recursive: true, force: true }).catch(() => {});
      }
      if (target) await cleanupStaging(target);
      storageConfig.clearMigrationJournal(configPath);
      log('warn', 'storage.migration.aborted', { journal, activeDir });
      return { recovered: true, action: 'aborted', dataDir: activeDir };
    } catch (err) {
      log('error', 'storage.migration.recovery-failed', { message: err.message, journal });
      return { recovered: false, error: err.message };
    }
  }

  async function migrate(rawTarget, { onProgress = null } = {}) {
    if (inProgress) throw Object.assign(new Error('عملية نقل بيانات أخرى جارية بالفعل.'), { status: 409 });
    inProgress = (async () => {
      const report = await inspect(rawTarget);
      if (!report.ok) {
        throw Object.assign(new Error(report.errors[0]), { status: 400, details: report.errors, warnings: report.warnings });
      }
      const target = report.target;
      const id = crypto.randomBytes(12).toString('hex');
      const stagingDir = path.join(target, `${STAGING_PREFIX}${id}`);
      const journalBase = { version: 1, id, source: currentPaths.dataRoot, target, started_at: now().toISOString() };
      storageConfig.writeMigrationJournal(configPath, { ...journalBase, phase: 'copying', moved: [] });
      const progress = (step, extra = {}) => {
        try { if (typeof onProgress === 'function') onProgress(step, extra); } catch (_) {}
        log('info', `storage.migration.${step}`, { id, target, ...extra });
      };
      try {
        await fsp.mkdir(path.join(stagingDir, 'data'), { recursive: true, mode: 0o700 });
        progress('copying-database');
        await snapshotDatabase(path.join(stagingDir, 'data', 'radiology.db'));
        const check = await integrityCheck(path.join(stagingDir, 'data', 'radiology.db'));
        if (!check.ok) throw new Error(`قاعدة البيانات المنقولة لم تجتز فحص السلامة: ${check.detail || 'غير معروف'}`);
        progress('copying-files');
        const uploads = await copyTreeVerified(currentPaths.uploadsDir, path.join(stagingDir, 'uploads'));
        const branding = await copyTreeVerified(currentPaths.brandingDir, path.join(stagingDir, 'branding'));
        storageConfig.writeMigrationJournal(configPath, {
          ...journalBase, phase: 'copied', moved: [],
          schema_version: check.user_version, files: uploads.files + branding.files
        });
        progress('moving');
        const moved = [];
        for (const item of DATA_ITEMS) {
          const from = path.join(stagingDir, item);
          const to = path.join(target, item);
          if (fs.existsSync(to)) throw new Error(`المسار الهدف يحتوي ${item} مسبقاً؛ ألغِ النقل يدوياً قبل إعادة المحاولة.`);
          await fsp.rename(from, to);
          moved.push(item);
          storageConfig.writeMigrationJournal(configPath, { ...journalBase, phase: 'moving', moved, schema_version: check.user_version });
        }
        storageConfig.markDataRootInitialized(target, { dbRelativePath: 'data/radiology.db' });
        // The single durable switch: everything above was verified, the pointer
        // below is atomic.
        storageConfig.writeStorageConfig(configPath, {
          dataDir: target,
          previousDataDir: currentPaths.dataRoot,
          migrationId: id,
          now: now()
        });
        storageConfig.writeMigrationJournal(configPath, { ...journalBase, phase: 'switched', moved });
        storageConfig.clearMigrationJournal(configPath);
        await cleanupStaging(target);
        progress('completed', { moved });
        return {
          ok: true,
          target,
          previous_data_dir: currentPaths.dataRoot,
          restart_required: true,
          files_copied: uploads.files + branding.files,
          bytes_copied: uploads.bytes + branding.bytes,
          integrity: check,
          message: 'تم نقل بيانات المرضى بنجاح. أعد تشغيل الخادم لتفعيل المسار الجديد؛ البيانات القديمة لم تُحذف.'
        };
      } catch (err) {
        // Roll back the destination copy; the source never moved.
        try {
          const journal = readJournal();
          for (const item of (journal && journal.moved) || []) {
            if (!DATA_ITEMS.includes(item)) continue;
            await fsp.rm(path.join(target, item), { recursive: true, force: true }).catch(() => {});
          }
          await fsp.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
          storageConfig.writeMigrationJournal(configPath, { ...journalBase, phase: 'failed', moved: [], error: err.message });
          storageConfig.clearMigrationJournal(configPath);
        } catch (_) {}
        log('error', 'storage.migration.failed', { message: err.message, target, id });
        throw Object.assign(new Error(`فشل نقل البيانات ولم يتم تفعيل المسار الجديد. بياناتك الحالية سليمة في ${currentPaths.dataRoot}. السبب: ${err.message}`), { status: 500 });
      }
    })();
    try {
      return await inProgress;
    } finally {
      inProgress = null;
    }
  }

  function status() {
    const saved = storageConfig.readStorageConfig(configPath);
    const journal = readJournal();
    const space = diskSpace(currentPaths.dataRoot);
    return {
      data_dir: currentPaths.dataRoot,
      db_path: currentPaths.dbPath,
      uploads_dir: currentPaths.uploadsDir,
      branding_dir: currentPaths.brandingDir,
      managed: Boolean(currentPaths.managedDataMode),
      config_path: configPath,
      config_error: saved.error,
      previous_data_dir: saved.config ? saved.config.previous_data_dir : '',
      pending_restart: Boolean(saved.config && path.resolve(saved.config.data_dir) !== path.resolve(currentPaths.dataRoot)),
      free_bytes: space ? space.free_bytes : null,
      total_bytes: space ? space.total_bytes : null,
      journal_pending: Boolean(journal),
      migration_in_progress: Boolean(inProgress)
    };
  }

  return { inspect, validateDestination: inspect, migrate, recover, status, diskSpace, integrityCheck, _internal: { resolveTarget, copyTreeVerified, DATA_ITEMS } };
}

module.exports = {
  createStorageManager,
  integrityCheck,
  diskSpace,
  copyTreeVerified,
  MIN_HEADROOM_BYTES,
  SPACE_FACTOR
};
