'use strict';

// Focused regression tests for the PR #66 stabilization round (round 4).
// Pins the functional contracts that round added — no cosmetic assertions:
//   A. The exclusive session lock / session lifecycle is held until THIS
//      document is confirmed closed — including when companion initialization
//      fails — and the helper never ends the session early while Word may
//      still hold the document (fail-safe).
//   B. A failed initial download advertises NO recovery copy (none exists).
//   C. The stale-lock refusal names the COMPLETE absolute lock path (never
//      truncated by the 240-char server-message slice).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  runWordListenerSession,
  buildStaleLockNotice,
  helperLockPath
} = require('../desktop-listener/listener');

const ROOT_DIR = path.resolve(__dirname, '..');
const FAKE_DOCX = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('initial-docx-payload')]);
const EDITED_DOCX = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('clinician-edited-content')]);

function freshAppDataDir(t, tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `manzouma-stabilize-${tag}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function baseFetch(behavior = {}) {
  const syncLog = [];
  const impl = async (url, opts = {}) => {
    const method = opts.method || 'GET';
    const u = String(url);
    if (method === 'GET' && u.includes('/word-report')) {
      if (behavior.downloadFails) {
        throw new Error('connect ECONNREFUSED 127.0.0.1:9');
      }
      return { ok: true, status: 200, headers: { get: () => null }, arrayBuffer: async () => FAKE_DOCX };
    }
    if (u.includes('/word-addin/studies/') && u.includes('/status')) {
      // Study still in progress — never triggers the remote-completion path.
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        arrayBuffer: async () => Buffer.from(JSON.stringify({ study: { id: 1, status: 'in_progress', report_stage: 'draft' } }))
      };
    }
    if (method === 'POST' && u.includes('/word-sync')) {
      syncLog.push(u);
      if (behavior.syncStatus === 200 || !behavior.syncStatus) {
        const isFinalSync = String(u).includes('status=final');
        const finalPayload = { ok: true, study: { id: 1, status: isFinalSync ? 'completed' : 'in_progress', report_stage: isFinalSync ? 'final' : 'draft' } };
        return { ok: true, status: 200, headers: { get: () => null }, json: async () => finalPayload, arrayBuffer: async () => Buffer.from(JSON.stringify(finalPayload)) };
      }
      return { ok: false, status: 500, headers: { get: () => null }, json: async () => ({ error: 'server exploded' }), arrayBuffer: async () => Buffer.from(JSON.stringify({ error: 'server exploded' })) };
    }
    throw new Error(`unexpected fetch ${method} ${u}`);
  };
  impl.syncLog = syncLog;
  return impl;
}

function sessionOptions(appDataDir, extra) {
  return {
    appDataDir,
    silentConsole: true,
    // Ephemeral loopback COM bridge so the companion path is actually
    // exercised (with bridgePort:false there is no companion launch at all).
    bridgePort: 0,
    debounceMs: 25,
    lockPollMs: 20,
    exitGraceMs: 0,
    dockWindows: async () => true,
    startBeforePrintMonitor: async () => ({ stop: async () => {} }),
    promptFinalize: async () => false,
    ...extra
  };
}

function readLog(appDataDir) {
  const logFile = path.join(appDataDir, 'logs', 'word-helper.log');
  return fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
}

// ─── A. Companion-failure / closure confirmation ────────────────────────────

test('companion initialization failure never ends the session early: the lock is held until THIS document is confirmed closed, then it completes normally', { timeout: 60000 }, async (t) => {
  const appDataDir = freshAppDataDir(t, 'companion-fail');
  let capturedDocx = '';
  let closeWord;                       // test controls when "Word closes"
  const wordClosed = new Promise((resolve) => { closeWord = resolve; });
  let sessionDirName = '';
  const fetchImpl = baseFetch({ syncStatus: 200 });

  const sessionPromise = runWordListenerSession(
    { caseId: 901, token: 'wlt_' + 'c'.repeat(64), serverOrigin: 'http://127.0.0.1:9', mode: 'draft' },
    sessionOptions(appDataDir, {
      fetchImpl,
      launchEditor: (docxPath, ctx) => {
        capturedDocx = docxPath;
        sessionDirName = ctx.sessionDir;
        // The clinician is editing in Word — the ~$ lock file exists…
        fs.writeFileSync(path.join(ctx.sessionDir, '~$Report_Case_901.docx'), 'word-lock');
        return { waitForExit: () => wordClosed };
      },
      launchCompanion: async () => { throw new Error('companion renderer crashed'); }
    })
  );

  // While Word holds the document, the session MUST NOT settle — even though
  // the companion failed to initialize (previously this path threw out of the
  // session and the CLI released the exclusive lock while Word was still open).
  await new Promise((r) => setTimeout(r, 200));
  let settled = false;
  sessionPromise.then(() => { settled = true; }, () => { settled = true; });
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(settled, false, 'the session must stay open — the exclusive lock is never released early');
  assert.ok(capturedDocx && fs.existsSync(capturedDocx), 'the DOCX Word is editing is untouched');

  const logDuringOpen = readLog(appDataDir);
  assert.match(logDuringOpen, /Companion initialization failed/, 'the companion failure is logged, not swallowed');

  // The clinician saves & closes Word: the ~$ lock disappears and the editor
  // process exits — only NOW may the session end.
  for (const entry of fs.readdirSync(sessionDirName)) {
    if (entry.startsWith('~$')) fs.rmSync(path.join(sessionDirName, entry), { force: true });
  }
  closeWord();

  const result = await sessionPromise;
  assert.equal(result.caseId, 901);
  assert.equal(result.recoveryPath, undefined, 'nothing to preserve: no unsynchronized local edits exist');
});

test('companion initialization failure + final sync failure still preserves the authoritative edited DOCX in place', { timeout: 60000 }, async (t) => {
  const appDataDir = freshAppDataDir(t, 'companion-fail-preserve');
  let capturedDocx = '';
  const fetchImpl = baseFetch({ syncStatus: 500 });   // every upload rejected

  const sessionPromise = runWordListenerSession(
    { caseId: 902, token: 'wlt_' + 'd'.repeat(64), serverOrigin: 'http://127.0.0.1:9', mode: 'draft' },
    sessionOptions(appDataDir, {
      fetchImpl,
      launchEditor: (docxPath) => {
        capturedDocx = docxPath;
        fs.writeFileSync(docxPath, EDITED_DOCX);   // clinician edited the document
        return { waitForExit: async () => {} };
      },
      launchCompanion: async () => { throw new Error('companion binary missing'); }
    })
  );

  const result = await sessionPromise;
  assert.equal(result.recoveryPath, path.dirname(capturedDocx), 'the live session directory is preserved and reported');
  assert.ok(fs.existsSync(capturedDocx), 'the edited DOCX is never deleted');
  assert.deepEqual(fs.readFileSync(capturedDocx), EDITED_DOCX, 'the authoritative edited bytes survive in place');

  const log = readLog(appDataDir);
  assert.match(log, /Companion initialization failed/, 'the companion failure is logged');
  assert.match(log, /preserved in place/, 'the unsynchronized document preservation is logged at its exact path');
});

test('docking failure after a successful companion launch never crashes the session and the lock is still held until the document closes', { timeout: 60000 }, async (t) => {
  const appDataDir = freshAppDataDir(t, 'dock-fail');
  let sessionDirName = '';
  let closeWord;
  const wordClosed = new Promise((resolve) => { closeWord = resolve; });
  const fetchImpl = baseFetch({ syncStatus: 200 });

  const sessionPromise = runWordListenerSession(
    { caseId: 903, token: 'wlt_' + 'e'.repeat(64), serverOrigin: 'http://127.0.0.1:9', mode: 'draft' },
    sessionOptions(appDataDir, {
      fetchImpl,
      launchEditor: (_docxPath, ctx) => {
        sessionDirName = ctx.sessionDir;
        fs.writeFileSync(path.join(ctx.sessionDir, '~$Report_Case_903.docx'), 'word-lock');
        return { waitForExit: () => wordClosed };
      },
      launchCompanion: async () => ({ pid: 4242, close: async () => {} }),
      dockWindows: async () => { throw new Error('dock exploded'); }
    })
  );

  await new Promise((r) => setTimeout(r, 250));
  let settled = false;
  sessionPromise.then(() => { settled = true; }, () => { settled = true; });
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(settled, false, 'a docking failure must not end the session while the document is open');

  for (const entry of fs.readdirSync(sessionDirName)) {
    if (entry.startsWith('~$')) fs.rmSync(path.join(sessionDirName, entry), { force: true });
  }
  closeWord();
  const result = await sessionPromise;
  assert.equal(result.caseId, 903);
});

test('no trustworthy close confirmation (editor never exits, document never observed) — the session does not fabricate closure', { timeout: 60000 }, async (t) => {
  const appDataDir = freshAppDataDir(t, 'no-close-signal');
  let capturedDocx = '';
  let sessionDirName = '';
  const fetchImpl = baseFetch({ syncStatus: 200 });

  const sessionPromise = runWordListenerSession(
    { caseId: 904, token: 'wlt_' + 'f'.repeat(64), serverOrigin: 'http://127.0.0.1:9', mode: 'draft' },
    sessionOptions(appDataDir, {
      fetchImpl,
      exitGraceMs: 120,   // tiny but nonzero: with no exit signal ever observed, phase 1 must not fabricate closure either
      launchEditor: (docxPath, ctx) => {
        capturedDocx = docxPath;
        sessionDirName = ctx.sessionDir;
        // Simulate Word opening the document a moment later (~$ appears after launch)
        setTimeout(() => {
          try { fs.writeFileSync(path.join(ctx.sessionDir, '~$Report_Case_904.docx'), 'word-lock'); } catch { /* ignore */ }
        }, 60);
        // waitForExit never resolves and the ~$ lock stays in place: Word is "open"
        return { waitForExit: () => new Promise(() => {}) };
      },
      launchCompanion: async () => ({ pid: 0, close: async () => {} })
    })
  );

  await new Promise((r) => setTimeout(r, 400));
  let settled = false;
  sessionPromise.then(() => { settled = true; }, () => { settled = true; });
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(settled, false, 'unconfirmed closure must fail safe (lock held, session open) — never a fabricated save of an open document');
  assert.ok(capturedDocx && fs.existsSync(capturedDocx));

  // Cleanup: remove the ~$ lock so the session can complete — it STILL must
  // not have settled early (the editor never exits; only the lock disappearance
  // lets it end).
  for (const entry of fs.readdirSync(sessionDirName)) {
    if (entry.startsWith('~$')) fs.rmSync(path.join(sessionDirName, entry), { force: true });
  }
  const result = await sessionPromise;
  assert.equal(result.caseId, 904, 'the session ends only after the document is confirmed closed');
});

// ─── B. Failed initial download advertises no recovery copy ─────────────────

test('failed initial download: no recovery copy is advertised (none exists) and the empty session directory is removed', { timeout: 60000 }, async (t) => {
  const appDataDir = freshAppDataDir(t, 'download-fails');
  const fetchImpl = baseFetch({ downloadFails: true });

  await assert.rejects(
    runWordListenerSession(
      { caseId: 905, token: 'wlt_' + '0'.repeat(64), serverOrigin: 'http://127.0.0.1:9', mode: 'draft' },
      sessionOptions(appDataDir, {
        fetchImpl,
        launchEditor: async () => { throw new Error('launchEditor must never run when the download fails'); }
      })
    ),
    /ECONNREFUSED|download/i
  );

  const sessionsDir = path.join(appDataDir, 'sessions');
  const leftovers = fs.existsSync(sessionsDir) ? fs.readdirSync(sessionsDir) : [];
  assert.deepEqual(leftovers, [], 'no empty session directory is left behind');

  const log = readLog(appDataDir);
  assert.match(log, /Nothing to preserve/, 'the log states honestly that nothing exists to preserve');
  assert.ok(!log.includes('مستندك المحدّث محفوظ'), 'no nonexistent recovery copy is advertised after a failed download');
});

// ─── C. Stale-lock refusal names the complete lock path ──────────────────────

test('buildStaleLockNotice embeds the COMPLETE absolute lock-file path, untruncated', () => {
  const fakePath = path.join(os.tmpdir(), 'ManzoumaWordHelper', 'word-helper.lock');
  const msg = buildStaleLockNotice(fakePath);
  assert.ok(msg.includes(fakePath), 'the full absolute path is present verbatim');
  assert.match(msg, /احذف الملف/, 'the documented one-time recovery instruction is present');
  assert.ok(!msg.includes('…'), 'the message is never ellipsized');
  assert.ok(msg.length <= 1800, 'the message fits the MessageBox payload cap');
});

test('runCli shows the self-constructed stale-lock notice verbatim — it bypasses the 240-char untrusted-message slice', () => {
  const source = fs.readFileSync(path.join(ROOT_DIR, 'desktop-listener', 'listener.js'), 'utf8');
  const blockStart = source.indexOf('if (!inlineLock.acquired)');
  assert.ok(blockStart > 0, 'lock-refusal block exists');
  const blockEnd = source.indexOf('throw new Error(msg);', blockStart);
  const block = source.slice(blockStart, blockEnd);
  assert.match(block, /buildStaleLockNotice\(/, 'the refusal message is built by buildStaleLockNotice');
  assert.doesNotMatch(block, /wordFailureNotice\(/, 'server-message sanitizer (240-char slice) must not wrap the self-constructed notice');
  assert.match(block, /showWindowsMessageBox\(WORD_NOTIFY_TITLE, msg\)/, 'the complete self-constructed message is shown verbatim');
});

test('helperLockPath resolves to the documented %LOCALAPPDATA%\\ManzoumaWordHelper\\word-helper.lock', () => {
  const appDir = path.join(os.tmpdir(), 'ManzoumaWordHelper-sample');
  assert.equal(helperLockPath(appDir), path.join(appDir, 'word-helper.lock'));
});
