'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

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

test('RISDoctorWorkflow date filter controller & query builder handle presets, custom dates, status, and provider filters', () => {
  const dom = new JSDOM(
    `<!DOCTYPE html><html dir="rtl"><body>
      <div id="docDateFilterGroup">
        <button type="button" data-doc-date="today" class="doc-date-btn">اليوم</button>
        <button type="button" data-doc-date="yesterday" class="doc-date-btn">أمس</button>
        <button type="button" data-doc-date="last_7_days" class="doc-date-btn">آخر 7 أيام</button>
        <button type="button" data-doc-date="all" class="doc-date-btn">الكل</button>
      </div>
      <input type="date" id="docCustomDateInput">
      <span id="docActiveDateBadge"></span>
    </body></html>`,
    { url: 'http://localhost:3000/doctor.html', runScripts: 'outside-only' }
  );

  try {
    runPageScripts(dom.window, '<script src="doctor-workflow.js"></script>');
    const wf = dom.window.RISDoctorWorkflow;
    assert.ok(wf);
    assert.equal(wf.normalizeDateFilter(''), 'today');
    assert.equal(wf.normalizeDateFilter('yesterday'), 'yesterday');
    assert.equal(wf.normalizeDateFilter('last_7_days'), 'last_7_days');
    assert.equal(wf.normalizeDateFilter('all'), 'all');
    assert.equal(wf.normalizeDateFilter('custom', '2026-11-18'), '2026-11-18');
    assert.equal(wf.normalizeDateFilter('2026-11-18'), '2026-11-18');

    const qDefault = new URLSearchParams(wf.buildWorklistQuery({
      dateFilter: 'today',
      statusFilter: 'pending',
      modalityFilter: 'CT',
      performingProviderId: '7',
      isAdmin: true
    }));
    assert.equal(qDefault.get('date'), 'today');
    assert.equal(qDefault.get('status'), 'pending');
    assert.equal(qDefault.get('modality'), 'CT');
    assert.equal(qDefault.get('performing_provider_id'), '7');

    // Non-admin does not inject performing_provider_id query param (server enforces session user.id)
    const qDoctor = new URLSearchParams(wf.buildWorklistQuery({
      dateFilter: 'custom',
      customDate: '2026-11-20',
      statusFilter: 'completed',
      performingProviderId: '7',
      isAdmin: false
    }));
    assert.equal(qDoctor.get('date'), '2026-11-20');
    assert.equal(qDoctor.get('status'), 'completed');
    assert.equal(qDoctor.get('performing_provider_id'), null);

    const events = [];
    const toolbar = wf.bindDateFilterToolbar({
      root: dom.window.document,
      initialFilter: 'today',
      onChange: (st) => events.push(st)
    });

    assert.equal(toolbar.getState().effectiveDate, 'today');
    assert.equal(dom.window.document.querySelector('[data-doc-date="today"]').getAttribute('aria-pressed'), 'true');
    assert.equal(dom.window.document.getElementById('docActiveDateBadge').textContent, 'اليوم');

    dom.window.document.querySelector('[data-doc-date="yesterday"]').click();
    assert.equal(events.at(-1).effectiveDate, 'yesterday');
    assert.equal(dom.window.document.querySelector('[data-doc-date="yesterday"]').getAttribute('aria-pressed'), 'true');
    assert.equal(dom.window.document.querySelector('[data-doc-date="today"]').getAttribute('aria-pressed'), 'false');

    const customInput = dom.window.document.getElementById('docCustomDateInput');
    customInput.value = '2026-10-15';
    customInput.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    assert.equal(events.at(-1).effectiveDate, '2026-10-15');
    assert.equal(dom.window.document.getElementById('docActiveDateBadge').textContent, '2026-10-15');
    assert.equal(dom.window.document.querySelector('[data-doc-date="yesterday"]').getAttribute('aria-pressed'), 'false');

    dom.window.document.querySelector('[data-doc-date="all"]').click();
    assert.equal(events.at(-1).effectiveDate, 'all');
    assert.equal(customInput.value, '');
    assert.equal(dom.window.document.getElementById('docActiveDateBadge').textContent, 'الكل');
  } finally {
    dom.window.close();
  }
});

test('Doctor worklist date filter (Today / Yesterday / Last 7 Days / Custom Date / All) integrates with status filter & Polyclinic provider privacy', { timeout: 60000 }, async (t) => {
  const devKeys = makeEd25519KeyPair();
  const env = await startTestServer(t, {
    RIS_LICENSE_PUBLIC_KEY: devKeys.publicKey,
    RIS_SOFFICE_PATH: '/nonexistent/soffice'
  });

  const admin = await env.login('admin', 'testadmin');
  const recUser = (await env.call('/api/users', {
    cookie: admin,
    method: 'POST',
    expected: 201,
    body: { username: 'rec_df', full_name: 'أ. هدى الاستقبال', role: 'reception', password: 'recpassword1' }
  })).data;
  assert.ok(recUser.id);

  const drOne = (await env.call('/api/users', {
    cookie: admin,
    method: 'POST',
    expected: 201,
    body: { username: 'dr_one', full_name: 'د. طارق الأشعة', role: 'doctor', password: 'docpassword1' }
  })).data;
  const drTwo = (await env.call('/api/users', {
    cookie: admin,
    method: 'POST',
    expected: 201,
    body: { username: 'dr_two', full_name: 'د. سلمى العيادة', role: 'doctor', password: 'docpassword2' }
  })).data;

  const reception = await env.login('rec_df', 'recpassword1');
  const drOneCookie = await env.login('dr_one', 'docpassword1');

  const hwid = (await env.call('/api/license/status', { cookie: admin })).data.hardware_id;
  const polyKey = licensing.signLicensePayload(
    { hardware_id: hwid, facility_name: 'مجمع النور الطبي', facility_mode: 'polyclinic', expires_at: '2030-12-31' },
    devKeys.privateKey
  );
  await env.call('/api/license/activate', { cookie: admin, method: 'POST', body: { license_key: polyKey } });

  async function registerCase(fullName, providerId, modality = 'CT', studyName = 'CT Chest') {
    return (await env.call('/api/studies', {
      cookie: reception,
      method: 'POST',
      expected: 201,
      body: {
        full_name: fullName,
        age: 38,
        gender: 'ذكر',
        phone: '01012345678',
        modality,
        study_name: studyName,
        performing_provider_id: providerId,
        price: 400,
        paid_amount: 400,
        payment_method: 'Cash'
      }
    })).data;
  }

  const todayPending = await registerCase('مريض اليوم قيد الانتظار', drOne.id);
  const todayCompleted = await registerCase('مريض اليوم المعتمد', drOne.id);
  const yesterdayPending = await registerCase('مريض الأمس المتبقي', drOne.id);
  const weekPending = await registerCase('مريض الأسبوع الحالي', drOne.id);
  const customOldPending = await registerCase('مريض الشهر الماضي', drOne.id);
  const otherDoctorToday = await registerCase('مريض طبيب آخر اليوم', drTwo.id, 'CLINIC', 'كشف باطنة');

  // Complete todayCompleted so we can verify status=pending vs status=completed vs status=all
  await env.call(`/api/studies/${todayCompleted.id}/report`, {
    cookie: drOneCookie,
    method: 'PUT',
    body: {
      status: 'completed',
      report_text: '<p>Normal chest CT study.</p>',
      signature_name: 'د. طارق الأشعة'
    }
  });

  // Backdate yesterday (-1 day), week (-5 days), and custom old (-18 days) in SQLite
  await env.run(`UPDATE studies SET created_at = datetime('now', '-1 day') WHERE id = ?`, [yesterdayPending.id]);
  await env.run(`UPDATE studies SET created_at = datetime('now', '-5 days') WHERE id = ?`, [weekPending.id]);
  await env.run(`UPDATE studies SET created_at = datetime('now', '-18 days') WHERE id = ?`, [customOldPending.id]);

  const customRow = (await env.all(`SELECT date(created_at, 'localtime') AS ymd FROM studies WHERE id = ?`, [customOldPending.id]))[0];
  const customDateYmd = customRow.ymd;
  assert.match(customDateYmd, /^\d{4}-\d{2}-\d{2}$/);

  // ── Direct API Verification (date + status + provider filter) ──────────────
  const adminOtherToday = (await env.call(`/api/studies?date=today&performing_provider_id=${drTwo.id}`, { cookie: admin })).data;
  assert.deepEqual(adminOtherToday.map((s) => s.id), [otherDoctorToday.id]);

  // ── Full JSDOM Doctor Page Verification (as dr_one) ────────────────────────
  const docHtml = fs.readFileSync(path.join(ROOT_DIR, 'public/doctor.html'), 'utf8');
  const dom = new JSDOM(docHtml, {
    url: `${env.base}/doctor.html`,
    runScripts: 'outside-only',
    pretendToBeVisual: true
  });
  const w = dom.window;
  const pageErrors = [];
  const requestedStudyUrls = [];
  w.addEventListener('error', (ev) => pageErrors.push(String(ev.error || ev.message)));
  w.fetch = (url, opts = {}) => {
    const strUrl = String(url);
    if (strUrl.startsWith('/api/studies?') || strUrl === '/api/studies') {
      requestedStudyUrls.push(strUrl);
    }
    return fetch(new URL(url, env.base), {
      ...opts,
      headers: { ...(opts.headers || {}), cookie: drOneCookie, origin: env.base }
    });
  };
  w.EventSource = class { addEventListener() {} close() {} };

  const renderedIds = () => Array.from(w.document.querySelectorAll('#worklistContainer [data-study-id]'))
    .map((el) => Number(el.dataset.studyId));

  async function waitForIds(expectedIds) {
    const target = [...expectedIds].sort((a, b) => a - b).join(',');
    for (let i = 0; i < 160; i += 1) {
      const curr = renderedIds().sort((a, b) => a - b).join(',');
      if (curr === target) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`Timed out waiting for [${target}], got [${renderedIds().join(',')}]; errors: ${pageErrors.join('; ')}`);
  }

  try {
    runPageScripts(w, docHtml);

    // 1. Default on page open = Today + Pending (only todayPending; hides completed, older days, and drTwo's case)
    await waitForIds([todayPending.id]);
    assert.equal(w.document.querySelector('[data-doc-date="today"]').getAttribute('aria-pressed'), 'true');
    assert.equal(w.document.getElementById('docActiveDateBadge').textContent, 'اليوم');
    assert.ok(requestedStudyUrls.some((u) => u.includes('date=today') && u.includes('status=pending')));

    // 2. Switch status filter to "completed" (معتمد) while staying on Today
    const statusSel = w.document.getElementById('docStatusFilter');
    statusSel.value = 'completed';
    statusSel.dispatchEvent(new w.Event('change', { bubbles: true }));
    await waitForIds([todayCompleted.id]);

    // 3. Switch status filter to "all" (الكل) while on Today -> shows both of drOne's today studies, never drTwo's!
    statusSel.value = 'all';
    statusSel.dispatchEvent(new w.Event('change', { bubbles: true }));
    await waitForIds([todayPending.id, todayCompleted.id]);

    // Reset status filter back to "pending"
    statusSel.value = 'pending';
    statusSel.dispatchEvent(new w.Event('change', { bubbles: true }));
    await waitForIds([todayPending.id]);

    // 4. Click "أمس" (Yesterday) -> fetches date=yesterday&status=pending -> shows only yesterdayPending
    w.document.querySelector('[data-doc-date="yesterday"]').click();
    await waitForIds([yesterdayPending.id]);
    assert.equal(w.document.getElementById('docActiveDateBadge').textContent, 'أمس');
    assert.ok(requestedStudyUrls.some((u) => u.includes('date=yesterday')));

    // 5. Click "آخر 7 أيام" (Last 7 Days) -> shows todayPending + yesterdayPending + weekPending (excludes -18d and drTwo)
    w.document.querySelector('[data-doc-date="last_7_days"]').click();
    await waitForIds([todayPending.id, yesterdayPending.id, weekPending.id]);
    assert.equal(w.document.getElementById('docActiveDateBadge').textContent, 'آخر 7 أيام');
    assert.ok(requestedStudyUrls.some((u) => u.includes('date=last_7_days')));

    // 6. Pick custom calendar date (-18 days) -> shows only customOldPending
    const customInput = w.document.getElementById('docCustomDateInput');
    customInput.value = customDateYmd;
    customInput.dispatchEvent(new w.Event('change', { bubbles: true }));
    await waitForIds([customOldPending.id]);
    assert.equal(w.document.getElementById('docActiveDateBadge').textContent, customDateYmd);
    assert.ok(requestedStudyUrls.some((u) => u.includes(`date=${customDateYmd}`)));

    // 7. Click "الكل" (All dates) + status="all" -> shows all 5 of drOne's cases across all dates, NEVER drTwo's case
    statusSel.value = 'all';
    statusSel.dispatchEvent(new w.Event('change', { bubbles: true }));
    w.document.querySelector('[data-doc-date="all"]').click();
    await waitForIds([
      todayPending.id,
      todayCompleted.id,
      yesterdayPending.id,
      weekPending.id,
      customOldPending.id
    ]);
    assert.equal(customInput.value, '');
    assert.equal(w.document.getElementById('docActiveDateBadge').textContent, 'الكل');
    assert.equal(renderedIds().includes(otherDoctorToday.id), false, 'Polyclinic privacy strictly hides other doctor studies');
    assert.deepEqual(pageErrors, []);
  } finally {
    w.close();
  }
});
