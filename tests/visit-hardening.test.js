// PR #65 CodeRabbit remediation regressions: legacy rebuild with populated
// data, indexed visit lookups, provider-privacy scoping of sibling visit data,
// explicit extra-item pricing, receipt-print authority, Job Order integrity
// (anchor accession, complete copies, print recording) and doctor-view races.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { JSDOM } = require('jsdom');
const { startTestServer } = require('./helpers/server');
const { runPageScripts } = require('./helpers/page');
const testFetch = require('./helpers/fetch');

const root = path.resolve(__dirname, '..');
const read = (...parts) => fs.readFileSync(path.join(root, ...parts), 'utf8');

// ── 1. Legacy populated database: status-constraint rebuild must succeed ────
test('populated pre-visit database survives the status-constraint rebuild with receptionist_name defaulting to empty', { timeout: 60000 }, () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ris-rebuild-'));
  const env = { ...process.env, RIS_DB_PATH: path.join(temp, 'old.sqlite') };
  const script = `
    const db = require('./database');
    (async () => {
      await db.initDatabase();
      if (process.argv[1] === 'prepare') {
        await db.run("INSERT INTO patients (patient_code, full_name, age, gender, phone) VALUES ('PAT-OLD-1','مريض قديم',50,'ذكر','01000000001')");
        const collector = (await db.get("SELECT id FROM users WHERE username='admin'")).id;
        await db.run(\`INSERT INTO studies (accession_number, patient_id, modality, study_name, price, original_price, discount_amount, paid_amount, remaining_amount, payment_method, status, report_text, technician_notes, signed_by_name, refund_amount, collected_by, created_at)
          VALUES ('ACC-OLD-1', 1, 'CT', 'فحص قديم 1', 300, 350, 50, 200, 100, 'Cash', 'completed', '<p>تقرير قديم 1</p>', 'ملاحظة قديمة', 'د. قديم', 0, ?, '2024-03-01 10:00:00')\`, [collector]);
        await db.run(\`INSERT INTO studies (accession_number, patient_id, modality, study_name, price, original_price, discount_amount, paid_amount, remaining_amount, payment_method, status, report_text, signed_by_name, refund_amount, collected_by, created_at)
          VALUES ('ACC-OLD-2', 1, 'X-Ray', 'فحص قديم 2', 120, 120, 0, 0, 120, 'Cash', 'in_progress', '', '', 0, ?, '2024-03-02 11:30:00')\`, [collector]);
        // A pre-visit database has no receptionist snapshot column …
        await db.run('ALTER TABLE studies DROP COLUMN receptionist_name');
        // … and an outdated status CHECK (missing ready_for_review), which
        // forces migrateStudiesStatusConstraintIfNeeded to rebuild the table.
        await db.run('PRAGMA writable_schema = ON');
        await db.run("UPDATE sqlite_master SET sql = replace(sql, char(39)||'ready_for_review'||char(39)||', ', '') WHERE type='table' AND name='studies'");
        await db.run('PRAGMA writable_schema = OFF');
      } else {
        const cols = await db.all('PRAGMA table_info(studies)');
        const rn = cols.find(c => c.name === 'receptionist_name');
        if (!rn) throw Error('receptionist_name column missing after rebuild');
        if (!rn.notnull) throw Error('receptionist_name must stay NOT NULL');
        const rows = await db.all(\`SELECT id, accession_number, study_name, report_text, price, original_price, discount_amount, paid_amount, remaining_amount, status, signed_by_name, refund_amount, receptionist_name, created_at FROM studies ORDER BY id\`);
        if (rows.length !== 2) throw Error('studies lost during rebuild: ' + rows.length);
        const [r1, r2] = rows;
        if (r1.accession_number !== 'ACC-OLD-1' || r2.accession_number !== 'ACC-OLD-2') throw Error('identifiers lost');
        if (r1.id !== 1 || r2.id !== 2) throw Error('study ids not preserved');
        if (r1.report_text !== '<p>تقرير قديم 1</p>') throw Error('report lost: ' + r1.report_text);
        if (Number(r1.price) !== 300 || Number(r1.original_price) !== 350 || Number(r1.discount_amount) !== 50
          || Number(r1.paid_amount) !== 200 || Number(r1.remaining_amount) !== 100) throw Error('money lost: ' + JSON.stringify(r1));
        if (Number(r2.paid_amount) !== 0 || Number(r2.remaining_amount) !== 120) throw Error('money lost row2');
        if (r1.signed_by_name !== 'د. قديم') throw Error('signature lost');
        if (r1.status !== 'completed' || r2.status !== 'in_progress') throw Error('statuses lost');
        if (r1.created_at !== '2024-03-01 10:00:00') throw Error('created_at lost: ' + r1.created_at);
        if (r1.receptionist_name !== '' || r2.receptionist_name !== '') throw Error('receptionist_name not backfilled to empty: ' + JSON.stringify([r1.receptionist_name, r2.receptionist_name]));
        const meta = await db.get("SELECT sql FROM sqlite_master WHERE type='table' AND name='studies'");
        if (!meta.sql.includes("'ready_for_review'")) throw Error('status rebuild did not run');
        const pays = await db.all('SELECT id, study_id, amount, payment_method FROM study_payments');
        if (pays.length !== 1 || Number(pays[0].id) !== 1 || Number(pays[0].amount) !== 200 || pays[0].payment_method !== 'Cash') throw Error('payment lost: ' + JSON.stringify(pays));
        const fk = await db.all('PRAGMA foreign_key_check');
        if (fk.length) throw Error('foreign keys invalid: ' + JSON.stringify(fk));
      }
      await db.closeConnection();
    })().catch(e => { console.error(e); process.exitCode = 1; });
  `;
  try {
    // prepare → verify → verify again proves the rebuild is idempotent.
    for (const step of ['prepare', 'verify', 'verify']) {
      const result = spawnSync(process.execPath, ['-e', script, step], { cwd: root, env, encoding: 'utf8' });
      assert.equal(result.status, 0, `${step}: ${result.stdout}\n${result.stderr}`);
    }
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

// ── 2. Performance: visit lookups must use the expression index ─────────────
test('visit grouping queries use idx_studies_visit_key instead of full scans', { timeout: 60000 }, () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ris-qplan-'));
  const env = { ...process.env, RIS_DB_PATH: path.join(temp, 'plan.sqlite') };
  const script = `
    const db = require('./database');
    (async () => {
      await db.initDatabase();
      await db.run("INSERT INTO patients (patient_code, full_name) VALUES ('PAT-PLAN','خطة')");
      // Grouped visit (anchor id 1) + a legacy single study (visit_id NULL).
      const collector = (await db.get("SELECT id FROM users WHERE username='admin'")).id;
      await db.run(\`INSERT INTO studies (accession_number, patient_id, modality, study_name, price, paid_amount, status, collected_by, visit_id)
        VALUES ('ACC-P1', 1, 'CT', 'Item One', 100, 100, 'waiting', ?, 1)\`, [collector]);
      await db.run(\`INSERT INTO studies (accession_number, patient_id, modality, study_name, price, paid_amount, status, collected_by, visit_id)
        VALUES ('ACC-P2', 1, 'X-Ray', 'Item Two', 50, 50, 'waiting', ?, 1)\`, [collector]);
      await db.run(\`INSERT INTO studies (accession_number, patient_id, modality, study_name, price, paid_amount, status, collected_by)
        VALUES ('ACC-P3', 1, 'US', 'Legacy Single', 70, 70, 'waiting', ?)\`, [collector]);
      const idx = await db.get("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_studies_visit_key'");
      if (!idx) throw Error('expression index idx_studies_visit_key missing');
      const subPlan = await db.all(\`EXPLAIN QUERY PLAN
        SELECT (SELECT COUNT(*) FROM studies sv WHERE COALESCE(sv.visit_id, sv.id) = COALESCE(s.visit_id, s.id) AND sv.status <> 'cancelled') AS c
        FROM studies s WHERE s.id = 1\`);
      const subLines = subPlan.map(r => r.detail);
      const subSearch = subLines.filter(l => l.includes('sv'));
      if (!subSearch.some(l => l.includes('SEARCH') && l.includes('idx_studies_visit_key'))) {
        throw Error('worklist subquery does not use idx_studies_visit_key: ' + JSON.stringify(subLines));
      }
      if (subSearch.some(l => l.includes('SCAN'))) throw Error('worklist subquery still full-scans: ' + JSON.stringify(subLines));
      const detailPlan = await db.all('EXPLAIN QUERY PLAN SELECT id FROM studies s WHERE COALESCE(s.visit_id, s.id) = ?', [1]);
      const detailLines = detailPlan.map(r => r.detail);
      if (!detailLines.some(l => l.includes('SEARCH') && l.includes('idx_studies_visit_key'))) {
        throw Error('detail sibling lookup does not use idx_studies_visit_key: ' + JSON.stringify(detailLines));
      }
      console.log('SUBQUERY PLAN: ' + JSON.stringify(subLines));
      console.log('DETAIL PLAN: ' + JSON.stringify(detailLines));
      await db.closeConnection();
    })().catch(e => { console.error(e); process.exitCode = 1; });
  `;
  try {
    const result = spawnSync(process.execPath, ['-e', script], { cwd: root, env, encoding: 'utf8' });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /idx_studies_visit_key/);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

// ── 3. Provider privacy, financial validation and receipt authority ─────────
test('provider privacy scopes sibling items, totals and aggregates; extra prices are explicit; receipt printing needs reception/admin', { timeout: 90000 }, async (t) => {
  const env = await startTestServer(t);
  const admin = await env.login('admin', 'testadmin');
  for (const [username, fullName, role] of [
    ['doc_priv_a', 'د. خصوصية أ', 'doctor'],
    ['doc_priv_b', 'د. خصوصية ب', 'doctor'],
    ['rec_priv', 'موظف خصوصية', 'reception']
  ]) {
    await env.call('/api/users', { cookie: admin, method: 'POST', expected: 201, body: { username, full_name: fullName, role, password: 'PrivPass#12345' } });
  }
  const docA = await env.login('doc_priv_a', 'PrivPass#12345');
  const docB = await env.login('doc_priv_b', 'PrivPass#12345');
  const rec = await env.login('rec_priv', 'PrivPass#12345');

  const visit = (await env.call('/api/studies', {
    cookie: rec, method: 'POST', expected: 201,
    body: {
      full_name: 'مرض خصوصية الزيارة', age: 40, gender: 'ذكر', phone: '01012340001',
      items: [
        { modality: 'CT', study_name: 'CT Brain Privacy', original_price: 500, discount_amount: 50, price: 450, paid_amount: 400, payment_method: 'Cash' },
        { modality: 'X-Ray', study_name: 'X-Ray Secret Sibling', original_price: 150, discount_amount: 0, price: 150, paid_amount: 150, payment_method: 'InstaPay' }
      ]
    }
  })).data;
  assert.equal(visit.items.length, 2);
  const [item1, item2] = visit.items;
  // Authorized reassignment moves ONE sibling to another provider.
  await env.run('UPDATE studies SET performing_provider_id = (SELECT id FROM users WHERE username = ?) WHERE id = ?', ['doc_priv_b', item2.id]);

  // ── Doctor A: sibling details, amounts and identifiers are scoped out ─────
  const detailA = (await env.call(`/api/studies/${item1.id}`, { cookie: docA })).data;
  assert.deepEqual(detailA.visit_items.map((i) => i.id), [item1.id], 'doctor sees only in-scope siblings');
  assert.equal(detailA.visit_totals.count, 1, 'totals exclude the other-provider sibling');
  assert.equal(Number(detailA.visit_totals.price), 450, 'totals carry only in-scope amounts');
  assert.equal(Number(detailA.visit_totals.paid_amount), 400);
  const detailAStr = JSON.stringify(detailA);
  assert.ok(!detailAStr.includes('X-Ray Secret Sibling'), 'sibling study name must not leak');
  assert.ok(!detailAStr.includes(`"id":${item2.id}`), 'sibling study id must not leak');
  assert.ok(!detailAStr.includes(String(item2.accession_number)), 'sibling accession must not leak');

  // Direct access to the other provider's study stays locked.
  await env.call(`/api/studies/${item2.id}`, { cookie: docA, expected: 403 });

  // ── Worklist aggregates follow the same rule ──────────────────────────────
  const listA = (await env.call('/api/studies', { cookie: docA })).data;
  const rowA = listA.find((s) => s.id === item1.id);
  assert.ok(rowA, 'doctor still sees their own item');
  assert.equal(Number(rowA.visit_study_count), 1, 'aggregate count excludes the other-provider sibling');
  assert.ok(!String(rowA.visit_study_names).includes('X-Ray Secret Sibling'), 'aggregate names exclude the sibling');
  assert.ok(!String(rowA.visit_study_ids).split(',').includes(String(item2.id)), 'aggregate ids exclude the sibling');
  assert.equal(listA.some((s) => s.id === item2.id), false, 'other-provider sibling hidden from the worklist');
  // Doctor B sees the sibling they own; under the non-strict policy the
  // unassigned item stays visible too (existing worklist rule).
  const listB = (await env.call('/api/studies', { cookie: docB })).data;
  assert.equal(listB.some((s) => s.id === item2.id), true, 'provider B sees their own study');
  const rowB = listB.find((s) => s.id === item2.id);
  assert.ok(rowB, 'provider B worklist row present');
  assert.equal(listB.some((s) => s.id === item1.id), true, 'unassigned sibling remains visible under non-strict');

  // ── Reception/admin keep the complete visit view ──────────────────────────
  const listRec = (await env.call('/api/studies', { cookie: rec })).data;
  const rowRec = listRec.find((s) => s.id === item1.id);
  assert.equal(Number(rowRec.visit_study_count), 2, 'reception sees the whole visit');
  assert.ok(String(rowRec.visit_study_names).includes('CT Brain Privacy') && String(rowRec.visit_study_names).includes('X-Ray Secret Sibling'));
  const detailRec = (await env.call(`/api/studies/${item1.id}`, { cookie: rec })).data;
  assert.deepEqual(detailRec.visit_items.map((i) => i.id), [item1.id, item2.id]);
  assert.equal(detailRec.visit_totals.count, 2);
  assert.equal(Number(detailRec.visit_totals.price), 600);
  const listAdmin = (await env.call('/api/studies', { cookie: admin })).data;
  assert.equal(Number(listAdmin.find((s) => s.id === item1.id).visit_study_count), 2, 'admin sees the whole visit');

  // ── Extra items require an EXPLICIT original price; explicit 0 is valid ──
  const rejected = await env.call('/api/studies', {
    cookie: rec, method: 'POST', expected: 400,
    body: {
      full_name: 'سعر ناقص', age: 30, gender: 'ذكر',
      items: [
        { modality: 'CT', study_name: 'أول', original_price: 100, discount_amount: 0, price: 100, paid_amount: 100 },
        { modality: 'X-Ray', study_name: 'ثاني بدون سعر أصلي', price: 50, paid_amount: 50 }
      ]
    }
  });
  assert.match(rejected.data.error, /السعر الأصلي مطلوب لكل عنصر إضافي/);
  assert.equal((await env.all('SELECT COUNT(*) AS n FROM studies WHERE study_name = ?', ['ثاني بدون سعر أصلي']))[0].n, 0, 'rejected item must not persist');

  const freebie = (await env.call('/api/studies', {
    cookie: rec, method: 'POST', expected: 201,
    body: {
      full_name: 'خدمة صفرية', age: 30, gender: 'ذكر',
      items: [
        { modality: 'CT', study_name: 'مدفوع كامل', original_price: 100, discount_amount: 0, price: 100, paid_amount: 100 },
        { modality: 'US', study_name: 'مجاني صريح', original_price: 0, discount_amount: 0, price: 0, paid_amount: 0 }
      ]
    }
  })).data;
  assert.equal(freebie.items.length, 2, 'explicit zero-price service accepted');
  assert.deepEqual(freebie.visit_totals, { count: 2, original_price: 100, discount_amount: 0, price: 100, paid_amount: 100, remaining_amount: 0 }, 'visit totals stay accurate');
  const visitRows = await env.all('SELECT id FROM studies WHERE COALESCE(visit_id, id) = ?', [freebie.visit_id]);
  assert.equal(visitRows.length, 2, 'no duplicated studies for the visit');

  // ── Receipt recording requires reception/admin; whole visit locks ────────
  await env.call(`/api/studies/${item1.id}/receipt-printed`, { cookie: docA, method: 'POST', expected: 403 });
  const printed = (await env.call(`/api/studies/${item1.id}/receipt-printed`, { cookie: rec, method: 'POST' })).data;
  assert.equal(printed.receipt_locked, true);
  const lockRows = await env.all('SELECT receipt_printed_count FROM studies WHERE COALESCE(visit_id, id) = ?', [item1.id]);
  assert.equal(lockRows.length, 2, 'receipt lock covers the whole visit');
  assert.ok(lockRows.every((r) => Number(r.receipt_printed_count) === 1), 'every sibling records the print');

  // ── Cancelled siblings leave the authoritative visit set ─────────────────
  await env.run('UPDATE studies SET status = ? WHERE id = ?', ['cancelled', item2.id]);
  const detailAfter = (await env.call(`/api/studies/${item1.id}`, { cookie: rec })).data;
  assert.deepEqual(detailAfter.visit_items.map((i) => i.id), [item1.id], 'cancelled siblings leave the visit projection');
  assert.equal(detailAfter.visit_totals.count, 1, 'cancelled siblings leave the totals');
  const rowAfter = (await env.call('/api/studies', { cookie: rec })).data.find((s) => s.id === item1.id);
  assert.equal(Number(rowAfter.visit_study_count), 1, 'aggregates and detail agree on the cancelled set');
});

// ── 4. Receipt integrity: anchor accession, complete copies, recording ──────
function receiptWindow() {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/', runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  w.fetch = async () => new w.Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  w.html2canvas = async () => ({ width: 10, height: 10, toBlob: (cb) => cb({ arrayBuffer: async () => new Uint8Array([0xff, 0xd8]).buffer }) });
  w.PDFLib = { PDFDocument: {
    create: async () => ({ embedJpg: async () => ({}), addPage: () => ({}), save: async () => new Uint8Array([37, 80, 68, 70]) }),
    load: async () => ({ getPageIndices: () => [0] })
  } };
  runPageScripts(w, read('public', 'index.html'), { only: (script) => Boolean(script.src) });
  return { w, dom };
}
const receiptCfg = { receipt_paper_size: 'a4_split', report_paper_size: 'A4', print_mode: 'digital_letterhead', center_name_ar: 'مركز الاختبار', center_name_en: 'Test Center' };

test('Job Order reprint of a sibling resolves the original Visit/Order accession and stays complete', () => {
  const { w, dom } = receiptWindow();
  try {
    // Shape of GET /api/studies/:id for a SIBLING: visit_items present but no
    // visit_accession_number — the Visit id must be the ANCHOR item's.
    const siblingDetail = {
      id: 12, full_name: 'مريم أحمد', age: 33, phone: '01000000000',
      accession_number: 'ACC-12-SECOND', created_at: '2026-12-08 14:05:09',
      referring_doctor: 'د. سامي', receptionist_name: 'نورهان',
      visit_items: [
        { id: 11, accession_number: 'ACC-10-ANCHOR', modality: 'CT', study_name: 'CT Brain', original_price: 500, discount_amount: 50, paid_amount: 400, remaining_amount: 50, payment_method: 'Cash', receptionist_name: 'نورهان', status: 'waiting' },
        { id: 12, accession_number: 'ACC-12-SECOND', modality: 'X-Ray', study_name: 'X-Ray Chest', original_price: 150, discount_amount: 0, paid_amount: 150, remaining_amount: 0, payment_method: 'InstaPay', receptionist_name: 'نورهان', status: 'waiting' }
      ],
      visit_totals: { count: 2, original_price: 650, discount_amount: 50, price: 600, paid_amount: 550, remaining_amount: 50 }
    };
    const html = w.RIS.buildThermalReceiptHtml(siblingDetail, 1, receiptCfg);
    assert.ok(html.includes('رقم الزيارة: <b>ACC-10-ANCHOR</b>'), 'Visit id = anchor accession on every copy');
    assert.ok(html.includes('ACC-10-ANCHOR</b></span>'), 'title id box shows the anchor too');
    assert.ok(!html.includes('رقم الزيارة: <b>ACC-12-SECOND'), 'sibling accession never becomes the Visit id');
    assert.ok(html.includes('نسخة المريض') && html.includes('نسخة المركز'));

    // Overflow policy: large visits get density classes, both copies keep
    // EVERY item row, and the sheet grows instead of clipping (no fixed height).
    const many = { ...siblingDetail, visit_items: Array.from({ length: 20 }, (_, i) => ({
      id: 100 + i, accession_number: `ACC-X-${i}`, modality: 'CT', study_name: `Study ${i + 1} name`,
      original_price: 10, discount_amount: 0, paid_amount: 10, remaining_amount: 0,
      payment_method: 'Cash', receptionist_name: 'نورهان', status: 'waiting'
    })) };
    const manyHost = new JSDOM(`<div id="host">${w.RIS.buildThermalReceiptHtml(many, 1, receiptCfg)}</div>`).window.document;
    const wrapper = manyHost.querySelector('.configured-wide');
    assert.ok(wrapper.classList.contains('is-ultra'), '20 items use the ultra-dense row style');
    const copies = manyHost.querySelectorAll('.job-order-copy');
    assert.equal(copies.length, 2);
    for (const copy of copies) {
      assert.equal(copy.querySelectorAll('.jo-table tbody tr').length, 21, 'every item row plus totals row present in each copy');
    }
    const mid = { ...siblingDetail, visit_items: many.visit_items.slice(0, 5) };
    const fiveHost = new JSDOM(`<div id="host">${w.RIS.buildThermalReceiptHtml(mid, 1, receiptCfg)}</div>`).window.document;
    assert.ok(!fiveHost.querySelector('.configured-wide').className.includes('is-'), 'typical 2–5 item visits keep the classic density');
    const sixHost = new JSDOM(`<div id="host">${w.RIS.buildThermalReceiptHtml({ ...siblingDetail, visit_items: many.visit_items.slice(0, 6) }, 1, receiptCfg)}</div>`).window.document;
    assert.ok(sixHost.querySelector('.configured-wide').classList.contains('is-compact'), '6+ items switch to compact rows');

    // CSS: min-height growth policy (rows can never cross the cut line or be
    // dropped) — a fixed 297mm height would clip overflowing tables.
    const css = w.document.head.textContent;
    assert.match(css, /\.configured-wide \{width:210mm;min-height:297mm/);
    assert.doesNotMatch(css, /\.configured-wide \{width:210mm;height:297mm/);
    assert.match(css, /\.configured-copy \{min-height:136\.5mm/);
    assert.match(css, /\.jo-table tr \{break-inside:avoid/);
  } finally {
    dom.window.close();
  }
});

test('receipt printing records only after explicit confirmation; cancelled attempts never record', async () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/', runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  const calls = [];
  const jsonResponse = (data) => new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } });
  w.fetch = (url, opts = {}) => {
    const u = String(url);
    calls.push({ method: opts.method || 'GET', url: u, body: typeof opts.body === 'string' ? opts.body : '' });
    if (u.includes('/api/me')) return Promise.resolve(jsonResponse({ csrf_token: '' }));
    if (u.includes('/receipt-printed')) return Promise.resolve(jsonResponse({ study: { receipt_printed_count: 1, receipt_locked: true } }));
    return Promise.resolve(jsonResponse({}));
  };
  w.html2canvas = async () => ({ toBlob: (cb) => cb({ arrayBuffer: async () => new Uint8Array([0xff, 0xd8]).buffer }) });
  w.PDFLib = { PDFDocument: { create: async () => ({ embedJpg: async () => ({}), addPage: () => ({}), save: async () => new Uint8Array([37, 80, 68, 70]) }), load: async () => ({ getPageIndices: () => [0] }) } };
  w.print = () => {}; // window.print() only closes the dialog — never a success signal
  runPageScripts(w, read('public', 'index.html'), { only: (script) => Boolean(script.src) });
  const posts = () => calls.filter((c) => c.method === 'POST' && c.url.includes('/receipt-printed'));
  const waitFor = async (predicate, label) => {
    for (let i = 0; i < 160; i += 1) {
      if (predicate()) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`Timed out waiting for ${label}; calls: ${JSON.stringify(calls)}`);
  };
  try {
    const study = { id: 77, accession_number: 'ACC-77', full_name: 'مريض إيصال', age: 40, price: 300, created_at: '2026-12-08 10:00:00', receptionist_name: 'نورهان' };
    let eventCount = 0;
    w.addEventListener('ris:receipt-printed', () => { eventCount += 1; });

    // ── Confirmed print records exactly once, even if Print is double-clicked.
    let confirmedPrompts = 0;
    w.confirm = () => { confirmedPrompts += 1; return true; };
    await w.RIS.previewThermalReceipt(study, 3, receiptCfg);
    const printBtn = w.document.querySelector('#configuredPrintPreview [data-print]');
    assert.ok(printBtn, 'receipt preview opens with a print button');
    printBtn.click();
    printBtn.click(); // second click in the same tick must not start a second attempt
    await waitFor(() => posts().length >= 1, 'confirmed print recorded');
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(posts().length, 1, 'one print attempt records exactly once (no duplicate from repeated confirmation)');
    assert.equal(confirmedPrompts, 1, 'double-click still asks for confirmation exactly once');
    assert.match(posts()[0].body, /"scope":"visit"/, 'Job Order recording covers the visit');
    assert.match(posts()[0].body, /"printed_visit_total":300/, 'recorded version = the total printed on the paper');
    assert.equal(study.receipt_printed_count, 1, 'study row reflects the recorded print');
    assert.equal(study.receipt_locked, true);
    assert.equal(eventCount, 1, 'ris:receipt-printed notifies the table to refresh');

    // ── Declined confirmation (cancelled dialog) records NOTHING and locks
    //    nothing — and the attempt must actually REACH the prompt.
    let declinedPrompts = 0;
    w.confirm = () => { declinedPrompts += 1; return false; };
    printBtn.click();
    await new Promise((r) => setTimeout(r, 350));
    assert.equal(declinedPrompts, 1, 'the declined print reaches the confirmation prompt');
    assert.equal(posts().length, 1, 'a cancelled/unconfirmed print must not create a receipt record');
    assert.equal(study.receipt_printed_count, 1, 'unconfirmed attempt leaves the count untouched');
    assert.equal(study.receipt_locked, true, 'unconfirmed attempt never locks previously unlocked finances');
    assert.equal(eventCount, 1, 'unconfirmed attempt fires no receipt event');

    // ── Reprint from the SAME preview: the button is re-enabled and the
    //    in-flight guard reset, so a new confirmed attempt records again.
    let reprintPrompts = 0;
    w.confirm = () => { reprintPrompts += 1; return true; };
    printBtn.click();
    await waitFor(() => posts().length >= 2, 'reprint from the same preview recorded');
    assert.equal(reprintPrompts, 1, 'reprint asks for confirmation once');
    assert.equal(posts().length, 2, 'an authorized reprint from the same preview records again');
    assert.equal(eventCount, 2, 'reprint fires the receipt event again');

    // ── The legacy thermal receipt prints ONE study → recording scope is 'study'.
    const thermalCfg = { ...receiptCfg, receipt_paper_size: 'thermal_80mm' };
    const grouped = {
      id: 88, accession_number: 'ACC-88', full_name: 'مريض حراري', age: 30, price: 500,
      visit_items: [
        { id: 88, accession_number: 'ACC-88', study_name: 'CT One', price: 500, paid_amount: 500, remaining_amount: 0, modality: 'CT', status: 'waiting' },
        { id: 89, accession_number: 'ACC-89', study_name: 'X-Ray Two', price: 150, paid_amount: 150, remaining_amount: 0, modality: 'X-Ray', status: 'waiting' }
      ]
    };
    await w.RIS.previewThermalReceipt(grouped, 4, thermalCfg);
    const thermalBtn = w.document.querySelector('#configuredPrintPreview [data-print]');
    w.confirm = () => true;
    thermalBtn.click();
    await waitFor(() => posts().length >= 3, 'thermal print recorded');
    assert.match(posts()[2].body, /"scope":"study"/, 'thermal single-study receipt locks only the study it printed');

    // ── Reprint from the SAME thermal preview works too (guard resets).
    thermalBtn.click();
    await waitFor(() => posts().length >= 4, 'thermal reprint from the same preview recorded');
    assert.match(posts()[3].body, /"scope":"study"/, 'thermal reprint still records study scope');
  } finally {
    dom.window.close();
  }
});

test('reception refuses to print an incomplete Job Order when visit details fail to load', () => {
  const src = read('public', 'index.html');
  const start = src.indexOf("action === 'receipt'");
  const preview = src.indexOf('RIS.previewThermalReceipt(receiptStudy', start);
  assert.ok(start > 0 && preview > start, 'receipt action wires the visit-details load');
  const block = src.slice(start, preview);
  assert.match(block, /تعذر تحميل عناصر الزيارة/, 'load failure shows a clear Arabic error');
  assert.match(block, /بيانات الزيارة غير مكتملة/, 'incomplete visit payload is rejected');
  assert.ok((block.match(/return;/g) || []).length >= 2, 'both failure paths abort before any print');
  // A surviving non-anchor item (visit_id ≠ id, count may be 1 after the
  // anchor was cancelled) must still fetch the authoritative visit details.
  assert.match(block, /Number\(study\.visit_id\) !== Number\(study\.id\)/, 'non-anchor survivors load visit details too');
  // Extra items: explicit price required in the UI as well as the API.
  assert.match(src, /data-item-original[^>]*required/);
  assert.ok((src.match(/assertExtraVisitItemsValid\(\)/g) || []).length >= 2, 'submit validates every extra item price');
});

// ── 5. Doctor view: navigation races + stale hydration merge ───────────────
test('a delayed sibling fetch never steals a newer selection; hydration merge preserves newer reports', { timeout: 90000 }, async (t) => {
  const env = await startTestServer(t);
  const admin = await env.login('admin', 'testadmin');
  await env.call('/api/users', { cookie: admin, method: 'POST', expected: 201, body: { username: 'doc_race', full_name: 'د. سباق', role: 'doctor', password: 'RacePass#12345' } });
  const docCookie = await env.login('doc_race', 'RacePass#12345');

  const visit = (await env.call('/api/studies', {
    cookie: admin, method: 'POST', expected: 201,
    body: {
      full_name: 'مرض السباق', age: 35, gender: 'ذكر',
      items: [
        { modality: 'CT', study_name: 'CT Race One', original_price: 100, discount_amount: 0, price: 100, paid_amount: 100 },
        { modality: 'X-Ray', study_name: 'X-Ray Race Two', original_price: 50, discount_amount: 0, price: 50, paid_amount: 50 }
      ]
    }
  })).data;
  const [item1, item2] = visit.items;
  const single = (await env.call('/api/studies', {
    cookie: admin, method: 'POST', expected: 201,
    body: { full_name: 'حالة مستقلة', age: 22, gender: 'ذكر', modality: 'US', study_name: 'US Single Race', price: 70, paid_amount: 70 }
  })).data;

  const docHtml = read('public', 'doctor.html');
  const dom = new JSDOM(docHtml, { url: `${env.base}/doctor.html`, runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  t.after(() => dom.window.close());
  const pageErrors = [];
  w.addEventListener('error', (ev) => pageErrors.push(String(ev.error || ev.message)));
  let heldDetail = null;
  let releaseHeld = null;
  let heldRequested = false;
  const json = (data) => new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } });
  w.fetch = async (url, opts = {}) => {
    const u = String(url);
    // Keep the uncached sibling OUT of every list/history payload so opening
    // its tab really has to fetch …
    if (/\/api\/studies(\?|$)/.test(u)) {
      const res = await testFetch(new URL(u, env.base), { ...opts, headers: { ...(opts.headers || {}), cookie: docCookie, origin: env.base } });
      const rows = await res.json();
      return json(rows.filter((r) => r.id !== item2.id));
    }
    if (u.includes('/history')) {
      const res = await testFetch(new URL(u, env.base), { ...opts, headers: { ...(opts.headers || {}), cookie: docCookie, origin: env.base } });
      const data = await res.json();
      if (Array.isArray(data.studies)) data.studies = data.studies.filter((s) => s.id !== item2.id);
      return json(data);
    }
    // … and hold that sibling's detail response until after newer navigation.
    if (new RegExp(`/api/studies/${item2.id}$`).test(u)) {
      const res = await testFetch(new URL(u, env.base), { ...opts, headers: { ...(opts.headers || {}), cookie: docCookie, origin: env.base } });
      const data = await res.json();
      heldDetail = data;
      return new Promise((resolve) => {
        releaseHeld = () => resolve(json(data));
        heldRequested = true; // only once the release closure exists
      });
    }
    return testFetch(new URL(u, env.base), { ...opts, headers: { ...(opts.headers || {}), cookie: docCookie, origin: env.base } });
  };
  w.EventSource = class { addEventListener() {} close() {} };
  w.confirm = () => true;
  w.print = () => {};

  async function waitFor(predicate, label) {
    for (let i = 0; i < 240; i += 1) {
      const value = predicate();
      if (value) return value;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`Timed out waiting for ${label}; page errors: ${pageErrors.join('; ')}`);
  }

  runPageScripts(w, docHtml);

  // The worklist re-renders on every selection, so re-query the row nodes
  // right before each click (detached buttons never fire their handlers).
  async function clickRow(id, label) {
    const row = await waitFor(() => [...w.document.querySelectorAll('#worklistContainer button[data-study-id]')]
      .find((b) => Number(b.dataset.studyId) === id) || null, label);
    row.click();
  }

  const initialRows = await waitFor(() => {
    const found = [...w.document.querySelectorAll('#worklistContainer button[data-study-id]')];
    return found.length ? found : null;
  }, 'worklist rows');
  assert.equal(initialRows.length, 2, `sibling filtered from the list; got ${initialRows.length}`);

  // Open item 1 → tabs hydrate from the detail response (both items visible).
  await clickRow(item1.id, 'item1 row');
  const tabs = await waitFor(() => {
    const found = [...w.document.querySelectorAll('#visitStudyTabs [data-visit-tab]')];
    return found.length === 2 ? found : null;
  }, 'visit tabs');

  // Click the sibling tab: its fetch starts and is held by the wrapper.
  tabs.find((b) => Number(b.dataset.visitTab) === item2.id).click();
  await waitFor(() => heldRequested, 'held sibling detail request');

  // Newer navigation: select the cached single study before the fetch resolves.
  await clickRow(single.id, 'single row');
  await waitFor(() => w.document.getElementById('hdrAccession').textContent === single.accession_number, 'single study selected');
  assert.equal(w.document.getElementById('visitActiveItemBanner').classList.contains('hidden'), true, 'single study has no visit banner');

  // Release the stale sibling response: it must NOT steal the selection.
  releaseHeld();
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(heldDetail.id, item2.id, 'the sibling response actually arrived');
  assert.equal(w.document.getElementById('hdrAccession').textContent, single.accession_number, 'selection unchanged after the delayed sibling response');
  assert.equal(w.document.getElementById('visitActiveItemBanner').classList.contains('hidden'), true, 'banner stays hidden');
  assert.equal([...w.document.querySelectorAll('#visitStudyTabs [data-visit-tab]')].length, 0, 'no tabs reappear for the single study');
  assert.equal(pageErrors.length, 0, `no page errors: ${pageErrors.join('; ')}`);

  // Stale-hydration merge: newer report/status/financials always win.
  const merged = w.RIS.mergeVisitMetadata(
    { id: item1.id, status: 'in_progress', report_text: '<p>NEWEST</p>', price: 450, visit_study_count: 2 },
    {
      id: item1.id, status: 'completed', report_text: '<p>STALE</p>', price: 1,
      visit_items: [{ id: item1.id, status: 'completed' }, { id: item2.id, status: 'waiting' }],
      visit_totals: { count: 2, price: 600 }, visit_study_count: 2,
      visit_study_names: 'A · B', visit_study_ids: `${item1.id},${item2.id}`
    }
  );
  assert.equal(merged.report_text, '<p>NEWEST</p>', 'stale hydration never clobbers the newer report');
  assert.equal(merged.status, 'in_progress', 'newer status preserved');
  assert.equal(Number(merged.price), 450, 'newer financials preserved');
  assert.equal(merged.visit_items.length, 2, 'visit metadata still adopted');
  assert.equal(merged.visit_items[0].status, 'in_progress', 'own item status prefers the newer cached row');
  assert.equal(merged.visit_totals.count, 2);
  assert.equal(merged.visit_study_names, 'A · B');
});

// ── 6. Recording scope, printed-version validation, visit-anchor integrity ─
test('recording scope matches the issued document, stale printed versions are flagged, and the visit anchor cannot be deleted under survivors', { timeout: 90000 }, async (t) => {
  const env = await startTestServer(t);
  const admin = await env.login('admin', 'testadmin');

  const visit = (await env.call('/api/studies', {
    cookie: admin, method: 'POST', expected: 201,
    body: {
      full_name: 'مرض نطاق الإيصال', age: 40, gender: 'ذكر',
      items: [
        // paid_amount 0 keeps the rows free of payment-history rows so the
        // delete-sequence assertions exercise the visit-anchor guard itself.
        { modality: 'CT', study_name: 'CT Range A', original_price: 500, discount_amount: 0, price: 500, paid_amount: 0 },
        { modality: 'X-Ray', study_name: 'X-Ray Range B', original_price: 150, discount_amount: 0, price: 150, paid_amount: 0 }
      ]
    }
  })).data;
  assert.equal(visit.items.length, 2);
  const [rangeA, rangeB] = visit.items;
  const anchorId = Number(visit.visit_id || rangeA.id);
  assert.equal((await env.all('SELECT COUNT(*) AS n FROM studies WHERE COALESCE(visit_id, id) = ?', [anchorId]))[0].n, 2);

  // 'study' scope (legacy thermal single-study receipt): only the printed
  // row locks — siblings that were never on that paper stay editable.
  const studyScope = (await env.call(`/api/studies/${rangeA.id}/receipt-printed`, {
    cookie: admin, method: 'POST', body: { scope: 'study', printed_visit_total: 500 }
  })).data;
  assert.equal(studyScope.stale_print, false, 'matching printed version is not stale');
  let after = await env.all('SELECT id, receipt_printed_count FROM studies WHERE COALESCE(visit_id, id) = ? ORDER BY id', [anchorId]);
  assert.equal(Number(after.find((r) => r.id === rangeA.id).receipt_printed_count), 1, 'printed study recorded');
  assert.equal(Number(after.find((r) => r.id === rangeB.id).receipt_printed_count), 0, 'unshown sibling stays unlocked');

  // 'visit' scope (Job Order): whole visit locks; a stale printed version
  // still locks (paper exists) but answers stale_print for a reprint.
  const stale = (await env.call(`/api/studies/${rangeB.id}/receipt-printed`, {
    cookie: admin, method: 'POST', body: { scope: 'visit', printed_visit_total: 99999 }
  })).data;
  assert.equal(stale.stale_print, true, 'price changed after preview → printed copy flagged stale');
  after = await env.all('SELECT id, receipt_printed_count FROM studies WHERE COALESCE(visit_id, id) = ?', [anchorId]);
  assert.ok(after.every((r) => Number(r.receipt_printed_count) >= 1), 'visit-scope recording locks every sibling');

  // Version validation excludes cancelled items — same set the totals use.
  await env.run('UPDATE studies SET status = ? WHERE id = ?', ['cancelled', rangeB.id]);
  const excluded = (await env.call(`/api/studies/${rangeA.id}/receipt-printed`, {
    cookie: admin, method: 'POST', body: { scope: 'visit', printed_visit_total: 500 }
  })).data;
  assert.equal(excluded.stale_print, false, 'cancelled siblings are excluded from the printed totals');

  // The anchor carries the original Visit/Order accession for every reprint:
  // deleting it under survivors is refused; survivors go first.
  const blocked = await env.call(`/api/studies/${anchorId}`, { cookie: admin, method: 'DELETE', expected: 409 });
  assert.equal(blocked.data.code, 'VISIT_ANCHOR_LOCKED');
  await env.call(`/api/studies/${rangeB.id}`, { cookie: admin, method: 'DELETE', expected: 200 });
  await env.call(`/api/studies/${anchorId}`, { cookie: admin, method: 'DELETE', expected: 200 });
  assert.equal((await env.all('SELECT COUNT(*) AS n FROM studies WHERE id IN (?, ?)', [anchorId, rangeB.id]))[0].n, 0, 'anchor deletable once survivors are gone');

  // Single-study receipts keep the default whole-visit (= self) behavior.
  const single = (await env.call('/api/studies', {
    cookie: admin, method: 'POST', expected: 201,
    body: { full_name: 'فحص مفرد', age: 30, gender: 'ذكر', modality: 'US', study_name: 'US Solo', price: 70, paid_amount: 70 }
  })).data;
  const singleRec = (await env.call(`/api/studies/${single.id}/receipt-printed`, {
    cookie: admin, method: 'POST', body: { scope: 'visit' }
  })).data;
  assert.equal(singleRec.stale_print, false, 'single-study recording stays non-stale without a printed version');
  assert.equal(singleRec.receipt_locked, true);

  // The receipt lock is re-checked INSIDE both covered write transactions
  // (middleware check + in-transaction re-check), closing the race where a
  // recording commits after the middleware passed an edit/delete.
  const serverSrc = read('server.js');
  assert.match(serverSrc, /async function assertReceiptLockUnlockedInTx/);
  assert.ok((serverSrc.match(/await assertReceiptLockUnlockedInTx\(/g) || []).length >= 2, 'lock re-checked inside delete and edit-details transactions');
});

// ── 7. Doctor view: cancelled selected item + focus/status refresh ──────────
test('a cancelled selected item never shows a sibling banner, and refreshes keep tab focus', { timeout: 90000 }, async (t) => {
  const env = await startTestServer(t);
  const admin = await env.login('admin', 'testadmin');
  await env.call('/api/users', {
    cookie: admin, method: 'POST', expected: 201,
    body: { username: 'doc_visit9', full_name: 'د. زيارة', role: 'doctor', password: 'VisitPass#12345' }
  });
  const docCookie = await env.login('doc_visit9', 'VisitPass#12345');

  const visit = (await env.call('/api/studies', {
    cookie: admin, method: 'POST', expected: 201,
    body: {
      full_name: 'مرض الزيارة الملغاة', age: 44, gender: 'ذكر',
      items: [
        { modality: 'CT', study_name: 'CT Item Alpha', original_price: 400, discount_amount: 0, price: 400, paid_amount: 400 },
        { modality: 'X-Ray', study_name: 'X-Ray Item Beta', original_price: 120, discount_amount: 0, price: 120, paid_amount: 120 },
        { modality: 'US', study_name: 'US Item Gamma', original_price: 90, discount_amount: 0, price: 90, paid_amount: 90 }
      ]
    }
  })).data;
  const [itemA, itemB, itemC] = visit.items;

  const docHtml = read('public', 'doctor.html');
  const dom = new JSDOM(docHtml, { url: `${env.base}/doctor.html`, runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  t.after(() => dom.window.close());
  const pageErrors = [];
  w.addEventListener('error', (ev) => pageErrors.push(String(ev.error || ev.message)));
  w.fetch = async (url, opts = {}) => testFetch(new URL(String(url), env.base), {
    ...opts, headers: { ...(opts.headers || {}), cookie: docCookie, origin: env.base }
  });
  const sseListeners = new Map();
  w.EventSource = class {
    constructor() {}
    addEventListener(type, fn) {
      if (!sseListeners.has(type)) sseListeners.set(type, []);
      sseListeners.get(type).push(fn);
    }
    close() {}
  };
  const fireRealtime = (type, data) => (sseListeners.get(type) || []).forEach((fn) => fn({ data: JSON.stringify(data) }));
  w.confirm = () => true;
  w.print = () => {};

  async function waitFor(predicate, label) {
    for (let i = 0; i < 240; i += 1) {
      const value = predicate();
      if (value) return value;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`Timed out waiting for ${label}; page errors: ${pageErrors.join('; ')}`);
  }

  runPageScripts(w, docHtml);

  // The worklist re-renders on every selection — re-query before each click.
  async function clickRow(id, label) {
    const row = await waitFor(() => [...w.document.querySelectorAll('#worklistContainer button[data-study-id]')]
      .find((b) => Number(b.dataset.studyId) === id) || null, label);
    row.click();
  }

  await clickRow(itemA.id, 'item A row');
  const tabs = await waitFor(() => {
    const found = [...w.document.querySelectorAll('#visitStudyTabs [data-visit-tab]')];
    return found.length === 3 ? found : null;
  }, 'three visit tabs');
  const panel = w.document.getElementById('liveAlamalA4Sheet');
  const banner = w.document.getElementById('visitActiveItemBanner');
  assert.equal(banner.classList.contains('hidden'), false, 'baseline: active-item banner visible');
  assert.equal(panel.getAttribute('aria-labelledby'), `visit-tab-${itemA.id}`);
  assert.equal(w.document.getElementById('hdrAccession').textContent, itemA.accession_number);

  // ── Focus on a visit tab survives an automatic (poll/realtime) refresh ────
  const tabC = tabs.find((b) => Number(b.dataset.visitTab) === itemC.id);
  tabC.focus();
  fireRealtime('study:updated', { study_id: itemA.id });
  await waitFor(() => {
    const current = w.document.querySelector(`[data-visit-tab="${itemC.id}"]`);
    return current && current !== tabC && w.document.activeElement === current;
  }, 'tab focus preserved across refresh');

  // ── Refresh never steals focus from the report editor ─────────────────────
  const editor = w.document.getElementById('reportEditor');
  editor.focus();
  const tabCNode = w.document.querySelector(`[data-visit-tab="${itemC.id}"]`);
  fireRealtime('study:updated', { study_id: itemA.id });
  await waitFor(() => {
    const current = w.document.querySelector(`[data-visit-tab="${itemC.id}"]`);
    return current && current !== tabCNode;
  }, 'tabs re-rendered while editor focused');
  assert.equal(w.document.activeElement, editor, 'refresh never steals focus from the report editor');

  // ── Visit tab statuses refresh after a study update (approval path) ───────
  await env.run('UPDATE studies SET status = ? WHERE id = ?', ['completed', itemB.id]);
  const tabBNode = w.document.querySelector(`[data-visit-tab="${itemB.id}"]`);
  fireRealtime('study:updated', { study_id: itemB.id });
  await waitFor(() => {
    const current = w.document.querySelector(`[data-visit-tab="${itemB.id}"]`);
    return current && current !== tabBNode && current.classList.contains('is-done');
  }, 'visit tab reflects the completed status after refresh');

  // ── Cancelling the selected item: no sibling banner, no wrong ARIA ────────
  await env.run('UPDATE studies SET status = ? WHERE id = ?', ['cancelled', itemA.id]);
  fireRealtime('study:updated', { study_id: itemA.id });
  await waitFor(() => w.document.querySelectorAll('#visitStudyTabs [data-visit-tab]').length === 2, 'tabs drop the cancelled item');
  assert.equal(banner.classList.contains('hidden'), true, 'banner hidden when the selected item is absent from visit_items');
  assert.equal(panel.getAttribute('aria-labelledby'), null, 'panel label association removed with no active item');
  assert.equal(w.document.getElementById('hdrAccession').textContent, itemA.accession_number, 'selected study identity preserved above its own report');
  assert.ok(!banner.textContent.includes('X-Ray Item Beta'), 'never displays a sibling identity above the selected report');
  const remaining = [...w.document.querySelectorAll('#visitStudyTabs [data-visit-tab]')];
  assert.deepEqual(remaining.map((b) => Number(b.dataset.visitTab)).sort((x, y) => x - y), [itemB.id, itemC.id].sort((x, y) => x - y));
  assert.ok(remaining.every((b) => b.getAttribute('aria-selected') === 'false'), 'no tab pretends to be the absent selection');
  assert.equal(pageErrors.length, 0, `no page errors: ${pageErrors.join('; ')}`);
});

// ── 8. Thermal receipt straight after multi-item registration ───────────────
test('thermal receipt immediately after multi-item registration locks only the printed study', { timeout: 90000 }, async (t) => {
  const env = await startTestServer(t);
  const admin = await env.login('admin', 'testadmin');

  // The registration response carries `items` (NOT `visit_items`) — reception
  // passes it straight to the thermal preview after submit.
  const created = (await env.call('/api/studies', {
    cookie: admin, method: 'POST', expected: 201,
    body: {
      full_name: 'مرض حراري فوري', age: 33, gender: 'ذكر',
      items: [
        { modality: 'CT', study_name: 'CT Thermal First', original_price: 450, discount_amount: 0, price: 450, paid_amount: 450 },
        { modality: 'X-Ray', study_name: 'X-Ray Thermal Second', original_price: 120, discount_amount: 0, price: 120, paid_amount: 120 }
      ]
    }
  })).data;
  assert.equal(created.items.length, 2);
  assert.equal(Array.isArray(created.visit_items), false, 'registration response has no visit_items (scope must not depend on it)');

  // Boot the real reception page against the real server.
  const idxHtml = read('public', 'index.html');
  const dom = new JSDOM(idxHtml, { url: `${env.base}/`, runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  t.after(() => dom.window.close());
  const pageErrors = [];
  w.addEventListener('error', (ev) => pageErrors.push(String(ev.error || ev.message)));
  w.fetch = (url, opts = {}) => testFetch(new URL(String(url), env.base), {
    ...opts, headers: { ...(opts.headers || {}), cookie: admin, origin: env.base }
  });
  w.html2canvas = async () => ({ toBlob: (cb) => cb({ arrayBuffer: async () => new Uint8Array([0xff, 0xd8]).buffer }) });
  w.PDFLib = { PDFDocument: { create: async () => ({ embedJpg: async () => ({}), addPage: () => ({}), save: async () => new Uint8Array([37, 80, 68, 70]) }), load: async () => ({ getPageIndices: () => [0] }) } };
  w.print = () => {};
  w.confirm = () => true;
  runPageScripts(w, idxHtml, { only: (script) => Boolean(script.src) });

  const thermalCfg = { ...receiptCfg, receipt_paper_size: 'thermal_80mm' };
  await w.RIS.previewThermalReceipt(created, created.queue_number, thermalCfg);
  const printBtn = w.document.querySelector('#configuredPrintPreview [data-print]');
  assert.ok(printBtn, 'thermal preview opens right after registration');
  printBtn.click();

  // The recording POST goes through the real server → real DB state.
  let rows = null;
  for (let i = 0; i < 200; i += 1) {
    rows = await env.all('SELECT id, receipt_printed_count FROM studies WHERE COALESCE(visit_id, id) = ? ORDER BY id', [created.visit_id]);
    if (rows.length === 2 && rows.some((r) => Number(r.receipt_printed_count) > 0)) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(rows.length, 2, `visit rows present; page errors: ${pageErrors.join('; ')}`);
  for (const row of rows) {
    const expected = row.id === created.id ? 1 : 0;
    assert.equal(
      Number(row.receipt_printed_count), expected,
      `thermal receipt locks only the printed study (study ${row.id} expected ${expected})`
    );
  }
  // Server-side proof: the recording audit logged the study scope (a
  // text/plain body would have silently recorded scope 'visit' and locked
  // the sibling too).
  const audit = await env.all("SELECT new_values FROM study_audit_logs WHERE reason = 'receipt_printed' ORDER BY id DESC LIMIT 1");
  assert.equal(audit.length, 1, 'exactly one recording audit row');
  assert.match(audit[0].new_values, /"scope":"study"/, 'server recorded scope study');
  assert.equal(pageErrors.length, 0, `no page errors: ${pageErrors.join('; ')}`);
});
