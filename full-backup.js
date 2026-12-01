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

async function hashFile(file) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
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
      const stat = await fsp.stat(full);
      result.push({ path: name, size: stat.size, sha256: await hashFile(full) });
    } else throw new Error(`Unsupported backup file: ${name}`);
  }
  return result;
}

async function makeStage({ db, uploadsDir, brandingDir }) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ris-full-backup-'));
  try {
    await db.createSnapshot(path.join(dir, 'radiology.db'));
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

function openZip(file) {
  return new Promise((resolve, reject) => yauzl.open(file, { lazyEntries: true, autoClose: false, strictFileNames: true },
    (err, zip) => err ? reject(err) : resolve(zip)));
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
          files.set(name, { size: (await fsp.stat(dest)).size, sha256: await hashFile(dest) });
          zip.readEntry();
        })().catch(fail);
      });
      zip.readEntry();
    });
    if (!files.has(MANIFEST) || !files.has('radiology.db')) throw new Error('Missing backup manifest or database');
    const manifest = JSON.parse(await fsp.readFile(path.join(dir, MANIFEST), 'utf8'));
    if (manifest.format !== 'ris-full-backup' || manifest.format_version !== 1 ||
        !Number.isInteger(manifest.schema_version) || !Array.isArray(manifest.files) ||
        manifest.file_count !== manifest.files.length || manifest.files.length !== files.size - 1 ||
        typeof manifest.created_at !== 'string' || !Number.isFinite(Date.parse(manifest.created_at))) throw new Error('Invalid backup manifest');
    let sum = 0; const names = new Set();
    for (const item of manifest.files) {
      if (!item || !allowedFile(item.path) || names.has(item.path) || !Number.isSafeInteger(item.size) || item.size < 0 ||
          !/^[a-f0-9]{64}$/.test(item.sha256 || '')) throw new Error('Invalid manifest entry');
      const actual = files.get(item.path);
      if (!actual || actual.size !== item.size || actual.sha256 !== item.sha256) throw new Error('Backup checksum mismatch');
      names.add(item.path); sum += item.size;
    }
    if (sum !== manifest.total_bytes) throw new Error('Invalid backup total');
    await fsp.mkdir(path.join(dir, 'uploads'), { recursive: true, mode: 0o700 });
    await fsp.mkdir(path.join(dir, 'public/uploads/branding'), { recursive: true, mode: 0o700 });
    return { dir, manifest, cleanup: () => fsp.rm(dir, { recursive: true, force: true }) };
  } catch (err) {
    await fsp.rm(dir, { recursive: true, force: true });
    throw err;
  } finally { zip?.close(); }
}

module.exports = { makeStage, writeArchive, extractAndValidate, copyTree };
