'use strict';

// Focused regression tests for the round-5 release-blocker fixes:
//   1. COM bridge endpoints require a session-scoped bridge token (item 5).
//   2. An ACCEPTED Save-and-Close (and its synchronization callback) completes
//      before session cleanup — the DOCX is never deleted under in-flight
//      work — and the final server status is verified even when the report
//      bytes are unchanged (item 2).
//   3. The stale-lock manual recovery notice demands BOTH the helper
//      termination AND the closure of the specific Word document, never
//      inferring closure from the three-second launch grace (item 4).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startLocalComBridge } = require('../desktop-listener/com-bridge');
const {
  runWordListenerSession,
  buildStaleLockNotice
} = require('../desktop-listener/listener');

const ROOT_DIR = path.resolve(__dirname, '..');
const FAKE_DOCX = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('initial-docx-payload')]);
const EDITED_DOCX = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('edited-docx-payload')]);
const BRIDGE_TEST_TOKEN = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';

function waitForCondition(predicate, timeoutMs = 8000, intervalMs = 20) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const check = () => {
      try {
        if (predicate()) { resolve(); return; }
      } catch { /* keep polling */ }
      if (Date.now() >= deadline) { reject(new Error('Timed out waiting for condition')); return; }
      setTimeout(check, intervalMs);
    };
    check();
  });
}

function freshAppDataDir(t, tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `manzouma-${tag}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeSimDriver(docxPath, docState = {}) {
  return {
    getDocumentText: async () => ({ ok: true, text: 'text', selectedText: '', saved: false }),
    insertText: async () => ({ ok: true }),
    expandCodes: async () => ({ ok: true, replacedCount: 0 }),
    saveAndClose: docState.saveAndClose || (async () => ({ ok: true, saved: true, closed: true })),
    printDocument: docState.printDocument || (async () => ({ ok: true, printed: true }))
  };
}

// ─── 1. Session-scoped authentication on the COM bridge ──────────────────────

test('COM bridge requires the session-scoped token on every endpoint; CORS preflight stays credential-free', { timeout: 30000 }, async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'manzouma-bridge-auth-'));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const docxPath = path.join(tempDir, 'report.docx');
  fs.writeFileSync(docxPath, FAKE_DOCX);

  const bridge = await startLocalComBridge({
    port: 0,
    serverOrigin: 'http://192.168.1.50:3000',
    caseId: 55,
    docxPath,
    bridgeToken: BRIDGE_TEST_TOKEN,
    comDriver: makeSimDriver(docxPath, { saveAndClose: async () => ({ ok: true, saved: true, closed: true }) }),
    onSaveAndClose: async () => ({ syncResult: { study: { id: 55, status: 'completed', report_stage: 'final' } } })
  });
  t.after(async () => { await bridge.close(); });

  const routes = [
    { method: 'GET', path: '/health' },
    { method: 'GET', path: '/document-text' },
    { method: 'GET', path: '/events' },
    { method: 'POST', path: '/insert-text', body: { text: 'x' } },
    { method: 'POST', path: '/expand-codes', body: { snippets: [] } },
    { method: 'POST', path: '/save-and-close', body: { status: 'draft', close: false } },
    { method: 'POST', path: '/print-document', body: {} },
    { method: 'POST', path: '/word-before-print', body: {} }
  ];

  for (const route of routes) {
    const noToken = await fetch(`${bridge.url}${route.path}`, {
      method: route.method,
      headers: route.body ? { 'content-type': 'application/json' } : {},
      body: route.body ? JSON.stringify(route.body) : undefined
    });
    assert.equal(noToken.status, 401, `${route.method} ${route.path} without token must be refused`);
    const wrongToken = await fetch(`${bridge.url}${route.path}`, {
      method: route.method,
      headers: { ...(route.body ? { 'content-type': 'application/json' } : {}), 'x-manzouma-bridge-token': 'deadbeef'.repeat(8) },
      body: route.body ? JSON.stringify(route.body) : undefined
    });
    assert.equal(wrongToken.status, 401, `${route.method} ${route.path} with a wrong token must be refused`);
  }

  // The SSE endpoint accepts the token ONLY via the query string (EventSource
  // cannot set headers); a missing query token is refused even though no
  // header is involved.
  const sseNoToken = await fetch(`${bridge.url}/events`);
  assert.equal(sseNoToken.status, 401);
  const sseWithToken = await fetch(`${bridge.url}/events?token=${BRIDGE_TEST_TOKEN}`);
  assert.equal(sseWithToken.status, 200);
  assert.match(String(sseWithToken.headers.get('content-type') || ''), /text\/event-stream/);
  await sseWithToken.body?.cancel?.();

  // Authenticated requests succeed — companion functionality is preserved.
  const ok = await fetch(`${bridge.url}/health`, { headers: { 'x-manzouma-bridge-token': BRIDGE_TEST_TOKEN } });
  assert.equal(ok.status, 200);
  const okBody = await ok.json();
  assert.equal(okBody.caseId, 55);

  // CORS preflight is exempt from authentication (it never touches Word and
  // carries no credentials by design) but must keep working for the allow-listed origin.
  const preflight = await fetch(`${bridge.url}/save-and-close`, {
    method: 'OPTIONS',
    headers: {
      Origin: 'http://192.168.1.50:3000',
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Private-Network': 'true'
    }
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'http://192.168.1.50:3000');
  assert.match(String(preflight.headers.get('access-control-allow-headers') || ''), /X-Manzouma-Bridge-Token/);

  // A legitimately authenticated Save-and-Close completes end-to-end.
  const saveRes = await fetch(`${bridge.url}/save-and-close`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-manzouma-bridge-token': BRIDGE_TEST_TOKEN },
    body: JSON.stringify({ status: 'final', close: true, signature_name: 'د. اختبار' })
  });
  assert.equal(saveRes.status, 200);
});

test('COM bridge fails closed when no token is configured (internal one is minted) — never an open loopback', { timeout: 30000 }, async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'manzouma-bridge-failclosed-'));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const docxPath = path.join(tempDir, 'report.docx');
  fs.writeFileSync(docxPath, FAKE_DOCX);

  const bridge = await startLocalComBridge({
    port: 0,
    serverOrigin: 'http://192.168.1.50:3000',
    caseId: 56,
    docxPath,
    comDriver: makeSimDriver(docxPath)
  });
  t.after(async () => { await bridge.close(); });

  assert.match(String(bridge.bridgeToken || ''), /^[0-9a-f]{48}$/, 'the bridge mints an internal session token when none is provided');
  const noToken = await fetch(`${bridge.url}/health`);
  assert.equal(noToken.status, 401);
  const withToken = await fetch(`${bridge.url}/health`, { headers: { 'x-manzouma-bridge-token': bridge.bridgeToken } });
  assert.equal(withToken.status, 200);
});

test('the before-print monitor authenticates with the session token (header, never interpolation)', () => {
  const source = fs.readFileSync(path.join(ROOT_DIR, 'desktop-listener', 'com-bridge.js'), 'utf8');
  const monitorStart = source.indexOf('function defaultStartBeforePrintMonitor');
  const monitorBlock = source.slice(monitorStart, source.indexOf('function findWindowsCompanionBrowser', monitorStart));
  assert.match(monitorBlock, /X-Manzouma-Bridge-Token/, 'the before-print hook sends the session token header');
  assert.match(monitorBlock, /MANZOUMA_BRIDGE_TOKEN/, 'the token travels via the environment, never interpolated into the script');
  assert.equal(monitorBlock.includes('${bridgeToken}'), false, 'the raw token is never interpolated into the PowerShell script');
});

// ─── 2. Save-and-Close completion before session cleanup ────────────────────

test('an accepted Save-and-Close whose COM save outlives Word’s ~$ lock completes before session cleanup — the DOCX is never deleted under it', { timeout: 60000 }, async (t) => {
  const appDataDir = freshAppDataDir(t, 'save-outlives-word-close');
  let capturedDocx = '';
  let capturedCompanionUrl = '';
  let driverStarted;
  const driverStartedPromise = new Promise((resolve) => { driverStarted = resolve; });
  let releaseDriver;
  const driverGate = new Promise((resolve) => { releaseDriver = resolve; });
  const syncCalls = [];

  const fetchImpl = async (url, opts = {}) => {
    const method = opts.method || 'GET';
    const u = String(url);
    if (method === 'GET' && u.includes('/word-report')) {
      return { ok: true, status: 200, headers: { get: () => null }, arrayBuffer: async () => FAKE_DOCX };
    }
    if (method === 'GET' && u.includes('/status')) {
      return { ok: false, status: 503, json: async () => ({}) };
    }
    if (method === 'POST' && u.includes('/word-sync')) {
      syncCalls.push(u);
      return {
        ok: false,
        status: 500,
        headers: { get: () => null },
        json: async () => ({ error: 'server exploded' }),
        arrayBuffer: async () => Buffer.from(JSON.stringify({ error: 'server exploded' }))
      };
    }
    throw new Error(`unexpected fetch ${method} ${u}`);
  };

  let resolveExit;
  const exitPromise = new Promise((resolve) => { resolveExit = resolve; });

  const sessionPromise = runWordListenerSession(
    { caseId: 88, token: `wlt_${'e'.repeat(64)}`, serverOrigin: 'http://127.0.0.1:9', mode: 'draft' },
    {
      appDataDir,
      silentConsole: true,
      bridgePort: 0,
      debounceMs: 10000, // no debounce interference — the save path is the subject
      lockPollMs: 20,
      exitGraceMs: 30,   // Word's ~$ lock never appears; the editor process is done
      fetchImpl,
      comDriverFactory: (docxPath) => ({
        saveAndClose: async () => {
          driverStarted();
          await driverGate; // COM save outlives Word's ~$ disappearance
          fs.writeFileSync(docxPath, EDITED_DOCX);
          return { ok: true, saved: true, closed: true };
        }
      }),
      launchEditor: (docxPath, env) => {
        capturedDocx = docxPath;
        return { waitForExit: () => exitPromise };
      },
      launchCompanion: async ({ companionUrl }) => { capturedCompanionUrl = companionUrl; return { pid: 0, close: async () => {} }; },
      dockWindows: async () => true,
      startBeforePrintMonitor: async () => ({ stop: async () => {} }),
      promptFinalize: async () => false
    }
  );

  t.after(() => resolveExit());
  let sessionSettled = false;
  sessionPromise.then(() => { sessionSettled = true; }, () => { sessionSettled = true; });

  await waitForCondition(() => Boolean(capturedCompanionUrl), 5000);
  const bridgeToken = new URLSearchParams(new URL(capturedCompanionUrl).search).get('bridgeToken');
  assert.ok(bridgeToken, 'the companion URL carries the session bridge token');
  const bridgePort = Number(new URLSearchParams(new URL(capturedCompanionUrl).search).get('bridgePort'));
  assert.ok(bridgePort > 0, 'the companion URL carries the bridge port');

  // The clinician clicks Save-and-Close; the COM save starts but Word has
  // already "closed" (no ~$ lock ever appears and the editor has exited).
  const saveResPromise = fetch(`http://127.0.0.1:${bridgePort}/save-and-close`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-manzouma-bridge-token': bridgeToken },
    body: JSON.stringify({ status: 'draft', close: true, signature_name: 'د. اختبار' })
  });
  await driverStartedPromise;
  resolveExit();
  // Even with Word gone and no ~$ lock, session cleanup must NOT outrun the
  // accepted Save-and-Close and its synchronization callback.
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(sessionSettled, false, 'session cleanup must wait for the accepted Save-and-Close to finish');
  assert.ok(fs.existsSync(capturedDocx), 'the DOCX is never deleted under an in-flight accepted save');

  releaseDriver();
  const saveRes = await saveResPromise;
  assert.equal(saveRes.status, 500, 'the sync failure surfaces to the companion');
  const result = await sessionPromise;
  assert.ok(fs.existsSync(capturedDocx), 'the failed sync preserves the DOCX on disk');
  assert.deepEqual(fs.readFileSync(capturedDocx), EDITED_DOCX, 'the latest edits survive');
  assert.equal(result.recoveryPath, path.dirname(capturedDocx), 'the live session directory is reported as the recovery path');
  assert.ok(syncCalls.length >= 1, 'the synchronization callback ran to completion');
});

test('a final Save-and-Close with UNCHANGED report bytes still uploads and verifies the server final status', { timeout: 60000 }, async (t) => {
  const appDataDir = freshAppDataDir(t, 'final-unchanged-verified');
  let capturedDocx = '';
  let capturedCompanionUrl = '';
  const syncCalls = [];

  const fetchImpl = async (url, opts = {}) => {
    const method = opts.method || 'GET';
    const u = String(url);
    if (method === 'GET' && u.includes('/word-report')) {
      return { ok: true, status: 200, headers: { get: () => null }, arrayBuffer: async () => FAKE_DOCX };
    }
    if (method === 'GET' && u.includes('/status')) {
      return { ok: false, status: 503, json: async () => ({}) };
    }
    if (method === 'POST' && u.includes('/word-sync')) {
      syncCalls.push(u);
      const payload = { ok: true, study: { id: 88, status: 'completed', report_stage: 'final' } };
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => payload,
        arrayBuffer: async () => Buffer.from(JSON.stringify(payload))
      };
    }
    throw new Error(`unexpected fetch ${method} ${u}`);
  };

  let resolveExit;
  const exitPromise = new Promise((resolve) => { resolveExit = resolve; });
  const sessionPromise = runWordListenerSession(
    { caseId: 88, token: `wlt_${'f'.repeat(64)}`, serverOrigin: 'http://127.0.0.1:9', mode: 'draft' },
    {
      appDataDir,
      silentConsole: true,
      bridgePort: 0,
      debounceMs: 10000,
      lockPollMs: 20,
      exitGraceMs: 30,
      fetchImpl,
      comDriverFactory: (docxPath) => ({
        // The COM save reports success but writes NOTHING — the report bytes
        // are unchanged (re-finalizing an already-synced report).
        saveAndClose: async () => ({ ok: true, saved: true, closed: true })
      }),
      launchEditor: (docxPath, env) => { capturedDocx = docxPath; return { waitForExit: () => exitPromise }; },
      launchCompanion: async ({ companionUrl }) => { capturedCompanionUrl = companionUrl; return { pid: 0, close: async () => {} }; },
      dockWindows: async () => true,
      startBeforePrintMonitor: async () => ({ stop: async () => {} }),
      promptFinalize: async () => false
    }
  );

  await waitForCondition(() => Boolean(capturedCompanionUrl), 5000);
  const bridgeToken = new URLSearchParams(new URL(capturedCompanionUrl).search).get('bridgeToken');
  const bridgePort = Number(new URLSearchParams(new URL(capturedCompanionUrl).search).get('bridgePort'));
  const saveRes = await fetch(`http://127.0.0.1:${bridgePort}/save-and-close`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-manzouma-bridge-token': bridgeToken },
    body: JSON.stringify({ status: 'final', close: true, signature_name: 'د. اختبار' })
  });
  assert.equal(saveRes.status, 200, 'the final save succeeds');
  resolveExit();
  assert.ok(capturedDocx, 'the session worked on the downloaded DOCX');
  const result = await sessionPromise;
  assert.equal(syncCalls.length, 1, 'exactly one final upload ran (bytes unchanged does NOT skip it)');
  assert.match(syncCalls[0], /status=final/);
  assert.equal(result.finalized, true, 'the verified server final status is honoured');
  assert.equal(result.recoveryPath, undefined, 'a verified finalization cleans the session directory');
});

test('a final Save-and-Close whose server does NOT persist the completed status fails safely and preserves the DOCX', { timeout: 60000 }, async (t) => {
  const appDataDir = freshAppDataDir(t, 'final-unverified');
  let capturedDocx = '';
  let capturedCompanionUrl = '';
  const syncCalls = [];

  const fetchImpl = async (url, opts = {}) => {
    const method = opts.method || 'GET';
    const u = String(url);
    if (method === 'GET' && u.includes('/word-report')) {
      return { ok: true, status: 200, headers: { get: () => null }, arrayBuffer: async () => FAKE_DOCX };
    }
    if (method === 'GET' && u.includes('/status')) {
      return { ok: false, status: 503, json: async () => ({}) };
    }
    if (method === 'POST' && u.includes('/word-sync')) {
      syncCalls.push(u);
      // 200 OK but the study is NOT completed — an unverified final status
      // must never pass as success.
      const payload = { ok: true, study: { id: 88, status: 'in_progress', report_stage: 'final' } };
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => payload,
        arrayBuffer: async () => Buffer.from(JSON.stringify(payload))
      };
    }
    throw new Error(`unexpected fetch ${method} ${u}`);
  };

  let resolveExit;
  const exitPromise = new Promise((resolve) => { resolveExit = resolve; });
  const sessionPromise = runWordListenerSession(
    { caseId: 88, token: `wlt_${'a'.repeat(64)}`, serverOrigin: 'http://127.0.0.1:9', mode: 'draft' },
    {
      appDataDir,
      silentConsole: true,
      bridgePort: 0,
      debounceMs: 10000,
      lockPollMs: 20,
      exitGraceMs: 30,
      fetchImpl,
      comDriverFactory: (docxPath) => ({
        saveAndClose: async () => ({ ok: true, saved: true, closed: true })
      }),
      launchEditor: (docxPath, env) => { capturedDocx = docxPath; return { waitForExit: () => exitPromise }; },
      launchCompanion: async ({ companionUrl }) => { capturedCompanionUrl = companionUrl; return { pid: 0, close: async () => {} }; },
      dockWindows: async () => true,
      startBeforePrintMonitor: async () => ({ stop: async () => {} }),
      promptFinalize: async () => false
    }
  );

  await waitForCondition(() => Boolean(capturedCompanionUrl), 5000);
  const bridgeToken = new URLSearchParams(new URL(capturedCompanionUrl).search).get('bridgeToken');
  const bridgePort = Number(new URLSearchParams(new URL(capturedCompanionUrl).search).get('bridgePort'));
  const saveRes = await fetch(`http://127.0.0.1:${bridgePort}/save-and-close`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-manzouma-bridge-token': bridgeToken },
    body: JSON.stringify({ status: 'final', close: true, signature_name: 'د. اختبار' })
  });
  assert.equal(saveRes.status, 500, 'an unverified final status surfaces as an error to the companion');
  resolveExit();
  const result = await sessionPromise;
  assert.equal(syncCalls.length >= 1, true, 'the final upload was attempted');
  assert.ok(fs.existsSync(capturedDocx), 'the DOCX is preserved when the final status cannot be verified');
  assert.equal(result.recoveryPath, path.dirname(capturedDocx));
});

test('the companion window stays available until an accepted final Save-and-Close has settled', { timeout: 60000 }, async (t) => {
  const appDataDir = freshAppDataDir(t, 'companion-until-final-settles');
  let capturedCompanionUrl = '';
  let companionClosed = false;
  const syncCalls = [];
  let syncStarted;
  const syncStartedPromise = new Promise((resolve) => { syncStarted = resolve; });
  let releaseSync;
  const syncGate = new Promise((resolve) => { releaseSync = resolve; });

  const fetchImpl = async (url, opts = {}) => {
    const method = opts.method || 'GET';
    const u = String(url);
    if (method === 'GET' && u.includes('/word-report')) {
      return { ok: true, status: 200, headers: { get: () => null }, arrayBuffer: async () => FAKE_DOCX };
    }
    if (method === 'GET' && u.includes('/status')) {
      return { ok: false, status: 503, json: async () => ({}) };
    }
    if (method === 'POST' && u.includes('/word-sync')) {
      syncCalls.push(u);
      syncStarted();
      await syncGate; // the accepted final upload is still in flight
      const payload = { ok: true, study: { id: 88, status: 'completed', report_stage: 'final' } };
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => payload,
        arrayBuffer: async () => Buffer.from(JSON.stringify(payload))
      };
    }
    throw new Error(`unexpected fetch ${method} ${u}`);
  };

  let resolveExit;
  const exitPromise = new Promise((resolve) => { resolveExit = resolve; });
  const sessionPromise = runWordListenerSession(
    { caseId: 88, token: `wlt_${'c'.repeat(64)}`, serverOrigin: 'http://127.0.0.1:9', mode: 'draft' },
    {
      appDataDir,
      silentConsole: true,
      bridgePort: 0,
      debounceMs: 10000,
      lockPollMs: 20,
      exitGraceMs: 30,
      fetchImpl,
      comDriverFactory: () => ({
        saveAndClose: async () => ({ ok: true, saved: true, closed: true })
      }),
      launchEditor: () => ({ waitForExit: () => exitPromise }),
      launchCompanion: async ({ companionUrl }) => {
        capturedCompanionUrl = companionUrl;
        return { pid: 0, close: async () => { companionClosed = true; } };
      },
      dockWindows: async () => true,
      startBeforePrintMonitor: async () => ({ stop: async () => {} }),
      promptFinalize: async () => false
    }
  );

  await waitForCondition(() => Boolean(capturedCompanionUrl), 5000);
  const params = new URLSearchParams(new URL(capturedCompanionUrl).search);
  const bridgeToken = params.get('bridgeToken');
  const bridgePort = Number(params.get('bridgePort'));
  const saveResPromise = fetch(`http://127.0.0.1:${bridgePort}/save-and-close`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-manzouma-bridge-token': bridgeToken },
    body: JSON.stringify({ status: 'final', close: true, signature_name: 'د. اختبار' })
  });

  await syncStartedPromise;
  // Word closes while the accepted final save is still uploading and
  // verifying its server status.
  resolveExit();
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(companionClosed, false, 'the companion stays available while the accepted final save is still in flight');

  releaseSync();
  const saveRes = await saveResPromise;
  assert.equal(saveRes.status, 200, 'the companion receives the final result');
  const result = await sessionPromise;
  assert.equal(result.finalized, true, 'the verified server final status is honoured');
  assert.equal(result.recoveryPath, undefined, 'a verified finalization cleans the session directory');
  assert.equal(syncCalls.length, 1, 'exactly one final upload ran');
  assert.equal(companionClosed, true, 'the companion closes once the accepted final save has settled');
});

// ─── 5. Every COM operation targets ONLY the exact session document ─────────

test('the COM resolver and before-print hook never fall back to a same-named or Word’s active document', () => {
  const source = fs.readFileSync(path.join(ROOT_DIR, 'desktop-listener', 'com-bridge.js'), 'utf8');

  const resolverStart = source.indexOf('const PS_RESOLVE_WORD_DOC');
  const resolver = source.slice(resolverStart, source.indexOf('function cleanWordComText', resolverStart));
  assert.ok(resolverStart > 0, 'the PowerShell document resolver must exist');
  assert.match(resolver, /\$d\.FullName -ieq \$targetPath/, 'only the exact session path matches');
  assert.doesNotMatch(resolver, /\$d\.Name -ieq/, 'a same-named document in another folder is never accepted');
  assert.doesNotMatch(resolver, /ActiveDocument/, 'the bridge never falls back to Word’s active document');
  assert.match(resolver, /if \(-not \$doc\) \{ throw "Session document is not open in Word\." \}/, 'a missing session document fails closed');

  const monitorStart = source.indexOf('function defaultStartBeforePrintMonitor');
  const monitor = source.slice(monitorStart, source.indexOf('function findWindowsCompanionBrowser', monitorStart));
  assert.match(monitor, /\$matchesTarget = \$false/, 'an unidentified print event never matches by default');
  assert.match(monitor, /\$matchesTarget = \(\$printedDoc\.FullName -ieq \$targetPath\)/, 'only the exact session document triggers the print hook');
  assert.doesNotMatch(monitor, /\$printedDoc\.Name -ieq/, 'a same-named document never triggers the print hook');
});

// ─── 4. Manual stale-lock recovery prerequisites ────────────────────────────

test('the stale-lock refusal requires BOTH helper termination AND closure of the specific Word document — the 3-second grace is never proof', () => {
  const notice = buildStaleLockNotice('C:\\Users\\dr\\AppData\\Local\\ManzoumaWordHelper\\word-helper.lock');
  assert.match(notice, /C:\\Users\\dr\\AppData\\Local\\ManzoumaWordHelper\\word-helper\.lock/, 'the full lock path is named');
  assert.match(notice, /مدير المهام/, 'termination of the helper process (Task Manager) is required');
  assert.match(notice, /مغلقاً/, 'closure of the specific Word document is required');
  assert.match(notice, /الثواني الثلاث/, 'the three-second launch grace is explicitly disqualified as evidence');
  assert.match(notice, /انسخ المستند/, 'an uncertain document is preserved (copied), never deleted or moved');
});
