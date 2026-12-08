// Regression coverage for the two desktop-readiness fixes:
//  1) installer/Open-MedCore.vbs -> silent auto-start server, health-gated UI,
//     no second copy (EADDRINUSE), and a watchdog that restarts the server.
//  2) public/admin.html -> paste-friendly License Key field, clipboard paste
//     button, and an activation call that matches the server contract.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT_DIR = path.resolve(__dirname, '..');

test('Open-MedCore.vbs silently auto-starts the server, waits for health (max 10s) before the UI, never starts a second copy, and supervises restarts', () => {
  const vbs = fs.readFileSync(path.join(ROOT_DIR, 'installer', 'Open-MedCore.vbs'), 'utf8');

  // Pure ASCII: wscript/cscript reads VBScript with the system ANSI codepage,
  // so any non-ASCII byte would be garbled (or worse, break parsing).
  assert.ok(!/[^\x00-\x7F]/.test(vbs), 'Open-MedCore.vbs must stay ASCII-only');

  // 1) Health probe on /api/health with the home page as fallback
  assert.match(vbs, /Const HEALTH_URL\s*=\s*"http:\/\/127\.0\.0\.1:3000\/api\/health\?fast=1"/);
  assert.match(vbs, /Const ROOT_URL\s*=\s*"http:\/\/127\.0\.0\.1:3000\/"/);
  assert.match(vbs, /IsServerHealthy = ProbeUrl\(HEALTH_URL\)/);
  assert.match(vbs, /IsServerHealthy = ProbeUrl\(ROOT_URL\)/);

  // 2) Hard 10-second readiness cap while polling
  assert.match(vbs, /Const READY_TIMEOUT_MS\s*=\s*10000/);
  assert.match(vbs, /Function WaitForServer\(timeoutMs\)/);
  assert.match(vbs, /ready = WaitForServer\(READY_TIMEOUT_MS\)/);

  // 3) Silent background start: hidden service + hidden binary (window style 0),
  //    never a visible CMD console window
  assert.match(vbs, /shell\.Run "sc\.exe start MedCoreService", 0, True/);
  assert.match(vbs, /shell\.Run Chr\(34\) & serverExe & Chr\(34\), 0, False/);
  assert.match(vbs, /shell\.Run Chr\(34\) & nodeExe & Chr\(34\)/);

  // 4) Single-instance behavior: a healthy server is reused as-is and a second
  //    copy is only attempted while the health probe reports "not running"
  assert.match(vbs, /ready = IsServerHealthy\(\)/);
  assert.match(vbs, /If Not ready Then\s+StartServerSilently\s+End If/);

  // 5) The UI opens only AFTER the readiness wait succeeded
  const waitIdx = vbs.indexOf('ready = WaitForServer(READY_TIMEOUT_MS)');
  const openIdx = vbs.indexOf('shell.Run APP_URL, 1, False');
  assert.ok(waitIdx > -1, 'launcher must wait for the server readiness check');
  assert.ok(openIdx > -1, 'launcher must open the interface');
  assert.ok(waitIdx < openIdx, 'health wait must happen before opening the interface');
  assert.ok(vbs.indexOf('EnsureWatchdog') < openIdx, 'watchdog must be armed before the UI opens');

  // 6) Server started by the launcher never pops its own browser, and a silent
  //    --watchdog supervisor restarts it automatically if it ever stops
  assert.match(vbs, /RIS_NO_AUTO_BROWSER/);
  assert.match(vbs, /"--watchdog"/);
  assert.match(vbs, /Sub RunWatchdog\(\)/);
  assert.match(vbs, /Do While fso\.FileExists\(WScript\.ScriptFullName\)/);
});

test('admin.html License Key field accepts direct paste, exposes the clipboard paste button, and activation matches the server contract', () => {
  const html = fs.readFileSync(path.join(ROOT_DIR, 'public', 'admin.html'), 'utf8');
  const serverSrc = fs.readFileSync(path.join(ROOT_DIR, 'server.js'), 'utf8');
  const commonSrc = fs.readFileSync(path.join(ROOT_DIR, 'public', 'common.js'), 'utf8');

  // 1) The visible input must stay fully paste-friendly: no readonly / disabled
  //    / onpaste restrictions, so Ctrl+V and right-click -> Paste always work
  const inputMatch = html.match(/<input[^>]*id="licenseKeyInput"[^>]*>/);
  assert.ok(inputMatch, 'license key input must exist in admin.html');
  const inputTag = inputMatch[0];
  assert.doesNotMatch(inputTag, /\breadonly\b/i, 'license key input must not be readonly');
  assert.doesNotMatch(inputTag, /\bdisabled\b/i, 'license key input must not be disabled');
  assert.doesNotMatch(inputTag, /\bonpaste\b/i, 'license key input must not block paste');
  assert.doesNotMatch(inputTag, /\boncopy\b/i, 'license key input must not block copy');
  assert.doesNotMatch(html, /licenseKeyInput[^>]{0,200}\.readOnly\s*=\s*true/);

  // 2) Dedicated "paste key" button reading the clipboard and firing input/change
  assert.match(html, /id="pasteLicenseKeyBtn"/);
  assert.match(html, /navigator\.clipboard\.readText\(\)/);
  assert.match(html, /dispatchEvent\(new Event\('input', \{ bubbles: true \}\)\)/);
  assert.match(html, /dispatchEvent\(new Event\('change', \{ bubbles: true \}\)\)/);
  // Clear notice when clipboard permission is denied (or unavailable)
  assert.match(html, /تم رفض إذن الوصول إلى الحافظة/);

  // 3) Activation reads the visible input and posts { license_key } with the
  //    session/CSRF credentials the server requires
  assert.match(html, /brandingEls\.licenseKeyInput \? brandingEls\.licenseKeyInput\.value\.trim\(\) : ''/);
  assert.match(html, /RIS\.apiFetch\('\/api\/license\/activate', \{\s*method: 'POST',\s*credentials: 'include',\s*body: JSON\.stringify\(\{ license_key: rawKey \}\)\s*\}\)/);
  assert.match(commonSrc, /X-CSRF-Token/, 'CSRF header must still be attached by apiFetch');
  assert.match(serverSrc, /req\.body\?\.license_key/, 'server must keep expecting license_key');

  // 4) The real server error message is rendered under the field
  assert.match(html, /id="licenseFeedbackMsg"/);
  assert.match(html, /brandingEls\.licenseFeedbackMsg\.textContent = errMsg/);
});
