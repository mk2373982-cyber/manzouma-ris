#!/usr/bin/env node
'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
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
const MAX_LOG_BYTES = 2 * 1024 * 1024;
const HELPER_LOCK_FILE_NAME = 'word-helper.lock';
// How long a freshly written (or unparsable) lock is treated as "startup in
// flight" instead of stale. Older unverifiable locks are reported as stale;
// the helper never deletes or renames a lock it does not own — see the
// ownership-lock comment below.
const HELPER_LOCK_STARTUP_GRACE_MS = 15000;
// Absolute ceiling for the DOCX download ONLY (never applies to the editing session).
const DOCX_DOWNLOAD_DEADLINE_MS = 45000;
// Absolute ceiling for any DOCX upload (autosave / final save). The clinician's
// editing session itself stays unbounded — this limits one HTTP request only.
const UPLOAD_DEADLINE_MS = 45000;
// Hard cap on downloaded DOCX bytes — protects the single-Word session queue.
const DOCX_MAX_BYTES = 25 * 1024 * 1024;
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
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.mkdirSync(logsDir, { recursive: true });

  return {
    appDataDir,
    sessionsDir,
    logsDir,
    logFilePath
  };
}

const MAX_CONTEXT_BODY_BYTES = 256 * 1024;   // the study context payload is small; anything larger is bogus
// ─── Exclusive per-user helper ownership lock ──────────────────────────────
// One Windows account must never run two helper sessions against the same
// Word instance. The lock file lives inside the per-user LOCALAPPDATA folder
// and is created with exclusive 'wx' semantics. The helper NEVER deletes,
// renames or replaces an existing lock — not even one recorded by a dead
// process. That is what makes mutual exclusion absolute on every filesystem
// (FAT/exFAT/NTFS/network shares), independent of pid-liveness races: there
// is simply no reclaim path to race. Crash recovery is a single explicit,
// documented step (delete the stale lock file once the dead helper is gone).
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

function acquireHelperLock(appDataDir, { mode = 'helper' } = {}) {
  const lockPath = helperLockPath(appDataDir);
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
        // Only remove the lock if WE still own it (nobody else can hold or
        // replace it while we hold it).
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
    // Lock exists. NEVER touch it — classify it and refuse.
    const existing = readHelperLock(lockPath);
    if (existing && isPidAlive(existing.pid)) {
      return { acquired: false, reason: 'held', ownerPid: existing.pid, ownerMode: existing.mode };
    }
    if (!existing) {
      // Unreadable lock: honour it while young (startup in flight);
      // beyond the grace window it is reported as stale — never deleted.
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs < HELPER_LOCK_STARTUP_GRACE_MS) {
          return { acquired: false, reason: 'starting' };
        }
      } catch { return { acquired: false, reason: 'lock-error' }; }
    }
    // Recorded owner is dead (or the lock is unreadable and old): the file is
    // kept untouched for explicit, one-time crash recovery — never raced.
    return { acquired: false, reason: 'stale', lockPath };
  }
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

function buildCompanionWindowUrl({ serverOrigin, caseId, token, bridgePort, bridgeToken }) {
  const qs = new URLSearchParams({
    studyId: String(caseId),
    token: String(token),
    server: String(serverOrigin),
    bridgePort: String(bridgePort)
  });
  // Session-scoped credential for the local COM bridge (minted per helper
  // session — NOT the RIS launch token). The companion window presents it as
  // X-Manzouma-Bridge-Token on every bridge call and as ?token= on the SSE
  // stream (EventSource cannot set headers). It dies with the session.
  if (bridgeToken) {
    qs.set('bridgeToken', String(bridgeToken));
  }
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

  // Per-session credential for this session's local COM bridge. Minted here
  // (never derived from the RIS launch token), scoped to this one editing
  // session, and dead the moment the bridge closes.
  const bridgeToken = crypto.randomBytes(24).toString('hex');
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
  // Resolves only when THIS document is confirmed closed (see below). Kept at
  // function scope so the finally-path can never release the exclusive lock
  // while Word may still hold the document.
  let waitForWordClose = null;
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
    // Never advertise a recovery file that does not exist: if the session
    // failed BEFORE the document was downloaded (or the write failed), there
    // is nothing to preserve — a message naming a nonexistent path would send
    // the clinician hunting for a file that is not there. Log honestly and
    // stay silent here; the caller-facing failure dialog carries the real
    // reason (e.g. the download error). The clinician's own edits can never
    // be lost at this stage because no document was ever opened locally.
    const docxExists = await fsp.access(docxPath).then(() => true).catch(() => false);
    if (!docxExists) {
      logger.error(`[Manzouma Word Helper] Nothing to preserve for case #${config.caseId} — no local document exists (the session ended before the DOCX was downloaded${reasonText ? `; reason: ${reasonText.slice(0, 160)}` : ''}).`);
      // Remove the empty session directory WE created — it holds nothing.
      await fsp.rm(sessionDir, { recursive: true, force: true }).catch(() => {});
      return null;
    }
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
    let uploadChain = Promise.resolve();
    // Resolves when the post-Save-and-Close grace has elapsed; session
    // cleanup awaits it so the companion is never closed before the add-in
    // had that grace to read and show the final result.
    let companionCloseGrace = null;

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
        if (targetStatus === 'final') {
          // Verify the server actually persisted the FINAL status — a 200
          // with an unexpected payload is a failed finalization, never a
          // silent success. This holds even when the report bytes are
          // unchanged (a re-finalizing save-and-close still must confirm
          // status === 'completed'), and on failure the DOCX is preserved
          // for recovery by the callers below.
          const serverStatus = response && response.study && typeof response.study.status === 'string'
            ? response.study.status.trim().toLowerCase()
            : '';
          if (serverStatus !== 'completed') {
            const err = new Error('تعذر تأكيد اعتماد التقرير على الخادم (الحالة غير مكتملة). تأكد من مزامنة الفحص ثم حاول الاعتماد مرة أخرى.');
            err.code = 'FINAL_STATUS_UNVERIFIED';
            err.finalStatus = serverStatus || 'unknown';
            throw err;
          }
          finalizedViaBridge = true;
          lastFinalSyncResult = response;
        }
        lastSyncedHash = currentHash;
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
        bridgeToken,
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
            // Close the docked companion shortly after; the DOC itself is
            // confirmed closed by the ~$ lock-file watch below, never by this
            // timer. The grace gives the add-in time to receive and show the
            // final result.
            // The timer is deliberately NOT unref'd: session cleanup awaits
            // this grace, and an unref'd timer would let the helper process
            // exit before it elapses (leaving the companion window open).
            companionCloseGrace = new Promise((resolve) => {
              setTimeout(() => {
                if (companionHandle && typeof companionHandle.close === 'function') {
                  void companionHandle.close();
                }
                resolve();
              }, 120);
            });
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
        bridgePort: bridge.port,
        bridgeToken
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

    // Confirm THIS document is actually closed before the session may end.
    // The helper/editor process exiting proves nothing on its own — Word may
    // already be running on this machine (then the `start /WAIT` child exits
    // as soon as the document is handed to the existing Word instance, long
    // before the clinician is done). The only reliable close signal for THIS
    // DOCX is its ~$ lock file disappearing. Phase 1 waits for the document
    // to open (~$ lock appears); if the editor process has exited and no
    // lock appeared within a bounded grace window, nothing was opened and
    // closure is trivially confirmed (launch failure). Phase 2 waits
    // unboundedly for the lock to disappear. There is deliberately no
    // closedViaBridge escape and no overall deadline: if closure cannot be
    // confirmed, the helper waits and the exclusive lock is never released —
    // fail-safe by design, never a forced close of Word, never discarded
    // unsaved edits.
    // Best-effort hand-off window: after the editor process exits, give the
    // (already running) Word instance this long to create the ~$ lock file —
    // warm Word instances create it in well under a second; this covers cold
    // starts with add-ins while never releasing the lock on unverified
    // evidence once the ~$ file has been seen (phase 2 has no deadline).
    // Production proof of closure is the ~$ lock file, and anything missed
    // inside this window is a documented, bounded limitation (see docs).
    const exitGraceMs = options.exitGraceMs !== undefined
      ? Math.max(0, Number(options.exitGraceMs) || 0)
      : 3000;
    const processDoneFlag = { done: false };
    try {
      const exitPromise = editorHandle && typeof editorHandle.waitForExit === 'function'
        ? editorHandle.waitForExit()
        : null;
      if (exitPromise && typeof exitPromise.then === 'function') {
        exitPromise.then(
          () => { processDoneFlag.done = true; },
          () => { processDoneFlag.done = true; }
        );
      } else {
        // No trustworthy exit signal at all — fall back to the historic
        // behavior: there is nothing to wait on but the ~$ lock file. Every
        // real launcher provides waitForExit, so this only affects degenerate
        // launcher doubles.
        processDoneFlag.done = true;
      }
    } catch {
      processDoneFlag.done = false;
    }
    waitForWordClose = (async () => {
      let openConfirmed = sawWordLock || await hasActiveWordLockFile(sessionDir);
      let exitObservedAt = null;
      while (!openConfirmed) {
        if (processDoneFlag.done && exitObservedAt === null) exitObservedAt = Date.now();
        if (exitObservedAt !== null && Date.now() - exitObservedAt >= exitGraceMs) {
          // The editor process is done and no ~$ lock appeared within the
          // grace window: the document was never opened (launch failure) —
          // trivially confirmed closed.
          return;
        }
        await sleep(lockPollMs);
        openConfirmed = sawWordLock || await hasActiveWordLockFile(sessionDir);
      }
      for (;;) {
        if (!(await hasActiveWordLockFile(sessionDir))) return;
        await sleep(lockPollMs);
      }
    })();

    if (bridge) {
      beforePrintMonitor = startBeforePrintMonitor({
        docxPath,
        bridgeUrl: bridge.url,
        bridgeToken
      });
    }

    if (bridge && companionUrl) {
      try {
        companionHandle = await Promise.resolve(launchCompanion({
          companionUrl,
          sessionDir,
          sidebarWidth,
          config,
          bridgePort: bridge.port
        }));
        void Promise.resolve(dockWindows({
          companionPid: companionHandle && companionHandle.pid ? companionHandle.pid : 0,
          docxPath,
          sidebarWidth
        })).catch((dockErr) => {
          // Docking is cosmetic; never let it end (or crash) the session.
          logger.error(`[Manzouma Word Helper] Docking the Companion Window failed for case #${config.caseId} (continuing): ${dockErr && dockErr.message ? dockErr.message : dockErr}`);
        });
      } catch (companionErr) {
        // The companion sidebar is a convenience, Word is already open with
        // the clinician's document — NEVER abort the session over it (the
        // patient's edits live in that DOCX). Log clearly and keep the
        // session alive; the exclusive lock stays held until the document is
        // confirmed closed, exactly like a normal session.
        logger.error(`[Manzouma Word Helper] Companion initialization failed for case #${config.caseId} — continuing WITHOUT the companion; Word stays open and the session keeps the exclusive lock until the document is confirmed closed (${companionErr && companionErr.message ? companionErr.message : companionErr})`);
        companionHandle = null;
      }
    }

    await waitForWordClose;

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

    // Drain any in-flight Ctrl+S or bridge upload, then every accepted bridge
    // request (an accepted Save-and-Close — including its final upload and
    // server status verification, through to its response) BEFORE closing the
    // companion window: the companion must stay available until the accepted
    // final-save request settles so the add-in can receive the final result.
    await uploadChain;
    const activeBridgePort = bridge ? bridge.port : null;
    if (bridge) {
      const closeOutcome = await bridge.close();
      bridge = null;
      if (closeOutcome && Number(closeOutcome.abandoned) > 0) {
        // The bridge had to be torn down with accepted operations still in
        // flight — those operations (e.g. an accepted Save-and-Close) were
        // never allowed to finish against a deleted DOCX. Keep the document.
        await preserveSessionForRecovery(new Error('The local bridge was closed while report operations were still in flight.'));
      }
    }

    // Close the Docked Companion Window once Word has closed, every accepted
    // bridge request has settled, and the post-Save-and-Close grace elapsed.
    if (companionCloseGrace) await companionCloseGrace;
    if (companionHandle && typeof companionHandle.close === 'function') {
      await companionHandle.close();
      companionHandle = null;
    }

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

    if (!preservedRecoveryPath) {
      await fsp.rm(sessionDir, { recursive: true, force: true }).catch(() => {});
    }
    cleanedUp = true;

    return {
      caseId: config.caseId,
      sessionModified,
      finalized: shouldFinalize || finalizedViaBridge,
      bridgePort: activeBridgePort,
      companionUrl,
      syncCount: syncHistory.length,
      syncHistory,
      ...(preservedRecoveryPath ? { recoveryPath: preservedRecoveryPath } : {})
    };
  } finally {
    if (waitForWordClose) {
      // Belt-and-braces: an early exception must never end the session (and
      // release the exclusive lock) while Word may still hold the document —
      // we wait for confirmation, indefinitely if needed.
      await waitForWordClose.catch(() => {});
    }
    if (debounceTimer) clearTimeout(debounceTimer);
    if (watcher) watcher.close();
    if (beforePrintMonitor && typeof beforePrintMonitor.stop === 'function') {
      await beforePrintMonitor.stop().catch(() => {});
    }
    // Drain the bridge (which waits for accepted Save-and-Close requests to
    // settle) BEFORE closing the companion, so the add-in can receive the
    // final result even on the exception path.
    if (bridge) {
      const closeOutcome = await bridge.close().catch(() => null);
      bridge = null;
      if (closeOutcome && Number(closeOutcome.abandoned) > 0) {
        await preserveSessionForRecovery(new Error('The local bridge closed with report operations still in flight.'));
      }
    }
    if (companionHandle && typeof companionHandle.close === 'function') {
      await companionHandle.close().catch(() => {});
    }
    if (!cleanedUp && options.keepTempOnError !== true && !preservedRecoveryPath) {
      // Error path: the clinician's possibly-unsynchronized edits must
      // survive. Preserve for recovery instead of deleting the session.
      await preserveSessionForRecovery(new Error('The session ended before the report could be synchronized.'));
    }
  }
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
// Constructs the full stale-lock refusal notice, including the COMPLETE
// absolute lock-file path — never truncated. The message is assembled solely
// from self-constructed text plus the resolved lock path (no server data), so
// it may bypass the 240-char slice used for untrusted server messages. The
// PowerShell MessageBox itself caps the payload at 1800 chars, far above
// this message's length for any real LOCALAPPDATA path.
function buildStaleLockNotice(lockPath) {
  const fullPath = String(lockPath || '').trim();
  return `تعذر التأكد من جلسة سابقة للمساعد (ملف قيد تشغيل من عملية متوقفة). لا يتم حذف ملف القيد تلقائياً حفاظاً على مستنداتك.\n\nلا تحذف ملف القيد إلا بعد تحقق الشرطين التاليين معاً:\n1) أن تكون عملية المساعد (Manzouma-Word-Helper) الخاصة بهذه الجلسة قد انتهت فعلياً — تأكد من مدير المهام أنها لم تعد موجودة (ليس مجرد أنها لا تستجيب).\n2) أن يكون مستند Word بعينه الخاص بهذه الجلسة (ملف Report_Case_*.docx داخل مجلد sessions) مغلقاً فعلاً داخل Word — تحقق من أن Word لا يعرضه في أي نافذة ومن قائمته «المستندات المفتوحة».\n\nانتهاء مهلة الثواني الثلاث بعد خروج عملية الإطلاق لا يعني أن المستند أُغلق، ولا يُعتد بها دليلاً على الإغلاق. وإن تعذر عليك التأكد من إغلاق المستند، فلا تحذف ملف القيد ولا تحذف المستند ولا تنقله؛ انسخ المستند أولاً إلى مكان آمن ثم تواصل مع مسؤول النظام.\n\nعند تحقق الشرطين معاً: احذف الملف ثم أعد المحاولة:\n${fullPath}\n(لا يحتوي الملف على أي بيانات طبية).`;
}

function wordFailureNotice(err) {
  // Server-provided Arabic messages are passed through; anything else becomes a safe generic. Never leaks tokens/stacks.
  const raw = err && typeof err.message === 'string' ? err.message.trim() : '';
  const safe = raw && !/wlt_[0-9a-f]{16,}/i.test(raw) ? raw.slice(0, 240) : 'تعذر فتح التقرير في Microsoft Word.';
  return `${safe}

تأكد من الاتصال بالخادم ثم اضغط «الفتح في Word» مرة أخرى من شاشة الطبيب. إن تكررت المشكلة أعد تشغيل المساعد من قائمة ابدأ.`;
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

  if (!firstArg) {
    // The background daemon was removed: the helper now launches strictly on
    // demand (one exclusive session per click) and exits when it finishes.
    const msg = 'لم يتم تمرير أمر. انقر «الفتح في Word» من شاشة الطبيب.';
    process.stderr.write(`[Manzouma Word Helper] ${msg}\n`);
    return { mode: 'idle' };
  }

  const appPaths = resolveAppPaths();
  const logger = createHelperLogger({ appDataDir: appPaths.appDataDir, silentConsole: Boolean(process.pkg) });
  // Exclusive per-user ownership: overlapping helper sessions must never
  // happen. If the lock is held (or left behind by a crashed helper), refuse
  // — there is no background daemon to fall back to and no second Word
  // session is ever started.
  const inlineLock = acquireHelperLock(appPaths.appDataDir, { mode: 'inline' });
  if (!inlineLock.acquired) {
    // These messages are entirely self-constructed (no server data), so they
    // bypass wordFailureNotice's truncation and are shown with the complete
    // lock-file path — the clinician must be able to act on them.
    const msg = inlineLock.reason === 'stale'
      ? buildStaleLockNotice(inlineLock.lockPath || helperLockPath(appPaths.appDataDir))
      : 'جلسة مساعد Word أخرى قيد التشغيل أو قيد البدء على هذا المستخدم. انتظر إغلاقها ثم أعد المحاولة.';
    logger.error(`[Manzouma Word Helper] Refused to start a helper session (lock: ${inlineLock.reason || 'held'})${inlineLock.lockPath ? ` — ${inlineLock.lockPath}` : ''}`);
    showWindowsMessageBox(WORD_NOTIFY_TITLE, msg);
    throw new Error(msg);
  }
  logger.log('[Manzouma Word Helper] Running the Word session inline.');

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
  resolveAppDataDir,
  resolveAppPaths,
  createHelperLogger,
  acquireHelperLock,
  helperLockPath,
  parseProtocolUrl,
  buildCompanionWindowUrl,
  downloadStudyDocx,
  uploadStudyDocx,
  runWordListenerSession,
  runCli,
  buildStaleLockNotice,
  DOCX_DOWNLOAD_DEADLINE_MS,
  UPLOAD_DEADLINE_MS,
  DOCX_MAX_BYTES
};
