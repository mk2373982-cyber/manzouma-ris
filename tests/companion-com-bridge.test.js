'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { JSDOM } = require('jsdom');
const { makeDocx } = require('../report-documents');
const {
  startLocalComBridge,
  DEFAULT_SIDEBAR_WIDTH,
  DEFAULT_BRIDGE_PORT
} = require('../desktop-listener/com-bridge');
const {
  buildCompanionWindowUrl,
  runWordListenerSession,
  uploadStudyDocx
} = require('../desktop-listener/listener');
const { startTestServer } = require('./helpers/server');
const fetch = require('./helpers/fetch');

function waitForCondition(predicate, timeoutMs = 4000, intervalMs = 25) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    function check() {
      try {
        if (predicate()) {
          resolve();
          return;
        }
      } catch (err) {
        if (Date.now() >= deadline) {
          reject(err);
          return;
        }
      }
      if (Date.now() >= deadline) {
        reject(new Error('Timed out waiting for condition'));
        return;
      }
      setTimeout(check, intervalMs);
    }
    check();
  });
}

function createSimulatedWord2016ComDriver(docxFilePath, initialState = {}) {
  const docState = {
    text: initialState.text || 'Clinical Findings:\n',
    selectedText: initialState.selectedText || '',
    isOpen: initialState.isOpen !== false,
    saveCount: 0,
    closeCount: 0,
    insertHistory: []
  };

  async function flushDocxToDisk() {
    const escapedLines = docState.text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => `<p>${line.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</p>`)
      .join('');
    const bytes = await makeDocx(
      initialState.study || { id: 1, full_name: 'Test Patient', modality: 'CT', study_name: 'CT Scan' },
      { print_mode: 'preprinted_paper' },
      escapedLines || '<p>Empty Draft</p>',
      ''
    );
    fs.writeFileSync(docxFilePath, bytes);
  }

  return {
    docState,
    flushDocxToDisk,
    driver: {
      async insertText({ text = '', replaceAll = false } = {}) {
        if (!docState.isOpen) {
          throw new Error('لا يوجد مستند Word مفتوح حالياً.');
        }
        docState.insertHistory.push({ text, replaceAll });
        if (replaceAll) {
          docState.text = String(text || '');
        } else {
          docState.text += String(text || '');
        }
        return { ok: true, length: String(text || '').length };
      },
      async getDocumentText() {
        if (!docState.isOpen) {
          throw new Error('لا يوجد مستند Word مفتوح حالياً.');
        }
        return {
          ok: true,
          text: docState.text,
          selectedText: docState.selectedText,
          saved: docState.saveCount > 0
        };
      },
      async expandCodes(snippets) {
        if (!docState.isOpen) {
          throw new Error('لا يوجد مستند Word مفتوح حالياً.');
        }
        let replacedCount = 0;
        for (const sn of snippets || []) {
          if (sn && sn.code && docState.text.includes(sn.code)) {
            docState.text = docState.text.split(sn.code).join(sn.text);
            replacedCount += 1;
          }
        }
        return { ok: true, replacedCount };
      },
      async saveAndClose({ close = true } = {}) {
        if (!docState.isOpen) {
          return { ok: true, saved: false, closed: true, alreadyClosed: true };
        }
        docState.saveCount += 1;
        await flushDocxToDisk();
        if (close) {
          docState.isOpen = false;
          docState.closeCount += 1;
        }
        return { ok: true, saved: true, closed: Boolean(close), alreadyClosed: false };
      }
    }
  };
}

test('Local COM Bridge HTTP Server: strict CORS + Private Network Access, /insert-text, /document-text, /expand-codes, /save-and-close, and port fallback', async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'manzouma-com-test-'));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  const docxPath = path.join(tempDir, 'study-report.docx');
  const sim = createSimulatedWord2016ComDriver(docxPath, {
    text: 'CT Chest:\n#nl\n',
    selectedText: 'Normal bilateral lung parenchyma.'
  });

  const syncedPayloads = [];
  let finalClosedTriggered = 0;

  // Occupy an ephemeral port to verify automatic port fallback when preferred port is busy
  const blocker = http.createServer();
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  const occupiedPort = blocker.address().port;
  t.after(() => blocker.close());

  const bridge = await startLocalComBridge({
    port: occupiedPort, // forces fallback to free loopback port!
    serverOrigin: 'http://192.168.1.50:3000',
    caseId: 77,
    docxPath,
    comDriver: sim.driver,
    onSaveAndClose: async ({ close, status, signatureName }) => {
      syncedPayloads.push({ status, signatureName, close, diskSize: fs.statSync(docxPath).size });
      if (close) finalClosedTriggered += 1;
      return {
        syncResult: {
          study: { id: 77, report_stage: status, status: status === 'final' ? 'completed' : 'in_progress' }
        }
      };
    }
  });
  t.after(async () => { await bridge.close(); });

  assert.notEqual(bridge.port, occupiedPort, 'Bridge automatically falls back when preferred port is busy');
  assert.equal(DEFAULT_SIDEBAR_WIDTH, 350, 'Companion window width is fixed at 350px');
  assert.equal(DEFAULT_BRIDGE_PORT, 54321, 'Default COM bridge port is 54321');

  // 1. CORS preflight from LAN RIS server origin succeeds with Private Network Access header
  const preflightOk = await globalThis.fetch(`${bridge.url}/insert-text`, {
    method: 'OPTIONS',
    headers: {
      Origin: 'http://192.168.1.50:3000',
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Private-Network': 'true'
    }
  });
  assert.equal(preflightOk.status, 204);
  assert.equal(preflightOk.headers.get('access-control-allow-origin'), 'http://192.168.1.50:3000');
  assert.equal(preflightOk.headers.get('access-control-allow-private-network'), 'true');

  // 2. Foreign untrusted website origin is strictly blocked (403)
  const foreignAttempt = await globalThis.fetch(`${bridge.url}/document-text`, {
    headers: { Origin: 'https://evil.example.com' }
  });
  assert.equal(foreignAttempt.status, 403);

  // 3. POST /insert-text inserts Arabic & English findings at cursor
  const insRes = await globalThis.fetch(`${bridge.url}/insert-text`, {
    method: 'POST',
    headers: {
      Origin: 'http://192.168.1.50:3000',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ text: 'الكبد والطحال بحجم طبيعي.\nIMPRESSION: Normal chest CT.\n' })
  });
  assert.equal(insRes.status, 200);
  const insJson = await insRes.json();
  assert.equal(insJson.ok, true);

  // 4. POST /expand-codes expands #nl inside Word document
  const expRes = await globalThis.fetch(`${bridge.url}/expand-codes`, {
    method: 'POST',
    headers: {
      Origin: 'http://192.168.1.50:3000',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      snippets: [{ code: '#nl', text: 'Normal liver size and homogeneous parenchymal attenuation.' }]
    })
  });
  const expJson = await expRes.json();
  assert.equal(expJson.replacedCount, 1);

  // 5. GET /document-text returns updated text + active selection
  const docRes = await globalThis.fetch(`${bridge.url}/document-text`, {
    headers: { Origin: 'http://192.168.1.50:3000' }
  });
  assert.equal(docRes.status, 200);
  const docJson = await docRes.json();
  assert.match(docJson.text, /Normal liver size and homogeneous parenchymal attenuation/);
  assert.match(docJson.text, /الكبد والطحال بحجم طبيعي/);
  assert.equal(docJson.selectedText, 'Normal bilateral lung parenchyma.');

  // 6. POST /save-and-close with close: false (Draft save keeps Word open)
  const draftRes = await globalThis.fetch(`${bridge.url}/save-and-close`, {
    method: 'POST',
    headers: {
      Origin: 'http://192.168.1.50:3000',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ status: 'draft', close: false })
  });
  const draftJson = await draftRes.json();
  assert.equal(draftJson.ok, true);
  assert.equal(draftJson.closed, false);
  assert.equal(sim.docState.isOpen, true);
  assert.equal(syncedPayloads.length, 1);
  assert.equal(syncedPayloads[0].status, 'draft');
  assert.equal(finalClosedTriggered, 0);

  // 7. POST /save-and-close with close: true (Final save closes Word & fires companion teardown)
  const finalRes = await globalThis.fetch(`${bridge.url}/save-and-close`, {
    method: 'POST',
    headers: {
      Origin: 'http://192.168.1.50:3000',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ status: 'final', close: true, signature_name: 'Dr. Tarek Radiology' })
  });
  const finalJson = await finalRes.json();
  assert.equal(finalJson.ok, true);
  assert.equal(finalJson.closed, true);
  assert.equal(sim.docState.isOpen, false);
  assert.equal(syncedPayloads.length, 2);
  assert.equal(syncedPayloads[1].status, 'final');
  assert.equal(syncedPayloads[1].signatureName, 'Dr. Tarek Radiology');
  assert.equal(finalClosedTriggered, 1);
});

test('Auto-Docking & Lifecycle Management (listener.js) + Hybrid Mode UI (taskpane.js without Office.js): docks Companion (350px left) + Word (right), inserts snippets, checks Clinical Guard, and auto-closes Companion on manual Word exit OR Final action', { timeout: 60000 }, async (t) => {
  const { base, call, login } = await startTestServer(t, { RIS_SOFFICE_PATH: '/nonexistent/soffice' });
  const admin = await login('admin', 'testadmin');

  await call('/api/users', {
    cookie: admin,
    method: 'POST',
    expected: 201,
    body: {
      username: 'dr_classic2016',
      password: 'Password123!',
      full_name: 'د. محمود فوزي',
      role: 'doctor'
    }
  });
  const doctor = await login('dr_classic2016', 'Password123!');

  const studyA = (await call('/api/studies', {
    cookie: admin,
    method: 'POST',
    expected: 201,
    body: {
      full_name: 'طارق عبد الرحمن',
      age: 51,
      gender: 'Male',
      phone: '01012345678',
      modality: 'CT',
      study_name: 'CT Abdomen & Pelvis',
      price: 450,
      paid_amount: 450,
      clinical_notes: 'Right flank pain'
    }
  })).data;
  const studyAId = studyA.id;

  const studyB = (await call('/api/studies', {
    cookie: admin,
    method: 'POST',
    expected: 201,
    body: {
      full_name: 'طارق عبد الرحمن',
      age: 51,
      gender: 'Male',
      phone: '01012345678',
      modality: 'MRI',
      study_name: 'MRI Lumbar Spine',
      price: 750,
      paid_amount: 750,
      clinical_notes: 'Low back pain'
    }
  })).data;
  const studyBId = studyB.id;

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'manzouma-dock-lifecycle-'));
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

  // Verify Companion URL builder
  const sampleUrl = buildCompanionWindowUrl({
    serverOrigin: 'http://192.168.1.50:3000',
    caseId: studyAId,
    token: 'tok-abc',
    bridgePort: 54321
  });
  assert.equal(
    sampleUrl,
    `http://192.168.1.50:3000/word-addin/index.html?studyId=${studyAId}&token=tok-abc&server=${encodeURIComponent('http://192.168.1.50:3000')}&bridgePort=54321`
  );

  // ── Scenario A: Doctor edits in Word 2016 and closes Word manually -> Companion Window auto-closes & draft uploads
  const launchA = (await call(`/api/studies/${studyAId}/word-launch-token`, {
    cookie: doctor,
    method: 'POST',
    expected: 201,
    body: { mode: 'draft' }
  })).data;

  let companionAClosed = false;
  let launchedCompanionUrlA = '';
  let dockCallArgsA = null;
  let resolveEditorA;
  const editorAPromise = new Promise((resolve) => { resolveEditorA = resolve; });

  const protocolUrlA = `manzouma://open?caseId=${studyAId}&token=${launchA.token}&server=${encodeURIComponent(base)}&mode=draft`;
  const sessionAPromise = runWordListenerSession(protocolUrlA, {
    fetchImpl: fetch,
    tempDir: tempRoot,
    bridgePort: 0,
    debounceMs: 40,
    lockPollMs: 40,
    logger: { log() {}, error() {} },
    comDriverFactory: (docxFilePath) => createSimulatedWord2016ComDriver(docxFilePath, { study: studyA }).driver,
    launchCompanion: async ({ companionUrl }) => {
      launchedCompanionUrlA = companionUrl;
      return {
        pid: 41001,
        close: async () => { companionAClosed = true; }
      };
    },
    dockWindows: async (opts) => {
      dockCallArgsA = opts;
      return {
        docked: true,
        companionWidth: DEFAULT_SIDEBAR_WIDTH,
        wordWidth: 1920 - DEFAULT_SIDEBAR_WIDTH,
        height: 1040
      };
    },
    launchEditor: (docxFilePath) => ({
      waitForExit: async () => {
        await editorAPromise;
        // Simulate doctor saving in Word 2016 and closing Word manually
        const editedBytes = await makeDocx(
          studyA,
          { print_mode: 'preprinted_paper' },
          '<p>CT Abdomen: No renal calculi or hydronephrosis.</p><p>IMPRESSION: Unremarkable non-contrast CT abdomen.</p>',
          ''
        );
        fs.writeFileSync(docxFilePath, editedBytes);
      }
    })
  });

  await waitForCondition(() => Boolean(launchedCompanionUrlA) && Boolean(dockCallArgsA));
  resolveEditorA();
  const sessionAResult = await sessionAPromise;

  assert.match(launchedCompanionUrlA, /\/word-addin\/index\.html\?/);
  assert.match(launchedCompanionUrlA, /bridgePort=\d+/);
  assert.equal(dockCallArgsA.companionPid, 41001);
  assert.equal(dockCallArgsA.sidebarWidth, 350);
  assert.equal(companionAClosed, true, 'Companion window automatically closed as soon as Word closed manually');
  assert.equal(sessionAResult.sessionModified, true);
  assert.equal(sessionAResult.finalized, false);
  assert.ok(sessionAResult.syncCount >= 1);

  const checkStudyA = (await call(`/api/studies/${studyAId}`, { cookie: doctor, expected: 200 })).data;
  assert.equal(checkStudyA.status, 'in_progress');
  assert.equal(checkStudyA.report_stage, 'draft');

  // ── Scenario B: Doctor uses Hybrid Companion Window UI + Local COM Bridge to insert snippets, save templates, trigger Clinical Guard, and click Final!
  const launchB = (await call(`/api/studies/${studyBId}/word-launch-token`, {
    cookie: doctor,
    method: 'POST',
    expected: 201,
    body: { mode: 'ask' }
  })).data;

  let simWordB = null;
  let companionBClosedByListener = false;
  let windowCloseCalledInUi = false;
  let resolveWordProcessExit;
  const wordProcessPromise = new Promise((resolve) => {
    resolveWordProcessExit = resolve;
  });

  // Load actual public/word-addin/index.html + clinical-guard.js + snippets.js + taskpane.js in JSDOM WITHOUT Office.js!
  const rootDir = path.resolve(__dirname, '..');
  const htmlSource = fs.readFileSync(path.join(rootDir, 'public/word-addin/index.html'), 'utf8');
  const guardScript = fs.readFileSync(path.join(rootDir, 'public/word-addin/clinical-guard.js'), 'utf8');
  const snippetsScript = fs.readFileSync(path.join(rootDir, 'public/word-addin/snippets.js'), 'utf8');
  const taskpaneScript = fs.readFileSync(path.join(rootDir, 'public/word-addin/taskpane.js'), 'utf8');

  let domB = null;

  const protocolUrlB = `manzouma://open?caseId=${studyBId}&token=${launchB.token}&server=${encodeURIComponent(base)}&mode=ask`;
  const sessionBPromise = runWordListenerSession(protocolUrlB, {
    fetchImpl: fetch,
    tempDir: tempRoot,
    bridgePort: 0,
    debounceMs: 40,
    lockPollMs: 40,
    logger: { log() {}, error() {} },
    comDriverFactory: (docxFilePath) => {
      simWordB = createSimulatedWord2016ComDriver(docxFilePath, {
        study: studyB,
        text: 'MRI Lumbar Spine:\n',
        selectedText: 'Normal alignment and vertebral body heights of L1-S1.\nIMPRESSION: Normal lumbar spine MRI.'
      });
      const origSaveAndClose = simWordB.driver.saveAndClose;
      simWordB.driver.saveAndClose = async (opts) => {
        const out = await origSaveAndClose(opts);
        if (out.closed) {
          resolveWordProcessExit();
        }
        return out;
      };
      return simWordB.driver;
    },
    launchCompanion: async ({ companionUrl }) => {
      // Boot the real Companion UI inside JSDOM with NO Office.js / NO Word.run globals!
      domB = new JSDOM(htmlSource, {
        url: companionUrl,
        runScripts: 'outside-only',
        pretendToBeVisual: true
      });
      // Route fetch calls from JSDOM to both RIS test server and 127.0.0.1:<bridgePort>
      domB.window.fetch = (reqUrl, opts) => globalThis.fetch(reqUrl, opts);
      domB.window.close = () => { windowCloseCalledInUi = true; };

      // Ensure NO Office.js or Word.run exists on window (pure classic Word 2016 environment!)
      assert.equal(typeof domB.window.Office, 'undefined');
      assert.equal(typeof domB.window.Word, 'undefined');

      domB.window.eval(guardScript);
      domB.window.eval(snippetsScript);
      domB.window.eval(taskpaneScript);

      return {
        pid: 42002,
        close: async () => {
          companionBClosedByListener = true;
        }
      };
    },
    dockWindows: async () => ({ docked: true }),
    launchEditor: () => ({
      waitForExit: async () => {
        await wordProcessPromise;
      }
    })
  });

  try {
    // Wait for Companion Window UI to finish loading study context via RIS API
    await waitForCondition(() => (
      domB &&
      domB.window.document.getElementById('patientNameLabel')?.textContent?.includes('طارق عبد الرحمن')
    ));

    const doc = domB.window.document;
    assert.match(doc.getElementById('syncStatusText').textContent, /Word 2016\+/);

    // 1. Insert a medical snippet (#nl) from Companion Window -> goes via POST http://127.0.0.1:<bridgePort>/insert-text into Word 2016!
    const nlSnippetBtn = doc.querySelector('[data-snippet-code="#nl"]');
    assert.ok(nlSnippetBtn, '#nl snippet button rendered');
    nlSnippetBtn.click();
    await waitForCondition(() => simWordB.docState.text.includes('Liver is normal in size'));

    // 2. Save selected text in Word 2016 as a Personal Template -> reads selection via GET http://127.0.0.1:<bridgePort>/document-text!
    doc.getElementById('newTemplateTitleInput').value = 'Lumbar Normal 2016';
    doc.getElementById('saveSelectionTemplateBtn').click();
    await waitForCondition(() => doc.getElementById('personalTemplatesCount').textContent === '1');

    // 3. Click Draft in Companion Window -> calls POST /save-and-close { status: 'draft', close: false }, keeps Word open!
    doc.getElementById('btnActionDraft').click();
    await waitForCondition(() => doc.getElementById('reportStageBadge').textContent.includes('Draft'));
    assert.equal(simWordB.docState.isOpen, true, 'Word 2016 stays open after Draft save');

    // 4. Test Smart Clinical Guard over COM Bridge: inject gender-mismatch text (male patient + uterus & missing conclusion)
    simWordB.docState.text = 'Pelvic scan shows anteverted uterus and normal ovaries.';
    doc.getElementById('doctorSignatureInput').value = 'د. محمود فوزي';
    doc.getElementById('btnActionFinal').click();

    await waitForCondition(() => doc.getElementById('clinicalGuardModal').hidden === false);
    assert.match(doc.getElementById('guardIssuesList').textContent, /تناقض جنس المريض/);
    assert.match(doc.getElementById('guardIssuesList').textContent, /غياب خانة الـ Conclusion/);
    assert.equal(simWordB.docState.isOpen, true, 'Clinical Guard blocked premature Final & kept Word open');
    doc.getElementById('guardBackToEditBtn').click();

    // 5. Fix report text inside Word 2016 and click Final -> saves & closes Word 2016, uploads Final DOCX, generates signed PDF, and closes Companion Window!
    simWordB.docState.text = 'MRI Lumbar Spine: Intact intervertebral discs and normal conus medullaris.\nIMPRESSION: Unremarkable MRI of the lumbar spine.';
    doc.getElementById('btnActionFinal').click();

    const sessionBResult = await sessionBPromise;
    assert.equal(sessionBResult.finalized, true);
    assert.equal(simWordB.docState.isOpen, false, 'Word 2016 document closed programmatically via COM');
    assert.equal(companionBClosedByListener, true, 'Listener closed Companion Window automatically after Final');

    await waitForCondition(() => windowCloseCalledInUi === true, 2000).catch(() => {});

    const checkStudyB = (await call(`/api/studies/${studyBId}`, { cookie: doctor, expected: 200 })).data;
    assert.equal(checkStudyB.status, 'completed');
    assert.equal(checkStudyB.report_stage, 'final');
    assert.equal(checkStudyB.signed_by_name, 'د. محمود فوزي');
  } finally {
    resolveWordProcessExit();
    await sessionBPromise.catch(() => {});
    if (domB) domB.window.close();
  }

  // ── Verify Legacy Manual DOCX Download & Upload Fallback Routes Remain 100% Intact
  const studyFallback = (await call('/api/studies', {
    cookie: admin,
    method: 'POST',
    expected: 201,
    body: {
      full_name: 'مريض التحميل اليدوي الاحتياطي',
      modality: 'X-Ray',
      study_name: 'Chest PA',
      price: 200,
      paid_amount: 200
    }
  })).data;
  const fallbackStudyId = studyFallback.id;

  const manualDl = await fetch(`${base}/api/studies/${fallbackStudyId}/word-template`, {
    method: 'POST',
    headers: {
      cookie: doctor,
      origin: base,
      'content-type': 'application/json'
    },
    body: JSON.stringify({})
  });
  assert.equal(manualDl.status, 200);
  const manualBytes = Buffer.from(await manualDl.arrayBuffer());
  assert.equal(manualBytes.subarray(0, 2).toString('utf8'), 'PK');

  const manualFallbackDocx = await makeDocx(
    studyFallback,
    { print_mode: 'preprinted_paper' },
    '<p>Manual fallback upload report.</p><p>IMPRESSION: Clear lungs.</p>',
    ''
  );
  const fallbackForm = new FormData();
  fallbackForm.append('document', new Blob([manualFallbackDocx], {
    type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  }), 'fallback.docx');
  const manualImportRes = await fetch(`${base}/api/studies/${fallbackStudyId}/word-import`, {
    method: 'POST',
    headers: { cookie: doctor, origin: base },
    body: fallbackForm
  });
  assert.equal(manualImportRes.status, 200);

  const fbLaunch = (await call(`/api/studies/${fallbackStudyId}/word-launch-token`, {
    cookie: doctor,
    method: 'POST',
    expected: 201,
    body: { mode: 'draft' }
  })).data;

  const manualDocxUpload = await uploadStudyDocx({
    serverOrigin: base,
    caseId: fallbackStudyId,
    token: fbLaunch.token,
    docxBytes: manualFallbackDocx,
    status: 'draft',
    fetchImpl: fetch
  });
  assert.equal(manualDocxUpload.report_stage, 'draft');
});
