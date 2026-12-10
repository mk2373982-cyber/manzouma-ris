'use strict';

// Backup archives and the medical database must never be reachable through the
// static file server, including through symlinks/junctions planted inside the
// public folder and through case-insensitive (Windows) name matching.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createPublicGuard, normalizeRequestPath } = require('../lib/public-assets');

function sandbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'medcore-public-'));
  const publicDir = path.join(dir, 'public');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(path.join(publicDir, 'assets'), { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'backups'), { recursive: true });
  fs.writeFileSync(path.join(publicDir, 'index.html'), '<html></html>');
  fs.writeFileSync(path.join(publicDir, 'assets', 'app.css'), 'body{}');
  fs.writeFileSync(path.join(dataDir, 'radiology.db'), 'SQLite format 3');
  fs.writeFileSync(path.join(dataDir, 'backups', 'medcore-full-2026-01-01_10-00.zip'), 'PK');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, publicDir, dataDir };
}

test('normal paths are served, private names and segments are refused', (t) => {
  const { publicDir } = sandbox(t);
  const guard = createPublicGuard({ publicDir });

  assert.equal(guard.inspect('/index.html').blocked, false);
  assert.equal(guard.inspect('/assets/app.css').blocked, false);
  assert.equal(guard.inspect('/').blocked, false);

  for (const url of [
    '/radiology.db',
    '/data/radiology.db',
    '/assets/Radiology.DB',
    '/backups/x.zip',
    '/Backups/x.zip',
    '/data/BACKUPS/medcore-full-2026-01-01_10-00.zip',
    '/medcore-full-2026-01-01_10-00.zip',
    '/radiology-auto-2026-01-01.db',
    '/logs/service-host.log',
    '/radiology.db-wal',
    '/x.sha256'
  ]) {
    assert.equal(guard.inspect(url).blocked, true, `${url} must be refused`);
  }
});

test('encoded and backslash traversal variants are refused', (t) => {
  const { publicDir } = sandbox(t);
  const guard = createPublicGuard({ publicDir });

  assert.equal(normalizeRequestPath('/assets%2F..%2F..%2Fdata%2Fradiology.db'), '/assets/../../data/radiology.db');
  for (const url of [
    '/assets%2F..%2F..%2Fdata%2Fradiology.db',
    '/..%5C..%5Cdata%5Cbackups%5Cmedcore-full-2026-01-01_10-00.zip',
    '/assets/../../data/radiology.db',
    '/%2e%2e/%2e%2e/data/radiology.db',
    '/%00/radiology.db'
  ]) {
    assert.equal(guard.inspect(url).blocked, true, `${url} must be refused`);
  }
  // Malformed escapes cannot be guessed safely.
  assert.equal(guard.inspect('/%E0%A4%A').blocked, true);
});

test('a symlink or junction inside public that points at medical data is refused', (t) => {
  const { publicDir, dataDir } = sandbox(t);
  const guard = createPublicGuard({ publicDir });

  fs.symlinkSync(path.join(dataDir, 'backups', 'medcore-full-2026-01-01_10-00.zip'), path.join(publicDir, 'report.pdf'));
  fs.symlinkSync(path.join(dataDir, 'radiology.db'), path.join(publicDir, 'assets', 'logo.png'));
  fs.symlinkSync(path.join(dataDir, 'backups'), path.join(publicDir, 'gallery'));

  assert.deepEqual(
    [guard.inspect('/report.pdf').reason, guard.inspect('/report.pdf').blocked],
    ['symlink-escape', true]
  );
  assert.equal(guard.inspect('/assets/logo.png').blocked, true);
  assert.equal(guard.inspect('/gallery/medcore-full-2026-01-01_10-00.zip').blocked, true);
});

test('case-insensitive roots cannot be escaped on Windows paths', (t) => {
  const { dir } = sandbox(t);
  const publicDir = path.join(dir, 'PUBLIC');
  fs.renameSync(path.join(dir, 'public'), publicDir);
  const guard = createPublicGuard({ publicDir, platform: 'win32' });
  // Express/Windows may hand over the root in a different case than realpath.
  assert.equal(guard.inspect('/INDEX.HTML').blocked, false);
  assert.equal(guard.inspect('/assets/APP.CSS').blocked, false);
});
