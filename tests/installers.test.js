'use strict';

// Two downloadable Windows installers produced by GitHub Actions:
//   MK-MedCore-Server-Setup.exe  — central server (runtime + service + LAN config)
//   MK-MedCore-Client-Setup.exe  — workstation (Smart Helper/Word + connection wizard)
//
// These are source contracts: ISCC compilation itself is verified by the
// "Windows Installers" workflow (and the release pipeline) on windows-latest.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT_DIR = path.resolve(__dirname, '..');
const read = (...parts) => fs.readFileSync(path.join(ROOT_DIR, ...parts), 'utf8');

const SERVER_ISS = read('installer', 'medcore-setup.iss');
const CLIENT_ISS = read('desktop-listener', 'installer', 'setup.iss');
const INSTALLERS_WF = read('.github', 'workflows', 'installers.yml');
const RELEASE_WF = read('.github', 'workflows', 'release.yml');

test('server installer produces MK-MedCore-Server-Setup.exe with runtime, service and LAN configuration', () => {
  assert.match(SERVER_ISS, /OutputBaseFilename=MK-MedCore-Server-Setup/);
  assert.match(SERVER_ISS, /OutputDir=\.\.\\dist\\installer/);

  // The bundled runtime is staged by scripts/build-medcore.js (no Node.js install).
  assert.match(SERVER_ISS, /Source: "\.\.\\dist\\medcore-release\\\*"/);
  assert.match(read('scripts', 'build-medcore.js'), /executable_name: 'MedCore-Server\.exe'/);
  assert.match(read('scripts', 'build-medcore.js'), /dist\/installer\/MK-MedCore-Server-Setup\.exe/);

  // Automatic startup: service host shipped and registered as an auto service.
  assert.match(SERVER_ISS, /Source: "MedCoreServiceHost\.cs"/);
  assert.match(SERVER_ISS, /sc\.exe"; Parameters: "create \{#MyServiceName\} binPath= .*start= auto/);
  assert.match(SERVER_ISS, /sc\.exe"; Parameters: "failure \{#MyServiceName\}/);
  // Portable autostart scripts travel with the installer as a fallback.
  for (const script of ['install-autostart.ps1', 'install-autostart.cmd', 'uninstall-autostart.ps1', 'uninstall-autostart.cmd']) {
    assert.match(SERVER_ISS, new RegExp(`Source: "${script.replace(/\./g, '\\.')}"`));
  }

  // Central server configuration surface: LAN-only firewall rule, admin page
  // (server & network settings) and the connection tester shortcut.
  assert.match(SERVER_ISS, /advfirewall firewall add rule.*profile=private,domain remoteip=LocalSubnet/);
  assert.match(SERVER_ISS, /Open-MedCore\.vbs"" admin\.html#system/, 'server/network settings shortcut');
  assert.match(SERVER_ISS, /Open-MedCore\.vbs"" connect\.html/, 'LAN connection test shortcut');
  assert.match(SERVER_ISS, /\{commonappdata\}\\MedCore/);

  // Windows 7 SP1 floor, administrator install, no interactive console.
  assert.match(SERVER_ISS, /MinVersion=6\.1sp1/);
  assert.match(SERVER_ISS, /PrivilegesRequired=admin/);
  assert.match(SERVER_ISS, /ArchitecturesAllowed=x64compatible/);
});

test('server launcher understands an optional page argument for the admin shortcuts', () => {
  const launcher = read('installer', 'Open-MedCore.vbs');
  assert.ok(!/[^\x00-\x7F]/.test(launcher), 'Open-MedCore.vbs must stay ASCII-only');
  assert.match(launcher, /pagePath = Trim\(CStr\(WScript\.Arguments\(0\)\)\)/);
  assert.match(launcher, /targetUrl = APP_URL & pagePath/);
  assert.match(launcher, /shell\.Run targetUrl, 1, False/);
  // The default (no argument) path is unchanged.
  assert.match(launcher, /shell\.Run APP_URL, 1, False/);
});

test('client installer produces MK-MedCore-Client-Setup.exe with Smart Helper, Word protocol, connection wizard and shortcuts', () => {
  assert.match(CLIENT_ISS, /OutputBaseFilename=MK-MedCore-Client-Setup/);
  assert.match(CLIENT_ISS, /#define MyAppExeName "Manzouma-Word-Helper\.exe"/);
  assert.match(CLIENT_ISS, /Source: "\.\.\\dist\\\{#MyAppExeName\}"; DestDir: "\{app\}"/);
  assert.match(CLIENT_ISS, /Source: "\{#MySilentLauncher\}"/);

  // Existing Word integration is preserved: the manzouma:// protocol still
  // launches the helper through the silent wscript wrapper.
  assert.match(CLIENT_ISS, /Subkey: "Software\\Classes\\manzouma"/);
  assert.match(CLIENT_ISS, /ValueName: "URL Protocol"/);
  assert.match(CLIENT_ISS, /wscript\.exe"" \/\/B \/\/Nologo ""\{app\}\\{#MySilentLauncher}"" ""%1""/);
  assert.match(CLIENT_ISS, /Manzouma-Word-Helper\.exe/);

  // Persistent server connection: packaged wizard + launcher, saved address,
  // writable ProgramData folder, wizard page, registry value and postinstall run.
  assert.match(CLIENT_ISS, /Source: "MedCore-Connection-Wizard\.vbs"/);
  assert.match(CLIENT_ISS, /Source: "Open-MedCore-Client\.vbs"/);
  assert.match(CLIENT_ISS, /Name: "\{commonappdata\}\\MK MedCore Client"; Permissions: users-modify/);
  assert.match(CLIENT_ISS, /CreateInputQueryPage/);
  assert.match(CLIENT_ISS, /SaveStringToFile\(target, ServerUrl, False\)/);
  assert.match(CLIENT_ISS, /server-url\.txt/);
  assert.match(CLIENT_ISS, /ValueData: "\{code:GetServerUrl\}"/);
  assert.match(CLIENT_ISS, /MedCore-Connection-Wizard\.vbs"""; Description: .*Flags: postinstall nowait skipifsilent/);

  // Desktop + Start Menu shortcuts for every role and the connection test.
  for (const page of ['', 'doctor.html', 'admin.html', 'connect.html']) {
    const suffix = page ? `"" ${page.replace(/\./g, '\\.')}` : '""';
    assert.match(CLIENT_ISS, new RegExp(`\\{commondesktop\}\\\\MedCore — .*Open-MedCore-Client\\.vbs""${page ? ' ' + page.replace(/\./g, '\\.') : ''}`), `desktop shortcut for "${page || 'home'}"`);
    void suffix;
  }
  assert.match(CLIENT_ISS, /\{commondesktop\}/);
  assert.match(CLIENT_ISS, /\{group\}\\معالج اتصال الخادم/);
  assert.match(CLIENT_ISS, /\{uninstallexe\}/);

  // Client machines never need Node.js and never start a server locally.
  assert.doesNotMatch(CLIENT_ISS, /sc\.exe"?; Parameters: "create/);
  assert.doesNotMatch(CLIENT_ISS, /MedCore-Server\.exe/);
  assert.match(CLIENT_ISS, /MinVersion=6\.1sp1/);
  assert.match(CLIENT_ISS, /ArchivitecturesAllowed|x64compatible/);
});

test('connection wizard and client launcher are ASCII, test /api/ping and save the address', () => {
  const wizard = read('desktop-listener', 'installer', 'MedCore-Connection-Wizard.vbs');
  const launcher = read('desktop-listener', 'installer', 'Open-MedCore-Client.vbs');
  for (const [name, source] of [['wizard', wizard], ['launcher', launcher]]) {
    assert.ok(!/[^\x00-\x7F]/.test(source), `${name} must stay ASCII-only (wscript uses the ANSI codepage)`);
    assert.match(source, /%ProgramData%/, `${name} reads the shared ProgramData configuration`);
    assert.match(source, /MK MedCore Client/, `${name} uses the MK MedCore Client folder`);
    assert.match(source, /server-url\.txt/, `${name} uses the saved server address file`);
  }

  // Wizard: input, normalization, live probe, clear failure guidance, save.
  assert.match(wizard, /InputBox/);
  assert.match(wizard, /NormalizeServerUrl/);
  assert.match(wizard, /\/api\/ping/);
  assert.match(wizard, /MSXML2\.ServerXMLHTTP\.6\.0/);
  assert.match(wizard, /setTimeouts/);
  assert.match(wizard, /MedCoreService is running/);
  assert.match(wizard, /SaveServerUrl/);
  assert.match(wizard, /RegWrite "HKCU\\" & REG_PATH/);

  // Launcher: opens the saved server, prompts for the wizard on first use.
  assert.match(launcher, /MedCore-Connection-Wizard\.vbs/);
  assert.match(launcher, /shell\.Run target, 1, False/);
  assert.match(launcher, /RegRead\("HKLM\\" & REG_PATH/);
});

test('GitHub Actions compiles and uploads both installers, and the release publishes them', () => {
  assert.match(INSTALLERS_WF, /name: Windows Installers/);
  assert.match(INSTALLERS_WF, /runs-on: windows-latest/);
  assert.match(INSTALLERS_WF, /node-version: '18'/);
  assert.match(INSTALLERS_WF, /npm run build:medcore/);
  assert.match(INSTALLERS_WF, /npm run build:medcore -- --verify-only/);
  assert.match(INSTALLERS_WF, /npm run build:word-helper/);
  assert.match(INSTALLERS_WF, /ISCC\.exe" "installer\\medcore-setup\.iss"/);
  assert.match(INSTALLERS_WF, /ISCC\.exe" "desktop-listener\\installer\\setup\.iss"/);
  assert.match(INSTALLERS_WF, /dist\\installer\\MK-MedCore-Server-Setup\.exe/);
  assert.match(INSTALLERS_WF, /desktop-listener\\dist\\MK-MedCore-Client-Setup\.exe/);
  assert.match(INSTALLERS_WF, /uses: actions\/upload-artifact@v4/);
  assert.match(INSTALLERS_WF, /name: MK-MedCore-Server-Setup/);
  assert.match(INSTALLERS_WF, /name: MK-MedCore-Client-Setup/);
  assert.match(INSTALLERS_WF, /if-no-files-found: error/);
  assert.match(INSTALLERS_WF, /Get-FileHash .*SHA256/);

  // Release pipeline ships the same two names (and nothing renamed back).
  assert.match(RELEASE_WF, /installer\\medcore-setup\.iss/);
  assert.match(RELEASE_WF, /desktop-listener\\installer\\setup\.iss/);
  assert.match(RELEASE_WF, /dist\\installer\\MK-MedCore-Server-Setup\.exe/);
  assert.match(RELEASE_WF, /desktop-listener\\dist\\MK-MedCore-Client-Setup\.exe/);
  assert.match(RELEASE_WF, /gh release (create|upload)/);
  assert.doesNotMatch(RELEASE_WF, /Manzouma-Word-Setup\.exe/);
  assert.doesNotMatch(RELEASE_WF, /installer\/MedCore-Setup\.exe/);

  // The existing CI job also compiles the client installer with real ISCC.
  assert.match(read('.github', 'workflows', 'ci.yml'), /desktop-listener\\installer\\setup\.iss/);
});
