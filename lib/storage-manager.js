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
// * failure before the pointer commit: only the staged destination copy is
//   removed; the source remains authoritative and untouched;
// * after the pointer commit: the destination is authoritative and is never
//   deleted by the error path. Recovery validates a protected journal and a
//   server-created staging marker before taking any destructive action.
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
const { secureWindowsTree } = require('./windows-acl');

const MIN_HEADROOM_BYTES = 256 * 1024 * 1024;
const SPACE_FACTOR = 1.15;
const DATA_ITEMS = ['data', 'uploads', 'branding'];
const STAGING_PREFIX = '.medcore-staging-';
const STAGING_MARKER = 'migration-marker.json';
const MIGRATION_ID_PATTERN = /^[a-f0-9]{24}$/;

function isSubPath(parent, candidate) {
  const rel = path.relative(path.resolve(parent), path.resolve(candidate));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function overlaps(a, b) {
  return isSubPath(a, b) || isSubPath(b, a);
}

async function assertNoReparseAncestors(directory) {
  const absolute = path.resolve(directory);
  const root = path.parse(absolute).root;
  let current = root;
  const segments = path.relative(root, absolute).split(path.sep).filter(Boolean);
  for (let index = 0; index < segments.length; index += 1) {
    current = path.join(current, segments[index]);
    let stat;
    try { stat = await fsp.lstat(current); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    if (stat.isSymbolicLink()) throw new Error(`مسار البيانات يحتوي وصلة رمزية أو نقطة إعادة تحليل غير مسموحة: ${current}`);
    if (index < segments.length - 1 && !stat.isDirectory()) throw new Error(`مكوّن المسار ليس مجلداً آمناً: ${current}`);
  }
}

async function assertNoReparsePoints(directory, { allowMissing = false } = {}) {
  const absolute = path.resolve(directory);
  await assertNoReparseAncestors(absolute);
  let rootStat;
  try { rootStat = await fsp.lstat(absolute); }
  catch (error) { if (allowMissing && error.code === 'ENOENT') return; throw error; }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`وجهة البيانات ليست مجلداً عادياً آمناً: ${absolute}`);
  }
  const visit = async (parent) => {
    for (const entry of await fsp.readdir(parent, { withFileTypes: true })) {
      const full = path.join(parent, entry.name);
      const stat = await fsp.lstat(full);
      if (stat.isSymbolicLink()) throw new Error(`مسار البيانات يحتوي وصلة رمزية أو نقطة إعادة تحليل غير مسموحة: ${full}`);
      if (stat.isDirectory()) await visit(full);
      else if (!stat.isFile()) throw new Error(`وجهة البيانات تحتوي نوع ملف غير مدعوم: ${full}`);
    }
  };
  await visit(absolute);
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
  secureWindowsTreeImpl = secureWindowsTree,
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
    if (target === path.resolve(path.parse(target).root)) {
      return { error: 'اختر مجلداً مخصصاً للبيانات داخل القرص، ولا تستخدم جذر القرص نفسه.' };
    }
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
    let safePath = true;
    try { await assertNoReparsePoints(target, { allowMissing: true }); }
    catch (err) { errors.push(err.message); safePath = false; }
    if (safePath) {
      try {
        const stat = await fsp.lstat(target);
        exists = true;
        if (stat.isSymbolicLink() || !stat.isDirectory()) {
          errors.push('المسار المحدد ليس مجلداً عادياً آمناً.');
          safePath = false;
        } else entries = await fsp.readdir(target);
      } catch (err) {
        if (err.code !== 'ENOENT') errors.push(`تعذر الوصول إلى المسار: ${err.message}`);
      }
    }
    if (safePath && exists && entries.length) {
      const foreign = entries.filter((name) => !name.startsWith(STAGING_PREFIX) && name !== storageConfig.DATA_ROOT_MARKER);
      if (foreign.length) {
        errors.push('المجلد المحدد غير فارغ. استخدم مجلداً مخصصاً لبيانات MedCore حتى لا تختلط ملفات أخرى ببيانات المرضى.');
      }
    }
    const existingDb = path.join(target, 'data', 'radiology.db');
    if (safePath && fs.existsSync(existingDb)) {
      errors.push('المجلد يحتوي بالفعل قاعدة بيانات MedCore. لا يمكن استخدامه كهدف للنقل لتجنب الكتابة فوق بيانات موجودة.');
    }
    // Permission probe: create the folder (or the closest parent) and write.
    if (safePath) {
      try {
        await fsp.mkdir(target, { recursive: true, mode: 0o700 });
        await assertNoReparsePoints(target);
        await writeTestFile(target);
      } catch (err) {
        errors.push(err.code === 'WINDOWS_ACL_HARDENING_FAILED'
          ? err.message
          : `لا توجد صلاحية كتابة في المسار المحدد (${err.code || err.message}). شغّل الخادم بحساب مسؤول أو اختر مجلداً آخر.`);
      }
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

  async function cleanupStaging(target, id) {
    if (!target || !MIGRATION_ID_PATTERN.test(String(id || ''))) return;
    const stagingDir = path.join(path.resolve(target), `${STAGING_PREFIX}${id}`);
    if (!isSubPath(target, stagingDir)) return;
    try {
      const stat = await fsp.lstat(stagingDir);
      if (!stat.isDirectory() || stat.isSymbolicLink()) return;
      await fsp.rm(stagingDir, { recursive: true, force: true });
    } catch (_) {}
  }

  async function validateRecoveryJournal(journal, saved) {
    const invalid = (reason) => ({ ok: false, error: `سجل نقل التخزين غير صالح أو غير موثوق: ${reason}` });
    if (saved.error) return invalid('تعذر قراءة مؤشر المسار المعتمد.');
    if (!MIGRATION_ID_PATTERN.test(String(journal.id || ''))) return invalid('معرّف العملية لا يطابق سجل النقل الذي ينشئه الخادم.');
    if (!['copying', 'copied', 'moving', 'switched'].includes(journal.phase)) return invalid('مرحلة النقل غير معروفة.');
    if (typeof journal.source !== 'string' || typeof journal.target !== 'string' ||
        !path.isAbsolute(journal.source) || !path.isAbsolute(journal.target) ||
        path.resolve(journal.source) !== journal.source || path.resolve(journal.target) !== journal.target) {
      return invalid('مسارا المصدر والهدف غير مطلقين أو غير مطبّعين.');
    }
    const source = path.resolve(journal.source), target = path.resolve(journal.target);
    if (source === target || overlaps(source, target) || overlaps(target, appRoot) || isUncPath(target)) {
      return invalid('مسار الهدف يتداخل مع مجلد التطبيق أو المصدر، أو يستخدم مسار شبكة.');
    }
    if (!Array.isArray(journal.moved) || journal.moved.some((item) => !DATA_ITEMS.includes(item)) ||
        new Set(journal.moved).size !== journal.moved.length) {
      return invalid('قائمة العناصر المنقولة غير صالحة.');
    }
    const activeDir = saved.config ? path.resolve(saved.config.data_dir) : path.resolve(currentPaths.dataRoot);
    const activeSource = journal.phase !== 'switched' &&
      activeDir === source && path.resolve(currentPaths.dataRoot) === source;
    const activeTarget = Boolean(saved.config) && activeDir === target &&
      path.resolve(currentPaths.dataRoot) === target &&
      path.resolve(saved.config.previous_data_dir || '') === source &&
      ['moving', 'switched'].includes(journal.phase);
    if (!activeSource && !activeTarget) return invalid('السجل لا يطابق مؤشر البيانات النشط.');

    const stagingDir = path.join(target, `${STAGING_PREFIX}${journal.id}`);
    const markerFile = path.join(stagingDir, STAGING_MARKER);
    try {
      await assertNoReparseAncestors(target);
      await assertNoReparseAncestors(stagingDir);
      await assertNoReparseAncestors(markerFile);
      const targetStat = await fsp.lstat(target);
      const stageStat = await fsp.lstat(stagingDir);
      const markerStat = await fsp.lstat(markerFile);
      if (!targetStat.isDirectory() || targetStat.isSymbolicLink() ||
          !stageStat.isDirectory() || stageStat.isSymbolicLink() ||
          !markerStat.isFile() || markerStat.isSymbolicLink()) {
        return invalid('جذر التجهيز أو علامة الخادم غير آمنة.');
      }
      const marker = JSON.parse(await fsp.readFile(markerFile, 'utf8'));
      if (marker.version !== 1 || marker.id !== journal.id ||
          path.resolve(String(marker.source || '')) !== source ||
          path.resolve(String(marker.target || '')) !== target) {
        return invalid('علامة جذر التجهيز لا تطابق سجل العملية.');
      }
    } catch (_) {
      return invalid('علامة جذر التجهيز التي ينشئها الخادم مفقودة أو غير قابلة للتحقق.');
    }
    return { ok: true, source, target, activeDir, activeTarget };
  }

  // Startup recovery. Runs before the database is opened, so a half-finished
  // migration can never be mistaken for "no data". Destructive work is allowed
  // only after the protected journal matches the server-created staging marker.
  async function recover() {
    const journal = readJournal();
    if (!journal) return { recovered: false };
    const saved = storageConfig.readStorageConfig(configPath);
    try {
      const validation = await validateRecoveryJournal(journal, saved);
      if (!validation.ok) {
        log('error', 'storage.migration.recovery-rejected', { reason: validation.error });
        return { recovered: false, error: validation.error };
      }
      const { source, target, activeDir, activeTarget } = validation;
      const targetDb = path.join(target, 'data', 'radiology.db');
      // A committed pointer is authoritative. If its target is unavailable,
      // do not silently switch back to a potentially stale source database.
      if (activeTarget) {
        await assertNoReparseAncestors(targetDb);
        if (!fs.existsSync(targetDb)) {
          const error = `المسار المعتمد ${target} غير متاح؛ لم يتم الرجوع تلقائياً إلى النسخة السابقة ${source}.`;
          log('error', 'storage.migration.recovery-target-missing', { target, source });
          return { recovered: false, error };
        }
        storageConfig.clearMigrationJournal(configPath);
        if (readJournal()) throw new Error('تعذر حذف سجل النقل المعتمد؛ لم يتم حذف علامة التجهيز.');
        await cleanupStaging(target, journal.id);
        log('info', 'storage.migration.recovery-committed', { activeDir });
        return { recovered: true, action: 'committed', dataDir: target };
      }
      await assertNoReparseAncestors(currentPaths.dbPath);
      if (!fs.existsSync(currentPaths.dbPath)) {
        const error = `قاعدة بيانات المصدر ${source} غير متاحة؛ لم تُحذف أي نسخة أثناء استعادة النقل.`;
        log('error', 'storage.migration.recovery-source-missing', { source, target });
        return { recovered: false, error };
      }
      // Not yet switched: the source remains authoritative. Remove only the
      // validated items that this server recorded as moved into the empty target.
      for (const item of journal.moved) {
        const full = path.join(target, item);
        if (isSubPath(target, full)) await fsp.rm(full, { recursive: true, force: true });
      }
      storageConfig.clearMigrationJournal(configPath);
      if (readJournal()) throw new Error('تعذر حذف سجل النقل الملغى؛ لم يتم حذف علامة التجهيز.');
      await cleanupStaging(target, journal.id);
      log('warn', 'storage.migration.aborted', { activeDir });
      return { recovered: true, action: 'aborted', dataDir: activeDir };
    } catch (err) {
      log('error', 'storage.migration.recovery-failed', { message: err.message });
      return { recovered: false, error: err.message };
    }
  }

  async function migrate(rawTarget, { onProgress = null } = {}) {
    if (inProgress) throw Object.assign(new Error('عملية نقل بيانات أخرى جارية بالفعل.'), { status: 409 });
    inProgress = (async () => {
      if (readJournal()) throw Object.assign(new Error('توجد عملية نقل سابقة تحتاج إلى استعادة آمنة قبل بدء نقل جديد.'), { status: 409 });
      const report = await inspect(rawTarget);
      if (!report.ok) {
        throw Object.assign(new Error(report.errors[0]), { status: 400, details: report.errors, warnings: report.warnings });
      }
      const target = report.target;
      await assertNoReparsePoints(target);
      // On Windows, Node's POSIX mode bits do not protect NTFS. Set an explicit
      // SYSTEM/Administrators-only DACL before creating any medical files.
      await secureWindowsTreeImpl(target, { platform });
      await assertNoReparsePoints(target);

      const id = crypto.randomBytes(12).toString('hex');
      const source = path.resolve(currentPaths.dataRoot);
      const stagingDir = path.join(target, `${STAGING_PREFIX}${id}`);
      const journalBase = { version: 1, id, source, target, started_at: now().toISOString() };
      let moved = [];
      let filesCopied = 0;
      let bytesCopied = 0;
      let integrity = null;
      const progress = (step, extra = {}) => {
        try { if (typeof onProgress === 'function') onProgress(step, extra); } catch (_) {}
        log('info', `storage.migration.${step}`, { id, target, ...extra });
      };
      try {
        // The protected marker is created before the journal, and remains in
        // the staging root through the pointer switch. Recovery will refuse to
        // delete anything unless this server-created marker matches the journal.
        await fsp.mkdir(stagingDir, { recursive: false, mode: 0o700 });
        await fsp.writeFile(path.join(stagingDir, STAGING_MARKER), JSON.stringify({
          version: 1, id, source, target, started_at: journalBase.started_at
        }), { flag: 'wx', mode: 0o600 });
        storageConfig.writeMigrationJournal(configPath, { ...journalBase, phase: 'copying', moved: [] });
        await fsp.mkdir(path.join(stagingDir, 'data'), { recursive: true, mode: 0o700 });
        progress('copying-database');
        await snapshotDatabase(path.join(stagingDir, 'data', 'radiology.db'));
        integrity = await integrityCheck(path.join(stagingDir, 'data', 'radiology.db'));
        if (!integrity.ok) throw new Error(`قاعدة البيانات المنقولة لم تجتز فحص السلامة: ${integrity.detail || 'غير معروف'}`);
        progress('copying-files');
        const uploads = await copyTreeVerified(currentPaths.uploadsDir, path.join(stagingDir, 'uploads'));
        const branding = await copyTreeVerified(currentPaths.brandingDir, path.join(stagingDir, 'branding'));
        filesCopied = uploads.files + branding.files;
        bytesCopied = uploads.bytes + branding.bytes;
        storageConfig.writeMigrationJournal(configPath, {
          ...journalBase, phase: 'copied', moved: [],
          schema_version: integrity.user_version, files: filesCopied
        });
        progress('moving');
        for (const item of DATA_ITEMS) {
          const from = path.join(stagingDir, item);
          const to = path.join(target, item);
          if (fs.existsSync(to)) throw new Error(`المسار الهدف يحتوي ${item} مسبقاً؛ ألغِ النقل يدوياً قبل إعادة المحاولة.`);
          await fsp.rename(from, to);
          moved.push(item);
          storageConfig.writeMigrationJournal(configPath, { ...journalBase, phase: 'moving', moved, schema_version: integrity.user_version });
        }
        storageConfig.markDataRootInitialized(target, { dbRelativePath: 'data/radiology.db' });
        // The single durable switch: everything above was verified, the pointer
        // below is atomic. A committed pointer is never undone by the catch path.
        storageConfig.writeStorageConfig(configPath, {
          dataDir: target,
          previousDataDir: source,
          migrationId: id,
          now: now()
        });
        storageConfig.writeMigrationJournal(configPath, { ...journalBase, phase: 'switched', moved });
        storageConfig.clearMigrationJournal(configPath);
        if (readJournal()) throw new Error('تعذر إغلاق سجل نقل البيانات بعد اعتماد المسار.');
        await cleanupStaging(target, id);
        progress('completed', { moved });
        return {
          ok: true,
          target,
          previous_data_dir: source,
          restart_required: true,
          files_copied: filesCopied,
          bytes_copied: bytesCopied,
          integrity,
          message: 'تم نقل بيانات المرضى بنجاح. أعد تشغيل الخادم لتفعيل المسار الجديد؛ البيانات القديمة لم تُحذف.'
        };
      } catch (err) {
        const saved = storageConfig.readStorageConfig(configPath);
        const pointerCommitted = Boolean(saved.config && path.resolve(saved.config.data_dir) === target);
        if (pointerCommitted) {
          // Let the HTTP layer establish its write-block/restart gate. Keep the
          // marker/journal for idempotent startup recovery instead of deleting
          // files beneath a pointer that now names this target.
          log('error', 'storage.migration.post-switch-recovery-required', { target, id, message: err.message });
          return {
            ok: true,
            target,
            previous_data_dir: source,
            restart_required: true,
            recovery_pending: Boolean(readJournal()),
            files_copied: filesCopied,
            bytes_copied: bytesCopied,
            integrity,
            message: 'تم اعتماد مسار البيانات الجديد؛ أعد تشغيل الخادم لإكمال التفعيل. ستبقى الكتابة موقوفة حتى إعادة التشغيل.'
          };
        }
        try {
          // The source is still authoritative. Remove only MedCore's known
          // top-level migration items; the target was verified empty before the
          // server created its matching protected marker.
          for (const item of DATA_ITEMS) {
            await fsp.rm(path.join(target, item), { recursive: true, force: true }).catch(() => {});
          }
          storageConfig.clearMigrationJournal(configPath);
          if (readJournal()) throw new Error('تعذر حذف سجل النقل غير المعتمد.');
          await cleanupStaging(target, id);
        } catch (_) {}
        log('error', 'storage.migration.failed', { message: err.message, target, id });
        throw Object.assign(new Error(`فشل نقل البيانات ولم يتم تفعيل المسار الجديد. بياناتك الحالية سليمة في ${source}. السبب: ${err.message}`), { status: 500 });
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
