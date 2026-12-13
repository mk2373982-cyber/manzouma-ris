const sqlite3 = require('sqlite3').verbose();
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const licensing = require('./lib/licensing');
const { resolveRuntimePaths } = require('./lib/runtime-paths');

const DB_PATH = resolveRuntimePaths().dbPath;

let db = null;
let closingConnection = false;
const activeTransactions = new Set();

// A completed storage migration only takes effect after a restart: the running
// process still holds the OLD database file. Every write path in this module is
// funneled through the guard below, so a background job (scheduler, audit trail,
// licence heartbeat) can never resurrect a stale database behind the HTTP
// middleware's back.
let writesBlockedReason = '';

function setWritesBlocked(reason) {
  writesBlockedReason = String(reason || 'تم إيقاف تسجيل البيانات مؤقتاً. أعد تشغيل الخادم.');
  return writesBlockedReason;
}

function clearWritesBlocked() {
  writesBlockedReason = '';
}

function isWritesBlocked() {
  return Boolean(writesBlockedReason);
}

function writesBlockedError() {
  const error = new Error(writesBlockedReason || 'تم إيقاف تسجيل البيانات مؤقتاً. أعد تشغيل الخادم.');
  error.code = 'STORAGE_RESTART_REQUIRED';
  error.status = 409;
  return error;
}

// Leading whitespace, SQL comments and PRAGMA statements are stripped before
// deciding whether a statement can modify the database.
const WRITE_STATEMENT_RE = /^(?:INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER|VACUUM|REINDEX|ANALYZE|ATTACH|DETACH)\b/i;
const WRITE_PRAGMA_RE = /^PRAGMA\s+[A-Za-z0-9_]+\s*(?:=|\()/i;

function stripLeadingNoise(sql) {
  let text = String(sql || '');
  for (;;) {
    const before = text;
    text = text.replace(/^\s+/, '');
    text = text.replace(/^--[^\n]*(?:\n|$)/, '');
    text = text.replace(/^\/\*[\s\S]*?\*\//, '');
    if (text === before) return text;
  }
}

function statementWrites(sql) {
  const text = stripLeadingNoise(sql);
  if (!text) return false;
  if (/^BEGIN\b/i.test(text)) return false;
  if (/^PRAGMA\s+[A-Za-z0-9_]+\s*(?:;|$)/i.test(text)) return false;
  return WRITE_STATEMENT_RE.test(text) || WRITE_PRAGMA_RE.test(text);
}

function assertWritable(sql) {
  if (!writesBlockedReason) return;
  if (!statementWrites(sql)) return;
  throw writesBlockedError();
}

const DEFAULT_CENTER_SETTINGS = Object.freeze({
  id: 1,
  center_name_ar: '',
  center_name_en: '',
  tagline: '',
  address: '',
  phones: '',
  logo_path: '',
  social_qr_mode: 'disabled',
  social_qr_url: '',
  social_qr_path: '',
  social_qr_label: '',
  letterhead_path: '',
  use_custom_letterhead: 0,
  top_margin_mm: 42,
  bottom_margin_mm: 28,
  default_doctor_name: '',
  default_doctor_title: '',
  receipt_footer_note: '',
  facility_type: 'radiology',
  receipt_paper_size: 'a4_split',
  report_paper_size: 'A4',
  print_mode: 'digital_letterhead',
  auto_prune_images: 0,
  min_free_disk_gb: 15,
  prune_min_age_days: 180,
  manager_pin: ''
});

function applyConnectionPragmas(conn) {
  return new Promise((resolve, reject) => {
    conn.serialize(() => {
      conn.configure('busyTimeout', 5000);
      conn.run('PRAGMA busy_timeout = 5000');
      conn.run('PRAGMA journal_mode = WAL');
      conn.run('PRAGMA synchronous = NORMAL');
      conn.run('PRAGMA foreign_keys = ON', (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  });
}

function openConnection() {
  return new Promise((resolve, reject) => {
    try {
      fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
    } catch (_) {}
    const conn = new sqlite3.Database(DB_PATH, (err) => {
      if (err) {
        return reject(err);
      }
      applyConnectionPragmas(conn)
        .then(() => {
          db = conn;
          closingConnection = false;
          resolve(conn);
        })
        .catch(reject);
    });
  });
}

function run(sql, params = []) {
  return new Promise((resolve, reject) => {
    if (!db) return reject(new Error('Database connection is not initialized'));
    try {
      assertWritable(sql);
    } catch (blocked) {
      return reject(blocked);
    }
    db.run(sql, params, function (err) {
      if (err) return reject(err);
      resolve({ lastID: this.lastID, changes: this.changes });
    });
  });
}

function get(sql, params = []) {
  return new Promise((resolve, reject) => {
    if (!db) return reject(new Error('Database connection is not initialized'));
    db.get(sql, params, (err, row) => {
      if (err) return reject(err);
      resolve(row);
    });
  });
}

function all(sql, params = []) {
  return new Promise((resolve, reject) => {
    if (!db) return reject(new Error('Database connection is not initialized'));
    db.all(sql, params, (err, rows) => {
      if (err) return reject(err);
      resolve(rows);
    });
  });
}

async function migrateLegacyStudiesIfNeeded() {
  const tableInfo = await all(`PRAGMA table_info(studies)`);
  if (!tableInfo || tableInfo.length === 0) return;

  const hasPatientId = tableInfo.some((col) => col.name === 'patient_id');
  if (hasPatientId) return;

  console.log('Migrating legacy studies table to full RIS schema...');
  const legacyRows = await all(`SELECT * FROM studies ORDER BY id ASC`);

  await run('PRAGMA foreign_keys = OFF');
  await run('PRAGMA legacy_alter_table = ON');
  try {
  await run('BEGIN TRANSACTION');
  await run(`ALTER TABLE studies RENAME TO studies_legacy_backup`);
  await createSchemaTables();

  const year = new Date().getFullYear();
  let patCounter = 1;
  let accCounter = 1;

  for (const row of legacyRows) {
    const patCode = `PAT-${year}-${String(patCounter++).padStart(4, '0')}`;
    const fullName = row.patient_name || 'مريض غير مسمى';
    const age = row.patient_age || null;
    const gender = row.patient_gender || 'ذكر';
    const phone = row.phone || '';
    const createdAt = row.created_at || new Date().toISOString();

    const patRes = await run(
      `INSERT INTO patients (patient_code, full_name, age, gender, phone, referring_doctor, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [patCode, fullName, age, gender, phone, '', createdAt]
    );

    const dateStamp = createdAt.slice(0, 10).replace(/-/g, '') || new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const accNum = `ACC-${dateStamp}-${String(accCounter++).padStart(3, '0')}`;
    const modality = ['X-Ray', 'CT', 'MRI', 'US'].includes(row.modality) ? row.modality : 'X-Ray';
    const price = Number(row.price) || 0;
    const status = ['waiting', 'in_progress', 'completed'].includes(row.status) ? row.status : 'waiting';

    await run(
      `INSERT INTO studies (
        accession_number, patient_id, modality, study_name, price, paid_amount,
        remaining_amount, payment_method, status, report_text, technician_notes, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        accNum,
        patRes.lastID,
        modality,
        row.study_name || 'فحص أشعة',
        price,
        price,
        0,
        'Cash',
        status,
        row.report_text || '',
        '',
        createdAt
      ]
    );
  }

  await run(`DROP TABLE IF EXISTS studies_legacy_backup`);
  await run('COMMIT');
  console.log(`Migrated ${legacyRows.length} legacy studies successfully.`);
  } catch (err) {
    await run('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await run('PRAGMA legacy_alter_table = OFF');
    await run('PRAGMA foreign_keys = ON');
  }
}

async function createSchemaTables() {
  await run(`
    CREATE TABLE IF NOT EXISTS patients (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      patient_code TEXT UNIQUE NOT NULL,
      full_name TEXT NOT NULL,
      age INTEGER,
      gender TEXT DEFAULT 'ذكر',
      phone TEXT DEFAULT '',
      referring_doctor TEXT DEFAULT '',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await run(`
    CREATE TABLE IF NOT EXISTS contracted_entities (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE COLLATE NOCASE,
      entity_type TEXT NOT NULL DEFAULT 'company' CHECK(entity_type IN ('company', 'syndicate', 'doctor')),
      contact_person TEXT NOT NULL DEFAULT '',
      phone TEXT NOT NULL DEFAULT '',
      discount_percent REAL NOT NULL DEFAULT 0 CHECK(discount_percent >= 0 AND discount_percent <= 100),
      notes TEXT NOT NULL DEFAULT '',
      is_active INTEGER NOT NULL DEFAULT 1 CHECK(is_active IN (0, 1)),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await run(`
    CREATE TABLE IF NOT EXISTS physio_packages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      package_code TEXT UNIQUE NOT NULL,
      patient_id INTEGER NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
      package_name TEXT NOT NULL,
      diagnosis_notes TEXT NOT NULL DEFAULT '',
      total_sessions INTEGER NOT NULL CHECK(total_sessions > 0),
      used_sessions INTEGER NOT NULL DEFAULT 0 CHECK(used_sessions >= 0 AND used_sessions <= total_sessions),
      remaining_sessions INTEGER NOT NULL CHECK(remaining_sessions >= 0 AND remaining_sessions <= total_sessions),
      total_amount REAL NOT NULL DEFAULT 0 CHECK(total_amount >= 0),
      paid_amount REAL NOT NULL DEFAULT 0 CHECK(paid_amount >= 0),
      remaining_amount REAL NOT NULL DEFAULT 0 CHECK(remaining_amount >= 0),
      debtor_type TEXT NOT NULL DEFAULT 'patient' CHECK(debtor_type IN ('patient', 'entity')),
      contracted_entity_id INTEGER DEFAULT NULL REFERENCES contracted_entities(id) ON DELETE SET NULL,
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'completed', 'cancelled')),
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await run(`
    CREATE TABLE IF NOT EXISTS studies (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      accession_number TEXT UNIQUE NOT NULL,
      patient_id INTEGER NOT NULL,
      modality TEXT NOT NULL CHECK(modality IN ('X-Ray', 'CT', 'MRI', 'US', 'LAB', 'CLINIC', 'PHYSIO')),
      study_name TEXT NOT NULL,
      price REAL NOT NULL DEFAULT 0,
      total_amount REAL NOT NULL DEFAULT 0,
      original_price REAL NOT NULL DEFAULT 0,
      discount_amount REAL NOT NULL DEFAULT 0,
      paid_amount REAL NOT NULL DEFAULT 0,
      remaining_amount REAL NOT NULL DEFAULT 0,
      debtor_type TEXT NOT NULL DEFAULT 'patient' CHECK(debtor_type IN ('patient', 'entity')),
      contracted_entity_id INTEGER DEFAULT NULL REFERENCES contracted_entities(id) ON DELETE SET NULL,
      package_id INTEGER DEFAULT NULL REFERENCES physio_packages(id) ON DELETE SET NULL,
      payment_method TEXT NOT NULL DEFAULT 'Cash' CHECK(payment_method IN ('Cash', 'InstaPay', 'Card', 'Wallet', 'Vodafone Cash', 'Insurance')),
      status TEXT NOT NULL DEFAULT 'waiting' CHECK(status IN ('waiting', 'in_progress', 'in_review', 'ready_for_review', 'completed', 'cancelled', 'rescheduled')),
      report_text TEXT DEFAULT '',
      clinical_data_json TEXT NOT NULL DEFAULT '{}',
      technician_notes TEXT DEFAULT '',
      collected_by INTEGER REFERENCES users(id) ON DELETE RESTRICT,
      assigned_doctor_id INTEGER DEFAULT NULL,
      sent_to_doctor_at DATETIME DEFAULT NULL,
      cancel_reason TEXT DEFAULT '',
      cancelled_at DATETIME DEFAULT NULL,
      refund_amount REAL NOT NULL DEFAULT 0,
      scheduled_date DATE DEFAULT NULL,
      signed_by_name TEXT NOT NULL DEFAULT '',
      signed_at DATETIME DEFAULT NULL,
      whatsapp_sent_at DATETIME DEFAULT NULL,
      visit_id INTEGER DEFAULT NULL,
      receptionist_name TEXT NOT NULL DEFAULT '',
      created_by INTEGER DEFAULT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (patient_id) REFERENCES patients(id) ON DELETE CASCADE,
      FOREIGN KEY (assigned_doctor_id) REFERENCES users(id) ON DELETE SET NULL
    )
  `);

  await run(`
    CREATE TABLE IF NOT EXISTS report_templates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      modality TEXT NOT NULL CHECK(modality IN ('X-Ray', 'CT', 'MRI', 'US', 'LAB', 'CLINIC', 'PHYSIO')),
      title TEXT NOT NULL,
      template_body TEXT NOT NULL
    )
  `);

  await run(`
    CREATE TABLE IF NOT EXISTS expenses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      amount REAL NOT NULL DEFAULT 0,
      category TEXT NOT NULL DEFAULT 'عام',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await run(`
    CREATE TABLE IF NOT EXISTS center_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      center_name_ar TEXT NOT NULL DEFAULT '',
      center_name_en TEXT NOT NULL DEFAULT '',
      tagline TEXT NOT NULL DEFAULT '',
      address TEXT NOT NULL DEFAULT '',
      phones TEXT NOT NULL DEFAULT '',
      logo_path TEXT NOT NULL DEFAULT '',
      social_qr_mode TEXT NOT NULL DEFAULT 'disabled',
      social_qr_url TEXT NOT NULL DEFAULT '',
      social_qr_path TEXT NOT NULL DEFAULT '',
      social_qr_label TEXT NOT NULL DEFAULT '',
      letterhead_path TEXT NOT NULL DEFAULT '',
      use_custom_letterhead INTEGER NOT NULL DEFAULT 0 CHECK (use_custom_letterhead IN (0, 1)),
      top_margin_mm REAL NOT NULL DEFAULT 42,
      bottom_margin_mm REAL NOT NULL DEFAULT 28,
      default_doctor_name TEXT NOT NULL DEFAULT '',
      default_doctor_title TEXT NOT NULL DEFAULT '',
      receipt_footer_note TEXT NOT NULL DEFAULT '',
      facility_type TEXT NOT NULL DEFAULT 'radiology' CHECK (facility_type IN ('radiology', 'clinic', 'lab', 'physio', 'polyclinic')),
      receipt_paper_size TEXT NOT NULL DEFAULT 'a4_split' CHECK (receipt_paper_size IN ('a4_split', 'a5_half', 'thermal_80mm', 'thermal_58mm')),
      report_paper_size TEXT NOT NULL DEFAULT 'A4' CHECK (report_paper_size IN ('A4', 'A5')),
      print_mode TEXT NOT NULL DEFAULT 'digital_letterhead' CHECK (print_mode IN ('digital_letterhead', 'preprinted_paper')),
      manager_pin TEXT NOT NULL DEFAULT '',
      feature_toggles_json TEXT NOT NULL DEFAULT '{}',
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await run(`
    CREATE TABLE IF NOT EXISTS exam_presets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      preset_name TEXT NOT NULL,
      modality TEXT NOT NULL CHECK(modality IN ('X-Ray', 'CT', 'MRI', 'US', 'LAB', 'CLINIC', 'PHYSIO')),
      study_name TEXT NOT NULL,
      default_price REAL NOT NULL DEFAULT 0,
      default_notes TEXT DEFAULT '',
      default_template_id INTEGER DEFAULT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (default_template_id) REFERENCES report_templates(id) ON DELETE SET NULL
    )
  `);

  await run(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      commission_type TEXT NOT NULL DEFAULT 'percentage' CHECK(commission_type IN ('percentage','fixed')),
      commission_value REAL NOT NULL DEFAULT 0 CHECK(commission_value >= 0 AND commission_value <= 1000000 AND (commission_type != 'percentage' OR commission_value <= 100)),
      username TEXT UNIQUE NOT NULL COLLATE NOCASE,
      password_hash TEXT NOT NULL,
      full_name TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('admin', 'reception', 'doctor')),
      department TEXT NOT NULL DEFAULT '',
      is_active INTEGER NOT NULL DEFAULT 1 CHECK(is_active IN (0, 1)),
      must_change_password INTEGER NOT NULL DEFAULT 0 CHECK(must_change_password IN (0, 1)),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await run(`
    CREATE TABLE IF NOT EXISTS user_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      token_hash TEXT UNIQUE NOT NULL,
      user_id INTEGER NOT NULL,
      expires_at DATETIME NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )
  `);

  await run(`
    CREATE TABLE IF NOT EXISTS approval_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      study_id INTEGER NOT NULL,
      request_type TEXT NOT NULL CHECK(request_type IN ('edit', 'cancel', 'reschedule')),
      payload_json TEXT NOT NULL DEFAULT '{}',
      reason TEXT DEFAULT '',
      requested_by INTEGER,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'approved', 'rejected')),
      reviewed_by INTEGER,
      reviewed_at DATETIME DEFAULT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (study_id) REFERENCES studies(id) ON DELETE CASCADE
    )
  `);

  await run(`
    CREATE TABLE IF NOT EXISTS study_audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      study_id INTEGER,
      action_type TEXT NOT NULL CHECK(action_type IN ('edit', 'cancel', 'reschedule', 'delete')),
      old_values TEXT DEFAULT '{}',
      new_values TEXT DEFAULT '{}',
      reason TEXT DEFAULT '',
      changed_by INTEGER,
      approved_by INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (study_id) REFERENCES studies(id) ON DELETE SET NULL
    )
  `);

  await run(`
    CREATE TABLE IF NOT EXISTS daily_expenses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      amount REAL NOT NULL,
      category TEXT NOT NULL,
      description TEXT DEFAULT '',
      recorded_by TEXT DEFAULT '',
      expense_date TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);
}

// Additive-only extension tables/columns. Every statement is idempotent
// (CREATE TABLE IF NOT EXISTS / guarded ADD COLUMN) and never drops or
// rewrites existing rows, so upgrading an existing radiology.db is safe.
async function createExtensionTablesIfNeeded() {
  await run(`
    CREATE TABLE IF NOT EXISTS app_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);
  // License-gated patient prior-studies archive (Pro Add-on). file_path is
  // stored relative to the managed uploads root so backups/restores and
  // %PROGRAMDATA%\MedCore deployments stay portable.
  await run(`
    CREATE TABLE IF NOT EXISTS patient_attachments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      patient_id INTEGER NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
      study_id INTEGER DEFAULT NULL REFERENCES studies(id) ON DELETE SET NULL,
      title TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'prior_studies',
      notes TEXT NOT NULL DEFAULT '',
      file_path TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      file_size INTEGER NOT NULL DEFAULT 0,
      uploaded_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  // Optional descriptive note attached to every uploaded document. Guarded so an
  // existing patient_attachments table (with live rows) upgrades in place.
  const attachmentCols = new Set((await all(`PRAGMA table_info(patient_attachments)`)).map((c) => c.name));
  if (!attachmentCols.has('notes')) {
    console.log('Migrating patient_attachments table to add notes...');
    await run(`ALTER TABLE patient_attachments ADD COLUMN notes TEXT NOT NULL DEFAULT ''`);
  }
  if (!attachmentCols.has('updated_at')) {
    await run(`ALTER TABLE patient_attachments ADD COLUMN updated_at DATETIME DEFAULT NULL`);
  }
  await run('CREATE INDEX IF NOT EXISTS idx_patient_attachments_patient ON patient_attachments(patient_id, created_at)');
  await run('CREATE INDEX IF NOT EXISTS idx_patient_attachments_study ON patient_attachments(study_id)');
  await run(`
    CREATE TABLE IF NOT EXISTS referring_doctor_contacts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      doctor_name TEXT NOT NULL UNIQUE COLLATE NOCASE,
      whatsapp_phone TEXT NOT NULL DEFAULT '',
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await run(`
    CREATE TABLE IF NOT EXISTS whatsapp_outbox (
      id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      phone TEXT NOT NULL,
      message TEXT NOT NULL,
      study_ids TEXT NOT NULL,
      pdf_name TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await run('CREATE INDEX IF NOT EXISTS idx_whatsapp_outbox_owner ON whatsapp_outbox(user_id, created_at)');
  await run(`CREATE TABLE IF NOT EXISTS report_deliveries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    study_id INTEGER NOT NULL REFERENCES studies(id) ON DELETE CASCADE,
    sent_to TEXT NOT NULL CHECK(sent_to IN ('patient','doctor','custom')),
    phone TEXT NOT NULL, revision TEXT NOT NULL,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`);
  await run('CREATE INDEX IF NOT EXISTS idx_report_deliveries_study ON report_deliveries(study_id, created_at)');

  await run(`CREATE TABLE IF NOT EXISTS report_reviews (
    id TEXT PRIMARY KEY,
    study_id INTEGER NOT NULL REFERENCES studies(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    source_hash TEXT NOT NULL, report_text TEXT NOT NULL, pdf_hash TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`);
  await run(`CREATE TABLE IF NOT EXISTS whatsapp_dispatches (
    id TEXT PRIMARY KEY,
    study_id INTEGER NOT NULL REFERENCES studies(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    recipient TEXT NOT NULL, phone TEXT NOT NULL, revision TEXT NOT NULL,
    request_hash TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'sending',
    provider_id TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`);
  await run('CREATE INDEX IF NOT EXISTS idx_whatsapp_dispatch_study ON whatsapp_dispatches(study_id, created_at)');
  await run(`CREATE TABLE IF NOT EXISTS whatsapp_receipts (
    provider_id TEXT PRIMARY KEY, status TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`);

  // ─── Permanent patient medical record (additive, backward compatible) ──────
  // A patient already owns ONE permanent record: the `patients` row with its
  // stable, unique patient_code. Visits are not a second source of truth — they
  // are derived from the existing studies.visit_id grouping, so the record can
  // never fork into a duplicate patient or a duplicated clinical row. Only the
  // genuinely new clinical content is stored, in these two tables:
  //
  //   patient_record_audit — append-only trail of sensitive record operations
  //                          (notes, corrections, prints, shares, downloads).
  //   patient_clinical_notes — optional, non-finalized clinical notes that are
  //                          never part of an approved (immutable) report.
  //
  // Existing rows are untouched; no column is rewritten or dropped.
  await run(`
    CREATE TABLE IF NOT EXISTS patient_clinical_notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      patient_id INTEGER NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
      study_id INTEGER DEFAULT NULL REFERENCES studies(id) ON DELETE SET NULL,
      visit_id INTEGER DEFAULT NULL,
      note_type TEXT NOT NULL DEFAULT 'clinical_note',
      title TEXT NOT NULL DEFAULT '',
      body TEXT NOT NULL DEFAULT '',
      specialty_fields_json TEXT NOT NULL DEFAULT '{}',
      author_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      author_name TEXT NOT NULL DEFAULT '',
      department TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active',
      version INTEGER NOT NULL DEFAULT 1,
      superseded_by INTEGER DEFAULT NULL REFERENCES patient_clinical_notes(id) ON DELETE SET NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await run('CREATE INDEX IF NOT EXISTS idx_patient_notes_patient ON patient_clinical_notes(patient_id, created_at)');
  await run('CREATE INDEX IF NOT EXISTS idx_patient_notes_study ON patient_clinical_notes(study_id)');
  await run('CREATE INDEX IF NOT EXISTS idx_patient_notes_visit ON patient_clinical_notes(visit_id)');

  // A note linked to a study is authorized by THAT STUDY. `study_id` alone
  // cannot carry that authority: the foreign key is ON DELETE SET NULL, so
  // deleting the examination silently turns a linked note into an apparently
  // standalone one, which is then scoped by its author-supplied label. These
  // two additive columns remember the original owner and the department of
  // that owner at the time of writing, so the note stays bound to its study
  // (and is DENIED, fail-closed, once that study is gone) instead of becoming
  // unrestricted. `study_id` keeps its meaning: the CURRENT link, NULL when the
  // study no longer exists.
  const noteCols = new Set((await all(`PRAGMA table_info(patient_clinical_notes)`)).map((c) => c.name));
  if (!noteCols.has('owner_study_id')) {
    await run('ALTER TABLE patient_clinical_notes ADD COLUMN owner_study_id INTEGER DEFAULT NULL');
  }
  if (!noteCols.has('owner_department')) {
    await run('ALTER TABLE patient_clinical_notes ADD COLUMN owner_department TEXT NOT NULL DEFAULT \'\'');
  }
  // Existing rows: a note that still carries a live study link was written
  // before this column existed, so that study is its owner. Rows whose study is
  // already gone cannot have their owner recovered; they keep a NULL owner and
  // are denied by the missing-owner rule rather than falling back to a label.
  await run(`UPDATE patient_clinical_notes
             SET owner_study_id = study_id
             WHERE owner_study_id IS NULL AND study_id IS NOT NULL`);
  await run('CREATE INDEX IF NOT EXISTS idx_patient_notes_owner ON patient_clinical_notes(owner_study_id)');

  await run(`
    CREATE TABLE IF NOT EXISTS patient_record_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      patient_id INTEGER NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
      study_id INTEGER DEFAULT NULL,
      visit_id INTEGER DEFAULT NULL,
      entity_type TEXT NOT NULL,
      entity_id INTEGER DEFAULT NULL,
      action TEXT NOT NULL,
      permission TEXT NOT NULL DEFAULT '',
      user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      user_name TEXT NOT NULL DEFAULT '',
      details_json TEXT NOT NULL DEFAULT '{}',
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await run('CREATE INDEX IF NOT EXISTS idx_patient_record_audit_patient ON patient_record_audit(patient_id, created_at)');
  await run('CREATE INDEX IF NOT EXISTS idx_patient_record_audit_action ON patient_record_audit(action, created_at)');

  // Granular per-user patient-record permissions (JSON map of permission key →
  // boolean). Existing users keep an empty map, which resolves to the built-in
  // role defaults, so nothing changes for accounts created before this upgrade.
  const userColsForPermissions = new Set((await all(`PRAGMA table_info(users)`)).map((c) => c.name));
  if (!userColsForPermissions.has('record_permissions_json')) {
    console.log('Migrating users table to add record_permissions_json...');
    await run(`ALTER TABLE users ADD COLUMN record_permissions_json TEXT NOT NULL DEFAULT '{}'`);
  }
  // Optional clinical department for polyclinic accounts: only used to decide
  // which OTHER departments' records need the explicit cross-department
  // permission. Empty means "not restricted", which is the previous behaviour.
  if (!userColsForPermissions.has('department')) {
    console.log('Migrating users table to add department...');
    await run(`ALTER TABLE users ADD COLUMN department TEXT NOT NULL DEFAULT ''`);
  }

  const studyCols = new Set((await all(`PRAGMA table_info(studies)`)).map((c) => c.name));
  if (!studyCols.has('signed_by_name')) {
    console.log('Migrating studies table to add signed_by_name...');
    await run(`ALTER TABLE studies ADD COLUMN signed_by_name TEXT NOT NULL DEFAULT ''`);
  }
  if (!studyCols.has('signed_at')) {
    console.log('Migrating studies table to add signed_at...');
    await run(`ALTER TABLE studies ADD COLUMN signed_at DATETIME DEFAULT NULL`);
  }
  if (!studyCols.has('whatsapp_sent_at')) {
    console.log('Migrating studies table to add whatsapp_sent_at...');
    await run(`ALTER TABLE studies ADD COLUMN whatsapp_sent_at DATETIME DEFAULT NULL`);
  }
  if (!studyCols.has('approved_pdf_revision')) {
    await run('ALTER TABLE studies ADD COLUMN approved_pdf_revision TEXT');
  }
  if (!studyCols.has('draft_pdf_revision')) await run('ALTER TABLE studies ADD COLUMN draft_pdf_revision TEXT');
  if (!studyCols.has('final_pdf_path')) {
    await run('ALTER TABLE studies ADD COLUMN final_pdf_path TEXT DEFAULT NULL');
  }
  await run(
    `UPDATE studies
     SET final_pdf_path = 'uploads/patient_' || patient_id || '_study_' || id || '/approved/' || approved_pdf_revision || '/comprehensive.pdf'
     WHERE status = 'completed'
       AND approved_pdf_revision IS NOT NULL
       AND approved_pdf_revision != ''
       AND (final_pdf_path IS NULL OR final_pdf_path = '')`
  );
  if (!studyCols.has('original_price')) {
    console.log('Migrating studies table to add original_price...');
    await run('ALTER TABLE studies ADD COLUMN original_price REAL NOT NULL DEFAULT 0');
  }
  if (!studyCols.has('discount_amount')) {
    console.log('Migrating studies table to add discount_amount...');
    await run('ALTER TABLE studies ADD COLUMN discount_amount REAL NOT NULL DEFAULT 0');
  }
  if (!studyCols.has('study_instance_uid')) {
    await run('ALTER TABLE studies ADD COLUMN study_instance_uid TEXT DEFAULT NULL');
  }
  if (!studyCols.has('orthanc_study_id')) {
    await run('ALTER TABLE studies ADD COLUMN orthanc_study_id TEXT DEFAULT NULL');
  }
  if (!studyCols.has('pacs_status')) {
    await run("ALTER TABLE studies ADD COLUMN pacs_status TEXT NOT NULL DEFAULT 'none'");
  }
  if (!studyCols.has('pacs_images_ready_at')) {
    await run('ALTER TABLE studies ADD COLUMN pacs_images_ready_at DATETIME DEFAULT NULL');
  }
  if (!studyCols.has('mwl_pushed_at')) {
    await run('ALTER TABLE studies ADD COLUMN mwl_pushed_at DATETIME DEFAULT NULL');
  }
  if (!studyCols.has('report_stage')) {
    await run("ALTER TABLE studies ADD COLUMN report_stage TEXT NOT NULL DEFAULT 'none'");
  }
  if (!studyCols.has('clinical_data_json')) {
    await run("ALTER TABLE studies ADD COLUMN clinical_data_json TEXT NOT NULL DEFAULT '{}'");
  }
  if (!studyCols.has('total_amount')) {
    await run('ALTER TABLE studies ADD COLUMN total_amount REAL NOT NULL DEFAULT 0');
  }
  if (!studyCols.has('debtor_type')) {
    await run("ALTER TABLE studies ADD COLUMN debtor_type TEXT NOT NULL DEFAULT 'patient'");
  }
  if (!studyCols.has('contracted_entity_id')) {
    await run('ALTER TABLE studies ADD COLUMN contracted_entity_id INTEGER DEFAULT NULL REFERENCES contracted_entities(id) ON DELETE SET NULL');
  }
  if (!studyCols.has('package_id')) {
    await run('ALTER TABLE studies ADD COLUMN package_id INTEGER DEFAULT NULL REFERENCES physio_packages(id) ON DELETE SET NULL');
  }
  if (!studyCols.has('performing_provider_id')) {
    await run('ALTER TABLE studies ADD COLUMN performing_provider_id INTEGER DEFAULT NULL REFERENCES users(id) ON DELETE SET NULL');
  }
  if (!studyCols.has('preset_id')) {
    await run('ALTER TABLE studies ADD COLUMN preset_id INTEGER DEFAULT NULL REFERENCES exam_presets(id) ON DELETE SET NULL');
  }
  if (!studyCols.has('receipt_printed_count')) {
    await run('ALTER TABLE studies ADD COLUMN receipt_printed_count INTEGER NOT NULL DEFAULT 0');
  }
  if (!studyCols.has('receipt_printed_at')) {
    await run('ALTER TABLE studies ADD COLUMN receipt_printed_at DATETIME DEFAULT NULL');
  }
  if (!studyCols.has('receipt_printed_by')) {
    await run('ALTER TABLE studies ADD COLUMN receipt_printed_by INTEGER DEFAULT NULL REFERENCES users(id) ON DELETE SET NULL');
  }
  // Multi-item visits: all studies registered in one reception visit share the
  // anchor study's id as visit_id (legacy rows keep NULL = their own visit).
  // receptionist_name / created_by snapshot the logged-in receptionist at
  // registration time so the receipt copy never changes afterwards.
  if (!studyCols.has('visit_id')) {
    await run('ALTER TABLE studies ADD COLUMN visit_id INTEGER DEFAULT NULL');
  }
  if (!studyCols.has('receptionist_name')) {
    await run(`ALTER TABLE studies ADD COLUMN receptionist_name TEXT NOT NULL DEFAULT ''`);
  }
  if (!studyCols.has('created_by')) {
    await run('ALTER TABLE studies ADD COLUMN created_by INTEGER DEFAULT NULL');
  }
  try {
    if (!studyCols.has('images_purged')) {
      await run('ALTER TABLE studies ADD COLUMN images_purged INTEGER DEFAULT 0');
    }
  } catch (_) {}
  try {
    if (!studyCols.has('images_purged_at')) {
      await run('ALTER TABLE studies ADD COLUMN images_purged_at TEXT');
    }
  } catch (_) {}
  await run('UPDATE studies SET performing_provider_id = assigned_doctor_id WHERE performing_provider_id IS NULL AND assigned_doctor_id IS NOT NULL');
  await run('UPDATE studies SET total_amount = price WHERE ROUND(total_amount, 2) = 0 AND ROUND(price, 2) > 0');
  await run("UPDATE studies SET report_stage = 'final' WHERE status = 'completed' AND report_stage = 'none'");
  await run("UPDATE studies SET report_stage = 'draft' WHERE status = 'in_progress' AND report_stage = 'none'");
  await run('CREATE INDEX IF NOT EXISTS idx_studies_uid ON studies(study_instance_uid)');
  await run('CREATE INDEX IF NOT EXISTS idx_studies_accession ON studies(accession_number)');
  await run('CREATE INDEX IF NOT EXISTS idx_studies_visit ON studies(visit_id)');
  // Expression index matching the visit-projection predicate
  // COALESCE(visit_id, id) so sibling lookups stay indexed for both grouped
  // visits (visit_id set) and legacy single studies (visit_id NULL).
  await run('CREATE INDEX IF NOT EXISTS idx_studies_visit_key ON studies(COALESCE(visit_id, id))');
  await run('CREATE INDEX IF NOT EXISTS idx_studies_entity ON studies(contracted_entity_id)');
  await run('CREATE INDEX IF NOT EXISTS idx_studies_package ON studies(package_id)');
  await run('CREATE INDEX IF NOT EXISTS idx_studies_remaining ON studies(remaining_amount)');
  await run('CREATE INDEX IF NOT EXISTS idx_studies_performing_provider ON studies(performing_provider_id)');
  await run('CREATE INDEX IF NOT EXISTS idx_physio_packages_patient ON physio_packages(patient_id, status)');
  await run('CREATE INDEX IF NOT EXISTS idx_physio_packages_entity ON physio_packages(contracted_entity_id)');
  await run('CREATE INDEX IF NOT EXISTS idx_physio_packages_remaining ON physio_packages(remaining_amount)');

  // Additive commission columns on exam_presets (service-level commissions)
  const presetCols = new Set((await all('PRAGMA table_info(exam_presets)')).map((c) => c.name));
  if (!presetCols.has('commission_percent')) {
    await run('ALTER TABLE exam_presets ADD COLUMN commission_percent REAL DEFAULT NULL');
  }
  if (!presetCols.has('commission_fixed')) {
    await run('ALTER TABLE exam_presets ADD COLUMN commission_fixed REAL DEFAULT NULL');
  }
  if (!presetCols.has('referring_commission_percent')) {
    await run('ALTER TABLE exam_presets ADD COLUMN referring_commission_percent REAL DEFAULT NULL');
  }
  if (!presetCols.has('referring_commission_fixed')) {
    await run('ALTER TABLE exam_presets ADD COLUMN referring_commission_fixed REAL DEFAULT NULL');
  }

  // Additive commission columns on referring_doctor_contacts
  const refDocCols = new Set((await all('PRAGMA table_info(referring_doctor_contacts)')).map((c) => c.name));
  if (!refDocCols.has('commission_type')) {
    await run("ALTER TABLE referring_doctor_contacts ADD COLUMN commission_type TEXT NOT NULL DEFAULT 'percentage'");
  }
  if (!refDocCols.has('commission_value')) {
    await run('ALTER TABLE referring_doctor_contacts ADD COLUMN commission_value REAL NOT NULL DEFAULT 0');
  }
  if (!refDocCols.has('specialty')) {
    await run("ALTER TABLE referring_doctor_contacts ADD COLUMN specialty TEXT NOT NULL DEFAULT ''");
  }

  // Additive petty-cash / shift attribution columns on daily_expenses
  const dailyExpCols = new Set((await all('PRAGMA table_info(daily_expenses)')).map((c) => c.name));
  if (!dailyExpCols.has('employee_id')) {
    await run('ALTER TABLE daily_expenses ADD COLUMN employee_id INTEGER DEFAULT NULL REFERENCES users(id) ON DELETE SET NULL');
  }
  if (!dailyExpCols.has('shift_id')) {
    await run('ALTER TABLE daily_expenses ADD COLUMN shift_id INTEGER DEFAULT NULL REFERENCES finance_shifts(id) ON DELETE SET NULL');
  }
  if (!dailyExpCols.has('expense_kind')) {
    await run("ALTER TABLE daily_expenses ADD COLUMN expense_kind TEXT NOT NULL DEFAULT 'petty_cash'");
  }

  await run(`CREATE TABLE IF NOT EXISTS system_license (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    license_key TEXT NOT NULL DEFAULT '',
    trial_started_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    activated_at DATETIME DEFAULT NULL,
    last_activity_at TEXT DEFAULT NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);
  await run(`INSERT OR IGNORE INTO system_license (id, license_key) VALUES (1, '')`);
  try {
    const sysLicCols = new Set((await all('PRAGMA table_info(system_license)')).map((c) => c.name));
    if (!sysLicCols.has('last_activity_at')) {
      await run('ALTER TABLE system_license ADD COLUMN last_activity_at TEXT DEFAULT NULL');
    }
  } catch (_) {}

  const templateCols = new Set((await all(`PRAGMA table_info(report_templates)`)).map((c) => c.name));
  if (!templateCols.has('exam_name')) {
    await run(`ALTER TABLE report_templates ADD COLUMN exam_name TEXT NOT NULL DEFAULT ''`);
  }
  if (!templateCols.has('template_scope')) {
    await run(`ALTER TABLE report_templates ADD COLUMN template_scope TEXT NOT NULL DEFAULT 'center'`);
  }
  if (!templateCols.has('owner_user_id')) {
    await run(`ALTER TABLE report_templates ADD COLUMN owner_user_id INTEGER DEFAULT NULL REFERENCES users(id) ON DELETE CASCADE`);
  }
  if (!templateCols.has('structured_json')) {
    await run(`ALTER TABLE report_templates ADD COLUMN structured_json TEXT NOT NULL DEFAULT '{}'`);
  }
  await run(`CREATE INDEX IF NOT EXISTS idx_report_templates_scope_owner ON report_templates(template_scope, owner_user_id, modality)`);

  await run(`CREATE TABLE IF NOT EXISTS word_launch_tokens (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    study_id INTEGER NOT NULL,
    template_id INTEGER DEFAULT NULL,
    signature_name TEXT NOT NULL DEFAULT '',
    finalized_at DATETIME DEFAULT NULL,
    expires_at DATETIME NOT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (study_id) REFERENCES studies(id) ON DELETE CASCADE
  )`);
  const wltCols = new Set((await all(`PRAGMA table_info(word_launch_tokens)`)).map((c) => c.name));
  if (!wltCols.has('finalized_at')) {
    await run(`ALTER TABLE word_launch_tokens ADD COLUMN finalized_at DATETIME DEFAULT NULL`);
  }
  await run(`CREATE INDEX IF NOT EXISTS idx_word_launch_tokens_study ON word_launch_tokens(study_id, expires_at)`);
}

async function migrateCenterSettingsFacilityTypeIfNeeded() {
  const cols = await all(`PRAGMA table_info(center_settings)`);
  if (!cols || cols.length === 0) return;
  const colNames = new Set(cols.map((c) => c.name));
  if (!colNames.has('facility_type')) {
    console.log('Migrating center_settings table to add facility_type...');
    await run(`ALTER TABLE center_settings ADD COLUMN facility_type TEXT NOT NULL DEFAULT 'radiology'`);
  }
  if (!colNames.has('receipt_paper_size')) {
    console.log('Migrating center_settings table to add receipt_paper_size...');
    await run(`ALTER TABLE center_settings ADD COLUMN receipt_paper_size TEXT NOT NULL DEFAULT 'a4_split'`);
  }
  if (!colNames.has('report_paper_size')) {
    console.log('Migrating center_settings table to add report_paper_size...');
    await run(`ALTER TABLE center_settings ADD COLUMN report_paper_size TEXT NOT NULL DEFAULT 'A4'`);
  }
  if (!colNames.has('print_mode')) {
    console.log('Migrating center_settings table to add print_mode...');
    await run(`ALTER TABLE center_settings ADD COLUMN print_mode TEXT NOT NULL DEFAULT 'digital_letterhead'`);
  }
  for (const [name, defaultValue] of [['social_qr_mode', 'disabled'], ['social_qr_url', ''], ['social_qr_path', ''], ['social_qr_label', ''], ['feature_toggles_json', '{}']]) {
    if (!colNames.has(name)) await run(`ALTER TABLE center_settings ADD COLUMN ${name} TEXT NOT NULL DEFAULT '${defaultValue}'`);
  }
  try {
    if (!colNames.has('auto_prune_images')) {
      await run('ALTER TABLE center_settings ADD COLUMN auto_prune_images INTEGER NOT NULL DEFAULT 0');
    }
  } catch (_) {}
  try {
    if (!colNames.has('min_free_disk_gb')) {
      await run('ALTER TABLE center_settings ADD COLUMN min_free_disk_gb REAL NOT NULL DEFAULT 15');
    }
  } catch (_) {}
  try {
    if (!colNames.has('prune_min_age_days')) {
      await run('ALTER TABLE center_settings ADD COLUMN prune_min_age_days INTEGER NOT NULL DEFAULT 180');
    }
  } catch (_) {}
}

// Rebuild once for any old status constraint or missing columns. Legacy alter mode
// keeps foreign keys in dependent tables pointing at studies, not the temporary table.
async function migrateStudiesStatusConstraintIfNeeded() {
  const meta = await get(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'studies'`);
  if (!meta || !meta.sql) return;
  const oldCols = new Set((await all(`PRAGMA table_info(studies)`)).map(c => c.name));
  const baseColumns = [
    'id', 'accession_number', 'patient_id', 'modality', 'study_name', 'price', 'total_amount',
    'original_price', 'discount_amount', 'paid_amount', 'remaining_amount',
    'debtor_type', 'contracted_entity_id', 'package_id',
    'payment_method', 'status', 'report_text',
    'clinical_data_json', 'technician_notes', 'collected_by', 'assigned_doctor_id', 'sent_to_doctor_at',
    'cancel_reason', 'cancelled_at', 'refund_amount', 'scheduled_date',
    'signed_by_name', 'signed_at', 'whatsapp_sent_at', 'created_at'
  ];
  const statuses = ['in_review', 'ready_for_review', 'cancelled', 'rescheduled'];
  const modalities = ['X-Ray', 'CT', 'MRI', 'US', 'LAB', 'CLINIC', 'PHYSIO'];
  const paymentMethods = ['Cash', 'InstaPay', 'Card', 'Wallet', 'Vodafone Cash', 'Insurance'];
  if (
    statuses.every(status => meta.sql.includes("'" + status + "'")) &&
    modalities.every(mod => meta.sql.includes("'" + mod + "'")) &&
    paymentMethods.every(pm => meta.sql.includes("'" + pm + "'")) &&
    baseColumns.every(c => oldCols.has(c))
  ) {
    return;
  }
  const defaults = {
    cancel_reason: "''",
    signed_by_name: "''",
    refund_amount: '0',
    original_price: '0',
    discount_amount: '0',
    clinical_data_json: "'{}'",
    total_amount: oldCols.has('price') ? '"price"' : '0',
    debtor_type: "'patient'",
    contracted_entity_id: 'NULL',
    package_id: 'NULL',
    // receptionist_name is NOT NULL on the rebuilt schema: the later guarded
    // ALTER in createExtensionTablesIfNeeded runs AFTER this rebuild, so the
    // copy must supply a valid default or a populated legacy database would
    // fail with "NOT NULL constraint failed: studies.receptionist_name".
    receptionist_name: "''"
  };
  await run('PRAGMA foreign_keys = OFF');
  await run('PRAGMA legacy_alter_table = ON');
  try {
    await run('BEGIN TRANSACTION');
    // Drop study triggers temporarily; migrateFinance() recreates them right after.
    await run('DROP TRIGGER IF EXISTS finance_payment_insert');
    await run('DROP TRIGGER IF EXISTS finance_payment_update');
    await run('DROP TRIGGER IF EXISTS finance_settled_study');
    await run('ALTER TABLE studies RENAME TO studies_migrate_old');
    await createSchemaTables();
    // Re-add any extension columns that already existed on studies_migrate_old so no data is lost.
    const newColsSet = new Set((await all('PRAGMA table_info(studies)')).map(c => c.name));
    const oldColInfos = await all('PRAGMA table_info(studies_migrate_old)');
    for (const colInfo of oldColInfos) {
      if (!newColsSet.has(colInfo.name)) {
        const defClause = colInfo.dflt_value !== null ? ` DEFAULT ${colInfo.dflt_value}` : '';
        const nnClause = colInfo.notnull && colInfo.dflt_value !== null ? ' NOT NULL' : '';
        await run(`ALTER TABLE studies ADD COLUMN "${colInfo.name}" ${colInfo.type || 'TEXT'}${nnClause}${defClause}`);
        newColsSet.add(colInfo.name);
      }
    }
    const copyCols = [...newColsSet];
    const select = copyCols.map(c => oldCols.has(c) ? `"${c}"` : (defaults[c] || 'NULL'));
    await run(`INSERT INTO studies (${copyCols.map(c => `"${c}"`).join(', ')}) SELECT ${select.join(', ')} FROM studies_migrate_old`);
    await run('DROP TABLE studies_migrate_old');
    await run('COMMIT');
  } catch (err) {
    await run('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await run('PRAGMA legacy_alter_table = OFF');
    await run('PRAGMA foreign_keys = ON');
  }
}

async function migrateFacilityAndTemplateConstraintsIfNeeded() {
  const csMeta = await get(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'center_settings'`);
  if (csMeta && csMeta.sql && csMeta.sql.includes('CHECK') && (!csMeta.sql.includes("'polyclinic'") || !csMeta.sql.includes("'physio'"))) {
    const oldCols = new Set((await all('PRAGMA table_info(center_settings)')).map(c => c.name));
    await run('PRAGMA foreign_keys = OFF');
    await run('PRAGMA legacy_alter_table = ON');
    try {
      await run('BEGIN TRANSACTION');
      await run('ALTER TABLE center_settings RENAME TO center_settings_migrate_old');
      await createSchemaTables();
      const newCols = (await all('PRAGMA table_info(center_settings)')).map(c => c.name).filter(c => oldCols.has(c));
      if (newCols.length) {
        const colList = newCols.map(c => `"${c}"`).join(', ');
        await run(`INSERT INTO center_settings (${colList}) SELECT ${colList} FROM center_settings_migrate_old`);
      }
      await run('DROP TABLE center_settings_migrate_old');
      await run('COMMIT');
    } catch (err) {
      await run('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      await run('PRAGMA legacy_alter_table = OFF');
      await run('PRAGMA foreign_keys = ON');
    }
  }

  for (const tableName of ['report_templates', 'exam_presets']) {
    const meta = await get(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`, [tableName]);
    if (!meta || !meta.sql || (meta.sql.includes("'LAB'") && meta.sql.includes("'CLINIC'") && meta.sql.includes("'PHYSIO'"))) continue;
    const oldColInfos = await all(`PRAGMA table_info(${tableName})`);
    const oldCols = new Set(oldColInfos.map(c => c.name));
    await run('PRAGMA foreign_keys = OFF');
    await run('PRAGMA legacy_alter_table = ON');
    try {
      await run('BEGIN TRANSACTION');
      await run(`ALTER TABLE ${tableName} RENAME TO ${tableName}_migrate_old`);
      await createSchemaTables();
      const newColsSet = new Set((await all(`PRAGMA table_info(${tableName})`)).map(c => c.name));
      for (const colInfo of oldColInfos) {
        if (!newColsSet.has(colInfo.name)) {
          const defClause = colInfo.dflt_value !== null ? ` DEFAULT ${colInfo.dflt_value}` : '';
          const nnClause = colInfo.notnull && colInfo.dflt_value !== null ? ' NOT NULL' : '';
          await run(`ALTER TABLE ${tableName} ADD COLUMN "${colInfo.name}" ${colInfo.type || 'TEXT'}${nnClause}${defClause}`);
          newColsSet.add(colInfo.name);
        }
      }
      const copyCols = [...newColsSet].filter(c => oldCols.has(c));
      const colList = copyCols.map(c => `"${c}"`).join(', ');
      await run(`INSERT INTO ${tableName} (${colList}) SELECT ${colList} FROM ${tableName}_migrate_old`);
      await run(`DROP TABLE ${tableName}_migrate_old`);
      await run('COMMIT');
    } catch (err) {
      await run('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      await run('PRAGMA legacy_alter_table = OFF');
      await run('PRAGMA foreign_keys = ON');
    }
  }
}

// Keep audit records when a study is deleted; expense audits do not have a study.
async function migrateAuditLogsIfNeeded() {
  const columns = await all('PRAGMA table_info(study_audit_logs)');
  const fk = await all('PRAGMA foreign_key_list(study_audit_logs)');
  if (!columns.find(c => c.name === 'study_id')?.notnull && fk.some(f => f.from === 'study_id' && f.on_delete === 'SET NULL')) return;
  await run('PRAGMA foreign_keys = OFF');
  try {
    await run('BEGIN TRANSACTION');
    await run('ALTER TABLE study_audit_logs RENAME TO study_audit_logs_old');
    await createSchemaTables();
    await run(`INSERT INTO study_audit_logs (id, study_id, action_type, old_values, new_values, reason, changed_by, approved_by, created_at)
      SELECT id, study_id, action_type, old_values, new_values, reason, changed_by, approved_by, created_at FROM study_audit_logs_old`);
    await run('DROP TABLE study_audit_logs_old');
    await run('COMMIT');
  } catch (err) {
    await run('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await run('PRAGMA foreign_keys = ON');
  }
}

// Ensures the center_settings table has the manager_pin column.
async function migrateCenterSettingsManagerPinIfNeeded() {
  const cols = await all(`PRAGMA table_info(center_settings)`);
  if (!cols || cols.length === 0) return;
  if (cols.some((c) => c.name === 'manager_pin')) return;
  console.log('Migrating center_settings table to add manager_pin...');
  await run(`ALTER TABLE center_settings ADD COLUMN manager_pin TEXT NOT NULL DEFAULT ''`);
}

async function createIndexes() {
  await run(`CREATE INDEX IF NOT EXISTS idx_patients_code ON patients(patient_code)`);
  await run(`CREATE INDEX IF NOT EXISTS idx_patients_phone ON patients(phone)`);
  await run(`CREATE INDEX IF NOT EXISTS idx_patients_name ON patients(full_name)`);
  await run(`CREATE INDEX IF NOT EXISTS idx_studies_patient ON studies(patient_id)`);
  await run(`CREATE INDEX IF NOT EXISTS idx_studies_accession ON studies(accession_number)`);
  await run(`CREATE INDEX IF NOT EXISTS idx_studies_status ON studies(status)`);
  await run(`CREATE INDEX IF NOT EXISTS idx_studies_visit ON studies(visit_id)`);
  await run(`CREATE INDEX IF NOT EXISTS idx_studies_visit_key ON studies(COALESCE(visit_id, id))`);
  await run(`CREATE INDEX IF NOT EXISTS idx_studies_assigned_doctor ON studies(assigned_doctor_id)`);
  await run(`CREATE INDEX IF NOT EXISTS idx_studies_modality ON studies(modality)`);
  await run(`CREATE INDEX IF NOT EXISTS idx_studies_created ON studies(created_at)`);
  // Longitudinal patient-record queries group a patient's studies by visit,
  // newest first; this composite index keeps that read cheap on large archives.
  await run(`CREATE INDEX IF NOT EXISTS idx_studies_patient_visit ON studies(patient_id, visit_id)`);
  await run(`CREATE INDEX IF NOT EXISTS idx_expenses_created ON expenses(created_at)`);
  await run(`CREATE INDEX IF NOT EXISTS idx_exam_presets_modality ON exam_presets(modality)`);
  await run(`CREATE INDEX IF NOT EXISTS idx_users_username ON users(username)`);
  await run(`CREATE INDEX IF NOT EXISTS idx_users_role ON users(role)`);
  await run(`CREATE INDEX IF NOT EXISTS idx_sessions_token_hash ON user_sessions(token_hash)`);
  await run(`CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON user_sessions(user_id)`);
}

async function seedCenterSettingsIfEmpty() {
  const row = await get(`SELECT id FROM center_settings WHERE id = 1`);
  if (!row) {
    const d = DEFAULT_CENTER_SETTINGS;
    await run(
      `INSERT INTO center_settings (
        id, center_name_ar, center_name_en, tagline, address, phones,
        logo_path, letterhead_path, use_custom_letterhead,
        top_margin_mm, bottom_margin_mm,
        default_doctor_name, default_doctor_title, receipt_footer_note, facility_type,
        receipt_paper_size, report_paper_size, print_mode, manager_pin
      ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        d.center_name_ar,
        d.center_name_en,
        d.tagline,
        d.address,
        d.phones,
        d.logo_path,
        d.letterhead_path,
        d.use_custom_letterhead,
        d.top_margin_mm,
        d.bottom_margin_mm,
        d.default_doctor_name,
        d.default_doctor_title,
        d.receipt_footer_note,
        d.facility_type,
        d.receipt_paper_size,
        d.report_paper_size,
        d.print_mode,
        d.manager_pin
      ]
    );
    console.log('Created blank center settings.');
  }
}

function parseDbTimestampMs(raw) {
  if (!raw) return null;
  const s = String(raw).trim();
  if (!s) return null;
  const ms = Date.parse(s.includes('T') ? s : `${s.replace(' ', 'T')}Z`);
  return Number.isFinite(ms) ? ms : null;
}

function getEffectiveNowMs(options = null) {
  if (options && Number.isFinite(options.nowMs)) return options.nowMs;
  const envNow = String(process.env.RIS_SYSTEM_CLOCK_NOW_ISO || '').trim();
  if (envNow) {
    const parsed = Date.parse(envNow);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now();
}

async function getLatestObservedTimestampMs() {
  try {
    const row = await get(
      `SELECT
         (SELECT last_activity_at FROM system_license WHERE id = 1) AS lic_last,
         (SELECT MAX(created_at) FROM studies) AS max_study,
         (SELECT MAX(created_at) FROM study_audit_logs) AS max_audit,
         (SELECT MAX(created_at) FROM payments_ledger) AS max_payment`
    );
    if (!row) return null;
    const candidates = [row.lic_last, row.max_study, row.max_audit, row.max_payment]
      .map(parseDbTimestampMs)
      .filter((v) => v !== null);
    if (!candidates.length) return null;
    return Math.max(...candidates);
  } catch (_) {
    return null;
  }
}

async function recordSystemClockActivity(customNowMs = null) {
  try {
    const nowMs = Number.isFinite(customNowMs) ? customNowMs : getEffectiveNowMs();
    const nowIso = new Date(nowMs).toISOString();
    await run(
      `UPDATE system_license
       SET last_activity_at = CASE
         WHEN last_activity_at IS NULL OR last_activity_at = '' OR ? > last_activity_at THEN ?
         ELSE last_activity_at
       END
       WHERE id = 1`,
      [nowIso, nowIso]
    );
  } catch (_) {}
}

function isLicenseEnforcementEnabled() {
  return /^(1|true|yes|on)$/i.test(String(process.env.RIS_LICENSE_ENFORCEMENT || '').trim());
}

async function getSystemLicenseState(options = null) {
  if (!isLicenseEnforcementEnabled()) {
    // Temporary development bypass: keep the application fully usable while
    // the licensing system is being developed. Set RIS_LICENSE_ENFORCEMENT=true
    // to restore signed-key checks and the facility/add-on entitlements.
    const mode = licensing.getFacilityModeMeta('polyclinic');
    return {
      is_active: true,
      status: 'disabled',
      code: 'LICENSE_ENFORCEMENT_DISABLED',
      clock_rollback: false,
      message: 'التحقق من التراخيص معطل مؤقتاً أثناء التطوير.',
      hardware_id: licensing.getServerHardwareId(),
      facility_mode: mode.mode,
      facility_mode_label_ar: mode.labelAr,
      facility_mode_label_en: mode.labelEn,
      facility_mode_badge_ar: mode.badgeAr,
      allowed_modalities: [...mode.modalities],
      capabilities: { ...mode.capabilities },
      licensed_facility_name: '',
      features: [...licensing.KNOWN_LICENSE_FEATURES],
      expires_at: 'lifetime',
      is_lifetime: true,
      days_remaining: null,
      renewal_warning: false,
      in_grace_period: false,
      grace_days_remaining: 0,
      issued_at: null,
      plan_type: 'development-bypass',
      trial: null,
      enforcement_enabled: false,
      activated_at: null,
      license_type: 'development-bypass'
    };
  }

  let licRow = await get(`SELECT * FROM system_license WHERE id = 1`).catch(() => null);
  if (!licRow) {
    await run(`CREATE TABLE IF NOT EXISTS system_license (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      license_key TEXT NOT NULL DEFAULT '',
      trial_started_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      activated_at DATETIME DEFAULT NULL,
      last_activity_at TEXT DEFAULT NULL,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);
    await run(`INSERT OR IGNORE INTO system_license (id, license_key) VALUES (1, '')`);
    licRow = await get(`SELECT * FROM system_license WHERE id = 1`);
  }
  const [countRow, observedMaxMs] = await Promise.all([
    get(`SELECT COUNT(*) AS count FROM studies`),
    getLatestObservedTimestampMs()
  ]);
  const nowMs = getEffectiveNowMs(options);
  const lastActivityMs = options && options.lastActivityMs !== undefined
    ? options.lastActivityMs
    : observedMaxMs;

  const state = licensing.resolveLicenseState({
    licenseKey: licRow ? licRow.license_key : '',
    trialStartedAt: licRow ? licRow.trial_started_at : null,
    studyCount: countRow ? Number(countRow.count) || 0 : 0,
    nowMs,
    lastActivityMs,
    ...(options || {})
  });
  return {
    ...state,
    enforcement_enabled: true,
    activated_at: licRow && licRow.activated_at ? licRow.activated_at : null,
    license_type: state.plan_type || null
  };
}

async function activateLicenseKey(rawKey, options = null) {
  const nowMs = getEffectiveNowMs(options);
  const observedMaxMs = await getLatestObservedTimestampMs();
  const lastActivityMs = options && options.lastActivityMs !== undefined
    ? options.lastActivityMs
    : observedMaxMs;

  const verified = licensing.verifyLicenseKey(rawKey, {
    nowMs,
    lastActivityMs,
    ...(options || {})
  });
  if (!verified.valid) {
    const err = new Error(verified.error || 'مفتاح الترخيص غير صالح.');
    err.status = 400;
    err.code = verified.code || 'LICENSE_INVALID';
    throw err;
  }
  const compactKey = String(rawKey).replace(/\s+/g, '');
  const nowIso = new Date(nowMs).toISOString();
  await run(`CREATE TABLE IF NOT EXISTS system_license (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    license_key TEXT NOT NULL DEFAULT '',
    trial_started_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    activated_at DATETIME DEFAULT NULL,
    last_activity_at TEXT DEFAULT NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);
  try {
    await run('ALTER TABLE system_license ADD COLUMN last_activity_at TEXT DEFAULT NULL');
  } catch (_) {}
  await run(
    `INSERT INTO system_license (id, license_key, activated_at, last_activity_at, updated_at)
     VALUES (1, ?, CURRENT_TIMESTAMP, ?, CURRENT_TIMESTAMP)
     ON CONFLICT(id) DO UPDATE SET
       license_key = excluded.license_key,
       activated_at = CURRENT_TIMESTAMP,
       last_activity_at = CASE
         WHEN system_license.last_activity_at IS NULL OR system_license.last_activity_at = '' OR excluded.last_activity_at > system_license.last_activity_at
           THEN excluded.last_activity_at
         ELSE system_license.last_activity_at
       END,
       updated_at = CURRENT_TIMESTAMP`,
    [compactKey, nowIso]
  );

  // Mirror facility_mode into center_settings for export/display convenience,
  // though getCenterSettings() ALWAYS re-verifies system_license.license_key.
  await seedCenterSettingsIfEmpty();
  const currentSettings = await get(`SELECT center_name_ar FROM center_settings WHERE id = 1`);
  if (currentSettings && !String(currentSettings.center_name_ar || '').trim() && verified.facility_name) {
    await run(
      `UPDATE center_settings
       SET facility_type = ?, center_name_ar = ?, updated_at = CURRENT_TIMESTAMP
       WHERE id = 1`,
      [verified.facility_mode, verified.facility_name]
    );
  } else {
    await run(
      `UPDATE center_settings
       SET facility_type = ?, updated_at = CURRENT_TIMESTAMP
       WHERE id = 1`,
      [verified.facility_mode]
    );
  }

  return getSystemLicenseState({ nowMs, ...(options || {}) });
}

async function getCenterSettings() {
  let row = await get(`SELECT * FROM center_settings WHERE id = 1`);
  if (!row) {
    await seedCenterSettingsIfEmpty();
    row = await get(`SELECT * FROM center_settings WHERE id = 1`);
  }
  const licenseState = await getSystemLicenseState();
  const { manager_pin, ...safe } = { ...DEFAULT_CENTER_SETTINGS, ...(row || {}) };
  // SECURITY: Authoritative facility_mode / facility_type ALWAYS comes from
  // cryptographically verified license state, NEVER from raw DB column edits.
  return {
    ...safe,
    app_brand: 'MedCore',
    powered_by: 'Powered by MK',
    facility_type: licenseState.facility_mode,
    facility_mode: licenseState.facility_mode,
    facility_mode_label_ar: licenseState.facility_mode_label_ar,
    facility_mode_label_en: licenseState.facility_mode_label_en,
    facility_mode_badge_ar: licenseState.facility_mode_badge_ar,
    allowed_modalities: licenseState.allowed_modalities,
    capabilities: licenseState.capabilities,
    hardware_id: licenseState.hardware_id,
    license_status: licenseState.status,
    license_enforcement_enabled: licenseState.enforcement_enabled !== false,
    license_active: licenseState.is_active,
    license_message: licenseState.message,
    licensed_facility_name: licenseState.licensed_facility_name,
    license_expires_at: licenseState.expires_at,
    license_is_lifetime: licenseState.is_lifetime,
    license_days_remaining: licenseState.days_remaining,
    license_renewal_warning: Boolean(licenseState.renewal_warning),
    license_in_grace_period: Boolean(licenseState.in_grace_period),
    license_grace_days_remaining: Number(licenseState.grace_days_remaining) || 0,
    license_clock_rollback: Boolean(licenseState.clock_rollback),
    license_trial: licenseState.trial,
    manager_pin_set: Boolean(manager_pin)
  };
}

function hashPassword(plainPassword) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derivedKey = crypto.scryptSync(String(plainPassword), salt, 64).toString('hex');
  return `scrypt$${salt}$${derivedKey}`;
}

function verifyPassword(plainPassword, storedHash) {
  if (typeof plainPassword !== 'string' || typeof storedHash !== 'string') return false;
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, keyHex] = parts;
  if (!salt || !keyHex || keyHex.length !== 128) return false;
  try {
    const expected = Buffer.from(keyHex, 'hex');
    const actual = crypto.scryptSync(plainPassword, salt, 64);
    if (expected.length !== actual.length) return false;
    return crypto.timingSafeEqual(expected, actual);
  } catch (_err) {
    return false;
  }
}

function hashSessionToken(rawToken) {
  return crypto.createHash('sha256').update(String(rawToken || '')).digest('hex');
}

const WELL_KNOWN_DEFAULT_PASSWORD = 'admin123';

// Bootstrap only when there are no users at all; never recreate accounts on an
// existing installation or restore. Staff accounts must be created by an admin.
// Changing the documented fallback password is recommended, but optional.
async function seedDefaultAdminIfEmpty() {
  const row = await get(`SELECT COUNT(*) AS count FROM users`);
  if (row && row.count === 0) {
    const configured = process.env.DEFAULT_ADMIN_PASSWORD;
    await run(
      `INSERT INTO users (username, password_hash, full_name, role, is_active, must_change_password)
       VALUES ('admin', ?, 'مدير النظام', 'admin', 1, ?)`,
      [hashPassword(configured || WELL_KNOWN_DEFAULT_PASSWORD), 0]
    );
    console.log(configured
      ? 'Created the initial administrator account.'
      : 'Created the initial administrator account (admin / admin123). Password changes are optional; a unique password is recommended.');
  }
}

// Retain the column for backup/schema compatibility, but retire forced changes
// on both new and upgraded installations. Never change the actual password here.
async function migrateUsersMustChangePasswordIfNeeded() {
  const cols = await all(`PRAGMA table_info(users)`);
  if (!cols.some(col => col.name === 'must_change_password')) {
    await run(`ALTER TABLE users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0 CHECK(must_change_password IN (0, 1))`);
  }
  await run('UPDATE users SET must_change_password = 0 WHERE must_change_password != 0');
}

// A dedicated connection keeps multi-statement finance transactions isolated from
// unrelated awaits on the application's shared connection. BEGIN IMMEDIATE also
// serializes payouts, collection and shift closure across concurrent requests.
//
// Transactions are additionally queued in JS before opening their connection:
// letting many BEGIN IMMEDIATE calls race each other can starve the driver's
// shared worker pool (waiters block the pool while the current writer still
// needs a worker to execute its statements), which surfaces as SQLITE_BUSY
// timeouts for everyone. Queueing preserves the exact same serialization
// guarantees while guaranteeing the active writer always gets a worker.
let transactionQueue = Promise.resolve();

function withTransaction(work) {
  if (closingConnection || !db) return Promise.reject(Object.assign(new Error('قاعدة البيانات قيد الاستعادة؛ أعد المحاولة بعد اكتمالها.'), {status:503}));
  const pending = transactionQueue.then(() => {
    if (closingConnection || !db) {
      return Promise.reject(Object.assign(new Error('قاعدة البيانات قيد الاستعادة؛ أعد المحاولة بعد اكتمالها.'), {status:503}));
    }
    return runTransaction(work);
  });
  transactionQueue = pending.then(() => {}, () => {});
  activeTransactions.add(pending);
  pending.finally(() => activeTransactions.delete(pending)).catch(() => {});
  return pending;
}

async function runTransaction(work) {
  if (!db) throw new Error('Database connection is not initialized');
  // A transaction opens its own connection straight to the database file, so it
  // must obey the same stale-database guard as the shared connection.
  if (writesBlockedReason) throw writesBlockedError();
  const conn = await new Promise((resolve, reject) => {
    const connection = new sqlite3.Database(DB_PATH, err => err ? reject(err) : resolve(connection));
  });
  conn.configure('busyTimeout', 5000);
  const tx = {
    run: (sql, params = []) => new Promise((resolve, reject) => conn.run(sql, params, function (err) {
      if (err) reject(err); else resolve({ lastID: this.lastID, changes: this.changes });
    })),
    get: (sql, params = []) => new Promise((resolve, reject) => conn.get(sql, params, (err, row) => err ? reject(err) : resolve(row))),
    all: (sql, params = []) => new Promise((resolve, reject) => conn.all(sql, params, (err, rows) => err ? reject(err) : resolve(rows)))
  };
  let began = false;
  try {
    await tx.run('PRAGMA busy_timeout = 5000');
    await tx.run('PRAGMA synchronous = NORMAL');
    await tx.run('PRAGMA foreign_keys = ON');
    // BEGIN IMMEDIATE can still surface SQLITE_BUSY after the full busy-timeout
    // window when a burst of concurrent finance writes queues up behind one
    // writer. A failed BEGIN starts no transaction at all, so retrying it is
    // always safe; each retry also frees the driver worker thread between
    // attempts so the current writer can drain the queue.
    let beginAttempts = 0;
    for (;;) {
      try {
        await tx.run('BEGIN IMMEDIATE');
        began = true;
        break;
      } catch (beginErr) {
        if (!beginErr || beginErr.code !== 'SQLITE_BUSY' || beginAttempts >= 4) throw beginErr;
        beginAttempts += 1;
        await new Promise(resolve => setTimeout(resolve, 75 * beginAttempts + Math.floor(Math.random() * 75)));
      }
    }
    const result = await work(tx);
    await tx.run('COMMIT'); began = false;
    return result;
  } catch (err) {
    if (began) await tx.run('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await new Promise(resolve => conn.close(resolve));
  }
}

async function migrateFinance() {
  // Called after the legacy studies rebuild, so a restore of an older database
  // receives the same idempotent migration as an ordinary startup.
  await withTransaction(async tx => {
    const userCols = new Set((await tx.all('PRAGMA table_info(users)')).map(col => col.name));
    if (!userCols.has('commission_type')) await tx.run("ALTER TABLE users ADD COLUMN commission_type TEXT NOT NULL DEFAULT 'percentage' CHECK(commission_type IN ('percentage','fixed'))");
    if (!userCols.has('commission_value')) await tx.run("ALTER TABLE users ADD COLUMN commission_value REAL NOT NULL DEFAULT 0 CHECK(commission_value >= 0 AND commission_value <= 1000000 AND (commission_type != 'percentage' OR commission_value <= 100))");
    const studyCols = new Set((await tx.all('PRAGMA table_info(studies)')).map(col => col.name));
    if (!studyCols.has('collected_by')) await tx.run('ALTER TABLE studies ADD COLUMN collected_by INTEGER REFERENCES users(id) ON DELETE RESTRICT');
    await tx.run(`CREATE TABLE IF NOT EXISTS finance_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
    await tx.run(`CREATE TABLE IF NOT EXISTS finance_shifts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
      opened_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      closed_at TEXT,
      closed_by INTEGER REFERENCES users(id) ON DELETE RESTRICT,
      expected_cash REAL,
      handed_amount REAL,
      difference REAL,
      close_note TEXT NOT NULL DEFAULT '',
      CHECK ((closed_at IS NULL AND closed_by IS NULL AND handed_amount IS NULL)
        OR (closed_at IS NOT NULL AND closed_by IS NOT NULL AND handed_amount >= 0))
    )`);
    await tx.run(`CREATE UNIQUE INDEX IF NOT EXISTS idx_one_open_shift ON finance_shifts(employee_id) WHERE closed_at IS NULL`);
    await tx.run(`CREATE TABLE IF NOT EXISTS study_payments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      study_id INTEGER NOT NULL REFERENCES studies(id) ON DELETE RESTRICT,
      collected_by INTEGER REFERENCES users(id) ON DELETE RESTRICT,
      shift_id INTEGER REFERENCES finance_shifts(id) ON DELETE RESTRICT,
      amount REAL NOT NULL CHECK(amount != 0),
      payment_method TEXT NOT NULL CHECK(payment_method IN ('Cash','InstaPay','Card','Wallet','Vodafone Cash','Insurance')),
      kind TEXT NOT NULL DEFAULT 'collection' CHECK(kind IN ('collection','correction','legacy','refund','legacy_refund')),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`);
    // SQLite cannot alter a CHECK constraint. Rebuild the old ledger in the
    // same transaction, preserving IDs and immutable historical movements.
    const paymentSchema = await tx.get("SELECT sql FROM sqlite_master WHERE type='table' AND name='study_payments'");
    if (!paymentSchema.sql.includes("'legacy_refund'") || !paymentSchema.sql.includes("'Card'")) {
      await tx.run(`CREATE TABLE study_payments_refund_migration (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        study_id INTEGER NOT NULL REFERENCES studies(id) ON DELETE RESTRICT,
        collected_by INTEGER REFERENCES users(id) ON DELETE RESTRICT,
        shift_id INTEGER REFERENCES finance_shifts(id) ON DELETE RESTRICT,
        amount REAL NOT NULL CHECK(amount != 0),
        payment_method TEXT NOT NULL CHECK(payment_method IN ('Cash','InstaPay','Card','Wallet','Vodafone Cash','Insurance')),
        kind TEXT NOT NULL DEFAULT 'collection' CHECK(kind IN ('collection','correction','legacy','refund','legacy_refund')),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`);
      await tx.run(`INSERT INTO study_payments_refund_migration
        (id,study_id,collected_by,shift_id,amount,payment_method,kind,created_at)
        SELECT id,study_id,collected_by,shift_id,amount,payment_method,kind,created_at FROM study_payments`);
      // These study triggers reference the old table and are recreated below.
      await tx.run('DROP TRIGGER IF EXISTS finance_payment_insert');
      await tx.run('DROP TRIGGER IF EXISTS finance_payment_update');
      await tx.run('DROP TRIGGER IF EXISTS finance_sync_payments_ledger');
      await tx.run('DROP TABLE study_payments');
      await tx.run('ALTER TABLE study_payments_refund_migration RENAME TO study_payments');
    }
    await tx.run(`CREATE INDEX IF NOT EXISTS idx_payments_shift ON study_payments(shift_id)`);
    await tx.run(`CREATE INDEX IF NOT EXISTS idx_payments_created ON study_payments(created_at)`);
    await tx.run(`CREATE INDEX IF NOT EXISTS idx_payments_study ON study_payments(study_id)`);
    await tx.run(`CREATE UNIQUE INDEX IF NOT EXISTS idx_one_cancellation_refund ON study_payments(study_id) WHERE kind IN ('refund','legacy_refund')`);
    await tx.run(`CREATE TABLE IF NOT EXISTS doctor_payouts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      doctor_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
      amount REAL NOT NULL CHECK(amount > 0),
      cases_count INTEGER NOT NULL CHECK(cases_count > 0),
      period_note TEXT NOT NULL DEFAULT '',
      paid_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      paid_by INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
      expense_id INTEGER NOT NULL UNIQUE REFERENCES expenses(id) ON DELETE RESTRICT,
      request_key TEXT NOT NULL UNIQUE,
      period_from TEXT,
      period_to TEXT
    )`);
    await tx.run(`CREATE INDEX IF NOT EXISTS idx_payouts_doctor ON doctor_payouts(doctor_id)`);
    await tx.run(`CREATE TABLE IF NOT EXISTS doctor_payout_cases (
      study_id INTEGER PRIMARY KEY REFERENCES studies(id) ON DELETE RESTRICT,
      payout_id INTEGER NOT NULL REFERENCES doctor_payouts(id) ON DELETE RESTRICT,
      commission_type TEXT NOT NULL CHECK(commission_type IN ('percentage','fixed')),
      commission_value REAL NOT NULL CHECK(commission_value >= 0),
      study_price REAL NOT NULL,
      amount REAL NOT NULL CHECK(amount >= 0)
    )`);
    await tx.run(`CREATE INDEX IF NOT EXISTS idx_payout_cases_payout ON doctor_payout_cases(payout_id)`);
    const migrated = await tx.get("SELECT name FROM finance_migrations WHERE name = 'payment-ledger-v1'");
    if (!migrated) {
      // Historical balances have no trustworthy collector or payment timestamp.
      // Preserve them as explicitly unknown, never attribute them to today's staff.
      await tx.run(`INSERT INTO study_payments(study_id,amount,payment_method,kind,created_at)
        SELECT id, ROUND(paid_amount,2), payment_method, 'legacy', created_at FROM studies WHERE ROUND(paid_amount,2) != 0`);
      await tx.run("INSERT INTO finance_migrations(name) VALUES ('payment-ledger-v1')");
    }
    // Older versions stored cancellation refunds only on the study. Preserve
    // them as explicitly unattributed legacy movements, never in a past shift.
    const refundsMigrated = await tx.get("SELECT name FROM finance_migrations WHERE name = 'refund-ledger-v1'");
    if (!refundsMigrated) {
      await tx.run(`INSERT INTO study_payments(study_id,amount,payment_method,kind,created_at)
        SELECT id, -ROUND(refund_amount,2), payment_method, 'legacy_refund',
               COALESCE(cancelled_at,created_at,CURRENT_TIMESTAMP)
        FROM studies WHERE status='cancelled' AND ROUND(refund_amount,2) > 0`);
      await tx.run("INSERT INTO finance_migrations(name) VALUES ('refund-ledger-v1')");
    }
    await tx.run(`CREATE TABLE IF NOT EXISTS payments_ledger (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      receipt_number TEXT UNIQUE NOT NULL,
      study_id INTEGER DEFAULT NULL REFERENCES studies(id) ON DELETE RESTRICT,
      package_id INTEGER DEFAULT NULL REFERENCES physio_packages(id) ON DELETE RESTRICT,
      contracted_entity_id INTEGER DEFAULT NULL REFERENCES contracted_entities(id) ON DELETE RESTRICT,
      study_payment_id INTEGER DEFAULT NULL UNIQUE,
      debtor_type TEXT NOT NULL DEFAULT 'patient' CHECK(debtor_type IN ('patient', 'entity')),
      amount REAL NOT NULL CHECK(amount != 0),
      payment_method TEXT NOT NULL CHECK(payment_method IN ('Cash', 'InstaPay', 'Card', 'Wallet', 'Vodafone Cash', 'Insurance')),
      entry_kind TEXT NOT NULL DEFAULT 'initial' CHECK(entry_kind IN ('initial', 'installment', 'entity_settlement', 'refund', 'correction', 'legacy', 'legacy_refund')),
      collected_by INTEGER REFERENCES users(id) ON DELETE RESTRICT,
      collected_by_name TEXT NOT NULL DEFAULT '',
      shift_id INTEGER REFERENCES finance_shifts(id) ON DELETE RESTRICT,
      notes TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`);
    const ledgerSchema = await tx.get("SELECT sql FROM sqlite_master WHERE type='table' AND name='payments_ledger'");
    if (ledgerSchema && ledgerSchema.sql && !ledgerSchema.sql.includes("'Card'")) {
      await tx.run(`CREATE TABLE payments_ledger_method_migration (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        receipt_number TEXT UNIQUE NOT NULL,
        study_id INTEGER DEFAULT NULL REFERENCES studies(id) ON DELETE RESTRICT,
        package_id INTEGER DEFAULT NULL REFERENCES physio_packages(id) ON DELETE RESTRICT,
        contracted_entity_id INTEGER DEFAULT NULL REFERENCES contracted_entities(id) ON DELETE RESTRICT,
        study_payment_id INTEGER DEFAULT NULL UNIQUE,
        debtor_type TEXT NOT NULL DEFAULT 'patient' CHECK(debtor_type IN ('patient', 'entity')),
        amount REAL NOT NULL CHECK(amount != 0),
        payment_method TEXT NOT NULL CHECK(payment_method IN ('Cash', 'InstaPay', 'Card', 'Wallet', 'Vodafone Cash', 'Insurance')),
        entry_kind TEXT NOT NULL DEFAULT 'initial' CHECK(entry_kind IN ('initial', 'installment', 'entity_settlement', 'refund', 'correction', 'legacy', 'legacy_refund')),
        collected_by INTEGER REFERENCES users(id) ON DELETE RESTRICT,
        collected_by_name TEXT NOT NULL DEFAULT '',
        shift_id INTEGER REFERENCES finance_shifts(id) ON DELETE RESTRICT,
        notes TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`);
      await tx.run(`INSERT INTO payments_ledger_method_migration
        (id,receipt_number,study_id,package_id,contracted_entity_id,study_payment_id,debtor_type,amount,payment_method,entry_kind,collected_by,collected_by_name,shift_id,notes,created_at)
        SELECT id,receipt_number,study_id,package_id,contracted_entity_id,study_payment_id,debtor_type,amount,payment_method,entry_kind,collected_by,collected_by_name,shift_id,notes,created_at FROM payments_ledger`);
      await tx.run('DROP TRIGGER IF EXISTS finance_sync_payments_ledger');
      await tx.run('DROP TRIGGER IF EXISTS finance_immutable_payments_ledger_update');
      await tx.run('DROP TRIGGER IF EXISTS finance_immutable_payments_ledger_delete');
      await tx.run('DROP TRIGGER IF EXISTS finance_payments_ledger_open_shift');
      await tx.run('DROP TABLE payments_ledger');
      await tx.run('ALTER TABLE payments_ledger_method_migration RENAME TO payments_ledger');
    }
    await tx.run(`CREATE INDEX IF NOT EXISTS idx_payments_ledger_study ON payments_ledger(study_id)`);
    await tx.run(`CREATE INDEX IF NOT EXISTS idx_payments_ledger_package ON payments_ledger(package_id)`);
    await tx.run(`CREATE INDEX IF NOT EXISTS idx_payments_ledger_entity ON payments_ledger(contracted_entity_id)`);
    await tx.run(`CREATE INDEX IF NOT EXISTS idx_payments_ledger_shift ON payments_ledger(shift_id)`);
    await tx.run(`CREATE INDEX IF NOT EXISTS idx_payments_ledger_created ON payments_ledger(created_at)`);

    // Ensure all existing study_payments (including migrated legacy/refund rows) are mirrored idempotently.
    await tx.run(`INSERT OR IGNORE INTO payments_ledger (
      receipt_number, study_id, package_id, contracted_entity_id, study_payment_id,
      debtor_type, amount, payment_method, entry_kind, collected_by, collected_by_name, shift_id, created_at
    )
    SELECT
      'RCP-S-' || printf('%06d', sp.id),
      sp.study_id,
      st.package_id,
      st.contracted_entity_id,
      sp.id,
      COALESCE(st.debtor_type, 'patient'),
      sp.amount,
      sp.payment_method,
      CASE
        WHEN sp.kind IN ('legacy', 'legacy_refund', 'refund', 'correction') THEN sp.kind
        ELSE 'initial'
      END,
      sp.collected_by,
      COALESCE(u.full_name, ''),
      sp.shift_id,
      sp.created_at
    FROM study_payments sp
    LEFT JOIN studies st ON st.id = sp.study_id
    LEFT JOIN users u ON u.id = sp.collected_by`);

    // Triggers make the study balance and its delta ledger a single atomic SQLite
    // statement, including calls through existing registration/update endpoints.
    await tx.run(`CREATE TRIGGER IF NOT EXISTS finance_payment_insert AFTER INSERT ON studies
      WHEN ROUND(NEW.paid_amount,2) != 0
      BEGIN
        SELECT CASE WHEN NEW.collected_by IS NULL THEN RAISE(ABORT,'finance_collector_required') END;
        INSERT INTO finance_shifts(employee_id)
          SELECT NEW.collected_by WHERE NOT EXISTS(SELECT 1 FROM finance_shifts WHERE employee_id=NEW.collected_by AND closed_at IS NULL);
        INSERT INTO study_payments(study_id,collected_by,shift_id,amount,payment_method)
          VALUES(NEW.id,NEW.collected_by,(SELECT id FROM finance_shifts WHERE employee_id=NEW.collected_by AND closed_at IS NULL),ROUND(NEW.paid_amount,2),NEW.payment_method);
      END`);
    await tx.run(`CREATE TRIGGER IF NOT EXISTS finance_payment_update AFTER UPDATE OF paid_amount ON studies
      WHEN ROUND(NEW.paid_amount,2) != ROUND(OLD.paid_amount,2)
      BEGIN
        SELECT CASE WHEN NEW.collected_by IS NULL THEN RAISE(ABORT,'finance_collector_required') END;
        INSERT INTO finance_shifts(employee_id)
          SELECT NEW.collected_by WHERE NOT EXISTS(SELECT 1 FROM finance_shifts WHERE employee_id=NEW.collected_by AND closed_at IS NULL);
        INSERT INTO study_payments(study_id,collected_by,shift_id,amount,payment_method,kind)
          VALUES(NEW.id,NEW.collected_by,(SELECT id FROM finance_shifts WHERE employee_id=NEW.collected_by AND closed_at IS NULL),ROUND(NEW.paid_amount-OLD.paid_amount,2),NEW.payment_method,
          CASE WHEN NEW.paid_amount < OLD.paid_amount THEN 'correction' ELSE 'collection' END);
      END`);
    await tx.run('DROP TRIGGER IF EXISTS finance_sync_payments_ledger');
    await tx.run(`CREATE TRIGGER IF NOT EXISTS finance_sync_payments_ledger AFTER INSERT ON study_payments
      BEGIN
        INSERT INTO payments_ledger (
          receipt_number, study_id, package_id, contracted_entity_id, study_payment_id,
          debtor_type, amount, payment_method, entry_kind, collected_by, collected_by_name, shift_id, created_at
        )
        VALUES (
          'RCP-S-' || printf('%06d', NEW.id),
          NEW.study_id,
          (SELECT package_id FROM studies WHERE id = NEW.study_id),
          (SELECT contracted_entity_id FROM studies WHERE id = NEW.study_id),
          NEW.id,
          COALESCE((SELECT debtor_type FROM studies WHERE id = NEW.study_id), 'patient'),
          NEW.amount,
          NEW.payment_method,
          CASE
            WHEN NEW.kind IN ('legacy', 'legacy_refund', 'refund', 'correction') THEN NEW.kind
            WHEN (SELECT COUNT(*) FROM study_payments WHERE study_id = NEW.study_id AND id < NEW.id AND amount > 0) > 0 THEN
              CASE WHEN COALESCE((SELECT debtor_type FROM studies WHERE id = NEW.study_id), 'patient') = 'entity' THEN 'entity_settlement' ELSE 'installment' END
            ELSE 'initial'
          END,
          NEW.collected_by,
          COALESCE((SELECT full_name FROM users WHERE id = NEW.collected_by), ''),
          NEW.shift_id,
          NEW.created_at
        );
      END`);
    await tx.run(`CREATE TRIGGER IF NOT EXISTS finance_settled_study BEFORE UPDATE ON studies
      WHEN EXISTS(SELECT 1 FROM doctor_payout_cases WHERE study_id=OLD.id)
        AND (NEW.price != OLD.price OR NEW.assigned_doctor_id IS NOT OLD.assigned_doctor_id OR NEW.status != 'completed')
      BEGIN SELECT RAISE(ABORT,'finance_settled_study'); END`);
    for (const action of ['UPDATE','DELETE']) {
      await tx.run(`CREATE TRIGGER IF NOT EXISTS finance_payout_expense_${action.toLowerCase()} BEFORE ${action} ON expenses
        WHEN EXISTS(SELECT 1 FROM doctor_payouts WHERE expense_id=OLD.id)
        BEGIN SELECT RAISE(ABORT,'finance_payout_expense_locked'); END`);
      for (const table of ['study_payments','payments_ledger','doctor_payouts','doctor_payout_cases']) {
        await tx.run(`CREATE TRIGGER IF NOT EXISTS finance_immutable_${table}_${action.toLowerCase()} BEFORE ${action} ON ${table}
          BEGIN SELECT RAISE(ABORT,'finance_immutable_record'); END`);
      }
    }
    await tx.run(`CREATE TRIGGER IF NOT EXISTS finance_closed_shift BEFORE UPDATE ON finance_shifts
      WHEN OLD.closed_at IS NOT NULL BEGIN SELECT RAISE(ABORT,'finance_closed_shift'); END`);
    await tx.run(`CREATE TRIGGER IF NOT EXISTS finance_shift_no_delete BEFORE DELETE ON finance_shifts
      BEGIN SELECT RAISE(ABORT,'finance_immutable_record'); END`);
    await tx.run(`CREATE TRIGGER IF NOT EXISTS finance_refund_sign BEFORE INSERT ON study_payments
      WHEN NEW.kind IN ('refund','legacy_refund') AND NEW.amount >= 0
      BEGIN SELECT RAISE(ABORT,'finance_invalid_refund'); END`);
    await tx.run('DROP TRIGGER IF EXISTS finance_payments_open_shift');
    await tx.run(`CREATE TRIGGER IF NOT EXISTS finance_payments_open_shift BEFORE INSERT ON study_payments
      WHEN NEW.kind NOT IN ('legacy','legacy_refund') AND NOT EXISTS(SELECT 1 FROM finance_shifts WHERE id=NEW.shift_id AND employee_id=NEW.collected_by AND closed_at IS NULL)
      BEGIN SELECT RAISE(ABORT,'finance_closed_shift'); END`);
    await tx.run('DROP TRIGGER IF EXISTS finance_payments_ledger_open_shift');
    await tx.run(`CREATE TRIGGER IF NOT EXISTS finance_payments_ledger_open_shift BEFORE INSERT ON payments_ledger
      WHEN NEW.study_payment_id IS NULL AND NEW.entry_kind NOT IN ('legacy','legacy_refund')
      BEGIN
        SELECT CASE WHEN NEW.collected_by IS NULL THEN RAISE(ABORT,'finance_collector_required') END;
        SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM finance_shifts WHERE id=NEW.shift_id AND employee_id=NEW.collected_by AND closed_at IS NULL)
          THEN RAISE(ABORT,'finance_closed_shift') END;
      END`);
  });
}

async function initDatabase() {
  if (!db) {
    await openConnection();
  }
  await run(`PRAGMA busy_timeout = 5000`);
  await run(`PRAGMA foreign_keys = ON`);
  await run(`PRAGMA journal_mode = WAL`);
  await run(`PRAGMA synchronous = NORMAL`);
  await migrateLegacyStudiesIfNeeded();
  await createSchemaTables();
  await migrateCenterSettingsFacilityTypeIfNeeded();
  await migrateFacilityAndTemplateConstraintsIfNeeded();
  await migrateStudiesStatusConstraintIfNeeded();
  await migrateAuditLogsIfNeeded();
  await migrateCenterSettingsManagerPinIfNeeded();
  await migrateFinance();
  await createExtensionTablesIfNeeded();
  await migrateUsersMustChangePasswordIfNeeded();
  await createIndexes();
  await seedCenterSettingsIfEmpty();
  await migrateManagerPinHashIfNeeded();
  await seedDefaultAdminIfEmpty();
  return db;
}

async function closeConnection() {
  closingConnection = true;
  await Promise.allSettled([...activeTransactions]);
  return new Promise((resolve, reject) => {
    if (!db) return resolve();
    db.close((err) => {
      if (err) {
        closingConnection = false;
        return reject(err);
      }
      db = null;
      resolve();
    });
  });
}

async function createSnapshot(destination) {
  await run('VACUUM INTO ?', [destination]);
}

async function generatePatientCode(connection = { get }) {
  const row = await connection.get(
    `SELECT MAX(CAST(patient_code AS INTEGER)) AS max_code
     FROM patients
     WHERE patient_code GLOB '[0-9]*' AND CAST(patient_code AS INTEGER) >= 1000`
  );
  let nextNum = row && Number(row.max_code) >= 1000 ? Number(row.max_code) + 1 : 1001;
  let candidate = String(nextNum);
  while (await connection.get(`SELECT id FROM patients WHERE patient_code = ?`, [candidate])) {
    nextNum += 1;
    candidate = String(nextNum);
  }
  return candidate;
}

async function generateAccessionNumber(connection = { get }) {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  const prefix = `ACC-${y}${m}${d}-`;
  const row = await connection.get(
    `SELECT accession_number FROM studies WHERE accession_number LIKE ? ORDER BY id DESC LIMIT 1`,
    [`${prefix}%`]
  );
  let nextNum = 1;
  if (row && row.accession_number) {
    const parts = row.accession_number.split('-');
    const parsed = parseInt(parts[2], 10);
    if (!Number.isNaN(parsed)) {
      nextNum = parsed + 1;
    }
  }
  let candidate = `${prefix}${String(nextNum).padStart(3, '0')}`;
  while (await connection.get(`SELECT id FROM studies WHERE accession_number = ?`, [candidate])) {
    nextNum += 1;
    candidate = `${prefix}${String(nextNum).padStart(3, '0')}`;
  }
  return candidate;
}

async function generatePackageCode(connection = { get }) {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  const prefix = `PKG-${y}${m}${d}-`;
  const row = await connection.get(
    `SELECT package_code FROM physio_packages WHERE package_code LIKE ? ORDER BY id DESC LIMIT 1`,
    [`${prefix}%`]
  );
  let nextNum = 1;
  if (row && row.package_code) {
    const parts = row.package_code.split('-');
    const parsed = parseInt(parts[2], 10);
    if (!Number.isNaN(parsed)) {
      nextNum = parsed + 1;
    }
  }
  let candidate = `${prefix}${String(nextNum).padStart(3, '0')}`;
  while (await connection.get(`SELECT id FROM physio_packages WHERE package_code = ?`, [candidate])) {
    nextNum += 1;
    candidate = `${prefix}${String(nextNum).padStart(3, '0')}`;
  }
  return candidate;
}

async function createApprovalRequest({ study_id, request_type, payload_json, reason, requested_by }) {
  const result = await run(
    `INSERT INTO approval_requests (study_id, request_type, payload_json, reason, requested_by, status)
     VALUES (?, ?, ?, ?, ?, 'pending')`,
    [study_id, request_type, payload_json || '{}', reason || '', requested_by || null]
  );
  return get(`SELECT * FROM approval_requests WHERE id = ?`, [result.lastID]);
}

async function getApprovalRequest(id) {
  return get(`SELECT * FROM approval_requests WHERE id = ?`, [id]);
}

async function listApprovalRequests({ status, study_id } = {}) {
  const join = `
    LEFT JOIN users u_req ON u_req.id = approval_requests.requested_by
    LEFT JOIN users u_rev ON u_rev.id = approval_requests.reviewed_by
    LEFT JOIN studies st ON st.id = approval_requests.study_id
    LEFT JOIN patients p ON p.id = st.patient_id`;
  const cols = `approval_requests.*, u_req.full_name AS requested_by_name, u_rev.full_name AS reviewed_by_name,
    st.accession_number AS study_accession_number, st.study_name AS study_study_name,
    st.modality AS study_modality, st.status AS study_status,
    p.full_name AS patient_name, p.patient_code AS patient_code`;
  if (status) {
    return all(`SELECT ${cols} FROM approval_requests ${join} WHERE approval_requests.status = ? ORDER BY approval_requests.created_at DESC`, [status]);
  }
  if (study_id) {
    return all(`SELECT ${cols} FROM approval_requests ${join} WHERE approval_requests.study_id = ? ORDER BY approval_requests.created_at DESC`, [study_id]);
  }
  return all(`SELECT ${cols} FROM approval_requests ${join} ORDER BY approval_requests.created_at DESC`);
}

async function updateApprovalStatus(id, status, reviewed_by, executor = { run }) {
  await executor.run(
    `UPDATE approval_requests SET status = ?, reviewed_by = ?, reviewed_at = CURRENT_TIMESTAMP WHERE id = ?`,
    [status, reviewed_by || null, id]
  );
}

async function createAuditLog({ study_id, action_type, old_values, new_values, reason, changed_by, approved_by }, executor = { run }) {
  await executor.run(
    `INSERT INTO study_audit_logs (study_id, action_type, old_values, new_values, reason, changed_by, approved_by)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      study_id,
      action_type,
      old_values || '{}',
      new_values || '{}',
      reason || '',
      changed_by || null,
      approved_by || null
    ]
  );
}

async function listAuditLogs({ study_id, limit = 200 } = {}) {
  const join = `
    LEFT JOIN users u_ch ON u_ch.id = study_audit_logs.changed_by
    LEFT JOIN users u_ap ON u_ap.id = study_audit_logs.approved_by`;
  if (study_id) {
    return all(`SELECT study_audit_logs.*, u_ch.full_name AS changed_by_name, u_ap.full_name AS approved_by_name
      FROM study_audit_logs ${join} WHERE study_audit_logs.study_id = ? ORDER BY study_audit_logs.created_at DESC LIMIT ?`, [study_id, limit]);
  }
  return all(`SELECT study_audit_logs.*, u_ch.full_name AS changed_by_name, u_ap.full_name AS approved_by_name
    FROM study_audit_logs ${join} ORDER BY study_audit_logs.created_at DESC LIMIT ?`, [limit]);
}

// The shared manager PIN is stored as a salted scrypt hash, like passwords, so
// it is not readable from the database file or from backup archives.
function hashManagerPin(pin) {
  return pin ? hashPassword(String(pin)) : '';
}

async function isManagerPinSet() {
  const row = await get(`SELECT manager_pin FROM center_settings WHERE id = 1`);
  return Boolean(row && row.manager_pin);
}

async function verifyManagerPin(supplied) {
  const row = await get(`SELECT manager_pin FROM center_settings WHERE id = 1`);
  const stored = row && row.manager_pin ? row.manager_pin : '';
  if (!stored || typeof supplied !== 'string' || !supplied) return false;
  return verifyPassword(supplied, stored);
}

async function setManagerPin(pin) {
  await run(`UPDATE center_settings SET manager_pin = ?, updated_at = CURRENT_TIMESTAMP WHERE id = 1`, [hashManagerPin(pin)]);
}

// Granular patient-record permissions live on the user row. The raw JSON is
// returned as-is; lib/patient-record-permissions.js is the only place that
// interprets it, so no route has to parse or re-validate the blob.
async function getUserRecordPermissions(userId) {
  const row = await get(`SELECT id, role, department, record_permissions_json FROM users WHERE id = ?`, [userId]);
  if (!row) return null;
  return {
    id: row.id,
    role: row.role,
    department: row.department || '',
    record_permissions_json: row.record_permissions_json || '{}'
  };
}

async function setUserDepartment(userId, department) {
  const result = await run(
    `UPDATE users SET department = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
    [department || '', userId]
  );
  return result.changes > 0;
}

async function setUserRecordPermissions(userId, jsonBlob) {
  const result = await run(
    `UPDATE users SET record_permissions_json = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
    [jsonBlob || '{}', userId]
  );
  return result.changes > 0;
}

// Upgrade installations (and restored backups) that still hold a plain-text PIN.
async function migrateManagerPinHashIfNeeded() {
  const row = await get(`SELECT manager_pin FROM center_settings WHERE id = 1`);
  if (!row || !row.manager_pin || String(row.manager_pin).startsWith('scrypt$')) return;
  console.log('Hashing the stored manager PIN...');
  await run(`UPDATE center_settings SET manager_pin = ? WHERE id = 1`, [hashManagerPin(String(row.manager_pin).trim())]);
}

async function createExpense({ amount, category, description, recorded_by, expense_date, employee_id = null, shift_id = null, expense_kind = 'petty_cash' }) {
  const result = await run(
    `INSERT INTO daily_expenses (amount, category, description, recorded_by, expense_date, employee_id, shift_id, expense_kind)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [amount, category, description || '', recorded_by || '', expense_date, employee_id || null, shift_id || null, expense_kind || 'petty_cash']
  );
  return get(`SELECT * FROM daily_expenses WHERE id = ?`, [result.lastID]);
}

async function listExpenses(expense_date) {
  if (expense_date) {
    return all(`SELECT * FROM daily_expenses WHERE expense_date = ? ORDER BY created_at DESC`, [expense_date]);
  }
  return all(`SELECT * FROM daily_expenses ORDER BY created_at DESC`);
}

async function getDailyExpensesTotal(expense_date) {
  const row = await get(
    `SELECT COALESCE(SUM(amount), 0) AS total, COUNT(*) AS count FROM daily_expenses WHERE expense_date = ?`,
    [expense_date]
  );
  return { total: row ? row.total : 0, count: row ? row.count : 0 };
}

async function getExpense(id) {
  return get(`SELECT * FROM daily_expenses WHERE id = ?`, [id]);
}

async function deleteExpense(id) {
  await run(`DELETE FROM daily_expenses WHERE id = ?`, [id]);
}

module.exports = {
  DB_PATH,
  withTransaction,
  DEFAULT_CENTER_SETTINGS,
  initDatabase,
  openConnection,
  closeConnection,
  createSnapshot,
  run,
  get,
  all,
  getCenterSettings,
  getSystemLicenseState,
  isLicenseEnforcementEnabled,
  getLatestObservedTimestampMs,
  recordSystemClockActivity,
  activateLicenseKey,
  generatePatientCode,
  generateAccessionNumber,
  generatePackageCode,
  hashPassword,
  verifyPassword,
  hashSessionToken,
  WELL_KNOWN_DEFAULT_PASSWORD,
  createApprovalRequest,
  getApprovalRequest,
  listApprovalRequests,
  updateApprovalStatus,
  createAuditLog,
  listAuditLogs,
  hashManagerPin,
  isManagerPinSet,
  verifyManagerPin,
  setManagerPin,
  getUserRecordPermissions,
  setUserRecordPermissions,
  setUserDepartment,
  createExpense,
  listExpenses,
  getDailyExpensesTotal,
  getExpense,
  deleteExpense,
  setWritesBlocked,
  clearWritesBlocked,
  isWritesBlocked,
  statementWrites,
  getDb: () => db
};
