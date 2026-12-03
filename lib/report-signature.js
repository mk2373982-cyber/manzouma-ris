'use strict';

// A display signature is editable; the authenticated actor remains independently
// recorded in report_reviews.user_id and study_audit_logs.changed_by.
function resolveReportSignature(value, user) {
  const name = value === undefined ? (user.full_name || user.username || '') : value;
  if (typeof name !== 'string' || name.length > 160 ||
      /[<>\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(name) ||
      !name.replace(/[\s\u200b-\u200f\u061c\ufeff]/gu, '')) {
    throw Object.assign(new Error('اكتب اسم الطبيب في التوقيع، بحد أقصى 160 حرفاً وبدون أكواد أو أسطر جديدة.'), { status: 400 });
  }
  return name.trim();
}

module.exports = { resolveReportSignature };
