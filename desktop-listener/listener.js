#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const {
  DEFAULT_BRIDGE_PORT,
  DEFAULT_SIDEBAR_WIDTH,
  startLocalComBridge,
  defaultStartBeforePrintMonitor,
  dockWindowsSideBySide,
  defaultLaunchCompanionWindow
} = require('./com-bridge');

const DOCX_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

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

function findWindowsWordBinary() {
  const roots = [
    process.env.ProgramFiles,
    process.env['ProgramFiles(x86)'],
    process.env.ProgramW6432
  ].filter(Boolean);
  const relativePaths = [
    ['Microsoft Office', 'root', 'Office16', 'WINWORD.EXE'],
    ['Microsoft Office', 'Office16', 'WINWORD.EXE'],
    ['Microsoft Office', 'Office15', 'WINWORD.EXE'],
    ['Microsoft Office', 'Office14', 'WINWORD.EXE']
  ];
  for (const root of roots) {
    for (const rel of relativePaths) {
      const candidate = path.join(root, ...rel);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return null;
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
    const winWord = findWindowsWordBinary();
    const child = winWord
      ? spawn(winWord, ['/w', docxPath], { stdio: 'ignore', windowsHide: false })
      : spawn('cmd.exe', ['/d', '/s', '/c', `start "" /WAIT "${docxPath.replace(/"/g, '')}"`], {
        stdio: 'ignore',
        windowsHide: true,
        windowsVerbatimArguments: true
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
  const tempBase = options.tempDir || path.join(os.tmpdir(), 'manzouma-ris');
  const debounceMs = options.debounceMs ?? 400;
  const lockPollMs = options.lockPollMs ?? 500;
  const sidebarWidth = options.sidebarWidth ?? DEFAULT_SIDEBAR_WIDTH;
  const launchEditor = options.launchEditor || defaultLaunchEditor;
  const launchCompanion = options.launchCompanion || defaultLaunchCompanionWindow;
  const startBeforePrintMonitor = options.startBeforePrintMonitor || defaultStartBeforePrintMonitor;
  const dockWindows = options.dockWindows || dockWindowsSideBySide;
  const promptFinalize = options.promptFinalize || defaultPromptFinalize;
  const logger = options.logger || console;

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

if (require.main === module) {
  const rawArg = process.argv[2];
  runWordListenerSession(rawArg).catch((err) => {
    console.error('[Manzouma Listener] Error:', err.message || err);
    process.exitCode = 1;
  });
}

module.exports = {
  parseProtocolUrl,
  buildCompanionWindowUrl,
  downloadStudyDocx,
  uploadStudyDocx,
  runWordListenerSession
};
