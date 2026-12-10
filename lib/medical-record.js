'use strict';

// Permanent patient medical record.
//
// IMPORTANT DESIGN CONSTRAINT — no duplicated clinical storage.
// A patient ALREADY owns exactly one permanent record: the `patients` row and
// its stable, unique `patient_code`. The clinical content already lives in:
//
//   studies            — every visit item / examination (visit_id groups a visit)
//   studies.report_text— the report (immutable & locked once status=completed)
//   studies.clinical_data_json — structured lab rows, prescriptions (medications),
//                                vitals, clinic diagnosis/notes, physio session data
//   patient_attachments— documents/images linked to patient + study
//   physio_packages    — physiotherapy treatment plans and session counts
//
// This module therefore BUILDS the medical record from those existing rows
// instead of copying them into a shadow table. It only adds what genuinely did
// not exist before: optional clinical notes (patient_clinical_notes) and an
// append-only audit trail (patient_record_audit).
//
// Returned objects are shaped for the doctor interface, but every field traces
// back to one authoritative row.

const permissions = require('./patient-record-permissions');

const NOTE_TYPES = Object.freeze([
  'clinical_note',      // ملاحظة سريرية
  'medical_history',    // تاريخ مرضي
  'diagnosis',          // تشخيص
  'treatment_plan',     // خطة علاج
  'follow_up'           // متابعة
]);

// Optional, specialty-specific note fields. Nothing here is mandatory: a doctor
// may save a note with only a free-text body, exactly like a paper card.
const SPECIALTY_FIELD_LIMITS = Object.freeze({
  specialty: 60,
  complaint: 500,
  examination: 1200,
  assessment: 1200,
  plan: 1200,
  follow_up_date: 20
});

function cleanText(value, max) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .trim()
    .slice(0, max);
}

function parseJsonObject(raw) {
  if (!raw) return {};
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  try {
    const parsed = JSON.parse(String(raw));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (_) {
    return {};
  }
}

function normalizeSpecialtyFields(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = {};
  for (const [key, limit] of Object.entries(SPECIALTY_FIELD_LIMITS)) {
    if (src[key] === undefined || src[key] === null) continue;
    const value = cleanText(src[key], limit);
    if (value) out[key] = value;
  }
  return out;
}

function plainSummary(html, max = 240) {
  const text = String(html || '')
    .replace(/<(?:br|\/p|\/div|\/li|\/tr)>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length <= max) return text;
  return `${text.slice(0, max)}…`;
}

function asNumber(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function isApprovedStudy(studyRow) {
  return Boolean(studyRow && (studyRow.status === 'completed' || studyRow.signed_at));
}

// ─── Audit trail ────────────────────────────────────────────────────────────

async function recordRecordAudit(db, {
  patientId,
  studyId = null,
  visitId = null,
  entityType,
  entityId = null,
  action,
  permission = '',
  user = null,
  details = {}
}) {
  const detailsJson = JSON.stringify(details && typeof details === 'object' ? details : {});
  await db.run(
    `INSERT INTO patient_record_audit
       (patient_id, study_id, visit_id, entity_type, entity_id, action, permission, user_id, user_name, details_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      patientId,
      studyId || null,
      visitId || null,
      cleanText(entityType, 40) || 'record',
      entityId || null,
      cleanText(action, 60) || 'access',
      cleanText(permission, 60),
      user && user.id ? user.id : null,
      cleanText(user && (user.full_name || user.username), 120),
      detailsJson
    ]
  );
}

// ─── Notes (the only new clinical content) ──────────────────────────────────

function sanitizeNoteRow(row) {
  const status = ['active', 'corrected', 'voided'].includes(row.status) ? row.status : 'active';
  const approved = Boolean(row.study_signed_at) || row.study_status === 'completed';
  return {
    id: Number(row.id),
    patient_id: Number(row.patient_id),
    study_id: row.study_id ? Number(row.study_id) : null,
    // The study this note is BOUND to. Survives deletion of that study, which
    // is what stops a linked note from becoming an unrestricted standalone one.
    owner_study_id: row.owner_study_id ? Number(row.owner_study_id) : null,
    owner_department: row.owner_department || '',
    // A note whose owning study has been deleted: retained, never editable, and
    // only projectable where the original authority can still be resolved.
    owner_study_missing: Boolean(row.owner_study_id) && !row.study_id,
    visit_id: row.visit_id ? Number(row.visit_id) : null,
    note_type: NOTE_TYPES.includes(row.note_type) ? row.note_type : 'clinical_note',
    title: row.title || '',
    body: row.body || '',
    specialty_fields: parseJsonObject(row.specialty_fields_json),
    author_id: row.author_id ? Number(row.author_id) : null,
    author_name: row.author_name || '',
    department: row.department || '',
    status,
    version: asNumber(row.version, 1),
    superseded_by: row.superseded_by ? Number(row.superseded_by) : null,
    created_at: row.created_at,
    updated_at: row.updated_at,
    // Whether the note's owning study is approved. A note can never be edited
    // when the study it belongs to has been finalized, even if the note itself
    // was never marked final — the report immutability rule always wins.
    study_approved: approved,
    editable: status === 'active' && !approved
  };
}

// ─── Canonical note authorization ───────────────────────────────────────────
//
// A linked clinical note is authorized by its OWNING STUDY on every path. The
// rules below are shared by the record projection, the standalone notes route
// and every note mutation so a second read path cannot disagree with the first.

/**
 * The authority a note is bound to.
 *
 *  - `owner_study_id` set  → bound to that study. `study_id` is only the
 *    CURRENT link: it is NULL once the study has been deleted, and a note whose
 *    owner is gone is DENIED, never re-scoped by its label.
 *  - no owner at all       → a genuinely standalone note (written without a
 *    study). Only these are scoped by their stored department label.
 *
 * Legacy rows written before `owner_study_id` existed are back-filled from a
 * still-live `study_id` by the migration; a row that carries `study_id` but no
 * owner is therefore reported as needing repair rather than trusted.
 */
function noteOwnerOf(noteLike) {
  const row = noteLike || {};
  const num = (value) => (value === null || value === undefined || value === ''
    ? null
    : Number(value));
  const ownerStudyId = num(row.owner_study_id);
  // listNotes()/loadNoteAuthority() carry the live study both as the note's own
  // `study_id` column and as the join's `live_study_id`.
  const liveStudyId = row.live_study_id !== undefined ? num(row.live_study_id) : num(row.study_id);
  return {
    ownerStudyId,
    liveStudyId,
    // A live study link IS verifiable authority, whether or not the recorded
    // owner was back-filled — the row in front of us is the authority.
    linked: liveStudyId !== null,
    // The owner was recorded but its study is gone (deletion cleared study_id
    // via ON DELETE SET NULL). Retained, but never downgraded to standalone.
    ownerGone: ownerStudyId !== null && liveStudyId === null,
    // Written with no study at all: the label is the only authority there is.
    standalone: ownerStudyId === null && liveStudyId === null
  };
}

/**
 * Load the row that carries a note's owner authority, including the live study
 * snapshot. Returns null when the note does not belong to this patient.
 *
 * `runner` may be a transaction handle, so callers that must authorize INSIDE
 * their write transaction get the same row the write will see.
 */
async function loadNoteAuthority(runner, noteId, patientId) {
  const row = await runner.get(
    `SELECT n.id, n.patient_id, n.status, n.version, n.department, n.study_id,
            n.owner_study_id, n.owner_department,
            s.id AS live_study_id, s.modality AS live_modality,
            s.clinical_data_json AS live_clinical_data_json,
            s.status AS live_status, s.signed_at AS live_signed_at,
            s.visit_id AS live_visit_id
     FROM patient_clinical_notes n
     LEFT JOIN studies s ON s.id = n.study_id
     WHERE n.id = ? AND n.patient_id = ?`,
    [noteId, patientId]
  );
  return row || null;
}

/**
 * Does the caller hold WRITE authority over this note?
 *
 * A linked note is governed by the department of its OWNING STUDY, resolved
 * from the owner row (NOT from the note's stored label, and NOT from a study
 * snapshot read before a concurrent reclassification). A note whose owner is
 * missing — deleted study, or a legacy row with no recorded owner — is refused
 * outright: an unverifiable authority is never a grant.
 *
 * Returns `{ allowed: true }` or `{ allowed: false, status, code, error }`.
 */
function evaluateNoteWriteAuthority(authority, scope) {
  const owner = noteOwnerOf(authority);
  if (owner.ownerGone) {
    // The note keeps the authority of a study that no longer exists. That
    // authority can never be resolved again, so the write is refused rather
    // than silently restored to the note's own label.
    return {
      allowed: false,
      status: 409,
      code: 'RECORD_NOTE_OWNER_GONE',
      error: 'الفحص المرتبط بهذه الملاحظة لم يعد موجوداً؛ لا يمكن تعديلها.'
    };
  }
  if (!owner.linked) {
    // Genuinely standalone: the label is the only authority there is.
    if (!scope.canWriteDepartment(authority.department)) {
      return {
        allowed: false,
        status: 403,
        code: 'RECORD_DEPARTMENT_DENIED',
        error: 'هذه الملاحظة تخص قسماً آخر؛ لا تملك صلاحية تعديلها.'
      };
    }
    return { allowed: true, department: authority.department || '' };
  }
  // Authorized against the CURRENT row of the owning study, re-read with the
  // note — never a snapshot taken before a concurrent reclassification.
  let clinical = {};
  try { clinical = parseJsonObject(authority.live_clinical_data_json); } catch (_) { clinical = {}; }
  const description = scope.describeStudy(
    { id: owner.liveStudyId, modality: authority.live_modality },
    clinical
  );
  if (!scope.canWriteDepartment(description.department)) {
    return {
      allowed: false,
      status: 403,
      code: 'RECORD_DEPARTMENT_DENIED',
      error: 'الفحص المرتبط بهذه الملاحظة يخص قسماً آخر؛ لا تملك صلاحية تعديلها.',
      department: description.department
    };
  }
  return { allowed: true, department: description.department };
}

/**
 * Does the caller hold READ authority over this note?
 *
 * Mirrors the write rule with the read predicate (`view_cross_department`
 * widens reads only) and reports the owner's department so projections can
 * stamp it.
 */
function evaluateNoteReadAuthority(authority, scope) {
  const owner = noteOwnerOf(authority);
  if (owner.ownerGone) {
    return { visible: false, department: authority.owner_department || '' };
  }
  if (!owner.linked) {
    return { visible: scope.canAccessDepartment(authority.department), department: authority.department || '' };
  }
  let clinical = {};
  try { clinical = parseJsonObject(authority.live_clinical_data_json); } catch (_) { clinical = {}; }
  const description = scope.describeStudy(
    { id: owner.liveStudyId, modality: authority.live_modality },
    clinical
  );
  return { visible: description.content_visible, department: description.department };
}

/**
 * List a patient's notes, optionally applying the shared visibility rule.
 *
 * When `scope` is supplied the decision is made on the RAW row, which still
 * carries the live owner join (`live_study_id`, `live_modality`,
 * `live_clinical_data_json`). Those columns are authorization inputs and are
 * deliberately not part of the API shape, so filtering happens here rather than
 * on the sanitized projection. Doing it in one place is what keeps the record
 * view and the standalone notes route from disagreeing.
 */
async function listNotes(db, patientId, { includeVoided = false, scope = null } = {}) {
  const rows = await db.all(
    `SELECT n.*, s.status AS study_status, s.signed_at AS study_signed_at,
            s.id AS live_study_id, s.modality AS live_modality,
            s.clinical_data_json AS live_clinical_data_json
     FROM patient_clinical_notes n
     LEFT JOIN studies s ON s.id = n.study_id
     WHERE n.patient_id = ?${includeVoided ? '' : " AND n.status <> 'voided'"}
     ORDER BY datetime(n.created_at) DESC, n.id DESC`,
    [patientId]
  );
  const visible = scope ? rows.filter((row) => evaluateNoteReadAuthority(row, scope).visible) : rows;
  return visible.map(sanitizeNoteRow);
}

/**
 * Create a note.
 *
 * Everything that decides WHETHER the note may exist runs inside the same
 * write transaction as the INSERT:
 *
 *  - the owning study is re-read there, so a concurrent reclassification
 *    (CT → LAB) cannot slip between an outer check and this write;
 *  - the caller's write department is asserted against THAT row;
 *  - approval is asserted there too: a note may never be appended under an
 *    already-approved report, which is what the Word Helper has always
 *    enforced and the browser route used to miss.
 *
 * The note records its owner (`owner_study_id`/`owner_department`) at write
 * time, which is what keeps it bound to its study after deletion clears
 * `study_id`.
 */
async function createNote(db, { patientId, studyId = null, visitId = null, noteType, title, body, specialtyFields, department, user, authorize }) {
  const cleanBody = cleanText(body, 20000);
  const cleanTitle = cleanText(title, 200);
  if (!cleanBody && !cleanTitle) {
    const err = new Error('أدخل نص الملاحظة أو عنوانها قبل الحفظ.');
    err.status = 400;
    throw err;
  }
  const type = NOTE_TYPES.includes(noteType) ? noteType : 'clinical_note';
  const requestedDepartment = cleanText(department, 20);
  const linkedStudyId = studyId ? Number(studyId) : null;
  return db.withTransaction(async (tx) => {
    let ownerDepartment = '';
    if (linkedStudyId) {
      // Re-read the owner INSIDE the transaction: this is the row the insert
      // will be bound to, so a reclassification committed just before us is
      // visible here rather than in a stale pre-transaction snapshot.
      const study = await tx.get(
        `SELECT id, patient_id, modality, clinical_data_json, status, signed_at
         FROM studies WHERE id = ?`,
        [linkedStudyId]
      );
      if (!study || Number(study.patient_id) !== Number(patientId)) {
        const err = new Error('الفحص المحدد لا ينتمي لهذا المريض.');
        err.status = 400;
        throw err;
      }
      // Report immutability wins: no new linked note under a finalized report.
      if (study.status === 'completed' || study.signed_at) {
        const err = new Error('التقرير معتمد ومقفل؛ لا يمكن إضافة ملاحظة مرتبطة به.');
        err.status = 409;
        throw err;
      }
      if (authorize) {
        let clinical = {};
        try { clinical = parseJsonObject(study.clinical_data_json); } catch (_) { clinical = {}; }
        const description = authorize.scope.describeStudy(
          { id: study.id, modality: study.modality },
          clinical
        );
        if (!authorize.scope.canWriteDepartment(description.department)) {
          const err = new Error('الفحص المحدد يخص قسماً آخر؛ لا تملك صلاحية إضافة ملاحظة عليه.');
          err.status = 403;
          err.code = 'RECORD_DEPARTMENT_DENIED';
          throw err;
        }
        ownerDepartment = description.department;
      }
    }
    const result = await tx.run(
      `INSERT INTO patient_clinical_notes
         (patient_id, study_id, visit_id, note_type, title, body, specialty_fields_json, author_id, author_name, department,
          owner_study_id, owner_department)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        patientId,
        linkedStudyId,
        visitId || null,
        type,
        cleanTitle,
        cleanBody,
        JSON.stringify(normalizeSpecialtyFields(specialtyFields)),
        user && user.id ? user.id : null,
        cleanText(user && (user.full_name || user.username), 120),
        // A linked note is stamped with its OWNING study's department; a
        // standalone note keeps the department the caller filed it in.
        linkedStudyId ? (ownerDepartment || requestedDepartment) : requestedDepartment,
        linkedStudyId,
        linkedStudyId ? (ownerDepartment || requestedDepartment) : ''
      ]
    );
    const row = await tx.get(
      `SELECT n.*, s.status AS study_status, s.signed_at AS study_signed_at
       FROM patient_clinical_notes n LEFT JOIN studies s ON s.id = n.study_id
       WHERE n.id = ?`,
      [result.lastID]
    );
    return sanitizeNoteRow(row);
  });
}

// Corrections are versioned, never destructive: the old note is retained with
// status='corrected' and the replacement row points back at it.
//
// The eligibility checks run INSIDE the write transaction. db.withTransaction
// serialises writers, so re-reading there is what prevents two concurrent
// corrections from both inserting "version 2" (leaving two active replacements
// and an original pointing at only one of them), and prevents a queued
// correction from committing after the owning study has been approved.
async function correctNote(db, { noteId, patientId, body, title, specialtyFields, reason, user, authorize }) {
  return db.withTransaction(async (tx) => {
    // The owner is re-resolved and re-authorized INSIDE this transaction, so a
    // study reclassified (CT → LAB) before we committed is seen here and the
    // write is refused, while an unchanged study stays editable by a clinician
    // whose write scope covers it.
    const authority = await loadNoteAuthority(tx, noteId, patientId);
    if (!authority) {
      const err = new Error('الملاحظة غير موجودة على ملف هذا المريض.');
      err.status = 404;
      throw err;
    }
    if (authorize) {
      const decision = evaluateNoteWriteAuthority(authority, authorize.scope);
      if (!decision.allowed) {
        const err = new Error(decision.error);
        err.status = decision.status;
        err.code = decision.code;
        throw err;
      }
    }
    const existing = await tx.get(
      `SELECT n.*, s.status AS study_status, s.signed_at AS study_signed_at
       FROM patient_clinical_notes n LEFT JOIN studies s ON s.id = n.study_id
       WHERE n.id = ? AND n.patient_id = ?`,
      [noteId, patientId]
    );
    if (!existing) {
      const err = new Error('الملاحظة غير موجودة على ملف هذا المريض.');
      err.status = 404;
      throw err;
    }
    if (existing.status !== 'active') {
      const err = new Error('لا يمكن تعديل ملاحظة سبق تصحيحها؛ أضف نسخة جديدة بدلاً من ذلك.');
      err.status = 409;
      throw err;
    }
    if (existing.study_status === 'completed' || existing.study_signed_at) {
      const err = new Error('الملاحظة مرتبطة بتقرير معتمد ومقفل؛ لا يمكن تعديلها.');
      err.status = 409;
      throw err;
    }

    const nextBody = body === undefined ? existing.body : cleanText(body, 20000);
    const nextTitle = title === undefined ? existing.title : cleanText(title, 200);
    const nextFields = specialtyFields === undefined
      ? parseJsonObject(existing.specialty_fields_json)
      : normalizeSpecialtyFields(specialtyFields);

    const inserted = await tx.run(
      `INSERT INTO patient_clinical_notes
         (patient_id, study_id, visit_id, note_type, title, body, specialty_fields_json, author_id, author_name, department, version,
          owner_study_id, owner_department)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        patientId,
        existing.study_id,
        existing.visit_id,
        existing.note_type,
        nextTitle,
        nextBody,
        JSON.stringify(nextFields),
        user && user.id ? user.id : null,
        cleanText(user && (user.full_name || user.username), 120),
        existing.department || '',
        asNumber(existing.version, 1) + 1,
        // The replacement inherits the original owner, so versioning can never
        // launder a linked note into an unowned one.
        existing.owner_study_id || null,
        existing.owner_department || ''
      ]
    );
    await tx.run(
      `UPDATE patient_clinical_notes
       SET status = 'corrected', superseded_by = ?, updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [inserted.lastID, existing.id]
    );
    await tx.run(
      `INSERT INTO patient_record_audit
         (patient_id, study_id, visit_id, entity_type, entity_id, action, permission, user_id, user_name, details_json)
       VALUES (?, ?, ?, 'note', ?, 'note_corrected', 'edit_clinical_notes', ?, ?, ?)`,
      [
        patientId,
        existing.study_id || null,
        existing.visit_id || null,
        existing.id,
        user && user.id ? user.id : null,
        cleanText(user && (user.full_name || user.username), 120),
        JSON.stringify({ reason: cleanText(reason, 300), replacement_id: inserted.lastID, version: asNumber(existing.version, 1) + 1 })
      ]
    );
    const row = await tx.get(
      `SELECT n.*, s.status AS study_status, s.signed_at AS study_signed_at
       FROM patient_clinical_notes n LEFT JOIN studies s ON s.id = n.study_id
       WHERE n.id = ?`,
      [inserted.lastID]
    );
    return sanitizeNoteRow(row);
  });
}

// Voiding is guarded inside the transaction for the same reason as correction:
// approval can commit while a void is queued, and the write must not land after
// the report has become immutable.
async function voidNote(db, { noteId, patientId, reason, user, authorize }) {
  return db.withTransaction(async (tx) => {
    // Owner re-resolved and re-authorized inside the write transaction, exactly
    // as in correctNote: a concurrent reclassification must not be voidable
    // against a stale snapshot.
    const authority = await loadNoteAuthority(tx, noteId, patientId);
    if (!authority) {
      const err = new Error('الملاحظة غير موجودة على ملف هذا المريض.');
      err.status = 404;
      throw err;
    }
    if (authorize) {
      const decision = evaluateNoteWriteAuthority(authority, authorize.scope);
      if (!decision.allowed) {
        const err = new Error(decision.error);
        err.status = decision.status;
        err.code = decision.code;
        throw err;
      }
    }
    const existing = await tx.get(
      `SELECT n.*, s.status AS study_status, s.signed_at AS study_signed_at
       FROM patient_clinical_notes n LEFT JOIN studies s ON s.id = n.study_id
       WHERE n.id = ? AND n.patient_id = ?`,
      [noteId, patientId]
    );
    if (!existing) {
      const err = new Error('الملاحظة غير موجودة على ملف هذا المريض.');
      err.status = 404;
      throw err;
    }
    if (existing.status === 'voided') {
      const err = new Error('الملاحظة ملغاة بالفعل.');
      err.status = 409;
      throw err;
    }
    if (existing.status !== 'active') {
      const err = new Error('لا يمكن إلغاء ملاحظة سبق تصحيحها.');
      err.status = 409;
      throw err;
    }
    if (existing.study_status === 'completed' || existing.study_signed_at) {
      const err = new Error('الملاحظة مرتبطة بتقرير معتمد ومقفل؛ لا يمكن إلغاؤها.');
      err.status = 409;
      throw err;
    }
    await tx.run(
      `UPDATE patient_clinical_notes SET status = 'voided', updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
      [existing.id]
    );
    await tx.run(
      `INSERT INTO patient_record_audit
         (patient_id, study_id, visit_id, entity_type, entity_id, action, permission, user_id, user_name, details_json)
       VALUES (?, ?, ?, 'note', ?, 'note_voided', 'edit_clinical_notes', ?, ?, ?)`,
      [
        patientId,
        existing.study_id || null,
        existing.visit_id || null,
        existing.id,
        user && user.id ? user.id : null,
        cleanText(user && (user.full_name || user.username), 120),
        JSON.stringify({ reason: cleanText(reason, 300) })
      ]
    );
    return { id: Number(existing.id), status: 'voided' };
  });
}

// ─── The record itself, assembled from existing clinical rows ────────────────

/**
 * Builds the permanent medical record for one patient.
 *
 * @param {object} db        database module (run/all/get)
 * @param {object} options
 *   patientId            numeric patient id
 *   facilityMode         license facility mode (radiology|lab|clinic|physio|polyclinic)
 *   effectivePermissions resolved permission map for the requesting user
 *   currentStudyId       optional study to flag as "current"
 *   includeNotes         whether the caller may read clinical notes
 *   limit                max studies returned (default 200)
 */
async function buildPatientRecord(db, {
  patientId,
  facilityMode = 'radiology',
  effectivePermissions = {},
  userDepartment = '',
  currentStudyId = null,
  includeNotes = false,
  limit = 200
} = {}) {
  const patient = await db.get(`SELECT * FROM patients WHERE id = ?`, [patientId]);
  if (!patient) return null;

  // ONE scope object drives every projection below (examinations, reports,
  // derived clinical arrays, notes, attachments and physio packages). Building
  // each of those from the same decision is what stops a restriction from being
  // enforced on one view of a study while a sibling view stays open.
  const scope = permissions.createRecordScope({
    facilityMode,
    effectivePermissions,
    userDepartment
  });
  const canSeeAllDepartments = scope.canSeeAllDepartments;
  const primaryDepartment = scope.primary_department;

  const studyRows = await db.all(
    `SELECT s.*,
            doc.full_name AS assigned_doctor_name,
            doc.username AS assigned_doctor_username,
            COALESCE(s.performing_provider_id, s.assigned_doctor_id) AS provider_id,
            u.full_name AS provider_name
     FROM studies s
     LEFT JOIN users doc ON doc.id = s.assigned_doctor_id
     LEFT JOIN users u ON u.id = COALESCE(s.performing_provider_id, s.assigned_doctor_id)
     WHERE s.patient_id = ?
     ORDER BY datetime(s.created_at) DESC, s.id DESC
     LIMIT ?`,
    [patientId, Math.max(1, Math.min(1000, limit))]
  );

  const attachmentRows = await db.all(
    `SELECT pa.*, u.full_name AS uploaded_by_name
     FROM patient_attachments pa
     LEFT JOIN users u ON u.id = pa.uploaded_by
     WHERE pa.patient_id = ?
     ORDER BY datetime(pa.created_at) DESC, pa.id DESC
     LIMIT 500`,
    [patientId]
  );
  const attachmentsByStudy = new Map();
  const orphanAttachments = [];

  // The SELECTED study must be resolvable independently of the display page:
  // taking the newest 200 studies and then looking for the selection inside
  // that window hides (and mis-groups) an older visit, and would let an
  // examination id be mistaken for a visit id. Resolve it from the patient's
  // full set, applying the same scope decision as the page.
  const selectedStudyId = currentStudyId ? Number(currentStudyId) : null;
  let selectedStudy = null;
  if (selectedStudyId) {
    const selectedRow = await db.get(
      `SELECT s.*,
              doc.full_name AS assigned_doctor_name,
              doc.username AS assigned_doctor_username,
              COALESCE(s.performing_provider_id, s.assigned_doctor_id) AS provider_id,
              u.full_name AS provider_name
       FROM studies s
       LEFT JOIN users doc ON doc.id = s.assigned_doctor_id
       LEFT JOIN users u ON u.id = COALESCE(s.performing_provider_id, s.assigned_doctor_id)
       WHERE s.id = ? AND s.patient_id = ?`,
      [selectedStudyId, patientId]
    );
    if (selectedRow) selectedStudy = selectedRow;
  }
  /**
   * The visit-grouping key of a study. A study without an explicit visit_id is
   * its own visit, which is the same rule the projection and the API use.
   */
  const visitKeyOf = (studyLike) => (
    studyLike && studyLike.visit_id ? Number(studyLike.visit_id) : Number(studyLike && studyLike.id)
  );
  for (const row of attachmentRows) {
    if (row.study_id) {
      const key = String(row.study_id);
      if (!attachmentsByStudy.has(key)) attachmentsByStudy.set(key, []);
      attachmentsByStudy.get(key).push(row);
    } else {
      orphanAttachments.push(row);
    }
  }

  const physioPackagesVisible = scope.canAccessDepartment('physio');
  const packageRows = physioPackagesVisible ? await db.all(
    `SELECT id, package_code, package_name, diagnosis_notes, total_sessions, used_sessions,
            remaining_sessions, status, created_at
     FROM physio_packages WHERE patient_id = ?
     ORDER BY id DESC LIMIT 100`,
    [patientId]
  ).catch(() => []) : [];

  const visitsIndex = new Map();
  const examinations = [];
  const departmentCounts = {};
  // Studies whose content this caller may see. Both attachment projections are
  // derived from this set, so the top-level document list cannot expose a
  // department that the per-examination list correctly redacts.
  const visibleStudyIds = new Set();

  // The display page is `studyRows`; the projections must additionally cover
  // the SELECTED study even when it falls outside that page. Appending it (and
  // only it) keeps the page semantics while making the derived arrays agree
  // with the visit that is actually being scoped.
  const projectionRows = selectedStudy
    && !studyRows.some((row) => Number(row.id) === Number(selectedStudy.id))
    ? [...studyRows, selectedStudy]
    : studyRows;

  for (const row of projectionRows) {
    const clinical = parseJsonObject(row.clinical_data_json);
    const description = scope.describeStudy(row, clinical);
    const effectiveDepartment = description.department;
    const licensed = description.licensed_department;
    const restricted = description.restricted_department;
    // Content is withheld when either the department boundary or the licence
    // gate fails — a department the licence no longer covers must not leak its
    // structured payload or report summary.
    const contentVisible = description.content_visible;

    departmentCounts[effectiveDepartment] = (departmentCounts[effectiveDepartment] || 0) + 1;

    const attachments = attachmentsByStudy.get(String(row.id)) || [];
    if (contentVisible) visibleStudyIds.add(Number(row.id));
    const approved = isApprovedStudy(row);
    const examination = {
      id: Number(row.id),
      accession_number: row.accession_number || '',
      visit_id: row.visit_id ? Number(row.visit_id) : Number(row.id),
      study_name: row.study_name || '',
      modality: row.modality || '',
      department: effectiveDepartment,
      licensed_department: licensed,
      restricted_department: Boolean(restricted),
      status: row.status,
      report_stage: row.report_stage || (approved ? 'final' : 'none'),
      approved,
      report_immutable: approved,
      report_available: Boolean(plainSummary(row.report_text, 1)) && contentVisible,
      report_summary: contentVisible ? plainSummary(row.report_text) : '',
      signed_by_name: row.signed_by_name || '',
      signed_at: row.signed_at || null,
      assigned_doctor_id: row.assigned_doctor_id ? Number(row.assigned_doctor_id) : null,
      assigned_doctor_name: row.assigned_doctor_name || '',
      provider_id: row.provider_id ? Number(row.provider_id) : null,
      provider_name: row.provider_name || '',
      created_at: row.created_at,
      scheduled_date: row.scheduled_date || null,
      // Financial record preserved verbatim per examination.
      financial: {
        price: asNumber(row.price),
        total_amount: asNumber(row.total_amount, asNumber(row.price)),
        discount_amount: asNumber(row.discount_amount),
        paid_amount: asNumber(row.paid_amount),
        remaining_amount: asNumber(row.remaining_amount),
        payment_method: row.payment_method || '',
        debtor_type: row.debtor_type || 'patient'
      },
      // Structured clinical data stays available (never flattened into prose).
      structured: contentVisible ? clinical : {},
      images_purged: Boolean(Number(row.images_purged)),
      attachments: contentVisible ? attachments.map(sanitizeAttachment) : [],
      attachment_count: contentVisible ? attachments.length : 0
    };
    examinations.push(examination);

    const visitKey = String(examination.visit_id);
    if (!visitsIndex.has(visitKey)) {
      visitsIndex.set(visitKey, {
        visit_id: examination.visit_id,
        date: row.created_at,
        departments: new Set(),
        restricted: false,
        examinations: []
      });
    }
    const visit = visitsIndex.get(visitKey);
    visit.examinations.push({
      id: examination.id,
      study_name: examination.study_name,
      modality: examination.modality,
      department: effectiveDepartment,
      status: examination.status,
      approved: examination.approved,
      restricted_department: examination.restricted_department,
      rejected_by_department: !licensed,
      report_summary: examination.report_summary,
      attachment_count: examination.attachment_count,
      price: examination.financial.price,
      remaining_amount: examination.financial.remaining_amount,
      created_at: examination.created_at
    });
    if (!restricted) visit.departments.add(effectiveDepartment);
    if (restricted) visit.restricted = true;
  }

  const visits = [...visitsIndex.values()].map((visit) => ({
    visit_id: visit.visit_id,
    date: visit.date,
    departments: [...visit.departments],
    restricted: visit.restricted,
    examination_count: visit.examinations.length,
    approved_count: visit.examinations.filter((e) => e.approved).length,
    examinations: visit.examinations
  }));

  // Clinical notes are scoped by department too. For a note LINKED to a study
  // the authority is that study, not the label stored on the note: the label
  // can be stale (written before departments existed, or by an account without
  // one) and would otherwise let a note outlive the restriction on the content
  // it quotes. The stored label decides only for unlinked notes.
  const notes = await (async () => {
    if (!includeNotes) return [];
    // One query returns every note WITH its live owner join, so authorization
    // never depends on the `studyRows` page snapshot: a reclassified study is
    // described from the row read with the note, not from an earlier page.
    return listNotes(db, patientId, { scope });
  })();

  // Derived clinical summaries — projections of the SAME rows above, so the
  // card never disagrees with an individual examination.
  const diagnoses = [];
  const prescriptions = [];
  const labResults = [];
  const physioSessions = [];
  for (const examination of examinations) {
    if (examination.restricted_department || !examination.licensed_department) continue;
    const structured = examination.structured || {};
    const base = {
      study_id: examination.id,
      visit_id: examination.visit_id,
      date: examination.created_at,
      department: examination.department,
      approved: examination.approved
    };
    if (structured.diagnosis) diagnoses.push({ ...base, text: structured.diagnosis, source: 'study' });
    if (structured.physio_diagnosis) diagnoses.push({ ...base, text: structured.physio_diagnosis, source: 'physio' });
    if (Array.isArray(structured.medications) && structured.medications.length) {
      prescriptions.push({ ...base, medications: structured.medications });
    }
    if (examination.modality === 'LAB' || examination.department === 'lab') {
      labResults.push({
        ...base,
        sample_type: structured.sample_type || '',
        rows: Array.isArray(structured.lab_rows) ? structured.lab_rows : [],
        comment: structured.lab_comment || ''
      });
    }
    if (examination.modality === 'PHYSIO' || examination.department === 'physio') {
      physioSessions.push({
        ...base,
        session_label: structured.session_label || '',
        pain_scale: structured.pain_scale ?? null,
        rom: structured.rom || '',
        muscle_strength: structured.muscle_strength || '',
        devices_used: structured.devices_used || '',
        exercises: structured.exercises || '',
        progress_plan: structured.progress_plan || ''
      });
    }
  }

  const reportRows = examinations
    .filter((e) => e.approved && !e.restricted_department)
    .map((e) => ({
      study_id: e.id,
      visit_id: e.visit_id,
      accession_number: e.accession_number,
      study_name: e.study_name,
      modality: e.modality,
      department: e.department,
      signed_by_name: e.signed_by_name,
      signed_at: e.signed_at,
      created_at: e.created_at,
      immutable: true,
      summary: e.report_summary
    }));

  // Lifetime totals come from the DATABASE, never from the page window, so a
  // patient with more visits than the page limit still reports true lifetime
  // counts and money.
  //
  // Every aggregate below applies the SAME department/licence predicate as the
  // projection, computed in SQL over the patient's FULL study set. Deriving the
  // money from the visible page instead would silently under-report once a
  // patient's history exceeded the page size — the totals must be complete for
  // the caller and restricted to what that caller may see.
  const allStudyIds = await db.all(
    `SELECT s.id, s.modality, s.clinical_data_json, s.visit_id,
            s.status, s.signed_at, s.created_at,
            s.price, s.paid_amount, s.remaining_amount
     FROM studies s WHERE s.patient_id = ?`,
    [patientId]
  );
  const authorizedStudies = allStudyIds.filter((row) => {
    let clinical = {};
    try { clinical = JSON.parse(row.clinical_data_json || '{}'); } catch (_) { clinical = {}; }
    return scope.describeStudy(row, clinical).content_visible;
  });
  const money = authorizedStudies.reduce((acc, row) => {
    acc.total_price += Number(row.price) || 0;
    acc.total_paid += Number(row.paid_amount) || 0;
    acc.total_remaining += Number(row.remaining_amount) || 0;
    return acc;
  }, { total_price: 0, total_paid: 0, total_remaining: 0 });
  const round2 = (value) => Math.round((Number(value) || 0) * 100) / 100;
  const authorizedVisits = new Set(
    authorizedStudies.map((row) => (row.visit_id ? Number(row.visit_id) : Number(row.id)))
  );
  const authorizedDates = authorizedStudies
    .map((row) => row.created_at)
    .filter(Boolean)
    .sort();

  const summary = {
    total_visits: authorizedVisits.size,
    total_examinations: authorizedStudies.length,
    approved_examinations: authorizedStudies
      .filter((row) => row.status === 'completed' || row.signed_at).length,
    pending_examinations: authorizedStudies
      .filter((row) => row.status !== 'completed' && !row.signed_at && row.status !== 'cancelled').length,
    // Counted over the SAME visible set as the projection, so the number never
    // implies documents the caller cannot open.
    total_attachments: attachmentRows
      .filter((row) => !row.study_id || visibleStudyIds.has(Number(row.study_id))).length,
    total_notes: notes.length,
    departments: departmentCounts,
    first_visit_at: authorizedDates.length ? authorizedDates[0] : null,
    last_visit_at: authorizedDates.length ? authorizedDates[authorizedDates.length - 1] : null,
    total_price: round2(money.total_price),
    total_paid: round2(money.total_paid),
    total_remaining: round2(money.total_remaining),
    // Whether the visit list was truncated by the page limit; the interface can
    // say "recent visits" instead of presenting a window as the whole history.
    page_size: limit,
    truncated: authorizedStudies.length > examinations.length
  };

  return {
    patient: {
      id: Number(patient.id),
      patient_code: patient.patient_code,
      full_name: patient.full_name,
      age: patient.age === null || patient.age === undefined ? null : Number(patient.age),
      gender: patient.gender || '',
      phone: patient.phone || '',
      referring_doctor: patient.referring_doctor || '',
      created_at: patient.created_at,
      // The permanent record id is the stable patient code — never a new id.
      record_id: patient.patient_code
    },
    facility_mode: facilityMode,
    primary_department: primaryDepartment,
    cross_department_access: Boolean(canSeeAllDepartments),
    permissions: effectivePermissions,
    summary,
    visits,
    examinations,
    current_visit_id: selectedStudy
      ? (selectedStudy.visit_id ? Number(selectedStudy.visit_id) : Number(selectedStudy.id))
      : null,
    // The rows of the SELECTED visit, even when it falls outside the page, so
    // restrictToCurrentVisit never has to guess from a truncated window.
    selected_visit_study_ids: selectedStudy
      ? (await db.all(
        `SELECT id FROM studies WHERE patient_id = ? AND COALESCE(visit_id, id) = ?`,
        [patientId, visitKeyOf(selectedStudy)]
      )).map((r) => Number(r.id))
      : [],
    diagnoses,
    prescriptions,
    lab_results: labResults,
    physiotherapy_sessions: physioSessions,
    // Physiotherapy plans are department content: only a caller who may open
    // the physiotherapy department (and whose licence includes it) sees them.
    physiotherapy_packages: (
      physioPackagesVisible ? packageRows.map((row) => ({
      id: Number(row.id),
      package_code: row.package_code,
      package_name: row.package_name,
      diagnosis_notes: row.diagnosis_notes || '',
      total_sessions: asNumber(row.total_sessions),
      used_sessions: asNumber(row.used_sessions),
      remaining_sessions: asNumber(row.remaining_sessions),
      status: row.status,
      created_at: row.created_at
      })) : []
    ),
    reports: reportRows,
    notes,
    // Only documents whose study is visible; unlinked documents belong to the
    // patient card itself and are kept.
    attachments: attachmentRows
      .filter((row) => !row.study_id || visibleStudyIds.has(Number(row.study_id)))
      .map(sanitizeAttachment),
    unlinked_attachments: orphanAttachments.map(sanitizeAttachment)
  };
}

/**
 * Narrows an already-built record for a caller who may not browse previous
 * visits.
 *
 * This is the ONLY place that decision is made, and it is applied to EVERY
 * historical projection — not just the visit list. Trimming `visits` alone left
 * reports, diagnoses, prescriptions, lab results, physiotherapy sessions, notes
 * and attachments readable, which made revoking the permission cosmetic.
 *
 * The "current" visit is resolved from the study the caller is actually working
 * on (`currentStudyId`), never by taking the newest visit — selecting an older
 * study must show that study's visit, not the most recent one.
 */
function restrictToCurrentVisit(record, { currentStudyId = null } = {}) {
  if (!record) return record;
  const allowedVisitId = record.current_visit_id || null;
  // Study ids belonging to the allowed visit. Sourced from the full-set lookup
  // in buildPatientRecord, so an older selected visit still resolves even when
  // it falls outside the display page.
  const allowedStudyIds = new Set(
    (record.selected_visit_study_ids || []).map((id) => Number(id))
  );
  for (const e of record.examinations || []) {
    if (allowedVisitId && Number(e.visit_id) === Number(allowedVisitId)) allowedStudyIds.add(Number(e.id));
  }

  if (!allowedVisitId || !allowedStudyIds.size) {
    // No authorized window at all: no history, and no summary that would
    // describe it. Totals are zeroed rather than carried over from the lifetime
    // aggregate, which would leak visit counts, balances and date bounds.
    return {
      ...record,
      current_visit_id: null,
      visits: [],
      examinations: [],
      reports: [],
      diagnoses: [],
      prescriptions: [],
      lab_results: [],
      physiotherapy_sessions: [],
      physiotherapy_packages: [],
      notes: [],
      attachments: [],
      unlinked_attachments: [],
      selected_visit_study_ids: [],
      summary: restrictedSummary(record.summary, [])
    };
  }

  const examinations = (record.examinations || []).filter((e) => allowedStudyIds.has(Number(e.id)));
  const keep = (row) => Number(row && row.study_id) && allowedStudyIds.has(Number(row.study_id));
  const notes = (record.notes || []).filter((n) =>
    // A study-linked note follows its STUDY, not the stored label; an unlinked
    // note follows the visit it was written in.
    (n.study_id && allowedStudyIds.has(Number(n.study_id)))
    || (!n.study_id && Number(n.visit_id) === Number(allowedVisitId))
  );
  const attachments = (record.attachments || []).filter((a) => a.study_id && allowedStudyIds.has(Number(a.study_id)));

  return {
    ...record,
    current_visit_id: allowedVisitId,
    visits: (record.visits || []).filter((v) => {
      const key = v.visit_id !== undefined && v.visit_id !== null ? Number(v.visit_id) : null;
      return key !== null ? key === Number(allowedVisitId) : true;
    }),
    examinations,
    reports: (record.reports || []).filter(keep),
    diagnoses: (record.diagnoses || []).filter(keep),
    prescriptions: (record.prescriptions || []).filter(keep),
    lab_results: (record.lab_results || []).filter(keep),
    physiotherapy_sessions: (record.physiotherapy_sessions || []).filter(keep),
    // Packages are patient-level treatment plans, not visit content; they are
    // historical by nature, so they follow the same restriction.
    physiotherapy_packages: [],
    notes,
    attachments,
    unlinked_attachments: [],
    selected_visit_study_ids: [...allowedStudyIds],
    summary: restrictedSummary(record.summary, examinations, {
      notes: notes.length,
      attachments: attachments.length
    })
  };
}

/**
 * Rebuilds the summary from the ALLOWED visit only.
 *
 * Carrying the lifetime aggregate over would leak exactly what the restriction
 * withholds: how many visits exist, the lifetime balance and the date range of
 * the patient's history. Counts and money are recomputed from the surviving
 * examinations; page metadata is meaningless once the history is hidden.
 */
function restrictedSummary(base, examinations, extra = {}) {
  const sum = (pick) => Math.round(
    examinations.reduce((total, e) => total + (Number(pick(e)) || 0), 0) * 100
  ) / 100;
  const visits = new Set(examinations.map((e) => (e.visit_id ? Number(e.visit_id) : Number(e.id))));
  // `page_size` describes the DISPLAY page of the full history; under the
  // restriction it would imply how much history was cut.
  const { page_size: _pageSize, truncated: _truncated, ...baseRest } = base || {};
  return {
    ...baseRest,
    total_visits: visits.size,
    total_examinations: examinations.length,
    approved_examinations: examinations.filter((e) => e.approved).length,
    pending_examinations: examinations.filter((e) => !e.approved && e.status !== 'cancelled').length,
    total_notes: extra.notes === undefined ? 0 : extra.notes,
    total_attachments: extra.attachments === undefined ? 0 : extra.attachments,
    total_price: sum((e) => (e.financial ? e.financial.price : 0)),
    total_paid: sum((e) => (e.financial ? e.financial.paid_amount : 0)),
    total_remaining: sum((e) => (e.financial ? e.financial.remaining_amount : 0)),
    // No date bounds and no page metadata: both describe history the caller may
    // not browse.
    first_visit_at: examinations.length ? examinations[examinations.length - 1].created_at : null,
    last_visit_at: examinations.length ? examinations[0].created_at : null,
    truncated: false
  };
}

function sanitizeAttachment(row) {
  const filename = String(row.file_path || '').split('/').pop() || '';
  const ext = (filename.match(/\.[a-z0-9]+$/i) || [''])[0].toLowerCase();
  const mime = String(row.mime_type || '').toLowerCase();
  return {
    id: Number(row.id),
    patient_id: Number(row.patient_id),
    study_id: row.study_id ? Number(row.study_id) : null,
    title: row.title || '',
    category: row.category || 'other',
    notes: row.notes || '',
    mime_type: mime,
    file_ext: ext,
    file_size: asNumber(row.file_size),
    is_image: mime.startsWith('image/'),
    is_pdf: mime === 'application/pdf' || ext === '.pdf',
    uploaded_by: row.uploaded_by ? Number(row.uploaded_by) : null,
    uploaded_by_name: row.uploaded_by_name || '',
    created_at: row.created_at,
    document_type: documentTypeOf(ext, mime)
  };
}

// Document family used by the attachment UI (preview capability + icon).
function documentTypeOf(ext, mime) {
  if (mime === 'application/pdf' || ext === '.pdf') return 'pdf';
  if (mime.startsWith('image/') || ['.jpg', '.jpeg', '.png', '.webp'].includes(ext)) return 'image';
  if (ext === '.docx') return 'word';
  if (ext === '.xlsx') return 'excel';
  return 'other';
}

// Convenience overload for a stored attachment ROW (the shape every route and
// projection actually holds), so callers never have to re-derive the extension.
function attachmentTypeOf(row) {
  const filename = String((row && row.file_path) || '').split('/').pop() || '';
  const ext = (filename.match(/\.[a-z0-9]+$/i) || [''])[0].toLowerCase();
  const mime = String((row && row.mime_type) || '').toLowerCase();
  return documentTypeOf(ext, mime);
}

module.exports = {
  NOTE_TYPES,
  SPECIALTY_FIELD_LIMITS,
  recordRecordAudit,
  listNotes,
  noteOwnerOf,
  loadNoteAuthority,
  evaluateNoteWriteAuthority,
  evaluateNoteReadAuthority,
  createNote,
  correctNote,
  voidNote,
  sanitizeNoteRow,
  buildPatientRecord,
  restrictToCurrentVisit,
  sanitizeAttachment,
  documentTypeOf,
  attachmentTypeOf,
  normalizeSpecialtyFields,
  plainSummary,
  isApprovedStudy
};
