'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { JSDOM } = require('jsdom');
const fetch = require('./helpers/fetch');
const { startTestServer } = require('./helpers/server');

test('Phase 1: finalizing report saves server PDF as single source of truth, links final_pdf_path, and auto-queues WhatsApp outbox', { timeout: 60000 }, async t => {
  const uploadsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ris-p1-uploads-'));
  t.after(() => fs.rmSync(uploadsRoot, { recursive: true, force: true, maxRetries: 5 }));
  const { base, call, login, all, run } = await startTestServer(t, {
    RIS_SOFFICE_PATH: '/nonexistent/soffice',
    RIS_UPLOADS_DIR: uploadsRoot
  });
  const admin = await login('admin', 'testadmin');
  await call('/api/users', {
    cookie: admin,
    method: 'POST',
    expected: 201,
    body: { username: 'doc_p1', role: 'doctor', full_name: 'د. أحمد سامي', password: 'docpassword123' }
  });
  const doc = await login('doc_p1', 'docpassword123');
  // This test asserts byte fidelity of the outbox handoff, not authorization.
  // Releasing a draft PDF is the share_documents capability, which doctors do
  // NOT get by default, so grant it explicitly here.
  const [docRow] = await all("SELECT id FROM users WHERE username = 'doc_p1'");
  await call(`/api/users/${docRow.id}/record-permissions`, {
    cookie: admin, method: 'PUT', expected: 200,
    body: { permissions: { share_documents: true } }
  });

  const created = (await call('/api/studies', {
    cookie: admin,
    method: 'POST',
    expected: 201,
    body: {
      full_name: 'مريض المرحلة الأولى',
      phone: '01012345678',
      modality: 'CT',
      study_name: 'CT Chest',
      price: 500,
      paid_amount: 500
    }
  })).data;

  const approved = (await call(`/api/studies/${created.id}/report`, {
    cookie: doc,
    method: 'PUT',
    expected: 200,
    body: {
      status: 'final',
      report_text: '<p>Normal chest CT examination with clear lung fields.</p>',
      signature_name: 'د. أحمد سامي',
      auto_queue_whatsapp: true
    }
  })).data;

  assert.equal(approved.status, 'completed');
  assert.ok(approved.approved_pdf_revision);
  assert.equal(
    approved.final_pdf_path,
    `uploads/patient_${created.patient_id}_study_${created.id}/approved/${approved.approved_pdf_revision}/comprehensive.pdf`
  );
  assert.equal(approved.final_pdf_url, `/api/studies/${created.id}/comprehensive-pdf`);
  assert.equal(approved.comprehensive_pdf_url, `/api/studies/${created.id}/comprehensive-pdf`);
  assert.ok(approved.whatsapp_outbox?.queued, 'auto_queue_whatsapp queues server PDF into whatsapp-outbox');

  const [dbRow] = await all('SELECT status, approved_pdf_revision, final_pdf_path, signed_by_name FROM studies WHERE id = ?', [created.id]);
  assert.equal(dbRow.status, 'completed');
  assert.equal(dbRow.final_pdf_path, approved.final_pdf_path);
  assert.equal(dbRow.signed_by_name, 'د. أحمد سامي');

  const diskPath = path.join(uploadsRoot, approved.final_pdf_path.replace(/^uploads\//, ''));
  assert.equal(fs.existsSync(diskPath), true);
  const diskBytes = fs.readFileSync(diskPath);
  assert.equal(diskBytes.subarray(0, 5).toString('latin1'), '%PDF-');

  const compRes = await fetch(`${base}${approved.comprehensive_pdf_url}`, { headers: { cookie: admin } });
  assert.equal(compRes.status, 200);
  assert.match(compRes.headers.get('content-disposition') || '', /inline; filename=/);
  const compBytes = Buffer.from(await compRes.arrayBuffer());
  assert.equal(Buffer.compare(compBytes, diskBytes), 0, 'comprehensive-pdf serves exact server PDF');

  const appRes = await fetch(`${base}${approved.approved_pdf_url}`, { headers: { cookie: admin } });
  assert.equal(appRes.status, 200);
  const appBytes = Buffer.from(await appRes.arrayBuffer());
  assert.equal(Buffer.compare(appBytes, diskBytes), 0, 'approved-pdf serves exact server PDF');

  // Verify WhatsApp outbox attachment contains the exact same server-generated PDF bytes
  const outboxList = (await call('/api/whatsapp-outbox', { cookie: doc, expected: 200 })).data;
  assert.equal(outboxList.drafts.length, 1);
  assert.equal(outboxList.drafts[0].phone, '201012345678');
  const outboxPdfRes = await fetch(`${base}/api/whatsapp-outbox/${outboxList.drafts[0].id}/attachment`, { headers: { cookie: doc } });
  assert.equal(outboxPdfRes.status, 200);
  const outboxPdfBytes = Buffer.from(await outboxPdfRes.arrayBuffer());
  assert.equal(Buffer.compare(outboxPdfBytes, diskBytes), 0, 'WhatsApp outbox stores exact server PDF without client re-upload');

  // Verify path traversal protection if final_pdf_path were ever tampered with
  await run('UPDATE studies SET final_pdf_path = ? WHERE id = ?', ['uploads/../../etc/passwd', created.id]);
  const fallbackRes = await fetch(`${base}${approved.comprehensive_pdf_url}`, { headers: { cookie: admin } });
  assert.equal(fallbackRes.status, 200);
  assert.equal(Buffer.compare(Buffer.from(await fallbackRes.arrayBuffer()), diskBytes), 0);
});

test('Phase 1: approved-print viewer queues server PDF to WhatsApp outbox with CSRF protection', { timeout: 60000 }, async t => {
  const { base, call, login } = await startTestServer(t, { RIS_SOFFICE_PATH: '/nonexistent/soffice' });
  const admin = await login('admin', 'testadmin');

  const study = (await call('/api/studies', {
    cookie: admin,
    method: 'POST',
    expected: 201,
    body: {
      full_name: 'مريض نافذة الطباعة',
      phone: '01122334455',
      modality: 'MRI',
      study_name: 'MRI Brain',
      price: 0,
      paid_amount: 0
    }
  })).data;

  // Reject queueing before report is finalized
  await call('/api/whatsapp-outbox/from-study', {
    cookie: admin,
    method: 'POST',
    expected: 409,
    body: { study_id: study.id }
  });

  // Reject CSRF-less POST
  const noCsrf = await fetch(`${base}/api/whatsapp-outbox/from-study`, {
    method: 'POST',
    headers: {
      cookie: admin,
      origin: 'https://evil.example',
      'content-type': 'application/json'
    },
    body: JSON.stringify({ study_id: study.id })
  });
  assert.equal(noCsrf.status, 403);

  const finalized = (await call(`/api/studies/${study.id}/report`, {
    cookie: admin,
    method: 'PUT',
    expected: 200,
    body: {
      status: 'completed',
      report_text: '<p>Unremarkable brain MRI.</p>',
      signature_name: 'Dr. Admin'
    }
  })).data;

  // Test approved-print.js WhatsApp Outbox button in JSDOM
  const html = fs.readFileSync(path.resolve(__dirname, '../public/approved-print.html'), 'utf8');
  const scriptSource = fs.readFileSync(path.resolve(__dirname, '../public/approved-print.js'), 'utf8')
    .replace("import('/vendor/pdfjs/pdf.min.mjs')", 'Promise.resolve(window.__pdfjs)');

  const dom = new JSDOM(html, {
    url: `${base}/approved-print.html?study=${study.id}&revision=${finalized.approved_pdf_revision}`,
    runScripts: 'outside-only',
    pretendToBeVisual: true
  });
  const w = dom.window;
  try {
    w.__pdfjs = {
      GlobalWorkerOptions: {},
      getDocument: () => ({
        promise: Promise.resolve({
          numPages: 1,
          getPage: async () => ({
            getViewport: ({ scale }) => ({ width: 595 * scale, height: 842 * scale }),
            render: () => ({ promise: Promise.resolve() }),
            cleanup() {}
          }),
          destroy: async () => {}
        })
      })
    };
    w.AbortController = AbortController;
    w.AbortSignal = AbortSignal;
    w.HTMLCanvasElement.prototype.getContext = () => ({});
    w.fetch = (url, options = {}) => fetch(new URL(url, base), {
      ...options,
      headers: { ...(options.headers || {}), cookie: admin, origin: base }
    });

    w.eval(scriptSource);
    for (let i = 0; i < 60 && w.document.getElementById('printButton').disabled; i++) {
      await new Promise(r => setTimeout(r, 20));
    }
    const waBtn = w.document.getElementById('whatsappOutboxButton');
    assert.equal(waBtn.hidden, false);
    waBtn.click();
    for (let i = 0; i < 60 && !waBtn.textContent.includes('✓'); i++) {
      await new Promise(r => setTimeout(r, 20));
    }
    assert.match(waBtn.textContent, /صندوق واتساب ✓/);

    const drafts = (await call('/api/whatsapp-outbox', { cookie: admin, expected: 200 })).data.drafts;
    assert.equal(drafts.length, 1);
    assert.equal(drafts[0].phone, '201122334455');
  } finally {
    w.close();
  }
});
