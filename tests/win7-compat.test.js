// Windows 7 SP1 x64 -> Windows 11 compatibility contracts.
//
// Node 20.3+ runtimes statically import GetSystemTimePreciseAsFileTime
// (Windows 8+) and therefore fail to load in KERNEL32.dll on Windows 7 before
// any code runs — no environment variable can bypass that. The release
// pipeline must therefore build on Node 18 with the node18-win-x64 pkg
// target, every silent launcher must set NODE_SKIP_PLATFORM_CHECK=1 (skips
// Node's unsupported-OS refusal on Windows 7/8.1), and no product code may
// depend on Windows 10+ only APIs.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT_DIR = path.resolve(__dirname, '..');
const read = (...parts) => fs.readFileSync(path.join(ROOT_DIR, ...parts), 'utf8');

test('Release workflow builds on Node 18 with the Windows 7-safe node18-win-x64 target', () => {
  const workflow = read('.github', 'workflows', 'release.yml');

  assert.match(workflow, /node-version: '18'/, 'release pipeline must build with Node 18');
  assert.doesNotMatch(workflow, /node-version: '22/, 'release pipeline must not build with Node 22');

  assert.match(workflow, /MANZOUMA_PKG_TARGET = "node18-win-x64"/);
  assert.match(workflow, /--targets node18-win-x64/);
  assert.doesNotMatch(workflow, /node2[02]-win-x64/, 'no Node 20/22 pkg targets may remain');
});

test('MedCore & Word Helper packaging scripts default to node18-win-x64', () => {
  const medcore = read('scripts', 'build-medcore.js');
  assert.match(medcore, /const PKG_TARGET = 'node18-win-x64'/);

  const wordHelper = read('desktop-listener', 'build-word-helper.js');
  assert.match(wordHelper, /MANZOUMA_PKG_TARGET \|\| 'node18-win-x64'/);

  const listenerPkg = JSON.parse(read('desktop-listener', 'package.json'));
  assert.deepEqual(listenerPkg.pkg.targets, ['node18-win-x64']);

  // The bundler itself must run on the Node 18 build machine, and it must be
  // pinned: pkg >=6.14 requires Node >=20 AND pkg-fetch >=3.6 dropped the
  // node18 base binaries (release v3.5 is the last one shipping them).
  const pkgPin = listenerPkg.devDependencies['@yao-pkg/pkg'];
  assert.match(pkgPin, /^\d+\.\d+\.\d+$/, '@yao-pkg/pkg must be pinned exactly (no caret/tilde drift)');
  assert.ok(pkgPin.startsWith('6.13.'), `expected a Node-18-capable pkg 6.13.x pin, got ${pkgPin}`);
  assert.equal(listenerPkg.engines.node, '>=18.0.0');
});

test('Every silent launcher exports NODE_SKIP_PLATFORM_CHECK=1 before running packaged Node executables', () => {
  const launchers = [
    ['installer', 'Open-MedCore.vbs'],
    ['desktop-listener', 'launch-silent.vbs'],
    ['desktop-listener', 'installer', 'launch-helper-silent.vbs'],
    ['installer', 'MedCoreServiceHost.cs']
  ];
  for (const parts of launchers) {
    const src = read(...parts);
    assert.match(
      src,
      /NODE_SKIP_PLATFORM_CHECK/,
      `${parts.join('/')} must set NODE_SKIP_PLATFORM_CHECK=1 for Windows 7 / 8.1`
    );
  }

  // Silent mode must survive: window style 0 / SW_HIDE everywhere, no console.
  const medcoreVbs = read('installer', 'Open-MedCore.vbs');
  assert.match(medcoreVbs, /shell\.Run Chr\(34\) & serverExe & Chr\(34\), 0, False/);
  const helperVbs = read('desktop-listener', 'installer', 'launch-helper-silent.vbs');
  assert.match(helperVbs, /shell\.Run cmd, 0, False/);
});

test('Word helper opens documents through the universal `start` shell command (Windows 7 compatible, no Office path probing)', () => {
  const listener = read('desktop-listener', 'listener.js');

  assert.match(listener, /exec\(`start "" \/WAIT "\$\{String\(docxPath\)/,
    'document open must go through child_process.exec + start "" /WAIT');
  assert.match(listener, /windowsHide: true/,
    'the exec launch must stay silent (no black CMD window)');
  assert.doesNotMatch(listener, /findWindowsWordBinary/,
    'hardcoded Office install paths must be gone');
  assert.doesNotMatch(listener, /WINWORD\.EXE/,
    'no direct WINWORD.EXE spawning — rely on the registered file association');

  // The helper ships zero runtime dependencies (core Node modules only) and
  // must not call any Windows 10+ exclusive API.
  const pkgJson = JSON.parse(read('desktop-listener', 'package.json'));
  assert.equal(pkgJson.dependencies, undefined, 'word helper must stay dependency-free');
  const comBridge = read('desktop-listener', 'com-bridge.js');
  for (const forbidden of ['GetDpiForWindow', 'SetProcessDpiAwarenessContext', 'SetProcessDpiAwareness', 'Get-StartApps', 'wt.exe']) {
    assert.ok(!listener.includes(forbidden) && !comBridge.includes(forbidden),
      `no Windows 10+ exclusive API (${forbidden}) in the word helper`);
  }
  // SetProcessDPIAware (user32) exists since Windows Vista — allowed.
  assert.match(comBridge, /SetProcessDPIAware/);
});

test('Server stays runnable on Windows 7: safe os.hostname() fallback and Win7-safe installer floor', () => {
  // uv_os_gethostname throws ENOSYS on Windows 7 (GetHostNameW missing from
  // ws2_32.dll) — the hardware fingerprint must survive that.
  const licensing = read('lib', 'licensing.js');
  assert.match(licensing, /function safeHostname\(\)/);
  assert.match(licensing, /catch \(_\) \{ \/\* ENOSYS on Windows 7/);
  assert.match(licensing, /process\.env\.COMPUTERNAME/);
  assert.doesNotMatch(licensing, /String\(os\.hostname\(\)/, 'os.hostname() must be wrapped');

  // No Node 20+ exclusive APIs in anything that ships inside the exe.
  const shipped = ['server.js', 'database.js', 'report-documents.js', 'full-backup.js',
    'full-restore.js', 'whatsapp-outbox.js', 'lib/licensing.js'];
  for (const file of shipped) {
    const src = read(...file.split('/'));
    for (const forbidden of ['toSorted(', 'toReversed(', 'Promise.withResolvers', 'node:sqlite', 'getBuiltinModule']) {
      assert.ok(!src.includes(forbidden), `${file} must not use Node 20+ only API ${forbidden}`);
    }
  }

  // Both installers declare the Windows 7 SP1 floor explicitly.
  for (const iss of [['installer', 'medcore-setup.iss'], ['desktop-listener', 'installer', 'setup.iss']]) {
    assert.match(read(...iss), /MinVersion=6\.1sp1/, `${iss.join('/')} must target Windows 7 SP1+`);
  }
});

test('Existing UX features survive the Windows 7 work: silent launchers and the license paste button', () => {
  const admin = read('public', 'admin.html');
  assert.match(admin, /id="pasteLicenseKeyBtn"/);
  assert.match(admin, /navigator\.clipboard\.readText\(\)/);
  assert.match(admin, /credentials: 'include'/);

  const launcher = read('installer', 'Open-MedCore.vbs');
  assert.match(launcher, /Const READY_TIMEOUT_MS\s*=\s*10000/, '10s health gate before opening the UI');
  assert.match(launcher, /"--watchdog"/, 'background server watchdog must remain');
});
