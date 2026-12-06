'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const pdfjsLib = require('pdfjs-dist/legacy/build/pdf.mjs');

const licensing = require('../lib/licensing');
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

async function extractPdfText(pdfBytes) {
  const doc = await pdfjsLib.getDocument({
    data: new Uint8Array(pdfBytes),
    disableWorker: true,
    useSystemFonts: false
  }).promise;
  try {
    const pages = [];
    for (let i = 1; i <= doc.numPages; i += 1) {
      const page = await doc.getPage(i);
      const tc = await page.getTextContent();
      pages.push(tc.items.map((it) => it.str).join(' '));
    }
    return { numPages: doc.numPages, text: pages.join('\n') };
  } finally {
    await doc.destroy();
  }
}

test('Physio mode licensing, UI transformations, and buildPhysioReportHtml work end-to-end', () => {
  assert.ok(licensing.ALLOWED_FACILITY_MODES.includes('physio'));
  const physioMeta = licensing.getFacilityModeMeta('physio');
  assert.equal(physioMeta.labelAr, 'مركز علاج طبيعي وتأهيل');
  assert.deepEqual(physioMeta.modalities, ['PHYSIO']);
  assert.equal(physioMeta.capabilities.physioRehab, true);
  assert.equal(physioMeta.capabilities.radiologyEditor, false);

  const polyMeta = licensing.getFacilityModeMeta('polyclinic');
  assert.equal(polyMeta.capabilities.physioRehab, true);
  assert.ok(polyMeta.modalities.includes('PHYSIO'));

  // Verify Reception UI in physio & polyclinic modes
  const indexHtml = fs.readFileSync(path.join(ROOT_DIR, 'public/index.html'), 'utf8');
  const indexDom = new JSDOM(indexHtml, { url: 'http://localhost:3000/index.html', runScripts: 'outside-only' });
  runPageScripts(indexDom.window, indexHtml, {
    only: (s) => s.src === 'common.js' || s.src === 'facility-mode.js'
  });

  const fm = indexDom.window.RISFacilityMode;
  const iDoc = indexDom.window.document;

  fm.applyReceptionModeUI(iDoc, { facility_mode: 'physio', license_active: true });
  assert.equal(iDoc.querySelector('[data-modality-pick="PHYSIO"]').classList.contains('hidden'), false);
  assert.equal(iDoc.querySelector('[data-modality-pick="MRI"]').classList.contains('hidden'), true);
  assert.equal(iDoc.getElementById('receptionPhysioPackagesTabBtn').classList.contains('hidden'), false);
  assert.ok(iDoc.getElementById('receptionDebtsTabBtn'));

  fm.applyReceptionModeUI(iDoc, { facility_mode: 'radiology', license_active: true });
  assert.equal(iDoc.getElementById('receptionPhysioPackagesTabBtn').classList.contains('hidden'), true);

  // Verify buildPhysioReportHtml output
  const physioHtml = fm.buildPhysioReportHtml({
    physio_diagnosis: 'Lumbar Disc Prolapse L4-L5',
    physio_session_label: 'جلسة 3 من 12',
    physio_pain_scale: 4,
    physio_rom: 'Lumbar Flexion 75 deg',
    physio_muscle_strength: '4+/5',
    physio_devices: 'TENS + Ultrasound',
    physio_exercises: 'Core Stabilization',
    physio_plan: 'Continue 3 sessions/week'
  });
  assert.match(physioHtml, /Lumbar Disc Prolapse L4-L5/);
  assert.match(physioHtml, /4\s*\/\s*10/);
  assert.match(physioHtml, /TENS \+ Ultrasound/);

  indexDom.window.close();

  // Verify Doctor & Admin markup includes Physio Assessment Studio & Debts Hub
  const doctorHtml = fs.readFileSync(path.join(ROOT_DIR, 'public/doctor.html'), 'utf8');
  assert.match(doctorHtml, /id="physioAssessmentPanel"/);
  assert.match(doctorHtml, /data-dept-switch="physio"/);

  const adminHtml = fs.readFileSync(path.join(ROOT_DIR, 'public/admin.html'), 'utf8');
  assert.match(adminHtml, /id="adminTabDebts"/);
  assert.match(adminHtml, /data-admin-tab="debts"/);
  assert.match(adminHtml, /<option value="PHYSIO">/);
});

test('Physiotherapy packages, 1-click session check-in, structured Physio PDF, and unified debts/claims ledger work end-to-end', { timeout: 120000 }, async (t) => {
  const devKeys = makeEd25519KeyPair();
  const env = await startTestServer(t, {
    RIS_LICENSE_PUBLIC_KEY: devKeys.publicKey
  });

  const admin = await env.login('admin', 'testadmin');

  await env.call('/api/users', {
    cookie: admin,
    method: 'POST',
    expected: 201,
    body: { username: 'rec_physio', full_name: 'أ. ندى الاستقبال', role: 'reception', password: 'recpassword1' }
  });
  await env.call('/api/users', {
    cookie: admin,
    method: 'POST',
    expected: 201,
    body: { username: 'doc_physio', full_name: 'د. طارق أخصائي التأهيل', role: 'doctor', password: 'docpassword1' }
  });
  const reception = await env.login('rec_physio', 'recpassword1');
  const doctor = await env.login('doc_physio', 'docpassword1');

  const hwid = (await env.call('/api/license/status', { cookie: admin })).data.hardware_id;

  // ── 1. Activate RADIOLOGY license first -> verify physio packages are blocked ──
  const radKey = licensing.signLicensePayload(
    { hardware_id: hwid, facility_name: 'مركز النور للأشعة', facility_mode: 'radiology', expires_at: '2030-12-31' },
    devKeys.privateKey
  );
  await env.call('/api/license/activate', { cookie: admin, method: 'POST', body: { license_key: radKey } });

  const blockedPkgInRad = await env.call('/api/physio/packages', {
    cookie: reception,
    method: 'POST',
    expected: 403,
    body: { full_name: 'مريض اختبار', package_name: 'باقة 6 جلسات', total_sessions: 6, total_amount: 900, paid_amount: 300 }
  });
  assert.equal(blockedPkgInRad.data.code, 'CAPABILITY_NOT_LICENSED');

  // ── 2. Activate PHYSIO license -> verify PHYSIO allowed & MRI blocked ──────────
  const physioKey = licensing.signLicensePayload(
    { hardware_id: hwid, facility_name: 'مركز الحياة للعلاج الطبيعي والتأهيل', facility_mode: 'physio', expires_at: '2030-12-31' },
    devKeys.privateKey
  );
  const physioAct = await env.call('/api/license/activate', { cookie: admin, method: 'POST', body: { license_key: physioKey } });
  assert.equal(physioAct.data.license.facility_mode, 'physio');
  assert.deepEqual(physioAct.data.license.allowed_modalities, ['PHYSIO']);

  const mriBlockedInPhysio = await env.call('/api/studies', {
    cookie: reception,
    method: 'POST',
    expected: 403,
    body: { full_name: 'مريض رنين', modality: 'MRI', study_name: 'MRI Spine', price: 900, paid_amount: 900 }
  });
  assert.equal(mriBlockedInPhysio.data.code, 'MODALITY_NOT_LICENSED');

  // ── 3. Create 3-Session Physio Package with Partial Payment (500 / 1200) ───────
  const pkgCreated = (await env.call('/api/physio/packages', {
    cookie: reception,
    method: 'POST',
    expected: 201,
    body: {
      full_name: 'كريم عبد العزيز',
      age: 38,
      gender: 'ذكر',
      phone: '01012345678',
      package_name: 'برنامج تأهيل غضروف قطني 3 جلسات',
      diagnosis_notes: 'Lumbar Disc Herniation L4-L5',
      total_sessions: 3,
      total_amount: 1200,
      paid_amount: 500,
      payment_method: 'Cash'
    }
  })).data;

  assert.match(pkgCreated.package.package_code, /^PKG-\d{8}-\d+$/);
  assert.equal(pkgCreated.package.total_sessions, 3);
  assert.equal(pkgCreated.package.used_sessions, 0);
  assert.equal(pkgCreated.package.remaining_sessions, 3);
  assert.equal(pkgCreated.package.remaining_amount, 700);
  assert.ok(pkgCreated.receipt);
  assert.equal(pkgCreated.receipt.amount, 500);
  assert.match(pkgCreated.receipt.receipt_number, /^RCP-P-/);

  const pkgId = pkgCreated.package.id;

  // Check-in Session 1 -> deducts 1 session, creates PHYSIO study with 0 extra charge, exposes effective_remaining_amount = 700
  const checkIn1 = (await env.call(`/api/physio/packages/${pkgId}/check-in`, {
    cookie: reception,
    method: 'POST',
    expected: 201,
    body: { notes: 'الجلسة الأولى — ألم أسفل الظهر' }
  })).data;
  assert.equal(checkIn1.package.used_sessions, 1);
  assert.equal(checkIn1.package.remaining_sessions, 2);
  assert.equal(checkIn1.low_sessions_alert, true);
  assert.equal(checkIn1.study.modality, 'PHYSIO');
  assert.equal(checkIn1.study.price, 0);
  assert.equal(checkIn1.study.effective_remaining_amount, 700);

  // Specialist completes structured Physiotherapy Progress Report & generates official PDF
  const finalizedPhysio = (await env.call(`/api/studies/${checkIn1.study.id}/report`, {
    cookie: doctor,
    method: 'PUT',
    body: {
      status: 'completed',
      report_text: '<p>Physiotherapy progress note</p>',
      signature_name: 'Dr. Tarek Rehab Specialist',
      clinical_data: {
        department: 'physio',
        physio_diagnosis: 'Lumbar Disc Herniation L4-L5 with Sciatica',
        session_label: 'Session 1 of 3',
        pain_scale: 4,
        rom: 'Lumbar Flexion 70 deg',
        muscle_strength: 'Quadriceps 4/5',
        devices_used: 'TENS + Therapeutic Ultrasound',
        exercises: 'McKenzie Extension + Core Stability',
        progress_plan: 'Continue 2 remaining sessions this week'
      }
    }
  })).data;
  assert.equal(finalizedPhysio.status, 'completed');
  assert.equal(finalizedPhysio.clinical_data.pain_scale, 4);

  const physioPdfResp = await fetch(`${env.base}${finalizedPhysio.final_pdf_url}`, { headers: { cookie: doctor } });
  assert.equal(physioPdfResp.status, 200);
  const physioPdfBytes = await physioPdfResp.arrayBuffer();
  assert.equal(Buffer.from(physioPdfBytes).subarray(0, 7).toString('ascii'), '%PDF-1.');
  const physioPdfParsed = await extractPdfText(physioPdfBytes);
  assert.match(physioPdfParsed.text, /PHYSIOTHERAPY & REHABILITATION/);
  assert.match(physioPdfParsed.text, /Lumbar Disc Herniation L4-L5/);
  assert.match(physioPdfParsed.text, /TENS \+ Therapeutic Ultrasound/);

  // Check-in Session 2 & Session 3 -> exhausts package -> Session 4 is blocked with 409
  const checkIn2 = (await env.call(`/api/physio/packages/${pkgId}/check-in`, { cookie: reception, method: 'POST', expected: 201, body: {} })).data;
  assert.equal(checkIn2.package.remaining_sessions, 1);

  const checkIn3 = (await env.call(`/api/physio/packages/${pkgId}/check-in`, { cookie: reception, method: 'POST', expected: 201, body: {} })).data;
  assert.equal(checkIn3.package.remaining_sessions, 0);
  assert.equal(checkIn3.package.status, 'completed');

  await env.call(`/api/physio/packages/${pkgId}/check-in`, {
    cookie: reception,
    method: 'POST',
    expected: 409,
    body: {}
  });

  // ── 4. Upgrade to POLYCLINIC & Test Unified Debts, Partial Installments & Shift Integrity ──
  const polyKey = licensing.signLicensePayload(
    { hardware_id: hwid, facility_name: 'مجمع الشفاء المتكامل', facility_mode: 'polyclinic', expires_at: 'lifetime' },
    devKeys.privateKey
  );
  await env.call('/api/license/activate', { cookie: admin, method: 'POST', body: { license_key: polyKey } });

  // Register MRI study with partial payment (price 1000, paid 300 -> remaining 700)
  const partialStudy = (await env.call('/api/studies', {
    cookie: reception,
    method: 'POST',
    expected: 201,
    body: {
      full_name: 'أحمد سامي مديونية',
      phone: '01122334455',
      modality: 'MRI',
      study_name: 'MRI Cervical Spine',
      price: 1000,
      original_price: 1000,
      discount_amount: 0,
      paid_amount: 300,
      payment_method: 'Cash'
    }
  })).data;
  assert.equal(partialStudy.remaining_amount, 700);

  // Verify today's cash stats reflect ONLY collected money (500 pkg + 300 study = 800), NOT uncollected debt (1400)!
  const statsBeforeInstallment = (await env.call('/api/stats?period=today', { cookie: reception })).data;
  assert.equal(statsBeforeInstallment.total_collection, 800);
  assert.equal(statsBeforeInstallment.patient_debts_total, 1400); // 700 pkg + 700 study
  assert.equal(statsBeforeInstallment.open_debts_count, 2);

  // Over-collecting beyond remaining balance is rejected with 400
  await env.call('/api/debts/collect', {
    cookie: reception,
    method: 'POST',
    expected: 400,
    body: { study_id: partialStudy.id, amount: 900, payment_method: 'Cash' }
  });

  // Collect partial installment of 400 EGP via InstaPay on the study (remaining becomes 300)
  const collectStudyRes = (await env.call('/api/debts/collect', {
    cookie: reception,
    method: 'POST',
    expected: 201,
    body: { study_id: partialStudy.id, amount: 400, payment_method: 'InstaPay', notes: 'دفعة ثانية عند الاستلام' }
  })).data;
  assert.equal(collectStudyRes.receipt.amount, 400);
  assert.equal(collectStudyRes.receipt.paid_amount_after, 700);
  assert.equal(collectStudyRes.receipt.remaining_amount_after, 300);
  assert.match(collectStudyRes.receipt.receipt_number, /^RCP-S-/);

  // Collect full remaining 700 EGP on the physio package via Cash
  const collectPkgRes = (await env.call('/api/debts/collect', {
    cookie: reception,
    method: 'POST',
    expected: 201,
    body: { package_id: pkgId, amount: 700, payment_method: 'Cash', notes: 'تصفية باقة العلاج الطبيعي' }
  })).data;
  assert.equal(collectPkgRes.receipt.amount, 700);
  assert.equal(collectPkgRes.receipt.remaining_amount_after, 0);
  assert.match(collectPkgRes.receipt.receipt_number, /^RCP-P-/);

  // Verify stats & finance-period reflect exact collected total (800 + 400 + 700 = 1900) with zero double-counting!
  const statsAfterInstallments = (await env.call('/api/stats?period=today', { cookie: reception })).data;
  assert.equal(statsAfterInstallments.total_collection, 1900);
  assert.equal(statsAfterInstallments.patient_debts_total, 300);
  assert.equal(statsAfterInstallments.open_debts_count, 1);

  const finPeriod = (await env.call('/api/admin/finance-period?period=today', { cookie: admin })).data;
  assert.equal(finPeriod.totals.total_collection, 1900);
  assert.equal(finPeriod.totals.cash_collection, 1500); // 500 + 300 + 700 Cash (400 was InstaPay)

  // Verify payments_ledger immutability trigger blocks UPDATE and DELETE
  await assert.rejects(
    env.run(`UPDATE payments_ledger SET amount = 1 WHERE id = 1`),
    /finance_immutable_record/
  );
  await assert.rejects(
    env.run(`DELETE FROM payments_ledger WHERE id = 1`),
    /finance_immutable_record/
  );

  // ── 5. Contracted Entities (Syndicate / Company), Claim Statement PDF & 1-Click Settlement ──
  const entityCreated = (await env.call('/api/contracted-entities', {
    cookie: admin,
    method: 'POST',
    expected: 201,
    body: {
      name: 'نقابة المهندسين — مشروع الرعاية الصحية',
      entity_type: 'syndicate',
      contact_person: 'أ. خالد مسؤول التعاقدات',
      phone: '01200009999',
      discount_percent: 15,
      notes: 'تسوية شهرية بشيك أو تحويل'
    }
  })).data.entity;
  assert.ok(entityCreated.id);

  // Duplicate entity name rejected with 409
  await env.call('/api/contracted-entities', {
    cookie: admin,
    method: 'POST',
    expected: 409,
    body: { name: 'نقابة المهندسين — مشروع الرعاية الصحية', entity_type: 'syndicate' }
  });

  // Book an entity CT study (price 850, patient copay 150 -> entity claim 700)
  const entityStudy = (await env.call('/api/studies', {
    cookie: reception,
    method: 'POST',
    expected: 201,
    body: {
      full_name: 'م. هاني فاروق',
      modality: 'CT',
      study_name: 'CT Chest High Resolution',
      price: 850,
      original_price: 1000,
      discount_amount: 150,
      paid_amount: 150,
      payment_method: 'Cash',
      debtor_type: 'entity',
      contracted_entity_id: entityCreated.id
    }
  })).data;
  assert.equal(entityStudy.debtor_type, 'entity');
  assert.equal(entityStudy.remaining_amount, 700);
  assert.equal(entityStudy.contracted_entity_name, 'نقابة المهندسين — مشروع الرعاية الصحية');

  // Book an entity Physio Package (total 1800, paid 0 -> entity claim 1800)
  const entityPkg = (await env.call('/api/physio/packages', {
    cookie: reception,
    method: 'POST',
    expected: 201,
    body: {
      full_name: 'م. سلمى محسن',
      package_name: 'باقة 12 جلسة تأهيل ركبة',
      total_sessions: 12,
      total_amount: 1800,
      paid_amount: 0,
      debtor_type: 'entity',
      contracted_entity_id: entityCreated.id
    }
  })).data.package;
  assert.equal(entityPkg.remaining_amount, 1800);

  // Verify open debts separates patient_debts_total (300) vs entity_claims_total (700 + 1800 = 2500)
  const openDebts = (await env.call('/api/debts/open', { cookie: admin })).data;
  assert.equal(openDebts.summary.patient_debts_total, 300);
  assert.equal(openDebts.summary.entity_claims_total, 2500);

  // Fetch entity statement
  const stmt = (await env.call(`/api/debts/entities/${entityCreated.id}/statement?period=all`, { cookie: admin })).data;
  assert.equal(stmt.total_amount, 2650);
  assert.equal(stmt.paid_amount, 150);
  assert.equal(stmt.remaining_amount, 2500);
  assert.equal(stmt.open_items_count, 2);

  // Download official Entity Claim PDF
  const claimPdfResp = await fetch(`${env.base}/api/debts/entities/${entityCreated.id}/claim-pdf?period=all`, {
    headers: { cookie: admin }
  });
  assert.equal(claimPdfResp.status, 200);
  assert.match(claimPdfResp.headers.get('content-type') || '', /application\/pdf/);
  const claimPdfBytes = await claimPdfResp.arrayBuffer();
  assert.equal(Buffer.from(claimPdfBytes).subarray(0, 7).toString('ascii'), '%PDF-1.');
  const claimPdfParsed = await extractPdfText(claimPdfBytes);
  assert.match(claimPdfParsed.text, /CLAIM STATEMENT/);
  assert.match(claimPdfParsed.text, /2500\.00 EGP/);

  // Settle the full 2500 EGP entity claim in 1 click
  const settleRes = (await env.call(`/api/debts/entities/${entityCreated.id}/settle`, {
    cookie: admin,
    method: 'POST',
    expected: 201,
    body: {
      period: 'all',
      amount: 2500,
      payment_method: 'InstaPay',
      notes: 'تحويل بنكي تسوية مطالبة نقابة المهندسين'
    }
  })).data;
  assert.equal(settleRes.settled_amount, 2500);

  // Verify entity claims are now 0 and ledger audit log records collector + shift + receipts
  const openAfterSettle = (await env.call('/api/debts/open', { cookie: admin })).data;
  assert.equal(openAfterSettle.summary.entity_claims_total, 0);
  assert.equal(openAfterSettle.summary.patient_debts_total, 300);

  const ledgerAudit = (await env.call('/api/debts/ledger?period=today', { cookie: admin })).data;
  assert.ok(ledgerAudit.ledger.length >= 5);
  assert.ok(ledgerAudit.audit_logs.some((l) => l.reason === 'entity_claim_settled'));
  assert.ok(ledgerAudit.audit_logs.some((l) => l.reason === 'debt_installment_collected'));
});
