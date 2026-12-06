'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const { makeDocx, importDocx } = require('../report-documents');
const { sanitizeHtml } = require('../lib/sanitize');
const { parseProtocolUrl, runWordListenerSession } = require('../desktop-listener/listener');
const { startTestServer } = require('./helpers/server');
const { runPageScripts } = require('./helpers/page');
const fetch = require('./helpers/fetch');

test('Phase 2: parseProtocolUrl validates manzouma:// URLs strictly across LAN and HTTPS origins', () => {
  const lan = parseProtocolUrl(
    'manzouma://open?caseId=42&server=http%3A%2F%2F192.168.1.25%3A3000&token=wlt_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef&templateId=7&signature=%D8%AF.%20%D8%AE%D8%A7%D9%84%D8%AF'
  );
  assert.equal(lan.caseId, 42);
  assert.equal(lan.serverOrigin, 'http://192.168.1.25:3000');
  assert.equal(lan.templateId, 7);
  assert.equal(lan.signature, 'د. خالد');

  const cloud = parseProtocolUrl(
    '"manzouma://open/?caseId=9&server=https%3A%2F%2Ftelerad.clinic.example&token=wlt_abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789&mode=final"'
  );
  assert.equal(cloud.caseId, 9);
  assert.equal(cloud.serverOrigin, 'https://telerad.clinic.example');
  assert.equal(cloud.mode, 'final');

  assert.throws(() => parseProtocolUrl('http://evil.example/open?caseId=1'), /Unsupported protocol/);
  assert.throws(() => parseProtocolUrl('manzouma://open?caseId=abc&server=http://localhost:3000&token=wlt_1234567890123456'), /caseId/);
  assert.throws(() => parseProtocolUrl('manzouma://open?caseId=1&server=http://user:pass@localhost:3000&token=wlt_1234567890123456'), /credentials/);
  assert.throws(() => parseProtocolUrl('manzouma://open?caseId=1&server=javascript:alert(1)&token=wlt_1234567890123456'), /http/);
});

test('Phase 2: end-to-end Zero-Download Word workflow (UI launch -> template injection -> fs.watch Ctrl+S draft sync -> close & Final PDF + SSE)', { timeout: 60000 }, async t => {
  const { base, call, login } = await startTestServer(t, { RIS_SOFFICE_PATH: '/nonexistent/soffice' });
  const admin = await login('admin', 'testadmin');
  await call('/api/users', {
    cookie: admin,
    method: 'POST',
    expected: 201,
    body: { username: 'doc_word', role: 'doctor', full_name: 'د. سارة نبيل', password: 'docpassword123' }
  });
  const doc = await login('doc_word', 'docpassword123');

  // Seed ready-made modality/exam templates
  const seeded = (await call('/api/templates/seed-defaults', {
    cookie: doc,
    method: 'POST',
    expected: 200,
    body: {}
  })).data;
  assert.ok(seeded.added >= 4);
  const ctBrainTpl = seeded.templates.find(tp => tp.modality === 'CT' && tp.exam_name === 'CT Brain');
  assert.ok(ctBrainTpl, 'CT Brain template exists');

  const studyA = (await call('/api/studies', {
    cookie: admin,
    method: 'POST',
    expected: 201,
    body: { full_name: 'مريض وورد المباشر', phone: '01099887766', modality: 'CT', study_name: 'CT Brain', price: 400, paid_amount: 400 }
  })).data;
  const studyB = (await call('/api/studies', {
    cookie: admin,
    method: 'POST',
    expected: 201,
    body: { full_name: 'مريض آخر معزول', modality: 'MRI', study_name: 'MRI Knee', price: 600, paid_amount: 600 }
  })).data;

  // Open doctor.html in JSDOM, select studyA + CT Brain template, and click "Write Report"
  const html = fs.readFileSync(path.resolve(__dirname, '../public/doctor.html'), 'utf8');
  const dom = new JSDOM(html, { url: `${base}/doctor.html`, runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  let launchedProtocolUrl = null;
  w.FormData = FormData;
  w.AbortController = AbortController;
  w.AbortSignal = AbortSignal;
  w.fetch = (url, options = {}) => fetch(new URL(url, base), {
    ...options,
    headers: { ...(options.headers || {}), cookie: doc, origin: base }
  });
  w.EventSource = class { addEventListener() {} close() {} };
  w.__onManzoumaProtocolLaunch = (uri) => { launchedProtocolUrl = uri; };

  try {
    runPageScripts(w, html);
    for (let i = 0; i < 200 && !w.document.querySelector(`[data-study-id="${studyA.id}"]`); i++) {
      await new Promise(r => setTimeout(r, 25));
    }
    w.document.querySelector(`[data-study-id="${studyA.id}"]`).click();
    w.document.querySelector('[data-editor="system"]')?.click();

    for (let i = 0; i < 100 && !w.document.querySelector(`#reportTemplateSelector option[value="${ctBrainTpl.id}"]`); i++) {
      await new Promise(r => setTimeout(r, 25));
    }
    const selector = w.document.getElementById('reportTemplateSelector');
    selector.value = String(ctBrainTpl.id);

    const writeBtn = w.document.getElementById('writeReportWordBtn');
    assert.equal(writeBtn.disabled, false);
    writeBtn.click();

    for (let i = 0; i < 100 && !launchedProtocolUrl; i++) {
      await new Promise(r => setTimeout(r, 25));
    }
    assert.ok(launchedProtocolUrl, 'Write Report button triggers manzouma:// URL');
    const parsedLaunch = parseProtocolUrl(launchedProtocolUrl);
    assert.equal(parsedLaunch.caseId, studyA.id);
    assert.equal(parsedLaunch.serverOrigin, base);
    assert.equal(parsedLaunch.templateId, ctBrainTpl.id);

    // Security check: case-scoped token for studyA CANNOT access studyB
    const crossStudyAttempt = await fetch(`${base}/api/studies/${studyB.id}/word-report`, {
      headers: { Authorization: `Bearer ${parsedLaunch.token}` }
    });
    assert.equal(crossStudyAttempt.status, 401);
  } finally {
    w.close();
  }

  // Subscribe to SSE stream to verify real-time updates on Ctrl+S and Finalize
  const sseEvents = [];
  const sseController = new AbortController();
  const sseResponse = await fetch(`${base}/api/events`, {
    headers: { cookie: admin },
    signal: sseController.signal
  });
  const reader = sseResponse.body.getReader();
  const decoder = new TextDecoder();
  let sseBuffer = '';
  const ssePump = (async () => {
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        sseBuffer += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = sseBuffer.indexOf('\n\n')) !== -1) {
          const rawBlock = sseBuffer.slice(0, idx);
          sseBuffer = sseBuffer.slice(idx + 2);
          const evLine = rawBlock.split('\n').find(l => l.startsWith('event:'));
          const dataLine = rawBlock.split('\n').find(l => l.startsWith('data:'));
          if (evLine) {
            sseEvents.push({
              event: evLine.slice(6).trim(),
              data: dataLine ? JSON.parse(dataLine.slice(5).trim()) : {}
            });
          }
        }
      }
    } catch {}
  })();

  const tempListenerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ris-listener-test-'));
  t.after(() => {
    sseController.abort();
    fs.rmSync(tempListenerDir, { recursive: true, force: true, maxRetries: 5 });
  });

  try {
    let downloadedTemplateHtml = '';
    const sessionResult = await runWordListenerSession(launchedProtocolUrl, {
      fetchImpl: fetch,
      tempDir: tempListenerDir,
      debounceMs: 60,
      lockPollMs: 60,
      logger: { log() {}, error() {} },
      launchEditor: (docxPath, { sessionDir }) => ({
        waitForExit: async () => {
          // 1. Verify downloaded DOCX contains the injected CT Brain template!
          const initialBytes = fs.readFileSync(docxPath);
          downloadedTemplateHtml = await importDocx(initialBytes, sanitizeHtml);
          assert.match(downloadedTemplateHtml, /CT SCAN OF THE BRAIN/i);

          // 2. Simulate Word creating its ~$ lockfile
          const lockFile = path.join(sessionDir, '~$Report_Case.docx');
          fs.writeFileSync(lockFile, 'word-lock');

          // 3. Simulate doctor editing in Word and pressing Ctrl+S (Draft sync)
          const draftBytes = await makeDocx(
            studyA,
            { print_mode: 'preprinted_paper' },
            '<p><strong>CT BRAIN:</strong> Ctrl+S live draft finding — no intracranial bleed.</p>',
            '',
            {}
          );
          fs.writeFileSync(docxPath, draftBytes);

          // Wait long enough for fs.watch debounce + draft upload
          for (let i = 0; i < 60; i++) {
            const current = (await call(`/api/studies/${studyA.id}`, { cookie: doc })).data;
            if (current.status === 'in_progress' && current.report_text.includes('Ctrl+S live draft finding')) {
              break;
            }
            await new Promise(r => setTimeout(r, 40));
          }
          const afterDraft = (await call(`/api/studies/${studyA.id}`, { cookie: doc })).data;
          assert.equal(afterDraft.status, 'in_progress');
          assert.match(afterDraft.report_text, /Ctrl\+S live draft finding/);
          assert.ok(afterDraft.draft_pdf_url, 'Server draft PDF generated on Ctrl+S');

          // 4. Simulate final edit before closing Word + removing ~$ lockfile
          const finalBytes = await makeDocx(
            studyA,
            { print_mode: 'preprinted_paper' },
            '<p><strong>CT BRAIN FINAL:</strong> Normal brain parenchyma and ventricles.</p>',
            '',
            {}
          );
          fs.writeFileSync(docxPath, finalBytes);
          fs.rmSync(lockFile, { force: true });
        }
      }),
      promptFinalize: async () => true
    });

    assert.equal(sessionResult.finalized, true);
    assert.ok(sessionResult.syncCount >= 2, 'Performed both draft and final syncs');

    // Temp session folder cleaned up (no leftover PHI)
    assert.equal(fs.readdirSync(tempListenerDir).length, 0);

    // Study is now completed with electronic signature & server Final PDF linked!
    const completedStudy = (await call(`/api/studies/${studyA.id}`, { cookie: admin })).data;
    assert.equal(completedStudy.status, 'completed');
    assert.equal(completedStudy.signed_by_name, 'د. سارة نبيل');
    assert.ok(completedStudy.final_pdf_path);
    assert.ok(completedStudy.comprehensive_pdf_url);

    const pdfRes = await fetch(`${base}${completedStudy.comprehensive_pdf_url}`, { headers: { cookie: admin } });
    assert.equal(pdfRes.status, 200);
    assert.equal(Buffer.from(await pdfRes.arrayBuffer()).subarray(0, 5).toString('latin1'), '%PDF-');

    // Token was automatically revoked upon Finalize
    const parsedLaunch = parseProtocolUrl(launchedProtocolUrl);
    const replayAttempt = await fetch(`${base}/api/studies/${studyA.id}/word-report`, {
      headers: { Authorization: `Bearer ${parsedLaunch.token}` }
    });
    assert.equal(replayAttempt.status, 401);

    // Wait briefly for SSE events to flush
    for (let i = 0; i < 30 && !sseEvents.some(e => e.event === 'study:report_completed'); i++) {
      await new Promise(r => setTimeout(r, 30));
    }
    assert.ok(sseEvents.some(e => e.event === 'study:updated' && e.data.source === 'word_listener'), 'SSE emitted live word_listener draft update');
    assert.ok(sseEvents.some(e => e.event === 'study:report_completed' && e.data.study_id === studyA.id), 'SSE emitted report_completed');
  } finally {
    sseController.abort();
    await ssePump.catch(() => {});
  }
});
