'use strict';

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);

const DEFAULT_BRIDGE_PORT = 54321;
const DEFAULT_SIDEBAR_WIDTH = 350;

/**
 * Runs a PowerShell script on Windows with UTF-8 Base64 output decoding so
 * Arabic and English clinical text is never corrupted by console codepages.
 */
async function runPowerShellJson(psScript, envVars = {}, timeoutMs = 15000) {
  const wrapped = [
    '$ErrorActionPreference = "Stop"',
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    psScript,
    '$__json = $__result | ConvertTo-Json -Compress -Depth 5',
    '$__b64 = [System.Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($__json))',
    'Write-Output $__b64'
  ].join('\n');

  const encodedCommand = Buffer.from(wrapped, 'utf16le').toString('base64');
  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodedCommand],
    {
      env: { ...process.env, ...envVars },
      windowsHide: true,
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024
    }
  );

  const line = String(stdout || '')
    .trim()
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
    .pop();
  if (!line) return {};
  return JSON.parse(Buffer.from(line, 'base64').toString('utf8'));
}

/**
 * PowerShell helper snippet that resolves the active Word.Application COM instance
 * via [Runtime.InteropServices.Marshal]::GetActiveObject("Word.Application")
 * and locates the target report document matching MANZOUMA_DOCX_PATH (or ActiveDocument).
 */
const PS_RESOLVE_WORD_DOC = `
$word = [System.Runtime.InteropServices.Marshal]::GetActiveObject("Word.Application")
if (-not $word) { throw "Microsoft Word is not currently active." }
$targetPath = $env:MANZOUMA_DOCX_PATH
$doc = $null
if ($targetPath -and $word.Documents.Count -gt 0) {
  $targetName = [System.IO.Path]::GetFileName($targetPath)
  foreach ($d in $word.Documents) {
    if ($d.FullName -ieq $targetPath -or $d.Name -ieq $targetName) {
      $doc = $d
      break
    }
  }
}
if (-not $doc -and $word.Documents.Count -gt 0) {
  $doc = $word.ActiveDocument
}
if (-not $doc) { throw "No open Word document found." }
`;

function cleanWordComText(raw) {
  return String(raw || '')
    .replace(/\r\x07/g, '\t')
    .replace(/\x07/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\u000b/g, '\n');
}

function createWindowsWordComDriver(docxPath) {
  return {
    async insertText({ text = '', replaceAll = false } = {}) {
      const normalizedForWord = String(text || '').replace(/\r\n/g, '\r').replace(/\n/g, '\r');
      const b64Text = Buffer.from(normalizedForWord, 'utf8').toString('base64');
      const script = `
${PS_RESOLVE_WORD_DOC}
$textToInsert = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($env:MANZOUMA_B64_TEXT))
$doc.Activate()
if ($env:MANZOUMA_REPLACE_ALL -eq "1") {
  $word.Selection.WholeStory()
}
$word.Selection.TypeText($textToInsert)
$__result = @{ ok = $true }
`;
      return runPowerShellJson(script, {
        MANZOUMA_DOCX_PATH: docxPath,
        MANZOUMA_B64_TEXT: b64Text,
        MANZOUMA_REPLACE_ALL: replaceAll ? '1' : '0'
      });
    },

    async getDocumentText() {
      const script = `
${PS_RESOLVE_WORD_DOC}
$fullText = [string]$doc.Content.Text
$selText = ""
try {
  $sel = $word.Selection
  if ($sel -and $sel.Start -ne $sel.End -and $sel.Type -ne 1) {
    $selText = [string]$sel.Text
  }
} catch {}
$__result = @{
  ok = $true
  text = $fullText
  selectedText = $selText
  saved = [bool]$doc.Saved
}
`;
      const raw = await runPowerShellJson(script, { MANZOUMA_DOCX_PATH: docxPath });
      return {
        ok: true,
        text: cleanWordComText(raw.text).trimEnd(),
        selectedText: cleanWordComText(raw.selectedText).trim(),
        saved: Boolean(raw.saved)
      };
    },

    async saveAndClose({ close = true } = {}) {
      const script = `
${PS_RESOLVE_WORD_DOC}
$doc.Save()
$closed = $false
if ($env:MANZOUMA_CLOSE_DOC -eq "1") {
  $doc.Close(0)
  $closed = $true
  if ($word.Documents.Count -eq 0) {
    $word.Quit()
  }
}
$__result = @{ ok = $true; saved = $true; closed = $closed }
`;
      return runPowerShellJson(script, {
        MANZOUMA_DOCX_PATH: docxPath,
        MANZOUMA_CLOSE_DOC: close ? '1' : '0'
      });
    },

    async printDocument() {
      const script = `
${PS_RESOLVE_WORD_DOC}
$doc.Save()
try {
  $doc.PrintOut($false)
} catch {
  $doc.PrintOut()
}
$__result = @{ ok = $true; saved = $true; printed = $true }
`;
      return runPowerShellJson(script, {
        MANZOUMA_DOCX_PATH: docxPath
      }, 30000);
    },

    async expandCodes(snippets = []) {
      const valid = Array.isArray(snippets)
        ? snippets.filter((s) => s && typeof s.code === 'string' && typeof s.text === 'string')
        : [];
      if (!valid.length) return { ok: true, replacedCount: 0 };
      const b64Payload = Buffer.from(JSON.stringify(valid), 'utf8').toString('base64');
      const script = `
${PS_RESOLVE_WORD_DOC}
$itemsJson = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($env:MANZOUMA_B64_SNIPPETS))
$items = $itemsJson | ConvertFrom-Json
$count = 0
foreach ($item in $items) {
  $rng = $doc.Content
  $find = $rng.Find
  $find.ClearFormatting()
  $find.Replacement.ClearFormatting()
  $repl = ([string]$item.text) -replace "\`r\`n", "\`r" -replace "\`n", "\`r"
  while ($find.Execute([string]$item.code, $false, $false, $false, $false, $false, $true, 1, $false, $repl, 1)) {
    $count++
  }
}
$__result = @{ ok = $true; replacedCount = $count }
`;
      return runPowerShellJson(script, {
        MANZOUMA_DOCX_PATH: docxPath,
        MANZOUMA_B64_SNIPPETS: b64Payload
      });
    }
  };
}

function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error('Payload too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('error', reject);
    req.on('end', () => {
      if (!chunks.length) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('Invalid JSON payload'));
      }
    });
  });
}

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

// Constant-time comparison that never leaks length: both sides are hashed
// before comparison, so a prefix guess is equally effective against every
// position of the expected secret.
function sessionTokensMatch(provided, expected) {
  try {
    const a = Buffer.from(sha256Hex(String(provided || '')), 'utf8');
    const b = Buffer.from(sha256Hex(String(expected || '')), 'utf8');
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

// EventSource cannot set HTTP headers, so the SSE endpoint accepts the
// session token as a query parameter instead. Every other endpoint requires
// the X-Manzouma-Bridge-Token header.
function providedSessionToken(req, pathname) {
  const header = req.headers['x-manzouma-bridge-token'];
  const fromHeader = Array.isArray(header) ? header[0] : header;
  if (typeof fromHeader === 'string' && fromHeader.trim()) return fromHeader.trim();
  if (pathname === '/events') {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const fromQuery = url.searchParams.get('token');
      if (typeof fromQuery === 'string' && fromQuery.trim()) return fromQuery.trim();
    } catch { /* fall through to unauthorized */ }
  }
  return '';
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

/**
 * Starts the lightweight Local COM Bridge HTTP server on http://127.0.0.1:<port>
 * with strict CORS locked to serverOrigin (plus Private Network Access header
 * required by Edge/Chrome when serverOrigin is a LAN IP).
 */
async function startLocalComBridge({
  port = DEFAULT_BRIDGE_PORT,
  strictPort = false,
  host = '127.0.0.1',
  serverOrigin,
  caseId,
  docxPath,
  comDriver,
  onSaveAndClose,
  onPrintDocument,
  bridgeToken
} = {}) {
  const driver = comDriver || createWindowsWordComDriver(docxPath);
  const allowedOrigin = serverOrigin ? new URL(serverOrigin).origin : '';
  const sseClients = new Set();
  // Session-scoped shared secret for the COM bridge. The helper generates one
  // per editing session and hands it to the companion window; when the caller
  // does not provide one we mint an internal one so the bridge is NEVER
  // reachable without a token (fail-closed). The token dies with the session.
  const sessionToken = String(bridgeToken || '').trim() || crypto.randomBytes(24).toString('hex');
  // In-flight request tracking: bridge.close() must not release/destroy
  // accepted work (and the DOCX behind it) before it finishes.
  const pendingRequests = new Set();

  function broadcast(eventName, payload) {
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload || {})}\n\n`;
    for (const clientRes of sseClients) {
      try {
        clientRes.write(frame);
      } catch {
        sseClients.delete(clientRes);
      }
    }
  }

  const handleRequest = async (req, res) => {
    const requestOrigin = req.headers.origin ? String(req.headers.origin).trim() : '';

    if (requestOrigin) {
      if (allowedOrigin && requestOrigin !== allowedOrigin) {
        return sendJson(res, 403, { error: 'Origin is not permitted to access Local Word COM Bridge.' });
      }
      res.setHeader('Access-Control-Allow-Origin', requestOrigin);
      res.setHeader('Vary', 'Origin');
    } else if (allowedOrigin) {
      res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
    }

    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Manzouma-Bridge-Token');
    res.setHeader('Access-Control-Allow-Private-Network', 'true');

    let pathname = '/';
    try {
      pathname = new URL(req.url || '/', `http://${host}`).pathname;
    } catch {
      pathname = '/';
    }

    // CORS preflight stays unauthenticated (it carries no credentials by
    // design) and never touches Word.
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return undefined;
    }

    // Every other endpoint requires the session-scoped bridge token: the
    // same-user loopback is NOT a trust boundary for driving the clinician's
    // Word document. The companion window, the before-print hook and the
    // tests all present it explicitly; everyone else gets a flat 401.
    if (!sessionTokensMatch(providedSessionToken(req, pathname), sessionToken)) {
      return sendJson(res, 401, { error: 'Unauthorized: missing or invalid session bridge token.' });
    }

    try {
      if (req.method === 'GET' && pathname === '/health') {
        const addr = server.address();
        return sendJson(res, 200, {
          ok: true,
          mode: 'com-bridge',
          caseId,
          bridgePort: addr && typeof addr === 'object' ? addr.port : port
        });
      }

      if (req.method === 'GET' && pathname === '/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive'
        });
        res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, caseId })}\n\n`);
        sseClients.add(res);
        req.on('close', () => {
          sseClients.delete(res);
        });
        return undefined;
      }

      if (req.method === 'POST' && pathname === '/insert-text') {
        const body = await readJsonBody(req);
        const text = typeof body.text === 'string' ? body.text : '';
        if (!text) {
          return sendJson(res, 400, { error: 'النص المراد إدراجه فارغ.' });
        }
        await driver.insertText({ text, replaceAll: Boolean(body.replaceAll) });
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === 'GET' && pathname === '/document-text') {
        const docState = await driver.getDocumentText();
        return sendJson(res, 200, {
          ok: true,
          text: docState.text || '',
          selectedText: docState.selectedText || '',
          saved: Boolean(docState.saved)
        });
      }

      if (req.method === 'POST' && pathname === '/expand-codes') {
        const body = await readJsonBody(req);
        const out = await driver.expandCodes(body.snippets || []);
        return sendJson(res, 200, { ok: true, replacedCount: Number(out.replacedCount || 0) });
      }

      if (req.method === 'POST' && pathname === '/save-and-close') {
        const body = await readJsonBody(req);
        const shouldClose = body.close !== false;
        const saveRes = await driver.saveAndClose({ close: shouldClose });
        let syncPayload = null;
        if (typeof onSaveAndClose === 'function') {
          syncPayload = await onSaveAndClose({
            close: shouldClose,
            status: body.status || (shouldClose ? 'final' : 'draft'),
            signatureName: typeof body.signature_name === 'string' ? body.signature_name : ''
          });
        }
        return sendJson(res, 200, {
          ok: true,
          saved: true,
          closed: Boolean(saveRes && saveRes.closed !== undefined ? saveRes.closed : shouldClose),
          ...(syncPayload && typeof syncPayload === 'object' ? syncPayload : {})
        });
      }

      if (req.method === 'POST' && pathname === '/print-document') {
        const body = await readJsonBody(req);
        if (typeof driver.printDocument === 'function') {
          await driver.printDocument();
        } else {
          await driver.saveAndClose({ close: false });
        }
        let syncPayload = null;
        if (typeof onPrintDocument === 'function') {
          syncPayload = await onPrintDocument({
            source: 'companion',
            signatureName: typeof body.signature_name === 'string' ? body.signature_name : ''
          });
        } else if (typeof onSaveAndClose === 'function') {
          syncPayload = await onSaveAndClose({
            close: false,
            status: 'final',
            signatureName: typeof body.signature_name === 'string' ? body.signature_name : ''
          });
        }
        const responseObj = {
          ok: true,
          saved: true,
          printed: true,
          ...(syncPayload && typeof syncPayload === 'object' ? syncPayload : {})
        };
        broadcast('bridge:finalized', {
          source: 'companion_print',
          ...(syncPayload && typeof syncPayload === 'object' ? syncPayload : {})
        });
        return sendJson(res, 200, responseObj);
      }

      if (req.method === 'POST' && pathname === '/word-before-print') {
        const body = await readJsonBody(req);
        await driver.saveAndClose({ close: false });
        let syncPayload = null;
        if (typeof onPrintDocument === 'function') {
          syncPayload = await onPrintDocument({
            source: 'word_before_print',
            signatureName: typeof body.signature_name === 'string' ? body.signature_name : ''
          });
        } else if (typeof onSaveAndClose === 'function') {
          syncPayload = await onSaveAndClose({
            close: false,
            status: 'final',
            signatureName: ''
          });
        }
        const responseObj = {
          ok: true,
          saved: true,
          finalized: true,
          source: 'word_before_print',
          ...(syncPayload && typeof syncPayload === 'object' ? syncPayload : {})
        };
        broadcast('bridge:finalized', {
          source: 'word_before_print',
          ...(syncPayload && typeof syncPayload === 'object' ? syncPayload : {})
        });
        return sendJson(res, 200, responseObj);
      }

      return sendJson(res, 404, { error: 'Unknown Local COM Bridge endpoint.' });
    } catch (err) {
      return sendJson(res, 500, { error: err.message || 'Word COM Bridge operation failed.' });
    }
  };

  // Track every accepted request for its entire lifetime (connection accepted
  // through response finished). bridge.close() drains this set before it
  // closes the listener, so an accepted Save-and-Close — including its
  // synchronization callback — can never be abandoned mid-flight by session
  // cleanup.
  const server = http.createServer((req, res) => {
    let tracked;
    try {
      tracked = handleRequest(req, res);
    } catch (err) {
      tracked = Promise.reject(err);
    }
    const pending = Promise.resolve(tracked).catch(() => undefined).finally(() => {
      pendingRequests.delete(pending);
    });
    pendingRequests.add(pending);
  });

  const listenOn = (targetPort) => new Promise((resolve, reject) => {
    const onError = (err) => {
      server.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(targetPort, host);
  });

  try {
    await listenOn(port);
  } catch (err) {
    if (!strictPort && err && err.code === 'EADDRINUSE' && port !== 0) {
      await listenOn(0);
    } else {
      throw err;
    }
  }

  const address = server.address();
  const actualPort = address && typeof address === 'object' ? address.port : port;

  // Hard ceiling for draining accepted requests before the bridge tears down:
  // longer than the 45 s upload deadline plus COM overhead, so a normally
  // completing Save-and-Close is never cut short — but a wedged operation
  // cannot block session cleanup forever. When the ceiling is hit the pending
  // requests are counted and reported via close()'s result so the caller can
  // preserve the session DOCX instead of deleting under in-flight work.
  const PENDING_DRAIN_CAP_MS = 75000;

  return {
    server,
    port: actualPort,
    url: `http://${host}:${actualPort}`,
    broadcast,
    bridgeToken: sessionToken,
    close: () => new Promise((resolve) => {
      for (const clientRes of sseClients) {
        try { clientRes.end(); } catch { /* ignore */ }
      }
      sseClients.clear();
      const drainDeadline = Date.now() + PENDING_DRAIN_CAP_MS;
      const drain = () => {
        if (pendingRequests.size === 0 || Date.now() >= drainDeadline) {
          const abandoned = pendingRequests.size;
          try {
            server.closeAllConnections?.();
            server.close(() => resolve({ abandoned }));
          } catch {
            resolve({ abandoned });
          }
          return;
        }
        const timer = setTimeout(drain, 25);
        if (typeof timer.unref === 'function') timer.unref();
      };
      drain();
    })
  };
}

/**
 * Monitors Word's COM ApplicationEvents4_Event.DocumentBeforePrint (Ctrl+P / File->Print inside Word).
 * Whenever the doctor prints the active report directly from Word, this monitor saves the document
 * and triggers POST http://127.0.0.1:<bridgePort>/word-before-print so the report is automatically
 * finalized, compiled into Unified Signed PDF, queued to WhatsApp, and reflected in the Companion UI.
 */
function defaultStartBeforePrintMonitor({ docxPath, bridgeUrl, bridgeToken }) {
  if (process.platform !== 'win32' || !bridgeUrl) {
    return { pid: 0, stop: async () => {} };
  }

  const psWatcher = `
$ErrorActionPreference = "SilentlyContinue"
$targetPath = $env:MANZOUMA_DOCX_PATH
$targetName = if ($targetPath) { [System.IO.Path]::GetFileName($targetPath) } else { "" }
$bridgeEndpoint = "$($env:MANZOUMA_BRIDGE_URL)/word-before-print"

$word = $null
for ($i = 0; $i -lt 40; $i++) {
  try {
    $word = [System.Runtime.InteropServices.Marshal]::GetActiveObject("Word.Application")
    if ($word) { break }
  } catch {}
  Start-Sleep -Milliseconds 300
}
if (-not $word) { exit 0 }

Unregister-Event -SourceIdentifier "ManzoumaBeforePrint" -ErrorAction SilentlyContinue
$sub = Register-ObjectEvent -InputObject $word -EventName "DocumentBeforePrint" -SourceIdentifier "ManzoumaBeforePrint"

try {
  while ($true) {
    $ev = Wait-Event -SourceIdentifier "ManzoumaBeforePrint" -Timeout 1
    if ($ev) {
      $printedDoc = $null
      try {
        if ($ev.SourceEventArgs -and $ev.SourceEventArgs.Doc) {
          $printedDoc = $ev.SourceEventArgs.Doc
        } elseif ($ev.SourceArgs -and $ev.SourceArgs.Count -ge 1) {
          $printedDoc = $ev.SourceArgs[0]
        }
      } catch {}
      Remove-Event -EventIdentifier $ev.EventIdentifier -ErrorAction SilentlyContinue

      $matchesTarget = $true
      if ($printedDoc -and $targetPath) {
        $matchesTarget = ($printedDoc.FullName -ieq $targetPath) -or ($printedDoc.Name -ieq $targetName)
      }
      if ($matchesTarget) {
        try {
          if ($printedDoc) { $printedDoc.Save() }
        } catch {}
        try {
          Invoke-RestMethod -Method Post -Uri $bridgeEndpoint -ContentType "application/json; charset=utf-8" -Headers @{ 'X-Manzouma-Bridge-Token' = $env:MANZOUMA_BRIDGE_TOKEN } -Body '{"source":"DocumentBeforePrint"}' -TimeoutSec 15 | Out-Null
        } catch {}
      }
    } else {
      try {
        if ($word.Documents.Count -eq 0) { break }
      } catch {
        break
      }
    }
  }
} finally {
  Unregister-Event -SourceIdentifier "ManzoumaBeforePrint" -ErrorAction SilentlyContinue
}
`;

  const encodedCommand = Buffer.from(psWatcher, 'utf16le').toString('base64');
  const child = spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodedCommand],
    {
      env: {
        ...process.env,
        MANZOUMA_DOCX_PATH: String(docxPath || ''),
        MANZOUMA_BRIDGE_URL: String(bridgeUrl || ''),
        MANZOUMA_BRIDGE_TOKEN: String(bridgeToken || '')
      },
      stdio: 'ignore',
      windowsHide: true
    }
  );
  child.on('error', () => {});

  let stopped = false;
  return {
    pid: child.pid || 0,
    stop: async () => {
      if (stopped) return;
      stopped = true;
      if (child.pid) {
        try {
          await execFileAsync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
            windowsHide: true,
            timeout: 4000
          });
        } catch {
          try { child.kill(); } catch { /* already exited */ }
        }
      }
    }
  };
}

/**
 * Locates Microsoft Edge (msedge.exe) or Google Chrome (chrome.exe) on Windows
 * for launching the frameless --app Companion Window.
 */
function findWindowsCompanionBrowser() {
  if (process.env.MANZOUMA_COMPANION_BROWSER && fs.existsSync(process.env.MANZOUMA_COMPANION_BROWSER)) {
    return process.env.MANZOUMA_COMPANION_BROWSER;
  }
  const roots = [
    process.env['ProgramFiles(x86)'],
    process.env.ProgramFiles,
    process.env.ProgramW6432,
    process.env.LocalAppData
  ].filter(Boolean);

  const candidates = [
    ['Microsoft', 'Edge', 'Application', 'msedge.exe'],
    ['Google', 'Chrome', 'Application', 'chrome.exe']
  ];

  for (const root of roots) {
    for (const rel of candidates) {
      const full = path.join(root, ...rel);
      if (fs.existsSync(full)) return full;
    }
  }
  return null;
}

/**
 * Uses PowerShell + Win32 user32.dll MoveWindow to auto-dock:
 * - Left (width = 350px, full WorkingArea height): Companion Window
 * - Right (remaining WorkingArea width, full WorkingArea height): Microsoft Word
 */
async function dockWindowsSideBySide({
  companionPid = 0,
  docxPath = '',
  sidebarWidth = DEFAULT_SIDEBAR_WIDTH
} = {}) {
  if (process.platform !== 'win32') return { ok: false, skipped: true };

  const psDock = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class ManzoumaWin32 {
  [DllImport("user32.dll")]
  public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")]
  public static extern bool MoveWindow(IntPtr hWnd, int X, int Y, int nWidth, int nHeight, bool bRepaint);
  [DllImport("user32.dll")]
  public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")]
  public static extern bool SetForegroundWindow(IntPtr hWnd);
}
"@

try { [ManzoumaWin32]::SetProcessDPIAware() | Out-Null } catch {}
$area = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
$sideW = [int]$env:MANZOUMA_SIDEBAR_W
if ($sideW -lt 280 -or $sideW -gt 600) { $sideW = 350 }
$wordX = $area.Left + $sideW
$wordW = [Math]::Max(500, $area.Width - $sideW)
$compPid = [int]$env:MANZOUMA_COMPANION_PID
$docName = if ($env:MANZOUMA_DOCX_PATH) { [System.IO.Path]::GetFileNameWithoutExtension($env:MANZOUMA_DOCX_PATH) } else { "" }

for ($attempt = 0; $attempt -lt 20; $attempt++) {
  $dockedWord = $false
  $dockedComp = $false

  if ($compPid -gt 0) {
    $cp = Get-Process -Id $compPid -ErrorAction SilentlyContinue
    if ($cp -and $cp.MainWindowHandle -ne [IntPtr]::Zero) {
      [ManzoumaWin32]::ShowWindow($cp.MainWindowHandle, 9) | Out-Null
      [ManzoumaWin32]::MoveWindow($cp.MainWindowHandle, $area.Left, $area.Top, $sideW, $area.Height, $true) | Out-Null
      $dockedComp = $true
    }
  }
  if (-not $dockedComp) {
    $edgeWin = Get-Process msedge, chrome -ErrorAction SilentlyContinue |
      Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero -and $_.MainWindowTitle -match "Manzouma RIS" } |
      Select-Object -First 1
    if ($edgeWin) {
      [ManzoumaWin32]::ShowWindow($edgeWin.MainWindowHandle, 9) | Out-Null
      [ManzoumaWin32]::MoveWindow($edgeWin.MainWindowHandle, $area.Left, $area.Top, $sideW, $area.Height, $true) | Out-Null
      $dockedComp = $true
    }
  }

  $wordProcs = Get-Process WINWORD -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero }
  $targetWord = $null
  if ($docName) {
    $targetWord = $wordProcs | Where-Object { $_.MainWindowTitle -like "*$docName*" } | Select-Object -First 1
  }
  if (-not $targetWord) {
    $targetWord = $wordProcs | Select-Object -First 1
  }
  if ($targetWord) {
    [ManzoumaWin32]::ShowWindow($targetWord.MainWindowHandle, 9) | Out-Null
    [ManzoumaWin32]::MoveWindow($targetWord.MainWindowHandle, $wordX, $area.Top, $wordW, $area.Height, $true) | Out-Null
    [ManzoumaWin32]::SetForegroundWindow($targetWord.MainWindowHandle) | Out-Null
    $dockedWord = $true
  }

  if ($dockedWord -and ($dockedComp -or $compPid -le 0)) { break }
  Start-Sleep -Milliseconds 250
}
$__result = @{ ok = $true }
`;

  try {
    return await runPowerShellJson(psDock, {
      MANZOUMA_COMPANION_PID: String(companionPid || 0),
      MANZOUMA_DOCX_PATH: String(docxPath || ''),
      MANZOUMA_SIDEBAR_W: String(sidebarWidth)
    }, 12000);
  } catch {
    return { ok: false };
  }
}

/**
 * Launches the frameless Docked Companion App Window (msedge.exe --app or chrome.exe --app)
 * with an isolated temp user-data-dir so its window position, size (350px wide),
 * and automatic close lifecycle are 100% independent of the user's main browser.
 */
function defaultLaunchCompanionWindow({
  companionUrl,
  sessionDir,
  sidebarWidth = DEFAULT_SIDEBAR_WIDTH
}) {
  if (process.platform !== 'win32') {
    return { pid: 0, close: async () => {} };
  }

  const browserExe = findWindowsCompanionBrowser();
  if (!browserExe) {
    return { pid: 0, close: async () => {} };
  }

  const profileDir = path.join(sessionDir, 'companion-profile');
  fs.mkdirSync(profileDir, { recursive: true });

  const args = [
    `--app=${companionUrl}`,
    `--user-data-dir=${profileDir}`,
    '--window-position=0,0',
    `--window-size=${sidebarWidth},1040`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions'
  ];

  const child = spawn(browserExe, args, {
    stdio: 'ignore',
    windowsHide: false
  });
  child.on('error', () => {});

  let closed = false;
  return {
    pid: child.pid || 0,
    browserExe,
    companionUrl,
    sidebarWidth,
    close: async () => {
      if (closed) return;
      closed = true;
      if (child.pid) {
        try {
          await execFileAsync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
            windowsHide: true,
            timeout: 5000
          });
        } catch {
          try { child.kill(); } catch { /* already exited */ }
        }
      }
    }
  };
}

module.exports = {
  DEFAULT_BRIDGE_PORT,
  DEFAULT_SIDEBAR_WIDTH,
  cleanWordComText,
  createWindowsWordComDriver,
  startLocalComBridge,
  defaultStartBeforePrintMonitor,
  findWindowsCompanionBrowser,
  dockWindowsSideBySide,
  defaultLaunchCompanionWindow
};
