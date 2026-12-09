'use strict';

// Granular patient-record permissions.
//
// Every permission here is enforced SERVER-SIDE by the API. The interface only
// mirrors them to avoid dead buttons; a hidden button is never the control.
//
// Precedence (highest first):
//   1. Facility licensing  — an inactive license or a missing paid add-on always
//                            wins. Permissions can never bypass licensing.
//   2. Explicit per-user overrides (users.record_permissions_json).
//   3. Built-in role defaults (backward compatible with the roles that existed
//      before granular permissions were introduced).
//
// An empty override map therefore reproduces the pre-existing behaviour exactly,
// which is what makes the upgrade backward compatible.

const RECORD_PERMISSIONS = Object.freeze({
  view_patient_record: Object.freeze({
    key: 'view_patient_record',
    label_ar: 'عرض ملف المريض',
    desc_ar: 'فتح بطاقة المريض الدائمة أساسياً (بياناته الأساسية فقط).',
    roles: Object.freeze({ admin: true, doctor: true, reception: true })
  }),
  view_previous_visits: Object.freeze({
    key: 'view_previous_visits',
    label_ar: 'عرض الزيارات السابقة',
    desc_ar: 'تصفح الزيارات والفحوصات السابقة للمريض بالتسلسل الزمني.',
    roles: Object.freeze({ admin: true, doctor: true, reception: true })
  }),
  view_clinical_notes: Object.freeze({
    key: 'view_clinical_notes',
    label_ar: 'عرض الملاحظات السريرية',
    desc_ar: 'قراءة الملاحظات السريرية والتشخيصات والخطط العلاجية المسجلة.',
    roles: Object.freeze({ admin: true, doctor: true, reception: false })
  }),
  add_clinical_notes: Object.freeze({
    key: 'add_clinical_notes',
    label_ar: 'إضافة ملاحظات سريرية',
    desc_ar: 'تسجيل ملاحظة سريرية أو تاريخ مرضي أو تشخيص جديد على ملف المريض.',
    roles: Object.freeze({ admin: true, doctor: true, reception: false })
  }),
  edit_clinical_notes: Object.freeze({
    key: 'edit_clinical_notes',
    label_ar: 'تعديل الملاحظات غير النهائية',
    desc_ar: 'تعديل الملاحظات السريرية التي لم تُعتمد بعد فقط؛ النسخة السابقة تُحفظ في السجل.',
    roles: Object.freeze({ admin: true, doctor: true, reception: false })
  }),
  upload_attachments: Object.freeze({
    key: 'upload_attachments',
    label_ar: 'رفع مرفقات ومستندات',
    desc_ar: 'رفع صور ومستندات PDF / Word / Excel على ملف المريض أو الزيارة.',
    roles: Object.freeze({ admin: true, doctor: true, reception: true })
  }),
  view_attachments: Object.freeze({
    key: 'view_attachments',
    label_ar: 'عرض المرفقات',
    desc_ar: 'فتح قائمة مرفقات المريض ومعاينتها داخل النظام.',
    roles: Object.freeze({ admin: true, doctor: true, reception: true })
  }),
  download_attachments: Object.freeze({
    key: 'download_attachments',
    label_ar: 'تنزيل المرفقات',
    desc_ar: 'تنزيل نسخة من المستند إلى الجهاز (يُسجل كل تنزيل في سجل التدقيق).',
    roles: Object.freeze({ admin: true, doctor: true, reception: true })
  }),
  print_documents: Object.freeze({
    key: 'print_documents',
    label_ar: 'طباعة المستندات المعتمدة',
    desc_ar: 'طباعة التقارير المعتمدة وملفات PDF الخاصة بالمريض.',
    roles: Object.freeze({ admin: true, doctor: true, reception: true })
  }),
  share_documents: Object.freeze({
    key: 'share_documents',
    label_ar: 'مشاركة المستندات',
    desc_ar: 'مشاركة ملفات المريض عبر وسائل المشاركة المعتمدة (واتساب).',
    roles: Object.freeze({ admin: true, doctor: false, reception: true })
  }),
  view_cross_department: Object.freeze({
    key: 'view_cross_department',
    label_ar: 'عرض سجلات الأقسام الأخرى',
    desc_ar: 'في المجمع الطبي: عرض تاريخ المريض من أقسام غير قسم المستخدم (تتم القراءة فقط).',
    roles: Object.freeze({ admin: true, doctor: false, reception: false })
  })
});

const RECORD_PERMISSION_KEYS = Object.freeze(Object.keys(RECORD_PERMISSIONS));

// Department boundaries. A facility-mode license restricts which clinical
// departments exist at all; polyclinic licenses all four.
const MODE_DEPARTMENTS = Object.freeze({
  radiology: Object.freeze(['radiology']),
  lab: Object.freeze(['lab']),
  clinic: Object.freeze(['clinic']),
  physio: Object.freeze(['physio']),
  polyclinic: Object.freeze(['radiology', 'lab', 'clinic', 'physio'])
});

const MODALITY_DEPARTMENT = Object.freeze({
  'X-Ray': 'radiology',
  CT: 'radiology',
  MRI: 'radiology',
  US: 'radiology',
  LAB: 'lab',
  CLINIC: 'clinic',
  PHYSIO: 'physio'
});

function isRecordPermissionKey(key) {
  return typeof key === 'string' && Object.hasOwn(RECORD_PERMISSIONS, key);
}

// Normalizes a stored/passed override map: unknown keys and non-boolean values
// are dropped, so a hand-edited JSON blob can never grant an unknown capability.
function normalizePermissionOverrides(raw) {
  let parsed = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw || '{}');
    } catch (_) {
      parsed = {};
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const out = {};
  for (const key of RECORD_PERMISSION_KEYS) {
    if (typeof parsed[key] === 'boolean') out[key] = parsed[key];
  }
  return out;
}

function roleDefaults(role) {
  const out = {};
  for (const key of RECORD_PERMISSION_KEYS) {
    out[key] = Boolean(RECORD_PERMISSIONS[key].roles[role]);
  }
  return out;
}

// Effective permissions for a user. `storedJson` is users.record_permissions_json.
function resolveEffectivePermissions(role, storedJson) {
  const overrides = normalizePermissionOverrides(storedJson);
  const effective = roleDefaults(role);
  for (const key of RECORD_PERMISSION_KEYS) {
    if (typeof overrides[key] === 'boolean') effective[key] = overrides[key];
  }
  // An admin who removes their own record access would lock the installation
  // out of its own clinical archive; keep administration coherent.
  if (role === 'admin') {
    effective.view_patient_record = true;
    effective.view_previous_visits = true;
    effective.view_attachments = true;
  }
  return effective;
}

function hasPermission(effective, key) {
  return Boolean(effective && effective[key]);
}

// Which clinical department owns a study row. Mirrors the client-side resolver
// in public/facility-mode.js so the server and the interface never disagree.
function resolveStudyDepartment(studyRow, facilityMode) {
  const modality = String((studyRow && studyRow.modality) || '').toUpperCase();
  if (modality === 'LAB') return 'lab';
  if (modality === 'CLINIC') return 'clinic';
  if (modality === 'PHYSIO') return 'physio';
  if (modality && MODALITY_DEPARTMENT[studyRow.modality]) {
    return MODALITY_DEPARTMENT[studyRow.modality];
  }
  if (facilityMode && MODE_DEPARTMENTS[facilityMode] && MODE_DEPARTMENTS[facilityMode].length === 1) {
    return MODE_DEPARTMENTS[facilityMode][0];
  }
  return 'radiology';
}

const ALL_DEPARTMENTS = Object.freeze(['radiology', 'lab', 'clinic', 'physio']);

function normalizeDepartment(value) {
  const dept = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return ALL_DEPARTMENTS.includes(dept) ? dept : '';
}

// Department visible in a single-specialty license; `null` for polyclinic.
// In a polyclinic the boundary comes from the signed-in user's own department
// (users.department) instead of the facility, without which there is none.
function resolvePrimaryDepartment(facilityMode, userDepartment = '') {
  const departments = MODE_DEPARTMENTS[facilityMode];
  if (!departments) return 'radiology';
  if (departments.length === 1) return departments[0];
  return normalizeDepartment(userDepartment) || null;
}

function isDepartmentLicensed(facilityMode, department) {
  const departments = MODE_DEPARTMENTS[facilityMode];
  if (!departments) return department === 'radiology';
  return departments.includes(department);
}

// ─── Shared record access scope ──────────────────────────────────────────────
// ONE place decides what a caller may see for a given patient's record. Every
// projection in lib/medical-record.js and every attachment surface derives its
// answer from this object, so a restriction can never be applied to one view of
// a study while leaving a sibling view open.
//
// Two independent gates combine:
//   • department boundary — the caller's own department (polyclinic) vs the
//     study's department, widened only by the view_cross_department permission.
//   • facility licence   — a department that the current licence does not
//     include is not readable at all, even for an administrator.
function createRecordScope({
  facilityMode = 'radiology',
  effectivePermissions = {},
  userDepartment = ''
} = {}) {
  const crossDepartment = hasPermission(effectivePermissions, 'view_cross_department');
  // A single-specialty licence makes the facility itself the only department,
  // so there is nothing to cross. A polyclinic relies on the account's own
  // department; with none assigned the previous (unrestricted) behaviour holds.
  const canSeeAllDepartments = crossDepartment || facilityMode !== 'polyclinic';
  const primaryDepartment = resolvePrimaryDepartment(facilityMode, userDepartment);

  // The department that owns a study row. A declared clinical department is
  // honoured only inside a polyclinic and only for modalities that do not
  // already imply a department (mirrors the client resolver).
  function departmentOfStudy(row, clinical) {
    const data = clinical || {};
    const declared = normalizeDepartment(data.department);
    if (MODE_DEPARTMENTS.polyclinic.includes(declared) && !MODALITY_DEPARTMENT[row.modality]) {
      return declared;
    }
    return resolveStudyDepartment(row, facilityMode);
  }

  function isDepartmentLicensedHere(department) {
    return isDepartmentLicensed(facilityMode, department);
  }

  function isDepartmentInScope(department) {
    if (canSeeAllDepartments) return true;
    if (!primaryDepartment) return true;
    return department === primaryDepartment;
  }

  // Whether a study's clinical CONTENT may be projected to this caller.
  function describeStudy(row, clinical) {
    const department = departmentOfStudy(row, clinical);
    const licensed = isDepartmentLicensedHere(department);
    const restricted = !isDepartmentInScope(department);
    return {
      department,
      licensed_department: licensed,
      restricted_department: restricted,
      // Content is withheld when EITHER gate fails.
      content_visible: !restricted && licensed
    };
  }

  // Whether a bare department label (an unlinked note, a physio package) may be
  // shown. Used where there is no study row to describe. READ ONLY: see
  // canWriteDepartment below for the write case.
  function canAccessDepartment(department) {
    if (!department) return canSeeAllDepartments || !primaryDepartment;
    return isDepartmentInScope(department) && isDepartmentLicensedHere(department);
  }

  // Write authority is STRICTER than read authority by design.
  // `view_cross_department` exists so a clinician can consult another
  // department's history; it must never let them create, correct, void, rename
  // or delete content there. A restricted account may only write inside its own
  // department; the licence gate applies on top, exactly as it does for reads.
  function canWriteDepartment(department) {
    if (!department) return !primaryDepartment;
    if (!isDepartmentLicensedHere(department)) return false;
    if (!primaryDepartment) return true; // no restriction configured
    return department === primaryDepartment;
  }

  return {
    facilityMode,
    canSeeAllDepartments,
    cross_department_access: Boolean(crossDepartment),
    primary_department: primaryDepartment,
    user_department: normalizeDepartment(userDepartment),
    departmentOfStudy,
    describeStudy,
    isDepartmentInScope,
    isDepartmentLicensedHere,
    canAccessDepartment,
    canWriteDepartment
  };
}

// Catalog for the admin screen (labels + defaults for one role).
function describePermissions(role) {
  const defaults = roleDefaults(role);
  return RECORD_PERMISSION_KEYS.map((key) => ({
    key,
    label_ar: RECORD_PERMISSIONS[key].label_ar,
    desc_ar: RECORD_PERMISSIONS[key].desc_ar,
    default_value: defaults[key]
  }));
}

module.exports = {
  RECORD_PERMISSIONS,
  RECORD_PERMISSION_KEYS,
  MODE_DEPARTMENTS,
  MODALITY_DEPARTMENT,
  isRecordPermissionKey,
  normalizePermissionOverrides,
  roleDefaults,
  resolveEffectivePermissions,
  hasPermission,
  resolveStudyDepartment,
  resolvePrimaryDepartment,
  normalizeDepartment,
  createRecordScope,
  ALL_DEPARTMENTS,
  isDepartmentLicensed,
  describePermissions
};
