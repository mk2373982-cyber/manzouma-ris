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

function normalizeWhatsAppPhone(rawPhone) {
  const digits = String(rawPhone || '').replace(/\D/g, '');
  if (!digits || digits.length < 8) return '';
  let normalized = digits;
  if (normalized.startsWith('00')) normalized = normalized.slice(2);
  else if (normalized.startsWith('0')) normalized = `2${normalized}`;
  else if (normalized.length === 10 && normalized.startsWith('1')) normalized = `20${normalized}`;
  return /^\d{8,15}$/.test(normalized) ? normalized : '';
}

function safePdfFilename(rawName) {
  return String(rawName || 'report')
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
    .slice(0, 160)
    .replace(/\.pdf$/i, '') + '.pdf';
}

module.exports = function registerWhatsAppOutbox(app, { db, requireAuth, uploadsDir, broadcastEvent, getFinalPdfPath, recordPermissions, resolveUserRecordPermissions }) {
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

  async function enqueueApprovedStudyPdf({ studyId, userId, phone: rawPhone, message: rawMessage, recipient = 'patient' }) {
    const parsedId = Number(studyId);
    if (!Number.isSafeInteger(parsedId) || parsedId <= 0) {
      throw Object.assign(new Error('معرّف الفحص غير صالح.'), { status: 400 });
    }
    const study = await db.get(
      `SELECT s.*, p.patient_code, p.full_name, p.phone, p.referring_doctor
       FROM studies s
       INNER JOIN patients p ON p.id = s.patient_id
       WHERE s.id = ?`,
      [parsedId]
    );
    if (!study) throw Object.assign(new Error('الفحص غير موجود.'), { status: 404 });
    if (study.status !== 'completed' || !study.signed_at) {
      throw Object.assign(new Error('التقرير النهائي لم يُعتمد بعد؛ اعتمد التقرير أولاً قبل إرساله.'), { status: 409 });
    }
    const finalPdfFile = typeof getFinalPdfPath === 'function' ? getFinalPdfPath(study) : null;
    if (!finalPdfFile) {
      throw Object.assign(new Error('ملف PDF النهائي غير متاح على السيرفر.'), { status: 409 });
    }
    let pdfBytes;
    try {
      pdfBytes = await fs.readFile(finalPdfFile);
    } catch {
      throw Object.assign(new Error('تعذر قراءة ملف PDF النهائي من التخزين.'), { status: 409 });
    }
    if (pdfBytes.length < 5 || !pdfBytes.subarray(0, 5).equals(Buffer.from('%PDF-'))) {
      throw Object.assign(new Error('ملف PDF النهائي المحفوظ غير صالح.'), { status: 409 });
    }
    if (pdfBytes.length > maxPdfSize) {
      throw Object.assign(new Error('حجم ملف PDF النهائي يتجاوز حد الإرسال (50 ميجابايت).'), { status: 400 });
    }

    let candidatePhone = rawPhone;
    if (!candidatePhone) {
      if (recipient === 'doctor' && study.referring_doctor) {
        const contact = await db.get(
          `SELECT whatsapp_phone FROM referring_doctor_contacts WHERE doctor_name = ? COLLATE NOCASE`,
          [study.referring_doctor]
        );
        candidatePhone = contact ? contact.whatsapp_phone : '';
      } else {
        candidatePhone = study.phone || '';
      }
    }
    const phone = normalizeWhatsAppPhone(candidatePhone);
    if (!phone) {
      throw Object.assign(new Error('أدخل رقم واتساب صالحاً للمريض أو الطبيب قبل الإرسال.'), { status: 400 });
    }

    const settings = await db.getCenterSettings();
    const centerTitle = settings.center_name_ar || settings.center_name_en || 'المركز الطبي';
    const pdfName = safePdfFilename(`${study.full_name || 'Patient'}-${study.study_name || study.modality || 'Report'}-${study.accession_number || study.id}`);
    const defaultMessage = recipient === 'doctor'
      ? `السيد الدكتور ${study.referring_doctor || 'المحترم'}، تحية طيبة من ${centerTitle}. مرفق لحضرتكم التقرير النهائي المعتمد لفحص (${study.study_name}) للمريض ${study.full_name}.`
      : `أهلاً أ/ ${study.full_name}، تحية طيبة من ${centerTitle}. مرفق لحضرتك التقرير النهائي المعتمد لفحص (${study.study_name}). مع تمنياتنا لكم بدوام الصحة والعافية.`;
    const message = typeof rawMessage === 'string' && rawMessage.trim()
      ? rawMessage.trim().slice(0, 6000)
      : defaultMessage;

    const studyIdsJson = JSON.stringify([study.id]);
    const existing = await db.get(
      `SELECT id, phone, pdf_name FROM whatsapp_outbox
       WHERE user_id = ? AND phone = ? AND study_ids = ? AND created_at > datetime('now', '-2 minutes')
       ORDER BY created_at DESC LIMIT 1`,
      [userId, phone, studyIdsJson]
    );
    if (existing) {
      return { id: existing.id, phone: existing.phone, pdf_name: existing.pdf_name, duplicate: true };
    }

    const id = randomUUID();
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(pathFor(id), pdfBytes, { flag: 'wx', mode: 0o600 });
    try {
      await db.run(
        `INSERT INTO whatsapp_outbox (id, user_id, phone, message, study_ids, pdf_name)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [id, userId, phone, message, studyIdsJson, pdfName]
      );
    } catch (error) {
      await removePdf(id);
      throw error;
    }
    broadcastEvent('whatsapp:outbox_updated', { user_id: userId, study_id: study.id, draft_id: id });
    return { id, phone, pdf_name: pdfName, duplicate: false };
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

  app.post(`${route}/from-study`, async (req, res, next) => {
    try {
      const { study_id, phone, message, recipient } = req.body || {};
      const queued = await enqueueApprovedStudyPdf({
        studyId: study_id,
        userId: req.user.id,
        phone,
        message,
        recipient: ['patient', 'doctor', 'custom'].includes(recipient) ? recipient : 'patient'
      });
      res.status(queued.duplicate ? 200 : 201).json(queued);
    } catch (error) {
      if (error.status) return res.status(error.status).json({ error: error.message });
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
    const pdfName = req.file ? safePdfFilename(req.file.originalname) : '';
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
      // Ownership is resolved FIRST so a caller never learns whether a draft
      // exists from the permission response.
      const draft = await db.get('SELECT id, pdf_name FROM whatsapp_outbox WHERE id = ? AND user_id = ?',
        [req.params.id, req.user.id]);
      if (!draft?.pdf_name) return res.status(404).json({ error: 'مرفق المسودة غير موجود.' });
      // Releasing the file IS the handoff. Checking only the "sent" marker let a
      // revoked user fetch the PDF here and pass it to WhatsApp themselves, so
      // the permission is enforced before the bytes leave the server.
      if (!(await assertMayDeliver(req, res))) return undefined;
      res.sendFile(pathFor(draft.id), {
        headers: { 'Content-Type': 'application/octet-stream' }
      }, error => {
        if (error && !res.headersSent) next(error);
      });
    } catch (error) {
      next(error);
    }
  });

  // Handing an approved document to WhatsApp is the "share documents"
  // capability. Preparing a draft is part of the approval workflow, but
  // RELEASING THE FILE (attachment download) and MARKING IT SENT are both
  // delivery, so both are gated here — the one place every outbox delivery
  // path funnels through.
  async function assertMayDeliver(req, res) {
    if (!recordPermissions || !resolveUserRecordPermissions) return true;
    const effective = await resolveUserRecordPermissions(req.user);
    if (recordPermissions.hasPermission(effective, 'share_documents')) return true;
    res.status(403).json({
      error: 'ليس لديك صلاحية مشاركة مستندات المرضى.',
      code: 'RECORD_PERMISSION_DENIED',
      permission: 'share_documents'
    });
    return false;
  }

  async function finishDraft(req, res, next, sent) {
    try {
      // Resolve the draft FIRST: a caller who does not own it gets the same 404
      // as a missing one, so the permission check never becomes a probe for
      // which draft ids exist.
      const owned = await db.get('SELECT id FROM whatsapp_outbox WHERE id = ? AND user_id = ?',
        [req.params.id, req.user.id]);
      if (!owned) return res.status(404).json({ error: 'مسودة واتساب غير موجودة.' });
      if (sent && !(await assertMayDeliver(req, res))) return undefined;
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

  return { enqueueApprovedStudyPdf, normalizeWhatsAppPhone };
};
