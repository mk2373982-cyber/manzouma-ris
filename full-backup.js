// Full backups are staged while the server holds its maintenance barrier.
// Archive entries are regular files only; extraction never trusts ZIP paths.
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const archiver = require('archiver');
const yauzl = require('yauzl');
const sqlite3 = require('sqlite3');

const MAX_ENTRIES = 100000;
const MAX_TOTAL = 20 * 1024 ** 3;
const MAX_FILE = 5 * 1024 ** 3;
const MAX_MANIFEST = 16 * 1024 ** 2;
const MANIFEST = 'backup-manifest.json';
const ROOTS = ['uploads', 'public/uploads/branding'];

function allowedFile(name) {
  if (typeof name !== 'string' || !name || name.length > 1024 || /[\\:\x00-\x1f\x7f]/.test(name) ||
      name.startsWith('/') || name.split('/').some(p => !p || p === '.' || p === '..' || /[. ]$/.test(p) ||
        /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p))) return false;
  return name === 'radiology.db' || ROOTS.some(root => name.startsWith(root + '/'));
}

// CRC32 is computed locally to keep the backup format independent of the
// particular Node runtime's zlib API. The value is stored in new manifests so
// archive verification can compare it with the ZIP central directory without extracting.
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32Update(crc, chunk) {
  let value = (crc ^ 0xffffffff) >>> 0;
  for (let i = 0; i < chunk.length; i++) value = CRC_TABLE[(value ^ chunk[i]) & 0xff] ^ (value >>> 8);
  return (value ^ 0xffffffff) >>> 0;
}

async function hashFile(file) {
  const hash = crypto.createHash('sha256');
  let crc = 0;
  let size = 0;
  for await (const chunk of fs.createReadStream(file)) {
    hash.update(chunk);
    crc = crc32Update(crc, chunk);
    size += chunk.length;
  }
  return { sha256: hash.digest('hex'), crc32: crc >>> 0, size };
}

async function copyTree(src, dst) {
  const info = await fsp.lstat(src);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Unsafe backup directory');
  await fsp.mkdir(dst, { recursive: true, mode: 0o700 });
  for (const entry of await fsp.readdir(src, { withFileTypes: true })) {
    const source = path.join(src, entry.name), target = path.join(dst, entry.name);
    if (entry.isDirectory()) await copyTree(source, target);
    else if (entry.isFile()) await fsp.copyFile(source, target, fs.constants.COPYFILE_EXCL);
    else throw new Error(`Unsupported backup file: ${entry.name}`);
  }
}

async function enumerate(root, rel = '') {
  const result = [];
  for (const entry of await fsp.readdir(path.join(root, rel), { withFileTypes: true })) {
    const name = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) result.push(...await enumerate(root, name));
    else if (entry.isFile()) {
      if (!allowedFile(name)) throw new Error(`Unsupported backup path: ${name}`);
      const full = path.join(root, name);
      const digest = await hashFile(full);
      result.push({ path: name, size: digest.size, sha256: digest.sha256, crc32: digest.crc32 });
    } else throw new Error(`Unsupported backup file: ${name}`);
  }
  return result;
}

async function integrityCheck(file) {
  const connection = await new Promise((resolve, reject) => {
    const c = new sqlite3.Database(file, sqlite3.OPEN_READONLY, err => err ? reject(err) : resolve(c));
  });
  try {
    const row = await new Promise((resolve, reject) => connection.get('PRAGMA integrity_check', (err, value) => err ? reject(err) : resolve(value)));
    return String(row ? Object.values(row)[0] : '').toLowerCase() === 'ok';
  } finally {
    await new Promise(resolve => connection.close(resolve));
  }
}

async function makeStage({ db, uploadsDir, brandingDir }) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ris-full-backup-'));
  try {
    await db.createSnapshot(path.join(dir, 'radiology.db'));
    // VACUUM INTO produces a consistent snapshot; prove it is a healthy
    // database before it is ever offered as a backup.
    if (!await integrityCheck(path.join(dir, 'radiology.db'))) throw new Error('Snapshot failed SQLite integrity check');
    await copyTree(uploadsDir, path.join(dir, 'uploads'));
    await copyTree(brandingDir, path.join(dir, 'public/uploads/branding'));
    const files = (await enumerate(dir)).sort((a, b) => a.path.localeCompare(b.path));
    const version = await db.get('PRAGMA user_version');
    const manifest = { format: 'ris-full-backup', format_version: 1,
      created_at: new Date().toISOString(), schema_version: version.user_version,
      file_count: files.length, total_bytes: files.reduce((sum, f) => sum + f.size, 0), files };
    if (files.length > MAX_ENTRIES || manifest.total_bytes > MAX_TOTAL || files.some(f => f.size > MAX_FILE)) {
      throw new Error('Backup exceeds supported archive limits');
    }
    const contents = JSON.stringify(manifest, null, 2);
    if (Buffer.byteLength(contents) > MAX_MANIFEST) throw new Error('Backup manifest too large');
    await fsp.writeFile(path.join(dir, MANIFEST), contents, { flag: 'wx', mode: 0o600 });
    return { dir, manifest, cleanup: () => fsp.rm(dir, { recursive: true, force: true }) };
  } catch (err) {
    await fsp.rm(dir, { recursive: true, force: true });
    throw err;
  }
}

async function writeArchive(stage, output) {
  const archive = typeof archiver === 'function' ? archiver('zip', { zlib: { level: 6 } })
    : new archiver.ZipArchive({ zlib: { level: 6 } });
  // Warnings (such as a disappearing staged file) invalidate the archive.
  archive.on('warning', err => archive.destroy(err));
  archive.file(path.join(stage.dir, MANIFEST), { name: MANIFEST });
  for (const file of stage.manifest.files) archive.file(path.join(stage.dir, file.path), { name: file.path });
  const done = pipeline(archive, output);
  try { await archive.finalize(); await done; } catch (err) { archive.abort(); await done.catch(() => {}); throw err; }
}

async function extractAndValidate(file) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ris-full-restore-'));
  let zip;
  try {
    zip = await openZip(file);
    const files = new Map();
    let count = 0, total = 0;
    await new Promise((resolve, reject) => {
      let settled = false;
      const fail = err => { if (!settled) { settled = true; reject(err); } };
      zip.on('error', fail);
      zip.on('end', () => { if (!settled) { settled = true; resolve(); } });
      zip.on('entry', entry => {
        (async () => {
          const name = entry.fileName;
          // Reject directory records, symlinks, encrypted files and duplicates, including the manifest.
          const unixType = (entry.externalFileAttributes >>> 16) & 0o170000;
          if ((!allowedFile(name) && name !== MANIFEST) || files.has(name) ||
              (unixType && unixType !== 0o100000) || (entry.generalPurposeBitFlag & 1)) throw new Error('Invalid archive entry');
          if (++count > MAX_ENTRIES + 1 || entry.uncompressedSize > (name === MANIFEST ? MAX_MANIFEST : MAX_FILE) ||
              (total += entry.uncompressedSize) > MAX_TOTAL + MAX_MANIFEST) throw new Error('Archive exceeds size limits');
          const dest = path.join(dir, ...name.split('/'));
          await fsp.mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
          const stream = await new Promise((res, rej) => zip.openReadStream(entry, (err, read) => err ? rej(err) : res(read)));
          await pipeline(stream, fs.createWriteStream(dest, { flags: 'wx', mode: 0o600 }));
          const digest = await hashFile(dest);
          files.set(name, { size: digest.size, sha256: digest.sha256, crc32: digest.crc32 });
          zip.readEntry();
        })().catch(fail);
      });
      zip.readEntry();
    });
    if (!files.has(MANIFEST) || !files.has('radiology.db')) throw new Error('Missing backup manifest or database');
    const manifest = JSON.parse(await fsp.readFile(path.join(dir, MANIFEST), 'utf8'));
    const shapeError = validateManifestFields(manifest, files.size - 1);
    if (shapeError) throw new Error(shapeError);
    for (const item of manifest.files) {
      const actual = files.get(item.path);
      // SHA-256 is authoritative. CRC32 stays in the manifest as a cheap
      // diagnostic, but it is not required to agree: archives written before
      // CRC32 was recorded (or edited by a maintenance tool) may omit it.
      if (!actual || actual.size !== item.size || actual.sha256 !== item.sha256) throw new Error('Backup checksum mismatch');
    }
    await fsp.mkdir(path.join(dir, 'uploads'), { recursive: true, mode: 0o700 });
    await fsp.mkdir(path.join(dir, 'public/uploads/branding'), { recursive: true, mode: 0o700 });
    return { dir, manifest, cleanup: () => fsp.rm(dir, { recursive: true, force: true }) };
  } catch (err) {
    await fsp.rm(dir, { recursive: true, force: true });
    throw err;
  } finally { zip?.close(); }
}

function validateManifestFields(manifest, entryCount) {
  if (manifest.format !== 'ris-full-backup' || manifest.format_version !== 1 ||
      !Number.isInteger(manifest.schema_version) || !Array.isArray(manifest.files) ||
      manifest.file_count !== manifest.files.length || manifest.files.length !== entryCount ||
      typeof manifest.created_at !== 'string' || !Number.isFinite(Date.parse(manifest.created_at))) return 'Invalid backup manifest';
  let sum = 0; const names = new Set();
  for (const item of manifest.files) {
    if (!item || !allowedFile(item.path) || names.has(item.path) || !Number.isSafeInteger(item.size) || item.size < 0 ||
        !/^[a-f0-9]{64}$/.test(item.sha256 || '') ||
        (item.crc32 !== undefined && !(Number.isInteger(item.crc32) && item.crc32 >= 0 && item.crc32 <= 0xffffffff))) {
      return 'Invalid manifest entry';
    }
    names.add(item.path); sum += item.size;
  }
  if (sum !== manifest.total_bytes) return 'Invalid backup total';
  return '';
}

function openZip(file) {
  return new Promise((resolve, reject) => yauzl.open(file, { lazyEntries: true, autoClose: false, strictFileNames: true },
    (err, zip) => err ? reject(err) : resolve(zip)));
}

// Integrity check for a stored archive. Deep mode (the default, used after every
// backup and by the dashboard "verify" button) streams each entry and compares
// SHA-256 + size with the manifest; shallow mode only reads the central
// directory. Nothing is extracted to disk.
async function verifyArchive(file, { deep = true } = {}) {
  let zip;
  try {
    zip = await openZip(file);
    const entries = new Map();
    await new Promise((resolve, reject) => {
      let settled = false;
      const fail = err => { if (!settled) { settled = true; reject(err); } };
      zip.on('error', fail);
      zip.on('end', () => { if (!settled) { settled = true; resolve(); } });
      zip.on('entry', entry => {
        try {
          const name = entry.fileName;
          const unixType = (entry.externalFileAttributes >>> 16) & 0o170000;
          if (entries.has(name) || (!allowedFile(name) && name !== MANIFEST) || (unixType && unixType !== 0o100000)) {
            throw new Error('Invalid archive entry');
          }
          if (entries.size > MAX_ENTRIES) throw new Error('Archive exceeds size limits');
          entries.set(name, { size: entry.uncompressedSize, crc32: entry.crc32, entry });
        } catch (err) { return fail(err); }
        zip.readEntry();
      });
      zip.readEntry();
    });
    if (!entries.has(MANIFEST) || !entries.has('radiology.db')) return { ok: false, error: 'Missing backup manifest or database' };
    const manifestEntry = entries.get(MANIFEST);
    if (manifestEntry.size > MAX_MANIFEST) return { ok: false, error: 'Backup manifest too large' };
    const manifestBuffer = await new Promise((resolve, reject) => {
      zip.openReadStream(manifestEntry.entry, (err, stream) => {
        if (err) return reject(err);
        const chunks = [];
        let total = 0;
        stream.on('data', chunk => { total += chunk.length; if (total <= MAX_MANIFEST) chunks.push(chunk); });
        stream.on('error', reject);
        stream.on('end', () => resolve(Buffer.concat(chunks)));
      });
    });
    if (crc32Update(0, manifestBuffer) !== manifestEntry.crc32) return { ok: false, error: 'Corrupt backup manifest (CRC mismatch)' };
    let manifest;
    try { manifest = JSON.parse(manifestBuffer.toString('utf8')); }
    catch (_) { return { ok: false, error: 'Invalid backup manifest JSON' }; }
    const shapeError = validateManifestFields(manifest, entries.size - 1);
    if (shapeError) return { ok: false, error: shapeError };
    for (const item of manifest.files) {
      const actual = entries.get(item.path);
      if (!actual || actual.size !== item.size) return { ok: false, error: `Backup entry missing or truncated: ${item.path}` };
      if (deep) {
        // Read the decompressed payload and recompute SHA-256: this detects bit
        // rot, truncation and rewritten bytes, which central-directory
        // metadata alone cannot.
        const digest = await new Promise((resolve, reject) => {
          zip.openReadStream(actual.entry, (err, stream) => {
            if (err) return reject(err);
            const hash = crypto.createHash('sha256');
            let size = 0;
            stream.on('data', (chunk) => { hash.update(chunk); size += chunk.length; });
            stream.on('error', reject);
            stream.on('end', () => resolve({ sha256: hash.digest('hex'), size }));
          });
        });
        if (digest.size !== item.size) return { ok: false, error: `Backup entry truncated: ${item.path}` };
        if (digest.sha256 !== item.sha256) return { ok: false, error: `Backup payload checksum mismatch: ${item.path}` };
      }
    }
    // Directories or extra entries are already rejected above; entry count is
    // enforced by validateManifestFields.
    return {
      ok: true,
      format: manifest.format,
      format_version: manifest.format_version,
      schema_version: manifest.schema_version,
      created_at: manifest.created_at,
      file_count: manifest.file_count,
      total_bytes: manifest.total_bytes,
      checked: deep ? 'sha256-payload' : 'metadata',
      detail: deep
        ? 'تم قراءة كل الملفات ومطابقة SHA-256 والحجم'
        : 'تم التحقق من فهرس الأرشيف والأحجام فقط (فحص سريع)'
    };
  } catch (err) {
    return { ok: false, error: err.message || 'Archive verification failed' };
  } finally {
    try { zip?.close(); } catch (_) {}
  }
}

module.exports = { makeStage, writeArchive, extractAndValidate, copyTree, verifyArchive, integrityCheck, crc32Update };
