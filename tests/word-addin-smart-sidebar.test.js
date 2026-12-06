'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const { makeDocx, readDocxCustomProperties } = require('../report-documents');
const clinicalGuard = require('../public/word-addin/clinical-guard');
const snippetsLib = require('../public/word-addin/snippets');
const { startTestServer } = require('./helpers/server');
const fetch = require('./helpers/fetch');

test('Silent Launch & Registry Installers: launch-silent.vbs, install-protocol.bat, install-addin.bat and manifest.xml are properly configured', () => {
  const root = path.resolve(__dirname, '..');
  const vbs = fs.readFileSync(path.join(root, 'desktop-listener/launch-silent.vbs'), 'utf8');
  assert.match(vbs, /CreateObject\("WScript\.Shell"\)/);
  assert.match(vbs, /shell\.Run\s+cmd,\s*0,\s*False/i, 'VBScript runs node.exe with window style 0 (hidden) and non-blocking False');
  assert.match(vbs, /manzouma:\/\//i);

  const installProtocolBat = fs.readFileSync(path.join(root, 'desktop-listener/install-protocol.bat'), 'utf8');
  assert.match(installProtocolBat, /wscript\.exe/i, 'Protocol installer binds manzouma:// via wscript.exe');
  assert.match(installProtocolBat, /launch-silent\.vbs/i, 'Protocol installer invokes launch-silent.vbs');
  assert.match(installProtocolBat, /HKCU\\Software\\Classes\\manzouma\\shell\\open\\command/);

  const installAddinBat = fs.readFileSync(path.join(root, 'desktop-listener/install-addin.bat'), 'utf8');
  assert.match(installAddinBat, /HKCU\\Software\\Microsoft\\Office\\16\.0\\WEF/);
  assert.match(installAddinBat, /manifest\.xml/i);

  const manifestXml = fs.readFileSync(path.join(root, 'public/word-addin/manifest.xml'), 'utf8');
  assert.match(manifestXml, /xsi:type="TaskPaneApp"/);
  assert.match(manifestXml, /\/word-addin\/index\.html/);
  assert.match(manifestXml, /<Permissions>ReadWriteDocument<\/Permissions>/);

  for (const size of [16, 32, 80]) {
    const iconBytes = fs.readFileSync(path.join(root, `public/word-addin/icon-${size}.png`));
    assert.equal(iconBytes.subarray(0, 4).toString('hex'), '89504e47', `icon-${size}.png is a valid PNG`);
  }
});

test('Smart Clinical Guard: catches gender-anatomy contradictions (EN & AR) and missing/empty Conclusion without false positives on Cervical Spine', () => {
  // 1. Male patient mentioning Uterus & Ovaries + missing conclusion
  const maleContradiction = clinicalGuard.evaluateReport({
    patientGender: 'ذكر',
    reportText: 'Pelvic ultrasound shows anteverted uterus and normal bilateral ovaries.'
  });
  assert.equal(maleContradiction.passed, false);
  assert.equal(maleContradiction.canOverride, true);
  assert.ok(maleContradiction.issues.some((i) => i.code === 'GENDER_MISMATCH_MALE'));
  assert.ok(maleContradiction.issues.some((i) => i.code === 'MISSING_CONCLUSION'));

  // 2. Female patient mentioning Prostate / البروستاتا
  const femaleContradiction = clinicalGuard.evaluateReport({
    patientGender: 'Female',
    reportText: 'Pelvic scan shows enlarged prostate gland and seminal vesicles.\nIMPRESSION: Prostatomegaly.'
  });
  assert.equal(femaleContradiction.passed, false);
  assert.ok(femaleContradiction.issues.some((i) => i.code === 'GENDER_MISMATCH_FEMALE'));

  // 3. Male patient with "Cervical spine" + valid Impression -> MUST PASS (no false positive!)
  const cervicalSpineMale = clinicalGuard.evaluateReport({
    patientGender: 'Male',
    reportText: 'MRI of the cervical spine shows straightening of cervical lordosis and intact discs.\nIMPRESSION: Mild cervical muscle spasm.'
  });
  assert.equal(cervicalSpineMale.passed, true, 'Cervical spine must not trigger uterine cervix false positive');

  // 4. Empty Conclusion heading -> flagged
  const emptyConclusion = clinicalGuard.evaluateReport({
    patientGender: 'Male',
    reportText: 'Both lungs are clear.\nCONCLUSION:\n   '
  });
  assert.equal(emptyConclusion.passed, false);
  assert.ok(emptyConclusion.issues.some((i) => i.code === 'EMPTY_CONCLUSION'));

  // 5. Empty report -> blocking (cannot override)
  const blank = clinicalGuard.evaluateReport({
    patientGender: 'Female',
    reportText: '   '
  });
  assert.equal(blank.passed, false);
  assert.equal(blank.canOverride, false);

  // Built-in snippets check
  assert.ok(snippetsLib.findSnippetByCode('#nl'));
  assert.ok(snippetsLib.findSnippetByCode('#nk'));
  assert.ok(snippetsLib.findSnippetByCode('#nbrain'));
});

test('End-to-End Word Add-in & Fallback: embedded DOCX customProperties, Draft/Partial/Final/Print, Personal vs Center templates, Snippets, Dictation, Prior Reports & Clinical Guard', { timeout: 60000 }, async (t) => {
  const { base, call, login } = await startTestServer(t, { RIS_SOFFICE_PATH: '/nonexistent/soffice' });
  const admin = await login('admin', 'testadmin');

  await call('/api/users', {
    cookie: admin,
    method: 'POST',
    expected: 201,
    body: { username: 'doc_addin_1', role: 'doctor', full_name: 'د. كريم محمود', password: 'docpassword123' }
  });
  await call('/api/users', {
    cookie: admin,
    method: 'POST',
    expected: 201,
    body: { username: 'doc_addin_2', role: 'doctor', full_name: 'د. منى عادل', password: 'docpassword123' }
  });
  const doc1 = await login('doc_addin_1', 'docpassword123');
  const doc2 = await login('doc_addin_2', 'docpassword123');

  // Seed default Center templates
  await call('/api/templates/seed-defaults', { cookie: doc1, method: 'POST', expected: 200, body: {} });

  // Create a completed Prior Study for the same patient so Prior Reports tab has real clinical history
  const priorStudy = (await call('/api/studies', {
    cookie: admin,
    method: 'POST',
    expected: 201,
    body: {
      full_name: 'محمود عبد الرحمن',
      age: 52,
      gender: 'ذكر',
      phone: '01011122233',
      modality: 'US',
      study_name: 'Abdominal US',
      price: 300,
      paid_amount: 300
    }
  })).data;

  await call(`/api/studies/${priorStudy.id}/report`, {
    cookie: doc1,
    method: 'PUT',
    expected: 200,
    body: {
      status: 'final',
      report_text: '<p>Mild fatty liver grade I. Normal kidneys.</p><p><strong>IMPRESSION:</strong> Mild hepatic steatosis.</p>',
      signature_name: 'د. كريم محمود'
    }
  });

  // Create current active CT study for the same patient (linked by patient_id)
  const currentStudy = (await call('/api/studies', {
    cookie: admin,
    method: 'POST',
    expected: 201,
    body: {
      patient_id: priorStudy.patient_id,
      full_name: 'محمود عبد الرحمن',
      age: 52,
      gender: 'ذكر',
      phone: '01011122233',
      modality: 'CT',
      study_name: 'CT Abdomen & Pelvis',
      price: 900,
      paid_amount: 900
    }
  })).data;

  // 1. Verify dynamic manifest.xml endpoint rewrites LAN server URL
  const manifestRes = await fetch(`${base}/api/word-addin/manifest.xml?server_url=http://192.168.1.77:3000`);
  assert.equal(manifestRes.status, 200);
  const manifestText = await manifestRes.text();
  assert.match(manifestText, /http:\/\/192\.168\.1\.77:3000\/word-addin\/index\.html/);

  // 2. Verify Manual Download Fallback (/word-template) AND Manual Upload Fallback (/word-import) remain 100% functional
  const manualExportWithoutCsrf = await globalThis.fetch(`${base}/api/studies/${currentStudy.id}/word-template`, {
    method: 'POST',
    headers: { cookie: doc1, origin: base, 'content-type': 'application/json' },
    body: JSON.stringify({})
  });
  assert.equal(manualExportWithoutCsrf.status, 403, 'CSRF remains enforced on cookie-authenticated manual endpoints');

  const validManualExport = await fetch(`${base}/api/studies/${currentStudy.id}/word-template`, {
    method: 'POST',
    headers: {
      cookie: doc1,
      origin: base,
      'content-type': 'application/json'
    },
    body: JSON.stringify({})
  });
  assert.equal(validManualExport.status, 200);
  const manualDocxBytes = Buffer.from(await validManualExport.arrayBuffer());
  const manualProps = await readDocxCustomProperties(manualDocxBytes);
  assert.equal(manualProps.studyId, String(currentStudy.id));
  assert.match(manualProps.launchToken, /^wlt_[0-9a-f]{64}$/);
  assert.equal(manualProps.serverUrl, base);

  // Also verify manual upload fallback (/api/studies/:id/word-import) still works intact!
  const manualEditedDocx = await makeDocx(
    currentStudy,
    { print_mode: 'preprinted_paper' },
    '<p>Manual fallback upload check.</p>',
    ''
  );
  const form = new FormData();
  form.append('document', new Blob([manualEditedDocx], {
    type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  }), 'manual.docx');
  const manualImportRes = await fetch(`${base}/api/studies/${currentStudy.id}/word-import`, {
    method: 'POST',
    headers: { cookie: doc1, origin: base },
    body: form
  });
  assert.equal(manualImportRes.status, 200);

  // 3. Mint Zero-Download launchToken & download DOCX -> verify embedded customProperties
  const launchData = (await call(`/api/studies/${currentStudy.id}/word-launch-token`, {
    cookie: doc1,
    method: 'POST',
    expected: 201,
    body: { signature_name: 'د. كريم محمود' }
  })).data;

  const zeroDownloadRes = await fetch(
    `${base}/api/studies/${currentStudy.id}/word-report?server_url=${encodeURIComponent(base)}`,
    { headers: { Authorization: `Bearer ${launchData.token}` } }
  );
  assert.equal(zeroDownloadRes.status, 200);
  const zeroDocxBytes = Buffer.from(await zeroDownloadRes.arrayBuffer());
  const embeddedProps = await readDocxCustomProperties(zeroDocxBytes);
  assert.equal(embeddedProps.studyId, String(currentStudy.id));
  assert.equal(embeddedProps.launchToken, launchData.token);
  assert.equal(embeddedProps.serverUrl, base);

  // 4. Boot the actual Office.js Word Add-in (public/word-addin/index.html) inside JSDOM
  // with NO query parameters — it MUST auto-connect purely from embeddedProps!
  const html = fs.readFileSync(path.resolve(__dirname, '../public/word-addin/index.html'), 'utf8');
  const guardScript = fs.readFileSync(path.resolve(__dirname, '../public/word-addin/clinical-guard.js'), 'utf8');
  const snippetsScript = fs.readFileSync(path.resolve(__dirname, '../public/word-addin/snippets.js'), 'utf8');
  const taskpaneScript = fs.readFileSync(path.resolve(__dirname, '../public/word-addin/taskpane.js'), 'utf8');

  const dom = new JSDOM(html, {
    url: `${base}/word-addin/index.html`,
    runScripts: 'outside-only',
    pretendToBeVisual: true
  });
  const w = dom.window;

  // Simulated live Word document state for Word.run
  const mockWordDoc = {
    bodyText: 'Initial draft text.',
    selectedText: 'Liver shows homogeneous attenuation with patent portal vein.\nIMPRESSION: Normal hepatic parenchyma.',
    insertedChunks: [],
    openedBrowserUrl: null,
    copiedText: null
  };

  w.AbortController = AbortController;
  w.AbortSignal = AbortSignal;
  w.fetch = (url, opts = {}) => fetch(url, opts);
  w.EventSource = class { addEventListener() {} close() {} };
  Object.defineProperty(w.navigator, 'clipboard', {
    configurable: true,
    value: {
      writeText: async (txt) => { mockWordDoc.copiedText = txt; }
    }
  });
  w.open = (url) => { mockWordDoc.openedBrowserUrl = url; return null; };

  // Mock Web Speech API (SpeechRecognition)
  let activeSpeechInstance = null;
  w.SpeechRecognition = class MockSpeechRecognition {
    constructor() {
      this.lang = 'en-US';
      this.continuous = false;
      this.interimResults = false;
      activeSpeechInstance = this;
    }
    start() {
      if (this.onstart) this.onstart();
    }
    stop() {
      if (this.onend) this.onend();
    }
  };

  // Mock Office.js & Word.run reading the exact customProperties extracted from the .docx!
  w.Office = {
    onReady: async () => ({ host: 'Word' }),
    context: {
      ui: {
        openBrowserWindow: (url) => { mockWordDoc.openedBrowserUrl = url; }
      }
    }
  };
  w.Word = {
    InsertLocation: { replace: 'Replace' },
    SelectionMode: { end: 'End' },
    run: async (callback) => {
      const context = {
        sync: async () => {},
        document: {
          properties: {
            customProperties: {
              items: Object.entries(embeddedProps).map(([key, value]) => ({ key, value })),
              load() {}
            }
          },
          getSelection: () => ({
            text: mockWordDoc.selectedText,
            load() {},
            insertText: (txt) => {
              mockWordDoc.insertedChunks.push(txt);
              mockWordDoc.bodyText += txt;
              return { select() {} };
            },
            insertHtml: (h) => {
              mockWordDoc.insertedChunks.push(h);
              mockWordDoc.bodyText += `\n${h}`;
            }
          }),
          body: {
            get text() { return mockWordDoc.bodyText; },
            load() {},
            insertHtml: (h) => { mockWordDoc.bodyText = h; },
            insertText: (txt) => { mockWordDoc.bodyText = txt; },
            search: (code) => ({
              items: mockWordDoc.bodyText.includes(code)
                ? [{
                  insertText: (expansion) => {
                    mockWordDoc.bodyText = mockWordDoc.bodyText.replace(code, expansion);
                  }
                }]
                : [],
              load() {}
            })
          }
        }
      };
      return callback(context);
    }
  };

  try {
    w.eval(guardScript);
    w.eval(snippetsScript);
    w.eval(taskpaneScript);

    // Wait for initial context fetch to populate patient name
    for (let i = 0; i < 100 && !w.document.getElementById('patientNameLabel').textContent.includes('محمود'); i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }

    assert.equal(w.document.getElementById('patientNameLabel').textContent, 'محمود عبد الرحمن');
    assert.match(w.document.getElementById('patientAgeGenderChip').textContent, /Male · ذكر/);
    assert.equal(w.document.getElementById('priorsTotalCount').textContent, '1');

    // A. Test Prior Reports summary & Quick Copy
    w.document.getElementById('tabBtnPriors').click();
    assert.match(w.document.getElementById('priorsListContainer').textContent, /Mild hepatic steatosis/);
    w.document.querySelector(`[data-prior-copy="${priorStudy.id}"]`).click();
    for (let i = 0; i < 40 && !mockWordDoc.copiedText; i += 1) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.match(mockWordDoc.copiedText, /Mild hepatic steatosis/);

    // B. Test One-Click Save Selected Text in Word as a Personal Template + Doctor Isolation
    w.document.getElementById('tabBtnTemplates').click();
    w.document.getElementById('newTemplateTitleInput').value = 'قالب كبد خاص بدكتور كريم';
    w.document.getElementById('saveSelectionTemplateBtn').click();
    for (let i = 0; i < 60 && w.document.getElementById('personalTemplatesCount').textContent !== '1'; i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(w.document.getElementById('personalTemplatesCount').textContent, '1');
    assert.match(w.document.getElementById('templatesListContainer').textContent, /قالب كبد خاص بدكتور كريم/);

    // Verify doc2 does NOT see doc1's personal template, while seeing Center templates
    const doc2Templates = (await call('/api/templates', { cookie: doc2, expected: 200 })).data;
    assert.equal(doc2Templates.some((tp) => tp.title === 'قالب كبد خاص بدكتور كريم'), false);
    assert.equal(doc2Templates.some((tp) => tp.template_scope === 'center'), true);

    // C. Test Smart Text Snippets (#nl) insertion at cursor via Word.run
    w.document.getElementById('tabBtnSnippets').click();
    w.document.querySelector('[data-snippet-code="#nl"]').click();
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(
      mockWordDoc.insertedChunks.some((chunk) => chunk.includes('Liver is normal in size')),
      '#nl snippet inserted directly at Word cursor'
    );

    // D. Test Voice-to-Text Dictation (Web Speech API -> Word cursor)
    w.document.getElementById('dictationToggleBtn').click();
    assert.ok(activeSpeechInstance, 'SpeechRecognition started');
    await activeSpeechInstance.onresult({
      resultIndex: 0,
      results: [{ isFinal: true, 0: { transcript: 'No free intraperitoneal fluid period' } }]
    });
    assert.ok(
      mockWordDoc.insertedChunks.some((chunk) => chunk.includes('No free intraperitoneal fluid. ')),
      'Dictated speech converted punctuation and inserted at Word cursor'
    );
    w.document.getElementById('dictationToggleBtn').click(); // stop dictation

    // E. Test Draft & Partial control buttons with live status badge updates
    mockWordDoc.bodyText = 'Preliminary CT scan shows no free air.\nIMPRESSION: Preliminary negative scan.';
    w.document.getElementById('btnActionDraft').click();
    for (let i = 0; i < 80 && w.document.getElementById('btnActionDraft').disabled; i += 1) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.match(w.document.getElementById('reportStageBadge').textContent, /Draft/);

    w.document.getElementById('btnActionPartial').click();
    for (let i = 0; i < 80 && !w.document.getElementById('reportStageBadge').textContent.includes('Partial'); i += 1) {
      await new Promise((r) => setTimeout(r, 30));
    }
    for (let i = 0; i < 40 && w.document.getElementById('btnActionPartial').disabled; i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.match(w.document.getElementById('reportStageBadge').textContent, /Partial/);
    const afterPartial = (await call(`/api/studies/${currentStudy.id}`, { cookie: admin })).data;
    assert.equal(afterPartial.status, 'in_progress');
    assert.equal(afterPartial.report_stage, 'partial');

    // F. Test Smart Clinical Guard blocking accidental Final when Male report mentions Uterus/Ovaries & lacks Conclusion
    mockWordDoc.bodyText = 'Normal liver and spleen. Anteverted uterus and bilateral ovaries appear unremarkable.';
    w.document.getElementById('btnActionFinal').click();
    for (let i = 0; i < 40 && w.document.getElementById('clinicalGuardModal').hidden; i += 1) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(w.document.getElementById('clinicalGuardModal').hidden, false, 'Clinical Guard intercepted Final');
    const guardModalText = w.document.getElementById('guardIssuesList').textContent;
    assert.match(guardModalText, /Uterus/);
    assert.match(guardModalText, /Ovaries/);
    assert.match(guardModalText, /Conclusion/);

    // Doctor clicks "Back to Edit", fixes the report, and clicks Final again
    w.document.getElementById('guardBackToEditBtn').click();
    assert.equal(w.document.getElementById('clinicalGuardModal').hidden, true);

    mockWordDoc.bodyText = 'Liver, gallbladder, spleen, pancreas, and both kidneys appear normal. Normal prostate and urinary bladder.\nIMPRESSION: Unremarkable contrast-enhanced CT of the abdomen and pelvis.';
    w.document.getElementById('btnActionFinal').click();
    for (let i = 0; i < 80 && !w.document.getElementById('reportStageBadge').textContent.includes('Final'); i += 1) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.match(w.document.getElementById('reportStageBadge').textContent, /Final · معتمد/);

    // G. Test Print button right after Final opens the authoritative server Final PDF!
    w.document.getElementById('btnActionPrint').click();
    assert.ok(mockWordDoc.openedBrowserUrl, 'Print button opened server print view');
    const printViewRes = await fetch(mockWordDoc.openedBrowserUrl);
    assert.equal(printViewRes.status, 200);
    const printPdfRes = await fetch(
      `${base}/api/word-addin/studies/${currentStudy.id}/print-pdf?token=${encodeURIComponent(launchData.token)}`
    );
    assert.equal(printPdfRes.status, 200);
    const pdfBytes = Buffer.from(await printPdfRes.arrayBuffer());
    assert.equal(pdfBytes.subarray(0, 5).toString('latin1'), '%PDF-');

    // H. Security check: finalized launchToken can print read-only PDF, but CANNOT re-edit or re-open DOCX!
    const writeReplayRes = await fetch(`${base}/api/word-addin/studies/${currentStudy.id}/report-action`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${launchData.token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ status: 'draft', report_text: 'Tamper attempt' })
    });
    assert.equal(writeReplayRes.status, 401);
  } finally {
    w.close();
  }
});
