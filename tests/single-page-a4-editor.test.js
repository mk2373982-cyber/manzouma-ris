'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const { PDFDocument, StandardFonts } = require('pdf-lib');
const sharp = require('sharp');
const fetch = require('./helpers/fetch');
const { startTestServer } = require('./helpers/server');
const { runPageScripts } = require('./helpers/page');
const reportDocuments = require('../report-documents');

function waitFor(fn, timeoutMs = 6000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      try {
        if (fn()) return resolve();
      } catch (err) {
        return reject(err);
      }
      if (Date.now() - start >= timeoutMs) {
        return reject(new Error('Timed out waiting for condition'));
      }
      setTimeout(tick, 25);
    };
    tick();
  });
}

async function extractPdfPageTexts(pdfBytes) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const pdf = await pdfjs.getDocument({ data: new Uint8Array(pdfBytes) }).promise;
  try {
    const pages = [];
    for (let i = 1; i <= pdf.numPages; i++) {
      const page = await pdf.getPage(i);
      const content = await page.getTextContent();
      pages.push(content.items.map((item) => item.str).join(' '));
    }
    return pages;
  } finally {
    await pdf.destroy();
  }
}

test('report-documents.js Single-Page Fit Engine: compresses multi-page clinical text + electronic signature into strictly 1 single A4 page with zero dropped lines', async () => {
  const study = {
    id: 101,
    patient_id: 55,
    patient_code: 'PT-0055',
    accession_number: 'ACC-2026-0101',
    full_name: 'محمود عبد الرحمن سالم',
    age: 52,
    gender: 'Male',
    modality: 'MRI',
    study_name: 'MRI Lumbosacral Spine',
    referring_doctor: 'د. طارق نبيل',
    created_at: '2026-12-06T10:30:00Z'
  };
  const settings = {
    center_name_en: 'Al-Amal Diagnostic Center',
    center_name_ar: 'مركز الأمل للأشعة التشخيصية',
    tagline: 'دقة تشخيصية متكاملة',
    address: 'الجيزة - شارع الهرم الرئيسي',
    phones: '01001234567 - 0233445566',
    report_paper_size: 'A4',
    print_mode: 'digital',
    default_doctor_title: 'استشاري الأشعة التشخيصية والتداخلية'
  };

  const lines = Array.from({ length: 54 }, (_, idx) => (
    `LevelLine${String(idx + 1).padStart(2, '0')}: Normal vertebral body height, alignment, marrow signal, and neural foramina without stenosis.`
  ));
  const rawHtml = lines.map((line) => `<p>${line}</p>`).join('') + '<p>IMPRESSION: Unremarkable MRI lumbosacral spine.</p>';

  // Without single-page fit, 55 paragraphs naturally span 2+ pages
  const multiPage = await reportDocuments.renderReport(study, settings, rawHtml, 'د. عمرو الشناوي', null, null, null);
  const multiPageCount = (await PDFDocument.load(multiPage.bytes)).getPageCount();
  assert.ok(multiPageCount >= 2, `Expected >= 2 pages without single-page fit, got ${multiPageCount}`);

  // With data-single-page="1", report-documents.js fits the entire report + signature onto strictly 1 page
  const singlePageHtml = `<div data-single-page="1" style="font-size:8.5pt;line-height:1.05">${rawHtml}</div>`;
  const fitted = await reportDocuments.renderReport(study, settings, singlePageHtml, 'د. عمرو الشناوي', null, null, null);
  const fittedPageCount = (await PDFDocument.load(fitted.bytes)).getPageCount();
  assert.equal(fittedPageCount, 1, 'Fitted report with letterhead and signature MUST be strictly 1 page');

  const [page1Text] = await extractPdfPageTexts(fitted.bytes);
  assert.match(page1Text, /LevelLine01/);
  assert.match(page1Text, /LevelLine27/);
  assert.match(page1Text, /LevelLine54/);
  assert.match(page1Text, /IMPRESSION/);
  assert.match(page1Text, /Signed by:/);
});

test('Browser Single-Page A4 WYSIWYG Editor + Unified Final Approval: live overflow guard, 1-click Auto-Fit, JPG/PNG/PDF upload button, single-page report + merged attachments, and WhatsApp outbox', { timeout: 60000 }, async (t) => {
  const { base, call, login, all } = await startTestServer(t, { RIS_SOFFICE_PATH: '/nonexistent/soffice' });
  const admin = await login('admin', 'testadmin');
  await call('/api/users', {
    cookie: admin,
    method: 'POST',
    expected: 201,
    body: {
      username: 'dr_single_page',
      password: 'Password123!',
      full_name: 'د. حسام الدين فؤاد',
      role: 'doctor'
    }
  });
  const doctor = await login('dr_single_page', 'Password123!');
  // This test asserts the unified-PDF/outbox handoff bytes, not authorization.
  // Releasing a draft PDF is the share_documents capability (doctors do NOT get
  // it by default), so grant it explicitly instead of weakening the gate.
  const [singlePageDoc] = await all("SELECT id FROM users WHERE username = 'dr_single_page'");
  await call(`/api/users/${singlePageDoc.id}/record-permissions`, {
    cookie: admin, method: 'PUT', expected: 200,
    body: { permissions: { share_documents: true } }
  });

  const study = (await call('/api/studies', {
    cookie: admin,
    method: 'POST',
    expected: 201,
    body: {
      full_name: 'ياسمين عادل مصطفى',
      age: 34,
      gender: 'Female',
      phone: '201066778899',
      referring_doctor: 'د. هاني سليم',
      modality: 'CT',
      study_name: 'CT Abdomen & Pelvis with Contrast',
      price: 850,
      paid_amount: 850
    }
  })).data;

  const docHtml = fs.readFileSync(path.resolve(__dirname, '../public/doctor.html'), 'utf8');
  const dom = new JSDOM(docHtml, {
    url: `${base}/doctor.html`,
    runScripts: 'outside-only',
    pretendToBeVisual: true
  });
  const w = dom.window;
  const pageErrors = [];
  w.addEventListener('error', (ev) => pageErrors.push(String(ev.error || ev.message)));
  w.FormData = FormData;
  w.File = File;
  w.Blob = Blob;
  w.AbortController = AbortController;
  w.AbortSignal = AbortSignal;
  w.fetch = (url, opts = {}) => fetch(new URL(url, base), {
    ...opts,
    headers: { ...(opts.headers || {}), cookie: doctor, origin: base }
  });
  w.EventSource = class { addEventListener() {} close() {} };

  // Bridge XHR used by RIS.uploadStudyImagesWithProgress to the live test server
  w.XMLHttpRequest = class {
    constructor() {
      this.headers = {};
      this.upload = { onprogress: null };
      this.status = 0;
      this.responseText = '';
      this.onload = null;
      this.onerror = null;
    }

    open(method, reqUrl) {
      this.method = method;
      this.reqUrl = reqUrl;
    }

    setRequestHeader(k, v) {
      this.headers[k] = v;
    }

    async send(body) {
      try {
        if (typeof this.upload.onprogress === 'function') {
          this.upload.onprogress({ lengthComputable: true, loaded: 50, total: 100 });
        }
        const res = await fetch(new URL(this.reqUrl, base), {
          method: this.method,
          headers: { ...this.headers, cookie: doctor, origin: base },
          body
        });
        this.status = res.status;
        this.responseText = await res.text();
        if (typeof this.upload.onprogress === 'function') {
          this.upload.onprogress({ lengthComputable: true, loaded: 100, total: 100 });
        }
        if (typeof this.onload === 'function') this.onload();
      } catch (err) {
        if (typeof this.onerror === 'function') this.onerror(err);
      }
    }
  };

  try {
    runPageScripts(w, docHtml);
    await waitFor(() => Boolean(w.document.querySelector(`[data-study-id="${study.id}"]`)));
    w.document.querySelector(`[data-study-id="${study.id}"]`).click();

    // Choose built-in browser editor (محرر النظام)
    const sysChoice = w.document.querySelector('[data-editor="system"]');
    assert.ok(sysChoice);
    sysChoice.click();

    // 1. Verify A4 WYSIWYG sheet shows Letterhead, Patient Metadata, Report Editor, Signature, and Footer in place
    const a4Sheet = w.document.getElementById('liveAlamalA4Sheet');
    const headerSlot = w.document.getElementById('paperHeaderSlot');
    const metaSlot = w.document.getElementById('paperMetaSlot');
    const sigSlot = w.document.getElementById('paperSignatureSlot');
    const footerSlot = w.document.getElementById('paperFooterSlot');
    const editor = w.document.getElementById('reportEditor');

    assert.ok(a4Sheet.classList.contains('alamal-a4-sheet'));
    assert.ok(headerSlot.innerHTML.trim().length > 0, 'Center letterhead rendered at top of A4 sheet');
    assert.match(metaSlot.textContent, /ياسمين عادل مصطفى/, 'Patient metadata rendered in A4 sheet');
    assert.ok(sigSlot.classList.contains('is-filled'), 'Doctor electronic signature shown in its real A4 position');
    assert.match(sigSlot.textContent, /د\. حسام الدين فؤاد/);
    assert.ok(footerSlot.innerHTML.trim().length > 0, 'Center footer rendered at bottom of A4 sheet');

    // 2. Verify Real-Time Single-Page Fit Guard + «ضبط تلقائي في صفحة واحدة»
    const overflowBanner = w.document.getElementById('pageOverflowBanner');
    const fitBadge = w.document.getElementById('singlePageFitStatusBadge');
    const autoFitBtn = w.document.getElementById('autoFitSinglePageBtn');

    editor.innerHTML = '<p>Liver and spleen are normal in size and attenuation.</p>';
    editor.dispatchEvent(new w.Event('input', { bubbles: true }));
    assert.equal(overflowBanner.classList.contains('hidden'), true, 'Short report fits within 1 page');
    assert.match(fitBadge.textContent, /ضمن صفحة A4 واحدة/);

    // Type a long 48-paragraph report that exceeds Page 1 boundaries
    const denseParagraphs = Array.from({ length: 48 }, (_, i) => (
      `<p>OrganCheck${String(i + 1).padStart(2, '0')}: Normal parenchymal enhancement, no focal lesion, no free fluid or lymphadenopathy.</p>`
    )).join('') + '<p><b>IMPRESSION:</b> Unremarkable contrast-enhanced CT abdomen and pelvis.</p>';
    editor.innerHTML = denseParagraphs;
    editor.dispatchEvent(new w.Event('input', { bubbles: true }));

    // Guard immediately flags overflow
    assert.equal(overflowBanner.classList.contains('hidden'), false, 'Overflow banner appears immediately when exceeding Page 1');
    assert.equal(a4Sheet.classList.contains('is-overflowing'), true, 'A4 sheet highlights overflow boundary');
    assert.match(fitBadge.textContent, /تجاوز حدود صفحة A4/);

    // Click «ضبط تلقائي في صفحة واحدة»
    assert.match(autoFitBtn.textContent, /ضبط تلقائي في صفحة واحدة/);
    autoFitBtn.click();

    assert.equal(editor.getAttribute('data-single-page'), '1');
    assert.ok(parseFloat(editor.style.fontSize) < 12, `Font size auto-reduced from 12pt to ${editor.style.fontSize}`);
    assert.ok(parseFloat(editor.style.lineHeight) <= 1.35, `Line height auto-tightened to ${editor.style.lineHeight}`);
    assert.equal(overflowBanner.classList.contains('hidden'), true, 'Overflow banner clears after Auto-Fit');
    assert.equal(a4Sheet.classList.contains('is-overflowing'), false);
    assert.match(fitBadge.textContent, /مضبوط في صفحة A4 واحدة/);

    // 3. Verify prominent attachment button inside browser editor & upload JPG + PNG + 2-page PDF
    const attachBtn = w.document.getElementById('editorAttachFilesBtn');
    const bottomAttachBtn = w.document.getElementById('bottomAttachFilesBtn');
    assert.ok(attachBtn && !attachBtn.disabled, 'Prominent attachment upload button enabled in editor toolbar');
    assert.ok(bottomAttachBtn && !bottomAttachBtn.disabled, 'Attachment upload button enabled in action bar');

    let pickerClicked = false;
    const fileInput = w.document.getElementById('docImageFileInput');
    const origClick = fileInput.click.bind(fileInput);
    fileInput.click = () => { pickerClicked = true; origClick(); };
    attachBtn.click();
    assert.equal(pickerClicked, true, 'Clicking إرفاق صور / PDF triggers file input');

    const jpgBytes = await sharp({ create: { width: 320, height: 240, channels: 3, background: '#0f766e' } }).jpeg().toBuffer();
    const pngBytes = await sharp({ create: { width: 320, height: 240, channels: 4, background: { r: 15, g: 59, b: 104, alpha: 1 } } }).png().toBuffer();
    const attachedPdfDoc = await PDFDocument.create();
    const helv = await attachedPdfDoc.embedFont(StandardFonts.Helvetica);
    const pA = attachedPdfDoc.addPage([595.28, 841.89]);
    pA.drawText('Attached Lab PDF Page 1', { x: 72, y: 720, size: 16, font: helv });
    const pB = attachedPdfDoc.addPage([595.28, 841.89]);
    pB.drawText('Attached Lab PDF Page 2', { x: 72, y: 720, size: 16, font: helv });
    const attachedPdfBytes = Buffer.from(await attachedPdfDoc.save());

    const uploadFiles = [
      new File([jpgBytes], 'axial_slice_1.jpg', { type: 'image/jpeg' }),
      new File([pngBytes], 'coronal_slice_2.png', { type: 'image/png' }),
      new File([attachedPdfBytes], 'prior_lab_results.pdf', { type: 'application/pdf' })
    ];
    Object.defineProperty(fileInput, 'files', { value: uploadFiles, configurable: true });
    fileInput.dispatchEvent(new w.Event('change', { bubbles: true }));

    await waitFor(() => w.document.getElementById('editorAttachCountBadge')?.textContent === '3');
    const attachStrip = w.document.getElementById('editorAttachmentsStrip');
    assert.equal(attachStrip.classList.contains('hidden'), false);
    assert.match(attachStrip.textContent, /2 صورة \+ 1 ملف PDF/);

    // 4. Click «اعتماد التقرير (Final)» (#directFinalizeReportBtn)
    const finalizeBtn = w.document.getElementById('directFinalizeReportBtn');
    assert.ok(finalizeBtn && !finalizeBtn.disabled);
    assert.match(finalizeBtn.textContent, /اعتماد التقرير \(Final\)/);
    finalizeBtn.click();

    await waitFor(() => !w.document.getElementById('hdrPrintPdfBtn').classList.contains('hidden'));

    // Verify study record has status=completed, final_pdf_path set, and comprehensive_pdf_url ready
    const completedStudy = (await call(`/api/studies/${study.id}`, { cookie: doctor, expected: 200 })).data;
    assert.equal(completedStudy.status, 'completed');
    assert.equal(completedStudy.report_stage, 'final');
    assert.equal(completedStudy.signed_by_name, 'د. حسام الدين فؤاد');
    assert.ok(completedStudy.final_pdf_path, 'final_pdf_path saved on study record');
    assert.ok(completedStudy.comprehensive_pdf_url, 'Unified comprehensive_pdf_url available');

    // Download the unified Final PDF and verify structure:
    // Page 1 = Complete 48-line signed report with letterhead (strictly 1 page!)
    // Pages 2 & 3 = Merged JPG & PNG study images
    // Pages 4 & 5 = Merged 2-page attached PDF
    const finalPdfRes = await fetch(`${base}${completedStudy.comprehensive_pdf_url}`, {
      headers: { cookie: doctor }
    });
    assert.equal(finalPdfRes.status, 200);
    const finalPdfBytes = Buffer.from(await finalPdfRes.arrayBuffer());
    const finalLoaded = await PDFDocument.load(finalPdfBytes);
    assert.equal(
      finalLoaded.getPageCount(),
      5,
      'Unified Final PDF must have exactly 5 pages: 1 report page + 2 image pages + 2 attached PDF pages'
    );

    const extractedPages = await extractPdfPageTexts(finalPdfBytes);
    assert.match(extractedPages[0], /OrganCheck01/, 'Page 1 starts with report findings');
    assert.match(extractedPages[0], /OrganCheck48/, 'Page 1 contains the very last report finding without spilling to Page 2');
    assert.match(extractedPages[0], /IMPRESSION/, 'Page 1 contains IMPRESSION');
    assert.match(extractedPages[0], /Signed by:/, 'Page 1 contains electronic signature');
    assert.doesNotMatch(extractedPages[1] || '', /OrganCheck/, 'Page 2 is an image attachment page, not spilled report text');
    assert.match(extractedPages[3], /Attached Lab PDF Page 1/, 'Page 4 is page 1 of attached PDF');
    assert.match(extractedPages[4], /Attached Lab PDF Page 2/, 'Page 5 is page 2 of attached PDF');

    // 5. Verify Final PDF was automatically queued into whatsapp_outbox with identical bytes
    const outbox = (await call('/api/whatsapp-outbox', { cookie: doctor, expected: 200 })).data;
    const queuedDraft = (outbox.drafts || []).find((d) => String(d.phone).includes('201066778899'));
    assert.ok(queuedDraft, 'Unified Final PDF automatically queued in whatsapp_outbox');

    const outboxAttachmentRes = await fetch(`${base}/api/whatsapp-outbox/${queuedDraft.id}/attachment`, {
      headers: { cookie: doctor }
    });
    assert.equal(outboxAttachmentRes.status, 200);
    const outboxPdfBytes = Buffer.from(await outboxAttachmentRes.arrayBuffer());
    assert.deepEqual(outboxPdfBytes, finalPdfBytes, 'WhatsApp outbox attachment matches archived Unified Final PDF byte-for-byte');
    assert.deepEqual(pageErrors, []);
  } finally {
    dom.window.close();
  }
});
