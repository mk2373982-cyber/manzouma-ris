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
