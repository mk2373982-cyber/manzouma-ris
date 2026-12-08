'use strict';

// Regression tests for the PR #66 critical round:
//   1. /api/word-addin/config accepts the taskpane Bearer launch token
//   2. Word Companion is licensed in every facility mode (launch token per mode)
//   3. Daemon IPC is authenticated before any URL/token is forwarded
//   4. DOCX download has an absolute deadline + byte ceiling
//   5. Command IDs dedupe handed-off commands (no double execution)
//   6. Template modalities cover all licensed departments; unknown ones rejected
//   7. PACS shortcut only for imaging studies with a valid viewer URL
//   8. Clipboard filter mirrors the server ext/MIME allowlist (no BMP)
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');

// Async spawn (never blocks the event loop — the in-process daemon/rogue
// server must stay responsive while the child runs).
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
const { JSDOM } = require('jsdom');

const {
  startBackgroundHelperDaemon,
  downloadStudyDocx
} = require('../desktop-listener/listener');
const licensing = require('../lib/licensing');
const { startTestServer } = require('./helpers/server');

const ROOT_DIR = path.resolve(__dirname, '..');
const LISTENER_PATH = path.join(ROOT_DIR, 'desktop-listener', 'listener.js');

function makeEd25519KeyPair() {
  return crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
}

const sha256 = (text) => crypto.createHash('sha256').update(String(text)).digest('hex');

async function waitForCondition(predicate, timeoutMs = 8000, intervalMs = 40) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return true;
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

function mintTokenBody(studyId) {
  return { signature_name: 'د. اختبار' };
}

// ─── 1. Config endpoint: Bearer launch token authentication ─────────────────
test('/api/word-addin/config authenticates the Bearer launch token (valid / unknown / expired / wrong role / study isolation preserved)', { timeout: 120000 }, async (t) => {
  const { call, login, run } = await startTestServer(t, { RIS_SOFFICE_PATH: '/nonexistent/soffice' });
  const admin = await login('admin', 'testadmin');

  await call('/api/users', { cookie: admin, method: 'POST', expected: 201, body: { username: 'dr_cfg1', password: 'Password123!', full_name: 'د. سارة كونفيج', role: 'doctor' } });
  await call('/api/users', { cookie: admin, method: 'POST', expected: 201, body: { username: 'dr_cfg2', password: 'Password123!', full_name: 'د. أحمد كونفيج', role: 'doctor' } });
  const doctor = await login('dr_cfg1', 'Password123!');
  const doctor2 = await login('dr_cfg2', 'Password123!');

  const body = { age: 40, gender: 'ذكر', price: 120, paid_amount: 120 };
  const studyCT = (await call('/api/studies', { cookie: admin, method: 'POST', expected: 201, body: { ...body, full_name: 'مريض كونفيج شعاعي', modality: 'CT', study_name: 'CT Config Auth' } })).data;
  const studyUS = (await call('/api/studies', { cookie: admin, method: 'POST', expected: 201, body: { ...body, full_name: 'مريض كونفيج ثاني', modality: 'US', study_name: 'US Config Auth' } })).data;

  const launch = (await call(`/api/studies/${studyCT.id}/word-launch-token`, { cookie: doctor, method: 'POST', expected: 201, body: mintTokenBody(studyCT.id) })).data;
  assert.match(launch.token, /^wlt_[0-9a-f]{64}$/);

  // Valid Bearer token → 200 with facility config; must carry NO patient data.
  const cfg = await call('/api/word-addin/config', { headers: { Authorization: `Bearer ${launch.token}` } });
  assert.equal(cfg.status, 200);
  assert.equal(cfg.data.facility_mode, 'radiology');
  assert.equal(typeof cfg.data.license.is_active, 'boolean');
  assert.ok(cfg.data.feature_toggles && typeof cfg.data.feature_toggles === 'object');
  const raw = JSON.stringify(cfg.data);
  assert.ok(!raw.includes('مريض كونفيج'), 'facility config must not leak patient data');
  assert.equal(cfg.data.study, undefined);
  assert.equal(cfg.data.patient, undefined);

  // Unknown (well-formed) token → 401; malformed → 401.
  await call('/api/word-addin/config', { headers: { Authorization: `Bearer wlt_${'0'.repeat(64)}` }, expected: 401 });
  await call('/api/word-addin/config', { headers: { Authorization: 'Bearer definitely-not-a-token' }, expected: 401 });

  // Expired token → 401 (expiry enforced exactly as for study-scoped routes).
  await run(`UPDATE word_launch_tokens SET expires_at = datetime('now', '-1 hour') WHERE token_hash = ?`, [sha256(launch.token)]);
  await call('/api/word-addin/config', { headers: { Authorization: `Bearer ${launch.token}` }, expected: 401 });

  // Role demoted to reception after minting → 403 on the very same token.
  const launch2 = (await call(`/api/studies/${studyCT.id}/word-launch-token`, { cookie: doctor, method: 'POST', expected: 201, body: mintTokenBody() })).data;
  await run(`UPDATE users SET role = 'reception' WHERE username = 'dr_cfg1'`);
  await call('/api/word-addin/config', { headers: { Authorization: `Bearer ${launch2.token}` }, expected: 403 });

  // Cookie session path is untouched.
  const viaCookie = await call('/api/word-addin/config', { cookie: admin });
  assert.equal(viaCookie.data.facility_mode, 'radiology');

  // Study isolation: a token bound to studyCT cannot open studyUS context.
  const launch3 = (await call(`/api/studies/${studyCT.id}/word-launch-token`, { cookie: doctor2, method: 'POST', expected: 201, body: mintTokenBody() })).data;
  await call(`/api/word-addin/studies/${studyUS.id}/context`, { headers: { Authorization: `Bearer ${launch3.token}` }, expected: 401 });
  const ctxOwn = await call(`/api/word-addin/studies/${studyCT.id}/context`, { headers: { Authorization: `Bearer ${launch3.token}` } });
  assert.equal(ctxOwn.status, 200);
  assert.equal(ctxOwn.data.study.id, studyCT.id);
});

// ─── 2. Word launch token is issuable in EVERY licensed facility mode ──────
test('word-launch-token succeeds in radiology, lab, clinic, physio and polyclinic licenses (PACS stays radiology/polyclinic-only)', { timeout: 180000 }, async (t) => {
  const devKeys = makeEd25519KeyPair();
  const { call, login } = await startTestServer(t, {
    RIS_SOFFICE_PATH: '/nonexistent/soffice',
    RIS_LICENSE_PUBLIC_KEY: devKeys.publicKey
  });
  const admin = await login('admin', 'testadmin');
  const hwId = (await call('/api/license/status', { cookie: admin })).data.hardware_id;
  const activate = async (facilityMode) => {
    const key = licensing.signLicensePayload({
      facility_name: `منشأة ${facilityMode}`,
      facility_mode: facilityMode,
      hardware_id: hwId,
      plan_type: 'lifetime',
      expires_at: null
    }, devKeys.privateKey);
    await call('/api/license/activate', { cookie: admin, method: 'POST', expected: 200, body: { license_key: key } });
  };
  const registerStudy = async (modality, name) => (await call('/api/studies', {
    cookie: admin,
    method: 'POST',
    expected: 201,
    body: { full_name: name, age: 35, gender: 'ذكر', modality, study_name: `${name} study`, price: 200, paid_amount: 200 }
  })).data;

  // Radiology (default trial), lab, clinic, physio, polyclinic — in order.
  const steps = [
    { mode: 'radiology', modality: 'CT', studyName: 'مريض أشعة لايسन्स' },
    { mode: 'lab', modality: 'LAB', studyName: 'مريض معمل لايسन्स' },
    { mode: 'clinic', modality: 'CLINIC', studyName: 'مريض عيادة لايسन्स' },
    { mode: 'physio', modality: 'PHYSIO', studyName: 'مريض تأهيل لايسन्स' },
    { mode: 'polyclinic', modality: 'CT', studyName: 'مريض مجمع لايسन्स' }
  ];
  for (const step of steps) {
    if (step.mode !== 'radiology') await activate(step.mode);
    const study = await registerStudy(step.modality, step.studyName);
    const minted = await call(`/api/studies/${study.id}/word-launch-token`, {
      cookie: admin,
      method: 'POST',
      expected: 201,
      body: mintTokenBody(study.id)
    });
    assert.match(minted.data.token, /^wlt_[0-9a-f]{64}$/, `${step.mode} must mint a Word launch token`);
  }
});

// ─── 6. Template modality allowlist covers the licensed departments ─────────
test('template save accepts every licensed modality and rejects unknown ones', { timeout: 90000 }, async (t) => {
  const { call, login } = await startTestServer(t, { RIS_SOFFICE_PATH: '/nonexistent/soffice' });
  const admin = await login('admin', 'testadmin');
  await call('/api/users', { cookie: admin, method: 'POST', expected: 201, body: { username: 'dr_tpl', password: 'Password123!', full_name: 'د. قوالب', role: 'doctor' } });
  const doctor = await login('dr_tpl', 'Password123!');
  const study = (await call('/api/studies', {
    cookie: admin,
    method: 'POST',
    expected: 201,
    body: { full_name: 'مريض قوالب', age: 33, gender: 'ذكر', modality: 'CT', study_name: 'CT Templates', price: 150, paid_amount: 150 }
  })).data;

  for (const modality of ['X-Ray', 'CT', 'MRI', 'US', 'LAB', 'CLINIC', 'PHYSIO']) {
    const saved = await call(`/api/word-addin/studies/${study.id}/templates`, {
      cookie: doctor,
      method: 'POST',
      expected: 201,
      body: { title: `قالب ${modality}`, modality, selected_text: `نص تجريبي للقسم ${modality}` }
    });
    assert.equal(saved.data.template.modality, modality);
  }

  await call(`/api/word-addin/studies/${study.id}/templates`, {
    cookie: doctor,
    method: 'POST',
    expected: 400,
    body: { title: 'قالب خاطئ', modality: 'BOGUS', selected_text: 'نص يجب أن يُرفض' }
  });

  // Omitted modality falls back to the study modality (CT here) → allowed.
  const fallback = await call(`/api/word-addin/studies/${study.id}/templates`, {
    cookie: doctor,
    method: 'POST',
    expected: 201,
    body: { title: 'قالب بلا نوع', selected_text: 'نص القالب الافتراضي' }
  });
  assert.equal(fallback.data.template.modality, 'CT');
});

// ─── 4. DOCX download: absolute deadline + byte ceiling ─────────────────────
const DOCX_HEAD = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const tinyDocx = () => Buffer.concat([DOCX_HEAD, Buffer.from('fake-docx-payload')]);
const arrayBufferOf = (buf) => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
const readerOf = (chunks) => ({
  read: (() => {
    let i = 0;
    return async () => (i >= chunks.length
      ? { done: true, value: undefined }
      : { done: false, value: chunks[i++] });
  })(),
  cancel: async () => {}
});

test('downloadStudyDocx: succeeds within deadline; enforces deadline, byte ceiling and content-length pre-check', { timeout: 30000 }, async () => {
  const serverOrigin = 'https://ris.example.test';
  const token = 'wlt_' + 'a'.repeat(64);

  // (a) happy path via arrayBuffer fallback
  const okRes = await downloadStudyDocx({
    serverOrigin, caseId: 7, token,
    fetchImpl: async () => ({ ok: true, status: 200, headers: { get: () => null }, arrayBuffer: async () => arrayBufferOf(tinyDocx()) })
  });
  assert.equal(okRes.subarray(0, 4).equals(DOCX_HEAD), true);

  // (b) fetch never settles → absolute deadline fires
  await assert.rejects(
    downloadStudyDocx({ serverOrigin, caseId: 7, token, deadlineMs: 60, fetchImpl: () => new Promise(() => {}) }),
    /timed out/i
  );

  // (c) slow-drip body that never emits → deadline still fires (not reset by silence)
  await assert.rejects(
    downloadStudyDocx({
      serverOrigin, caseId: 7, token, deadlineMs: 60,
      fetchImpl: async () => ({
        ok: true, status: 200, headers: { get: () => null },
        body: { getReader: () => ({ read: () => new Promise(() => {}), cancel: async () => {} }) }
      })
    }),
    /timed out/i
  );

  // (d) stream exceeding the byte ceiling is aborted mid-way
  const bigChunk = Buffer.alloc(8 * 1024 * 1024, 0x41);
  await assert.rejects(
    downloadStudyDocx({
      serverOrigin, caseId: 7, token, maxBytes: 1024 * 1024,
      fetchImpl: async () => ({
        ok: true, status: 200, headers: { get: () => null },
        body: { getReader: () => readerOf([bigChunk, bigChunk]) }
      })
    }),
    /limit/i
  );

  // (e) declared Content-Length above the ceiling → rejected before reading
  await assert.rejects(
    downloadStudyDocx({
      serverOrigin, caseId: 7, token, maxBytes: 1024,
      fetchImpl: async () => ({
        ok: true, status: 200,
        headers: { get: () => '999999' },
        body: { getReader: () => readerOf([tinyDocx()]) }
      })
    }),
    /limit/i
  );

  // (f) arrayBuffer fallback above the ceiling → rejected after read
  await assert.rejects(
    downloadStudyDocx({
      serverOrigin, caseId: 7, token, maxBytes: 1024,
      fetchImpl: async () => ({ ok: true, status: 200, headers: { get: () => null }, arrayBuffer: async () => arrayBufferOf(Buffer.alloc(4096, 0x42)) })
    }),
    /limit/i
  );

  // (g) non-OK with server-provided Arabic message → surfaced verbatim (bounded error body)
  await assert.rejects(
    downloadStudyDocx({
      serverOrigin, caseId: 7, token,
      fetchImpl: async () => ({
        ok: false, status: 502, headers: { get: () => null },
        arrayBuffer: async () => arrayBufferOf(Buffer.from(JSON.stringify({ error: 'الخادم غير متاح' })))
      })
    }),
    /الخادم غير متاح/
  );

  // (g2) error response whose body NEVER arrives → absolute deadline still fires (queue released)
  const errStart = Date.now();
  await assert.rejects(
    downloadStudyDocx({
      serverOrigin, caseId: 7, token, deadlineMs: 60,
      fetchImpl: async () => ({
        ok: false, status: 502, headers: { get: () => null },
        body: { getReader: () => ({ read: () => new Promise(() => {}), cancel: async () => {} }) }
      })
    }),
    /timed out/i
  );
  assert.ok(Date.now() - errStart < 10000, 'error-body deadline must fire promptly');

  // (g3) error response declaring an enormous body → rejected without unbounded reading
  await assert.rejects(
    downloadStudyDocx({
      serverOrigin, caseId: 7, token,
      fetchImpl: async () => ({
        ok: false, status: 502,
        headers: { get: (name) => (String(name).toLowerCase() === 'content-length' ? String(10 * 1024 * 1024) : null) },
        arrayBuffer: async () => arrayBufferOf(Buffer.from('{"error":"huge"}'))
      })
    }),
    /Failed to download Word report/
  );

  // (h) missing DOCX magic → rejected
  await assert.rejects(
    downloadStudyDocx({
      serverOrigin, caseId: 7, token,
      fetchImpl: async () => ({ ok: true, status: 200, headers: { get: () => null }, arrayBuffer: async () => arrayBufferOf(Buffer.from('not-a-docx')) })
    }),
    /not a valid \.docx/i
  );
});

// ─── 3 + 5. Daemon IPC: authenticated before forwarding; cmdId dedupe ───────
function manzoumaUrl(caseId = 424242) {
  return `manzouma://open?caseId=${caseId}&server=${encodeURIComponent('http://127.0.0.1:9')}&token=${'wlt_' + 'a'.repeat(64)}`;
}

test('daemon auth file: pre-existing insecure file is replaced with 0600; a symlink is refused outright', { timeout: 60000 }, async (t) => {
  const appDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'manzouma-authfile-test-'));
  t.after(() => fs.rmSync(appDataDir, { recursive: true, force: true }));
  const authFile = path.join(appDataDir, 'daemon-auth.json');

  // 1) Pre-existing 0644 file (ours, valid format) → must be replaced securely.
  fs.writeFileSync(authFile, JSON.stringify({ token: 'e'.repeat(64), pid: 111, port: 1 }), { encoding: 'utf8', mode: 0o644 });
  if (process.platform !== 'win32') fs.chmodSync(authFile, 0o644);   // force readable-by-others
  const daemon = await startBackgroundHelperDaemon({ appDataDir, port: 0, enableTray: false });
  t.after(async () => { await daemon.close(); });
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(authFile).mode & 0o077, 0, 'daemon must tighten the auth file to user-private (0600)');
    assert.notEqual(JSON.parse(fs.readFileSync(authFile, 'utf8')).token, 'e'.repeat(64), 'foreign secret must not survive');
  }
  await daemon.close();

  // 2) Symlink at the auth path → daemon must refuse to start (never write through it).
  if (process.platform !== 'win32') {
    const victim = path.join(appDataDir, 'victim.txt');
    fs.writeFileSync(victim, 'do-not-touch');
    fs.rmSync(authFile, { force: true });
    fs.symlinkSync(victim, authFile);
    await assert.rejects(
      startBackgroundHelperDaemon({ appDataDir, port: 0, enableTray: false }),
      /auth file/i
    );
    assert.equal(fs.readFileSync(victim, 'utf8'), 'do-not-touch', 'symlink target must never be overwritten');
  }
});

test('daemon IPC: auth file is user-scoped (0600), /open requires the shared secret, /handshake proves it, cmdId dedupes commands', { timeout: 60000 }, async (t) => {
  const appDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'manzouma-ipc-test-'));
  t.after(() => fs.rmSync(appDataDir, { recursive: true, force: true }));

  const executed = [];
  let failOnce = false;
  let gate = null;   // when set, the sessionRunner parks its next invocation here
  const sessionRunner = async (parsed) => {
    executed.push({ caseId: parsed.caseId, launchId: parsed.launchId || '', at: Date.now() });
    if (failOnce) { failOnce = false; throw new Error('simulated oversized/failed download — queue must be released'); }
    if (gate) { const active = gate; gate = null; await active.promise; }
    return { ok: true };
  };
  const armGate = () => {
    let resolve;
    gate = { promise: new Promise((r) => { resolve = r; }) };
    return () => resolve();
  };
  const daemon = await startBackgroundHelperDaemon({ appDataDir, port: 0, enableTray: false, sessionRunner });
  t.after(async () => { await daemon.close(); });
  assert.equal(daemon.alreadyRunning, false);
  const port = daemon.port;
  assert.ok(port > 0);
  const authFile = path.join(appDataDir, 'daemon-auth.json');

  // Auth file: 64-hex secret, private to the user (POSIX mode check).
  assert.equal(fs.existsSync(authFile), true);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(authFile).mode & 0o777, 0o600, 'auth file must be user-private (0600)');
  }
  const auth = JSON.parse(fs.readFileSync(authFile, 'utf8'));
  assert.match(auth.token, /^[0-9a-f]{64}$/);

  // /health stays public but proves nothing about identity.
  const health = await fetch(`http://127.0.0.1:${port}/health`);
  assert.equal(health.status, 200);

  // POST /open without credentials → 401; wrong/malformed secret → 401.
  for (const header of [undefined, 'Bearer ' + '0'.repeat(64), 'Bearer not-hex']) {
    const res = await fetch(`http://127.0.0.1:${port}/open`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(header ? { authorization: header } : {}) },
      body: JSON.stringify({ url: manzoumaUrl(), cmdId: 'c'.repeat(24) })
    });
    assert.equal(res.status, 401);
    assert.equal((await res.json()).error, 'unauthorized');
  }

  // Handshake: correct nonce → 200 with a verifiable HMAC proof; bad nonce → 400.
  const nonce = crypto.randomBytes(24).toString('hex');
  const hs = await fetch(`http://127.0.0.1:${port}/handshake`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ nonce })
  });
  assert.equal(hs.status, 200);
  const hsBody = await hs.json();
  const expectedProof = crypto.createHmac('sha256', Buffer.from(auth.token, 'hex')).update(nonce).digest('hex');
  assert.equal(hsBody.proof, expectedProof, 'daemon must prove possession of the user-scoped secret');

  const badHs = await fetch(`http://127.0.0.1:${port}/handshake`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ nonce: 'zz-not-hex' })
  });
  assert.equal(badHs.status, 400);

  // Authenticated /open: first call EXECUTES the session runner (202); while
  // that session is still pending, a retry with the same cmdId is acknowledged
  // as a duplicate WITHOUT re-executing. Once the session settles (success
  // here), the launch is consumed — an intentional new open executes again.
  const openPayload = { url: manzoumaUrl(), cmdId: 'ab'.repeat(12) };
  const releaseFirst = armGate();
  const first = await fetch(`http://127.0.0.1:${port}/open`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${auth.token}` },
    body: JSON.stringify(openPayload)
  });
  assert.equal(first.status, 202);
  assert.deepEqual(await first.json(), { ok: true, caseId: 424242 });
  await waitForCondition(() => executed.length === 1, 5000);
  assert.equal(executed[0].caseId, 424242);

  const second = await fetch(`http://127.0.0.1:${port}/open`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${auth.token}` },
    body: JSON.stringify(openPayload)
  });
  assert.equal(second.status, 202);
  const secondBody = await second.json();
  assert.equal(secondBody.duplicate, true, 'pending cmdId must be deduped, never re-executed');
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(executed.length, 1, 'a duplicate pending command must not re-execute the session runner');

  releaseFirst();
  await new Promise((r) => setTimeout(r, 300));   // allow the session to settle and release its dedupe entry
  const thirdAfterSettle = await fetch(`http://127.0.0.1:${port}/open`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${auth.token}` },
    body: JSON.stringify(openPayload)
  });
  assert.equal(thirdAfterSettle.status, 202);
  assert.equal((await thirdAfterSettle.json()).duplicate !== true, true,
    'after the session completes the intent is consumed — an intentional new open must execute');
  await waitForCondition(() => executed.length === 2, 5000);

  // Unauthorized /open must NEVER reach the session runner.
  await fetch(`http://127.0.0.1:${port}/open`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${'0'.repeat(64)}` },
    body: JSON.stringify({ url: manzoumaUrl(777777), cmdId: 'ee'.repeat(12) })
  });
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(executed.some((e) => e.caseId === 777777), false, 'unauthorized /open must not execute the session runner');

  // Launch identity: a NEW token with the SAME client launchId is a duplicate
  // while the launch is pending (the doctor screen re-mints tokens on every
  // retry click) — pending or uncertain launches never double-execute.
  const launchId = 'l'.repeat(24);
  const freshTokenUrl = (caseId) => `manzouma://open?caseId=${caseId}&server=${encodeURIComponent('http://127.0.0.1:9')}&token=${'wlt_' + 'b'.repeat(64)}&launchId=${launchId}`;
  const releaseA = armGate();
  const a = await fetch(`http://127.0.0.1:${port}/open`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${auth.token}` },
    body: JSON.stringify({ url: freshTokenUrl(888888), cmdId: '11'.repeat(12) })
  });
  assert.equal(a.status, 202);
  // Parsed launchId made it through the protocol parser into the runner.
  await waitForCondition(() => executed.some((e) => e.caseId === 888888), 5000);
  // Same intent, DIFFERENT token + DIFFERENT cmdId → still deduped (pending).
  const b = await fetch(`http://127.0.0.1:${port}/open`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${auth.token}` },
    body: JSON.stringify({ url: freshTokenUrl(888888), cmdId: '22'.repeat(12) })
  });
  assert.equal(b.status, 202);
  assert.equal((await b.json()).duplicate, true, 'same launchId with a re-minted token must dedupe while pending');
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(executed.filter((e) => e.caseId === 888888).length, 1, 'launchId retry while pending must never re-execute');

  // Session A completes — the intent is consumed; the same launchId executes
  // again as an intentional new open.
  releaseA();
  await new Promise((r) => setTimeout(r, 300));
  const b2 = await fetch(`http://127.0.0.1:${port}/open`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${auth.token}` },
    body: JSON.stringify({ url: freshTokenUrl(888888), cmdId: '22'.repeat(12) })
  });
  assert.equal(b2.status, 202);
  assert.equal((await b2.json()).duplicate !== true, true, 'after completion the same launchId is an intentional new open');
  await waitForCondition(() => executed.filter((e) => e.caseId === 888888).length === 2, 5000);
  // A DIFFERENT launchId (intentional new open) MUST execute again.
  const c = await fetch(`http://127.0.0.1:${port}/open`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${auth.token}` },
    body: JSON.stringify({ url: freshTokenUrl(888888).replace(launchId, 'l'.repeat(23) + 'x'), cmdId: '33'.repeat(12) })
  });
  assert.equal(c.status, 202);
  await waitForCondition(() => executed.filter((e) => e.caseId === 888888).length === 3, 5000);

  // Queue survives a thrown session — failure releases the single-Word queue.
  failOnce = true;
  const failRes = await fetch(`http://127.0.0.1:${port}/open`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${auth.token}` },
    body: JSON.stringify({ url: manzoumaUrl(999901), cmdId: '77'.repeat(12) })
  });
  assert.equal(failRes.status, 202);
  await waitForCondition(() => executed.some((e) => e.caseId === 999901), 5000);

  // A DIFFERENT command (new study) is still accepted — the queue is not wedged.
  const third = await fetch(`http://127.0.0.1:${port}/open`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${auth.token}` },
    body: JSON.stringify({ url: manzoumaUrl(424243), cmdId: 'cd'.repeat(12) })
  });
  assert.equal(third.status, 202);
  assert.equal((await third.json()).ok, true);

  // Closing the daemon removes the auth file (no stale secrets left behind).
  await daemon.close();
  assert.equal(fs.existsSync(authFile), false);
});

test('runCli hands the command to the proven daemon and exits; the bearer token never reaches the log file', { timeout: 60000 }, async (t) => {
  const appDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'manzouma-handoff-test-'));
  t.after(() => fs.rmSync(appDataDir, { recursive: true, force: true }));

  const daemon = await startBackgroundHelperDaemon({ appDataDir, port: 0, enableTray: false });
  t.after(async () => { await daemon.close(); });

  const url = manzoumaUrl();
  const rawToken = 'wlt_' + 'a'.repeat(64);
  const child = await runHelper([LISTENER_PATH, url], {
    ...process.env, MANZOUMA_APPDATA_DIR: appDataDir, MANZOUMA_DAEMON_PORT: String(daemon.port)
  });
  assert.equal(child.status, 0, `CLI should hand off cleanly. stderr: ${child.stderr}`);

  const logFile = path.join(appDataDir, 'logs', 'word-helper.log');
  const log = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
  assert.match(log, /Command handed to the running background daemon/);
  assert.equal(log.includes(rawToken), false, 'launch token must never be written to the log');
  assert.equal(String(child.stdout + child.stderr).includes(rawToken), false, 'launch token must never be printed');
});

test('runCli refuses to forward the URL to a loopback responder it cannot authenticate', { timeout: 60000 }, async (t) => {
  // Rogue process squatting on the daemon port: answers /handshake with a
  // bogus proof (it does not know the user-scoped secret).
  const rogueRequests = [];
  const rogue = require('node:http').createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      rogueRequests.push({ method: req.method, url: req.url, headers: req.headers, body });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, proof: '00'.repeat(32) }));
    });
  });
  await new Promise((resolve) => rogue.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => rogue.close(resolve)));
  const roguePort = rogue.address().port;

  // A daemon-auth.json for a DIFFERENT user secret (valid format, 0600, this uid).
  const appDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'manzouma-rogue-test-'));
  t.after(() => fs.rmSync(appDataDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(appDataDir, 'daemon-auth.json'),
    JSON.stringify({ token: 'f'.repeat(64), pid: 1, port: roguePort, createdAt: new Date().toISOString() }),
    { encoding: 'utf8', mode: 0o600 });

  const url = manzoumaUrl();
  const rawToken = 'wlt_' + 'a'.repeat(64);
  const child = await runHelper([LISTENER_PATH, url], {
    ...process.env, MANZOUMA_APPDATA_DIR: appDataDir, MANZOUMA_DAEMON_PORT: String(roguePort)
  });

  // The squatter answers /handshake with a bogus proof, so the CLI must:
  // (a) NEVER deliver the URL/token to it, (b) NEVER fall back to an inline
  // session either — overlapping the (possibly real, stuck) helper process is
  // exactly what must not happen — and (c) exit non-zero with a clear message.
  const handedOff = rogueRequests.some((r) => r.url === '/open');
  assert.equal(handedOff, false, 'the manzouma:// URL must not reach the unauthenticated responder');
  assert.equal(
    rogueRequests.some((r) => String(r.body).includes(rawToken)),
    false,
    'the launch token must not reach the unauthenticated responder'
  );
  assert.notEqual(child.status, 0, 'CLI must refuse to run inline when an unauthenticated process occupies the daemon port');
  assert.match(String(child.stderr) + String(child.stdout), /تعذر التحقق/, 'CLI must explain that the daemon identity could not be verified');
});

test('daemon exists but cannot be authenticated → CLI refuses an inline session and never sends the URL', { timeout: 60000 }, async (t) => {
  const appDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'manzouma-noauth-test-'));
  t.after(() => fs.rmSync(appDataDir, { recursive: true, force: true }));
  // No daemon-auth.json on purpose; the port answers /health like a real
  // helper would — but identity can never be established, so the CLI must
  // refuse: no handoff, no inline fallback, no overlap.
  const seen = [];
  const fake = require('node:http').createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, body });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, service: 'manzouma-word-helper' }));
    });
  });
  await new Promise((resolve) => fake.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => fake.close(resolve)));

  const rawToken = 'wlt_' + 'a'.repeat(64);
  const child = await runHelper([LISTENER_PATH, manzoumaUrl()], {
    ...process.env, MANZOUMA_APPDATA_DIR: appDataDir, MANZOUMA_DAEMON_PORT: String(fake.address().port)
  });
  assert.notEqual(child.status, 0, 'CLI must refuse to run inline when identity cannot be established');
  assert.match(String(child.stderr) + String(child.stdout), /تعذر التحقق/, 'CLI must explain the refusal');
  assert.equal(seen.some((r) => r.url === '/open'), false, 'URL must never reach an unauthenticated process');
  assert.equal(seen.some((r) => String(r.body).includes(rawToken)), false, 'token must never reach an unauthenticated process');
});

test('proven non-delivery (TCP refused on the daemon port) → inline fallback IS attempted', { timeout: 60000 }, async (t) => {
  const net = require('node:net');
  // Grab an ephemeral port and close it so nothing is listening there.
  const freePort = await new Promise((resolve) => {
    const probe = net.createServer();
    probe.listen(0, '127.0.0.1', () => {
      const p = probe.address().port;
      probe.close(() => resolve(p));
    });
  });
  const appDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'manzouma-refused-test-'));
  t.after(() => fs.rmSync(appDataDir, { recursive: true, force: true }));

  const child = await runHelper([LISTENER_PATH, manzoumaUrl()], {
    ...process.env, MANZOUMA_APPDATA_DIR: appDataDir, MANZOUMA_DAEMON_PORT: String(freePort)
  });
  // Non-delivery is proven (connection refused), so the CLI falls back to the
  // inline path — which then fails fast against the unreachable origin. The
  // log must show the fallback was taken (never taken when alive-but-unproven).
  const logFile = path.join(appDataDir, 'logs', 'word-helper.log');
  const log = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
  assert.match(log, /No daemon listening — running inline/, 'inline fallback requires proven non-delivery');
  assert.notEqual(child.status, 0);
});

// ─── 8. Clipboard paste filter mirrors the server allowlist (no BMP) ───────
function mountDoctorDomLocal(base, cookie) {
  const { runPageScripts } = require('./helpers/page');
  const docHtml = fs.readFileSync(path.join(ROOT_DIR, 'public/doctor.html'), 'utf8');
  const dom = new JSDOM(docHtml, {
    url: `${base}/doctor.html`,
    pretendToBeVisual: true,
    runScripts: 'outside-only'
  });
  const dw = dom.window;
  const activeIntervals = [];
  const origSetInterval = dw.setInterval.bind(dw);
  dw.setInterval = (fn, ms, ...rest) => {
    const id = origSetInterval(fn, ms, ...rest);
    activeIntervals.push(id);
    return id;
  };
  dw.Blob = Blob;
  dw.File = File;
  dw.FormData = FormData;
  dw.AbortController = AbortController;
  dw.AbortSignal = AbortSignal;
  dw.requestAnimationFrame = (cb) => setTimeout(cb, 0);
  dw.fetch = (url, opts = {}) => fetch(new URL(url, base), {
    ...opts,
    headers: { ...(opts.headers || {}), cookie, origin: base }
  });
  dw.EventSource = class { addEventListener() {} close() {} };
  runPageScripts(dw, docHtml);
  return {
    window: dw,
    close: async () => {
      activeIntervals.forEach((id) => dw.clearInterval(id));
      dom.window.close();
    }
  };
}

test('Ctrl+V paste filter: mixed batch uploads only server-allowed files; BMP-only batch never reaches the uploader', { timeout: 90000 }, async (t) => {
  const { startTestServer: start } = require('./helpers/server');
  const env = await start(t, { RIS_SOFFICE_PATH: '/nonexistent/soffice' });
  const admin = await env.login('admin', 'testadmin');
  const created = (await env.call('/api/studies', {
    cookie: admin,
    method: 'POST',
    expected: 201,
    body: { full_name: 'مريض لصق مختلط', age: 40, gender: 'ذكر', modality: 'CT', study_name: 'CT Mixed Paste', price: 0, paid_amount: 0 }
  })).data;
  const study = created.study || created;

  const dom = mountDoctorDomLocal(env.base, admin);
  try {
    await waitForCondition(() => Boolean(dom.window.document.querySelector(`[data-study-id="${study.id}"]`)));
    dom.window.document.querySelector(`[data-study-id="${study.id}"]`).click();

    const uploads = [];
    const origUpload = dom.window.RIS.uploadStudyImagesWithProgress;
    dom.window.RIS.uploadStudyImagesWithProgress = async (studyId, fileList, onProgress) => {
      uploads.push({ studyId, files: Array.from(fileList || []) });
      if (typeof onProgress === 'function') onProgress(50);
      return { images: [], documents: [], uploaded: [] };
    };

    const mkFile = (name, type, seed) => new dom.window.File([Uint8Array.from([seed, seed + 1, seed + 2])], name, { type });
    const paste = (files) => {
      const ev = new dom.window.Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'clipboardData', { value: { files } });
      dom.window.document.dispatchEvent(ev);
    };

    // Mixed batch: JPG + PDF valid; BMP + TIFF + SVG invalid → only the two valid files upload.
    paste([
      mkFile('scan-1.jpg', 'image/jpeg', 1),
      mkFile('scan-2.bmp', 'image/bmp', 4),
      mkFile('scan-3.pdf', 'application/pdf', 7),
      mkFile('scan-4.tiff', 'image/tiff', 10),
      mkFile('scan-5.svg', 'image/svg+xml', 13)
    ]);
    await waitForCondition(() => uploads.length === 1, 4000);
    assert.deepEqual(uploads[0].files.map((f) => f.name), ['scan-1.jpg', 'scan-3.pdf'],
      'valid files of a mixed batch must upload; BMP/TIFF/SVG must be filtered out');

    // BMP-only batch: nothing uploads at all.
    paste([mkFile('legacy.bmp', 'image/bmp', 30)]);
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(uploads.length, 1, 'a BMP-only paste must never reach the uploader');

    // A PNG with a lying BMP MIME is rejected (server requires ext+MIME pair).
    paste([mkFile('rogue.png', 'image/bmp', 60)]);
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(uploads.length, 1, 'ext/MIME mismatch must never reach the uploader');

    dom.window.RIS.uploadStudyImagesWithProgress = origUpload;
  } finally {
    await dom.close();
  }
});

// ─── 7. PACS shortcut only for imaging studies with a valid viewer URL ─────
const FACILITY_MODE_JS = fs.readFileSync(path.join(ROOT_DIR, 'public/facility-mode.js'), 'utf8');
const CLINICAL_GUARD_JS = fs.readFileSync(path.join(ROOT_DIR, 'public/word-addin/clinical-guard.js'), 'utf8');
const SNIPPETS_JS = fs.readFileSync(path.join(ROOT_DIR, 'public/word-addin/snippets.js'), 'utf8');
const TASKPANE_JS = fs.readFileSync(path.join(ROOT_DIR, 'public/word-addin/taskpane.js'), 'utf8');
const ADDIN_HTML = fs.readFileSync(path.join(ROOT_DIR, 'public/word-addin/index.html'), 'utf8');

async function bootCompanionTaskpane({ base, studyId, token }) {
  const dom = new JSDOM(ADDIN_HTML, {
    url: `${base}/word-addin/index.html?studyId=${studyId}&token=${encodeURIComponent(token)}&server=${encodeURIComponent(base)}&bridgePort=54319`,
    runScripts: 'outside-only',
    pretendToBeVisual: true
  });
  const w = dom.window;
  w.AbortController = AbortController;
  w.AbortSignal = AbortSignal;
  w.EventSource = class { addEventListener() {} close() {} };
  w.fetch = (url, opts = {}) => fetch(new URL(url, base), {
    ...opts,
    headers: { ...(opts.headers || {}), Authorization: `Bearer ${token}` }
  });
  w.open = () => null;
  w.eval(FACILITY_MODE_JS);
  w.eval(CLINICAL_GUARD_JS);
  w.eval(SNIPPETS_JS);
  w.eval(TASKPANE_JS);
  return dom;
}

test('PACS shortcut follows the licensed mode AND the study department AND a valid viewer URL', { timeout: 240000 }, async (t) => {
  const devKeys = makeEd25519KeyPair();
  const { base, call, login } = await startTestServer(t, {
    RIS_SOFFICE_PATH: '/nonexistent/soffice',
    RIS_LICENSE_PUBLIC_KEY: devKeys.publicKey,
    ORTHANC_PUBLIC_URL: 'https://pacs.example.test/orthanc'
  });
  const admin = await login('admin', 'testadmin');
  const hwId = (await call('/api/license/status', { cookie: admin })).data.hardware_id;
  const activate = async (facilityMode) => {
    const key = licensing.signLicensePayload({
      facility_name: `منشأة ${facilityMode}`,
      facility_mode: facilityMode,
      hardware_id: hwId,
      plan_type: 'lifetime',
      expires_at: null
    }, devKeys.privateKey);
    await call('/api/license/activate', { cookie: admin, method: 'POST', expected: 200, body: { license_key: key } });
  };
  const registerStudy = async (modality, fullName) => (await call('/api/studies', {
    cookie: admin,
    method: 'POST',
    expected: 201,
    body: { full_name: fullName, age: 45, gender: 'ذكر', modality, study_name: `${modality} PACS Gate ${fullName}`, price: 200, paid_amount: 200 }
  })).data;
  const mint = async (studyId) => (await call(`/api/studies/${studyId}/word-launch-token`, {
    cookie: admin, method: 'POST', expected: 201, body: { signature_name: 'د. باك س' }
  })).data.token;

  const scenarios = [
    // Default radiology license — CT imaging study with PACS configured → VISIBLE
    { name: 'radiology CT', modality: 'CT', fullName: 'مريض باكس شعاعي', mode: 'radiology', visible: true },
    // Lab license — LAB study → HIDDEN (capability false for lab)
    { name: 'lab LAB', modality: 'LAB', fullName: 'مريض باكس معملي', mode: 'lab', visible: false },
    // Polyclinic: PACS is department-scoped — LAB study HIDDEN, CT study VISIBLE
    { name: 'polyclinic LAB', modality: 'LAB', fullName: 'مريض باكس مجمع معملي', mode: 'polyclinic', visible: false },
    { name: 'polyclinic CT', modality: 'CT', fullName: 'مريض باكس مجمع شعاعي', mode: 'polyclinic', visible: true }
  ];

  let currentMode = 'radiology';
  for (const scenario of scenarios) {
    if (scenario.mode !== currentMode) {
      await activate(scenario.mode);
      currentMode = scenario.mode;
    }
    const study = await registerStudy(scenario.modality, scenario.fullName);
    const token = await mint(study.id);
    const dom = await bootCompanionTaskpane({ base, studyId: study.id, token });
    const w = dom.window;
    try {
      // Witness 1: patient context loaded (loadCaseContext applied).
      await waitForCondition(() => {
        const label = w.document.getElementById('patientNameLabel');
        return label && label.textContent.includes(scenario.fullName);
      }, 15000);
      // Witness 2: facility config applied — the helper chips rendered
      // (applyFacilityConfig ran, which is the last PACS-visibility writer).
      await waitForCondition(() => {
        const wrap = w.document.getElementById('helperQuickActions');
        return wrap && !wrap.hidden && wrap.querySelectorAll('button').length > 0;
      }, 15000);
      // Both writers have run — visibility is now deterministic, assert it.
      const btn = w.document.getElementById('openPacsBtn');
      assert.equal(btn.hidden, !scenario.visible, `${scenario.name}: openPacsBtn visibility mismatch`);
      const chip = w.document.querySelector('#helperQuickActions [data-helper-action="pacs"]');
      assert.equal(Boolean(chip), scenario.visible, `${scenario.name}: PACS quick-action chip visibility mismatch`);
    } finally {
      w.close();
    }
  }
});

test('per-user daemon ports: distinct appDataDirs both bind; a second live daemon on the same user dir is detected and never duplicated', { timeout: 60000 }, async (t) => {
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'manzouma-portsA-'));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'manzouma-portsB-'));
  t.after(() => fs.rmSync(dirA, { recursive: true, force: true }));
  t.after(() => fs.rmSync(dirB, { recursive: true, force: true }));

  // Two different user profiles derive (or fall through) to working daemons.
  const daemonA = await startBackgroundHelperDaemon({ appDataDir: dirA, port: 0, enableTray: false });
  t.after(async () => { await daemonA.close(); });
  const daemonB = await startBackgroundHelperDaemon({ appDataDir: dirB, port: 0, enableTray: false });
  t.after(async () => { await daemonB.close(); });
  assert.ok(daemonA.port > 0 && daemonB.port > 0);
  assert.notEqual(daemonA.port, daemonB.port, 'different user profiles must not fight over one port');

  // Both recorded their ACTUAL bound port in their own user-scoped auth file.
  const authA = JSON.parse(fs.readFileSync(path.join(dirA, 'daemon-auth.json'), 'utf8'));
  const authB = JSON.parse(fs.readFileSync(path.join(dirB, 'daemon-auth.json'), 'utf8'));
  assert.equal(authA.port, daemonA.port);
  assert.equal(authB.port, daemonB.port);

  // Same user dir, daemon already live → the second start is detected and
  // does NOT spawn a competitor; ports stay equal.
  const daemonA2 = await startBackgroundHelperDaemon({ appDataDir: dirA, port: 0, enableTray: false });
  assert.equal(daemonA2.alreadyRunning, true);
  assert.equal(daemonA2.port, daemonA.port);
});

test('implicit per-user port lands in the documented derivation range', { timeout: 60000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'manzouma-portsRng-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const daemon = await startBackgroundHelperDaemon({ appDataDir: dir, port: undefined, enableTray: false });
  t.after(async () => { await daemon.close(); });
  assert.ok(daemon.port >= 54000 && daemon.port < 55000 + 10, `derived port ${daemon.port} out of documented range`);
});
