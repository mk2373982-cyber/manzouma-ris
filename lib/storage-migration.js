'use strict';

// Crash-safe journaling for storage migration. The migration copies the whole
// medical data tree to a new administrator-chosen location and only then
// rewrites storage-config.json. Until the durable config write, startup rolls
// the destination back; after it, startup finishes the bookkeeping. The source
// data is NEVER deleted by this module.

const fs = require('fs');
const path = require('path');

const MARKER_FILE = 'storage-migration.json';
const JOURNAL_FILE = '.ris-migration-journal.json';

function markerPath(configDir) {
  return path.join(configDir, MARKER_FILE);
}

function journalPath(destination) {
  return path.join(destination, JOURNAL_FILE);
}

function readJsonSafe(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch (_) {
    return null;
  }
}

function writeJsonDurable(file, value) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const temp = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 2), { mode: 0o600 });
  try {
    const fd = fs.openSync(temp, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } catch (err) {
    if (process.platform !== 'win32') throw err;
  }
  fs.renameSync(temp, file);
}

function writeMarker(configDir, marker) {
  const file = markerPath(configDir);
  writeJsonDurable(file, marker);
  return file;
}

function readMarker(configDir) {
  return readJsonSafe(markerPath(configDir));
}

function clearMarker(configDir) {
  try { fs.rmSync(markerPath(configDir), { force: true }); } catch (_) {}
}

function writeJournal(destination, journal) {
  const file = journalPath(destination);
  writeJsonDurable(file, journal);
  return file;
}

function readJournal(destination) {
  return readJsonSafe(journalPath(destination));
}

function clearJournal(destination) {
  try { fs.rmSync(journalPath(destination), { force: true }); } catch (_) {}
}

// Remove only the subtrees this migration created. Safe because migration
// requires a destination that is empty or absent — anything found there under
// our journal was written by us.
function rollbackDestination(destination, marker) {
  const copied = Array.isArray(marker.copied) ? marker.copied : ['data', 'uploads', 'branding', 'backups'];
  for (const name of copied) {
    const target = path.join(destination, name);
    try {
      if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
        fs.rmSync(target, { recursive: true, force: true });
      }
    } catch (_) {}
  }
  clearJournal(destination);
  if (marker.destination_created) {
    try {
      if (fs.readdirSync(destination).length === 0) fs.rmdirSync(destination);
    } catch (_) {}
  }
}

/**
 * Called on every startup BEFORE the database is initialized.
 * - marker missing           → nothing to do.
 * - state 'committed'        → bookkeeping finished; drop marker+journal.
 * - state 'staged'           → storage config already rewritten (or about to
 *                              be): if the config points at the destination we
 *                              commit, otherwise we roll back.
 * - state 'copying'          → rollback: config was not rewritten yet.
 * Returns { action: 'none'|'committed'|'rolled_back', destination|null }.
 */
function recoverPendingMigration({ configDir, currentDataRoot }) {
  const marker = readMarker(configDir);
  if (!marker || typeof marker.destination !== 'string') return { action: 'none', destination: null };
  const destination = path.resolve(marker.destination);

  if (marker.state === 'committed') {
    clearJournal(destination);
    clearMarker(configDir);
    return { action: 'committed', destination };
  }

  if (marker.state === 'staged' && currentDataRoot && path.resolve(currentDataRoot) === destination) {
    // Config write survived; migration is durable. Finish bookkeeping only.
    clearJournal(destination);
    clearMarker(configDir);
    return { action: 'committed', destination };
  }

  // Interrupted before the config rewrite (or config points elsewhere):
  // remove only what we copied and leave the source untouched.
  try {
    rollbackDestination(destination, marker);
  } catch (_) {}
  clearMarker(configDir);
  return { action: 'rolled_back', destination };
}

module.exports = {
  MARKER_FILE,
  JOURNAL_FILE,
  markerPath,
  journalPath,
  readMarker,
  writeMarker,
  clearMarker,
  readJournal,
  writeJournal,
  clearJournal,
  recoverPendingMigration
};
