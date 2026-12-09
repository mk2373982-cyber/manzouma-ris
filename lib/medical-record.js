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

async function listNotes(db, patientId, { includeVoided = false } = {}) {
  const rows = await db.all(
    `SELECT n.*, s.status AS study_status, s.signed_at AS study_signed_at
     FROM patient_clinical_notes n
     LEFT JOIN studies s ON s.id = n.study_id
     WHERE n.patient_id = ?${includeVoided ? '' : " AND n.status <> 'voided'"}
     ORDER BY datetime(n.created_at) DESC, n.id DESC`,
    [patientId]
  );
  return rows.map(sanitizeNoteRow);
}

async function createNote(db, { patientId, studyId = null, visitId = null, noteType, title, body, specialtyFields, department, user }) {
  const cleanBody = cleanText(body, 20000);
  const cleanTitle = cleanText(title, 200);
  if (!cleanBody && !cleanTitle) {
    const err = new Error('أدخل نص الملاحظة أو عنوانها قبل الحفظ.');
    err.status = 400;
    throw err;
  }
  const type = NOTE_TYPES.includes(noteType) ? noteType : 'clinical_note';
  const result = await db.run(
    `INSERT INTO patient_clinical_notes
       (patient_id, study_id, visit_id, note_type, title, body, specialty_fields_json, author_id, author_name, department)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      patientId,
      studyId || null,
      visitId || null,
      type,
      cleanTitle,
      cleanBody,
      JSON.stringify(normalizeSpecialtyFields(specialtyFields)),
      user && user.id ? user.id : null,
      cleanText(user && (user.full_name || user.username), 120),
      cleanText(department, 20)
    ]
  );
  const row = await db.get(
    `SELECT n.*, s.status AS study_status, s.signed_at AS study_signed_at
     FROM patient_clinical_notes n LEFT JOIN studies s ON s.id = n.study_id
     WHERE n.id = ?`,
    [result.lastID]
  );
  return sanitizeNoteRow(row);
}

// Corrections are versioned, never destructive: the old note is retained with
// status='corrected' and the replacement row points back at it.
async function correctNote(db, { noteId, patientId, body, title, specialtyFields, reason, user }) {
  const existing = await db.get(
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

  return db.withTransaction(async (tx) => {
    const inserted = await tx.run(
      `INSERT INTO patient_clinical_notes
         (patient_id, study_id, visit_id, note_type, title, body, specialty_fields_json, author_id, author_name, department, version)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        asNumber(existing.version, 1) + 1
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

async function voidNote(db, { noteId, patientId, reason, user }) {
  const existing = await db.get(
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
  if (existing.study_status === 'completed' || existing.study_signed_at) {
    const err = new Error('الملاحظة مرتبطة بتقرير معتمد ومقفل؛ لا يمكن إلغاؤها.');
    err.status = 409;
    throw err;
  }
  await db.withTransaction(async (tx) => {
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
  });
  return { id: existing.id, status: 'voided' };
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

  const canSeeAllDepartments = permissions.hasPermission(effectivePermissions, 'view_cross_department')
    || facilityMode !== 'polyclinic';
  // For a single-specialty license the facility itself is the department; for a
  // polyclinic it is the signed-in user's own department. No department on the
  // account means no cross-department restriction (previous behaviour preserved).
  const primaryDepartment = permissions.resolvePrimaryDepartment(facilityMode, userDepartment);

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
  for (const row of attachmentRows) {
    if (row.study_id) {
      const key = String(row.study_id);
      if (!attachmentsByStudy.has(key)) attachmentsByStudy.set(key, []);
      attachmentsByStudy.get(key).push(row);
    } else {
      orphanAttachments.push(row);
    }
  }

  const packageRows = await db.all(
    `SELECT id, package_code, package_name, diagnosis_notes, total_sessions, used_sessions,
            remaining_sessions, status, created_at
     FROM physio_packages WHERE patient_id = ?
     ORDER BY id DESC LIMIT 100`,
    [patientId]
  ).catch(() => []);

  const visitsIndex = new Map();
  const examinations = [];
  const departmentCounts = {};

  for (const row of studyRows) {
    const department = permissions.resolveStudyDepartment(row);
    const clinical = parseJsonObject(row.clinical_data_json);
    const declaredDepartment = cleanText(clinical.department, 20).toLowerCase();
    const effectiveDepartment = permissions.MODALITY_DEPARTMENT[row.modality]
      ? permissions.resolveStudyDepartment(row)
      : (declaredDepartment && permissions.MODE_DEPARTMENTS.polyclinic.includes(declaredDepartment) ? declaredDepartment : department);
    const licensed = permissions.isDepartmentLicensed(facilityMode, effectiveDepartment);
    const restricted = !canSeeAllDepartments && primaryDepartment && effectiveDepartment !== primaryDepartment;

    departmentCounts[effectiveDepartment] = (departmentCounts[effectiveDepartment] || 0) + 1;

    const attachments = attachmentsByStudy.get(String(row.id)) || [];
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
      report_available: Boolean(plainSummary(row.report_text, 1)) && !restricted,
      report_summary: restricted ? '' : plainSummary(row.report_text),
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
      structured: restricted ? {} : clinical,
      images_purged: Boolean(Number(row.images_purged)),
      attachments: restricted ? [] : attachments.map(sanitizeAttachment),
      attachment_count: restricted ? 0 : attachments.length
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

  const notes = includeNotes ? await listNotes(db, patientId) : [];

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

  const summary = {
    total_visits: visits.length,
    total_examinations: examinations.length,
    approved_examinations: examinations.filter((e) => e.approved).length,
    pending_examinations: examinations.filter((e) => !e.approved && e.status !== 'cancelled').length,
    total_attachments: attachmentRows.length,
    total_notes: notes.length,
    departments: departmentCounts,
    first_visit_at: examinations.length ? examinations[examinations.length - 1].created_at : null,
    last_visit_at: examinations.length ? examinations[0].created_at : null,
    total_price: Math.round(examinations.reduce((sum, e) => sum + e.financial.price, 0) * 100) / 100,
    total_paid: Math.round(examinations.reduce((sum, e) => sum + e.financial.paid_amount, 0) * 100) / 100,
    total_remaining: Math.round(examinations.reduce((sum, e) => sum + e.financial.remaining_amount, 0) * 100) / 100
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
    current_visit_id: currentStudyId
      ? (examinations.find((e) => e.id === Number(currentStudyId)) || {}).visit_id || null
      : null,
    diagnoses,
    prescriptions,
    lab_results: labResults,
    physiotherapy_sessions: physioSessions,
    physiotherapy_packages: packageRows.map((row) => ({
      id: Number(row.id),
      package_code: row.package_code,
      package_name: row.package_name,
      diagnosis_notes: row.diagnosis_notes || '',
      total_sessions: asNumber(row.total_sessions),
      used_sessions: asNumber(row.used_sessions),
      remaining_sessions: asNumber(row.remaining_sessions),
      status: row.status,
      created_at: row.created_at
    })),
    reports: reportRows,
    notes,
    attachments: attachmentRows.map(sanitizeAttachment),
    unlinked_attachments: orphanAttachments.map(sanitizeAttachment)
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

module.exports = {
  NOTE_TYPES,
  SPECIALTY_FIELD_LIMITS,
  recordRecordAudit,
  listNotes,
  createNote,
  correctNote,
  voidNote,
  sanitizeNoteRow,
  buildPatientRecord,
  sanitizeAttachment,
  documentTypeOf,
  normalizeSpecialtyFields,
  plainSummary,
  isApprovedStudy
};
