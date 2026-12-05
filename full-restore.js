// Crash recovery for the three-file-system swap. All names are derived locally,
// never from archive data. Until the durable commit marker, startup rolls back.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { copyTree } = require('./full-backup');

function names(targets, id) {
  if (!/^[a-f0-9]{32}$/.test(id)) throw new Error('Invalid restore journal');
  return targets.map((live, i) => ({ live,
    staged: path.join(path.dirname(live), `.ris-restore-${id}-${i}`),
    old: path.join(path.dirname(live), `.ris-previous-${id}-${i}`) }));
}
function journalPath(dbPath) { return path.join(path.dirname(dbPath), '.ris-full-restore-journal.json'); }
function syncDir(dir) {
  // Directory fsync is supported on Unix. Windows does not support it.
  try { const fd = fs.openSync(dir, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } }
  catch (err) { if (process.platform !== 'win32') throw err; }
}
function syncFile(file) {
  // Windows denies FlushFileBuffers on a read-only handle (EPERM), so file
  // fsync cannot be required there; on Unix restore durability depends on it.
  try { const fd = fs.openSync(file, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } }
  catch (err) { if (process.platform !== 'win32') throw err; }
}
function writeJournal(file, value) {
  const temp = `${file}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value), { mode: 0o600 });
  syncFile(temp);
  fs.renameSync(temp, file); syncDir(path.dirname(file));
}
function safeRemove(file) { fs.rmSync(file, { recursive: true, force: true }); }
function syncTree(target) {
  const stat = fs.lstatSync(target);
  if (stat.isDirectory()) {
    for (const entry of fs.readdirSync(target)) syncTree(path.join(target, entry));
    syncDir(target);
  } else if (stat.isFile()) {
    syncFile(target);
  } else throw new Error('Unsafe staged restore file');
}
function validateTargets(targets) {
  const resolved = targets.map(p => fs.realpathSync(p));
  for (let i = 0; i < resolved.length; i++) {
    if (resolved[i] !== targets[i]) throw new Error('Backup paths must not contain symbolic links');
    for (let j = 0; j < i; j++) {
      if (resolved[i] === resolved[j] || resolved[i].startsWith(resolved[j] + path.sep) ||
          resolved[j].startsWith(resolved[i] + path.sep)) throw new Error('Backup paths must not overlap');
    }
  }
}
async function prepare(extracted, targets) {
  validateTargets(targets);
  const id = crypto.randomBytes(16).toString('hex');
  const items = names(targets, id);
  try {
    fs.copyFileSync(path.join(extracted, 'radiology.db'), items[0].staged, fs.constants.COPYFILE_EXCL);
    await copyTree(path.join(extracted, 'uploads'), items[1].staged);
    await copyTree(path.join(extracted, 'public/uploads/branding'), items[2].staged);
    fs.chmodSync(items[0].staged, 0o600);
    for (const item of items) { syncTree(item.staged); syncDir(path.dirname(item.staged)); }
    return { id, items, journal: journalPath(targets[0]) };
  } catch (err) {
    for (const item of items) safeRemove(item.staged);
    throw err;
  }
}
function begin(plan) {
  if (fs.existsSync(plan.journal)) throw new Error('Unresolved restore journal');
  writeJournal(plan.journal, { version: 1, id: plan.id, state: 'swapping' });
  for (const item of plan.items) {
    fs.renameSync(item.live, item.old); syncDir(path.dirname(item.live));
    fs.renameSync(item.staged, item.live); syncDir(path.dirname(item.live));
  }
}
function commit(plan) {
  writeJournal(plan.journal, { version: 1, id: plan.id, state: 'committed' });
}
function rollback(plan) {
  // Discard the new database's WAL before putting the old main file back.
  safeRemove(`${plan.items[0].live}-wal`); safeRemove(`${plan.items[0].live}-shm`);
  for (const item of plan.items.slice().reverse()) {
    if (fs.existsSync(item.old)) {
      safeRemove(item.live);
      fs.renameSync(item.old, item.live); syncDir(path.dirname(item.live));
    }
    safeRemove(item.staged);
  }
  safeRemove(plan.journal); syncDir(path.dirname(plan.journal));
}
function finish(plan) {
  for (const item of plan.items) { safeRemove(item.old); safeRemove(item.staged); }
  safeRemove(plan.journal); syncDir(path.dirname(plan.journal));
}
function cleanupStaging(plan) { for (const item of plan.items) safeRemove(item.staged); }
function recover(targets) {
  const file = journalPath(targets[0]);
  if (fs.existsSync(file)) {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (data.version !== 1 || !['swapping', 'committed'].includes(data.state)) throw new Error('Invalid restore journal');
    const plan = { items: names(targets, data.id), journal: file };
    if (data.state === 'committed') finish(plan); else rollback(plan);
  }
  // A crash before the journal was published can leave only unused staged files.
  for (const parent of new Set(targets.map(target => path.dirname(target)))) {
    for (const entry of fs.readdirSync(parent)) {
      const candidate = path.join(parent, entry);
      if (!targets.includes(candidate) && /^\.ris-restore-[a-f0-9]{32}-[012]$/.test(entry)) safeRemove(candidate);
    }
  }
}
module.exports = { prepare, begin, commit, rollback, finish, cleanupStaging, recover, validateTargets, syncDir, syncFile };
