const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const multer = require('multer');

const maxPdfSize = 50 * 1024 * 1024;
const uploadDraft = multer({
  storage: multer.memoryStorage(),
  defParamCharset: 'utf8',
  limits: { fileSize: maxPdfSize, files: 1, fields: 3, fieldSize: 24000, fieldNestingDepth: 0 }
}).single('pdf');

module.exports = function registerWhatsAppOutbox(app, { db, requireAuth, uploadsDir, broadcastEvent }) {
  const folder = path.join(uploadsDir, 'whatsapp-outbox');
  const route = '/api/whatsapp-outbox';
  const pathFor = id => path.join(folder, `${id}.pdf`);

  async function removePdf(id) {
    try {
      await fs.rm(pathFor(id), { force: true });
    } catch (error) {
      console.error('WhatsApp draft attachment cleanup failed:', error.message);
    }
  }

  app.use(route, requireAuth, (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  app.get(route, async (req, res, next) => {
    try {
      const drafts = await db.all(`SELECT id, phone, message, pdf_name, created_at
        FROM whatsapp_outbox WHERE user_id = ? ORDER BY created_at DESC, rowid DESC`, [req.user.id]);
      res.json({ drafts });
    } catch (error) {
      next(error);
    }
  });

  app.post(route, (req, res, next) => {
    uploadDraft(req, res, error => {
      if (error) return res.status(400).json({ error: 'تعذر رفع المسودة. الحد الأقصى لملف PDF هو 50 ميجابايت.' });
      next();
    });
  }, async (req, res, next) => {
    const { phone, message, study_ids: rawStudyIds } = req.body;
    let studyIds;
    try {
      studyIds = JSON.parse(rawStudyIds);
    } catch {
      return res.status(400).json({ error: 'معرّفات الفحوص غير صالحة.' });
    }
    if (!Array.isArray(studyIds) || !studyIds.length || studyIds.length > 100 ||
        !studyIds.every(id => Number.isSafeInteger(id) && id > 0) ||
        typeof phone !== 'string' || !/^\d{8,15}$/.test(phone) ||
        typeof message !== 'string' || message.length > 6000) {
      return res.status(400).json({ error: 'راجع بيانات رسالة واتساب والفحوص المحددة.' });
    }
    if (req.file && (req.file.mimetype !== 'application/pdf' ||
        !req.file.buffer.subarray(0, 5).equals(Buffer.from('%PDF-')))) {
      return res.status(400).json({ error: 'المرفق لازم يكون ملف PDF صالحًا.' });
    }

    const uniqueStudyIds = [...new Set(studyIds)];
    const id = randomUUID();
    const pdfName = req.file
      ? req.file.originalname.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, 160).replace(/\.pdf$/i, '') + '.pdf'
      : '';
    try {
      if (req.file) {
        await fs.mkdir(folder, { recursive: true });
        await fs.writeFile(pathFor(id), req.file.buffer, { flag: 'wx', mode: 0o600 });
      }
      await db.withTransaction(async tx => {
        const studies = await tx.all(`SELECT patient_id FROM studies WHERE id IN (${uniqueStudyIds.map(() => '?').join(',')})`, uniqueStudyIds);
        if (studies.length !== uniqueStudyIds.length || new Set(studies.map(study => study.patient_id)).size !== 1) {
          throw Object.assign(new Error('اختر فحوصًا موجودة تخص مريضًا واحدًا.'), { status: 400 });
        }
        await tx.run(`INSERT INTO whatsapp_outbox (id, user_id, phone, message, study_ids, pdf_name)
          VALUES (?, ?, ?, ?, ?, ?)`, [id, req.user.id, phone, message, JSON.stringify(uniqueStudyIds), pdfName]);
      });
    } catch (error) {
      if (req.file) await removePdf(id);
      if (error.status === 400) return res.status(400).json({ error: error.message });
      return next(error);
    }
    res.status(201).json({ id });
  });

  app.get(`${route}/:id/attachment`, async (req, res, next) => {
    try {
      const draft = await db.get('SELECT id, pdf_name FROM whatsapp_outbox WHERE id = ? AND user_id = ?',
        [req.params.id, req.user.id]);
      if (!draft?.pdf_name) return res.status(404).json({ error: 'مرفق المسودة غير موجود.' });
      res.sendFile(pathFor(draft.id), {
        headers: { 'Content-Type': 'application/octet-stream' }
      }, error => {
        if (error && !res.headersSent) next(error);
      });
    } catch (error) {
      next(error);
    }
  });

  async function finishDraft(req, res, next, sent) {
    try {
      const result = await db.withTransaction(async tx => {
        const draft = await tx.get('SELECT id, study_ids, pdf_name FROM whatsapp_outbox WHERE id = ? AND user_id = ?',
          [req.params.id, req.user.id]);
        if (!draft) return null;
        const studies = [];
        if (sent) {
          const sentAt = new Date().toISOString();
          for (const studyId of JSON.parse(draft.study_ids)) {
            const updated = await tx.run('UPDATE studies SET whatsapp_sent_at = ? WHERE id = ?', [sentAt, studyId]);
            if (updated.changes) studies.push(studyId);
          }
        }
        await tx.run('DELETE FROM whatsapp_outbox WHERE id = ?', [draft.id]);
        return { ...draft, studies };
      });
      if (!result) return res.status(404).json({ error: 'مسودة واتساب غير موجودة.' });
      if (result.pdf_name) await removePdf(result.id);
      for (const id of result.studies) broadcastEvent('study:updated', { study_id: id });
      res.json({ ok: true });
    } catch (error) {
      next(error);
    }
  }

  app.post(`${route}/:id/sent`, (req, res, next) => finishDraft(req, res, next, true));
  app.delete(`${route}/:id`, (req, res, next) => finishDraft(req, res, next, false));
};
