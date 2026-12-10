'use strict';

// Backup scheduling, configuration normalisation and archive verification
// (including archives produced before CRC32 was added to the manifest).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { zipSync, strToU8 } = require('fflate');

const { normalizeConfig, isDue, nextRunAt, isBackupName } = require('../lib/backup-manager');
const fullBackup = require('../full-backup');

test('backup configuration is normalised and clamped to safe values', () => {
  assert.deepEqual(normalizeConfig({}).time, '02:00');
  assert.equal(normalizeConfig({ time: '9:05' }).time, '09:05');
  assert.equal(normalizeConfig({ time: '25:99' }).time, '02:00');
  assert.equal(normalizeConfig({ retention_days: 0 }).retention_days, 1);
  assert.equal(normalizeConfig({ retention_days: 99999 }).retention_days, 3650);
  assert.equal(normalizeConfig({ mode: 'zip' }).mode, 'full');
  assert.equal(normalizeConfig({ mode: 'database' }).mode, 'database');
  assert.equal(normalizeConfig({ enabled: 0 }).enabled, false);
  assert.equal(normalizeConfig({ destination: '  E:\\Backups  ' }).destination, 'E:\\Backups');
  assert.equal(normalizeConfig(null).enabled, true, 'defaults keep scheduled backups on');
});

test('daily schedule becomes due after the configured time until a backup succeeds', () => {
  const config = { enabled: true, time: '02:30' };
  const before = new Date(2026, 11, 10, 1, 0, 0);
  const after = new Date(2026, 11, 10, 3, 0, 0);

  assert.equal(isDue(config, before, null), false);
  assert.equal(isDue(config, after, null), true);
  assert.equal(new Date(nextRunAt(config, before, null)).getHours(), 2);

  const lastNight = new Date(2026, 11, 10, 2, 31, 0).toISOString();
  assert.equal(isDue(config, after, lastNight), false, 'a successful run satisfies the day');
  const next = new Date(nextRunAt(config, after, lastNight));
  assert.equal(next.getDate(), 11);
  assert.equal(next.getHours(), 2);
  assert.equal(next.getMinutes(), 30);

  // An overdue schedule stays due instead of being skipped.
  const yesterdayRun = new Date(2026, 11, 9, 2, 31, 0).toISOString();
  assert.equal(isDue(config, after, yesterdayRun), true);
  assert.equal(new Date(nextRunAt(config, after, yesterdayRun)).getDate(), 10);

  assert.equal(isDue({ ...config, enabled: false }, after, null), false);
  assert.equal(nextRunAt({ ...config, enabled: false }, after, null), null);
});

test('only manager-created backup files are accepted for verify/download/restore', () => {
  assert.equal(isBackupName('medcore-full-2026-12-10_020000.zip'), true);
  assert.equal(isBackupName('medcore-db-2026-12-10_020000.db'), true);
  assert.equal(isBackupName('medcore-full-2026-12-10_020000-1.zip'), true);
  assert.equal(isBackupName('medcore-full-2026-12-10_020000.zip.sha256'), false);
  assert.equal(isBackupName('../../etc/passwd'), false);
  assert.equal(isBackupName('radiology-auto-2026-12-10.db'), false);
  assert.equal(isBackupName('medcore-full-2026-12-10_020000.zip.exe'), false);
  assert.equal(isBackupName(''), false);
});

test('legacy full backups without CRC32 metadata still verify, and tampering is detected', async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'medcore-archive-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));

  const makeArchive = (files, tamper) => {
    const manifest = {
      format: 'ris-full-backup', format_version: 1, created_at: new Date().toISOString(),
      schema_version: 3, file_count: files.length,
      total_bytes: files.reduce((sum, file) => sum + file.data.length, 0),
      files: files.map((file) => ({
        path: file.path, size: file.data.length,
        sha256: crypto.createHash('sha256').update(file.data).digest('hex')
      }))
    };
    const entries = { 'backup-manifest.json': strToU8(JSON.stringify(manifest)) };
    for (const file of files) entries[file.path] = tamper ? tamper(file) : file.data;
    return { manifest, buffer: Buffer.from(zipSync(entries)) };
  };

  const files = [
    { path: 'radiology.db', data: Buffer.from('SQLite format 3\u0000legacy') },
    { path: 'uploads/1/study/report.pdf', data: Buffer.from('pdf-bytes') }
  ];
  const legacy = makeArchive(files);
  const legacyFile = path.join(temp, 'legacy.zip');
  fs.writeFileSync(legacyFile, legacy.buffer);
  const legacyReport = await fullBackup.verifyArchive(legacyFile);
  assert.equal(legacyReport.ok, true, legacyReport.error);
  assert.equal(legacyReport.checked, 'sha256-payload');
  assert.equal(legacyReport.schema_version, 3);

  // A manifest whose declared size does not match the archive is rejected.
  const wrongSize = makeArchive(files);
  wrongSize.manifest.files[0].size += 1;
  wrongSize.manifest.total_bytes += 1;
  const wrongBuffer = Buffer.from(zipSync({
    'backup-manifest.json': strToU8(JSON.stringify(wrongSize.manifest)),
    'radiology.db': files[0].data,
    'uploads/1/study/report.pdf': files[1].data
  }));
  const wrongFile = path.join(temp, 'wrong-size.zip');
  fs.writeFileSync(wrongFile, wrongBuffer);
  const wrongReport = await fullBackup.verifyArchive(wrongFile);
  assert.equal(wrongReport.ok, false);
  assert.match(wrongReport.error, /truncated|missing/i);

  // Path traversal entries are refused.
  const traversal = Buffer.from(zipSync({
    'backup-manifest.json': strToU8(JSON.stringify({ ...legacy.manifest, files: [], file_count: 0, total_bytes: 0 })),
    '../escape.txt': strToU8('evil')
  }));
  const traversalFile = path.join(temp, 'traversal.zip');
  fs.writeFileSync(traversalFile, traversal);
  const traversalReport = await fullBackup.verifyArchive(traversalFile);
  assert.equal(traversalReport.ok, false);
  assert.match(traversalReport.error, /Invalid archive entry|invalid relative path/i);

  // Truncated archive (central directory missing) is rejected, not thrown.
  const truncated = Buffer.from(legacy.buffer.subarray(0, Math.floor(legacy.buffer.length / 2)));
  const truncatedFile = path.join(temp, 'truncated.zip');
  fs.writeFileSync(truncatedFile, truncated);
  const truncatedReport = await fullBackup.verifyArchive(truncatedFile);
  assert.equal(truncatedReport.ok, false);
});
