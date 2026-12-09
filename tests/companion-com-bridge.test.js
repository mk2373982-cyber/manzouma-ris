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
const { runPageScripts } = require('./helpers/page');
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
    printCount: 0,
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
      },
      async printDocument() {
        if (!docState.isOpen) {
          throw new Error('لا يوجد مستند Word مفتوح حالياً.');
        }
        docState.saveCount += 1;
        docState.printCount += 1;
        await flushDocxToDisk();
        return { ok: true, saved: true, printed: true };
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

  const BRIDGE_TEST_TOKEN = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

  const bridge = await startLocalComBridge({
    port: occupiedPort, // forces fallback to free loopback port!
    serverOrigin: 'http://192.168.1.50:3000',
    caseId: 77,
    docxPath,
    comDriver: sim.driver,
    bridgeToken: BRIDGE_TEST_TOKEN,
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
      'Content-Type': 'application/json',
      'X-Manzouma-Bridge-Token': BRIDGE_TEST_TOKEN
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
      'Content-Type': 'application/json',
      'X-Manzouma-Bridge-Token': BRIDGE_TEST_TOKEN
    },
    body: JSON.stringify({
      snippets: [{ code: '#nl', text: 'Normal liver size and homogeneous parenchymal attenuation.' }]
    })
  });
  const expJson = await expRes.json();
  assert.equal(expJson.replacedCount, 1);

  // 5. GET /document-text returns updated text + active selection
  const docRes = await globalThis.fetch(`${bridge.url}/document-text`, {
    headers: { Origin: 'http://192.168.1.50:3000', 'X-Manzouma-Bridge-Token': BRIDGE_TEST_TOKEN }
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
      'Content-Type': 'application/json',
      'X-Manzouma-Bridge-Token': BRIDGE_TEST_TOKEN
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
      'Content-Type': 'application/json',
      'X-Manzouma-Bridge-Token': BRIDGE_TEST_TOKEN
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
    bridgePort: 54321,
    bridgeToken: 'sess-token-0123456789abcdef'
  });
  assert.equal(
    sampleUrl,
    `http://192.168.1.50:3000/word-addin/index.html?studyId=${studyAId}&token=tok-abc&server=${encodeURIComponent('http://192.168.1.50:3000')}&bridgePort=54321&bridgeToken=sess-token-0123456789abcdef`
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
      // Node's fetch (newer undici) brand-checks signals strictly; give the
      // JSDOM window Node's own classes so the taskpane's AbortController
      // produces signals Node accepts (same pattern as word-drop.test.js).
      domB.window.AbortController = AbortController;
      domB.window.AbortSignal = AbortSignal;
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

test('Doctor UI Cleanup + Direct Word COM Printing (/print-document & DocumentBeforePrint): 2-path Doctor UI, direct PrintOut without browser print dialog, WhatsApp outbox queue, and zero duplicate uploads', { timeout: 60000 }, async (t) => {
  const { base, call, login } = await startTestServer(t, { RIS_SOFFICE_PATH: '/nonexistent/soffice' });
  const admin = await login('admin', 'testadmin');

  await call('/api/users', {
    cookie: admin,
    method: 'POST',
    expected: 201,
    body: {
      username: 'dr_print_flow',
      password: 'Password123!',
      full_name: 'د. خالد منصور',
      role: 'doctor'
    }
  });
  const doctor = await login('dr_print_flow', 'Password123!');

  const studyPrintBtn = (await call('/api/studies', {
    cookie: admin,
    method: 'POST',
    expected: 201,
    body: {
      full_name: 'أحمد سامي عبد الله',
      age: 44,
      gender: 'Male',
      phone: '201099887766',
      modality: 'CT',
      study_name: 'CT Chest',
      price: 500,
      paid_amount: 500
    }
  })).data;

  const studyCtrlP = (await call('/api/studies', {
    cookie: admin,
    method: 'POST',
    expected: 201,
    body: {
      full_name: 'سمر إبراهيم حسن',
      age: 37,
      gender: 'Female',
      phone: '201055443322',
      modality: 'US',
      study_name: 'Abdominal Ultrasound',
      price: 350,
      paid_amount: 350
    }
  })).data;

  // ── Part 1 Verification: Cleaned-up Doctor UI (doctor.html + doctor-workflow.js)
  const docHtml = fs.readFileSync(path.resolve(__dirname, '../public/doctor.html'), 'utf8');
  const docDom = new JSDOM(docHtml, {
    url: `${base}/doctor.html`,
    runScripts: 'outside-only',
    pretendToBeVisual: true
  });
  const dw = docDom.window;
  dw.FormData = FormData;
  dw.AbortController = AbortController;
  dw.AbortSignal = AbortSignal;
  dw.fetch = (url, opts = {}) => fetch(new URL(url, base), {
    ...opts,
    headers: { ...(opts.headers || {}), cookie: doctor, origin: base }
  });
  dw.EventSource = class { addEventListener() {} close() {} };

  try {
    runPageScripts(dw, docHtml);
    await waitForCondition(() => Boolean(dw.document.querySelector(`[data-study-id="${studyPrintBtn.id}"]`)));
    dw.document.querySelector(`[data-study-id="${studyPrintBtn.id}"]`).click();

    // Modal strictly shows ONLY two writing choices: الفتح في الوورد + محرر النظام
    const wordDirectChoice = dw.document.querySelector('[data-editor="word-direct"]');
    const systemChoice = dw.document.querySelector('[data-editor="system"]');
    assert.ok(wordDirectChoice, 'Primary choice الفتح في الوورد exists');
    assert.match(wordDirectChoice.textContent, /الفتح في الوورد/);
    assert.ok(systemChoice, 'Secondary choice محرر النظام exists');
    assert.match(systemChoice.textContent, /محرر النظام/);
    assert.equal(dw.document.querySelector('[data-editor="word"]'), null, 'Manual DOCX choice removed from modal');

    systemChoice.click();

    // Toolbar & header clutter removed; only clean writing buttons + عرض الصور remain
    assert.equal(dw.document.getElementById('templateWordBtn'), null);
    assert.equal(dw.document.getElementById('importDocxBtn'), null);
    assert.equal(dw.document.getElementById('toolbarDirectWordBtn'), null);
    assert.equal(dw.document.getElementById('wordWorkflowGuide'), null);

    const hdrWordBtn = dw.document.getElementById('writeReportWordBtn');
    const hdrSysBtn = dw.document.getElementById('openSystemEditorBtn');
    const hdrImgBtn = dw.document.getElementById('viewPacsImagesBtn');
    const hdrPdfBtn = dw.document.getElementById('hdrPrintPdfBtn');
    assert.match(hdrWordBtn.textContent, /الفتح في الوورد/);
    assert.match(hdrSysBtn.textContent, /محرر النظام/);
    assert.match(hdrImgBtn.textContent, /عرض الصور/);
    assert.equal(hdrPdfBtn.classList.contains('hidden'), true, 'طباعة PDF hidden while report is still pending');

    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'manzouma-print-flow-'));
    t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

    const rootDir = path.resolve(__dirname, '..');
    const addinHtml = fs.readFileSync(path.join(rootDir, 'public/word-addin/index.html'), 'utf8');
    const guardScript = fs.readFileSync(path.join(rootDir, 'public/word-addin/clinical-guard.js'), 'utf8');
    const snippetsScript = fs.readFileSync(path.join(rootDir, 'public/word-addin/snippets.js'), 'utf8');
    const taskpaneScript = fs.readFileSync(path.join(rootDir, 'public/word-addin/taskpane.js'), 'utf8');

    // ── Part 2A: Clicking Print in Companion Window calls POST /print-document ($doc.Save + $doc.PrintOut + Final + WhatsApp Outbox) WITHOUT window.open/window.print
    const launch1 = (await call(`/api/studies/${studyPrintBtn.id}/word-launch-token`, {
      cookie: doctor,
      method: 'POST',
      expected: 201,
      body: { signature_name: 'د. خالد منصور' }
    })).data;

    let simWord1 = null;
    let resolveWord1Exit;
    const word1ExitPromise = new Promise((resolve) => { resolveWord1Exit = resolve; });
    let companionDom1 = null;
    let browserWindowOpened = false;
    let browserWindowPrinted = false;

    const session1Promise = runWordListenerSession(
      `manzouma://open?caseId=${studyPrintBtn.id}&token=${launch1.token}&server=${encodeURIComponent(base)}&mode=ask`,
      {
        fetchImpl: fetch,
        tempDir: tempRoot,
        bridgePort: 0,
        debounceMs: 40,
        lockPollMs: 40,
        logger: { log() {}, error() {} },
        promptFinalize: () => {
          throw new Error('promptFinalize must NOT be called when already finalized via Print!');
        },
        comDriverFactory: (docxFilePath) => {
          simWord1 = createSimulatedWord2016ComDriver(docxFilePath, {
            study: studyPrintBtn,
            text: 'CT Chest: Clear lung fields bilaterally.\nIMPRESSION: Normal chest CT.'
          });
          return simWord1.driver;
        },
        launchCompanion: async ({ companionUrl }) => {
          companionDom1 = new JSDOM(addinHtml, {
            url: companionUrl,
            runScripts: 'outside-only',
            pretendToBeVisual: true
          });
          companionDom1.window.AbortController = AbortController;
          companionDom1.window.AbortSignal = AbortSignal;
          companionDom1.window.fetch = (reqUrl, opts) => globalThis.fetch(reqUrl, opts);
          companionDom1.window.open = () => { browserWindowOpened = true; };
          companionDom1.window.print = () => { browserWindowPrinted = true; };
          companionDom1.window.eval(guardScript);
          companionDom1.window.eval(snippetsScript);
          companionDom1.window.eval(taskpaneScript);
          return { pid: 51001, close: async () => {} };
        },
        dockWindows: async () => ({ docked: true }),
        launchEditor: () => ({
          waitForExit: async () => { await word1ExitPromise; }
        })
      }
    );

    try {
      await waitForCondition(() => (
        companionDom1 &&
        companionDom1.window.document.getElementById('patientNameLabel')?.textContent?.includes('أحمد سامي')
      ));

      // Click Print button in Companion Window
      companionDom1.window.document.getElementById('btnActionPrint').click();

      await waitForCondition(() => (
        companionDom1.window.document.getElementById('reportStageBadge')?.textContent?.includes('Final')
      ));

      assert.equal(simWord1.docState.saveCount, 1, '$doc.Save() invoked before PrintOut');
      assert.equal(simWord1.docState.printCount, 1, '$doc.PrintOut() invoked directly via Word COM');
      assert.equal(browserWindowOpened, false, 'window.open was NEVER called');
      assert.equal(browserWindowPrinted, false, 'window.print was NEVER called');

      // Doctor closes Word afterwards -> no duplicate upload, session exits cleanly!
      resolveWord1Exit();
      const session1Res = await session1Promise;
      assert.equal(session1Res.finalized, true);
      assert.equal(session1Res.syncCount, 1, 'Uploaded exactly ONCE as final (no duplicate upload on Word close)');
    } finally {
      resolveWord1Exit();
      await session1Promise.catch(() => {});
      if (companionDom1) companionDom1.window.close();
    }

    // Verify study is completed, signed Final PDF exists, WhatsApp outbox received the PDF, and Doctor UI shows طباعة PDF!
    const verifiedStudy1 = (await call(`/api/studies/${studyPrintBtn.id}`, { cookie: doctor, expected: 200 })).data;
    assert.equal(verifiedStudy1.status, 'completed');
    assert.equal(verifiedStudy1.signed_by_name, 'د. خالد منصور');
    assert.ok(verifiedStudy1.comprehensive_pdf_url, 'Final Unified PDF generated');

    const outbox1 = (await call('/api/whatsapp-outbox', { cookie: doctor, expected: 200 })).data;
    assert.ok(
      Array.isArray(outbox1.drafts) && outbox1.drafts.some((item) => String(item.phone).includes('201099887766')),
      'Final PDF automatically queued into WhatsApp outbox'
    );

    // Refresh Doctor UI and verify طباعة PDF button is now prominently visible while writing buttons hide!
    dw.document.getElementById('topRefreshBtn').click();
    await waitForCondition(() => hdrPdfBtn.classList.contains('hidden') === false);
    assert.equal(hdrWordBtn.classList.contains('hidden'), true, 'الفتح في الوورد hidden once report is Final');
    assert.equal(hdrSysBtn.classList.contains('hidden'), true, 'محرر النظام hidden once report is Final');

    // ── Part 2B: Pressing Ctrl+P inside Word (DocumentBeforePrint -> POST /word-before-print) auto-saves, finalizes, updates Companion UI, and avoids duplicate upload on close
    const launch2 = (await call(`/api/studies/${studyCtrlP.id}/word-launch-token`, {
      cookie: doctor,
      method: 'POST',
      expected: 201,
      body: { signature_name: 'د. خالد منصور' }
    })).data;

    let simWord2 = null;
    let activeBridgePort2 = 0;
    let capturedCompanionUrl2 = '';
    let resolveWord2Exit;
    const word2ExitPromise = new Promise((resolve) => { resolveWord2Exit = resolve; });
    let companionDom2 = null;

    // Minimal EventSource adapter over fetch stream so JSDOM receives real-time SSE from 127.0.0.1:<bridgePort>/events!
    class NodeStreamEventSource {
      constructor(sseUrl) {
        this.listeners = new Map();
        this.ctrl = new AbortController();
        this._pump(sseUrl);
      }

      addEventListener(name, fn) {
        if (!this.listeners.has(name)) this.listeners.set(name, []);
        this.listeners.get(name).push(fn);
      }

      async _pump(sseUrl) {
        try {
          const res = await globalThis.fetch(sseUrl, { signal: this.ctrl.signal });
          const reader = res.body.getReader();
          const dec = new TextDecoder();
          let buf = '';
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            let idx;
            while ((idx = buf.indexOf('\n\n')) !== -1) {
              const block = buf.slice(0, idx);
              buf = buf.slice(idx + 2);
              const evLine = block.split('\n').find((l) => l.startsWith('event:'));
              const dataLine = block.split('\n').find((l) => l.startsWith('data:'));
              if (evLine) {
                const evName = evLine.slice(6).trim();
                const data = dataLine ? dataLine.slice(5).trim() : '{}';
                for (const fn of this.listeners.get(evName) || []) {
                  fn({ data });
                }
              }
            }
          }
        } catch { /* closed */ }
      }

      close() {
        this.ctrl.abort();
      }
    }

    const session2Promise = runWordListenerSession(
      `manzouma://open?caseId=${studyCtrlP.id}&token=${launch2.token}&server=${encodeURIComponent(base)}&mode=ask`,
      {
        fetchImpl: fetch,
        tempDir: tempRoot,
        bridgePort: 0,
        debounceMs: 40,
        lockPollMs: 40,
        logger: { log() {}, error() {} },
        promptFinalize: () => {
          throw new Error('promptFinalize must NOT be called after DocumentBeforePrint finalization!');
        },
        comDriverFactory: (docxFilePath) => {
          simWord2 = createSimulatedWord2016ComDriver(docxFilePath, {
            study: studyCtrlP,
            text: 'Abdominal US: Normal liver, gallbladder, spleen, and kidneys.\nIMPRESSION: Normal abdominal ultrasound.'
          });
          return simWord2.driver;
        },
        launchCompanion: async ({ companionUrl, bridgePort }) => {
          activeBridgePort2 = bridgePort;
          capturedCompanionUrl2 = companionUrl;
          companionDom2 = new JSDOM(addinHtml, {
            url: companionUrl,
            runScripts: 'outside-only',
            pretendToBeVisual: true
          });
          companionDom2.window.AbortController = AbortController;
          companionDom2.window.AbortSignal = AbortSignal;
          companionDom2.window.fetch = (reqUrl, opts) => globalThis.fetch(reqUrl, opts);
          companionDom2.window.EventSource = NodeStreamEventSource;
          companionDom2.window.eval(guardScript);
          companionDom2.window.eval(snippetsScript);
          companionDom2.window.eval(taskpaneScript);
          return { pid: 52002, close: async () => {} };
        },
        dockWindows: async () => ({ docked: true }),
        launchEditor: () => ({
          waitForExit: async () => { await word2ExitPromise; }
        })
      }
    );

    try {
      await waitForCondition(() => (
        companionDom2 &&
        companionDom2.window.document.getElementById('patientNameLabel')?.textContent?.includes('سمر إبراهيم')
      ));

      // Simulate Word's DocumentBeforePrint COM event firing when doctor presses Ctrl+P inside Word!
      const sessionBridgeToken2 = new URLSearchParams(new URL(capturedCompanionUrl2).search).get('bridgeToken');
      assert.ok(sessionBridgeToken2, 'Companion URL carries the session-scoped bridge token');
      const beforePrintRes = await globalThis.fetch(`http://127.0.0.1:${activeBridgePort2}/word-before-print`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Manzouma-Bridge-Token': sessionBridgeToken2 },
        body: JSON.stringify({ source: 'DocumentBeforePrint' })
      });
      assert.equal(beforePrintRes.status, 200);
      const beforePrintJson = await beforePrintRes.json();
      assert.equal(beforePrintJson.ok, true);
      assert.equal(beforePrintJson.finalized, true);

      // Companion Window updates automatically in real time to Final · معتمد ✓!
      await waitForCondition(() => (
        companionDom2.window.document.getElementById('reportStageBadge')?.textContent?.includes('Final')
      ));

      // Doctor closes Word afterwards -> zero duplicate uploads!
      resolveWord2Exit();
      const session2Res = await session2Promise;
      assert.equal(session2Res.finalized, true);
      assert.equal(session2Res.syncCount, 1, 'DocumentBeforePrint uploaded once as final; closing Word did NOT re-upload');
    } finally {
      resolveWord2Exit();
      await session2Promise.catch(() => {});
      if (companionDom2) companionDom2.window.close();
    }

    const verifiedStudy2 = (await call(`/api/studies/${studyCtrlP.id}`, { cookie: doctor, expected: 200 })).data;
    assert.equal(verifiedStudy2.status, 'completed');
    assert.equal(verifiedStudy2.report_stage, 'final');
  } finally {
    dw.close();
  }
});
