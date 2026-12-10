'use strict';

// A completed storage migration keeps the OLD database file open until the
// restart that activates the new location. Writes after that point would land in
// a database that is about to be abandoned, so the database layer itself refuses
// them — not only the HTTP middleware (background jobs bypass routes entirely).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'medcore-write-gate-'));
process.env.RIS_DB_PATH = path.join(temp, 'radiology.db');
process.env.RIS_UPLOADS_DIR = path.join(temp, 'uploads');
process.env.RIS_BRANDING_DIR = path.join(temp, 'branding');
process.env.RIS_LOGS_DIR = path.join(temp, 'logs');
process.env.RIS_BACKUPS_DIR = path.join(temp, 'backups');
process.env.MEDCORE_CONFIG_DIR = path.join(temp, 'config');

const db = require('../database');

test.after(() => fs.rmSync(temp, { recursive: true, force: true }));

test('statementWrites classifies read and write statements', () => {
  assert.equal(db.statementWrites('SELECT * FROM patients'), false);
  assert.equal(db.statementWrites('  -- why\n  SELECT 1'), false);
  assert.equal(db.statementWrites('/* c */ PRAGMA integrity_check'), false);
  assert.equal(db.statementWrites('PRAGMA user_version'), false);
  assert.equal(db.statementWrites('BEGIN IMMEDIATE'), false);
  assert.equal(db.statementWrites('INSERT INTO t VALUES (1)'), true);
  assert.equal(db.statementWrites('\n\tupdate t set a = 1'), true);
  assert.equal(db.statementWrites('-- comment\nDELETE FROM t'), true);
  assert.equal(db.statementWrites('PRAGMA journal_mode = WAL'), true);
  assert.equal(db.statementWrites('CREATE TABLE x (a)'), true);
  assert.equal(db.statementWrites(''), false);
});

test('blocked writes are refused with STORAGE_RESTART_REQUIRED while reads still work', async () => {
  await db.initDatabase();
  await db.run('CREATE TABLE gate_probe (id INTEGER PRIMARY KEY, value TEXT)');
  await db.run('INSERT INTO gate_probe (value) VALUES (?)', ['before']);

  const reason = db.setWritesBlocked('تم نقل بيانات المرضى. أعد تشغيل الخادم.');
  assert.equal(db.isWritesBlocked(), true);
  assert.match(reason, /أعد تشغيل الخادم/);

  // Reads keep working so administrators can still inspect the system.
  const rows = await db.all('SELECT value FROM gate_probe');
  assert.equal(rows.length, 1);

  await assert.rejects(
    () => db.run('INSERT INTO gate_probe (value) VALUES (?)', ['after']),
    (err) => err.code === 'STORAGE_RESTART_REQUIRED' && err.status === 409
  );
  await assert.rejects(() => db.run('DELETE FROM gate_probe'), (err) => err.code === 'STORAGE_RESTART_REQUIRED');
  // Explicit transactions open their own connection to the same stale file.
  await assert.rejects(() => db.withTransaction(async (tx) => tx.run('DELETE FROM gate_probe')), (err) => err.code === 'STORAGE_RESTART_REQUIRED');

  const untouched = await db.all('SELECT value FROM gate_probe');
  assert.deepEqual(untouched.map((row) => row.value), ['before']);

  db.clearWritesBlocked();
  assert.equal(db.isWritesBlocked(), false);
  await db.run('INSERT INTO gate_probe (value) VALUES (?)', ['after']);
  const after = await db.all('SELECT value FROM gate_probe ORDER BY id');
  assert.deepEqual(after.map((row) => row.value), ['before', 'after']);
  await db.closeConnection();
});
