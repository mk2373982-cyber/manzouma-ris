'use strict';

// Windows support policy: packaged executables ship maintained Node 24 and
// require Windows 10 x64 or later. Windows 7/8.1 were retired rather than
// extending an exception for an end-of-life runtime.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT_DIR = path.resolve(__dirname, '..');
const read = (...parts) => fs.readFileSync(path.join(ROOT_DIR, ...parts), 'utf8');

test('server and helper installers target maintained Node 24 and require Windows 10+', () => {
  const medcore = read('scripts', 'build-medcore.js');
  const helperBuild = read('desktop-listener', 'build-word-helper.js');
  const listenerPkg = JSON.parse(read('desktop-listener', 'package.json'));
  const serverInstaller = read('installer', 'medcore-setup.iss');
  const clientInstaller = read('desktop-listener', 'installer', 'setup.iss');
  const workflows = [
    read('.github', 'workflows', 'ci.yml'),
    read('.github', 'workflows', 'installers.yml'),
    read('.github', 'workflows', 'release.yml')
  ];

  assert.match(medcore, /const PKG_TARGET = 'node24-win-x64'/);
  assert.match(helperBuild, /MANZOUMA_PKG_TARGET \|\| 'node24-win-x64'/);
  assert.deepEqual(listenerPkg.pkg.targets, ['node24-win-x64']);
  assert.equal(listenerPkg.devDependencies['@yao-pkg/pkg'], '6.26.3');
  assert.equal(listenerPkg.engines.node, '>=22.12.0');
  assert.equal(listenerPkg.overrides.tar, '8.1.7');
  assert.match(serverInstaller, /MinVersion=10\.0/);
  assert.match(clientInstaller, /MinVersion=10\.0/);
  assert.doesNotMatch(serverInstaller + clientInstaller, /MinVersion=6\.1sp1/);
  for (const workflow of workflows) {
    assert.match(workflow, /node-version: '24'/);
    assert.match(workflow, /node24-win-x64/);
    assert.doesNotMatch(workflow, /node18-win-x64|node-version: '18'/);
  }
});

test('release and installer workflows audit the nested helper toolchain before packaging', () => {
  for (const file of ['ci.yml', 'installers.yml', 'release.yml']) {
    const workflow = read('.github', 'workflows', file);
    assert.match(workflow, /npm run check:desktop-audit/);
  }
  const audit = read('scripts', 'check-audit.js');
  assert.match(audit, /auditArgs\.push\('--prefix', prefix\)/);
});

test('silent launchers stay hidden and no longer bypass Node platform checks', () => {
  const launchers = [
    ['installer', 'Open-MedCore.vbs'],
    ['desktop-listener', 'launch-silent.vbs'],
    ['desktop-listener', 'installer', 'launch-helper-silent.vbs'],
    ['installer', 'MedCoreServiceHost.cs'],
    ['installer', 'install-autostart.ps1']
  ];
  for (const parts of launchers) {
    const source = read(...parts);
    assert.doesNotMatch(source, /NODE_SKIP_PLATFORM_CHECK/,
      `${parts.join('/')} must not override the supported OS floor`);
  }

  const medcoreVbs = read('installer', 'Open-MedCore.vbs');
  assert.match(medcoreVbs, /shell\.Run Chr\(34\) & serverExe & Chr\(34\), 0, False/);
  const helperVbs = read('desktop-listener', 'installer', 'launch-helper-silent.vbs');
  assert.match(helperVbs, /shell\.Run cmd, 0, False/);
});

test('Word helper opens documents through the registered file association', () => {
  const listener = read('desktop-listener', 'listener.js');
  assert.match(listener, /exec\(`start "" \/WAIT "\$\{String\(docxPath\)/);
  assert.match(listener, /windowsHide: true/);
  assert.doesNotMatch(listener, /findWindowsWordBinary|WINWORD\.EXE/);
});

test('licensing hostname fallback remains safe when platform hostname APIs fail', () => {
  const licensing = read('lib', 'licensing.js');
  assert.match(licensing, /function safeHostname\(\)/);
  assert.match(licensing, /process\.env\.COMPUTERNAME/);
  assert.doesNotMatch(licensing, /String\(os\.hostname\(\)/);
});

test('the license panel is hidden in development but can return when enforcement is enabled', () => {
  const admin = read('public', 'admin.html');
  assert.match(admin, /id="licenseSystemCard" class="hidden/);
  assert.match(admin, /classList\.toggle\('hidden', !enforcementEnabled\)/);
  assert.match(admin, /id="pasteLicenseKeyBtn"/);
  assert.match(admin, /navigator\.clipboard\.readText\(\)/);
  assert.match(admin, /credentials: 'include'/);
  const launcher = read('installer', 'Open-MedCore.vbs');
  assert.match(launcher, /Const READY_TIMEOUT_MS\s*=\s*10000/);
  assert.match(launcher, /"--watchdog"/);
});
