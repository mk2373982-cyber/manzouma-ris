#!/usr/bin/env node
'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const http = require('http');
const crypto = require('crypto');
const { spawn, exec, execFileSync } = require('child_process');
const {
  DEFAULT_BRIDGE_PORT,
  DEFAULT_SIDEBAR_WIDTH,
  startLocalComBridge,
  defaultStartBeforePrintMonitor,
  dockWindowsSideBySide,
  defaultLaunchCompanionWindow
} = require('./com-bridge');

const APP_VERSION = '1.0.0';
const APP_FOLDER_NAME = 'ManzoumaWordHelper';
const DEFAULT_DAEMON_PORT = 54320;
const MAX_LOG_BYTES = 2 * 1024 * 1024;
const DAEMON_AUTH_FILE_NAME = 'daemon-auth.json';
const HELPER_LOCK_FILE_NAME = 'word-helper.lock';
// How long a freshly written (or unparsable) lock is treated as "startup in
// flight" instead of stale. Beyond this the lock can be reclaimed safely.
const HELPER_LOCK_STARTUP_GRACE_MS = 15000;
// Absolute ceiling for the DOCX download ONLY (never applies to the editing session).
const DOCX_DOWNLOAD_DEADLINE_MS = 45000;
// Absolute ceiling for any DOCX upload (autosave / final save). The clinician's
// editing session itself stays unbounded — this limits one HTTP request only.
const UPLOAD_DEADLINE_MS = 45000;
// Hard cap on downloaded DOCX bytes — protects the single-Word session queue.
const DOCX_MAX_BYTES = 25 * 1024 * 1024;
// Dedupe window for handed-off commands (survives a CLI retry double-click).
const RECENT_COMMAND_TTL_MS = 10 * 60 * 1000;
// Hard cap on a non-2xx response body (error payloads are tiny JSON).
const ERROR_BODY_MAX_BYTES = 64 * 1024;
const DOCX_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

/**
 * Resolves the user-writable %LOCALAPPDATA%\ManzoumaWordHelper directory so the
 * packaged executable installed inside C:\Program Files\Manzouma Word Helper\
 * never writes temporary .docx files, companion browser profiles, or logs into
 * read-only Program Files.
 */
function resolveAppDataDir(customBaseDir = '', env = process.env, platform = process.platform) {
  const explicit = String(customBaseDir || env.MANZOUMA_APPDATA_DIR || '').trim();
  if (explicit) return path.resolve(explicit);

  const localAppData = String(env.LOCALAPPDATA || env.LocalAppData || '').trim();
  if (localAppData) {
    return path.join(localAppData, APP_FOLDER_NAME);
  }
  if (platform === 'win32') {
    return path.join(os.homedir(), 'AppData', 'Local', APP_FOLDER_NAME);
  }
  return path.join(os.tmpdir(), APP_FOLDER_NAME);
}

function resolveAppPaths(customBaseDir = '', env = process.env, platform = process.platform) {
  const appDataDir = resolveAppDataDir(customBaseDir, env, platform);
  const sessionsDir = path.join(appDataDir, 'sessions');
  const logsDir = path.join(appDataDir, 'logs');
  const logFilePath = path.join(logsDir, 'word-helper.log');
  const daemonStateFile = path.join(appDataDir, 'daemon-state.json');
  const daemonAuthFile = path.join(appDataDir, DAEMON_AUTH_FILE_NAME);

  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.mkdirSync(logsDir, { recursive: true });

  return {
    appDataDir,
    sessionsDir,
    logsDir,
    logFilePath,
    daemonStateFile,
    daemonAuthFile
  };
}

/**
 * Per-user daemon port. Two different Windows accounts on one PC get
 * distinct LOCALAPPDATA roots, so hashing the (lower-cased) appDataDir
 * yields distinct, stable ports — no registry, no global state, Win7-safe.
 * Explicit port override (env/option) always wins; the daemon writes the
 * port it actually bound into daemon-auth.json as the CLI's source of truth.
 */
const MAX_CONTEXT_BODY_BYTES = 256 * 1024;   // the study context payload is small; anything larger is bogus
const DERIVED_PORT_BASE = 54000;
const DERIVED_PORT_SPAN = 1000;           // 54000..54999
const PORT_BIND_ATTEMPTS = 10;            // tolerate a small hash-collision or squatter band
// ─── Exclusive per-user helper ownership lock ──────────────────────────────
// One Windows account must never run two helper sessions (or two daemons)
// against the same Word instance. The lock file lives inside the per-user
// LOCALAPPDATA folder and is created with exclusive 'wx' semantics. A lock
// whose pid is dead is reclaimed; a fresh-but-unreadable lock is honoured
// (startup in flight) until HELPER_LOCK_STARTUP_GRACE_MS passes.
function helperLockPath(appDataDir) {
  return path.join(appDataDir, HELPER_LOCK_FILE_NAME);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but belongs to another user — treat as alive.
    return Boolean(err && err.code === 'EPERM');
  }
}

function readHelperLock(lockPath) {
  try {
    const raw = fs.readFileSync(lockPath, 'utf8');
    const data = JSON.parse(raw);
    const pid = Number(data && data.pid);
    const lockId = String((data && data.lockId) || '');
    if (!Number.isInteger(pid) || pid <= 0 || !/^[0-9a-f]{16,64}$/i.test(lockId)) return null;
    return { pid, lockId, mode: String(data.mode || 'helper'), startedAt: String(data.startedAt || '') };
  } catch {
    return null;
  }
}

// Reclaim a lock whose owner died WITHOUT ever deleting a newly acquired
// live lock. The lock is first renamed to a unique quarantine name (atomic),
// and the reclamation decision is made on the quarantined inode, never on
// lockPath — a lock created at lockPath in the meantime is a different inode
// and stays untouched. Returns 'reclaimed' | 'contended' | 'error'. The only
// restore path uses exclusive 'wx' creation with the original bytes, so no
// filesystem capability beyond basic file creation is required.
function reclaimStaleHelperLock(lockPath) {
  const quarantine = `${lockPath}.stale-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  try {
    fs.renameSync(lockPath, quarantine);
  } catch {
    // Someone else already reclaimed it or replaced it — treat as contention.
    return 'contended';
  }
  let rawQuarantined = null;
  try { rawQuarantined = fs.readFileSync(quarantine, 'utf8'); } catch { rawQuarantined = null; }
  const quarantined = rawQuarantined === null ? null : readHelperLock(quarantine);
  if (quarantined && isPidAlive(quarantined.pid)) {
    // The lock was NOT actually stale (pid recycled, or the payload changed
    // between the caller's check and the rename). Put the SAME payload back at
    // lockPath with exclusive 'wx' creation — never overwriting a lock another
    // helper acquired while we had this one aside, and working on filesystems
    // without hard-link support (FAT/exFAT). On success the quarantine is
    // removed; on EEXIST the new owner's lock stays put; on any other failure
    // the live record is kept as the quarantine file and nothing is deleted.
    try {
      fs.writeFileSync(lockPath, rawQuarantined, { flag: 'wx', mode: 0o600 });
      try { fs.rmSync(quarantine, { force: true }); } catch { /* best effort */ }
    } catch (err) {
      if (!(err && err.code === 'EEXIST')) {
        // Lock directory effectively unwritable — the live record stays as
        // evidence and the caller refuses to start a competitor.
        try { fs.chmodSync(quarantine, 0o600); } catch { /* best effort */ }
      }
    }
    return 'contended';
  }
  // Verified dead (or an abandoned unreadable lock) — only the private
  // quarantine inode is removed; lockPath is never touched.
  try {
    fs.rmSync(quarantine, { force: true });
    return 'reclaimed';
  } catch {
    return 'error';
  }
}

function acquireHelperLock(appDataDir, { mode = 'helper' } = {}) {
  const lockPath = helperLockPath(appDataDir);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const lockId = crypto.randomBytes(16).toString('hex');
    const payload = JSON.stringify({ pid: process.pid, lockId, mode, startedAt: new Date().toISOString() });
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      try { fs.writeSync(fd, payload, null, 'utf8'); } finally { fs.closeSync(fd); }
      if (process.platform !== 'win32') {
        try { fs.chmodSync(lockPath, 0o600); } catch { /* best effort */ }
      }
      let released = false;
      return {
        acquired: true,
        lockPath,
        lockId,
        release() {
          if (released) return;
          released = true;
          // Only remove the lock if WE still own it — after a reclaim by a
          // newer instance, blindly deleting would orphan the new owner.
          const current = readHelperLock(lockPath);
          if (current && current.lockId === lockId) {
            try { fs.rmSync(lockPath, { force: true }); } catch { /* best effort */ }
          }
        }
      };
    } catch (err) {
      if (!err || err.code !== 'EEXIST') {
        return { acquired: false, reason: (err && err.code) || 'lock-error' };
      }
      // Lock exists. Decide whether the recorded owner is alive.
      const existing = readHelperLock(lockPath);
      if (existing && isPidAlive(existing.pid)) {
        return { acquired: false, reason: 'held', ownerPid: existing.pid, ownerMode: existing.mode };
      }
      if (!existing) {
        // Unreadable lock: honour it while young (startup writing the payload);
        // reclaim once it is clearly abandoned.
        try {
          const stat = fs.statSync(lockPath);
          if (Date.now() - stat.mtimeMs < HELPER_LOCK_STARTUP_GRACE_MS) {
            return { acquired: false, reason: 'starting' };
          }
        } catch { return { acquired: false, reason: 'lock-error' }; }
      }
      const outcome = reclaimStaleHelperLock(lockPath);
      if (outcome !== 'reclaimed') {
        return { acquired: false, reason: 'reclaim-failed' };
      }
      // One reclaim attempt only, then a single wx retry in the loop.
    }
  }
  return { acquired: false, reason: 'reclaim-failed' };
}

function deriveDaemonPort(appDataDir) {
  const digest = crypto.createHash('sha256').update(String(appDataDir || '').toLowerCase()).digest();
  return DERIVED_PORT_BASE + (digest.readUInt16BE(0) % DERIVED_PORT_SPAN);
}

function formatLogEntry(level, args) {
  const stamp = new Date().toISOString();
  const message = args
    .map((item) => {
      if (item instanceof Error) return item.stack || item.message;
      if (typeof item === 'object' && item !== null) {
        try { return JSON.stringify(item); } catch { return String(item); }
      }
      return String(item);
    })
    .join(' ');
  return `[${stamp}] [${level}] [PID:${process.pid}] ${message}\n`;
}

function appendHelperLogLine(logFilePath, line) {
  try {
    if (fs.existsSync(logFilePath)) {
      const stat = fs.statSync(logFilePath);
      if (stat.size >= MAX_LOG_BYTES) {
        const rotated = `${logFilePath}.prev`;
        try { fs.rmSync(rotated, { force: true }); } catch {}
        try { fs.renameSync(logFilePath, rotated); } catch {}
      }
    }
    fs.appendFileSync(logFilePath, line, { encoding: 'utf8' });
  } catch {
    // Logging must never crash clinical document sync
  }
}

function createHelperLogger({ appDataDir = '', delegate = null, silentConsole = false } = {}) {
  const { logFilePath } = resolveAppPaths(appDataDir);
  return {
    logFilePath,
    log: (...args) => {
      appendHelperLogLine(logFilePath, formatLogEntry('INFO', args));
      if (delegate && typeof delegate.log === 'function' && !silentConsole) {
        delegate.log(...args);
      }
    },
    error: (...args) => {
      appendHelperLogLine(logFilePath, formatLogEntry('ERROR', args));
      if (delegate && typeof delegate.error === 'function' && !silentConsole) {
        delegate.error(...args);
      }
    }
  };
}


// ─── Daemon IPC authentication (user-scoped shared secret) ─────────────────
// A process listening on 127.0.0.1 proves nothing about WHOSE process it is.
// The daemon keeps a random 256-bit secret in a user-scoped file (mode 0600
// on POSIX, owned by the current uid — refused otherwise; on Windows the
// per-user LOCALAPPDATA ACL plays the same role). The CLI never sends the
// manzouma:// URL (which carries the Word launch bearer token) until the
// loopback responder has PROVEN knowledge of the secret via an HMAC
// challenge-response (POST /handshake). Port squatters and other users'
// processes therefore never receive tokens or patient document URLs.
function writeDaemonAuthFile(filePath, secret, port) {
  const payload = JSON.stringify({ token: secret, pid: process.pid, port, createdAt: new Date().toISOString() });
  // Exclusive creation (wx) — never silently overwrite/adopt a pre-existing,
  // possibly attacker-planted, file. If one exists and is a regular file (not
  // a symlink) owned by us, replace it exactly once, then re-check.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(filePath, 'wx', 0o600);
      try {
        fs.writeSync(fd, payload, null, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      // wx ignores the mode bits on some platforms — enforce restrictive perms after the fact.
      if (process.platform !== 'win32') {
        try { fs.chmodSync(filePath, 0o600); } catch { /* best effort */ }
      }
      return true;
    } catch (err) {
      if (attempt === 0 && err && err.code === 'EEXIST') {
        let stat = null;
        try { stat = fs.lstatSync(filePath); } catch { return false; }
        if (!stat.isFile() || stat.isSymbolicLink()) return false;   // refuse symlinks/devices
        if (process.platform !== 'win32') {
          const uid = typeof process.getuid === 'function' ? process.getuid() : null;
          if (uid !== null && stat.uid !== uid) return false;          // not ours
        }
        try { fs.rmSync(filePath, { force: true }); } catch { return false; }
        continue;
      }
      if (attempt === 0) {
        // First attempt failed for a non-EEXIST reason — no retry.
        return false;
      }
      return false;
    }
  }
  return false;
}

function readDaemonAuthFile(filePath) {
  try {
    if (process.platform !== 'win32') {
      const stat = fs.statSync(filePath);
      const uid = typeof process.getuid === 'function' ? process.getuid() : null;
      if (uid !== null && stat.uid !== uid) return null;   // different owner — refuse
      if ((stat.mode & 0o077) !== 0) return null;          // readable by group/other — refuse
    }
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const token = String((data && data.token) || '');
    if (!/^[0-9a-f]{64}$/i.test(token)) return null;
    return { token: token.toLowerCase(), pid: Number(data.pid) || 0, port: Number(data.port) || 0 };
  } catch {
    return null;
  }
}

function removeDaemonAuthFile(filePath) {
  try { fs.rmSync(filePath, { force: true }); } catch {}
}

function daemonProof(secretHex, nonce) {
  return crypto.createHmac('sha256', Buffer.from(secretHex, 'hex')).update(String(nonce).toLowerCase()).digest('hex');
}

function proofsMatch(expectedHex, gotHex) {
  const a = Buffer.from(String(expectedHex), 'hex');
  const b = Buffer.from(String(gotHex || ''), 'hex');
  return a.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Reads a fetch Response into a Buffer with a hard byte ceiling. Aborts the
 * body stream as soon as the limit is exceeded so a slow-drip or endless
 * response cannot pin the single-Word session queue.
 */
async function readResponseBufferWithLimit(response, maxBytes) {
  const declared = Number(response && response.headers && typeof response.headers.get === 'function'
    ? response.headers.get('content-length') || 0
    : 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error(`Word report download exceeds the ${Math.round(maxBytes / 1024 / 1024)} MB limit.`);
  }
  const body = response && response.body;
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value);
      total += chunk.length;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch {}
        throw new Error(`Word report download exceeds the ${Math.round(maxBytes / 1024 / 1024)} MB limit.`);
      }
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > maxBytes) {
    throw new Error(`Word report download exceeds the ${Math.round(maxBytes / 1024 / 1024)} MB limit.`);
  }
  return bytes;
}

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseProtocolUrl(rawInput) {
  const trimmed = String(rawInput || '').trim().replace(/^"+|"+$/g, '');
  if (!trimmed) {
    throw new Error('Missing manzouma:// URL argument.');
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Invalid manzouma:// protocol URL.');
  }
  if (parsed.protocol !== 'manzouma:') {
    throw new Error(`Unsupported protocol "${parsed.protocol}". Expected manzouma://`);
  }

  const hostAction = (parsed.hostname || parsed.pathname.replace(/^\/+/, '').split('/')[0] || '').toLowerCase();
  if (hostAction !== 'open') {
    throw new Error(`Unsupported manzouma:// action "${hostAction || '(empty)'}". Expected "open".`);
  }

  const caseId = (parsed.searchParams.get('caseId') || '').trim();
  if (!/^[1-9]\d*$/.test(caseId)) {
    throw new Error('Invalid or missing caseId parameter.');
  }

  const rawServer = (parsed.searchParams.get('server') || '').trim();
  if (!rawServer) {
    throw new Error('Missing server base URL parameter.');
  }
  let serverUrl;
  try {
    serverUrl = new URL(rawServer);
  } catch {
    throw new Error('Invalid server base URL parameter.');
  }
  if (!['http:', 'https:'].includes(serverUrl.protocol) || serverUrl.username || serverUrl.password) {
    throw new Error('Server URL must be an http:// or https:// origin without embedded credentials.');
  }
  const serverOrigin = serverUrl.origin;

  const token = (parsed.searchParams.get('token') || '').trim();
  if (!/^[A-Za-z0-9._~-]{16,256}$/.test(token)) {
    throw new Error('Invalid or missing authentication token.');
  }

  const rawLaunchId = (parsed.searchParams.get('launchId') || '').trim();
  if (rawLaunchId && !/^[A-Za-z0-9_-]{12,64}$/.test(rawLaunchId)) {
    throw new Error('Invalid launchId parameter.');
  }

  const rawTemplateId = (parsed.searchParams.get('templateId') || '').trim();
  if (rawTemplateId && !/^[1-9]\d*$/.test(rawTemplateId)) {
    throw new Error('Invalid templateId parameter.');
  }
  const templateId = rawTemplateId || null;

  const rawMode = (parsed.searchParams.get('mode') || 'ask').trim().toLowerCase();
  const mode = ['draft', 'final', 'ask'].includes(rawMode) ? rawMode : 'ask';
  const signature = (parsed.searchParams.get('signature') || '').trim().slice(0, 160);
  const forceTemplate = parsed.searchParams.get('forceTemplate') === '1';
  const autoWhatsapp = parsed.searchParams.get('autoWhatsapp') === '1';

  return {
    caseId: Number(caseId),
    serverOrigin,
    token,
    launchId: rawLaunchId || '',
    templateId: templateId ? Number(templateId) : null,
    mode,
    signature,
    forceTemplate,
    autoWhatsapp
  };
}

async function readUnlockedDocx(filePath, retries = 15, delayMs = 120) {
  let lastError = null;
  for (let attempt = 0; attempt < retries; attempt += 1) {
    try {
      const bytes = await fsp.readFile(filePath);
      if (bytes.length >= 4 && bytes.subarray(0, 4).equals(DOCX_MAGIC)) {
        return bytes;
      }
      lastError = new Error('DOCX file is still being written by Word.');
    } catch (err) {
      lastError = err;
    }
    await sleep(delayMs);
  }
  throw lastError || new Error('Unable to read saved DOCX file.');
}

async function downloadStudyDocx({ serverOrigin, caseId, token, templateId, forceTemplate, fetchImpl = fetch, deadlineMs = DOCX_DOWNLOAD_DEADLINE_MS, maxBytes = DOCX_MAX_BYTES }) {
  const params = new URLSearchParams();
  if (templateId) params.set('template_id', String(templateId));
  if (forceTemplate) params.set('force_template', '1');
  if (serverOrigin) params.set('server_url', String(serverOrigin));
  const qs = params.toString() ? `?${params.toString()}` : '';
  // ABSOLUTE deadline: a slow-drip server that keeps the socket open cannot
  // extend it — the timer is armed once and never reset by incoming chunks.
  // It guards ONLY the download; the clinician's editing session is unbounded.
  const controller = new AbortController();
  let rejectDeadline = () => {};
  const deadlinePromise = new Promise((_, reject) => { rejectDeadline = reject; });
  const deadline = setTimeout(() => {
    rejectDeadline(new Error('Word report download timed out.'));
    try { controller.abort(new Error('Word report download timed out.')); } catch { controller.abort(); }
  }, Math.max(20, Number(deadlineMs) || DOCX_DOWNLOAD_DEADLINE_MS));
  // The race guarantees the deadline fires even if a hostile fetchImpl
  // ignores the AbortSignal entirely (slow-drip / stalled sockets).
  const withDeadline = (promise) => Promise.race([promise, deadlinePromise]);
  try {
    const response = await withDeadline(fetchImpl(`${serverOrigin}/api/studies/${caseId}/word-report${qs}`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
      },
      signal: controller.signal
    }));
    if (!response.ok) {
      // Error bodies are bounded too: an oversized or never-ending error
      // stream must not pin the queue either. Any failure to parse → generic message.
      const errBytes = await withDeadline(
        readResponseBufferWithLimit(response, ERROR_BODY_MAX_BYTES).catch(() => null)
      );
      let serverMsg = '';
      if (errBytes) {
        try {
          const payload = JSON.parse(errBytes.toString('utf8'));
          if (payload && typeof payload.error === 'string' && payload.error.trim()) {
            serverMsg = payload.error.trim().slice(0, 300);
          }
        } catch { /* fall back to generic */ }
      }
      throw new Error(serverMsg || `Failed to download Word report (HTTP ${response.status}).`);
    }
    const bytes = await withDeadline(readResponseBufferWithLimit(response, Math.max(1024, Number(maxBytes) || DOCX_MAX_BYTES)));
    if (bytes.length < 4 || !bytes.subarray(0, 4).equals(DOCX_MAGIC)) {
      throw new Error('Downloaded file is not a valid .docx archive.');
    }
    return bytes;
  } catch (err) {
    if (err && (err.name === 'AbortError' || /aborted|timed out/i.test(String(err.message || '')))) {
      throw new Error('Word report download timed out — check the connection to the RIS server and try again.');
    }
    throw err;
  } finally {
    clearTimeout(deadline);
  }
}

async function uploadStudyDocx({
  serverOrigin,
  caseId,
  token,
  docxBytes,
  status = 'draft',
  signature = '',
  autoWhatsapp = false,
  fetchImpl = fetch,
  deadlineMs = UPLOAD_DEADLINE_MS
}) {
  const params = new URLSearchParams({ status });
  if (signature) params.set('signature_name', signature);
  if (autoWhatsapp && status === 'final') params.set('auto_queue_whatsapp', '1');

  // ABSOLUTE deadline on this one HTTP request (never on the editing
  // session): a stalled server or slow-drip body cannot pin the single-Word
  // upload queue. The clinician's time is never limited.
  const controller = new AbortController();
  let rejectDeadline = () => {};
  const deadlinePromise = new Promise((_, reject) => { rejectDeadline = reject; });
  const deadline = setTimeout(() => {
    rejectDeadline(new Error('Word report sync timed out.'));
    try { controller.abort(new Error('Word report sync timed out.')); } catch { controller.abort(); }
  }, Math.max(20, Number(deadlineMs) || UPLOAD_DEADLINE_MS));
  const withDeadline = (promise) => Promise.race([promise, deadlinePromise]);
  try {
    const response = await withDeadline(fetchImpl(`${serverOrigin}/api/studies/${caseId}/word-sync?${params.toString()}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
      },
      body: docxBytes,
      signal: controller.signal
    }));
    // The sync response is tiny JSON — still read with a hard byte ceiling.
    const errBytes = await withDeadline(
      readResponseBufferWithLimit(response, ERROR_BODY_MAX_BYTES).catch(() => null)
    );
    let payload = {};
    if (errBytes) {
      try { payload = JSON.parse(errBytes.toString('utf8')); } catch { payload = {}; }
    }
    if (!response.ok) {
      const serverMsg = payload && typeof payload.error === 'string' && payload.error.trim()
        ? String(payload.error).trim().slice(0, 300)
        : '';
      throw new Error(serverMsg || `Failed to sync Word report (HTTP ${response.status}).`);
    }
    return payload;
  } catch (err) {
    if (err && (err.name === 'AbortError' || /aborted|timed out/i.test(String(err.message || '')))) {
      throw new Error('Word report sync timed out — check the connection to the RIS server and try saving again.');
    }
    throw err;
  } finally {
    clearTimeout(deadline);
  }
}

function defaultLaunchEditor(docxPath) {
  if (process.env.MANZOUMA_EDITOR_CMD) {
    const child = spawn(process.env.MANZOUMA_EDITOR_CMD, [docxPath], { stdio: 'ignore' });
    return {
      waitForExit: () => new Promise((resolve) => {
        child.once('exit', () => resolve());
        child.once('error', () => resolve());
      })
    };
  }

  if (process.platform === 'win32') {
    // Open through the shell's registered file association:
    //   start "" /WAIT "C:\...\Report_Case_1.docx"
    // `start` is a cmd.exe built-in available on every Windows version from
    // Windows 7 onward — no hardcoded Office install paths, no PowerShell or
    // COM automation, no admin rights and no Windows 10+ only APIs. /WAIT
    // keeps the session alive until the document window is closed, and
    // windowsHide guarantees zero black CMD console flash (silent mode).
    const child = exec(`start "" /WAIT "${String(docxPath).replace(/"/g, '')}"`, {
      windowsHide: true
    });
    return {
      waitForExit: () => new Promise((resolve) => {
        child.once('exit', () => resolve());
        child.once('error', () => resolve());
      })
    };
  }

  if (process.platform === 'darwin') {
    const child = spawn('open', ['-W', '-a', 'Microsoft Word', docxPath], { stdio: 'ignore' });
    return {
      waitForExit: () => new Promise((resolve) => {
        child.once('exit', () => resolve());
        child.once('error', () => resolve());
      })
    };
  }

  const child = spawn('libreoffice', [docxPath], { stdio: 'ignore' });
  return {
    waitForExit: () => new Promise((resolve) => {
      child.once('exit', () => resolve());
      child.once('error', () => resolve());
    })
  };
}

function defaultPromptFinalize(caseId) {
  if (process.platform !== 'win32') return false;
  try {
    // FIXED script — the case number travels strictly as data via the
    // MANZOUMA_CASE_ID environment variable and is concatenated as a string;
    // it is never parsed as code.
    const psScript = [
      'Add-Type -AssemblyName System.Windows.Forms;',
      '$id = if ([string]::IsNullOrEmpty($env:MANZOUMA_CASE_ID)) { "?" } else { $env:MANZOUMA_CASE_ID };',
      '$message = "هل تريد اعتماد التقرير نهائياً (Final) وتوقيعه إلكترونياً وتوليد ملف PDF النهائي الآن للحالة رقم #$id؟`n`n[نعم / Yes] = اعتماد نهائي وتوليد PDF`n[لا / No] = حفظ كمسودة فقط (Draft)";',
      '$res = [System.Windows.Forms.MessageBox]::Show($message, "منظومة الأشعة - Manzouma RIS", "YesNo", "Question");',
      'Write-Output $res'
    ].join(' ');
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 120000,
      env: { ...process.env, MANZOUMA_CASE_ID: String(Math.floor(Number(caseId) || 0)) }
    });
    return String(out || '').trim().toLowerCase() === 'yes';
  } catch {
    return false;
  }
}

async function hasActiveWordLockFile(sessionDir) {
  try {
    const entries = await fsp.readdir(sessionDir);
    return entries.some((name) => name.startsWith('~$') && name.toLowerCase().endsWith('.docx'));
  } catch {
    return false;
  }
}

function buildCompanionWindowUrl({ serverOrigin, caseId, token, bridgePort }) {
  const qs = new URLSearchParams({
    studyId: String(caseId),
    token: String(token),
    server: String(serverOrigin),
    bridgePort: String(bridgePort)
  });
  return `${serverOrigin}/word-addin/index.html?${qs.toString()}`;
}

async function runWordListenerSession(rawUrl, options = {}) {
  const config = typeof rawUrl === 'string' ? parseProtocolUrl(rawUrl) : rawUrl;
  const fetchImpl = options.fetchImpl || fetch;
  const appPaths = resolveAppPaths(options.appDataDir || '');
  const tempBase = options.tempDir || appPaths.sessionsDir;
  const debounceMs = options.debounceMs ?? 400;
  const lockPollMs = options.lockPollMs ?? 500;
  const sidebarWidth = options.sidebarWidth ?? DEFAULT_SIDEBAR_WIDTH;
  const launchEditor = options.launchEditor || defaultLaunchEditor;
  const launchCompanion = options.launchCompanion || defaultLaunchCompanionWindow;
  const startBeforePrintMonitor = options.startBeforePrintMonitor || defaultStartBeforePrintMonitor;
  const dockWindows = options.dockWindows || dockWindowsSideBySide;
  const promptFinalize = options.promptFinalize || defaultPromptFinalize;
  const logger = createHelperLogger({
    appDataDir: options.appDataDir || appPaths.appDataDir,
    delegate: options.logger || console,
    silentConsole: Boolean(options.silentConsole || process.pkg)
  });

  logger.log(`[Manzouma Word Helper] Opening session for case #${config.caseId} from ${config.serverOrigin}`);

  const sessionNonce = crypto.randomBytes(6).toString('hex');
  const sessionDir = path.join(tempBase, `case_${config.caseId}_${sessionNonce}`);
  await fsp.mkdir(sessionDir, { recursive: true, mode: 0o700 });
  const docxFilename = `Report_Case_${config.caseId}.docx`;
  const docxPath = path.join(sessionDir, docxFilename);

  let watcher = null;
  let debounceTimer = null;
  let bridge = null;
  let beforePrintMonitor = null;
  let companionHandle = null;
  let cleanedUp = false;
  let preservedRecoveryPath = null;
  const syncHistory = [];

  // Preserve unsynchronized work instead of deleting it: the session
  // directory holds the AUTHORITATIVE DOCX — Word is still editing it, so
  // moving it now would orphan the clinician's handle and leave any "recovery"
  // copy permanently stale. Keep the live document exactly where it is, never
  // delete it, and point the clinician at that exact path. Never throws; no
  // outdated copy is ever presented as the work to save.
  const preserveSessionForRecovery = async (reason, userNotice = '') => {
    if (preservedRecoveryPath) return preservedRecoveryPath;
    const reasonText = reason && reason.message ? reason.message : String(reason || '');
    preservedRecoveryPath = sessionDir;
    logger.error(`[Manzouma Word Helper] Unsynchronized work for case #${config.caseId} preserved in place at ${docxPath}${reasonText ? ` (reason: ${reasonText.slice(0, 160)})` : ''}.`);
    showWindowsMessageBox(
      WORD_NOTIFY_TITLE,
      userNotice
        || `تعذر حفظ التقرير على الخادم، لكن مستندك المحدّث محفوظ على هذا الجهاز في المسار:\n${docxPath}\n\nانسخ الملف إلى مكان آمن أو تواصل مع مسؤول النظام قبل إغلاقه. لا تعتمد على أي نسخة قديمة.`
    );
    return preservedRecoveryPath;
  };

  try {
    const initialBytes = await downloadStudyDocx({
      serverOrigin: config.serverOrigin,
      caseId: config.caseId,
      token: config.token,
      templateId: config.templateId,
      forceTemplate: config.forceTemplate,
      fetchImpl
    });
    await fsp.writeFile(docxPath, initialBytes, { mode: 0o600 });

    let lastSyncedHash = sha256Hex(initialBytes);
    const initialHash = lastSyncedHash;
    let sessionModified = false;
    let finalizedViaBridge = false;
    let lastFinalSyncResult = null;
    let closedViaBridge = false;
    let resolveBridgeClose = null;
    const bridgeClosedPromise = new Promise((resolve) => {
      resolveBridgeClose = resolve;
    });
    let uploadChain = Promise.resolve();

    const enqueueSync = (targetStatus, signatureOverride = '', throwOnFailure = false, extraOpts = {}) => {
      const runTask = uploadChain.then(async () => {
        if (finalizedViaBridge) {
          if (targetStatus === 'final' && lastFinalSyncResult) {
            return lastFinalSyncResult;
          }
          return null;
        }
        const currentBytes = await readUnlockedDocx(docxPath);
        const currentHash = sha256Hex(currentBytes);
        if (targetStatus === 'draft' && currentHash === lastSyncedHash && !throwOnFailure) {
          return null;
        }
        if (currentHash !== initialHash) {
          sessionModified = true;
        }
        const shouldAutoWhatsapp = extraOpts.autoWhatsapp !== undefined
          ? Boolean(extraOpts.autoWhatsapp)
          : (targetStatus === 'final' ? true : Boolean(config.autoWhatsapp));
        const response = await uploadStudyDocx({
          serverOrigin: config.serverOrigin,
          caseId: config.caseId,
          token: config.token,
          docxBytes: currentBytes,
          status: targetStatus,
          signature: signatureOverride || config.signature,
          autoWhatsapp: shouldAutoWhatsapp,
          fetchImpl
        });
        lastSyncedHash = currentHash;
        if (targetStatus === 'final') {
          finalizedViaBridge = true;
          lastFinalSyncResult = response;
        }
        syncHistory.push({ status: targetStatus, hash: currentHash, response });
        logger.log(`[Manzouma Listener] Synced case #${config.caseId} (${targetStatus}).`);
        return response;
      });

      uploadChain = runTask.catch((err) => {
        logger.error(`[Manzouma Listener] Sync warning for case #${config.caseId}:`, err.message);
        return null;
      });

      return throwOnFailure ? runTask : uploadChain;
    };

    if (options.bridgePort !== false) {
      const resolvedComDriver = options.comDriver
        || (typeof options.comDriverFactory === 'function' ? options.comDriverFactory(docxPath) : undefined);
      bridge = await startLocalComBridge({
        port: options.bridgePort ?? DEFAULT_BRIDGE_PORT,
        strictPort: Boolean(options.strictBridgePort),
        serverOrigin: config.serverOrigin,
        caseId: config.caseId,
        docxPath,
        comDriver: resolvedComDriver,
        onSaveAndClose: async ({ close, status, signatureName }) => {
          const normalizedStatus = ['draft', 'partial', 'final'].includes(String(status || '').toLowerCase())
            ? String(status).toLowerCase()
            : (close ? 'final' : 'draft');
          let syncResponse;
          try {
            syncResponse = await enqueueSync(normalizedStatus, signatureName, true);
          } catch (syncErr) {
            await preserveSessionForRecovery(syncErr);
            throw syncErr;
          }
          if (close) {
            closedViaBridge = true;
            const closeTimer = setTimeout(() => {
              if (companionHandle && typeof companionHandle.close === 'function') {
                void companionHandle.close();
              }
              if (resolveBridgeClose) resolveBridgeClose();
            }, 120);
            closeTimer.unref?.();
          }
          return { syncResult: syncResponse };
        },
        onPrintDocument: async ({ source, signatureName }) => {
          const alreadyFinalized = finalizedViaBridge;
          let syncResponse;
          try {
            syncResponse = await enqueueSync('final', signatureName, true, { autoWhatsapp: true });
          } catch (syncErr) {
            await preserveSessionForRecovery(syncErr);
            throw syncErr;
          }
          return {
            syncResult: syncResponse,
            alreadyFinalized,
            source
          };
        }
      });
    }

    const companionUrl = bridge
      ? buildCompanionWindowUrl({
        serverOrigin: config.serverOrigin,
        caseId: config.caseId,
        token: config.token,
        bridgePort: bridge.port
      })
      : '';

    let sawWordLock = false;
    watcher = fs.watch(sessionDir, (_eventType, filename) => {
      const name = String(filename || '');
      if (name.startsWith('~$')) {
        sawWordLock = true;
        return;
      }
      if (name.startsWith('companion-profile')) return;
      if (name && name.toLowerCase().endsWith('.tmp')) return;
      if (finalizedViaBridge || closedViaBridge) return;
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        void enqueueSync('draft');
      }, debounceMs);
    });

    // Await the editor handle uniformly — a synchronously throwing or
    // rejecting launcher must flow into the same failure/recovery path as
    // any other post-download failure (never an unhandled rejection).
    const editorHandle = await Promise.resolve().then(() => launchEditor(docxPath, {
      sessionDir,
      config,
      companionUrl,
      bridgePort: bridge ? bridge.port : null
    }));

    if (bridge) {
      beforePrintMonitor = startBeforePrintMonitor({
        docxPath,
        bridgeUrl: bridge.url
      });
    }

    if (bridge && companionUrl) {
      companionHandle = await Promise.resolve(launchCompanion({
        companionUrl,
        sessionDir,
        sidebarWidth,
        config,
        bridgePort: bridge.port
      }));
      void dockWindows({
        companionPid: companionHandle && companionHandle.pid ? companionHandle.pid : 0,
        docxPath,
        sidebarWidth
      });
    }

    const waitForWordClose = (async () => {
      const processDonePromise = editorHandle && typeof editorHandle.waitForExit === 'function'
        ? editorHandle.waitForExit()
        : Promise.resolve();
      await processDonePromise;
      if (!closedViaBridge && (sawWordLock || await hasActiveWordLockFile(sessionDir))) {
        sawWordLock = true;
        while (!closedViaBridge && await hasActiveWordLockFile(sessionDir)) {
          await sleep(lockPollMs);
        }
      }
    })();

    await Promise.race([waitForWordClose, bridgeClosedPromise]);

    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (watcher) {
      watcher.close();
      watcher = null;
    }
    if (beforePrintMonitor && typeof beforePrintMonitor.stop === 'function') {
      await beforePrintMonitor.stop().catch(() => {});
      beforePrintMonitor = null;
    }

    // Automatically close the Docked Companion Window as soon as Word closes or Final completes
    if (companionHandle && typeof companionHandle.close === 'function') {
      await companionHandle.close();
      companionHandle = null;
    }

    // Drain any in-flight Ctrl+S or bridge upload
    await uploadChain;

    let shouldFinalize = finalizedViaBridge;
    if (!finalizedViaBridge && !closedViaBridge) {
      const finalBytes = await readUnlockedDocx(docxPath);
      const finalHash = sha256Hex(finalBytes);
      if (finalHash !== initialHash) {
        sessionModified = true;
      }

      let alreadyCompletedInAddin = false;
      try {
        // ABSOLUTE deadline covering the ENTIRE response — connect, headers
        // AND the bounded body read. The body is consumed before the deadline
        // is cleared and the abort signal fires (a stalled body stream can no
        // longer defeat the check), and the race still wins even if a fetch
        // implementation ignores the signal (test stubs, ancient WebViews).
        // An already-completed report is therefore detected and never
        // re-uploaded; a timeout or unreadable body proceeds normally, exactly
        // as when the server is unreachable.
        const contextDeadlineMs = Math.max(50, Number(options.contextDeadlineMs) || 8000);
        const ctxController = new AbortController();
        let rejectDeadline = () => {};
        const ctxDeadline = new Promise((_, reject) => { rejectDeadline = reject; });
        const ctxTimer = setTimeout(() => {
          try { ctxController.abort(); } catch { /* ignore */ }
          rejectDeadline(new Error('Context check timed out.'));
        }, contextDeadlineMs);
        let ctxWork = (async () => {
          const res = await fetchImpl(`${config.serverOrigin}/api/word-addin/studies/${config.caseId}/status`, {
            method: 'GET',
            headers: { Authorization: `Bearer ${config.token}` },
            signal: ctxController.signal
          });
          if (!res || !res.ok) return null;
          const raw = await readResponseBufferWithLimit(res, MAX_CONTEXT_BODY_BYTES);
          try { return JSON.parse(raw.toString('utf8') || '{}'); } catch { return {}; }
        })();
        ctxWork.catch(() => { /* never an unhandled rejection after a lost race */ });
        let ctxJson = null;
        try {
          ctxJson = await Promise.race([ctxWork, ctxDeadline]);
        } finally {
          clearTimeout(ctxTimer);
        }
        if (ctxJson && ctxJson.study && ctxJson.study.status === 'completed') {
          alreadyCompletedInAddin = true;
          shouldFinalize = true;
        }
      } catch {
        // Proceed normally if server context check is unavailable
      }

      if (!alreadyCompletedInAddin) {
        if (config.mode === 'final') {
          shouldFinalize = true;
        } else if (config.mode === 'ask' && (sessionModified || config.templateId)) {
          shouldFinalize = Boolean(await promptFinalize(config.caseId));
        }

        let finalSyncError = null;
        if (shouldFinalize) {
          try { await enqueueSync('final', '', true); } catch (err) { finalSyncError = err; }
        } else if (finalHash !== lastSyncedHash) {
          try { await enqueueSync('draft', '', true); } catch (err) { finalSyncError = err; }
        }
        if (finalSyncError) await preserveSessionForRecovery(finalSyncError);
      } else if (sessionModified) {
        // Another client already completed (approved) the study on the server
        // while this Word held unsynchronized local edits. NEVER overwrite the
        // approved report and NEVER discard the local document: keep the live
        // DOCX exactly where it is and tell the clinician precisely that.
        await preserveSessionForRecovery(
          new Error('The study was completed on the server by another client; this session\'s edits were not uploaded.'),
          `اكتملت مطالعة هذا الفحص على الخادم من جهاز آخر أثناء عملك. لن يُستبدل التقرير المعتمد أبداً.\n\nتعديلاتك المحلية غير المتزامنة محفوظة على هذا الجهاز في المسار:\n${docxPath}\n\nانسخ الملف إلى مكان آمن أو تواصل مع مسؤول النظام قبل إغلاقه. لا تعتمد على أي نسخة قديمة.`
        );
      }
    }

    await uploadChain;
    if (bridge) {
      const activePort = bridge.port;
      await bridge.close();
      bridge = null;
      if (!preservedRecoveryPath) {
        await fsp.rm(sessionDir, { recursive: true, force: true }).catch(() => {});
      }
      cleanedUp = true;
      return {
        caseId: config.caseId,
        sessionModified,
        finalized: shouldFinalize || finalizedViaBridge,
        bridgePort: activePort,
        companionUrl,
        syncCount: syncHistory.length,
        syncHistory,
        ...(preservedRecoveryPath ? { recoveryPath: preservedRecoveryPath } : {})
      };
    }

    if (!preservedRecoveryPath) {
      await fsp.rm(sessionDir, { recursive: true, force: true }).catch(() => {});
    }
    cleanedUp = true;

    return {
      caseId: config.caseId,
      sessionModified,
      finalized: shouldFinalize || finalizedViaBridge,
      bridgePort: null,
      companionUrl: '',
      syncCount: syncHistory.length,
      syncHistory,
      ...(preservedRecoveryPath ? { recoveryPath: preservedRecoveryPath } : {})
    };
  } finally {
    if (debounceTimer) clearTimeout(debounceTimer);
    if (watcher) watcher.close();
    if (beforePrintMonitor && typeof beforePrintMonitor.stop === 'function') {
      await beforePrintMonitor.stop().catch(() => {});
    }
    if (companionHandle && typeof companionHandle.close === 'function') {
      await companionHandle.close().catch(() => {});
    }
    if (bridge) {
      await bridge.close().catch(() => {});
    }
    if (!cleanedUp && options.keepTempOnError !== true && !preservedRecoveryPath) {
      // Error path: the clinician's possibly-unsynchronized edits must
      // survive. Preserve for recovery instead of deleting the session.
      await preserveSessionForRecovery(new Error('The session ended before the report could be synchronized.'));
    }
  }
}

function ensureWindowsProtocolRegistered({ logger = null } = {}) {
  if (process.platform !== 'win32') return false;
  try {
    const execDir = path.dirname(process.execPath);
    const silentVbs = path.join(execDir, 'launch-helper-silent.vbs');
    const systemRoot = process.env.SystemRoot || 'C:\\Windows';
    const wscriptExe = path.join(systemRoot, 'System32', 'wscript.exe');

    let openCmd = '';
    if (fs.existsSync(silentVbs)) {
      openCmd = `"${wscriptExe}" //B //Nologo "${silentVbs}" "%1"`;
    } else if (process.pkg) {
      openCmd = `"${process.execPath}" "%1"`;
    } else {
      return false;
    }

    execFileSync('reg.exe', ['add', 'HKCU\\Software\\Classes\\manzouma', '/ve', '/d', 'URL:Manzouma RIS Word Helper Protocol', '/f'], { windowsHide: true });
    execFileSync('reg.exe', ['add', 'HKCU\\Software\\Classes\\manzouma', '/v', 'URL Protocol', '/d', '', '/f'], { windowsHide: true });
    execFileSync('reg.exe', ['add', 'HKCU\\Software\\Classes\\manzouma\\DefaultIcon', '/ve', '/d', `"${process.execPath}",0`, '/f'], { windowsHide: true });
    execFileSync('reg.exe', ['add', 'HKCU\\Software\\Classes\\manzouma\\shell\\open\\command', '/ve', '/d', openCmd, '/f'], { windowsHide: true });
    if (logger) logger.log('[Manzouma Word Helper] Verified HKCU manzouma:// protocol registration.');
    return true;
  } catch (err) {
    if (logger) logger.error('[Manzouma Word Helper] Protocol registration check skipped:', err.message);
    return false;
  }
}

function spawnWindowsTrayHost({ daemonPid, logsDir }) {
  if (process.platform !== 'win32') return { pid: 0, stop: () => {} };
  const psTray = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$parentPid = [int]$env:MANZOUMA_DAEMON_PID
$logsDir = $env:MANZOUMA_LOGS_DIR
$notify = New-Object System.Windows.Forms.NotifyIcon
$notify.Icon = [System.Drawing.SystemIcons]::Application
$notify.Text = "Manzouma Word Helper - مساعد وورد يعمل في الخلفية"
$notify.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip
$openLogs = $menu.Items.Add("فتح مجلد السجلات (Logs)")
$openLogs.Add_Click({
  if ($logsDir -and (Test-Path $logsDir)) { Start-Process explorer.exe -ArgumentList $logsDir }
})
$exitItem = $menu.Items.Add("إيقاف المساعد (Exit)")
$exitItem.Add_Click({
  $notify.Visible = $false
  try { Stop-Process -Id $parentPid -Force -ErrorAction SilentlyContinue } catch {}
  [System.Windows.Forms.Application]::Exit()
})
$notify.ContextMenuStrip = $menu

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 4000
$timer.Add_Tick({
  $p = Get-Process -Id $parentPid -ErrorAction SilentlyContinue
  if (-not $p) {
    $notify.Visible = $false
    $timer.Stop()
    [System.Windows.Forms.Application]::Exit()
  }
})
$timer.Start()
[System.Windows.Forms.Application]::Run()
`;
  const encoded = Buffer.from(psTray, 'utf16le').toString('base64');
  const child = spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-STA', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
    {
      env: {
        ...process.env,
        MANZOUMA_DAEMON_PID: String(daemonPid),
        MANZOUMA_LOGS_DIR: String(logsDir || '')
      },
      stdio: 'ignore',
      windowsHide: true
    }
  );
  child.on('error', () => {});
  return {
    pid: child.pid || 0,
    stop: () => {
      try { child.kill(); } catch {}
    }
  };
}

/**
 * Windows 7-compatible user-visible failure dialog. Uses PowerShell
 * System.Windows.Forms.MessageBox (available in every supported desktop
 * Windows since XP) — no WebView, no extra installers. Word launch happens
 * in a silent helper (no console), so logging alone is invisible to the
 * clinician; a failure they never see leaves the click feeling dead.
 *
 * SECURITY — zero command injection surface: the script passed to
 * -EncodedCommand is a FIXED, server-data-free constant. The title and
 * message are passed strictly as data through the MANZOUMA_NOTIFY_TITLE and
 * MANZOUMA_NOTIFY_MESSAGE environment variables (read inside the script via
 * $env:), so server-provided error text is never parsed as code.
 * Never throws: notification failure must not cascade.
 */
const FIXED_NOTIFY_PS_SCRIPT = [
  'Add-Type -AssemblyName System.Windows.Forms;',
  '$title = if ([string]::IsNullOrEmpty($env:MANZOUMA_NOTIFY_TITLE)) { "MedCore" } else { $env:MANZOUMA_NOTIFY_TITLE };',
  '$message = if ([string]::IsNullOrEmpty($env:MANZOUMA_NOTIFY_MESSAGE)) { "تعذر فتح التقرير في Microsoft Word." } else { $env:MANZOUMA_NOTIFY_MESSAGE };',
  '[System.Windows.Forms.MessageBox]::Show($message, $title, 0, 16) | Out-Null'
].join(' ');

function showWindowsMessageBox(title, message) {
  if (process.platform !== 'win32') return false;
  try {
    const encoded = Buffer.from(FIXED_NOTIFY_PS_SCRIPT, 'utf16le').toString('base64');
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
      {
        stdio: 'ignore',
        windowsHide: true,
        detached: true,
        env: {
          ...process.env,
          MANZOUMA_NOTIFY_TITLE: String(title == null ? '' : title).slice(0, 200),
          MANZOUMA_NOTIFY_MESSAGE: String(message == null ? '' : message).slice(0, 1800)
        }
      });
    child.on('error', () => {});
    if (typeof child.unref === 'function') child.unref();
    return true;
  } catch {
    return false;
  }
}

const WORD_NOTIFY_TITLE = 'MedCore — Word Helper';
function wordFailureNotice(err) {
  // Server-provided Arabic messages are passed through; anything else becomes a safe generic. Never leaks tokens/stacks.
  const raw = err && typeof err.message === 'string' ? err.message.trim() : '';
  const safe = raw && !/wlt_[0-9a-f]{16,}/i.test(raw) ? raw.slice(0, 240) : 'تعذر فتح التقرير في Microsoft Word.';
  return `${safe}

تأكد من الاتصال بالخادم ثم اضغط «الفتح في Word» مرة أخرى من شاشة الطبيب. إن تكررت المشكلة أعد تشغيل المساعد من قائمة ابدأ.`;
}

/**
 * GET /health with an explicit verdict:
 *   'refused' — TCP connect itself was refused: NOTHING valid answered (non-delivery proven)
 *   'alive'   — full HTTP response from SOMETHING (identity unknown — not trusted by itself)
 *   'unknown' — timeout/reset/anything else: we cannot prove either side
 */
function httpGetReachable(port, { timeoutMs = 800 } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (verdict) => {
      if (settled) return;
      settled = true;
      clearTimeout(absolute);
      resolve(verdict);
    };
    const req = http.get({ host: '127.0.0.1', port, path: '/health' }, (res) => {
      res.resume();
      res.on('end', () => finish('alive'));
      res.on('error', () => finish('alive'));
    });
    // Absolute deadline — socket idle timers reset on activity, so a
    // slow-drip peer would otherwise hold the Word launch queue forever.
    const absolute = setTimeout(() => {
      try { req.destroy(new Error('timeout')); } catch { /* ignore */ }
      finish('unknown');
    }, Math.max(20, Number(timeoutMs) || 800) + 50);
    req.on('error', (err) => {
      const code = err && err.code;
      finish(code === 'ECONNREFUSED' ? 'refused' : 'unknown');
    });
  });
}

/**
 * Minimal JSON POST over loopback with an explicit outcome:
 *   { outcome: 'response', statusCode, body } — full HTTP response received
 *   { outcome: 'unavailable' }                — ECONNREFUSED only (nothing was listening; non-delivery proven)
 *   { outcome: 'ambiguous', reason }          — response interrupted / reset / unexpected error AFTER send:
 *                                              the daemon MAY have accepted and executed the command
 *   { outcome: 'timeout' }                    — no verdict within the window (the daemon MAY have accepted it)
 *
 * SECURITY: only ECONNREFUSED proves non-delivery. Any other outcome after
 * the request left this process is treated as ambiguous — the caller must
 * NOT re-execute the command inline.
 */
function httpPostJson(port, pathName, payloadObj, { headers = {}, timeoutMs = 1200 } = {}) {
  return new Promise((resolve) => {
    let payload;
    try {
      payload = JSON.stringify(payloadObj);
    } catch {
      return resolve({ outcome: 'unavailable' });
    }
    let settled = false;
    let sawResponse = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(absolute);
      resolve(result);
    };
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: pathName,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
        ...headers
      }
    }, (res) => {
      sawResponse = true;
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { if (body.length < 16384) body += chunk; });
      res.on('end', () => finish({ outcome: 'response', statusCode: res.statusCode, body }));
      // A response that starts but never completes is emphatically NOT
      // proof of non-delivery — the command may already have been accepted.
      res.on('error', () => finish({ outcome: 'ambiguous', reason: 'response-interrupted' }));
      res.on('aborted', () => finish({ outcome: 'ambiguous', reason: 'response-aborted' }));
    });
    // Absolute deadline — never reset by socket activity, unlike the old
    // socket-idle timeout; fires even against a slow-drip responder.
    const absolute = setTimeout(() => {
      try { req.destroy(new Error('timeout')); } catch { /* ignore */ }
      finish({ outcome: 'timeout' });
    }, Math.max(20, Number(timeoutMs) || 1200) + 50);
    req.on('error', (err) => {
      const code = err && err.code ? err.code : 'error';
      if (code === 'ECONNREFUSED') finish({ outcome: 'unavailable', code });
      else if (sawResponse) finish({ outcome: 'ambiguous', reason: code });
      else finish({ outcome: 'ambiguous', reason: code });
    });
    req.end(payload);
  });
}

/**
 * Challenge-response against the loopback daemon using the user-scoped secret
 * file. /health is only a liveness hint and is deliberately NOT trusted:
 * the daemon must return HMAC-SHA256(secret, nonce) before we send it
 * anything sensitive (the manzouma:// URL carries the Word launch token).
 */
async function daemonChallenge(port, authFile) {
  const auth = authFile ? readDaemonAuthFile(authFile) : null;
  if (!auth) return { ok: false, reason: 'no-auth-file', outcome: 'unavailable' };
  const nonce = crypto.randomBytes(24).toString('hex');
  const res = await httpPostJson(port, '/handshake', { nonce }, { timeoutMs: 900 });
  if (res.outcome !== 'response') return { ok: false, reason: 'handshake-unreachable', outcome: res.outcome };
  if (res.statusCode !== 200) return { ok: false, reason: 'handshake-rejected', outcome: 'response' };
  let proof = '';
  try {
    proof = String(JSON.parse(res.body).proof || '');
  } catch {
    return { ok: false, reason: 'handshake-malformed', outcome: 'response' };
  }
  if (!proofsMatch(daemonProof(auth.token, nonce), proof)) {
    return { ok: false, reason: 'bad-proof', outcome: 'response' };
  }
  return { ok: true, auth };
}

async function probeExistingDaemon(port, authFile) {
  const challenge = await daemonChallenge(port, authFile);
  return challenge.ok;
}

/**
 * Hands a manzouma:// command to the background daemon via POST /open.
 * Returns the raw outcome so the caller can classify:
 *   'delivered'   — daemon acknowledged with 202 (executed at most once, cmdId-deduped)
 *   'rejected'    — HTTP 4xx before acceptance: safe to fall back inline
 *   'unavailable' — nothing listening / handshake failed: safe to fall back inline
 *   'ambiguous'   — timeout/5xx after send: the daemon may have accepted it — never double-run
 */
async function postDaemonOpen(port, rawUrl, auth, cmdId) {
  const res = await httpPostJson(port, '/open', { url: rawUrl, cmdId }, {
    headers: { Authorization: `Bearer ${auth.token}` },
    timeoutMs: 1200
  });
  if (res.outcome === 'unavailable') return { outcome: 'unavailable' };
  if (res.outcome === 'ambiguous') return { outcome: 'ambiguous', reason: res.reason || 'interrupted' };
  if (res.outcome === 'timeout') return { outcome: 'ambiguous', reason: 'timeout' };
  if (res.statusCode === 202) {
    let duplicate = false;
    try { duplicate = Boolean(JSON.parse(res.body).duplicate); } catch {}
    return { outcome: 'delivered', duplicate };
  }
  if (res.statusCode >= 400 && res.statusCode < 500) return { outcome: 'rejected', statusCode: res.statusCode };
  return { outcome: 'ambiguous', statusCode: res.statusCode };
}

async function startBackgroundHelperDaemon(options = {}) {
  const appPaths = resolveAppPaths(options.appDataDir || '');
  const logger = createHelperLogger({
    appDataDir: appPaths.appDataDir,
    delegate: options.logger || null,
    silentConsole: options.silentConsole !== undefined ? Boolean(options.silentConsole) : true
  });
  const explicitPort = options.port !== undefined
    ? Number(options.port)
    : (Number(process.env.MANZOUMA_DAEMON_PORT) || 0);
  const implicitPort = explicitPort <= 0;
  const derivedBase = implicitPort ? deriveDaemonPort(appPaths.appDataDir) : explicitPort;

  // Same-user daemon discovery. Prefer the port the previous daemon recorded
  // in the auth file (covers collisions it moved past and pre-upgrade 54320),
  // then the derived base. /health alone is never trusted — the HMAC
  // challenge-response in probeExistingDaemon is what authenticates it.
  const probeCandidates = explicitPort > 0 ? [explicitPort] : (() => {
    const recorded = readDaemonAuthFile(appPaths.daemonAuthFile);
    const list = [];
    if (recorded && recorded.port > 0) list.push(recorded.port);
    for (let p = derivedBase; p < derivedBase + PORT_BIND_ATTEMPTS; p += 1) list.push(p);
    return [...new Set(list)];
  })();
  const probeForRunningDaemon = async () => {
    for (const candidate of probeCandidates) {
      if (candidate > 0 && await probeExistingDaemon(candidate, appPaths.daemonAuthFile)) {
        return candidate;
      }
    }
    return 0;
  };

  // Exclusive per-user ownership. Exactly one instance per LOCALAPPDATA root
  // may bind/publish at a time; the lock also covers startup races — the
  // loser of the race waits briefly for the winner to publish its auth file
  // (then reports alreadyRunning) instead of spawning a second daemon.
  const lock = acquireHelperLock(appPaths.appDataDir, { mode: 'daemon' });
  if (!lock.acquired) {
    logger.log(`[Manzouma Word Helper] Per-user lock held (${lock.reason || 'unknown'}); checking for a live daemon.`);
    const deadline = Date.now() + 4000;
    for (;;) {
      const running = await probeForRunningDaemon();
      if (running) {
        logger.log(`[Manzouma Word Helper] Background daemon already running on 127.0.0.1:${running}.`);
        return { alreadyRunning: true, port: running, appPaths, close: async () => {} };
      }
      if (Date.now() >= deadline) {
        throw new Error('هناك جلسة أو نسخة مساعدة أخرى قيد التشغيل أو قيد البدء على هذا المستخدم. أغلقها ثم أعد المحاولة.');
      }
      await sleep(200);
    }
  }
  const running = await probeForRunningDaemon();
  if (running) {
    lock.release();
    logger.log(`[Manzouma Word Helper] Background daemon already running on 127.0.0.1:${running}.`);
    return { alreadyRunning: true, port: running, appPaths, close: async () => {} };
  }

  // Fresh secret per daemon start; the user-scoped auth file is the ONLY
  // channel through which the CLI can learn it.
  const daemonSecret = crypto.randomBytes(32).toString('hex');

  ensureWindowsProtocolRegistered({ logger });

  // Test seam: production always uses the real Word listener; tests inject a probe.
  const sessionRunner = typeof options.sessionRunner === 'function' ? options.sessionRunner : runWordListenerSession;

  // Sessions handed to the daemon run strictly one after another (single
  // Word instance; a slow save never interleaves with the next command).
  let sessionQueue = Promise.resolve();

  // Commands already accepted inside the dedupe window — a retried handoff
  // (double-clicked protocol link) is acknowledged but never re-executed.
  const recentCommands = new Map();
  const pruneRecentCommands = (now) => {
    for (const [cmdId, expiresAt] of recentCommands) {
      if (expiresAt <= now) recentCommands.delete(cmdId);
    }
  };
  const readRequestBody = (req, limit, onDone) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { if (raw.length < limit) raw += chunk; });
    req.on('end', () => onDone(raw));
    req.on('error', () => onDone(''));
  };
  const writeJson = (res, statusCode, payload) => {
    res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(payload));
  };

  const server = http.createServer((req, res) => {
    const origin = String(req.headers.origin || '');
    if (origin) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Private-Network', 'true');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');

    // HMAC challenge-response. Reveals only proof-of-possession of the
    // user-scoped secret — never the secret, never tokens, never patient data.
    if (req.method === 'POST' && reqUrl.pathname === '/handshake') {
      readRequestBody(req, 4096, (raw) => {
        try {
          const body = JSON.parse(raw || '{}');
          const nonce = String(body.nonce || '').toLowerCase();
          if (!/^[0-9a-f]{16,128}$/.test(nonce)) {
            return writeJson(res, 400, { ok: false, error: 'invalid nonce' });
          }
          writeJson(res, 200, {
            ok: true,
            service: 'manzouma-word-helper',
            version: APP_VERSION,
            pid: process.pid,
            proof: daemonProof(daemonSecret, nonce)
          });
        } catch {
          writeJson(res, 400, { ok: false, error: 'invalid handshake payload' });
        }
      });
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        ok: true,
        service: 'manzouma-word-helper',
        version: APP_VERSION,
        pid: process.pid,
        packaged: Boolean(process.pkg),
        appDataDir: appPaths.appDataDir
      }));
      return;
    }

    if (req.method === 'POST' && reqUrl.pathname === '/open') {
      // Authenticate BEFORE touching the payload: without the user-scoped
      // secret the URL (which carries the Word launch bearer token) is
      // never parsed, logged or executed.
      const presented = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim().toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(presented)) {
        return writeJson(res, 401, { ok: false, error: 'unauthorized' });
      }
      const a = Buffer.from(presented, 'hex');
      const b = Buffer.from(daemonSecret, 'hex');
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        return writeJson(res, 401, { ok: false, error: 'unauthorized' });
      }
      readRequestBody(req, 16384, (raw) => {
        try {
          const body = JSON.parse(raw || '{}');
          const parsed = parseProtocolUrl(body.url || '');
          const cmdId = String(body.cmdId || '').trim().toLowerCase();
          const validCmdId = /^[0-9a-f]{12,64}$/.test(cmdId) ? cmdId : '';
          // Launch identity: a client-stable intent id survives token-reminting
          // retries (the doctor screen re-mints the token on every click).
          // Dedupe on it so an ambiguous-ack retry can never spawn a second
          // Word session; intentional new opens get a fresh id after TTL.
          const launchId = String(parsed.launchId || '');
          const dedupeKey = launchId ? `launch:${launchId}` : validCmdId;
          const now = Date.now();
          pruneRecentCommands(now);
          if (dedupeKey && recentCommands.has(dedupeKey)) {
            // Already accepted and still pending/uncertain — acknowledge
            // without re-executing. After the session settles (success or
            // pre-open failure) the entry is released, so an intentional
            // re-open or a retry after a confirmed failure executes again.
            logger.log(`[Manzouma Word Helper] Duplicate launch ${dedupeKey.slice(0, 15).replace('launch:', '')}… suppressed (case #${parsed.caseId}).`);
            return writeJson(res, 202, { ok: true, duplicate: true, caseId: parsed.caseId });
          }
          if (dedupeKey) recentCommands.set(dedupeKey, now + RECENT_COMMAND_TTL_MS);
          // Serialize sessions inside the single daemon: one Word instance,
          // no interleaved COM commands, no duplicate concurrent documents.
          // The dedupe entry is released when the session SETTLES — never
          // before: while queued or running, retries are deduped; afterwards
          // the launch is consumed and a new one is a new intent.
          sessionQueue = sessionQueue.then(() =>
            Promise.resolve()
              .then(() => sessionRunner(parsed, { appDataDir: appPaths.appDataDir, silentConsole: true }))
              .catch((err) => {
                logger.error('[Manzouma Word Helper] Session error:', err && err.message ? err.message : err);
                // Silent helper: without a dialog the clinician cannot tell the
                // click died. Never includes tokens or patient data.
                showWindowsMessageBox(WORD_NOTIFY_TITLE, wordFailureNotice(err));
              })
              .finally(() => { if (dedupeKey) recentCommands.delete(dedupeKey); })
          );
          writeJson(res, 202, { ok: true, caseId: parsed.caseId });
        } catch (err) {
          writeJson(res, 400, { ok: false, error: err.message });
        }
      });
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: 'Not found' }));
  });

  const listenOnce = (port) => new Promise((resolve, reject) => {
    const onError = (err) => {
      server.removeListener('error', onError);
      reject(err);
    };
    server.once('error', onError);
    server.listen(port, '127.0.0.1', () => {
      server.removeListener('error', onError);
      const addr = server.address();
      resolve(typeof addr === 'object' && addr ? addr.port : port);
    });
  });
  // Implicit port: walk DERIVED_PORT_BASE..+9 until we bind. Explicit port
  // behaves exactly as configured (one attempt).
  let activePort;
  let lastBindError = null;
  const bindAttempts = implicitPort ? PORT_BIND_ATTEMPTS : 1;
  for (let i = 0; i < bindAttempts && activePort === undefined; i += 1) {
    try {
      activePort = await listenOnce(derivedBase + i);
    } catch (err) {
      lastBindError = err;
      if (!err || err.code !== 'EADDRINUSE') break;   // real socket error — stop
      // Someone else holds this port: if it is our own helper for this user it
      // would have authenticated during the probe above; reaching here means a
      // foreign or stale process — fold to the next candidate.
    }
  }
  if (activePort === undefined) {
    lock.release();
    const portHint = explicitPort > 0 ? explicitPort : `${derivedBase}–${derivedBase + bindAttempts - 1}`;
    throw new Error(`Port ${portHint} is held by another process that did not authenticate as this user's helper. Restart the helper (or the PC) and try again.${lastBindError && lastBindError.code ? ` (${lastBindError.code})` : ''}`);
  }

  if (!writeDaemonAuthFile(appPaths.daemonAuthFile, daemonSecret, activePort)) {
    // Without the auth file no CLI can ever hand commands to us — fail fast
    // instead of running a daemon that silently rejects every handoff.
    await new Promise((resolve) => server.close(() => resolve()));
    lock.release();
    throw new Error(`Unable to write the daemon auth file at ${appPaths.daemonAuthFile}. Check folder permissions.`);
  }

  const trayHandle = options.enableTray === false
    ? { pid: 0, stop: () => {} }
    : spawnWindowsTrayHost({ daemonPid: process.pid, logsDir: appPaths.logsDir });

  try {
    fs.writeFileSync(
      appPaths.daemonStateFile,
      JSON.stringify({
        pid: process.pid,
        port: activePort,
        version: APP_VERSION,
        packaged: Boolean(process.pkg),
        execPath: process.execPath,
        startedAt: new Date().toISOString()
      }, null, 2),
      { encoding: 'utf8' }
    );
  } catch {}

  logger.log(`[Manzouma Word Helper] Silent background daemon started on 127.0.0.1:${activePort} (AppData: ${appPaths.appDataDir})`);

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    trayHandle.stop();
    try { fs.rmSync(appPaths.daemonStateFile, { force: true }); } catch {}
    removeDaemonAuthFile(appPaths.daemonAuthFile);
    await new Promise((resolve) => server.close(() => resolve()));
    lock.release();
    logger.log('[Manzouma Word Helper] Background daemon stopped cleanly.');
  };

  return {
    alreadyRunning: false,
    port: activePort,
    appPaths,
    close
  };
}

async function runCli(argv = process.argv.slice(2)) {
  const firstArg = String(argv[0] || '').trim();

  if (firstArg === '--version' || firstArg === '-v') {
    process.stdout.write(`Manzouma-Word-Helper v${APP_VERSION}\n`);
    return { mode: 'version', version: APP_VERSION };
  }

  if (firstArg === '--self-test') {
    const appPaths = resolveAppPaths();
    const logger = createHelperLogger({ appDataDir: appPaths.appDataDir, silentConsole: true });
    logger.log('[Manzouma Word Helper] Self-test passed.');
    const info = {
      ok: true,
      version: APP_VERSION,
      packaged: Boolean(process.pkg),
      execPath: process.execPath,
      ...appPaths
    };
    process.stdout.write(`${JSON.stringify(info)}\n`);
    return { mode: 'self-test', ...info };
  }

  if (!firstArg || ['--daemon', '--background', '--startup', '--tray'].includes(firstArg)) {
    const daemon = await startBackgroundHelperDaemon();
    const shutdown = () => {
      void daemon.close().finally(() => process.exit(0));
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
    return { mode: 'daemon', port: daemon.port, alreadyRunning: daemon.alreadyRunning };
  }

  const appPaths = resolveAppPaths();
  const logger = createHelperLogger({ appDataDir: appPaths.appDataDir, silentConsole: Boolean(process.pkg) });
  // Single-instance fast path: when the background daemon is already alive AND
  // proves possession of the user-scoped secret (HMAC challenge-response),
  // hand the command to it instead of booting a second helper — the daemon
  // keeps Word warm and reuses one process.
  if (typeof firstArg === 'string' && /^manzouma:/i.test(firstArg.trim())) {
    // Same port derivation as the daemon (env override wins); the recorded
    // auth file covers migration from pre-derivation builds.
    const explicit = Number(process.env.MANZOUMA_DAEMON_PORT) || 0;
    const recorded = readDaemonAuthFile(appPaths.daemonAuthFile);
    const daemonPort = explicit > 0
      ? explicit
      : (recorded && recorded.port > 0 ? recorded.port : deriveDaemonPort(appPaths.appDataDir));
    if (daemonPort > 0) {
      const reachability = await httpGetReachable(daemonPort, { timeoutMs: 800 });
      const challenge = await daemonChallenge(daemonPort, appPaths.daemonAuthFile);
      if (challenge.ok) {
        const cmdId = crypto.randomBytes(12).toString('hex');
        const hand = await postDaemonOpen(daemonPort, firstArg.trim(), challenge.auth, cmdId);
        if (hand.outcome === 'delivered') {
          logger.log(hand.duplicate
            ? '[Manzouma Word Helper] Duplicate command suppressed by the background daemon.'
            : '[Manzouma Word Helper] Command handed to the running background daemon.');
          return { mode: 'daemon-handoff', port: daemonPort, duplicate: Boolean(hand.duplicate) };
        }
        if (hand.outcome === 'rejected') {
          // Non-delivery proven: the daemon responded 4xx BEFORE accepting,
          // so it never executed — inline fallback is safe (and better UX).
          logger.error(`[Manzouma Word Helper] Daemon rejected the command (HTTP ${hand.statusCode}); running inline instead.`);
        } else {
          // Ambiguous: timeout/5xx after the request left us. The daemon may
          // already have accepted the command — re-running inline could open
          // TWO Word sessions for one click, so we stop here with a clear
          // message instead of double-executing.
          const msg = 'تعذر التأكد من وصول الأمر إلى المساعد الخلفي (لا يوجد رد نهائي). لن يتم تكرار التنفيذ تلقائياً؛ أعد المحاولة من شاشة الطبيب إن لم تفتح نافذة Word.';
          logger.error(`[Manzouma Word Helper] ${msg}`);
          showWindowsMessageBox(WORD_NOTIFY_TITLE, wordFailureNotice(new Error(msg)));
          throw new Error(msg);
        }
      } else if (reachability !== 'refused') {
        // SOMETHING is listening on the daemon port but cannot be
        // authenticated (or we cannot tell). Overlapping the existing
        // process with a second inline Word session is exactly what must not
        // happen — stop with a clear, actionable message.
        const msg = 'المساعد الخلفي يستمع لكن تعذر التحقق من هويته. لن يتم فتح جلسة ثانية بجانب جلسة قائمة. أعد تشغيل المساعد من قائمة ابدأ ثم حاول مرة أخرى — إن تكررت المشكلة راجع مسؤول النظام.';
        logger.error(`[Manzouma Word Helper] ${msg} (reachability: ${reachability})`);
        showWindowsMessageBox(WORD_NOTIFY_TITLE, wordFailureNotice(new Error(msg)));
        throw new Error(msg);
      }
      // 'refused' — TCP connect itself was refused: nothing executed this
      // command (non-delivery proven on this port). Inline fallback is safe.
    }
  }
  // No daemon — the command would run as an INLINE session. Exclusive
  // per-user ownership applies here too: overlapping inline sessions (or an
  // inline session on top of a starting daemon) must never happen. If the
  // lock is held, refuse exactly like the unverifiable-daemon case instead
  // of spawning a second concurrent helper session.
  const inlineLock = acquireHelperLock(appPaths.appDataDir, { mode: 'inline' });
  if (!inlineLock.acquired) {
    const msg = 'جلسة مساعد Word أخرى قيد التشغيل أو قيد البدء على هذا المستخدم. انتظر إغلاقها ثم أعد المحاولة.';
    logger.error(`[Manzouma Word Helper] ${msg} (lock: ${inlineLock.reason || 'held'})`);
    showWindowsMessageBox(WORD_NOTIFY_TITLE, wordFailureNotice(new Error(msg)));
    throw new Error(msg);
  }
  logger.log('[Manzouma Word Helper] No daemon listening — running inline.');
  try {
    const result = await runWordListenerSession(firstArg);
    return { mode: 'session', result };
  } catch (err) {
    logger.error('[Manzouma Word Helper] Fatal session error:', err && err.message ? err.message : err);
    // Silent helper: surface the failure to the user (no tokens, no stack).
    showWindowsMessageBox(WORD_NOTIFY_TITLE, wordFailureNotice(err));
    throw err;
  } finally {
    inlineLock.release();
  }
}

if (require.main === module) {
  runCli().catch((err) => {
    if (!process.pkg) {
      console.error('[Manzouma Listener] Error:', err.message || err);
    }
    process.exitCode = 1;
  });
}

module.exports = {
  APP_VERSION,
  APP_FOLDER_NAME,
  DEFAULT_DAEMON_PORT,
  resolveAppDataDir,
  resolveAppPaths,
  createHelperLogger,
  acquireHelperLock,
  reclaimStaleHelperLock,
  helperLockPath,
  parseProtocolUrl,
  buildCompanionWindowUrl,
  downloadStudyDocx,
  uploadStudyDocx,
  runWordListenerSession,
  startBackgroundHelperDaemon,
  runCli,
  DOCX_DOWNLOAD_DEADLINE_MS,
  UPLOAD_DEADLINE_MS,
  DOCX_MAX_BYTES,
  deriveDaemonPort
};
