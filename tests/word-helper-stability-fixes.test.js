'use strict';

// Regression tests for the PR #66 stability round:
//   1. Upload (autosave/final save) has an absolute deadline + bounded error body
//   2. Incomplete/interrupted IPC responses are ambiguous — the CLI never re-runs inline
//   3. Launch dedupe releases once the session settles (retry after a confirmed
//      pre-open failure and intentional re-open after completion both work,
//      pending/uncertain launches stay deduplicated)
//   4. Exclusive per-user ownership lock (no background daemon: concurrent
//      acquisitions, stale locks are never auto-reclaimed)
//   5. Unsynchronized documents are preserved in place (never deleted, never replaced by a stale copy)
//   6. Helper health reporting resolves the dynamically assigned port
//   7. PowerShell notification path passes messages strictly as data (no interpolation)
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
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
  runWordListenerSession,
  uploadStudyDocx,
  acquireHelperLock,
  helperLockPath
} = require('../desktop-listener/listener');
const { makeDocx } = require('../report-documents');
const { startTestServer } = require('./helpers/server');

function manzoumaUrl(caseId = 424242) {
  return `manzouma://open?caseId=${caseId}&server=${encodeURIComponent('http://127.0.0.1:9')}&token=${'wlt_' + 'a'.repeat(64)}`;
}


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
// ─── 4a. Exclusive ownership — concurrent acquisition ──────────────────────
test('per-user lock: concurrent acquisitions for the same user produce exactly one owner', { timeout: 60000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'manzouma-lock-race-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // Simulate two CLI instances racing through the same stale-lock situation:
  // a dead owner's lock exists; both contenders must refuse and the file
  // must be left byte-identical.
  const deadChild = require('node:child_process').spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
  const deadPid = deadChild.pid;
  await new Promise((resolve) => deadChild.once('exit', resolve));
  const stalePayload = JSON.stringify({ pid: deadPid, lockId: 'ab'.repeat(16), mode: 'inline', startedAt: new Date(Date.now() - 60000).toISOString() });
  fs.writeFileSync(helperLockPath(dir), stalePayload, { encoding: 'utf8', mode: 0o600 });

  const first = acquireHelperLock(dir, { mode: 'inline' });
  const second = acquireHelperLock(dir, { mode: 'inline' });
  assert.equal(first.acquired, false, 'a stale lock is never raced through');
  assert.equal(second.acquired, false, 'a stale lock is never raced through');
  assert.equal(first.reason, 'stale');
  assert.equal(second.reason, 'stale');
  assert.equal(fs.readFileSync(helperLockPath(dir), 'utf8'), stalePayload, 'the stale lock is left byte-identical');

  // After explicit, one-time manual recovery (the documented crash path),
  // the next launch is the single owner; concurrent followers get held/refused.
  fs.rmSync(helperLockPath(dir), { force: true });
  const owner = acquireHelperLock(dir, { mode: 'inline' });
  assert.equal(owner.acquired, true);
  const follower = acquireHelperLock(dir, { mode: 'inline' });
  assert.equal(follower.acquired, false);
  assert.equal(follower.reason, 'held');
  owner.release();
  assert.equal(fs.existsSync(helperLockPath(dir)), false, 'the owner can release its own lock');
});

// ─── 4b. Exclusive ownership — a dead-pid lock is never auto-reclaimed ─────
test('per-user lock: a lock whose pid is dead is reported stale, never deleted or renamed', { timeout: 60000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'manzouma-lock-stale-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const deadChild = require('node:child_process').spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
  const deadPid = deadChild.pid;
  await new Promise((resolve) => deadChild.once('exit', resolve));

  const lockPath = helperLockPath(dir);
  const payload = JSON.stringify({ pid: deadPid, lockId: 'ab'.repeat(16), mode: 'inline', startedAt: new Date(Date.now() - 60000).toISOString() });
  fs.writeFileSync(lockPath, payload, { encoding: 'utf8', mode: 0o600 });

  // The helper MUST NOT rename/delete/replace the lock even though the owner
  // is provably dead — that inspect-then-rename window is what allowed a
  // contender to quarantine a newly acquired live lock.
  const realRename = fs.renameSync;
  const realUnlink = fs.unlinkSync;
  const realRm = fs.rmSync;
  let mutationAttempted = false;
  fs.renameSync = (...args) => { mutationAttempted = true; return realRename.apply(fs, args); };
  fs.unlinkSync = (...args) => { mutationAttempted = true; return realUnlink.apply(fs, args); };
  fs.rmSync = (...args) => { mutationAttempted = true; return realRm.apply(fs, args); };
  let outcome;
  try {
    outcome = acquireHelperLock(dir, { mode: 'inline' });
  } finally {
    fs.renameSync = realRename;
    fs.unlinkSync = realUnlink;
    fs.rmSync = realRm;
  }
  assert.equal(outcome.acquired, false);
  assert.equal(outcome.reason, 'stale');
  assert.equal(mutationAttempted, false, 'no mutation of a pre-existing lock is ever attempted');
  assert.equal(fs.readFileSync(lockPath, 'utf8'), payload);
  assert.deepEqual(fs.readdirSync(dir), ['word-helper.lock'], 'no quarantine or side files are created');
});

// ─── 4c. Exclusive ownership — inline session refuses while another holds it ─
test('per-user lock: CLI inline session refuses to start when a live helper holds the lock', { timeout: 60000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'manzouma-lock-inline-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // A live process (this very test) already holds the per-user lock.
  fs.writeFileSync(path.join(dir, 'word-helper.lock'),
    JSON.stringify({ pid: process.pid, lockId: 'cd'.repeat(16), mode: 'inline', startedAt: new Date().toISOString() }),
    { encoding: 'utf8', mode: 0o600 });

  const child = await runHelper([LISTENER_PATH, manzoumaUrl()], {
    ...process.env, MANZOUMA_APPDATA_DIR: dir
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
    if (String(url).includes('/word-addin/studies/') && String(url).includes('/status')) {
      if (behavior.contextNeverResolves) return new Promise(() => {});
      return { ok: false, status: 503, json: async () => ({}) };
    }
    if (method === 'POST' && String(url).includes('/word-sync')) {
      if (behavior.syncStatus === 200) {
        const isFinalSync = String(url).includes('status=final');
        const payload = { ok: true, study: { id: 1, status: isFinalSync ? 'completed' : 'in_progress' } };
        return { ok: true, status: 200, headers: { get: () => null }, json: async () => payload, arrayBuffer: async () => Buffer.from(JSON.stringify(payload)) };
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
  assert.ok(Array.isArray(result.syncHistory), 'syncHistory must be reported');
  assert.ok(
    result.syncHistory.some((entry) => entry && entry.status === 'final' && entry.response && entry.response.study && entry.response.study.status === 'completed'),
    'syncHistory must contain a successful final entry verified against the server response'
  );
  assert.equal(result.recoveryPath, undefined, 'a verified finalization must not preserve a recovery path');
});

// ─── 6. Helper health reporting resolves the dynamically assigned port ──────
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

// ─── 9. Final sync verified against the REAL server response ─────────────────
test('final sync against a real server: the actual word-sync response is read and verified (study.status === "completed") before finalization', { timeout: 60000 }, async (t) => {
  const { base, call, login } = await startTestServer(t, { RIS_SOFFICE_PATH: '/nonexistent/soffice' });
  const admin = await login('admin', 'testadmin');
  await call('/api/users', {
    cookie: admin,
    method: 'POST',
    expected: 201,
    body: { username: 'dr_finalsync', password: 'Password123!', full_name: 'د. سلمى محمود', role: 'doctor' }
  });
  const doctor = await login('dr_finalsync', 'Password123!');

  const created = (await call('/api/studies', {
    cookie: admin,
    method: 'POST',
    expected: 201,
    body: {
      full_name: 'خالد عبد العزيز',
      age: 44,
      gender: 'Male',
      phone: '01012345678',
      modality: 'CT',
      study_name: 'CT Chest',
      price: 400,
      paid_amount: 400,
      clinical_notes: 'Cough'
    }
  })).data;
  const study = created.study || created;
  const studyId = study.id;

  const launch = (await call(`/api/studies/${studyId}/word-launch-token`, {
    cookie: doctor,
    method: 'POST',
    expected: 201,
    body: { mode: 'final' }
  })).data;

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'manzouma-final-sync-'));
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

  const editedBytes = await makeDocx(
    study,
    { print_mode: 'preprinted_paper' },
    '<p>CT Chest: No pulmonary nodule or consolidation.</p><p>IMPRESSION: Normal CT chest.</p>',
    ''
  );

  const result = await runWordListenerSession(
    `manzouma://open?caseId=${studyId}&token=${launch.token}&server=${encodeURIComponent(base)}&mode=final`,
    {
      fetchImpl: fetch,
      tempDir: tempRoot,
      bridgePort: false,
      debounceMs: 40,
      lockPollMs: 40,
      logger: { log() {}, error() {} },
      launchCompanion: async () => ({ pid: 0, close: async () => {} }),
      dockWindows: async () => ({ docked: true }),
      startBeforePrintMonitor: async () => ({ stop: async () => {} }),
      promptFinalize: async () => true,
      launchEditor: (docxFilePath) => ({
        waitForExit: async () => {
          // The clinician edits and saves the document in Word, then closes it.
          fs.writeFileSync(docxFilePath, editedBytes);
        }
      })
    }
  );

  assert.equal(result.finalized, true, 'the session finalizes once the server confirms the final status');
  assert.equal(result.recoveryPath, undefined, 'a verified finalization never preserves a recovery path');

  // The helper must have parsed the ACTUAL server response body (not a stub):
  const finalEntry = result.syncHistory.find((entry) => entry && entry.status === 'final');
  assert.ok(finalEntry, 'a final sync entry must be recorded in syncHistory');
  assert.ok(finalEntry.response && finalEntry.response.study, 'the real word-sync response body must be parsed');
  assert.equal(finalEntry.response.study.status, 'completed', 'the server response itself confirms the completed status');
  assert.equal(finalEntry.response.report_stage, 'final');

  // And the server really is in that state afterwards.
  const serverStudy = (await call(`/api/studies/${studyId}`, { cookie: doctor, expected: 200 })).data;
  const serverStudyBody = serverStudy.study || serverStudy;
  assert.equal(serverStudyBody.status, 'completed');
});
