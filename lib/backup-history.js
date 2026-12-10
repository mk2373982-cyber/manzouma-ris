'use strict';

// Append-only operational history for database backups. The history file lives
// in the application's own logs/backups area (NOT on the backup destination),
// so the record of a failed external-drive backup survives the drive being
// disconnected. Entries are capped and written atomically.

const fs = require('fs');
const path = require('path');

const MAX_ENTRIES = 200;
const HISTORY_FILE = 'backup-history.json';

function historyFileFor(backupsRoot) {
  return path.join(backupsRoot, HISTORY_FILE);
}

function isValidEntry(entry) {
  return Boolean(
    entry &&
    typeof entry === 'object' &&
    typeof entry.filename === 'string' &&
    typeof entry.created_at === 'string' &&
    Number.isFinite(Date.parse(entry.created_at)) &&
    ['auto', 'manual', 'full', 'failed'].includes(entry.kind) &&
    ['ok', 'failed'].includes(entry.status)
  );
}

function readHistory(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    return [];
  }
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isValidEntry).slice(-MAX_ENTRIES);
  } catch (_) {
    // A corrupt history file must never break backup operations; it is a log,
    // not the data itself.
    return [];
  }
}

function recordEntry(file, entry) {
  const normalized = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
    kind: entry.kind === 'manual' || entry.kind === 'full' ? entry.kind : entry.status === 'failed' ? 'failed' : 'auto',
    filename: String(entry.filename || ''),
    size_bytes: Number.isFinite(entry.size_bytes) ? entry.size_bytes : 0,
    created_at: entry.created_at || new Date().toISOString(),
    duration_ms: Number.isFinite(entry.duration_ms) ? Math.round(entry.duration_ms) : null,
    verified: Boolean(entry.verified),
    status: entry.status === 'failed' ? 'failed' : 'ok',
    destination: typeof entry.destination === 'string' ? entry.destination : '',
    error: typeof entry.error === 'string' ? entry.error.slice(0, 500) : null
  };
  const entries = readHistory(file);
  entries.push(normalized);
  const trimmed = entries.slice(-MAX_ENTRIES);
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const temp = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(temp, JSON.stringify(trimmed, null, 2), { mode: 0o600 });
  fs.renameSync(temp, file);
  return normalized;
}

function lastSuccessful(entries) {
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i].status === 'ok') return entries[i];
  }
  return null;
}

function lastFailure(entries) {
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i].status === 'failed') return entries[i];
  }
  return null;
}

module.exports = {
  HISTORY_FILE,
  MAX_ENTRIES,
  historyFileFor,
  readHistory,
  recordEntry,
  lastSuccessful,
  lastFailure
};
