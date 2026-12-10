'use strict';
// A review freezes the actual PDF bytes, not a second rendering of the report.
const crypto = require('node:crypto');
const { resolveReportSignature } = require('./report-signature');
const fs = require('node:fs');
const path = require('node:path');
const { PDFDocument } = require('pdf-lib');
const uuid = /^[a-f0-9-]{36}$/;
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const fail = (status, message) => Object.assign(new Error(message), { status });

module.exports = function reportReviews({ app, db, requireRoles, lock, reportStudy, assertAuthor, sanitizeHtml, render, directory, source, financeFail }) {
  const fileFor = (study, id) => path.join(directory(study.patient_id, study.id).fullPath, 'reviews', `${id}.pdf`);
  async function editable(id, user) {
    const study = await reportStudy(db, id);
    if (!study) throw fail(404, 'الفحص غير موجود.');
    await assertAuthor(study, user);
    if (study.status === 'completed' || study.status === 'cancelled' || study.signed_at) throw fail(409, 'الفحص مقفل.');
    return study;
  }
  app.post('/api/studies/:id/report-review', requireRoles('doctor', 'admin'), lock, async (req, res) => {
    let file;
    try {
      const study = await editable(Number(req.params.id), req.user);
      // Bounded, request-scoped cleanup participates in maintenance/backup draining.
      const expired = await db.all(`SELECT r.id,r.study_id,s.patient_id FROM report_reviews r JOIN studies s ON s.id=r.study_id WHERE r.created_at <= datetime('now','-1 hour') LIMIT 50`);
      for (const item of expired) {
        if (!uuid.test(item.id)) continue;
        fs.rmSync(fileFor({id:item.study_id,patient_id:item.patient_id}, item.id), {force:true});
        await db.run('DELETE FROM report_reviews WHERE id=?', [item.id]);
      }
      const html = sanitizeHtml(req.body?.report_text || '');
      if (!html.replace(/<[^>]*>/g, '').replace(/&nbsp;|\s/g, '').trim()) throw fail(400, 'اكتب التقرير أولاً.');
      if (req.body.expected_report_text !== undefined && sanitizeHtml(req.body.expected_report_text) !== sanitizeHtml(study.report_text || '')) throw fail(409, 'تغير التقرير في جلسة أخرى؛ أعد تحميل الحالة.');
      const signer = resolveReportSignature(req.body.signature_name, req.user);
      const fingerprint = await source(study, signer);
      const result = await render(study, html, signer);
      // Detect demographic/settings changes made during expensive rendering.
      if (fingerprint !== await source(await editable(study.id, req.user), signer)) throw fail(409, 'تغيرت بيانات الملف أثناء التجهيز؛ أعد المعاينة.');
      const id = crypto.randomUUID();
      file = fileFor(study, id);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, result.bytes, { flag: 'wx', mode: 0o600 });
      const pageCount = (await PDFDocument.load(result.bytes)).getPageCount();
      await db.run(`INSERT INTO report_reviews(id,study_id,user_id,source_hash,report_text,pdf_hash) VALUES(?,?,?,?,?,?)`,
        [id, study.id, req.user.id, fingerprint, html, digest(result.bytes)]);
      const stale = await db.all(`SELECT id FROM report_reviews WHERE study_id=? AND user_id=? ORDER BY created_at DESC,rowid DESC LIMIT -1 OFFSET 5`, [study.id, req.user.id]);
      for (const item of stale) {
        if (!uuid.test(item.id)) continue;
        fs.rmSync(fileFor(study, item.id), { force:true });
        await db.run('DELETE FROM report_reviews WHERE id=?', [item.id]);
      }
      res.json({ id, url: `/api/studies/${study.id}/report-review/${id}.pdf`, page_count: pageCount,
        sha256: digest(result.bytes), signature_name: signer, expires_in: 3600 });
    } catch (error) {
      if (file) fs.rmSync(file, { force: true });
      financeFail(res, error, 'تعذر تجهيز المعاينة النهائية.');
    }
  });
  app.get('/api/studies/:id/report-review/:review.pdf', requireRoles('doctor', 'admin'), async (req, res) => {
    try {
      if (!uuid.test(req.params.review)) throw fail(404, 'المعاينة غير موجودة.');
      const study = await editable(Number(req.params.id), req.user);
      const review = await db.get(`SELECT id FROM report_reviews WHERE id=? AND study_id=? AND user_id=? AND created_at > datetime('now','-1 hour')`, [req.params.review, study.id, req.user.id]);
      if (!review || !fs.existsSync(fileFor(study, review.id))) throw fail(404, 'انتهت المعاينة؛ جهز نسخة جديدة.');
      res.setHeader('Cache-Control', 'no-store');
      res.type('pdf').sendFile(fileFor(study, review.id));
    } catch (error) { financeFail(res, error, 'تعذر فتح المعاينة.'); }
  });
  return async function approvedBytes(study, html, user, id, signer) {
    if (!uuid.test(id || '')) throw fail(400, 'افتح المعاينة النهائية أولاً.');
    const review = await db.get(`SELECT * FROM report_reviews WHERE id=? AND study_id=? AND user_id=? AND created_at > datetime('now','-1 hour')`, [id, study.id, user.id]);
    if (!review || review.report_text !== html || review.source_hash !== await source(study, signer)) throw fail(409, 'تغير التقرير أو اسم التوقيع أو المرفقات أو الإعدادات؛ راجع النسخة الجديدة قبل الاعتماد.');
    const file = fileFor(study, id);
    if (!fs.existsSync(file)) throw fail(409, 'ملف المعاينة غير متاح؛ أعد المعاينة.');
    const bytes = fs.readFileSync(file);
    if (digest(bytes) !== review.pdf_hash) throw fail(409, 'ملف المعاينة تغير؛ أعد التجهيز.');
    return bytes;
  };
};
