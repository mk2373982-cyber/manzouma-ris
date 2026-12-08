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

  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.mkdirSync(logsDir, { recursive: true });

  return {
    appDataDir,
    sessionsDir,
    logsDir,
    logFilePath,
    daemonStateFile
  };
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

async function downloadStudyDocx({ serverOrigin, caseId, token, templateId, forceTemplate, fetchImpl = fetch }) {
  const params = new URLSearchParams();
  if (templateId) params.set('template_id', String(templateId));
  if (forceTemplate) params.set('force_template', '1');
  if (serverOrigin) params.set('server_url', String(serverOrigin));
  const qs = params.toString() ? `?${params.toString()}` : '';
  const response = await fetchImpl(`${serverOrigin}/api/studies/${caseId}/word-report${qs}`, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    }
  });
  if (!response.ok) {
    const errPayload = await response.json().catch(() => ({}));
    throw new Error(errPayload.error || `Failed to download Word report (HTTP ${response.status}).`);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length < 4 || !bytes.subarray(0, 4).equals(DOCX_MAGIC)) {
    throw new Error('Downloaded file is not a valid .docx archive.');
  }
  return bytes;
}

async function uploadStudyDocx({
  serverOrigin,
  caseId,
  token,
  docxBytes,
  status = 'draft',
  signature = '',
  autoWhatsapp = false,
  fetchImpl = fetch
}) {
  const params = new URLSearchParams({ status });
  if (signature) params.set('signature_name', signature);
  if (autoWhatsapp && status === 'final') params.set('auto_queue_whatsapp', '1');

  const response = await fetchImpl(`${serverOrigin}/api/studies/${caseId}/word-sync?${params.toString()}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    },
    body: docxBytes
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(payload.error || `Failed to sync Word report (HTTP ${response.status}).`);
  }
  return payload;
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
    const psScript = [
      'Add-Type -AssemblyName System.Windows.Forms;',
      `$res = [System.Windows.Forms.MessageBox]::Show('هل تريد اعتماد التقرير نهائياً (Final) وتوقيعه إلكترونياً وتوليد ملف PDF النهائي الآن للحالة رقم #${Number(caseId)}؟\n\n[نعم / Yes] = اعتماد نهائي وتوليد PDF\n[لا / No] = حفظ كمسودة فقط (Draft)', 'منظومة الأشعة - Manzouma RIS', 'YesNo', 'Question');`,
      'Write-Output $res'
    ].join(' ');
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 120000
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
  const syncHistory = [];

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
          const syncResponse = await enqueueSync(normalizedStatus, signatureName, true);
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
          const syncResponse = await enqueueSync('final', signatureName, true, { autoWhatsapp: true });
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

    const editorHandle = launchEditor(docxPath, {
      sessionDir,
      config,
      companionUrl,
      bridgePort: bridge ? bridge.port : null
    });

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
        const ctxRes = await fetchImpl(`${config.serverOrigin}/api/word-addin/studies/${config.caseId}/context`, {
          method: 'GET',
          headers: { Authorization: `Bearer ${config.token}` }
        });
        if (ctxRes && ctxRes.ok) {
          const ctxJson = await ctxRes.json().catch(() => ({}));
          if (ctxJson && ctxJson.study && ctxJson.study.status === 'completed') {
            alreadyCompletedInAddin = true;
            shouldFinalize = true;
          }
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

        if (shouldFinalize) {
          await enqueueSync('final');
        } else if (finalHash !== lastSyncedHash) {
          await enqueueSync('draft');
        }
      }
    }

    await uploadChain;
    if (bridge) {
      const activePort = bridge.port;
      await bridge.close();
      bridge = null;
      await fsp.rm(sessionDir, { recursive: true, force: true }).catch(() => {});
      cleanedUp = true;
      return {
        caseId: config.caseId,
        sessionModified,
        finalized: shouldFinalize || finalizedViaBridge,
        bridgePort: activePort,
        companionUrl,
        syncCount: syncHistory.length,
        syncHistory
      };
    }

    await fsp.rm(sessionDir, { recursive: true, force: true }).catch(() => {});
    cleanedUp = true;

    return {
      caseId: config.caseId,
      sessionModified,
      finalized: shouldFinalize || finalizedViaBridge,
      bridgePort: null,
      companionUrl: '',
      syncCount: syncHistory.length,
      syncHistory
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
    if (!cleanedUp && options.keepTempOnError !== true) {
      await fsp.rm(sessionDir, { recursive: true, force: true }).catch(() => {});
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

async function probeExistingDaemon(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/health', timeout: 900 }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        try {
          const parsed = JSON.parse(body);
          resolve(Boolean(parsed && parsed.ok && parsed.service === 'manzouma-word-helper'));
        } catch {
          resolve(false);
        }
      });
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

/**
 * Hands a manzouma:// command to an already-running background daemon via
 * POST /open. Returns true only on the daemon's 202 acknowledgement so the
 * caller can skip booting a second helper process for the same command.
 */
async function postDaemonOpen(port, rawUrl) {
  return new Promise((resolve) => {
    const payload = JSON.stringify({ url: rawUrl });
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: '/open',
      method: 'POST',
      timeout: 900,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
    }, (res) => {
      res.resume();
      resolve(res.statusCode === 202);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.end(payload);
  });
}

async function startBackgroundHelperDaemon(options = {}) {
  const appPaths = resolveAppPaths(options.appDataDir || '');
  const logger = createHelperLogger({
    appDataDir: appPaths.appDataDir,
    delegate: options.logger || null,
    silentConsole: options.silentConsole !== undefined ? Boolean(options.silentConsole) : true
  });
  const requestedPort = options.port !== undefined
    ? Number(options.port)
    : (Number(process.env.MANZOUMA_DAEMON_PORT) || DEFAULT_DAEMON_PORT);

  if (requestedPort > 0 && await probeExistingDaemon(requestedPort)) {
    logger.log(`[Manzouma Word Helper] Background daemon already running on 127.0.0.1:${requestedPort}.`);
    return { alreadyRunning: true, port: requestedPort, appPaths, close: async () => {} };
  }

  ensureWindowsProtocolRegistered({ logger });

  // Sessions handed to the daemon run strictly one after another (single
  // Word instance; a slow save never interleaves with the next command).
  let sessionQueue = Promise.resolve();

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
      let raw = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => {
        if (raw.length < 16384) raw += chunk;
      });
      req.on('end', () => {
        try {
          const body = JSON.parse(raw || '{}');
          const parsed = parseProtocolUrl(body.url || '');
          // Serialize sessions inside the single daemon: one Word instance,
          // no interleaved COM commands, no duplicate concurrent documents.
          sessionQueue = sessionQueue.then(() =>
            runWordListenerSession(parsed, { appDataDir: appPaths.appDataDir, silentConsole: true })
              .catch((err) => logger.error('[Manzouma Word Helper] Session error:', err.message))
          );
          res.writeHead(202, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, caseId: parsed.caseId }));
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: err.message }));
        }
      });
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: 'Not found' }));
  });

  const activePort = await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(requestedPort, '127.0.0.1', () => {
      const addr = server.address();
      resolve(typeof addr === 'object' && addr ? addr.port : requestedPort);
    });
  });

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
    await new Promise((resolve) => server.close(() => resolve()));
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

  const logger = createHelperLogger({ silentConsole: Boolean(process.pkg) });
  // Single-instance fast path: when the background daemon is already alive,
  // hand the command to it (POST /open, HTTP 202 ack) instead of booting a
  // second helper — the daemon keeps Word warm and reuses one process.
  if (typeof firstArg === 'string' && /^manzouma:/i.test(firstArg.trim())) {
    const daemonPort = Number(process.env.MANZOUMA_DAEMON_PORT) || DEFAULT_DAEMON_PORT;
    if (daemonPort > 0 && await probeExistingDaemon(daemonPort)) {
      const handedOff = await postDaemonOpen(daemonPort, firstArg.trim());
      if (handedOff) {
        logger.log('[Manzouma Word Helper] Command handed to the running background daemon.');
        return { mode: 'daemon-handoff', port: daemonPort };
      }
    }
  }
  try {
    const result = await runWordListenerSession(firstArg);
    return { mode: 'session', result };
  } catch (err) {
    logger.error('[Manzouma Word Helper] Fatal session error:', err.message || err);
    throw err;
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
  parseProtocolUrl,
  buildCompanionWindowUrl,
  downloadStudyDocx,
  uploadStudyDocx,
  runWordListenerSession,
  startBackgroundHelperDaemon,
  runCli
};
