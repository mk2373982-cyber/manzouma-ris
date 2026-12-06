'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { JSDOM } = require('jsdom');
const { startTestServer } = require('./helpers/server');
const { runPageScripts } = require('./helpers/page');
const fetch = require('./helpers/fetch');

async function startMockOrthanc(t, { user = 'orthanc', pass = 'orthanc-secret', mode = 'worklists_rest' } = {}) {
  const receivedWorklists = [];
  const orthancStudies = new Map();
  const expectedAuth = `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;

  const server = http.createServer((req, res) => {
    if (req.headers.authorization !== expectedAuth) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }

    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (req.method === 'POST' && req.url === '/worklists/create') {
        if (mode === 'fallback_create_dicom') {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Not found' }));
          return;
        }
        const parsed = JSON.parse(raw || '{}');
        receivedWorklists.push({ endpoint: '/worklists/create', payload: parsed });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ID: `mwl-${receivedWorklists.length}` }));
        return;
      }

      if (req.method === 'POST' && req.url === '/tools/create-dicom') {
        const parsed = JSON.parse(raw || '{}');
        receivedWorklists.push({ endpoint: '/tools/create-dicom', payload: parsed });
        res.writeHead(200, { 'Content-Type': 'application/dicom' });
        res.end(Buffer.from('DICM_MOCK_WL_BINARY'));
        return;
      }

      if (req.method === 'GET' && req.url.startsWith('/studies/')) {
        const id = decodeURIComponent(req.url.slice('/studies/'.length));
        const item = orthancStudies.get(id);
        if (!item) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end('{}');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(item));
        return;
      }

      res.writeHead(404);
      res.end();
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;
  return {
    url: `http://127.0.0.1:${port}`,
    receivedWorklists,
    orthancStudies
  };
}

test('Phase 3: registering CT, MRI, X-Ray, US automatically pushes DICOM MWL to Orthanc, webhook links StudyInstanceUID & marks Images Ready, and View Images opens OHIF', { timeout: 60000 }, async t => {
  const mwlDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ris-mwl-test-'));
  t.after(() => fs.rmSync(mwlDir, { recursive: true, force: true, maxRetries: 5 }));

  const orthanc = await startMockOrthanc(t, { mode: 'worklists_rest' });
  const webhookSecret = 'super-secret-orthanc-hook-key';

  const { base, call, login } = await startTestServer(t, {
    ORTHANC_URL: orthanc.url,
    ORTHANC_USER: 'orthanc',
    ORTHANC_PASS: 'orthanc-secret',
    ORTHANC_MWL_DIR: mwlDir,
    ORTHANC_WEBHOOK_SECRET: webhookSecret,
    PACS_VIEWER_TYPE: 'ohif',
    OHIF_VIEWER_URL: 'http://127.0.0.1:8042/ohif/viewer'
  });

  const admin = await login('admin', 'testadmin');
  await call('/api/users', {
    cookie: admin,
    method: 'POST',
    expected: 201,
    body: { username: 'rec_pacs', role: 'reception', full_name: 'موظف استقبال', password: 'recpassword123' }
  });
  await call('/api/users', {
    cookie: admin,
    method: 'POST',
    expected: 201,
    body: { username: 'doc_pacs', role: 'doctor', full_name: 'د. طارق أشعة', password: 'docpassword123' }
  });
  const rec = await login('rec_pacs', 'recpassword123');
  const doc = await login('doc_pacs', 'docpassword123');

  // Register 4 studies across CT, MRI, X-Ray, US from reception
  const modalities = [
    ['CT', 'CT Chest', 'CT'],
    ['MRI', 'MRI Brain', 'MR'],
    ['X-Ray', 'Chest X-Ray PA', 'CR'],
    ['US', 'Abdominal Ultrasound', 'US']
  ];
  const createdStudies = [];
  for (const [modality, study_name] of modalities) {
    const st = (await call('/api/studies', {
      cookie: rec,
      method: 'POST',
      expected: 201,
      body: {
        full_name: `مريض ${modality}`,
        age: 45,
        gender: 'ذكر',
        modality,
        study_name,
        price: 300,
        paid_amount: 300
      }
    })).data;
    assert.equal(st.pacs_status, 'mwl_pushed');
    assert.match(st.study_instance_uid, /^2\.25\.\d+$/);
    createdStudies.push(st);
  }

  assert.equal(orthanc.receivedWorklists.length, 4, 'All 4 modalities automatically pushed to Orthanc MWL');
  modalities.forEach(([, , expectedDicomMod], idx) => {
    const pushed = orthanc.receivedWorklists[idx].payload;
    assert.equal(pushed.Modality, expectedDicomMod);
    assert.equal(pushed.AccessionNumber, createdStudies[idx].accession_number);
    assert.equal(pushed.Tags.ScheduledProcedureStepSequence[0].Modality, expectedDicomMod);
  });

  // Verify webhook rejects invalid/missing secret
  const unauthHook = await fetch(`${base}/api/pacs/webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Pacs-Secret': 'wrong-secret' },
    body: JSON.stringify({
      AccessionNumber: createdStudies[0].accession_number,
      StudyInstanceUID: '1.2.840.113619.2.55.3.604688433.101'
    })
  });
  assert.equal(unauthHook.status, 401);

  // Verify webhook rejects malformed StudyInstanceUID
  const badUidHook = await fetch(`${base}/api/pacs/webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Pacs-Secret': webhookSecret },
    body: JSON.stringify({
      AccessionNumber: createdStudies[0].accession_number,
      StudyInstanceUID: 'not-a-valid-dicom-uid;alert(1)'
    })
  });
  assert.equal(badUidHook.status, 400);

  // 1. Direct Orthanc webhook payload linking scanner StudyInstanceUID -> CT study
  const ctScannerUid = '1.2.840.113619.2.55.3.604688433.20261206.1';
  const ctHookRes = await fetch(`${base}/api/pacs/webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Pacs-Secret': webhookSecret },
    body: JSON.stringify({
      OrthancStudyId: 'orthanc-uuid-ct-01',
      AccessionNumber: createdStudies[0].accession_number,
      StudyInstanceUID: ctScannerUid
    })
  });
  assert.equal(ctHookRes.status, 200);
  const ctHookBody = await ctHookRes.json();
  assert.equal(ctHookBody.pacs_status, 'Images Ready');
  assert.equal(ctHookBody.status, 'ready_for_review');
  assert.equal(ctHookBody.study_instance_uid, ctScannerUid);
  assert.equal(
    ctHookBody.pacs_viewer_url,
    `http://127.0.0.1:8042/ohif/viewer?StudyInstanceUIDs=${encodeURIComponent(ctScannerUid)}`
  );

  // 2. Minimal Orthanc OnStableStudy callback with ONLY OrthancStudyId (auto-fetched from Orthanc REST API!)
  const mriScannerUid = '1.2.840.113619.2.55.3.604688433.20261206.2';
  orthanc.orthancStudies.set('orthanc-uuid-mri-02', {
    ID: 'orthanc-uuid-mri-02',
    MainDicomTags: {
      AccessionNumber: createdStudies[1].accession_number,
      StudyInstanceUID: mriScannerUid
    },
    PatientMainDicomTags: {
      PatientID: createdStudies[1].patient_code
    }
  });
  const mriHookRes = await fetch(`${base}/api/pacs/webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${webhookSecret}` },
    body: JSON.stringify({ ID: 'orthanc-uuid-mri-02' })
  });
  assert.equal(mriHookRes.status, 200);
  const mriHookBody = await mriHookRes.json();
  assert.equal(mriHookBody.study_id, createdStudies[1].id);
  assert.equal(mriHookBody.pacs_status, 'Images Ready');
  assert.equal(mriHookBody.study_instance_uid, mriScannerUid);

  // 3. Verify Doctor UI "View Images" button next to "Write Report" opens OHIF viewer on patient's study
  const html = fs.readFileSync(path.resolve(__dirname, '../public/doctor.html'), 'utf8');
  const dom = new JSDOM(html, {
    url: 'http://192.168.1.50:3000/doctor.html',
    runScripts: 'outside-only',
    pretendToBeVisual: true
  });
  const w = dom.window;
  let openedUrl = null;
  w.FormData = FormData;
  w.AbortController = AbortController;
  w.AbortSignal = AbortSignal;
  w.fetch = (url, options = {}) => {
    const target = new URL(url, base);
    return fetch(target, {
      ...options,
      headers: { ...(options.headers || {}), cookie: doc, origin: base }
    });
  };
  w.EventSource = class { addEventListener() {} close() {} };
  w.open = (url) => { openedUrl = url; return null; };

  try {
    runPageScripts(w, html);
    const ctId = createdStudies[0].id;
    for (let i = 0; i < 200 && !w.document.querySelector(`[data-study-id="${ctId}"]`); i++) {
      await new Promise(r => setTimeout(r, 25));
    }
    w.document.querySelector(`[data-study-id="${ctId}"]`).click();
    w.document.querySelector('[data-editor="system"]')?.click();

    const viewImagesBtn = w.document.getElementById('viewPacsImagesBtn');
    const writeReportBtn = w.document.getElementById('writeReportWordBtn');
    assert.ok(viewImagesBtn && writeReportBtn, 'Both View Images and Write Report buttons exist');
    assert.equal(viewImagesBtn.parentElement, writeReportBtn.parentElement, 'View Images sits right next to Write Report');
    assert.equal(viewImagesBtn.disabled, false);
    assert.match(viewImagesBtn.textContent, /صور PACS جاهزة/);

    viewImagesBtn.click();
    // Notice 127.0.0.1 was smartly rewritten to the LAN workstation's RIS server host 192.168.1.50!
    assert.equal(
      openedUrl,
      `http://192.168.1.50:8042/ohif/viewer?StudyInstanceUIDs=${encodeURIComponent(ctScannerUid)}`
    );
  } finally {
    w.close();
  }
});

test('Phase 3: fallback /tools/create-dicom writes binary .wl file and Stone Web Viewer mode resolves ?study=<UID>', { timeout: 60000 }, async t => {
  const mwlDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ris-mwl-wl-'));
  t.after(() => fs.rmSync(mwlDir, { recursive: true, force: true, maxRetries: 5 }));

  const orthanc = await startMockOrthanc(t, { mode: 'fallback_create_dicom' });
  const { call, login } = await startTestServer(t, {
    ORTHANC_URL: orthanc.url,
    ORTHANC_USER: 'orthanc',
    ORTHANC_PASS: 'orthanc-secret',
    ORTHANC_MWL_DIR: mwlDir,
    PACS_VIEWER_TYPE: 'stone'
  });

  const admin = await login('admin', 'testadmin');
  const st = (await call('/api/studies', {
    cookie: admin,
    method: 'POST',
    expected: 201,
    body: { full_name: 'مريض ستون فيور', modality: 'CT', study_name: 'CT Abdomen', price: 0, paid_amount: 0 }
  })).data;

  assert.equal(st.pacs_status, 'mwl_pushed');
  assert.equal(orthanc.receivedWorklists[0].endpoint, '/tools/create-dicom');
  const wlFiles = fs.readdirSync(mwlDir).filter(f => f.endsWith('.wl'));
  assert.equal(wlFiles.length, 1);
  assert.equal(fs.readFileSync(path.join(mwlDir, wlFiles[0])).toString('utf8'), 'DICM_MOCK_WL_BINARY');
  assert.equal(st.pacs_viewer_type, 'stone');
  assert.match(st.pacs_viewer_url, /\/stone-webviewer\/index\.html\?study=2\.25\./);
});
