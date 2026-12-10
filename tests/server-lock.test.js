'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { acquireServerLock, readLock, isProcessAlive } = require('../lib/server-lock');

function tempLock(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'medcore-lock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'medcore-server.lock');
}

function spawnSleeper() {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  return child;
}

test('a lock file prevents duplicate server instances and is released cleanly', (t) => {
  const lockPath = tempLock(t);
  const first = acquireServerLock({ lockPath, port: 3100 });
  assert.equal(first.acquired, true);
  const record = readLock(lockPath);
  assert.equal(record.pid, process.pid);
  assert.equal(record.port, 3100);

  // A second instance in this same process would overwrite the lock; simulate a
  // different live owner instead.
  const other = spawnSleeper();
  t.after(() => other.kill());
  fs.writeFileSync(lockPath, JSON.stringify({ pid: other.pid, port: 3100, started_at: new Date().toISOString() }));
  assert.throws(() => acquireServerLock({ lockPath, port: 3100 }), /يوجد خادم MedCore آخر يعمل بالفعل/);

  // Released lock can be re-acquired, and release must not delete somebody's else lock.
  fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, port: 3100 }));
  first.release();
  assert.equal(fs.existsSync(lockPath), false);
  const second = acquireServerLock({ lockPath, port: 3100 });
  assert.equal(second.acquired, true);
  fs.writeFileSync(lockPath, JSON.stringify({ pid: other.pid, port: 3100 }));
  second.release();
  assert.ok(fs.existsSync(lockPath), 'release must not remove a lock owned by another PID');
  fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, port: 3100 }));
});

test('a stale lock from a dead process is taken over automatically', (t) => {
  const lockPath = tempLock(t);
  const dead = spawnSleeper();
  const deadPid = dead.pid;
  dead.kill();
  // Wait for the OS to reap the child.
  return new Promise((resolve) => dead.once('exit', resolve)).then(() => {
    fs.writeFileSync(lockPath, JSON.stringify({ pid: deadPid, port: 3100, started_at: '2020-01-01T00:00:00.000Z' }));
    assert.equal(isProcessAlive(deadPid), false);
    const lock = acquireServerLock({ lockPath, port: 3100 });
    assert.equal(lock.acquired, true);
    assert.equal(lock.stale_takeover, true);
    assert.equal(readLock(lockPath).pid, process.pid);
    lock.release();
  });
});

test('a corrupt lock file does not block startup', (t) => {
  const lockPath = tempLock(t);
  fs.writeFileSync(lockPath, '{not json');
  const lock = acquireServerLock({ lockPath, port: 3100 });
  assert.equal(lock.acquired, true);
  assert.equal(readLock(lockPath).pid, process.pid);
  lock.release();
});

test('a lock file that is still being written is never stolen from the writer', (t) => {
  const lockPath = tempLock(t);
  // Simulates a competitor that has created the file but has not written its
  // record yet (filesystems without hard links fall back to open()+write()).
  fs.writeFileSync(lockPath, '');
  const startedAt = Date.now();
  assert.throws(
    () => acquireServerLock({ lockPath, port: 3100 }),
    (err) => err.code === 'INSTANCE_RUNNING' && err.existing === null
  );
  assert.ok(Date.now() - startedAt >= 1000, 'the guard must wait before refusing, not delete on sight');
  assert.equal(fs.readFileSync(lockPath, 'utf8'), '', 'the in-progress lock must be left untouched');
});

test('eight processes racing for the same lock: exactly one becomes the server', async (t) => {
  const lockPath = tempLock(t);
  const script = `
    const { acquireServerLock } = require(${JSON.stringify(path.resolve(__dirname, '../lib/server-lock'))});
    try {
      const lock = acquireServerLock({ lockPath: ${JSON.stringify(lockPath)}, port: 3100 });
      process.stdout.write('ACQUIRED');
      setTimeout(() => { lock.release(); }, 400);
    } catch (err) {
      process.stdout.write('DENIED');
    }
  `;
  const children = Array.from({ length: 8 }, () => spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'ignore'] }));
  const results = await Promise.all(children.map((child) => new Promise((resolve) => {
    let out = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.once('exit', () => resolve(out.trim()));
  })));
  assert.equal(results.filter((value) => value === 'ACQUIRED').length, 1, `exactly one winner expected, got ${JSON.stringify(results)}`);
  assert.equal(results.filter((value) => value === 'DENIED').length, 7);
});
