// Multi-item visits (Visit / Order): reception registers several studies or
// services in ONE visit, the doctor workstation tabs them per item, and the
// Job Order receipt prints two identical A4 copies listing every item — with
// specialty-aware labels and a receptionist snapshot that never changes.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const sqlite3 = require('sqlite3');
const { JSDOM } = require('jsdom');
const { runPageScripts } = require('./helpers/page');
const testFetch = require('./helpers/fetch');
const { createTestLicenseKeys, activateTestLicense } = require('./helpers/license-fixture');
const nativeFetch = globalThis.fetch;

const root = path.resolve(__dirname, '..');
const read = (...parts) => fs.readFileSync(path.join(root, ...parts), 'utf8');

test('multi-item visit registration groups studies under one Visit/Order with a receptionist snapshot', { timeout: 60000 }, async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ris-visit-'));
  const port = 32000 + Math.floor(Math.random() * 20000);
  const licenseKeys = createTestLicenseKeys();
  const env = {
    ...process.env,
    RIS_LICENSE_ENFORCEMENT: 'true',
    PORT: String(port),
    RIS_LICENSE_PUBLIC_KEY: licenseKeys.publicKey,
    RIS_DB_PATH: path.join(temp, 'db.sqlite'),
    RIS_UPLOADS_DIR: path.join(temp, 'uploads'),
    RIS_BRANDING_DIR: path.join(temp, 'branding'),
    DEFAULT_ADMIN_PASSWORD: 'testadmin',
    DEFAULT_RECEPTION_PASSWORD: 'testrec'
  };
  const child = spawn(process.execPath, ['server.js'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const childClosed = new Promise((resolve) => child.once('close', resolve));
  let output = '';
  child.stdout.on('data', (b) => { output += b; });
  child.stderr.on('data', (b) => { output += b; });
  const base = `http://127.0.0.1:${port}`;
  try {
    let ready = false;
    for (let i = 0; i < 100 && !ready; i += 1) {
      if (child.exitCode !== null) throw new Error(output);
      try { ready = (await nativeFetch(`${base}/api/settings`)).ok; } catch { /* not up yet */ }
      if (!ready) await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(ready, output);

    async function call(url, { cookie, method = 'GET', body, expected = 200 } = {}) {
      const headers = { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) };
      const res = await testFetch(base + url, {
        method,
        headers,
        ...(body ? { body: JSON.stringify(body) } : {})
      });
      const data = await res.json();
      assert.equal(res.status, expected, `${method} ${url}: ${JSON.stringify(data)}\n${output}`);
      return { data, cookie: res.headers.get('set-cookie')?.split(';')[0] };
    }

    const admin = (await call('/api/login', { method: 'POST', body: { username: 'admin', password: 'testadmin' } })).cookie;
    await activateTestLicense(testFetch, base, admin, licenseKeys);
    // A dedicated receptionist with a KNOWN display name for the receipt column.
    await call('/api/users', {
      cookie: admin,
      method: 'POST',
      expected: 201,
      body: { username: 'recvisit', password: 'RecVisit#12345', role: 'reception', full_name: 'نورهان الاستقبال' }
    });
    const rec = (await call('/api/login', { method: 'POST', body: { username: 'recvisit', password: 'RecVisit#12345' } })).cookie;

    // ── 1. One save → two studies of one visit ─────────────────────────────
    const created = (await call('/api/studies', {
      cookie: rec,
      method: 'POST',
      expected: 201,
      body: {
        full_name: 'مريض زيارة متعددة',
        age: 40,
        gender: 'ذكر',
        phone: '01011112222',
        referring_doctor: 'د. تحويل الاختبار',
        items: [
          { modality: 'CT', study_name: 'CT Brain', original_price: 500, discount_amount: 50, price: 450, paid_amount: 400, payment_method: 'Cash' },
          { modality: 'X-Ray', study_name: 'X-Ray Chest', original_price: 150, discount_amount: 0, price: 150, paid_amount: 150, payment_method: 'InstaPay' }
        ]
      }
    })).data;

    assert.equal(Array.isArray(created.items), true);
    assert.equal(created.items.length, 2, 'response must expose every item of the visit');
    const [item1, item2] = created.items;
    assert.equal(created.visit_id, item1.id, 'visit anchor = first item id');
    assert.equal(created.visit_accession_number, item1.accession_number, 'Visit/Order ID = anchor accession');
    assert.notEqual(item1.accession_number, item2.accession_number, 'each study keeps its own Study ID');
    assert.equal(item1.visit_id, item2.visit_id, 'both rows share the same visit_id');
    assert.equal(item1.status, 'waiting');
    assert.equal(item2.status, 'waiting');
    // Independent finances per item + visit totals computed by the server.
    assert.equal(item1.price, 450);
    assert.equal(item1.paid_amount, 400);
    assert.equal(item1.remaining_amount, 50);
    assert.equal(item2.price, 150);
    assert.deepEqual(created.visit_totals, {
      count: 2, original_price: 650, discount_amount: 50, price: 600, paid_amount: 550, remaining_amount: 50
    });

    // ── 2. Receptionist snapshot stored at registration time ───────────────
    const me = (await call('/api/me', { cookie: rec })).data;
    const expectedReceptionist = me.user.full_name || me.user.username;
    assert.equal(item1.receptionist_name, expectedReceptionist, 'receptionist_name comes from the session user');
    assert.equal(item2.receptionist_name, expectedReceptionist);

    // ── 3. Detail endpoint returns visit_items in order + visit totals ─────
    const detail = (await call(`/api/studies/${item2.id}`, { cookie: rec })).data;
    assert.deepEqual(detail.visit_items.map((it) => it.id), [item1.id, item2.id], 'visit_items ordered by id');
    assert.equal(detail.visit_items[0].study_name, 'CT Brain');
    assert.equal(detail.visit_items[1].study_name, 'X-Ray Chest');
    assert.equal(detail.visit_totals.count, 2);
    assert.equal(detail.receptionist_name, expectedReceptionist);

    // ── 4. Worklist rows carry visit names/ids for the doctor + reception ──
    const list = (await call('/api/studies', { cookie: rec })).data;
    const row1 = list.find((s) => s.id === item1.id);
    const row2 = list.find((s) => s.id === item2.id);
    for (const row of [row1, row2]) {
      assert.equal(row.visit_study_count, 2, 'list row knows the visit has 2 items');
      assert.match(String(row.visit_study_names), /CT Brain/);
      assert.match(String(row.visit_study_names), /X-Ray Chest/);
      assert.deepEqual(String(row.visit_study_ids).split(',').map(Number).sort(), [item1.id, item2.id].sort());
    }

    // ── 5. Printing the Job Order locks the WHOLE visit ────────────────────
    const printed = (await call(`/api/studies/${item2.id}/receipt-printed`, { cookie: rec, method: 'POST' })).data;
    assert.equal(printed.receipt_locked, true);
    assert.equal(printed.receipt_printed_count, 1);
    const raw = new sqlite3.Database(env.RIS_DB_PATH, sqlite3.OPEN_READONLY);
    try {
      const visitRows = await new Promise((resolve, reject) => raw.all(
        'SELECT id, visit_id, receptionist_name, created_by, receipt_printed_count FROM studies WHERE id IN (?, ?) ORDER BY id',
        [item1.id, item2.id],
        (err, rows) => (err ? reject(err) : resolve(rows))
      ));
      assert.equal(visitRows.length, 2);
      for (const row of visitRows) {
        assert.equal(row.visit_id, item1.id, 'visit_id persisted for every item');
        assert.equal(row.receptionist_name, expectedReceptionist, 'snapshot persisted');
        assert.equal(Number(row.created_by) > 0, true, 'created_by persisted');
        assert.equal(row.receipt_printed_count, 1, 'receipt print locks every item of the visit');
      }
    } finally {
      await new Promise((resolve) => raw.close(resolve));
    }

    // ── 6. Legacy single-study body keeps working unchanged ────────────────
    const single = (await call('/api/studies', {
      cookie: rec,
      method: 'POST',
      expected: 201,
      body: { full_name: 'حالة مفردة', modality: 'US', study_name: 'Abdominal US', price: 200, paid_amount: 200 }
    })).data;
    assert.equal(single.items.length, 1, 'single-item responses stay compatible');
    assert.equal(single.visit_id, single.id, 'a single study is its own visit');
    assert.equal(single.visit_totals.count, 1);
    assert.equal(single.receptionist_name, expectedReceptionist);
  } finally {
    child.kill('SIGTERM');
    await Promise.race([childClosed, new Promise((r) => setTimeout(r, 5000))]);
  }
});

test('Job Order receipt renders two identical A4 copies with per-item rows, totals and dynamic specialty labels', () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/', runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  w.fetch = async () => new w.Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  try {
    runPageScripts(w, read('public', 'index.html'), { only: (script) => Boolean(script.src) });
    assert.equal(typeof w.RIS.buildThermalReceiptHtml, 'function');
    assert.equal(typeof w.RISFacilityMode, 'object');

    const study = {
      id: 11,
      full_name: 'مريم أحمد',
      age: 33,
      phone: '01000000000',
      accession_number: 'ACC-11',
      visit_accession_number: 'ACC-10',
      created_at: '2026-12-08 14:05:09',
      referring_doctor: 'د. سامي عبد الله',
      receptionist_name: 'نورهان الاستقبال',
      visit_items: [
        { id: 11, modality: 'CT', study_name: 'CT Brain', original_price: 500, discount_amount: 50, paid_amount: 400, remaining_amount: 50, payment_method: 'Cash', receptionist_name: 'نورهان الاستقبال', status: 'waiting' },
        { id: 12, modality: 'X-Ray', study_name: 'X-Ray Chest', original_price: 150, discount_amount: 0, paid_amount: 150, remaining_amount: 0, payment_method: 'InstaPay', receptionist_name: 'نورهان الاستقبال', status: 'completed' }
      ],
      visit_totals: { count: 2, original_price: 650, discount_amount: 50, price: 600, paid_amount: 550, remaining_amount: 50 }
    };
    const cfg = {
      receipt_paper_size: 'a4_split',
      report_paper_size: 'A4',
      print_mode: 'digital_letterhead',
      center_name_ar: 'مركز النور للأشعة',
      center_name_en: 'El-Noor Radiology'
    };

    const html = w.RIS.buildThermalReceiptHtml(study, 1, cfg);
    const host = new JSDOM(`<div id="host">${html}</div>`).window.document;

    // Two IDENTICAL copies split by a dashed cut line on one A4 sheet.
    const copies = host.querySelectorAll('.job-order-copy');
    assert.equal(copies.length, 2, 'patient copy + center copy');
    assert.equal(host.querySelectorAll('.configured-cut').length, 1, 'dashed split between copies');
    assert.equal(host.querySelector('[data-receipt-size]').getAttribute('data-receipt-size'), 'a4_split');
    assert.match(copies[0].textContent, /نسخة المريض/);
    assert.match(copies[1].textContent, /نسخة المركز/);
    // The copy badge is the ONLY difference: strip it and both copies match.
    const strip = (el) => { const c = el.cloneNode(true); c.querySelector('.jo-badge').textContent = ''; return c.innerHTML.replace(/\s+/g, ' '); };
    assert.equal(strip(copies[0]), strip(copies[1]), 'both copies must be identical');

    const text = copies[0].textContent.replace(/\s+/g, ' ');
    // Header: center name | date/time | visit id + copy badge.
    assert.match(text, /مركز النور للأشعة/);
    assert.match(text, /\d{4}\/\d{2}\/\d{2} \| \d{2}:\d{2}:\d{2} [صم]/, 'YYYY/MM/DD | HH:MM:SS AM/PM');
    assert.match(text, /رقم الزيارة: ACC-10/, 'unified Visit/Order id');
    // Document title box.
    assert.match(text, /Job Order/);
    assert.match(text, /ACC-10/);
    // Patient block: name / age + phone.
    assert.match(text, /الاسم: مريم أحمد/);
    assert.match(text, /السن: 33/);
    assert.match(text, /التليفون: 01000000000/);
    // Table: one row per item + receptionist column + payment labels.
    assert.match(text, /المستخدم/);
    assert.match(text, /CT Brain/);
    assert.match(text, /X-Ray Chest/);
    assert.match(text, /نورهان الاستقبال/);
    assert.match(text, /نقدي/);
    assert.match(text, /InstaPay/);
    // Totals row (light-gray) with sums under price/discount/paid/remaining.
    const totalsRow = copies[0].querySelector('.jo-totals');
    assert.ok(totalsRow, 'totals row exists');
    assert.match(totalsRow.textContent, /المجموع/);
    assert.match(totalsRow.textContent, /650/, 'Σ price');
    assert.match(totalsRow.textContent, /50/, 'Σ discount');
    assert.match(totalsRow.textContent, /550/, 'Σ paid');
    assert.match(totalsRow.textContent, /50/, 'Σ remaining');
    // Footer: treating/referring doctor on the right.
    assert.match(text, /الطبيب المعالج: د\. سامي عبد الله/);

    // Specialty-aware labels: active mode drives the item/type column headers.
    const doctorLabel = 'الطبيب المعالج';
    const labelsByMode = {
      radiology: { typeColumnLabel: 'النوع', itemColumnLabel: 'الفحص', treatingDoctorLabel: doctorLabel },
      lab: { typeColumnLabel: 'القسم', itemColumnLabel: 'التحليل', treatingDoctorLabel: doctorLabel },
      clinic: { typeColumnLabel: 'العيادة', itemColumnLabel: 'الكشف / الإجراء', treatingDoctorLabel: doctorLabel },
      physio: { typeColumnLabel: 'القسم', itemColumnLabel: 'الجلسة', treatingDoctorLabel: doctorLabel },
      polyclinic: { typeColumnLabel: 'النوع', itemColumnLabel: 'الفحص / الخدمة', treatingDoctorLabel: doctorLabel }
    };
    for (const [mode, expected] of Object.entries(labelsByMode)) {
      // Spread into a local-realm object: jsdom-realm objects fail deepStrictEqual.
      assert.deepEqual({ ...w.RISFacilityMode.getReceiptLabels(mode) }, expected, `labels for ${mode}`);
    }

    // The receipt header picks the ACTIVE specialty (lab → القسم / التحليل).
    const previousSettings = w.RIS.getCenterSettings;
    w.RIS.getCenterSettings = () => ({ facility_mode: 'lab' });
    try {
      const labHtml = w.RIS.buildThermalReceiptHtml(study, 1, cfg);
      const labHost = new JSDOM(`<div id="host">${labHtml}</div>`).window.document;
      const firstCopy = labHost.querySelector('.job-order-copy');
      const headers = [...firstCopy.querySelectorAll('.jo-table th')].map((th) => th.textContent.trim());
      assert.deepEqual(headers, ['المستخدم', 'القسم', 'التحليل', 'الدفع', 'السعر', 'الخصم', 'مدفوع', 'متبقي'], 'lab specialty headers');
      // Type cells render the specialty's modality label (MODALITY_META.labelAr),
      // e.g. CT → مقطعية, LAB → تحاليل وعينات.
      assert.match(labHost.querySelector('.job-order-copy').textContent, /مقطعية/, 'type cell uses the specialty modality label');
    } finally {
      w.RIS.getCenterSettings = previousSettings;
    }
  } finally {
    dom.window.close();
  }
});

test('doctor workstation opens a visit with per-item tabs, active-item banner and case-list chips', { timeout: 60000 }, async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ris-doctabs-'));
  const port = 32000 + Math.floor(Math.random() * 20000);
  const licenseKeys = createTestLicenseKeys();
  const env = {
    ...process.env,
    RIS_LICENSE_ENFORCEMENT: 'true',
    PORT: String(port),
    RIS_LICENSE_PUBLIC_KEY: licenseKeys.publicKey,
    RIS_DB_PATH: path.join(temp, 'db.sqlite'),
    RIS_UPLOADS_DIR: path.join(temp, 'uploads'),
    RIS_BRANDING_DIR: path.join(temp, 'branding'),
    DEFAULT_ADMIN_PASSWORD: 'testadmin',
    DEFAULT_RECEPTION_PASSWORD: 'testrec'
  };
  const child = spawn(process.execPath, ['server.js'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const childClosed = new Promise((resolve) => child.once('close', resolve));
  let output = '';
  child.stdout.on('data', (b) => { output += b; });
  child.stderr.on('data', (b) => { output += b; });
  const base = `http://127.0.0.1:${port}`;
  let dom = null;
  try {
    let ready = false;
    for (let i = 0; i < 100 && !ready; i += 1) {
      if (child.exitCode !== null) throw new Error(output);
      try { ready = (await nativeFetch(`${base}/api/settings`)).ok; } catch { /* not up yet */ }
      if (!ready) await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(ready, output);

    async function call(url, { cookie, method = 'GET', body, expected = 200 } = {}) {
      const headers = { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) };
      const res = await testFetch(base + url, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
      const data = await res.json();
      assert.equal(res.status, expected, `${method} ${url}: ${JSON.stringify(data)}\n${output}`);
      return { data, cookie: res.headers.get('set-cookie')?.split(';')[0] };
    }

    const admin = (await call('/api/login', { method: 'POST', body: { username: 'admin', password: 'testadmin' } })).cookie;
    await activateTestLicense(testFetch, base, admin, licenseKeys);
    await call('/api/users', {
      cookie: admin,
      method: 'POST',
      expected: 201,
      body: { username: 'docvisit', password: 'DocVisit#12345', role: 'doctor', full_name: 'د. زيارتين' }
    });
    const docCookie = (await call('/api/login', { method: 'POST', body: { username: 'docvisit', password: 'DocVisit#12345' } })).cookie;
    await call('/api/users', {
      cookie: admin,
      method: 'POST',
      expected: 201,
      body: { username: 'reception', full_name: 'موظف الاستقبال', role: 'reception', password: 'testrec1' }
    });
    const rec = (await call('/api/login', { method: 'POST', body: { username: 'reception', password: 'testrec1' } })).cookie;

    const created = (await call('/api/studies', {
      cookie: rec,
      method: 'POST',
      expected: 201,
      body: {
        full_name: 'مريض تبويبات',
        age: 29,
        gender: 'ذكر',
        items: [
          { modality: 'CT', study_name: 'CT Brain', original_price: 500, discount_amount: 0, price: 500, paid_amount: 500 },
          { modality: 'X-Ray', study_name: 'X-Ray Chest', original_price: 150, discount_amount: 0, price: 150, paid_amount: 150 }
        ]
      }
    })).data;
    const [item1, item2] = created.items;

    // ── Boot the real doctor page against the real server ──────────────────
    const docHtml = read('public', 'doctor.html');
    dom = new JSDOM(docHtml, { url: `${base}/doctor.html`, runScripts: 'outside-only', pretendToBeVisual: true });
    const w = dom.window;
    const pageErrors = [];
    w.addEventListener('error', (ev) => pageErrors.push(String(ev.error || ev.message)));
    w.fetch = (url, opts = {}) => testFetch(new URL(String(url), base), {
      ...opts,
      headers: { ...(opts.headers || {}), cookie: docCookie, origin: base }
    });
    w.EventSource = class { addEventListener() {} close() {} };
    w.confirm = () => true;
    w.print = () => {};
    runPageScripts(w, docHtml);

    async function waitFor(predicate, label) {
      for (let i = 0; i < 200; i += 1) {
        const value = predicate();
        if (value) return value;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`Timed out waiting for ${label}; page errors: ${pageErrors.join('; ')}`);
    }

    const rows = await waitFor(() => {
      const found = [...w.document.querySelectorAll('#worklistContainer button[data-study-id]')];
      return found.length ? found : null;
    }, 'worklist rows');
    assert.equal(rows.length, 2, `both visit items appear as worklist rows; errors: ${pageErrors.join('; ')}`);

    // Case list shows every item name of the visit as chips.
    const chips = [...w.document.querySelectorAll('#worklistContainer .visit-chip')].map((c) => c.textContent.trim());
    assert.equal(chips.length, 4, `each of the 2 rows lists both visit items; got: ${JSON.stringify(chips)}`);
    // Chips are numbered like the tabs (1. CT Brain | 2. X-Ray Chest).
    assert.deepEqual([...new Set(chips)].sort(), ['1. CT Brain', '2. X-Ray Chest'].sort(), 'chip names');

    // ── Open item 1 → tabs + prominent active-item banner ──────────────────
    rows.find((r) => Number(r.dataset.studyId) === item1.id).click();
    const tabButtons = await waitFor(
      () => {
        const found = [...w.document.querySelectorAll('#visitStudyTabs [data-visit-tab]')];
        return found.length === 2 ? found : null;
      },
      'two visit tabs'
    );
    // ARIA tab semantics: aria-selected + aria-controls wiring to the panel.
    assert.equal(tabButtons[0].getAttribute('role'), 'tab');
    assert.equal(tabButtons[0].getAttribute('aria-selected'), 'true', 'first tab active after opening item 1');
    assert.equal(tabButtons[0].getAttribute('aria-controls'), 'liveAlamalA4Sheet');
    assert.equal(tabButtons[1].getAttribute('aria-selected'), 'false');
    assert.equal(tabButtons[1].getAttribute('aria-controls'), 'liveAlamalA4Sheet');
    const panel = w.document.getElementById('liveAlamalA4Sheet');
    assert.equal(panel.getAttribute('role'), 'tabpanel');
    assert.equal(panel.getAttribute('aria-labelledby'), `visit-tab-${item1.id}`, 'panel labelled by the active tab');
    assert.ok(tabButtons[0].textContent.includes('CT Brain'));
    assert.ok(tabButtons[1].textContent.includes('X-Ray Chest'));

    const banner = w.document.getElementById('visitActiveItemBanner');
    assert.ok(banner, 'banner exists');
    assert.equal(banner.classList.contains('hidden'), false, 'banner visible for multi-item visit');
    assert.equal(w.document.getElementById('visitActiveItemNo').textContent.trim(), 'عنصر 1 من 2');
    assert.equal(w.document.getElementById('visitActiveItemName').textContent.trim(), 'CT Brain');
    assert.equal(w.document.getElementById('visitActiveItemType').textContent.trim(), 'مقطعية');

    // ── Switch to item 2 through its tab ───────────────────────────────────
    tabButtons[1].click();
    await waitFor(
      () => w.document.getElementById('visitActiveItemName')?.textContent.trim() === 'X-Ray Chest',
      'banner switches to item 2'
    );
    const refreshedTabs = [...w.document.querySelectorAll('#visitStudyTabs [data-visit-tab]')];
    assert.equal(refreshedTabs[1].getAttribute('aria-selected'), 'true', 'second tab active after switch');
    assert.equal(refreshedTabs[0].getAttribute('aria-selected'), 'false');
    assert.equal(panel.getAttribute('aria-labelledby'), `visit-tab-${item2.id}`, 'panel label follows the active tab');
    assert.equal(w.document.getElementById('visitActiveItemNo').textContent.trim(), 'عنصر 2 من 2');
    assert.equal(w.document.getElementById('visitActiveItemType').textContent.trim(), 'أشعة عادية');

    assert.equal(pageErrors.length, 0, `no page errors: ${pageErrors.join('; ')}`);
  } finally {
    if (dom) dom.window.close();
    child.kill('SIGTERM');
    await Promise.race([childClosed, new Promise((r) => setTimeout(r, 5000))]);
  }
});

test('reception + doctor UI expose multi-item registration and per-visit tabs', () => {
  // ── Reception: add/remove extra items, live visit totals, items payload ──
  const reception = read('public', 'index.html');
  assert.match(reception, /id="addVisitItemBtn"/, 'add-item button exists');
  assert.match(reception, /\+ إضافة فحص \/ خدمة أخرى/, 'exact add-item button label');
  assert.match(reception, /id="visitItemsContainer"/, 'extra items container');
  assert.match(reception, /id="visitTotalsBar"/, 'live visit totals bar');
  assert.match(reception, /data-remove-item/, 'every added item can be removed before saving');
  assert.match(reception, /collectExtraVisitItems\(\)/, 'submit collects the extra items');
  assert.match(reception, /payload\.items = \[visitItem1, \.\.\.extraVisitItems\]/, 'payload carries ALL visit items');
  assert.match(reception, /visit_accession_number/, 'toast shows the unified Visit/Order id');
    assert.match(reception, /needsVisitDetails = Number\(study\.visit_study_count\) > 1/, 'reprint loads the whole visit for the Job Order');
    assert.match(reception, /Number\(study\.visit_id\) !== Number\(study\.id\)/, 'non-anchor survivors also load visit details');

  // ── Doctor: case-list chips + tabs + prominent active-item banner ───────
  const doctor = read('public', 'doctor.html');
  assert.match(doctor, /id="visitStudyTabs"/, 'tabs container above the report area');
  assert.match(doctor, /id="visitActiveItemBanner"/, 'prominent active-item banner');
  assert.match(doctor, /id="visitActiveItemName"/, 'big active item name');
  assert.match(doctor, /function renderVisitTabs/, 'tab rendering logic');
  assert.match(doctor, /data-visit-tab=/, 'clickable per-item tabs');
  assert.match(doctor, /visit-chip-row/, 'case list shows every visit item name');
  assert.match(doctor, /openVisitSibling/, 'tab switch opens sibling studies (word/images/approve stay per item)');
  assert.match(doctor, /hydrateVisitTabs/, 'visit items hydrated from the detail endpoint');

  // ── Database: additive, migration-safe columns + index ──────────────────
  const dbSrc = read('database.js');
  assert.match(dbSrc, /visit_id INTEGER DEFAULT NULL/, 'CREATE TABLE carries visit_id for fresh installs');
  assert.match(dbSrc, /receptionist_name TEXT NOT NULL DEFAULT ''/, 'receptionist snapshot column');
  assert.match(dbSrc, /created_by INTEGER DEFAULT NULL/, 'creator column');
  assert.match(dbSrc, /ALTER TABLE studies ADD COLUMN visit_id INTEGER DEFAULT NULL/, 'guarded ALTER for existing databases');
  assert.match(dbSrc, /CREATE INDEX IF NOT EXISTS idx_studies_visit/, 'visit index');

  // ── Specialty-aware receipt labels live in the facility mode engine ─────
  const facility = read('public', 'facility-mode.js');
  for (const marker of ['receipt: { typeColumnLabel', 'getReceiptLabels']) {
    assert.ok(facility.includes(marker), `facility-mode.js must expose ${marker}`);
  }
});
