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

test('server installer produces MK-MedCore-Server-Setup.exe with runtime, service and safe loopback configuration', () => {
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

  // Central server configuration surface: no direct HTTP firewall exposure,
  // cleanup of the old broad rule, admin page and connection tester shortcut.
  assert.doesNotMatch(SERVER_ISS, /advfirewall firewall add rule/);
  assert.match(SERVER_ISS, /advfirewall firewall delete rule/);
  assert.match(SERVER_ISS, /Open-MedCore\.vbs"" admin\.html#system/, 'server/network settings shortcut');
  assert.match(SERVER_ISS, /Open-MedCore\.vbs"" connect\.html/, 'LAN connection test shortcut');
  assert.match(SERVER_ISS, /\{commonappdata\}\\MedCore/);

  // Windows 10+ floor, administrator install, no interactive console.
  assert.match(SERVER_ISS, /MinVersion=10\.0/);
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
  // The shared address lives only in HKLM: users can read it, only
  // administrators can write it, and no user-writable copy is read anywhere.
  assert.match(CLIENT_ISS, /Root: HKLM; Subkey: "Software\\MK\\MedCoreClient"; ValueType: string; ValueName: "ServerUrl"/);
  assert.doesNotMatch(CLIENT_ISS, /server-url\.txt/);
  assert.doesNotMatch(CLIENT_ISS, /MK MedCore Client"; Permissions:/);
  // Unattended installs may preseed the address; the interactive path is the
  // identity-checking wizard, which runs only while the address is unknown.
  assert.match(CLIENT_ISS, /ExpandConstant\('\{param:SERVERURL\|\}'\)/);
  assert.match(CLIENT_ISS, /ignoring invalid or unencrypted \/SERVERURL/);
  assert.match(CLIENT_ISS, /v := 'https:\/\/' \+ v/);
  assert.match(CLIENT_ISS, /function NeedsConnectionWizard\(\): Boolean;/);
  assert.match(CLIENT_ISS, /Check: NeedsConnectionWizard/);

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
  assert.match(CLIENT_ISS, /MinVersion=10\.0/);
  assert.match(CLIENT_ISS, /ArchivitecturesAllowed|x64compatible/);
});

test('connection wizard and client launcher are ASCII and share one administrator-only configuration', () => {
  const wizard = read('desktop-listener', 'installer', 'MedCore-Connection-Wizard.vbs');
  const launcher = read('desktop-listener', 'installer', 'Open-MedCore-Client.vbs');
  for (const [name, source] of [['wizard', wizard], ['launcher', launcher]]) {
    assert.ok(!/[^\x00-\x7F]/.test(source), name + ' must stay ASCII-only (wscript uses the ANSI codepage)');
    // Machine-wide configuration only: one readable, administrator-writable key.
    assert.match(source, /RegRead\("HKLM\\" & REG_PATH/);
    assert.doesNotMatch(source, /%ProgramData%|server-url\.txt|ReadConfigFile/, name + ' must not read any user-writable copy');
    // No per-user (HKCU) configuration: any standard user could forge it.
    assert.doesNotMatch(source, /(?:RegRead|RegWrite)\s*\(?"?HKCU/, name + ' must never read or write HKCU');
  }

  // Wizard: elevation, strict origin validation, identity proof, dual save.
  assert.match(wizard, /If Not IsElevated\(\) Then[\s\S]{0,40}RelaunchElevated/);
  assert.match(wizard, /"runas"/);
  assert.match(wizard, /InputBox/);
  assert.match(wizard, /Function NormalizeServerUrl/);
  assert.match(wizard, /\/api\/ping/);
  assert.match(wizard, /MSXML2\.ServerXMLHTTP\.6\.0/);
  assert.match(wizard, /setTimeouts/);
  // MedCore identity, not just "some server answered".
  assert.ok(wizard.includes('"""app""\\s*:\\s*""medcore"""'), 'ping must prove the MedCore identity');
  assert.ok(wizard.includes('"""ok""\\s*:\\s*true"'), 'ping must require ok:true');
  assert.match(wizard, /is not a MedCore server/);
  assert.match(wizard, /did not prove its identity/);
  assert.match(wizard, /IsPrivateHttpOrigin/);
  assert.match(wizard, /signed site approval/);
  assert.match(wizard, /DEFAULT_HINT\s*=\s*"https:\/\/medcore\.example\.local"/);
  assert.match(wizard, /scheme = "https:\/\/"/);
  assert.match(wizard, /scheme = "http:\/\/"/);
  assert.match(wizard, /RegWrite "HKLM\\" & REG_PATH/);
  assert.match(wizard, /Function SaveServerUrl/);
  assert.match(wizard, /shell\.RegWrite "HKLM\\" & REG_PATH/);
  // Strict origin rules: no path, query, fragment, credentials or bad ports.
  assert.ok(!/InStr\("abcdefghijklmnopqrstuvwxyz/.test(wizard), 'the permissive character whitelist must be gone');
  for (const rule of [/InStr\(rest, "\/"\) > 0 Then Exit Function/, /InStr\(rest, "\?"\) > 0 Then Exit Function/, /InStr\(rest, "@"\) > 0 Then Exit Function/, /\^\[0-9\]\{1,5\}\$/, /> 65535/]) {
    assert.match(wizard, rule);
  }

  // Launcher: opens the saved server, runs the wizard on first use, validates
  // the page argument so a shortcut cannot become a redirect.
  assert.match(launcher, /MedCore-Connection-Wizard\.vbs/);
  assert.match(launcher, /shell\.Run target, 1, False/);
  assert.match(launcher, /RegRead\("HKLM\\" & REG_PATH/);
  assert.ok(launcher.includes('Matches(page, "^[0-9A-Za-z._~/-]+$")'), 'page argument must be a plain relative path');
});

test('GitHub Actions compiles and uploads both installers, and the release publishes them', () => {
  assert.match(INSTALLERS_WF, /name: Windows Installers/);
  assert.match(INSTALLERS_WF, /runs-on: windows-latest/);
  assert.match(INSTALLERS_WF, /node-version: '24'/);
  assert.match(INSTALLERS_WF, /npm run check:desktop-audit/);
  assert.match(INSTALLERS_WF, /tests\/windows-acl\.test\.js/);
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

// A cheap structural lint for the VBScript the installer ships: ISCC cannot
// check it and no CI runner can execute it, so an unbalanced block or an odd
// number of quotes would only surface on a clinician's machine.
function vbsStructureProblems(source) {
  const problems = [];
  const lines = source.split(/\r?\n/);
  const counters = { function: 0, endfunction: 0, sub: 0, endsub: 0, ifblock: 0, endif: 0, doblock: 0, loop: 0, select: 0, endselect: 0 };
  lines.forEach((raw, index) => {
    const code = raw.replace(/^\s*'[\s\S]*$/, '').replace(/\s+'\s[^"]*$/, '');
    if ((code.match(/"/g) || []).length % 2 !== 0) problems.push('line ' + (index + 1) + ': odd number of double quotes');
    const text = code.trim();
    if (/^(Function|Private Function|Public Function)\s+\w+\s*\(/i.test(text)) counters.function += 1;
    else if (/^End Function$/i.test(text)) counters.endfunction += 1;
    else if (/^(Sub|Private Sub|Public Sub)\s+\w+\s*\(/i.test(text)) counters.sub += 1;
    else if (/^End Sub$/i.test(text)) counters.endsub += 1;
    else if (/^If\b[\s\S]*\bThen$/i.test(text)) counters.ifblock += 1;
    else if (/^End If$/i.test(text)) counters.endif += 1;
    else if (/^Do\b/i.test(text)) counters.doblock += 1;
    else if (/^Loop\b/i.test(text)) counters.loop += 1;
    else if (/^Select Case\b/i.test(text)) counters.select += 1;
    else if (/^End Select$/i.test(text)) counters.endselect += 1;
  });
  if (counters.function !== counters.endfunction) problems.push('Function/End Function mismatch: ' + counters.function + '/' + counters.endfunction);
  if (counters.sub !== counters.endsub) problems.push('Sub/End Sub mismatch: ' + counters.sub + '/' + counters.endsub);
  if (counters.ifblock !== counters.endif) problems.push('multi-line If/End If mismatch: ' + counters.ifblock + '/' + counters.endif);
  if (counters.doblock !== counters.loop) problems.push('Do/Loop mismatch: ' + counters.doblock + '/' + counters.loop);
  if (counters.select !== counters.endselect) problems.push('Select/End Select mismatch: ' + counters.select + '/' + counters.endselect);
  return problems;
}

test('the shipped VBScript files are structurally balanced', () => {
  for (const file of ['MedCore-Connection-Wizard.vbs', 'Open-MedCore-Client.vbs']) {
    const source = read('desktop-listener', 'installer', file);
    assert.deepEqual(vbsStructureProblems(source), [], file + ' is not structurally balanced');
  }
});
