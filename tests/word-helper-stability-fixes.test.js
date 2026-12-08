'use strict';

// Regression tests for the PR #66 stability round:
//   1. Upload (autosave/final save) has an absolute deadline + bounded error body
//   2. Incomplete/interrupted IPC responses are ambiguous — the CLI never re-runs inline
//   3. Launch dedupe releases once the session settles (retry after a confirmed
//      pre-open failure and intentional re-open after completion both work,
//      pending/uncertain launches stay deduplicated)
//   4. Exclusive per-user daemon/session ownership lock (startup races, stale
//      locks, inline-vs-daemon exclusion)
//   5. Unsynchronized documents are preserved in place (never deleted, never replaced by a stale copy)
//   6. Helper health reporting resolves the dynamically assigned port
//   7. PowerShell notification path passes messages strictly as data (no interpolation)
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { execFile } = require('node:child_process');

function runHelper(args, env, timeoutMs = 20000) {
  return new Promise((resolve) => {
    execFile(process.execPath, args, { env, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        resolve({
          status: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
          signal: error && error.signal ? error.signal : null,
          stdout: String(stdout || ''),
          stderr: String(stderr || '')
        });
      });
  });
}

const ROOT_DIR = path.resolve(__dirname, '..');
const LISTENER_PATH = path.join(ROOT_DIR, 'desktop-listener', 'listener.js');

const {
  startBackgroundHelperDaemon,
  runWordListenerSession,
  uploadStudyDocx,
  deriveDaemonPort
} = require('../desktop-listener/listener');
const { startTestServer } = require('./helpers/server');

function manzoumaUrl(caseId = 424242, launchId = '') {
  const base = `manzouma://open?caseId=${caseId}&server=${encodeURIComponent('http://127.0.0.1:9')}&token=${'wlt_' + 'a'.repeat(64)}`;
  return launchId ? `${base}&launchId=${launchId}` : base;
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const p = probe.address().port;
      probe.close(() => resolve(p));
    });
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ─── 1. Uploads are absolutely bounded ──────────────────────────────────────
test('uploadStudyDocx: never-resolving server hits the absolute deadline; oversized error body yields the generic message', { timeout: 30000 }, async () => {
  // (a) fetch that ignores the abort signal entirely — the deadline race
  // must still settle the promise.
  const never = uploadStudyDocx({
    serverOrigin: 'http://127.0.0.1:9',
    caseId: 7,
    token: 'wlt_' + 'a'.repeat(64),
    docxBytes: Buffer.from('payload'),
    status: 'draft',
    fetchImpl: () => new Promise(() => {}),
    deadlineMs: 80
  });
  await assert.rejects(never, /sync timed out/i);

  // (b) HTTP 503 with an oversized error body — the clinician sees the
  // generic status message, never a truncated dump of the server's payload.
  await assert.rejects(
    uploadStudyDocx({
      serverOrigin: 'http://127.0.0.1:9',
      caseId: 7,
      token: 'wlt_' + 'a'.repeat(64),
      docxBytes: Buffer.from('payload'),
      status: 'final',
      fetchImpl: async () => ({
        ok: false,
        status: 503,
        headers: { get: () => null },
        arrayBuffer: async () => Buffer.alloc(200 * 1024, 65)
      }),
      deadlineMs: 2000
    }),
    /HTTP 503/
  );

  // (c) slow-drip success body — headers arrive, body never does.
  await assert.rejects(
    uploadStudyDocx({
      serverOrigin: 'http://127.0.0.1:9',
      caseId: 7,
      token: 'wlt_' + 'a'.repeat(64),
      docxBytes: Buffer.from('payload'),
      status: 'draft',
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: { get: () => null },
        body: { getReader: () => ({ read: () => new Promise(() => {}), cancel: async () => {} }) }
      }),
      deadlineMs: 80
    }),
    /sync timed out/i
  );
});

// ─── 2. Ambiguous delivery never triggers an inline re-run ──────────────────
test('interrupted IPC response (accept-then-reset) is ambiguous — CLI refuses inline, never re-executes', { timeout: 60000 }, async (t) => {
  // A responder that proves knowledge of the user-scoped secret for the
  // handshake (so the CLI WOULD hand the command to it) but then accepts
  // /open and resets the connection without answering.
  const secret = 'e'.repeat(64);
  const sawOpen = [];
  const fake = net.createServer((socket) => {
    let buf = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const text = buf.toString('utf8');
      if (text.includes('GET /health')) {
        const body = JSON.stringify({ ok: true, service: 'manzouma-word-helper', version: '1.0.0' });
        socket.write(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`, () => socket.end());
        return;
      }
      if (text.includes('POST /handshake')) {
        const match = text.match(/"nonce"\s*:\s*"([0-9a-fA-Fx]+)"/);
        const nonce = match ? String(match[1]).toLowerCase() : '';
        const proof = crypto.createHmac('sha256', Buffer.from(secret, 'hex')).update(nonce).digest('hex');
        const body = JSON.stringify({ ok: true, proof });
        socket.write(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`, () => socket.end());
        return;
      }
      if (text.includes('POST /open')) {
        sawOpen.push(1);
        socket.destroy();   // accept, then reset without any HTTP response
      }
    });
  });
  await new Promise((resolve) => fake.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => fake.close(resolve)));
  const fakePort = fake.address().port;

  const appDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'manzouma-ambi-test-'));
  t.after(() => fs.rmSync(appDataDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(appDataDir, 'daemon-auth.json'),
    JSON.stringify({ token: secret, pid: process.pid, port: fakePort, createdAt: new Date().toISOString() }),
    { encoding: 'utf8', mode: 0o600 });

  const child = await runHelper([LISTENER_PATH, manzoumaUrl()], {
    ...process.env, MANZOUMA_APPDATA_DIR: appDataDir, MANZOUMA_DAEMON_PORT: String(fakePort)
  });
  assert.equal(sawOpen.length, 1, 'the command must be delivered exactly once');
  assert.notEqual(child.status, 0, 'ambiguous delivery must not fall back to an inline session');
  assert.match(String(child.stdout) + String(child.stderr), /لن يتم تكرار التنفيذ/, 'the CLI must refuse to auto-repeat the command');
  const logFile = path.join(appDataDir, 'logs', 'word-helper.log');
  const log = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
  assert.equal(/No daemon listening — running inline/.test(log), false, 'inline fallback must NOT trigger after an ambiguous delivery');
});

// ─── 3. Launch dedupe releases when the session settles ─────────────────────
test('launch dedupe: pending/uncertain launches are deduplicated; settled launches release (pre-open failure and completion re-open)', { timeout: 60000 }, async (t) => {
  const appDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'manzouma-launch-test-'));
  t.after(() => fs.rmSync(appDataDir, { recursive: true, force: true }));

  let releaseGate = () => {};
  const gate = new Promise((resolve) => { releaseGate = resolve; });
  const runner = { calls: 0, mode: 'pending' };
  const sessionRunner = async () => {
    runner.calls += 1;
    if (runner.mode === 'pending') return gate;
    if (runner.mode === 'fail') throw new Error('pre-open failure: download exploded');
    return { ok: true };
  };

  const daemon = await startBackgroundHelperDaemon({
    appDataDir, port: 0, enableTray: false, silentConsole: true, sessionRunner
  });
  t.after(async () => { await daemon.close(); });
  const authToken = JSON.parse(fs.readFileSync(path.join(appDataDir, 'daemon-auth.json'), 'utf8')).token;

  const url = manzoumaUrl(5150, 'launch-intent-abc123');
  const postOpen = () => fetch(`http://127.0.0.1:${daemon.port}/open`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${authToken}` },
    body: JSON.stringify({ url, cmdId: crypto.randomBytes(12).toString('hex') })
  }).then(async (res) => ({ status: res.status, body: await res.json() }));

  // Pending launch: the first click is accepted; a retried click while the
  // session is still pending/uncertain is acknowledged without re-executing.
  const first = await postOpen();
  assert.equal(first.status, 202);
  assert.equal(runner.calls, 1);
  const dupe = await postOpen();
  assert.equal(dupe.status, 202);
  assert.equal(dupe.body.duplicate, true);
  assert.equal(runner.calls, 1, 'pending/uncertain launch must be deduplicated');

  // Let the session settle successfully — the launch is now CONSUMED.
  runner.mode = 'success';
  releaseGate();
  await sleep(400);
  const reopen = await postOpen();
  assert.equal(reopen.body.duplicate !== true, true, 'after completion, an intentional new open must execute');
  assert.equal(runner.calls, 2);

  // Pre-open failure: a confirmed failure must release the entry so the
  // clinician's retry is honoured.
  runner.mode = 'fail';
  const failUrl = manzoumaUrl(5151, 'launch-intent-def456');
  const postFail = () => fetch(`http://127.0.0.1:${daemon.port}/open`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${authToken}` },
    body: JSON.stringify({ url: failUrl, cmdId: crypto.randomBytes(12).toString('hex') })
  }).then(async (res) => ({ status: res.status, body: await res.json() }));
  const failFirst = await postFail();
  assert.equal(failFirst.status, 202);
  assert.equal(failFirst.body.duplicate !== true, true);
  await sleep(400);
  const failRetry = await postFail();
  assert.equal(failRetry.body.duplicate !== true, true, 'retry after a confirmed pre-open failure must re-execute');
  assert.equal(runner.calls, 4);
});

// ─── 4a. Exclusive ownership — concurrent daemon startup ────────────────────
test('per-user lock: concurrent daemon starts for the same user produce exactly one owner', { timeout: 60000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'manzouma-lock-race-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const [a, b] = await Promise.all([
    startBackgroundHelperDaemon({ appDataDir: dir, port: 0, enableTray: false, silentConsole: true }),
    startBackgroundHelperDaemon({ appDataDir: dir, port: 0, enableTray: false, silentConsole: true })
  ]);
  const owners = [a, b].filter((d) => d.alreadyRunning === false);
  const followers = [a, b].filter((d) => d.alreadyRunning === true);
  assert.equal(owners.length, 1, 'exactly one daemon may own the user session');
  assert.equal(followers.length, 1, 'the loser must detect the winner, not duplicate it');
  assert.equal(owners[0].port, followers[0].port, 'both must agree on the winner port');
  await owners[0].close();

  // After the owner closes, the lock is released and a fresh daemon starts.
  const c = await startBackgroundHelperDaemon({ appDataDir: dir, port: 0, enableTray: false, silentConsole: true });
  t.after(async () => { await c.close(); });
  assert.equal(c.alreadyRunning, false);
  assert.ok(c.port > 0);
});

// ─── 4b. Exclusive ownership — stale lock reclaim ───────────────────────────
test('per-user lock: a lock whose pid is dead is reclaimed', { timeout: 60000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'manzouma-lock-stale-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const deadChild = require('node:child_process').spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
  const deadPid = deadChild.pid;
  await new Promise((resolve) => deadChild.once('exit', resolve));

  fs.writeFileSync(path.join(dir, 'word-helper.lock'),
    JSON.stringify({ pid: deadPid, lockId: 'ab'.repeat(16), mode: 'daemon', startedAt: new Date(Date.now() - 60000).toISOString() }),
    { encoding: 'utf8', mode: 0o600 });

  const daemon = await startBackgroundHelperDaemon({ appDataDir: dir, port: 0, enableTray: false, silentConsole: true });
  t.after(async () => { await daemon.close(); });
  assert.equal(daemon.alreadyRunning, false, 'a dead owner must not block the next daemon');
  assert.ok(daemon.port > 0);
});

// ─── 4c. Exclusive ownership — inline session refuses while another holds it ─
test('per-user lock: CLI inline session refuses to start when a live helper holds the lock', { timeout: 60000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'manzouma-lock-inline-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // A live process (this very test) already holds the per-user lock.
  fs.writeFileSync(path.join(dir, 'word-helper.lock'),
    JSON.stringify({ pid: process.pid, lockId: 'cd'.repeat(16), mode: 'inline', startedAt: new Date().toISOString() }),
    { encoding: 'utf8', mode: 0o600 });

  const refusedPort = await freePort();   // nothing listens there → inline would normally run
  const child = await runHelper([LISTENER_PATH, manzoumaUrl()], {
    ...process.env, MANZOUMA_APPDATA_DIR: dir, MANZOUMA_DAEMON_PORT: String(refusedPort)
  });
  assert.notEqual(child.status, 0, 'inline session must refuse while a live helper holds the lock');
  assert.match(String(child.stdout) + String(child.stderr), /قيد التشغيل أو قيد البدء/, 'the refusal must explain the concurrent helper session');
  // The lock file (ours) must NOT have been removed by the refused CLI.
  assert.ok(fs.existsSync(path.join(dir, 'word-helper.lock')), 'the refused CLI must not delete the owner\'s lock');
});

// ─── 5. Unsynchronized work is preserved, never deleted ─────────────────────
const FAKE_DOCX = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('initial-docx-payload')]);

function sessionFetchImpl(behavior) {
  return async (url, opts = {}) => {
    const method = opts.method || 'GET';
    if (method === 'GET' && String(url).includes('/word-report')) {
      return { ok: true, status: 200, headers: { get: () => null }, arrayBuffer: async () => FAKE_DOCX };
    }
    if (String(url).includes('/word-addin/studies/') && String(url).includes('/context')) {
      if (behavior.contextNeverResolves) return new Promise(() => {});
      return { ok: false, status: 503, json: async () => ({}) };
    }
    if (method === 'POST' && String(url).includes('/word-sync')) {
      if (behavior.syncStatus === 200) {
        return { ok: true, status: 200, json: async () => ({ ok: true, study: { id: 1, status: 'in_progress' } }) };
      }
      return { ok: false, status: 500, headers: { get: () => null }, json: async () => ({ error: 'server exploded' }), arrayBuffer: async () => Buffer.from(JSON.stringify({ error: 'server exploded' })) };
    }
    throw new Error(`unexpected fetch ${method} ${url}`);
  };
}

test('final sync failure preserves the authoritative edited DOCX in place (never a stale recovery copy)', { timeout: 60000 }, async (t) => {
  const appDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'manzouma-recover-'));
  t.after(() => fs.rmSync(appDataDir, { recursive: true, force: true }));

  let capturedDocx = '';
  const edited = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('clinician-edited-content')]);
  const result = await runWordListenerSession(
    { caseId: 88, token: 'wlt_' + 'b'.repeat(64), serverOrigin: 'http://127.0.0.1:9', mode: 'ask' },
    {
      appDataDir,
      silentConsole: true,
      bridgePort: false,
      debounceMs: 25,
      lockPollMs: 20,
      fetchImpl: sessionFetchImpl({ syncStatus: 500 }),
      launchEditor: async (docxPath) => {
        capturedDocx = docxPath;
        fs.writeFileSync(docxPath, edited);   // the clinician edited the document
        return { waitForExit: async () => {} };
      },
      launchCompanion: async () => ({ pid: 0, close: async () => {} }),
      dockWindows: async () => true,
      startBeforePrintMonitor: async () => ({ stop: async () => {} }),
      promptFinalize: async () => false
    }
  );
  assert.equal(result.finalized, false);
  assert.ok(result.recoveryPath, 'a recovery path must be reported when the final sync fails');
  // The AUTHORITATIVE document — the one Word has been editing — must still be
  // exactly where it was; no stale copy may be moved or deleted underneath it.
  assert.equal(result.recoveryPath, path.dirname(capturedDocx), 'recovery path must be the live session directory, not a stale copy');
  assert.ok(fs.existsSync(capturedDocx), 'the live DOCX must remain in place while/after Word fails to sync');
  assert.deepEqual(fs.readFileSync(capturedDocx), edited, 'the live DOCX must contain the clinician\'s edits');
});

test('an unexpected session exception preserves the working DOCX in place', { timeout: 60000 }, async (t) => {
  const appDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'manzouma-recover-exc-'));
  t.after(() => fs.rmSync(appDataDir, { recursive: true, force: true }));

  let capturedDocx = '';
  await assert.rejects(
    runWordListenerSession(
      { caseId: 89, token: 'wlt_' + 'b'.repeat(64), serverOrigin: 'http://127.0.0.1:9', mode: 'ask' },
      {
        appDataDir,
        silentConsole: true,
        bridgePort: false,
        debounceMs: 25,
        lockPollMs: 20,
        fetchImpl: sessionFetchImpl({ syncStatus: 200 }),
        launchEditor: async (docxPath) => { capturedDocx = docxPath; throw new Error('word failed to open'); },
        startBeforePrintMonitor: async () => ({ stop: async () => {} }),
        promptFinalize: async () => false
      }
    ),
    /word failed to open/
  );
  assert.ok(capturedDocx, 'the editor must have received the DOCX path');
  assert.ok(fs.existsSync(capturedDocx), 'the working DOCX must not be deleted on the exception path');
  assert.ok(fs.existsSync(path.dirname(capturedDocx)), 'the live session directory must remain on disk');
  assert.deepEqual(fs.readFileSync(capturedDocx), FAKE_DOCX, 'the working DOCX must keep its bytes');
});

test('post-close server context check is absolutely bounded (never pins finalize)', { timeout: 60000 }, async (t) => {
  const appDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'manzouma-ctx-'));
  t.after(() => fs.rmSync(appDataDir, { recursive: true, force: true }));

  const result = await runWordListenerSession(
    { caseId: 90, token: 'wlt_' + 'b'.repeat(64), serverOrigin: 'http://127.0.0.1:9', mode: 'final' },
    {
      appDataDir,
      silentConsole: true,
      bridgePort: false,
      debounceMs: 25,
      lockPollMs: 20,
      contextDeadlineMs: 150,   // the context endpoint never answers; the race must win
      fetchImpl: sessionFetchImpl({ contextNeverResolves: true, syncStatus: 200 }),
      launchEditor: async () => ({ waitForExit: async () => {} }),
      launchCompanion: async () => ({ pid: 0, close: async () => {} }),
      dockWindows: async () => true,
      startBeforePrintMonitor: async () => ({ stop: async () => {} }),
      promptFinalize: async () => true
    }
  );
  assert.equal(result.finalized, true, 'finalize proceeds normally when the context check times out');
});

// ─── 6. Helper health reporting resolves the dynamically assigned port ──────
test('/api/health word_helper resolves the recorded per-user daemon port', { timeout: 90000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'manzouma-health-rec-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const daemon = await startBackgroundHelperDaemon({ appDataDir: dir, port: 0, enableTray: false, silentConsole: true });
  t.after(async () => { await daemon.close(); });

  const { call } = await startTestServer(t, {
    RIS_SOFFICE_PATH: '/nonexistent/soffice',
    MANZOUMA_APPDATA_DIR: dir,
    LOCALAPPDATA: dir
  });
  const health = await call('/api/health');
  const wordHelper = health.data && health.data.services && health.data.services.word_helper;
  assert.ok(wordHelper, 'health payload must include services.word_helper');
  assert.equal(wordHelper.port, daemon.port, 'health must probe the daemon-recorded port, not the retired fixed port');
  assert.equal(wordHelper.source, 'recorded');
  assert.equal(wordHelper.reachable, true);
  assert.equal(wordHelper.status, 'online');
});

test('/api/health word_helper falls back to the derived per-user port when nothing is recorded', { timeout: 90000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'manzouma-health-derived-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const { call } = await startTestServer(t, {
    RIS_SOFFICE_PATH: '/nonexistent/soffice',
    MANZOUMA_APPDATA_DIR: dir,
    LOCALAPPDATA: dir   // makes the derivation path deterministic on non-Windows too
  });
  const health = await call('/api/health');
  const wordHelper = health.data && health.data.services && health.data.services.word_helper;
  assert.ok(wordHelper, 'health payload must include services.word_helper');
  assert.equal(wordHelper.port, deriveDaemonPort(dir), 'derived port must match the helper derivation exactly');
  assert.equal(wordHelper.source, 'derived');
  assert.equal(wordHelper.reachable, false);
  assert.equal(wordHelper.status, 'not_running');
});

// ─── 7. PowerShell path carries messages strictly as data ───────────────────
test('notification path: the -EncodedCommand script is a fixed constant; title/message travel via environment only', () => {
  const source = fs.readFileSync(LISTENER_PATH, 'utf8');
  assert.equal(source.includes('psSingleQuotedLiteral'), false, 'string-interpolated PowerShell literals must be gone');
  const scriptStart = source.indexOf('const FIXED_NOTIFY_PS_SCRIPT');
  assert.ok(scriptStart > 0, 'fixed notification script constant must exist');
  const scriptEnd = source.indexOf('].join', scriptStart);
  const scriptBlock = source.slice(scriptStart, scriptEnd);
  assert.equal(scriptBlock.includes('${'), false, 'the fixed script must contain zero template interpolation');
  assert.ok(source.includes('MANZOUMA_NOTIFY_MESSAGE'), 'message must be passed via the environment');
  assert.ok(source.includes('MANZOUMA_NOTIFY_TITLE'), 'title must be passed via the environment');
  assert.equal(source.match(/defaultPromptFinalize[\s\S]*?\$\{Number\(caseId\)\}/), null, 'caseId must not be interpolated into the finalize script');
  assert.ok(source.includes('MANZOUMA_CASE_ID'), 'caseId must be passed via the environment');
});
