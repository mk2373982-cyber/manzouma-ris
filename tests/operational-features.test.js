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

test('facility-mode.js adapts Performing Provider labels & operational toggles across all 5 facility modes', () => {
  const dom = new JSDOM(
    `<!doctype html><html dir="rtl"><body>
      <label id="performingProviderLabel" for="performing_provider_id"></label>
      <select id="performing_provider_id"><option value="">—</option></select>
      <button id="openShiftZReportModalBtn" type="button"></button>
      <span id="adminModeOperationalSummary"></span>
    </body></html>`,
    { url: 'http://localhost/', runScripts: 'outside-only' }
  );
  runPageScripts(dom.window, '<script src="facility-mode.js"></script>');
  const fm = dom.window.RISFacilityMode;

  assert.equal(fm.getPerformingProviderLabel('radiology'), 'طبيب / أخصائي الأشعة');
  assert.equal(fm.getPerformingProviderLabel('lab'), 'أخصائي السحب / التحليل');
  assert.equal(fm.getPerformingProviderLabel('clinic'), 'الطبيب المعالج');
  assert.equal(fm.getPerformingProviderLabel('physio'), 'أخصائي العلاج الطبيعي');

  // Dynamic Polyclinic label by selected department/modality
  assert.equal(fm.getPerformingProviderLabel('polyclinic', 'CT'), 'طبيب / أخصائي الأشعة');
  assert.equal(fm.getPerformingProviderLabel('polyclinic', 'LAB'), 'أخصائي السحب / التحليل');
  assert.equal(fm.getPerformingProviderLabel('polyclinic', 'CLINIC'), 'الطبيب المعالج');
  assert.equal(fm.getPerformingProviderLabel('polyclinic', 'PHYSIO'), 'أخصائي العلاج الطبيعي');

  // Mandatory performing provider toggle updates DOM label & required attribute
  fm.updatePerformingProviderFieldUI(
    dom.window.document,
    { facility_mode: 'clinic', feature_toggles: { require_performing_provider: true } },
    'CLINIC'
  );
  assert.equal(dom.window.document.getElementById('performingProviderLabel').textContent, 'الطبيب المعالج *');
  assert.equal(dom.window.document.getElementById('performing_provider_id').required, true);

  // Verify admin.html, index.html, and doctor.html expose the new operational sections
  const adminHtml = fs.readFileSync(path.join(ROOT_DIR, 'public/admin.html'), 'utf8');
  assert.match(adminHtml, /تخصيص ميزات التشغيل/);
  assert.match(adminHtml, /data-admin-tab="commissions"/);
  assert.match(adminHtml, /مستحقات الأطباء والأخصائيين/);

  const receptionHtml = fs.readFileSync(path.join(ROOT_DIR, 'public/index.html'), 'utf8');
  assert.match(receptionHtml, /id="performing_provider_id"/);
  assert.match(receptionHtml, /id="shiftZReportModal"/);
  assert.match(receptionHtml, /data-pay-pick="Card"/);
  assert.match(receptionHtml, /data-pay-pick="Wallet"/);

  const doctorHtml = fs.readFileSync(path.join(ROOT_DIR, 'public/doctor.html'), 'utf8');
  assert.match(doctorHtml, /id="docProviderPrivacyBanner"/);
  assert.match(doctorHtml, /id="clinicSmartMacrosBar"/);
  assert.match(doctorHtml, /id="physioSmartMacrosBar"/);
});

test('Operational toggles, Polyclinic queue privacy, commissions & PDF, Z-Report + petty cash, receipt lock & backups work end-to-end', async (t) => {
  const devKeys = makeEd25519KeyPair();
  const env = await startTestServer(t, {
    RIS_LICENSE_PUBLIC_KEY: devKeys.publicKey
  });

  const admin = await env.login('admin', 'testadmin');
  await env.call('/api/admin/manager-pin', {
    cookie: admin,
    method: 'PUT',
    body: { manager_pin: '2468' }
  });

  const recRes = await env.call('/api/users', {
    cookie: admin,
    method: 'POST',
    expected: 201,
    body: { username: 'rec_ops', full_name: 'أ. سارة الاستقبال', role: 'reception', password: 'recpassword1' }
  });
  assert.ok(recRes.data.id);

  const docAlphaRes = await env.call('/api/users', {
    cookie: admin,
    method: 'POST',
    expected: 201,
    body: { username: 'dr_alpha', full_name: 'د. خالد عيادة الباطنة', role: 'doctor', password: 'docpassword1' }
  });
  const docBetaRes = await env.call('/api/users', {
    cookie: admin,
    method: 'POST',
    expected: 201,
    body: { username: 'dr_beta', full_name: 'د. منى أخصائية التأهيل', role: 'doctor', password: 'docpassword2' }
  });
  const drAlphaId = docAlphaRes.data.id;
  const drBetaId = docBetaRes.data.id;

  const reception = await env.login('rec_ops', 'recpassword1');
  const drAlpha = await env.login('dr_alpha', 'docpassword1');
  const drBeta = await env.login('dr_beta', 'docpassword2');

  const hwid = (await env.call('/api/license/status', { cookie: admin })).data.hardware_id;

  // ── 1. Mode-Filtered Admin Feature Toggles (clinic vs polyclinic) ───────────
  const clinicKey = licensing.signLicensePayload(
    { hardware_id: hwid, facility_name: 'عيادة الشفاء التخصصية', facility_mode: 'clinic', expires_at: '2030-12-31' },
    devKeys.privateKey
  );
  await env.call('/api/license/activate', { cookie: admin, method: 'POST', body: { license_key: clinicKey } });

  const clinicSettings = (await env.call('/api/settings', { cookie: admin })).data;
  assert.equal(clinicSettings.facility_mode, 'clinic');
  const clinicToggleKeys = clinicSettings.available_feature_toggles.map((x) => x.key);
  assert.ok(clinicToggleKeys.includes('require_performing_provider'));
  assert.ok(clinicToggleKeys.includes('enable_petty_cash_shifts'));
  // Referring doctor commissions toggle is hidden in pure clinic mode
  assert.equal(clinicToggleKeys.includes('enable_referring_commissions'), false);
  assert.equal(clinicSettings.feature_toggles.strict_provider_privacy, true);

  // Switch to polyclinic mode to test all 4 departments together
  const polyKey = licensing.signLicensePayload(
    { hardware_id: hwid, facility_name: 'مجمع المنظومة الطبي الشامل', facility_mode: 'polyclinic', expires_at: '2030-12-31' },
    devKeys.privateKey
  );
  await env.call('/api/license/activate', { cookie: admin, method: 'POST', body: { license_key: polyKey } });

  // Enable require_performing_provider & block_unpaid_delivery via Admin Toggles
  const saveToggles = await env.call('/api/admin/feature-toggles', {
    cookie: admin,
    method: 'PUT',
    body: {
      feature_toggles: {
        require_performing_provider: true,
        strict_provider_privacy: true,
        block_unpaid_delivery: true
      }
    }
  });
  assert.equal(saveToggles.data.feature_toggles.require_performing_provider, true);
  assert.equal(saveToggles.data.feature_toggles.block_unpaid_delivery, true);

  // Registration without performing_provider_id fails when require_performing_provider = true
  const missingProv = await env.call('/api/studies', {
    cookie: reception,
    method: 'POST',
    expected: 400,
    body: {
      full_name: 'مريض بدون طبيب',
      modality: 'CLINIC',
      study_name: 'كشف باطنة',
      original_price: 300,
      price: 300,
      paid_amount: 300,
      payment_method: 'Cash'
    }
  });
  assert.equal(missingProv.data.code, 'PERFORMING_PROVIDER_REQUIRED');

  // Relax require_performing_provider back to optional while keeping strict_provider_privacy & block_unpaid_delivery
  await env.call('/api/admin/feature-toggles', {
    cookie: admin,
    method: 'PUT',
    body: {
      feature_toggles: {
        require_performing_provider: false,
        strict_provider_privacy: true,
        block_unpaid_delivery: true
      }
    }
  });

  // ── 2. Service-Level Commission Preset + Polyclinic Queue Privacy ───────────
  const presetAlpha = await env.call('/api/presets', {
    cookie: admin,
    method: 'POST',
    expected: 201,
    body: {
      preset_name: 'كشف استشاري باطنة مميز',
      modality: 'CLINIC',
      study_name: 'Consultant Internal Medicine Visit',
      default_price: 500,
      commission_percent: 40,
      commission_fixed: 0,
      referring_commission_percent: 0,
      referring_commission_fixed: 75
    }
  });
  assert.equal(presetAlpha.data.commission_percent, 40);
  assert.equal(presetAlpha.data.referring_commission_fixed, 75);

  // Set default doctor rates (Dr. Alpha = 20%, Dr. Beta = 30%) + Referring Doctor rate (10%)
  await env.call(`/api/users/${drAlphaId}/commission`, {
    cookie: admin,
    method: 'PUT',
    body: { commission_type: 'percentage', commission_value: 20 }
  });
  await env.call(`/api/users/${drBetaId}/commission`, {
    cookie: admin,
    method: 'PUT',
    body: { commission_type: 'percentage', commission_value: 30 }
  });
  await env.call('/api/referring-doctors/commission', {
    cookie: admin,
    method: 'PUT',
    body: { name: 'د. سامي الجراح', specialty: 'جراحة عامة', commission_type: 'percentage', commission_value: 10 }
  });

  // Study 1 -> Assigned to Dr. Alpha (uses presetAlpha: 40% of 500 = 200 EGP; referring fixed = 75 EGP), partial Cash payment (300 of 500)
  const studyAlpha = (await env.call('/api/studies', {
    cookie: reception,
    method: 'POST',
    expected: 201,
    body: {
      full_name: 'أحمد محمود علي',
      age: 42,
      gender: 'ذكر',
      phone: '01012345678',
      referring_doctor: 'د. سامي الجراح',
      modality: 'CLINIC',
      study_name: 'Consultant Internal Medicine Visit',
      performing_provider_id: drAlphaId,
      preset_id: presetAlpha.data.id,
      original_price: 500,
      discount_amount: 0,
      price: 500,
      paid_amount: 300,
      payment_method: 'Cash'
    }
  })).data;
  assert.equal(studyAlpha.performing_provider_id, drAlphaId);

  // Study 2 -> Assigned to Dr. Beta (paid by Card = 400 EGP; referring = 10% of 400 = 40 EGP)
  const studyBeta = (await env.call('/api/studies', {
    cookie: reception,
    method: 'POST',
    expected: 201,
    body: {
      full_name: 'منى سمير حسن',
      age: 35,
      gender: 'أنثى',
      referring_doctor: 'د. سامي الجراح',
      modality: 'LAB',
      study_name: 'Full Metabolic Panel',
      performing_provider_id: drBetaId,
      original_price: 400,
      discount_amount: 0,
      price: 400,
      paid_amount: 400,
      payment_method: 'Card'
    }
  })).data;

  // Study 3 -> Unassigned general pool study (paid by Wallet = 250 EGP)
  const studyUnassigned = (await env.call('/api/studies', {
    cookie: reception,
    method: 'POST',
    expected: 201,
    body: {
      full_name: 'كريم عادل فؤاد',
      modality: 'X-Ray',
      study_name: 'Chest X-Ray',
      original_price: 250,
      discount_amount: 0,
      price: 250,
      paid_amount: 250,
      payment_method: 'Wallet'
    }
  })).data;

  // Queue Privacy Verification:
  // In strict polyclinic privacy, Dr. Alpha ONLY sees studyAlpha (not studyBeta, not unassigned)
  const alphaQueue = (await env.call('/api/studies', { cookie: drAlpha })).data;
  assert.deepEqual(alphaQueue.map((s) => s.id), [studyAlpha.id]);

  // Dr. Beta ONLY sees studyBeta
  const betaQueue = (await env.call('/api/studies', { cookie: drBeta })).data;
  assert.deepEqual(betaQueue.map((s) => s.id), [studyBeta.id]);

  // Direct GET on another doctor's study returns 403 PROVIDER_PRIVACY_LOCKED
  const crossAccess = await env.call(`/api/studies/${studyBeta.id}`, { cookie: drAlpha, expected: 403 });
  assert.equal(crossAccess.data.code, 'PROVIDER_PRIVACY_LOCKED');

  // Admin sees all 3 studies and can filter by ?performing_provider_id=
  const adminAll = (await env.call('/api/studies', { cookie: admin })).data;
  assert.equal(adminAll.length, 3);
  const adminFilteredBeta = (await env.call(`/api/studies?performing_provider_id=${drBetaId}`, { cookie: admin })).data;
  assert.deepEqual(adminFilteredBeta.map((s) => s.id), [studyBeta.id]);

  // ── 3. Physio Package Session Check-in + Smart Macros + Unpaid Delivery Block ─
  const seedMacros = (await env.call('/api/templates/seed-defaults', {
    cookie: drAlpha,
    method: 'POST',
    body: {}
  })).data;
  assert.ok(seedMacros.templates.some((tpl) => tpl.modality === 'CLINIC' && tpl.structured.medications));
  assert.ok(seedMacros.templates.some((tpl) => tpl.modality === 'PHYSIO' && tpl.structured.home_program));

  const customMacro = (await env.call('/api/templates', {
    cookie: drAlpha,
    method: 'POST',
    expected: 201,
    body: {
      modality: 'CLINIC',
      title: 'روشتة ضغط الدم المزمن',
      exam_name: 'Hypertension Follow-up',
      template_scope: 'personal',
      template_body: '<p>Hypertension Rx</p>',
      structured_json: {
        diagnosis: 'Essential Hypertension',
        medications: [{ drug_name: 'Concor 5mg', frequency: 'قرص صباحاً', duration: '30 يوم' }]
      }
    }
  })).data;
  assert.equal(customMacro.structured.diagnosis, 'Essential Hypertension');

  // Create a 4-session Physio Package for 800 EGP (200 EGP / session), paid via InstaPay, check in 1st session for Dr. Beta
  const pkgCreated = (await env.call('/api/physio/packages', {
    cookie: reception,
    method: 'POST',
    expected: 201,
    body: {
      full_name: 'طارق نبيل سليم',
      package_name: 'باقة تأهيل ركبة 4 جلسات',
      total_sessions: 4,
      total_amount: 800,
      paid_amount: 800,
      payment_method: 'InstaPay',
      check_in_now: false
    }
  })).data;

  const checkedInSession = (await env.call(`/api/physio/packages/${pkgCreated.package.id}/check-in`, {
    cookie: reception,
    method: 'POST',
    expected: 201,
    body: { performing_provider_id: drBetaId, notes: 'الجلسة الأولى' }
  })).data;
  const physioSessionStudyId = checkedInSession.study.id;

  // Complete reports for studyAlpha, studyBeta, and physioSessionStudyId
  await env.call(`/api/studies/${studyAlpha.id}/report`, {
    cookie: drAlpha,
    method: 'PUT',
    body: {
      report_text: '<p>Approved clinical prescription</p>',
      status: 'completed',
      expected_report_text: ''
    }
  });
  await env.call(`/api/studies/${studyBeta.id}/report`, {
    cookie: drBeta,
    method: 'PUT',
    body: {
      report_text: '<p>Approved lab report</p>',
      status: 'completed',
      expected_report_text: ''
    }
  });
  await env.call(`/api/studies/${physioSessionStudyId}/report`, {
    cookie: drBeta,
    method: 'PUT',
    body: {
      report_text: '<p>Approved physio session report</p>',
      status: 'completed',
      expected_report_text: ''
    }
  });

  // Unpaid Delivery Block: studyAlpha still has 200 EGP unpaid -> Reception is blocked from comprehensive-pdf!
  const blockedPdfRes = await fetch(`${env.base}/api/studies/${studyAlpha.id}/comprehensive-pdf`, {
    headers: { Cookie: reception }
  });
  assert.equal(blockedPdfRes.status, 403);
  const blockedPdfJson = await blockedPdfRes.json();
  assert.equal(blockedPdfJson.code, 'UNPAID_DELIVERY_BLOCKED');

  // Admin can still access comprehensive-pdf even before debt settlement
  const adminPdfRes = await fetch(`${env.base}/api/studies/${studyAlpha.id}/comprehensive-pdf`, {
    headers: { Cookie: admin }
  });
  assert.equal(adminPdfRes.status, 200);

  // Settle the remaining 200 EGP in Cash -> Reception can now deliver the report AND it records a Cash installment!
  await env.call('/api/debts/collect', {
    cookie: reception,
    method: 'POST',
    expected: 201,
    body: { study_id: studyAlpha.id, amount: 200, payment_method: 'Cash', notes: 'سداد المتبقي عند الاستلام' }
  });
  const unblockedPdfRes = await fetch(`${env.base}/api/studies/${studyAlpha.id}/comprehensive-pdf`, {
    headers: { Cookie: reception }
  });
  assert.equal(unblockedPdfRes.status, 200);

  // ── 4. Commissions Calculation (Service Override + Physio Session + Referring + PDF) ─
  const docSummary = (await env.call('/api/finance/doctors', { cookie: admin })).data;
  const sumAlpha = docSummary.doctors.find((d) => d.id === drAlphaId);
  const sumBeta = docSummary.doctors.find((d) => d.id === drBetaId);
  // Dr. Alpha: presetAlpha overrides 20% user rate -> 40% of 500 = 200 EGP
  assert.equal(sumAlpha.due_amount, 200);
  // Dr. Beta: 30% of 400 (120 EGP) + 30% of 200 physio session value (60 EGP) = 180 EGP
  assert.equal(sumBeta.due_amount, 180);

  const refSummary = (await env.call('/api/referring-doctors/commissions', { cookie: admin })).data;
  const samiRef = refSummary.referring_doctors.find((r) => r.name === 'د. سامي الجراح');
  // Referring Dr. Sami: studyAlpha fixed override (75 EGP) + studyBeta 10% of 400 (40 EGP) = 115 EGP
  assert.equal(samiRef.cases_count, 2);
  assert.equal(samiRef.due_amount, 115);

  const betaStmt = (await env.call(`/api/commissions/statement?kind=performing&provider_id=${drBetaId}`, { cookie: admin })).data;
  assert.equal(betaStmt.cases_count, 2);
  assert.equal(betaStmt.total_revenue, 600);
  assert.equal(betaStmt.total_commission, 180);

  const pdfStmtRes = await fetch(`${env.base}/api/commissions/statement-pdf?kind=performing&provider_id=${drBetaId}`, {
    headers: { Cookie: admin }
  });
  assert.equal(pdfStmtRes.status, 200);
  assert.match(pdfStmtRes.headers.get('content-type') || '', /application\/pdf/);
  const pdfBuf = Buffer.from(await pdfStmtRes.arrayBuffer());
  assert.equal(pdfBuf.subarray(0, 5).toString('latin1'), '%PDF-');
  const extracted = await extractPdfText(pdfBuf);
  assert.ok(extracted.numPages >= 1);
  assert.match(extracted.text, /180\.00/);

  // ── 5. Shift Closing (Z-Report) & Petty Cash ────────────────────────────────
  await env.call('/api/daily-expenses', {
    cookie: reception,
    method: 'POST',
    expected: 201,
    body: {
      amount: 65,
      category: 'مستلزمات طبية',
      description: 'شراء سرنجات وقفازات — أ. سارة',
      expense_kind: 'petty_cash'
    }
  });

  const zReport = (await env.call('/api/shifts/z-report', { cookie: reception })).data;
  assert.equal(zReport.has_open_shift, true);
  assert.equal(zReport.by_payment_method.Cash.amount, 500);
  assert.equal(zReport.by_payment_method.Card.amount, 400);
  assert.equal(zReport.by_payment_method.Wallet.amount, 250);
  assert.equal(zReport.by_payment_method.InstaPay.amount, 800);
  assert.equal(zReport.cash_breakdown.cash_initial, 300);
  assert.equal(zReport.cash_breakdown.cash_debt_installments, 200);
  assert.equal(zReport.petty_cash_total, 65);
  // Net drawer cash = (300 initial + 200 debt installment) - 65 petty cash = 435 EGP!
  assert.equal(zReport.net_drawer_cash, 435);

  const closedZ = (await env.call('/api/shifts/handover-close', {
    cookie: reception,
    method: 'POST',
    body: { handed_amount: 435, manager_pin: '2468', note: 'تسليم وردية صباحية مطابق' }
  })).data;
  assert.equal(closedZ.has_open_shift, false);
  assert.equal(closedZ.shift.handed_amount, 435);
  assert.equal(closedZ.shift.difference, 0);

  // ── 6. Post-Receipt-Print Locking & Strict Audit Log + Auto-Backups ─────────
  const printedResp = (await env.call(`/api/studies/${studyUnassigned.id}/receipt-printed`, {
    cookie: reception,
    method: 'POST',
    body: {}
  })).data;
  assert.equal(printedResp.receipt_locked, true);
  assert.equal(printedResp.receipt_printed_count, 1);

  // Reception cannot edit price/discount after receipt print EVEN WITH valid manager_pin!
  const blockedEdit = await env.call(`/api/studies/${studyUnassigned.id}/edit-details`, {
    cookie: reception,
    method: 'PUT',
    expected: 403,
    body: {
      original_price: 250,
      discount_amount: 100,
      manager_pin: '2468',
      reason: 'محاولة خصم بعد طباعة الإيصال'
    }
  });
  assert.equal(blockedEdit.data.code, 'RECEIPT_LOCKED');

  // Reception cannot delete the study after receipt print EVEN WITH valid manager_pin!
  const blockedDelete = await env.call(`/api/studies/${studyUnassigned.id}`, {
    cookie: reception,
    method: 'DELETE',
    expected: 403,
    body: { manager_pin: '2468', reason: 'محاولة حذف بعد الطباعة' }
  });
  assert.equal(blockedDelete.data.code, 'RECEIPT_LOCKED');

  // Admin CAN edit price after receipt print
  const adminEditOk = await env.call(`/api/studies/${studyUnassigned.id}/edit-details`, {
    cookie: admin,
    method: 'PUT',
    body: {
      original_price: 250,
      discount_amount: 25,
      paid_amount: 225,
      expected_paid_amount: 250,
      reason: 'خصم معتمد من المدير العام'
    }
  });
  assert.equal(adminEditOk.data.study.price, 225);

  // Verify blocked attempts were logged in audit logs!
  const auditLogs = (await env.call('/api/admin/audit-logs', { cookie: admin })).data.logs;
  assert.ok(auditLogs.some((l) => l.reason === 'blocked_price_edit_after_receipt_print'));
  assert.ok(auditLogs.some((l) => l.reason === 'blocked_delete_after_receipt_print'));

  // Automated Daily Backup & Manual Snapshot Verification
  const backupsList = (await env.call('/api/admin/backups', { cookie: admin })).data;
  assert.equal(backupsList.auto_backup_enabled, true);
  assert.equal(backupsList.has_today_backup, true);
  assert.ok(backupsList.backups.length >= 1);

  const manualSnap = (await env.call('/api/admin/backups/run-now', {
    cookie: admin,
    method: 'POST',
    expected: 201,
    body: {}
  })).data;
  assert.match(manualSnap.filename, /^radiology-manual-\d{4}-\d{2}-\d{2}-\d{6}\.db$/);

  const dlSnap = await fetch(`${env.base}/api/admin/backups/${encodeURIComponent(manualSnap.filename)}`, {
    headers: { Cookie: admin }
  });
  assert.equal(dlSnap.status, 200);
  const sqliteHeader = Buffer.from(await dlSnap.arrayBuffer()).subarray(0, 15).toString('latin1');
  assert.equal(sqliteHeader, 'SQLite format 3');
});
