'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { JSDOM } = require('jsdom');

const licensing = require('../lib/licensing');
const {
  APP_VERSION,
  APP_FOLDER_NAME,
  resolveAppDataDir,
  resolveAppPaths,
  createHelperLogger,
  runWordListenerSession
} = require('../desktop-listener/listener');
const { validateSourceArtifacts } = require('../desktop-listener/build-word-helper');
const { startTestServer } = require('./helpers/server');
const { runPageScripts } = require('./helpers/page');
const fetch = require('./helpers/fetch');

const ROOT_DIR = path.resolve(__dirname, '..');

function makeEd25519KeyPair() {
  return crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
}

async function waitForCondition(predicate, timeoutMs = 4000, intervalMs = 40) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error('Timed out waiting for condition');
}

function mountDoctorDom(base, cookie) {
  const docHtml = fs.readFileSync(path.join(ROOT_DIR, 'public/doctor.html'), 'utf8');
  const dom = new JSDOM(docHtml, {
    url: `${base}/doctor.html`,
    pretendToBeVisual: true,
    runScripts: 'outside-only'
  });
  const dw = dom.window;
  const activeIntervals = [];
  const inFlight = [];
  const origSetInterval = dw.setInterval.bind(dw);
  dw.setInterval = (fn, ms, ...rest) => {
    const id = origSetInterval(fn, ms, ...rest);
    activeIntervals.push(id);
    return id;
  };
  dw.Blob = Blob;
  dw.File = File;
  dw.FormData = FormData;
  dw.AbortController = AbortController;
  dw.AbortSignal = AbortSignal;
  dw.requestAnimationFrame = (cb) => setTimeout(cb, 0);
  dw.fetch = (url, opts = {}) => {
    const p = fetch(new URL(url, base), {
      ...opts,
      headers: { ...(opts.headers || {}), cookie, origin: base }
    });
    inFlight.push(p);
    return p;
  };
  dw.EventSource = class { addEventListener() {} close() {} };
  runPageScripts(dw, docHtml);
  return {
    window: dw,
    close: async () => {
      activeIntervals.forEach((id) => dw.clearInterval(id));
      await Promise.allSettled(inFlight);
      await new Promise((r) => setTimeout(r, 15));
      dom.window.close();
    }
  };
}

test('Zero-Code Word Helper: %LOCALAPPDATA%\\ManzoumaWordHelper paths, rotating logs, CLI self-test & on-demand session launch', async (t) => {
  // 1. Windows %LOCALAPPDATA%\ManzoumaWordHelper resolution avoids C:\Program Files write issues
  const winAppData = resolveAppDataDir(
    '',
    { LOCALAPPDATA: 'C:\\Users\\DrAhmed\\AppData\\Local' },
    'win32'
  );
  assert.equal(
    winAppData,
    path.join('C:\\Users\\DrAhmed\\AppData\\Local', APP_FOLDER_NAME)
  );
  assert.doesNotMatch(winAppData, /Program Files/i);

  // 2. Real filesystem sandbox verification for sessions, logs, CLI --self-test
  const sandboxLocalAppData = fs.mkdtempSync(path.join(os.tmpdir(), 'manzouma-appdata-'));
  t.after(() => fs.rmSync(sandboxLocalAppData, { recursive: true, force: true }));

  const paths = resolveAppPaths(sandboxLocalAppData);
  assert.equal(paths.sessionsDir, path.join(sandboxLocalAppData, 'sessions'));
  assert.equal(paths.logsDir, path.join(sandboxLocalAppData, 'logs'));
  assert.equal(paths.logFilePath, path.join(sandboxLocalAppData, 'logs', 'word-helper.log'));
  assert.ok(fs.existsSync(paths.sessionsDir));
  assert.ok(fs.existsSync(paths.logsDir));

  const helperLogger = createHelperLogger({ appDataDir: sandboxLocalAppData, silentConsole: true });
  helperLogger.log('Boot check OK');
  helperLogger.error('Simulated warning', { code: 'E_SAMPLE' });
  const logContents = fs.readFileSync(paths.logFilePath, 'utf8');
  assert.match(logContents, /\[INFO\].*Boot check OK/);
  assert.match(logContents, /\[ERROR\].*Simulated warning.*"E_SAMPLE"/);

  // 3. CLI --version and --self-test work directly via node listener.js
  const listenerPath = path.join(ROOT_DIR, 'desktop-listener/listener.js');
  const versionOut = execFileSync(process.execPath, [listenerPath, '--version'], { encoding: 'utf8' }).trim();
  assert.equal(versionOut, `Manzouma-Word-Helper v${APP_VERSION}`);

  const selfTestRaw = execFileSync(
    process.execPath,
    [listenerPath, '--self-test'],
    {
      encoding: 'utf8',
      env: { ...process.env, MANZOUMA_APPDATA_DIR: sandboxLocalAppData }
    }
  ).trim();
  const selfTestJson = JSON.parse(selfTestRaw);
  assert.equal(selfTestJson.ok, true);
  assert.equal(selfTestJson.appDataDir, sandboxLocalAppData);
  assert.equal(selfTestJson.sessionsDir, paths.sessionsDir);

  // 4. runWordListenerSession defaults temporary .docx storage to %LOCALAPPDATA%\ManzoumaWordHelper\sessions
  const fakeDocx = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('test-docx-payload')]);
  let observedDocxPath = '';
  await runWordListenerSession(
    {
      caseId: 77,
      token: 'tok-appdata-test-123456',
      serverOrigin: 'http://127.0.0.1:3999'
    },
    {
      appDataDir: sandboxLocalAppData,
      silentConsole: true,
      lockPollMs: 30,
      debounceMs: 25,
      fetchImpl: async (_url, opts) => {
        if (!opts || !opts.method || opts.method === 'GET') {
          return {
            ok: true,
            status: 200,
            headers: { get: (k) => (k.toLowerCase() === 'x-study-filename' ? 'Case-77.docx' : null) },
            arrayBuffer: async () => fakeDocx
          };
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ ok: true, study: { id: 77, status: 'in_progress' } })
        };
      },
      startBeforePrintMonitor: async () => ({ stop: async () => {} }),
      launchEditor: async (docPath) => {
        observedDocxPath = docPath;
      },
      launchCompanion: async () => ({ pid: 0, close: async () => {} }),
      dockWindows: async () => true,
      promptFinalize: async () => false
    }
  );
  assert.ok(observedDocxPath.startsWith(paths.sessionsDir), 'DOCX session file stored inside %LOCALAPPDATA%\\ManzoumaWordHelper\\sessions');
});

test('Zero-Code Word Helper: pkg bundler config, build:word-helper script & Inno Setup (setup.iss) installer verification', () => {
  const listenerPkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'desktop-listener/package.json'), 'utf8'));
  assert.equal(listenerPkg.scripts['build:word-helper'], 'node build-word-helper.js');
  assert.ok(listenerPkg.devDependencies['@yao-pkg/pkg'], '@yao-pkg/pkg configured in desktop-listener');
  assert.ok(Array.isArray(listenerPkg.pkg.scripts) && listenerPkg.pkg.scripts.includes('com-bridge.js'));
  // Maintained Node 24 runtime; Windows 7/8.1 support has been retired.
  assert.ok(Array.isArray(listenerPkg.pkg.targets) && listenerPkg.pkg.targets.includes('node24-win-x64'));
  assert.equal(listenerPkg.devDependencies['@yao-pkg/pkg'], '6.26.3');
  assert.equal(listenerPkg.overrides.tar, '8.1.7');

  // Run build:word-helper --verify-only via CLI to verify artifact staging
  const buildScript = path.join(ROOT_DIR, 'desktop-listener/build-word-helper.js');
  const verifyOut = JSON.parse(execFileSync(process.execPath, [buildScript, '--verify-only'], { encoding: 'utf8' }).trim());
  assert.equal(verifyOut.ok, true);
  assert.match(verifyOut.outputExe, /Manzouma-Word-Helper\.exe$/);
  assert.ok(fs.existsSync(verifyOut.silentLauncher));

  const directMeta = validateSourceArtifacts();
  assert.equal(directMeta.ok, true);

  // Inspect silent VBScript wrapper (Window Style 0 = SW_HIDE, zero CMD console window)
  const silentVbs = fs.readFileSync(path.join(ROOT_DIR, 'desktop-listener/installer/launch-helper-silent.vbs'), 'utf8');
  assert.match(silentVbs, /Manzouma-Word-Helper\.exe/);
  assert.doesNotMatch(silentVbs, /--daemon/);
  assert.doesNotMatch(silentVbs, /--startup|--tray/);
  assert.match(silentVbs, /manzouma:\/\//);
  assert.match(silentVbs, /shell\.Run cmd, 0, False/);

  // Inspect Inno Setup 6 installer script (setup.iss)
  const iss = fs.readFileSync(path.join(ROOT_DIR, 'desktop-listener/installer/setup.iss'), 'utf8');
  // 1. Installs Manzouma-Word-Helper.exe into C:\Program Files\Manzouma Word Helper\ ({autopf}\Manzouma Word Helper)
  assert.match(iss, /DefaultDirName=\{autopf\}\\Manzouma Word Helper/);
  assert.match(iss, /OutputBaseFilename=MK-MedCore-Client-Setup/);
  assert.match(iss, /#define MyAppExeName "Manzouma-Word-Helper\.exe"/);
  assert.match(iss, /Source: "\.\.\\dist\\\{#MyAppExeName\}"; DestDir: "\{app\}"/);

  // 2. Automatically registers manzouma:// protocol in Windows Registry
  assert.match(iss, /Subkey: "Software\\Classes\\manzouma"/);
  assert.match(iss, /ValueName: "URL Protocol"/);
  assert.match(iss, /Subkey: "Software\\Classes\\manzouma\\shell\\open\\command"/);
  assert.match(iss, /wscript\.exe"" \/\/B \/\/Nologo ""\{app\}\\\{#MySilentLauncher\}"" ""%1""/);

  // 3. NO background service: no Startup registration is EVER created. The ONLY
  //    CurrentVersion\Run lines anywhere in the script are the upgrade-time
  //    deletions of the OBSOLETE 'ManzoumaWordHelper' startup value written by
  //    legacy builds — value-only (ValueType: none + deletevalue), HKLM and
  //    HKCU, never the Run key, never any other value, never carrying data.
  const runKeyLines = iss.split('\n').filter((line) => /CurrentVersion\\Run/.test(line));
  assert.ok(runKeyLines.length >= 2, 'the obsolete legacy Run value is removed on upgrades (HKLM and HKCU)');
  for (const line of runKeyLines) {
    assert.match(line, /Subkey: "Software\\Microsoft\\Windows\\CurrentVersion\\Run"/);
    assert.match(line, /ValueName: "ManzoumaWordHelper"/);
    assert.match(line, /ValueType: none/);
    assert.match(line, /Flags: deletevalue/);
    assert.doesNotMatch(line, /ValueData/);
    assert.doesNotMatch(line, /uninsdeletekey|uninsdeletevalue/i);
  }
  assert.doesNotMatch(iss, /ValueName: "ManzoumaWordHelper"; ValueData/);
  assert.doesNotMatch(iss, /nowait runhidden/);
  // The manzouma:// protocol command is what launches the helper on demand.
  assert.match(iss, /wscript\.exe"" \/\/B \/\/Nologo ""\{app\}\\\{#MySilentLauncher\}"" ""%1""/);

  // 4. Official Control Panel & Start Menu Uninstaller
  assert.match(iss, /Uninstallable=yes/);
  assert.match(iss, /UninstallDisplayName=/);
  assert.match(iss, /\[UninstallRun\]/);
  assert.match(iss, /\{uninstallexe\}/);
});

test('Inno Setup (setup.iss) round-4 contract: unsynchronized DOCX survive inherited legacy uninstall records during upgrades and uninstall', () => {
  const iss = fs.readFileSync(path.join(ROOT_DIR, 'desktop-listener', 'installer', 'setup.iss'), 'utf8');
  // The sessions tree is defensively COPIED (never moved/renamed/deleted) into
  // timestamped sibling folders next to sessions\ — destinations no
  // sessions-scoped uninstall rule (current or inherited legacy) can reach.
  assert.match(iss, /CurInstallStepChanged/, 'upgrade step mirrors sessions away from inherited uninstall records');
  // Uninstall is ABORT-SAFE: InitializeUninstall (invoked by Inno BEFORE any
  // uninstall step) performs the required sessions backup and returns False —
  // aborting the whole uninstall — when any required copy fails.
  // Install/upgrade is ABORT-SAFE too: InitializeSetup (invoked by Inno before
  // the wizard touches anything — i.e. before the previous version's
  // uninstaller can run its inherited legacy records) performs the required
  // sessions backup and returns False — aborting the whole install — when any
  // required copy fails.
  assert.match(iss, /function InitializeSetup\(\): Boolean/, 'InitializeSetup guards the install before any destructive step');
  const initSetup = iss.slice(iss.indexOf('function InitializeSetup'), iss.indexOf('function InitializeUninstall'));
  assert.match(initSetup, /Result := BackupSessionsTree\('on-upgrade'\)/, 'install outcome derives from the required backup');
  assert.match(initSetup, /if not Result then/, 'a failed required backup aborts the install before anything is touched');
  assert.match(iss, /function InitializeUninstall\(\): Boolean/, 'InitializeUninstall guards the uninstall before any destructive step');
  const initUninstall = iss.slice(iss.indexOf('function InitializeUninstall'), iss.indexOf('procedure CurInstallStepChanged'));
  assert.match(initUninstall, /Result := BackupSessionsTree\('on-uninstall'\)/, 'uninstall outcome derives from the required backup');
  assert.match(initUninstall, /if not Result then/, 'a failed required backup aborts the uninstall before any removal runs');
  assert.match(iss, /preserved-/);
  assert.match(iss, /FileCopy/, 'originals are copied, not moved');
  const code = iss.slice(iss.indexOf('[Code]'));
  // Strip Pascal single-line comments before scanning so prose mentioning
  // deletes/licenses cannot trip the checks:
  const codeNoComments = code.split('\n').filter((line) => !/^\s*\/\//.test(line)).join('\n');
  // Timestamped backup root uses only supported Inno functions:
  assert.match(codeNoComments, /GetDateTimeString\('yyyymmdd-hhnnss', #0, #0\)/, 'current timestamp via supported GetDateTimeString');
  assert.doesNotMatch(codeNoComments, /FormatDateTime|Now\b/, 'unsupported FormatDateTime/Now must not appear');
  // Copy failures are counted and abort a required uninstall backup:
  assert.match(codeNoComments, /Failed := Failed \+ 1/, 'backup failures are counted, never silently swallowed');
  // Preservation covers EVERY Windows user profile, not only the (elevated)
  // account running the installer: each clinician's own %LOCALAPPDATA%\
  // ManzoumaWordHelper\sessions is discovered from ProfileList, and a profile
  // list that cannot be enumerated refuses to proceed at all.
  assert.match(codeNoComments, /RegGetSubkeyNames\(HKLM, 'SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\ProfileList'/, 'every registered Windows user profile is enumerated');
  assert.match(codeNoComments, /AppData\\Local\\ManzoumaWordHelper\\sessions/, 'each profile\'s own sessions tree is preserved');
  assert.match(codeNoComments, /if not CollectSessionsRoots\(Roots\) then/, 'an unenumerable profile list aborts instead of proceeding blindly');
  // The rescue code must never delete or rename anything:
  assert.doesNotMatch(codeNoComments, /DeleteFile|DelTree|RenameFile|RemoveDir\s*\(\s*SessionsRoot/i, 'the backup must never delete or move session files');
  // Settings and licensing never enter the sessions tree and are never touched:
  assert.doesNotMatch(codeNoComments, /license|licens/i, 'no licensing artifact is read, copied or written by the backup');
  // [UninstallDelete] remains free of any effective deletion at all:
  const section = /\[UninstallDelete\]([\s\S]*?)(?=\n\[|$)/i.exec(iss)[1];
  const effective = section.split('\n').filter((line) => !/^\s*;/.test(line)).join('\n');
  assert.equal(effective.trim(), '', '[UninstallDelete] must stay empty (comments only)');
});

test('Adaptive facility_mode: Word Helper available in all five modes, PACS stays imaging-only, Admin toggle & browser-only radiology mode still work', { timeout: 60000 }, async (t) => {
  const devKeys = makeEd25519KeyPair();
  const env = await startTestServer(t, {
    RIS_LICENSE_PUBLIC_KEY: devKeys.publicKey
  });
  const base = env.base;

  const adminCookie = await env.login('admin', 'testadmin');
  const docUserRes = await env.call('/api/users', {
    cookie: adminCookie,
    method: 'POST',
    expected: 201,
    body: { username: 'doc_mode', full_name: 'د. أحمد طارق', role: 'doctor', password: 'testpass' }
  });
  const docUserId = (docUserRes.data.user || docUserRes.data).id;
  const doctorCookie = await env.login('doc_mode', 'testpass');
  const hwId = (await env.call('/api/license/status', { cookie: adminCookie })).data.hardware_id;

  async function activateMode(facilityMode) {
    const key = licensing.signLicensePayload({
      facility_name: `Test ${facilityMode}`,
      facility_mode: facilityMode,
      hardware_id: hwId,
      plan_type: 'lifetime',
      expires_at: null
    }, devKeys.privateKey);
    await env.call('/api/license/activate', {
      cookie: adminCookie,
      method: 'POST',
      body: { license_key: key }
    });
  }

  async function createCase(modality, studyName) {
    const res = await env.call('/api/studies', {
      cookie: adminCookie,
      method: 'POST',
      expected: 201,
      body: {
        full_name: `مريض ${modality}`,
        age: 36,
        gender: 'ذكر',
        phone: '01012345678',
        modality,
        study_name: studyName,
        performing_provider_id: docUserId,
        price: 300,
        paid_amount: 300
      }
    });
    return res.data.study || res.data;
  }

  // 1. LAB, CLINIC, and PHYSIO modes: zero Word Helper buttons/modals & zero PACS buttons/links
  for (const [mode, mod, exam] of [
    ['lab', 'LAB', 'CBC Complete Blood Count'],
    ['clinic', 'CLINIC', 'كشف باطنة عامة'],
    ['physio', 'PHYSIO', 'جلسة تأهيل ركبة']
  ]) {
    await activateMode(mode);
    const study = await createCase(mod, exam);

    // enable_word_helper is offered in EVERY facility mode now: the helper
    // adapts to the license instead of being hidden outside radiology.
    const settingsJson = (await env.call('/api/settings', { cookie: adminCookie })).data;
    assert.equal(
      settingsJson.available_feature_toggles.some((item) => item.key === 'enable_word_helper'),
      true,
      `enable_word_helper exposed in Admin toggle catalog in ${mode} mode`
    );

    const dom = mountDoctorDom(base, doctorCookie);
    try {
      await waitForCondition(() => Boolean(dom.window.document.querySelector(`[data-study-id="${study.id}"]`)));
      dom.window.document.querySelector(`[data-study-id="${study.id}"]`).click();

      // Word workflow chooser now appears for every specialty (Word is the
      // primary document environment across all five facility modes).
      assert.ok(dom.window.document.getElementById('risWorkflowDialog'), `Word chooser shown in ${mode}`);
      dom.window.document.querySelector('#risWorkflowDialog [data-editor="system"]').click();
      // Header Word Helper + System Editor fallback are visible; PACS stays
      // imaging-only (radiology capability), never a lab/clinic/physio action.
      assert.equal(dom.window.document.getElementById('writeReportWordBtn').classList.contains('hidden'), false, `Word button visible in ${mode}`);
      assert.equal(dom.window.document.getElementById('openSystemEditorBtn').classList.contains('hidden'), false, `Switcher visible in ${mode}`);
      assert.equal(dom.window.document.getElementById('viewPacsImagesBtn').classList.contains('hidden'), true, `PACS button hidden in ${mode}`);

      // Reception DICOM Worklist export links are also hidden in lab/clinic/physio
      const indexHtml = fs.readFileSync(path.join(ROOT_DIR, 'public/index.html'), 'utf8');
      const indexDom = new JSDOM(indexHtml, { url: `${base}/index.html`, runScripts: 'outside-only' });
      indexDom.window.eval(fs.readFileSync(path.join(ROOT_DIR, 'public/facility-mode.js'), 'utf8'));
      indexDom.window.RISFacilityMode.applyReceptionModeUI(indexDom.window.document, { facility_mode: mode, license_active: true });
      const dicomLinks = Array.from(indexDom.window.document.querySelectorAll('a[href*="/api/dicom/worklist-export"]'));
      assert.ok(dicomLinks.length > 0);
      for (const link of dicomLinks) {
        assert.equal(link.classList.contains('hidden'), true, `DICOM MWL export link hidden in ${mode}`);
      }
      indexDom.window.close();
    } finally {
      await dom.close();
    }
  }

  // 2. RADIOLOGY mode: Word Helper & PACS shown by default, AND Admin can disable Word Helper (browser-only preference)
  await activateMode('radiology');
  const radStudy = await createCase('CT', 'CT Brain Plain');

  const radSettings = (await env.call('/api/settings', { cookie: adminCookie })).data;
  assert.equal(
    radSettings.available_feature_toggles.some((item) => item.key === 'enable_word_helper'),
    true,
    'enable_word_helper exposed in Admin settings for radiology mode'
  );
  assert.equal(radSettings.feature_toggles.enable_word_helper, true);

  // Default radiology: Word Helper & PACS visible
  const radDomEnabled = mountDoctorDom(base, doctorCookie);
  try {
    await waitForCondition(() => Boolean(radDomEnabled.window.document.querySelector(`[data-study-id="${radStudy.id}"]`)));
    radDomEnabled.window.document.querySelector(`[data-study-id="${radStudy.id}"]`).click();
    assert.ok(radDomEnabled.window.document.getElementById('risWorkflowDialog'), 'Word chooser shown when enable_word_helper=true');
    radDomEnabled.window.document.querySelector('[data-editor="system"]').click();
    assert.equal(radDomEnabled.window.document.getElementById('writeReportWordBtn').classList.contains('hidden'), false);
    assert.equal(radDomEnabled.window.document.getElementById('viewPacsImagesBtn').classList.contains('hidden'), false);
  } finally {
    await radDomEnabled.close();
  }

  // Admin disables enable_word_helper -> Word Helper button & modal disappear while PACS stays visible!
  const disableRes = await env.call('/api/admin/feature-toggles', {
    cookie: adminCookie,
    method: 'PUT',
    body: { feature_toggles: { enable_word_helper: false } }
  });
  assert.equal(disableRes.data.feature_toggles.enable_word_helper, false);

  const radDomBrowserOnly = mountDoctorDom(base, doctorCookie);
  try {
    await waitForCondition(() => Boolean(radDomBrowserOnly.window.document.querySelector(`[data-study-id="${radStudy.id}"]`)));
    radDomBrowserOnly.window.document.querySelector(`[data-study-id="${radStudy.id}"]`).click();

    assert.equal(radDomBrowserOnly.window.document.getElementById('risWorkflowDialog'), null, 'Word chooser skipped when Admin disables Word Helper');
    assert.equal(radDomBrowserOnly.window.document.getElementById('writeReportWordBtn').classList.contains('hidden'), true, 'Word Helper button hidden when disabled by Admin');
    assert.equal(radDomBrowserOnly.window.document.getElementById('openSystemEditorBtn').classList.contains('hidden'), true, 'Redundant switcher hidden in browser-only mode');
    assert.equal(radDomBrowserOnly.window.document.getElementById('viewPacsImagesBtn').classList.contains('hidden'), false, 'PACS View Images remains visible in radiology mode');
  } finally {
    await radDomBrowserOnly.close();
  }

  // 3. POLYCLINIC mode (with enable_word_helper re-enabled): shown for radiology study, hidden for lab/clinic/physio studies
  await activateMode('polyclinic');
  await env.call('/api/admin/feature-toggles', {
    cookie: adminCookie,
    method: 'PUT',
    body: { feature_toggles: { enable_word_helper: true } }
  });
  const polyMri = await createCase('MRI', 'MRI Cervical Spine');
  const polyLab = await createCase('LAB', 'HbA1c');

  const polyDom = mountDoctorDom(base, doctorCookie);
  try {
    await waitForCondition(() => Boolean(polyDom.window.document.querySelector(`[data-study-id="${polyMri.id}"]`)));
    // Selecting Lab case inside Polyclinic now shows the Word chooser too
    // (Word documents are primary for every specialty); PACS stays
    // radiology-only.
    polyDom.window.document.querySelector(`[data-study-id="${polyLab.id}"]`).click();
    assert.ok(polyDom.window.document.getElementById('risWorkflowDialog'), 'Word chooser shown for lab case in polyclinic');
    polyDom.window.document.querySelector('#risWorkflowDialog [data-editor="system"]').click();
    assert.equal(polyDom.window.document.getElementById('writeReportWordBtn').classList.contains('hidden'), false, 'Word button visible for lab case in polyclinic');
    assert.equal(polyDom.window.document.getElementById('viewPacsImagesBtn').classList.contains('hidden'), true, 'PACS hidden for lab case in polyclinic');

    // Selecting MRI case inside Polyclinic shows Word & PACS
    polyDom.window.document.querySelector(`[data-study-id="${polyMri.id}"]`).click();
    assert.ok(polyDom.window.document.getElementById('risWorkflowDialog'));
    polyDom.window.document.querySelector('[data-editor="system"]').click();
    assert.equal(polyDom.window.document.getElementById('writeReportWordBtn').classList.contains('hidden'), false);
    assert.equal(polyDom.window.document.getElementById('viewPacsImagesBtn').classList.contains('hidden'), false);
  } finally {
    await polyDom.close();
  }
});

test('Ctrl+V clipboard image paste uploads into the active study workspace', { timeout: 60000 }, async (t) => {
  const env = await startTestServer(t);
  const admin = await env.login('admin', 'testadmin');
  const created = (await env.call('/api/studies', {
    cookie: admin,
    method: 'POST',
    expected: 201,
    body: { full_name: 'مريض اللصق', age: 40, gender: 'ذكر', modality: 'CT', study_name: 'CT Paste Test', price: 0, paid_amount: 0 }
  })).data;
  const study = created.study || created;

  const dom = mountDoctorDom(env.base, admin);
  try {
    await waitForCondition(() => Boolean(dom.window.document.querySelector(`[data-study-id="${study.id}"]`)));
    dom.window.document.querySelector(`[data-study-id="${study.id}"]`).click();

    // Replace the real uploader with a spy: this test owns the PASTE → upload
    // wiring (the upload endpoint itself is covered by the upload API tests).
    const uploads = [];
    const origUpload = dom.window.RIS.uploadStudyImagesWithProgress;
    dom.window.RIS.uploadStudyImagesWithProgress = async (studyId, fileList, onProgress) => {
      uploads.push({ studyId, files: Array.from(fileList || []) });
      if (typeof onProgress === 'function') onProgress(50);
      return { images: [], documents: [], uploaded: [] };
    };

    const pngBytes = Uint8Array.from(
      atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='),
      (c) => c.charCodeAt(0)
    );
    const file = new dom.window.File([pngBytes], 'paste-screenshot.png', { type: 'image/png' });
    const pasteEvent = new dom.window.Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(pasteEvent, 'clipboardData', { value: { files: [file] } });
    dom.window.document.dispatchEvent(pasteEvent);

    await waitForCondition(() => uploads.length === 1, 4000);
    assert.equal(uploads[0].studyId, study.id, 'pasted file targets the ACTIVE study (no cross-patient attach)');
    assert.equal(uploads[0].files.length, 1);
    assert.equal(uploads[0].files[0].name, 'paste-screenshot.png');
    await waitForCondition(
      () => !dom.window.document.getElementById('docUploadProgressWrap').classList.contains('hidden'),
      2000,
      20
    );

    // A text-only paste (no files) must never trigger an upload.
    const textPaste = new dom.window.Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(textPaste, 'clipboardData', { value: { files: [], getData: () => 'plain text' } });
    dom.window.document.dispatchEvent(textPaste);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(uploads.length, 1, 'text-only paste never uploads');

    dom.window.RIS.uploadStudyImagesWithProgress = origUpload;
  } finally {
    await dom.close();
  }
});
