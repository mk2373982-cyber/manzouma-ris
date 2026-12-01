const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');

test('old status constraints migrate idempotently without breaking dependent foreign keys', {timeout: 30000}, () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ris-migration-'));
  const env = {...process.env, RIS_DB_PATH:path.join(temp, 'old.sqlite')};
  const script = `
    const db = require('./database');
    (async () => {
      await db.initDatabase();
      if (process.argv[1] === 'prepare') {
        await db.run("INSERT INTO patients (patient_code,full_name) VALUES ('legacy-patient','Legacy')");
        await db.run("INSERT INTO studies (accession_number,patient_id,modality,study_name,price,paid_amount,remaining_amount,signed_by_name,refund_amount) VALUES ('legacy-study',1,'CT','Legacy',10,0,10,'kept',3)");
        await db.run("INSERT INTO approval_requests(study_id,request_type) VALUES (1,'edit')");
        await db.run("INSERT INTO study_audit_logs(study_id,action_type) VALUES (1,'edit')");
        // Model the older NOT NULL / CASCADE audit schema too.
        await db.run('PRAGMA foreign_keys = OFF');
        await db.run('ALTER TABLE study_audit_logs RENAME TO audit_before');
        await db.run(\`CREATE TABLE study_audit_logs (
          id INTEGER PRIMARY KEY AUTOINCREMENT, study_id INTEGER NOT NULL REFERENCES studies(id) ON DELETE CASCADE,
          action_type TEXT NOT NULL, old_values TEXT DEFAULT '{}', new_values TEXT DEFAULT '{}', reason TEXT DEFAULT '',
          changed_by INTEGER, approved_by INTEGER, created_at DATETIME DEFAULT CURRENT_TIMESTAMP)\`);
        await db.run('INSERT INTO study_audit_logs SELECT * FROM audit_before');
        await db.run('DROP TABLE audit_before');
        await db.run('PRAGMA foreign_keys = ON');
        await db.run('PRAGMA writable_schema = ON');
        await db.run("UPDATE sqlite_master SET sql = replace(sql, char(39)||'ready_for_review'||char(39)||', ', '') WHERE type='table' AND name='studies'");
        await db.run('PRAGMA writable_schema = OFF');
      } else {
        const row = await db.get('SELECT signed_by_name,refund_amount FROM studies WHERE id=1');
        if (row.signed_by_name !== 'kept' || row.refund_amount !== 3) throw Error('lost legacy data');
        const invalid = await db.all('PRAGMA foreign_key_check');
        if (invalid.length) throw Error(JSON.stringify(invalid));
        const auditFk = await db.all('PRAGMA foreign_key_list(study_audit_logs)');
        if (!auditFk.some(f => f.table === 'studies' && f.on_delete === 'SET NULL')) throw Error('audit FK not migrated');
        if (!(await db.get('SELECT id FROM study_audit_logs WHERE study_id = 1'))) throw Error('audit data lost');
        const fks = await db.all('PRAGMA foreign_key_list(approval_requests)');
        if (!fks.some(f => f.table === 'studies')) throw Error('approval FK not migrated');
        await db.run("UPDATE studies SET status='ready_for_review' WHERE id=1");
      }
      await db.closeConnection();
    })().catch(e => { console.error(e); process.exitCode=1 });
  `;
  try {
    for (const step of ['prepare', 'verify', 'verify']) {
      const result = spawnSync(process.execPath, ['-e', script, step], {cwd:root,env,encoding:'utf8'});
      assert.equal(result.status, 0, `${step}: ${result.stdout}\n${result.stderr}`);
    }
  } finally { fs.rmSync(temp,{recursive:true,force:true}); }
});

test('very old flat studies database migrates on first and subsequent startup', {timeout: 30000}, () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ris-flat-'));
  const env = {...process.env, RIS_DB_PATH:path.join(temp, 'old.sqlite')};
  const script = `
    const db = require('./database');
    (async () => {
      if (process.argv[1] === 'prepare') {
        await db.openConnection();
        await db.run("CREATE TABLE studies (id INTEGER PRIMARY KEY, patient_name TEXT, patient_age INTEGER, patient_gender TEXT, phone TEXT, modality TEXT, study_name TEXT, price REAL, status TEXT, report_text TEXT, created_at TEXT)");
        await db.run("INSERT INTO studies VALUES (1,'Legacy',30,'ذكر','', 'CT','Legacy CT',50,'waiting','','2024-01-01')");
        await db.closeConnection();
      }
      await db.initDatabase();
      const rows = await db.all('SELECT s.study_name, p.full_name FROM studies s JOIN patients p ON p.id = s.patient_id');
      if (rows.length !== 1 || rows[0].full_name !== 'Legacy' || rows[0].study_name !== 'Legacy CT') throw Error('legacy data lost');
      if ((await db.all('PRAGMA foreign_key_check')).length) throw Error('foreign keys invalid');
      await db.closeConnection();
    })().catch(e => { console.error(e); process.exitCode = 1 });
  `;
  try {
    for (const step of ['prepare', 'verify']) {
      const result = spawnSync(process.execPath, ['-e', script, step], {cwd:root, env, encoding:'utf8'});
      assert.equal(result.status, 0, `${step}: ${result.stdout}\n${result.stderr}`);
    }
  } finally { fs.rmSync(temp, {recursive:true,force:true}); }
});

test('restart preserves existing data and never repopulates deleted presets or users', {timeout:30000}, () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ris-restart-'));
  const env = {...process.env, RIS_DB_PATH:path.join(temp, 'db.sqlite'), DEFAULT_ADMIN_PASSWORD:'testadmin'};
  const script = `
    const db = require('./database');
    (async () => {
      await db.initDatabase();
      if (process.argv[1] === 'prepare') {
        await db.run("UPDATE center_settings SET center_name_ar = 'مركز قائم' WHERE id = 1");
        await db.run("INSERT INTO patients(patient_code, full_name) VALUES ('1001', 'مريض قائم')");
        await db.run("INSERT INTO daily_expenses(amount, category, expense_date) VALUES (20, 'صيانة', '2025-01-01')");
        await db.run("INSERT INTO referring_doctor_contacts(doctor_name) VALUES ('طبيب قائم')");
        await db.run("INSERT INTO users(username, password_hash, full_name, role) VALUES ('existingdoc', 'hash', 'طبيب قائم', 'doctor')");
      } else {
        for (const table of ['patients','daily_expenses','referring_doctor_contacts']) {
          if ((await db.get('SELECT COUNT(*) AS n FROM ' + table)).n !== 1) throw Error('lost ' + table);
        }
        if ((await db.get('SELECT COUNT(*) AS n FROM users')).n !== 2) throw Error('unexpected users');
        for (const table of ['studies','exam_presets','report_templates']) {
          if ((await db.get('SELECT COUNT(*) AS n FROM ' + table)).n !== 0) throw Error('reseeded ' + table);
        }
        if ((await db.getCenterSettings()).center_name_ar !== 'مركز قائم') throw Error('settings overwritten');
      }
      await db.closeConnection();
    })().catch(e => {console.error(e); process.exitCode=1});
  `;
  try {
    for (const step of ['prepare','verify','verify']) {
      const result = spawnSync(process.execPath, ['-e', script, step], {cwd:root,env,encoding:'utf8'});
      assert.equal(result.status,0,`${step}: ${result.stdout}\n${result.stderr}`);
    }
  } finally { fs.rmSync(temp,{recursive:true,force:true}); }
});

test('existing payment ledgers migrate once and backfill historical refunds without inventing shifts', { timeout: 30000 }, () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ris-refund-migration-'));
  const env = { ...process.env, RIS_DB_PATH: path.join(temp, 'old.sqlite'), DEFAULT_ADMIN_PASSWORD: 'testadmin' };
  const script = `
    const db = require('./database');
    (async () => {
      await db.initDatabase();
      if (process.argv[1] === 'prepare') {
        await db.run("INSERT INTO patients (patient_code,full_name) VALUES ('1001','Legacy patient')");
        await db.run("INSERT INTO studies (accession_number,patient_id,modality,study_name,price,paid_amount,remaining_amount,payment_method,collected_by) VALUES ('legacy-refund-study',1,'CT','CT',100,100,0,'Cash',1)");
        await db.run("UPDATE studies SET status='cancelled',refund_amount=25,cancelled_at='2025-02-03 10:11:12' WHERE id=1");
        await db.run("UPDATE finance_shifts SET closed_at=CURRENT_TIMESTAMP,closed_by=1,expected_cash=100,handed_amount=100,difference=0 WHERE id=1");
        const triggerNames = ['finance_payment_insert','finance_payment_update','finance_immutable_study_payments_update','finance_immutable_study_payments_delete','finance_payments_open_shift'];
        const triggers = [];
        for (const name of triggerNames) {
          const trigger = await db.get("SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?", [name]);
          if (trigger) triggers.push(trigger.sql);
        }
        await db.run('DROP TRIGGER finance_payment_insert');
        await db.run('DROP TRIGGER finance_payment_update');
        await db.run(\`CREATE TABLE old_payment_ledger (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          study_id INTEGER NOT NULL REFERENCES studies(id) ON DELETE RESTRICT,
          collected_by INTEGER REFERENCES users(id) ON DELETE RESTRICT,
          shift_id INTEGER REFERENCES finance_shifts(id) ON DELETE RESTRICT,
          amount REAL NOT NULL CHECK(amount != 0),
          payment_method TEXT NOT NULL CHECK(payment_method IN ('Cash','InstaPay','Vodafone Cash','Insurance')),
          kind TEXT NOT NULL DEFAULT 'collection' CHECK(kind IN ('collection','correction','legacy')),
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)\`);
        await db.run('INSERT INTO old_payment_ledger SELECT * FROM study_payments');
        await db.run('DROP TABLE study_payments');
        await db.run('ALTER TABLE old_payment_ledger RENAME TO study_payments');
        // Restore the old triggers, including references from the studies table.
        for (const sql of triggers) await db.run(sql);
        await db.run("DELETE FROM finance_migrations WHERE name='refund-ledger-v1'");
      } else {
        const rows = await db.all('SELECT * FROM study_payments ORDER BY id');
        if (rows.length !== 2) throw Error('refund duplicated or missing: '+JSON.stringify(rows));
        if (rows[0].id !== 1 || rows[0].amount !== 100 || rows[0].shift_id !== 1 || rows[0].collected_by !== 1) throw Error('original payment damaged');
        if (rows[1].kind !== 'legacy_refund' || rows[1].amount !== -25 || rows[1].shift_id !== null || rows[1].collected_by !== null || rows[1].created_at !== '2025-02-03 10:11:12') throw Error('incorrect legacy refund: '+JSON.stringify(rows[1]));
        const shift = await db.get('SELECT closed_at, expected_cash, handed_amount FROM finance_shifts WHERE id=1');
        if (!shift.closed_at || shift.expected_cash !== 100 || shift.handed_amount !== 100) throw Error('closed shift changed');
        if ((await db.all('PRAGMA foreign_key_check')).length) throw Error('broken foreign keys');
        if (!(await db.get("SELECT name FROM finance_migrations WHERE name='refund-ledger-v1'"))) throw Error('missing migration marker');
        try { await db.run('UPDATE study_payments SET amount=9 WHERE id=1'); throw Error('ledger is mutable'); }
        catch (e) { if (!String(e.message).includes('finance_immutable_record')) throw e; }
        const triggers = await db.all("SELECT name FROM sqlite_master WHERE type='trigger' AND name IN ('finance_payment_insert','finance_payment_update','finance_payments_open_shift','finance_refund_sign')");
        if (triggers.length !== 4) throw Error('missing triggers: '+JSON.stringify(triggers));
      }
      await db.closeConnection();
    })().catch(e => { console.error(e); process.exitCode = 1 });
  `;
  try {
    for (const step of ['prepare', 'verify', 'verify']) {
      const result = spawnSync(process.execPath, ['-e', script, step], { cwd: root, env, encoding: 'utf8' });
      assert.equal(result.status, 0, `${step}: ${result.stdout}\n${result.stderr}`);
    }
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
});

test('social QR settings migration is idempotent and leaves existing settings intact', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ris-qr-migrate-'));
  try {
    const env = { ...process.env, RIS_DB_PATH: path.join(temp, 'db.sqlite'), DEFAULT_ADMIN_PASSWORD: 'testadmin' };
    const script = `const db = require('./database'); (async () => {
      await db.initDatabase();
      if (process.argv[1] === 'prepare') {
        await db.run("UPDATE center_settings SET center_name_ar='Existing Center'");
        for (const name of ['social_qr_mode','social_qr_url','social_qr_path','social_qr_label']) await db.run('ALTER TABLE center_settings DROP COLUMN ' + name);
      } else {
        const s = await db.getCenterSettings();
        if (s.center_name_ar !== 'Existing Center' || s.social_qr_mode !== 'disabled' || s.social_qr_path !== '' || s.social_qr_url !== '' || s.social_qr_label !== '') throw Error('migration lost settings');
      }
      await db.closeConnection();
    })().catch(e => { console.error(e); process.exit(1); });`;
    for (const step of ['prepare', 'verify', 'verify']) {
      const result = spawnSync(process.execPath, ['-e', script, step], { cwd: root, env, encoding: 'utf8' });
      assert.equal(result.status, 0, `${step}: ${result.stdout}\n${result.stderr}`);
    }
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
});
