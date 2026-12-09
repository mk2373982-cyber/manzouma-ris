'use strict';

// Focused behavioral regression tests for the release-blocking defects
// fixed in this PR #66 round:
//   1. Word-helper ownership lock: an existing lock is NEVER renamed,
//      deleted or replaced by another contender; a dead-pid lock blocks
//      launch until explicit one-time manual recovery (documented).
//   2. Document recovery keeps the AUTHORITATIVE live document in place —
//      Word is still editing it; no stale copy is moved/deleted.
//   3. The post-close server-context check reads the complete bounded
//      response before clearing/aborting; an already-completed report is
//      never re-uploaded.
//   4. bridgeFetch/addinFetch deadlines cover response BODY consumption,
//      not only the headers; Save/Print stay usable without a page reload.
//   5. Clipboard pastes whose files arrive without a filename extension are
//      uploaded with an extension inferred from the MIME type (server-side
//      validation rules unchanged).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { JSDOM } = require('jsdom');

const {
  runWordListenerSession,
  acquireHelperLock,
  helperLockPath
} = require('../desktop-listener/listener');
const { startTestServer } = require('./helpers/server');
const fetch = require('./helpers/fetch');
const { runPageScripts } = require('./helpers/page');

const ROOT_DIR = path.resolve(__dirname, '..');
const FAKE_DOCX = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('initial-docx-payload')]);

// ─── 1. Ownership lock: no reclaim path exists ─────────────────────────────

function freshAppDataDir(t, tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `manzouma-${tag}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function deadPid() {
  const result = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
  assert.ok(Number.isInteger(result.pid) && result.pid > 0, 'expected a pid for the exited child');
  return result.pid;
}

test('a stale lock (dead owner pid) is reported stale and NEVER touched — no automatic reclaim exists', (t) => {
  const dir = freshAppDataDir(t, 'lock-stale');
  const lockPath = path.join(dir, 'word-helper.lock');
  const stale = { pid: deadPid(), lockId: 'ab'.repeat(16), mode: 'helper', startedAt: new Date().toISOString() };
  const payload = JSON.stringify(stale);
  fs.writeFileSync(lockPath, payload, { encoding: 'utf8', mode: 0o600 });

  const result = acquireHelperLock(dir, { mode: 'helper' });
  assert.equal(result.acquired, false, 'no automatic reclaim — the lock is kept for explicit manual recovery');
  assert.equal(result.reason, 'stale');
  assert.equal(fs.readFileSync(lockPath, 'utf8'), payload, 'the lock is left byte-identical');
  assert.deepEqual(fs.readdirSync(dir), ['word-helper.lock'], 'no quarantine or side files are created');

  // Documented one-time crash recovery: remove the file once the dead owner
  // is confirmed gone — the next launch becomes the single owner.
  fs.rmSync(lockPath, { force: true });
  const owner = acquireHelperLock(dir, { mode: 'helper' });
  assert.equal(owner.acquired, true);
  owner.release();
});

test('a live lock is honoured and never deleted', (t) => {
  const dir = freshAppDataDir(t, 'lock-live');
  const lockPath = path.join(dir, 'word-helper.lock');
  const live = { pid: process.pid, lockId: 'cd'.repeat(16), mode: 'helper', startedAt: new Date().toISOString() };
  fs.writeFileSync(lockPath, JSON.stringify(live), { encoding: 'utf8', mode: 0o600 });

  const result = acquireHelperLock(dir, { mode: 'helper' });
  assert.equal(result.acquired, false);
  assert.equal(result.reason, 'held');
  assert.deepEqual(JSON.parse(fs.readFileSync(lockPath, 'utf8')).lockId, live.lockId, 'the live lock must remain untouched');
});

test('an unreadable fresh lock is honoured (starting); unreadable AND old is reported stale — never deleted', (t) => {
  const dir = freshAppDataDir(t, 'lock-unreadable');
  const lockPath = path.join(dir, 'word-helper.lock');
  fs.writeFileSync(lockPath, 'not-json{{{', { encoding: 'utf8', mode: 0o600 });

  const young = acquireHelperLock(dir, { mode: 'helper' });
  assert.equal(young.acquired, false);
  assert.equal(young.reason, 'starting');

  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lockPath, old, old);
  const abandoned = acquireHelperLock(dir, { mode: 'helper' });
  assert.equal(abandoned.acquired, false, 'an abandoned unreadable lock is never deleted automatically');
  assert.equal(abandoned.reason, 'stale');
  assert.equal(fs.readFileSync(lockPath, 'utf8'), 'not-json{{{', 'the file stays untouched');
});

test('three-contender race (CodeRabbit, PR #66): no contender can ever move or replace another contender’s live lock', (t) => {
  // The race as identified by CodeRabbit on 56dc7dd: two contenders inspect
  // the same stale lock; the first reclaims and acquires a NEW live lock;
  // the second renames (quarantines) that NEW live lock; a third contender
  // then acquires the vacant path — and the first and third run inline
  // sessions concurrently.
  //
  // In the current design NO helper code path renames, deletes or replaces a
  // pre-existing lock, so the interleaving is not merely handled — it is
  // unrepresentable. This test pins that invariant deterministically.
  const dir = freshAppDataDir(t, 'lock-three-contender');
  const lockPath = helperLockPath(dir);

  const stale = { pid: deadPid(), lockId: 'aa'.repeat(16), mode: 'helper', startedAt: new Date(Date.now() - 60000).toISOString() };
  const stalePayload = JSON.stringify(stale);
  fs.writeFileSync(lockPath, stalePayload, { encoding: 'utf8', mode: 0o600 });

  // Spy on every mutating fs primitive: no pre-existing lock may ever be
  // renamed, replaced or removed by acquisition code.
  const mutations = [];
  const realRename = fs.renameSync;
  const realRm = fs.rmSync;
  const realUnlink = fs.unlinkSync;
  const realWriteFileSync = fs.writeFileSync;
  fs.renameSync = (...args) => { mutations.push(['renameSync', String(args[0]), String(args[1])]); return realRename.apply(fs, args); };
  fs.rmSync = (...args) => { mutations.push(['rmSync', String(args[0])]); return realRm.apply(fs, args); };
  fs.unlinkSync = (...args) => { mutations.push(['unlinkSync', String(args[0])]); return realUnlink.apply(fs, args); };
  fs.writeFileSync = (...args) => { mutations.push(['writeFileSync', String(args[0])]); return realWriteFileSync.apply(fs, args); };

  // Contenders A and B both inspect the SAME stale lock.
  const outcomes = [];
  try {
    outcomes.push(acquireHelperLock(dir, { mode: 'helper' }));   // A
    outcomes.push(acquireHelperLock(dir, { mode: 'helper' }));   // B
  } finally {
    fs.renameSync = realRename;
    fs.rmSync = realRm;
    fs.unlinkSync = realUnlink;
    fs.writeFileSync = realWriteFileSync;
  }
  assert.ok(outcomes.every((o) => o.acquired === false && o.reason === 'stale'),
    'contenders A and B both refuse; neither reclaims automatically');

  // Atomic-ordering checkpoint: once recovery happens (manual step), exactly
  // ONE contender can become the owner; the others observe the live lock.
  fs.rmSync(lockPath, { force: true });
  const contenderA = acquireHelperLock(dir, { mode: 'helper' });   // A acquires
  const contenderB = acquireHelperLock(dir, { mode: 'helper' });   // B inspects A's live lock
  const contenderC = acquireHelperLock(dir, { mode: 'helper' });   // C inspects A's live lock
  assert.equal(contenderA.acquired, true, 'A acquires the freed lock');
  assert.equal(contenderB.acquired, false);
  assert.equal(contenderC.acquired, false);
  assert.equal(contenderB.reason, 'held');
  assert.equal(contenderC.reason, 'held');
  assert.deepEqual(JSON.parse(fs.readFileSync(lockPath, 'utf8')).lockId, contenderA.lockId,
    'the live lock at lockPath is never moved aside — A remains the single owner');

  // C never ran a session: the mutations list contains no operation on the
  // pre-existing lock path (A's own release later may unlink it — that is
  // the owner removing its OWN lock, which is legitimate).
  const preexistingMutations = mutations.filter(([, target]) => String(target) === String(lockPath));
  assert.deepEqual(preexistingMutations, [], 'acquisition never mutates a pre-existing lock — the three-contender interleaving cannot arise');

  contenderA.release();
});

// ─── 2. Document recovery integrity (bridge save path) ─────────────────────

const EDITED_DOCX = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('clinician-edited-content')]);

function syncFailingFetch(syncLog) {
  return async (url, opts = {}) => {
    const method = opts.method || 'GET';
    const u = String(url);
    if (method === 'GET' && u.includes('/word-report')) {
      return { ok: true, status: 200, headers: { get: () => null }, arrayBuffer: async () => FAKE_DOCX };
    }
    if (method === 'POST' && u.includes('/word-sync')) {
      syncLog.push(u);
      const body = JSON.stringify({ error: 'server exploded' });
      return { ok: false, status: 500, headers: { get: () => null }, arrayBuffer: async () => Buffer.from(body) };
    }
    if (u.includes('/status')) {
      return { ok: false, status: 503, json: async () => ({}) };
    }
    throw new Error(`unexpected fetch ${method} ${u}`);
  };
}

test('a failed bridge save keeps the authoritative edited DOCX in place; nothing is moved or deleted', { timeout: 60000 }, async (t) => {
  const appDataDir = freshAppDataDir(t, 'recovery-bridge');
  let capturedDocx = '';
  let capturedCompanionUrl = '';
  let bridgePort = 0;
  const syncLog = [];
  let resolvePort;
  const portPromise = new Promise((resolve) => { resolvePort = resolve; });
  let resolveExit;
  const exitPromise = new Promise((resolve) => { resolveExit = resolve; });

  const resultPromise = runWordListenerSession(
    { caseId: 77, token: `wlt_${'c'.repeat(64)}`, serverOrigin: 'http://127.0.0.1:9', mode: 'ask' },
    {
      appDataDir,
      silentConsole: true,
      bridgePort: 0,   // ephemeral — the actual port arrives via launchEditor
      debounceMs: 25,
      lockPollMs: 20,
      fetchImpl: syncFailingFetch(syncLog),
      comDriverFactory: (docxPath) => ({
        getDocumentText: async () => ({ ok: true, text: 'edited', selectedText: '', saved: false }),
        saveAndClose: async () => {
          // The clinician's edits land in the live document — the sync then fails.
          fs.writeFileSync(docxPath, EDITED_DOCX);
          return { ok: true, saved: true, closed: false };
        }
      }),
      launchEditor: (docxPath, env) => {
        capturedDocx = docxPath;
        bridgePort = env && env.bridgePort ? env.bridgePort : 0;
        resolvePort(bridgePort);
        return { waitForExit: () => exitPromise };
      },
      launchCompanion: async ({ companionUrl }) => { capturedCompanionUrl = companionUrl; return { pid: 0, close: async () => {} }; },
      dockWindows: async () => ({ docked: true }),
      startBeforePrintMonitor: async () => ({ stop: async () => {} }),
      promptFinalize: async () => false
    }
  );

  t.after(() => resolveExit());
  const bp = await portPromise;
  assert.ok(bp > 0, 'the session must report the local COM bridge port');
  // The session-scoped bridge credential is delivered via the companion URL.
  await waitForCondition(() => Boolean(capturedCompanionUrl), 5000);
  const bridgeToken = new URLSearchParams(new URL(capturedCompanionUrl).search).get('bridgeToken');
  assert.ok(bridgeToken, 'the companion URL carries the session bridge token');
  const saveRes = await globalThis.fetch(`http://127.0.0.1:${bp}/save-and-close`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1:9', 'x-manzouma-bridge-token': bridgeToken },
    body: JSON.stringify({ status: 'draft', close: false, signature_name: 'د. اختبار' })
  });
  assert.equal(saveRes.status, 500, 'the save surfaces the sync failure to the caller');

  // Word is STILL editing the document — the live file must be untouched.
  assert.ok(fs.existsSync(capturedDocx), 'the live DOCX must remain in place');
  assert.deepEqual(fs.readFileSync(capturedDocx), EDITED_DOCX, 'the live DOCX holds the latest edits');
  assert.equal(fs.existsSync(path.join(appDataDir, 'recovery')), false, 'no outdated recovery copy may be created or presented');

  resolveExit();
  const result = await resultPromise;
  // Post-close draft sync also fails — the same in-place preservation applies.
  assert.equal(result.recoveryPath, path.dirname(capturedDocx), 'the reported recovery path is the live session directory');
  assert.ok(fs.existsSync(capturedDocx), 'the live DOCX and its edits survive the whole session');
  assert.deepEqual(fs.readFileSync(capturedDocx), EDITED_DOCX);
  assert.equal(syncLog.some((u) => String(u).includes('status=final')), false, 'no final upload is ever attempted in this scenario');
});

// ─── 3. Post-close context check: complete bounded response, no re-upload ──

function contextFetch({ syncLog, context }) {
  return async (url, opts = {}) => {
    const method = opts.method || 'GET';
    const u = String(url);
    if (method === 'GET' && u.includes('/word-report')) {
      return { ok: true, status: 200, headers: { get: () => null }, arrayBuffer: async () => FAKE_DOCX };
    }
    if (u.includes('/word-addin/studies/') && u.includes('/status')) {
      if (context.kind === 'hang-body') {
        // Headers arrive, the body stream never produces a byte.
        return { ok: true, status: 200, headers: { get: () => null }, body: new ReadableStream({ start() { /* never emits */ } }) };
      }
      if (context.kind === 'oversize') {
        return {
          ok: true,
          status: 200,
          headers: { get: (name) => (String(name).toLowerCase() === 'content-length' ? String(300 * 1024) : null) },
          arrayBuffer: async () => Buffer.alloc(64)
        };
      }
      // Default: a well-formed but oversized JSON body is irrelevant here —
      // this branch returns the caller-provided study payload verbatim.
      const payload = Buffer.from(JSON.stringify(context.body || {}));
      return { ok: true, status: 200, headers: { get: () => null }, arrayBuffer: async () => payload };
    }
    if (method === 'POST' && u.includes('/word-sync')) {
      syncLog.push(u);
      const isFinalSync = String(u).includes('status=final');
      const payload = { ok: true, study: { id: 1, status: isFinalSync ? 'completed' : 'in_progress', report_stage: isFinalSync ? 'final' : 'draft' } };
      return { ok: true, status: 200, json: async () => payload, arrayBuffer: async () => Buffer.from(JSON.stringify(payload)) };
    }
    throw new Error(`unexpected fetch ${method} ${u}`);
  };
}

function runContextSession(t, context, tag) {
  const appDataDir = freshAppDataDir(t, tag);
  const syncLog = [];
  const editor = () => ({ waitForExit: async () => {} });
  const promise = runWordListenerSession(
    { caseId: 91, token: `wlt_${'d'.repeat(64)}`, serverOrigin: 'http://127.0.0.1:9', mode: 'final' },
    {
      appDataDir,
      silentConsole: true,
      bridgePort: false,
      debounceMs: 25,
      lockPollMs: 20,
      contextDeadlineMs: 150,
      fetchImpl: contextFetch({ syncLog, context }),
      launchEditor: editor,
      launchCompanion: async () => ({ pid: 0, close: async () => {} }),
      dockWindows: async () => ({ docked: true }),
      startBeforePrintMonitor: async () => ({ stop: async () => {} }),
      promptFinalize: async () => true
    }
  );
  return { promise, syncLog };
}

test('an already-completed report detected via the context check is NOT re-uploaded', { timeout: 60000 }, async (t) => {
  const { promise, syncLog } = runContextSession(t, { kind: 'completed', body: { study: { status: 'completed' } } }, 'ctx-done');
  const result = await promise;
  assert.equal(result.finalized, true, 'the completed state is honoured as final');
  assert.equal(syncLog.filter((u) => u.includes('status=final')).length, 0, 'no final upload may be attempted for an already-completed report');
  assert.equal(syncLog.length, 0, 'no sync of any kind is needed');
});

test('a context response whose body never completes is bounded by the deadline; finalize proceeds', { timeout: 60000 }, async (t) => {
  const { promise, syncLog } = runContextSession(t, { kind: 'hang-body' }, 'ctx-hang');
  const result = await promise;
  assert.equal(result.finalized, true, 'finalize proceeds normally when the body never ends');
  assert.equal(syncLog.filter((u) => u.includes('status=final')).length, 1, 'the final upload happens exactly once');
});

test('an oversized context response is rejected by the byte ceiling; finalize proceeds', { timeout: 60000 }, async (t) => {
  const { promise, syncLog } = runContextSession(t, { kind: 'oversize' }, 'ctx-big');
  const result = await promise;
  assert.equal(result.finalized, true);
  assert.equal(syncLog.filter((u) => u.includes('status=final')).length, 1);
});

// ─── 4. bridgeFetch/addinFetch deadlines cover the body; Save/Print recover ─

const ADDIN_HTML = fs.readFileSync(path.join(ROOT_DIR, 'public/word-addin/index.html'), 'utf8');
const FACILITY_MODE_JS = fs.readFileSync(path.join(ROOT_DIR, 'public/facility-mode.js'), 'utf8');
const CLINICAL_GUARD_JS = fs.readFileSync(path.join(ROOT_DIR, 'public/word-addin/clinical-guard.js'), 'utf8');
const SNIPPETS_JS = fs.readFileSync(path.join(ROOT_DIR, 'public/word-addin/snippets.js'), 'utf8');
const TASKPANE_JS = fs.readFileSync(path.join(ROOT_DIR, 'public/word-addin/taskpane.js'), 'utf8');

// A companion "Word COM bridge" that sends response headers and a partial
// body, then goes silent forever. Every hanging response keeps its socket
// open so callers can only complete through their deadline.
function startFakeBridge() {
  const sockets = new Set();
  let behavior = 'hang';
  const state = { study: null };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/save-and-close' || url.pathname === '/print-document') {
      if (behavior === 'hang') {
        res.writeHead(200, { 'content-type': 'application/json', 'transfer-encoding': 'chunked' });
        res.write('{"syncResult":');  // headers + partial body, then silence
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, syncResult: { study: state.study } }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'Unknown endpoint' }));
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        setHealthy() { behavior = 'ok'; },
        setSilent() { behavior = 'hang'; },
        setStudy(study) { state.study = study; },
        async close() {
          for (const socket of sockets) socket.destroy();
          await new Promise((r) => server.close(r));
        }
      });
    });
  });
}

function bootCompanionTaskpane({ base, studyId, token, bridgePort }) {
  const dom = new JSDOM(ADDIN_HTML, {
    url: `${base}/word-addin/index.html?studyId=${studyId}&token=${encodeURIComponent(token)}&server=${encodeURIComponent(base)}&bridgePort=${bridgePort}`,
    runScripts: 'outside-only',
    pretendToBeVisual: true
  });
  const w = dom.window;
  // Node's fetch (newer undici) brand-checks AbortSignals strictly; give the
  // JSDOM window Node's own classes (same pattern as word-drop.test.js).
  w.AbortController = AbortController;
  w.AbortSignal = AbortSignal;
  w.EventSource = class { addEventListener() {} close() {} };
  // The taskpane's deadline timers run on the JSDOM clock; the test drives it.
  let now = 10000;
  let seq = 1;
  const timers = new Map();
  w.setTimeout = (fn, ms, ...args) => {
    const id = seq;
    seq += 1;
    timers.set(id, { fn, at: now + Math.max(0, Number(ms) || 0), args });
    return id;
  };
  w.clearTimeout = (id) => { timers.delete(id); };
  w.setInterval = () => 0;
  w.clearInterval = () => {};
  w.advance = (ms) => {
    const end = now + ms;
    for (;;) {
      let bestId = null;
      let best = null;
      for (const [id, timer] of timers) {
        if (timer.at <= end && (!best || timer.at < best.at)) { bestId = id; best = timer; }
      }
      if (!best) break;
      timers.delete(bestId);
      now = best.at;
      try { best.fn(...best.args); } catch { /* browser semantics: timer exceptions never reach the caller */ }
    }
    now = end;
  };
  // Deterministic deadline tests: track per-pathname whether the response
  // headers arrived and whether the taskpane STARTED consuming the body
  // (res.json()). The fake bridge hangs after headers, so tests advance the
  // JSDOM clock only after body consumption is provably in flight — never on
  // a wall-clock heuristic.
  const bridgeIo = new Map();
  w.__bridgeIo = bridgeIo;
  w.fetch = (url, opts = {}) => {
    const u = String(url);
    const isBridge = u.startsWith(`http://127.0.0.1:${bridgePort}`);
    if (isBridge) {
      const pathname = new URL(u).pathname;
      const entry = bridgeIo.get(pathname) || { headers: 0, bodyConsumptionStarted: 0 };
      bridgeIo.set(pathname, entry);
      return globalThis.fetch(u, opts).then((res) => {
        entry.headers += 1;
        const realJson = res.json.bind(res);
        res.json = (...args) => { entry.bodyConsumptionStarted += 1; return realJson(...args); };
        return res;
      });
    }
    return globalThis.fetch(new URL(u, base), { ...opts, headers: { ...(opts.headers || {}), Authorization: `Bearer ${token}` } });
  };
  w.eval(FACILITY_MODE_JS);
  w.eval(CLINICAL_GUARD_JS);
  w.eval(SNIPPETS_JS);
  w.eval(TASKPANE_JS);
  return dom;
}

async function waitForCondition(predicate, timeoutMs = 8000, intervalMs = 25) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      if (predicate()) return;
    } catch { /* keep polling */ }
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

test('Save and Print stay usable after a bridge timeout (body never completes) — no page reload needed', { timeout: 60000 }, async (t) => {
  const { base, call, login } = await startTestServer(t, { RIS_SOFFICE_PATH: '/nonexistent/soffice' });
  const admin = await login('admin', 'testadmin');
  await call('/api/users', {
    cookie: admin,
    method: 'POST',
    expected: 201,
    body: { username: 'dr_deadline', password: 'Password123!', full_name: 'د. الموعد', role: 'doctor' }
  });
  const doctor = await login('dr_deadline', 'Password123!');
  const study = (await call('/api/studies', {
    cookie: admin,
    method: 'POST',
    expected: 201,
    body: {
      full_name: 'مريض المهلة', age: 52, gender: 'Male', modality: 'CT',
      study_name: 'CT Abd', price: 300, paid_amount: 300
    }
  })).data;
  const token = (await call(`/api/studies/${study.id}/word-launch-token`, {
    cookie: doctor,
    method: 'POST',
    expected: 201,
    body: { mode: 'draft' }
  })).data.token;

  const bridge = await startFakeBridge();
  t.after(async () => { await bridge.close(); });
  bridge.setStudy({ ...study, status: 'in_progress', report_stage: 'draft' });

  const dom = bootCompanionTaskpane({ base, studyId: study.id, token, bridgePort: bridge.port });
  const w = dom.window;
  t.after(() => w.close());
  const doc = w.document;

  await waitForCondition(() => (doc.getElementById('patientNameLabel')?.textContent || '').includes('مريض المهلة'), 15000);
  doc.getElementById('doctorSignatureInput').value = 'د. الموعد';

  // ── Save with a hanging body → absolute deadline wins, taskpane recovers ──
  doc.getElementById('btnActionDraft').click();
  assert.equal(doc.getElementById('btnActionDraft').disabled, true, 'busy while the save is in flight');
  // Body consumption of the hanging save response is provably underway:
  await waitForCondition(() => (w.__bridgeIo.get('/save-and-close')?.bodyConsumptionStarted || 0) >= 1, 5000);
  w.advance(91000);           // blow through the 90s save deadline on the JSDOM clock
  await waitForCondition(() => (doc.getElementById('addinToast')?.textContent || '').includes('انتهت مهلة الاتصال بجسر Word المحلي'), 3000);
  assert.equal(doc.getElementById('btnActionDraft').disabled, false, 'Save is usable again after the timeout');
  assert.equal(doc.getElementById('btnActionPrint').disabled, false, 'Print is usable again after the timeout');
  assert.equal(doc.getElementById('syncStatusText').textContent, 'تنبيه في الحفظ');

  // ── …and a retry against a healthy bridge succeeds without any reload ──
  bridge.setHealthy();
  doc.getElementById('btnActionDraft').click();
  await waitForCondition(() => (doc.getElementById('addinToast')?.textContent || '').includes('تم تحديث التقرير بنجاح'), 10000);
  assert.equal(doc.getElementById('btnActionDraft').disabled, false, 'busy state cleared after the successful retry');
  assert.match(doc.getElementById('reportStageBadge').textContent, /Draft/);

  // ── Print with a hanging body → deadline wins, taskpane recovers ──
  bridge.setSilent();   // the bridge goes back to headers-then-silence
  doc.getElementById('btnActionPrint').click();
  assert.equal(doc.getElementById('btnActionPrint').disabled, true, 'busy while Print is in flight');
  await waitForCondition(() => (w.__bridgeIo.get('/print-document')?.bodyConsumptionStarted || 0) >= 1, 5000);
  w.advance(91000);     // blow through the 90s print deadline on the JSDOM clock
  await waitForCondition(() => (doc.getElementById('addinToast')?.textContent || '').includes('انتهت مهلة الاتصال بجسر Word المحلي'), 3000);
  assert.equal(doc.getElementById('btnActionPrint').disabled, false, 'Print is usable again after the timeout');
  assert.equal(doc.getElementById('btnActionDraft').disabled, false, 'Save is still usable after the Print timeout');
  assert.equal(doc.getElementById('syncStatusText').textContent, 'تنبيه في الطباعة');

  // ── …and a Print retry against the healthy bridge succeeds without reload ──
  bridge.setHealthy();
  doc.getElementById('btnActionPrint').click();
  await waitForCondition(() => (doc.getElementById('addinToast')?.textContent || '').includes('تم إرسال التقرير للطابعة الافتراضية'), 10000);
  assert.equal(doc.getElementById('btnActionPrint').disabled, false, 'busy state cleared after the successful Print retry');
  assert.equal(doc.getElementById('syncStatusText').textContent, 'تمت الطباعة والاعتماد ✓');
});

// ─── 5. Clipboard uploads: infer the filename extension from the MIME type ─

test('clipboard pastes without filename extensions get an inferred File extension before upload (server rules unchanged)', { timeout: 90000 }, async (t) => {
  const { base, call, login } = await startTestServer(t, { RIS_SOFFICE_PATH: '/nonexistent/soffice' });
  const adminCookie = await login('admin', 'testadmin');
  await call('/api/studies', {
    cookie: adminCookie,
    method: 'POST',
    expected: 201,
    body: { full_name: 'مريض اللصق', modality: 'CT', study_name: 'CT Head', price: 0, paid_amount: 0 }
  });
  const html = fs.readFileSync(path.join(ROOT_DIR, 'public/doctor.html'), 'utf8');
  const dom = new JSDOM(html, { url: `${base}/doctor.html`, runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  t.after(() => w.close());
  const captured = { files: null, toasts: [] };
  w.FormData = FormData;
  w.AbortController = AbortController;
  w.AbortSignal = AbortSignal;
  w.fetch = (url, options = {}) => fetch(new URL(url, base), {
    ...options,
    headers: { ...(options.headers || {}), cookie: adminCookie }
  });
  w.EventSource = class { addEventListener() {} close() {} };
  runPageScripts(w, html);
  w.RIS.uploadStudyImagesWithProgress = async (studyId, fileList) => {
    captured.files = Array.from(fileList || []);
    return { uploaded: captured.files.map((file) => ({ filename: file.name })), documents: [], images: [], message: 'ok' };
  };
  w.RIS.showToast = (msg) => { captured.toasts.push(String(msg)); };

  async function waitFor(fn, timeoutMs = 20000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (fn()) return;
      if (Date.now() > deadline) throw new Error('UI timeout');
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  await waitFor(() => w.document.querySelector('[data-study-id]'));
  w.document.querySelector('[data-study-id]').click();

  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
  const pdfBytes = Buffer.from('%PDF-1.4 fake clipboard pdf body', 'latin1');
  const bmpBytes = Buffer.from([0x42, 0x4d, 1, 2, 3, 4]);
  const pasteEvent = new w.Event('paste', { bubbles: true, cancelable: true });
  const clipboardFiles = [
    new w.File([pngBytes], '', { type: 'image/png' }),                    // nameless pasted screenshot
    new w.File([pdfBytes], 'scan', { type: 'application/pdf' }),          // named but extensionless
    new w.File([bmpBytes], 'photo.bmp', { type: 'image/bmp' })            // unsupported — skipped
  ];
  Object.defineProperty(pasteEvent, 'clipboardData', { value: { files: clipboardFiles, types: ['Files'] } });
  w.document.dispatchEvent(pasteEvent);

  await waitFor(() => Boolean(captured.files), 10000);
  assert.equal(captured.files.length, 2, 'the unsupported BMP is skipped; the two valid files upload');

  const png = captured.files.find((file) => file.type === 'image/png');
  const pdf = captured.files.find((file) => file.type === 'application/pdf');
  assert.ok(png && pdf, 'both uploadable clipboard files were passed to the upload path');
  assert.match(png.name, /^pasted-\d+-0\.png$/, 'a nameless clipboard image gains an inferred .png extension');
  assert.match(pdf.name, /^scan-\d+-1\.pdf$/, 'an extensionless clipboard file gains an inferred .pdf extension');
  assert.equal(png.size, pngBytes.length, 'the original bytes are untouched');
  assert.equal(pdf.size, pdfBytes.length, 'the original bytes are untouched');
  assert.ok(captured.toasts.some((msg) => msg.includes('تم تجاهل 1 ملف')), 'the skipped BMP is reported to the clinician');
});

// ─── 1. Uninstaller must never delete unsynchronized clinical documents ─────

for (const installerPath of [path.join(ROOT_DIR, 'desktop-listener', 'installer', 'setup.iss'),
  path.join(ROOT_DIR, 'installer', 'medcore-setup.iss')]) {
  test(`uninstaller never recursively deletes the helper sessions directory (${path.relative(ROOT_DIR, installerPath)})`, () => {
    const iss = fs.readFileSync(installerPath, 'utf8');
    const match = /\[UninstallDelete\]([\s\S]*?)(?=\n\[|$)/i.exec(iss);
    // Strip Inno Setup comment lines (; ...) — the safety comment names the
    // sessions directory on purpose; what matters is what gets deleted.
    const section = match ? match[1] : '';
    const effective = section.split('\n').filter((line) => !/^\s*;/.test(line)).join('\n');
    assert.ok(!/sessions/i.test(effective), `${installerPath}: [UninstallDelete] must never touch the sessions directory — it may hold the only copy of an unsynchronized clinical document`);
    const effectiveAll = iss.split('\n').filter((line) => !/^\s*;/.test(line)).join('\n');
    assert.ok(!/filesandordirs[^\n]*sessions/i.test(effectiveAll), 'no recursive delete of the sessions directory anywhere in the installer script');
  });
}

// ─── 2. Another client completed the study; local unsynchronized edits ──────

function remoteCompletedFetch(syncLog) {
  return async (url, opts = {}) => {
    const method = opts.method || 'GET';
    const u = String(url);
    if (method === 'GET' && u.includes('/word-report')) {
      return { ok: true, status: 200, headers: { get: () => null }, arrayBuffer: async () => FAKE_DOCX };
    }
    if (method === 'GET' && u.includes('/word-addin/studies/') && u.includes('/status')) {
      const payload = { study: { id: 1, status: 'completed', report_stage: 'final' } };
      return { ok: true, status: 200, headers: { get: () => null }, arrayBuffer: async () => Buffer.from(JSON.stringify(payload)) };
    }
    if (method === 'POST' && u.includes('/word-sync')) {
      syncLog.push(u);
      const isFinalSync = String(u).includes('status=final');
      const payload = { ok: true, study: { id: 1, status: isFinalSync ? 'completed' : 'in_progress', report_stage: isFinalSync ? 'final' : 'draft' } };
      return { ok: true, status: 200, json: async () => payload, arrayBuffer: async () => Buffer.from(JSON.stringify(payload)) };
    }
    throw new Error(`unexpected fetch ${method} ${u}`);
  };
}

test('study completed elsewhere + unsynchronized local edits: live document is preserved in place, never overwritten, clinician is notified', { timeout: 60000 }, async (t) => {
  const appDataDir = freshAppDataDir(t, 'remote-completed');
  let capturedDocx = '';
  const syncLog = [];
  const result = await runWordListenerSession(
    { caseId: 78, token: `wlt_${'e'.repeat(64)}`, serverOrigin: 'http://127.0.0.1:9', mode: 'ask' },
    {
      appDataDir,
      silentConsole: true,
      bridgePort: false,
      debounceMs: 25,
      lockPollMs: 20,
      fetchImpl: remoteCompletedFetch(syncLog),
      launchEditor: async (docxPath) => {
        capturedDocx = docxPath;
        fs.writeFileSync(docxPath, EDITED_DOCX);   // the clinician edited the document
        return { waitForExit: async () => {} };
      },
      launchCompanion: async () => ({ pid: 0, close: async () => {} }),
      dockWindows: async () => ({ docked: true }),
      startBeforePrintMonitor: async () => ({ stop: async () => {} }),
      promptFinalize: async () => { throw new Error('promptFinalize must not run when the server already completed the study'); }
    }
  );

  assert.equal(result.finalized, true, 'the remote completion is honoured');
  assert.equal(syncLog.filter((u) => String(u).includes('status=final')).length, 0, 'the approved report on the server is never re-uploaded or overwritten');
  assert.equal(result.recoveryPath, path.dirname(capturedDocx), 'the live session directory is preserved and reported');
  assert.ok(fs.existsSync(capturedDocx), 'the live DOCX with the local edits is never moved or deleted');
  assert.deepEqual(fs.readFileSync(capturedDocx), EDITED_DOCX, 'the live DOCX keeps the newest unsynchronized edits');
  assert.equal(fs.existsSync(capturedDocx) && fs.existsSync(path.dirname(capturedDocx)), true);

  const logFile = path.join(appDataDir, 'logs', 'word-helper.log');
  const log = fs.readFileSync(logFile, 'utf8');
  assert.match(log, /completed on the server/i, 'the helper log records the remote completion reason');
  assert.ok(log.includes(capturedDocx), 'the helper log names the exact path of the authoritative local document');
});

test('study completed elsewhere with NO local edits: session directory cleans up normally', { timeout: 60000 }, async (t) => {
  const appDataDir = freshAppDataDir(t, 'remote-clean');
  let capturedDocx = '';
  const syncLog = [];
  const result = await runWordListenerSession(
    { caseId: 79, token: `wlt_${'f'.repeat(64)}`, serverOrigin: 'http://127.0.0.1:9', mode: 'ask' },
    {
      appDataDir,
      silentConsole: true,
      bridgePort: false,
      debounceMs: 25,
      lockPollMs: 20,
      fetchImpl: remoteCompletedFetch(syncLog),
      launchEditor: async (docxPath) => {
        capturedDocx = docxPath;   // no local edits
        return { waitForExit: async () => {} };
      },
      launchCompanion: async () => ({ pid: 0, close: async () => {} }),
      dockWindows: async () => ({ docked: true }),
      startBeforePrintMonitor: async () => ({ stop: async () => {} }),
      promptFinalize: async () => { throw new Error('promptFinalize must not run when the server already completed the study'); }
    }
  );
  assert.equal(result.finalized, true);
  assert.equal(result.recoveryPath, undefined, 'no recovery path is reported when there is nothing local to preserve');
  assert.equal(fs.existsSync(capturedDocx), false, 'an untouched session directory is cleaned up as usual');
});

// ─── 3. The minimal study-status endpoint: shape, auth, no heavy payload ──

test('/api/word-addin/studies/:id/status returns only the status and is launch-token authenticated', { timeout: 90000 }, async (t) => {
  const { base, call, login } = await startTestServer(t, { RIS_SOFFICE_PATH: '/nonexistent/soffice' });
  const admin = await login('admin', 'testadmin');
  const createdA = (await call('/api/users', {
    cookie: admin,
    method: 'POST',
    expected: 201,
    body: { username: 'dr_st_a', password: 'Password123!', full_name: 'د. أ', role: 'doctor' }
  })).data;
  const doctorAId = (createdA.user || createdA).id;
  await call('/api/users', {
    cookie: admin,
    method: 'POST',
    expected: 201,
    body: { username: 'dr_st_b', password: 'Password123!', full_name: 'د. ب', role: 'doctor' }
  });
  const doctorA = await login('dr_st_a', 'Password123!');
  const doctorB = await login('dr_st_b', 'Password123!');

  const study = (await call('/api/studies', {
    cookie: admin,
    method: 'POST',
    expected: 201,
    body: {
      full_name: 'مريض الحالة', modality: 'CT', study_name: 'CT Head',
      price: 100, paid_amount: 100, performing_provider_id: doctorAId
    }
  })).data;
  const launch = (await call(`/api/studies/${study.id}/word-launch-token`, {
    cookie: doctorA, method: 'POST', expected: 201, body: { mode: 'draft' }
  })).data;

  const res = await fetch(`${base}/api/word-addin/studies/${study.id}/status`, {
    headers: { Authorization: `Bearer ${launch.token}` }
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(Object.keys(body), ['study'], 'the response is exactly the study object — no priors, no templates, no patient row');
  assert.deepEqual(Object.keys(body.study).sort(), ['id', 'report_stage', 'status'].sort(), 'the study object carries only id/status/report_stage');
  assert.equal(body.study.id, study.id);
  assert.equal(typeof body.study.status, 'string');
  assert.ok(!('full_name' in body.study) && !('patient_id' in body.study), 'no patient data is exposed');

  const anonymous = await fetch(`${base}/api/word-addin/studies/${study.id}/status`);
  assert.equal(anonymous.status, 401, 'the endpoint requires authentication');

  const otherDoctor = await fetch(`${base}/api/word-addin/studies/${study.id}/status`, {
    headers: { cookie: doctorB }
  });
  assert.equal(otherDoctor.status, 403, 'a doctor who is not the assigned author cannot read the study status');
});
