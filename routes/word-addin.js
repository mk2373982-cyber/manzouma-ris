'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const licensing = require('../lib/licensing');

// Every licensed facility modality (radiology + lab + clinic + physio + polyclinic).
const ALLOWED_MODALITIES = ['X-Ray', 'CT', 'MRI', 'US', 'LAB', 'CLINIC', 'PHYSIO'];

function escapeHtmlText(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function plainTextToHtml(rawText) {
  const normalized = String(rawText || '').replace(/\r\n/g, '\n').trim();
  if (!normalized) return '';
  return normalized
    .split(/\n{2,}/)
    .map((block) => {
      const lines = block
        .split('\n')
        .map((line) => escapeHtmlText(line.trim()))
        .filter(Boolean);
      return lines.length ? `<p>${lines.join('<br>')}</p>` : '';
    })
    .filter(Boolean)
    .join('');
}

function extractSmartSummary(plain) {
  const clean = String(plain || '').replace(/\s+/g, ' ').trim();
  if (!clean) return 'لا يوجد نص تقرير مسجل.';
  const conclusionMatch = /(?:IMPRESSION|CONCLUSION|OPINION|SUMMARY|الخلاصة|الاستنتاج|الرأي الطبي)\s*[:\-–—]?\s*(.+)$/i.exec(clean);
  if (conclusionMatch && conclusionMatch[1]) {
    const snippet = conclusionMatch[1].trim();
    return snippet.length > 220 ? `${snippet.slice(0, 220)}…` : snippet;
  }
  return clean.length > 220 ? `${clean.slice(0, 220)}…` : clean;
}

function createWordAddinRouter({
  db,
  publicDir,
  parsePositiveId,
  cleanText,
  sanitizeHtml,
  sanitizeTemplate,
  reportDocuments,
  reportStudy,
  assertReportAuthor,
  assertStudyUnchanged,
  checkStudyTransition,
  resolveReportSignature,
  renderUnifiedReport,
  writeReportPdf,
  buildFinalPdfRelativePath,
  getComprehensivePdfPath,
  getDraftPdfPath,
  attachStudyFolderMeta,
  logStudyTransition,
  logRejectedTransition,
  broadcastEvent,
  subscribeEvents,
  authenticateWordLaunchOrSession,
  authenticateWordAddinRead,
  studyMutationLock,
  resolveRequestServerOrigin,
  financeError,
  financeFail,
  getEffectiveFeatureToggles,
  whatsAppOutboxGetter
}) {
  const router = express.Router();

  // Token-authenticated CORS for Office.js WebView2 / Edge taskpane (never uses cookies)
  router.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Report-Status, X-Signature-Name');
    res.setHeader('Cache-Control', 'no-store');
    if (req.method === 'OPTIONS') {
      return res.status(204).end();
    }
    return next();
  });

  // Dynamic manifest.xml endpoint rewritten to match LAN / Remote server origin
  router.get('/manifest.xml', (req, res) => {
    try {
      const manifestPath = path.join(publicDir, 'word-addin', 'manifest.xml');
      if (!fs.existsSync(manifestPath)) {
        return res.status(404).json({ error: 'ملف manifest.xml غير موجود.' });
      }
      const origin = resolveRequestServerOrigin(req);
      const xml = fs.readFileSync(manifestPath, 'utf8').replace(/http:\/\/localhost:3000/g, origin);
      res.setHeader('Content-Type', 'application/xml; charset=utf-8');
      return res.send(xml);
    } catch (err) {
      console.error('GET /api/word-addin/manifest.xml error:', err);
      return res.status(500).json({ error: 'تعذر تجهيز ملف تعريف الإضافة.' });
    }
  });

  async function loadTemplatesGrouped(user) {
    const rows = await db.all(
      `SELECT * FROM report_templates
       WHERE template_scope = 'center' OR template_scope IS NULL OR owner_user_id = ?
       ORDER BY modality ASC, id ASC`,
      [user.id]
    );
    const sanitized = rows.map((row) => ({
      ...sanitizeTemplate(row),
      plain_text: reportDocuments.plainText(row.template_body || '')
    }));
    return {
      personal: sanitized.filter((t) => t.template_scope === 'personal' && Number(t.owner_user_id) === Number(user.id)),
      center: sanitized.filter((t) => t.template_scope !== 'personal')
    };
  }

  function buildPrintLinks(studyId, rawToken, origin) {
    const tokenQs = rawToken ? `?token=${encodeURIComponent(rawToken)}` : '';
    return {
      print_pdf_url: `${origin}/api/word-addin/studies/${studyId}/print-pdf${tokenQs}`,
      print_view_url: `${origin}/api/word-addin/studies/${studyId}/print-view${tokenQs}`
    };
  }

  // Verified facility configuration for the license-aware Smart Helper: the
  // helper must never trust a client-selected facility mode — it reads the
  // license-set mode, signed add-on entitlements and effective feature
  // toggles straight from the server (renewals apply on next fetch, no
  // helper reinstall required).
  router.get('/config', authenticateWordAddinRead, async (_req, res) => {
    try {
      const settings = await db.getCenterSettings();
      const licenseState = await db.getSystemLicenseState();
      const facilityMode = settings.facility_mode || settings.facility_type || 'radiology';
      res.json({
        facility_mode: facilityMode,
        license: {
          status: licenseState.status || 'unknown',
          is_active: Boolean(licenseState.is_active)
        },
        licensed_features: {
          prior_studies_archive: licensing.hasLicensedFeature(licenseState.features, 'prior_studies_archive')
        },
        feature_toggles: await getEffectiveFeatureToggles()
      });
    } catch (err) {
      financeFail(res, err, 'تعذر تحميل إعدادات المنشأة للمساعد الذكي.');
    }
  });

  // Full case context + Personal/Center templates + Prior Reports for the Word Sidebar
  router.get('/studies/:id/context', authenticateWordAddinRead, async (req, res) => {
    try {
      const id = parsePositiveId(req.params.id);
      if (!id) return res.status(400).json({ error: 'معرّف الفحص غير صالح.' });

      const row = await db.get(
        `SELECT s.*, p.patient_code, p.full_name, p.age, p.gender, p.phone, p.referring_doctor,
                doc.full_name AS assigned_doctor_name, doc.username AS assigned_doctor_username
         FROM studies s
         INNER JOIN patients p ON p.id = s.patient_id
         LEFT JOIN users doc ON doc.id = s.assigned_doctor_id
         WHERE s.id = ?`,
        [id]
      );
      if (!row) return res.status(404).json({ error: 'الفحص غير موجود.' });
      assertReportAuthor(row, req.user);

      const enriched = attachStudyFolderMeta(row);
      const reportStage = enriched.status === 'completed'
        ? 'final'
        : (enriched.report_stage && enriched.report_stage !== 'none'
          ? enriched.report_stage
          : (enriched.status === 'in_progress' ? 'draft' : 'none'));

      const priorRows = await db.all(
        `SELECT s.id, s.accession_number, s.modality, s.study_name, s.status, s.report_stage,
                s.report_text, s.signed_by_name, s.signed_at, s.created_at
         FROM studies s
         WHERE s.patient_id = ? AND s.id != ? AND s.status != 'cancelled'
         ORDER BY s.created_at DESC, s.id DESC
         LIMIT 25`,
        [row.patient_id, id]
      );

      const priorStudies = priorRows.map((p) => {
        const safeHtml = sanitizeHtml(p.report_text || '');
        const plain = reportDocuments.plainText(safeHtml);
        return {
          id: p.id,
          accession_number: p.accession_number || '',
          modality: p.modality || '',
          study_name: p.study_name || '',
          status: p.status,
          report_stage: p.report_stage || (p.status === 'completed' ? 'final' : 'none'),
          signed_by_name: p.signed_by_name || '',
          signed_at: p.signed_at || null,
          created_at: p.created_at || '',
          report_html: safeHtml,
          report_plain_text: plain,
          summary: extractSmartSummary(plain)
        };
      });

      const templates = await loadTemplatesGrouped(req.user);
      const origin = resolveRequestServerOrigin(req);
      const rawToken = req.wordLaunch?.rawToken || '';
      const links = buildPrintLinks(id, rawToken, origin);

      res.json({
        study: {
          ...enriched,
          report_stage: reportStage
        },
        doctor: {
          id: req.user.id,
          username: req.user.username,
          full_name: req.user.full_name,
          role: req.user.role,
          default_signature: enriched.signed_by_name || req.wordLaunch?.signatureName || req.user.full_name || req.user.username
        },
        templates,
        prior_studies: priorStudies,
        ...links
      });
    } catch (err) {
      financeFail(res, err, 'تعذر تحميل بيانات الحالة للشريط الجانبي.');
    }
  });

  // Minimal authenticated study-status probe for the Word Helper's post-close
  // completion check: returns ONLY id/status/report_stage — never patient rows,
  // prior reports or templates — and never mutates anything.
  router.get('/studies/:id/status', authenticateWordAddinRead, async (req, res) => {
    try {
      const id = parsePositiveId(req.params.id);
      if (!id) return res.status(400).json({ error: 'معرّف الفحص غير صالح.' });
      const row = await db.get(
        'SELECT id, status, report_stage, assigned_doctor_id FROM studies WHERE id = ?',
        [id]
      );
      if (!row) return res.status(404).json({ error: 'الفحص غير موجود.' });
      assertReportAuthor(row, req.user);
      return res.json({ study: { id: row.id, status: row.status, report_stage: row.report_stage || 'none' } });
    } catch (err) {
      financeFail(res, err, 'تعذر تحميل حالة الفحص.');
    }
  });

  // List templates grouped into personal & center
  router.get('/studies/:id/templates', authenticateWordAddinRead, async (req, res) => {
    try {
      const templates = await loadTemplatesGrouped(req.user);
      res.json(templates);
    } catch (err) {
      financeFail(res, err, 'تعذر تحميل القوالب.');
    }
  });

  // One-click save selected Word text as a Personal or Center template
  router.post('/studies/:id/templates', authenticateWordLaunchOrSession, async (req, res) => {
    try {
      const id = parsePositiveId(req.params.id);
      if (!id) return res.status(400).json({ error: 'معرّف الفحص غير صالح.' });
      const study = await db.get('SELECT id, modality, study_name FROM studies WHERE id = ?', [id]);
      if (!study) return res.status(404).json({ error: 'الفحص غير موجود.' });

      // An explicit-but-unknown modality is rejected outright — never
      // silently re-tagged with the study's modality.
      const requested = req.body?.modality !== undefined && req.body?.modality !== null && req.body?.modality !== ''
        ? String(req.body.modality).trim()
        : '';
      if (requested && !ALLOWED_MODALITIES.includes(requested)) {
        return res.status(400).json({ error: 'نوع الجهاز غير صالح.' });
      }
      const modality = requested || study.modality;
      if (!ALLOWED_MODALITIES.includes(modality)) {
        return res.status(400).json({ error: 'نوع الجهاز غير صالح.' });
      }

      const rawHtml = req.body?.template_body ? String(req.body.template_body) : '';
      const rawText = req.body?.selected_text ? String(req.body.selected_text) : '';
      const htmlBody = sanitizeHtml(rawHtml.trim() ? rawHtml : plainTextToHtml(rawText));
      const plainCheck = reportDocuments.plainText(htmlBody).trim();
      if (!plainCheck) {
        return res.status(400).json({ error: 'حدد نصاً داخل مستند الوورد أولاً لحفظه كقالب.' });
      }

      const firstLine = plainCheck.split('\n').map((s) => s.trim()).find(Boolean) || study.study_name || modality;
      const autoTitle = `${modality} - ${firstLine.slice(0, 48)}`;
      const title = cleanText(req.body?.title || autoTitle, 200);
      const examName = cleanText(req.body?.exam_name || study.study_name || '', 200);
      const requestedScope = req.body?.template_scope === 'center' ? 'center' : 'personal';
      const ownerUserId = requestedScope === 'personal' ? req.user.id : null;

      const inserted = await db.run(
        `INSERT INTO report_templates (modality, title, exam_name, template_body, template_scope, owner_user_id)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [modality, title, examName, htmlBody, requestedScope, ownerUserId]
      );
      const created = await db.get('SELECT * FROM report_templates WHERE id = ?', [inserted.lastID]);
      res.status(201).json({
        template: {
          ...sanitizeTemplate(created),
          plain_text: reportDocuments.plainText(created.template_body || '')
        },
        message: requestedScope === 'personal'
          ? 'تم حفظ النص المحدد في قوالبك الخاصة بنجاح.'
          : 'تم حفظ النص المحدد في قوالب المركز بنجاح.'
      });
    } catch (err) {
      financeFail(res, err, 'تعذر حفظ القالب الجديد.');
    }
  });

  // Direct Draft / Partial / Final action from the Word Add-in sidebar
  router.post('/studies/:id/report-action', authenticateWordLaunchOrSession, studyMutationLock, async (req, res) => {
    let written = null;
    try {
      const id = parsePositiveId(req.params.id);
      if (!id) throw financeError(400, 'معرّف الفحص غير صالح.');

      const rawAction = String(req.body?.status || 'draft').trim().toLowerCase();
      if (!['draft', 'partial', 'final'].includes(rawAction)) {
        throw financeError(400, 'حالة التقرير غير صالحة (استخدم draft أو partial أو final).');
      }
      const targetDbStatus = rawAction === 'final' ? 'completed' : 'in_progress';
      const reportStage = rawAction;

      const rawHtml = typeof req.body?.report_html === 'string' ? req.body.report_html : '';
      const rawText = typeof req.body?.report_text === 'string' ? req.body.report_text : '';
      const html = sanitizeHtml(rawHtml.trim() ? rawHtml : plainTextToHtml(rawText));
      const plain = reportDocuments.plainText(html).replace(/[\s\u200b-\u200d\ufeff]/g, '');

      const rawSig = req.body?.signature_name || req.wordLaunch?.signatureName || undefined;
      const signedByName = targetDbStatus === 'completed'
        ? resolveReportSignature(rawSig, req.user)
        : '';

      const assertActionAllowed = (existing) => {
        if (!existing) throw financeError(404, 'الفحص غير موجود.');
        const denied = checkStudyTransition(existing, req.user, 'report', targetDbStatus);
        if (denied) throw denied;
        assertReportAuthor(existing, req.user);
        if (existing.status === 'completed' || existing.signed_at) {
          throw financeError(409, 'التقرير معتمد ومقفل.');
        }
        if ((rawAction === 'final' || rawAction === 'partial') && !plain) {
          throw financeError(400, 'لا يمكن حفظ تقرير مبدئي أو نهائي فارغ.');
        }
        if (rawAction === 'final' && !signedByName) {
          throw financeError(400, 'اسم الطبيب الموقّع مطلوب لاعتماد التقرير النهائي.');
        }
      };

      const snapshot = await reportStudy(db, id);
      assertActionAllowed(snapshot);
      const revision = crypto.randomUUID();
      const pdfBannerSigner = rawAction === 'final'
        ? signedByName
        : (rawAction === 'partial' ? 'PRELIMINARY / PARTIAL REPORT' : '');
      const merged = await renderUnifiedReport(snapshot, html || '<p></p>', pdfBannerSigner);
      written = writeReportPdf(snapshot, revision, rawAction === 'final' ? 'approved' : 'draft', merged.bytes);
      const finalPdfRelativePath = rawAction === 'final' ? buildFinalPdfRelativePath(snapshot, revision) : null;

      const result = await db.withTransaction(async (tx) => {
        const existing = await reportStudy(tx, id);
        assertActionAllowed(existing);
        assertStudyUnchanged(snapshot, existing);

        if (rawAction === 'final') {
          await tx.run(
            `UPDATE studies
             SET report_text = ?,
                 status = 'completed',
                 report_stage = 'final',
                 signed_by_name = ?,
                 signed_at = CURRENT_TIMESTAMP,
                 approved_pdf_revision = ?,
                 final_pdf_path = ?,
                 draft_pdf_revision = NULL,
                 assigned_doctor_id = CASE WHEN assigned_doctor_id IS NULL AND ? = 'doctor' THEN ? ELSE assigned_doctor_id END
             WHERE id = ?`,
            [html, signedByName, revision, finalPdfRelativePath, req.user.role, req.user.id, id]
          );
          await tx.run(`UPDATE word_launch_tokens SET finalized_at = CURRENT_TIMESTAMP WHERE study_id = ?`, [id]);
          await logStudyTransition(tx, existing, req.user, 'completed', 'report', 'accepted', {
            signature_name: signedByName,
            word_addin: true,
            report_stage: 'final',
            renderer: merged.renderer,
            final_pdf_path: finalPdfRelativePath
          });
        } else {
          await tx.run(
            `UPDATE studies
             SET report_text = ?,
                 status = 'in_progress',
                 report_stage = ?,
                 signed_by_name = '',
                 signed_at = NULL,
                 draft_pdf_revision = ?
             WHERE id = ?`,
            [html, reportStage, revision, id]
          );
          if (req.wordLaunch?.tokenHash) {
            await tx.run(
              `UPDATE word_launch_tokens SET expires_at = datetime('now', '+2 hours') WHERE token_hash = ?`,
              [req.wordLaunch.tokenHash]
            );
          }
          await db.createAuditLog({
            study_id: id,
            action_type: 'edit',
            old_values: JSON.stringify({ status: existing.status, report_stage: existing.report_stage || 'none' }),
            new_values: JSON.stringify({ status: 'in_progress', report_stage: reportStage, word_addin: true, renderer: merged.renderer }),
            reason: `word_addin_${reportStage}`,
            changed_by: req.user.id
          }, tx);
        }

        const updatedStudy = await tx.get(
          `SELECT s.*, p.patient_code, p.full_name, p.age, p.gender, p.phone, p.referring_doctor,
                  doc.full_name AS assigned_doctor_name, doc.username AS assigned_doctor_username
           FROM studies s
           INNER JOIN patients p ON p.id = s.patient_id
           LEFT JOIN users doc ON doc.id = s.assigned_doctor_id
           WHERE s.id = ?`,
          [id]
        );
        return { study: updatedStudy, renderer: merged.renderer };
      });

      const enriched = attachStudyFolderMeta(result.study);
      let whatsappOutboxResult;
      const whatsAppOutbox = typeof whatsAppOutboxGetter === 'function' ? whatsAppOutboxGetter() : null;
      if (rawAction === 'final' && req.body?.auto_queue_whatsapp === true && whatsAppOutbox) {
        try {
          const queued = await whatsAppOutbox.enqueueApprovedStudyPdf({
            studyId: enriched.id,
            userId: req.user.id,
            recipient: 'patient'
          });
          whatsappOutboxResult = { queued: true, ...queued };
        } catch (waErr) {
          whatsappOutboxResult = { queued: false, error: waErr.message };
        }
      }

      if (rawAction === 'final') {
        broadcastEvent('study:report_completed', {
          study_id: enriched.id,
          accession_number: enriched.accession_number,
          full_name: enriched.full_name,
          modality: enriched.modality,
          study_name: enriched.study_name,
          report_stage: 'final',
          final_pdf_url: enriched.final_pdf_url,
          source: 'word_addin'
        });
        broadcastEvent('study:approved_pdf_ready', {
          study_id: enriched.id,
          revision: enriched.approved_pdf_revision
        });
      } else {
        broadcastEvent('study:updated', {
          study_id: enriched.id,
          status: enriched.status,
          report_stage: reportStage,
          accession_number: enriched.accession_number,
          full_name: enriched.full_name,
          modality: enriched.modality,
          study_name: enriched.study_name,
          source: 'word_addin'
        });
      }

      const origin = resolveRequestServerOrigin(req);
      const links = buildPrintLinks(id, req.wordLaunch?.rawToken || '', origin);
      const messages = {
        draft: 'تم حفظ المسودة (Draft) وتحديث السيرفر فوراً.',
        partial: 'تم حفظ التقرير المبدئي (Partial) وإتاحته للمراجعة.',
        final: 'تم اعتماد التقرير نهائياً (Final) وتوليد ملف PDF الموقّع.'
      };

      res.json({
        study: { ...enriched, report_stage: reportStage },
        report_stage: reportStage,
        renderer: result.renderer,
        ...(whatsappOutboxResult ? { whatsapp_outbox: whatsappOutboxResult } : {}),
        ...links,
        message: messages[rawAction]
      });
    } catch (err) {
      if (written) fs.rmSync(written, { force: true });
      await logRejectedTransition(req.user, err);
      financeFail(res, err, 'تعذر حفظ حالة التقرير من شريط Word الجانبي.');
    }
  });

  // Stream authoritative server PDF (Final comprehensive PDF or current Draft/Partial PDF) for instant printing
  router.get('/studies/:id/print-pdf', authenticateWordAddinRead, async (req, res) => {
    try {
      const id = parsePositiveId(req.params.id);
      if (!id) return res.status(400).json({ error: 'معرّف الفحص غير صالح.' });
      const study = await reportStudy(db, id);
      if (!study) return res.status(404).json({ error: 'الفحص غير موجود.' });
      assertReportAuthor(study, req.user);

      if (study.status === 'completed') {
        const finalFile = getComprehensivePdfPath(study);
        if (!finalFile || !fs.existsSync(finalFile)) {
          return res.status(404).json({ error: 'ملف PDF النهائي غير متاح بعد.' });
        }
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `inline; filename="Final_Report_${id}.pdf"`);
        return res.sendFile(finalFile);
      }

      const draftFile = getDraftPdfPath(study);
      if (draftFile && fs.existsSync(draftFile)) {
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `inline; filename="Draft_Report_${id}.pdf"`);
        return res.sendFile(draftFile);
      }

      const safeHtml = sanitizeHtml(study.report_text || '<p>Draft Report</p>');
      const merged = await renderUnifiedReport(study, safeHtml, 'DRAFT PREVIEW');
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `inline; filename="Preview_Report_${id}.pdf"`);
      return res.send(merged.bytes);
    } catch (err) {
      financeFail(res, err, 'تعذر فتح ملف PDF للطباعة.');
    }
  });

  // Clean one-click print window for Word Add-in Print button (works without browser session cookies)
  router.get('/studies/:id/print-view', authenticateWordAddinRead, async (req, res) => {
    const id = parsePositiveId(req.params.id);
    if (!id) return res.status(400).send('Invalid study ID');
    const study = await db.get(
      `SELECT s.id, s.accession_number, s.study_name, s.status, s.report_stage, p.full_name
       FROM studies s INNER JOIN patients p ON p.id = s.patient_id WHERE s.id = ?`,
      [id]
    );
    if (!study) return res.status(404).send('Study not found');
    const rawToken = req.wordLaunch?.rawToken || '';
    const pdfSrc = `/api/word-addin/studies/${id}/print-pdf${rawToken ? `?token=${encodeURIComponent(rawToken)}` : ''}`;
    const badge = study.status === 'completed' ? 'تقرير نهائي معتمد (Final PDF)' : 'معاينة مسودة / مبدئي';

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.send(`<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
  <meta charset="utf-8">
  <title>طباعة التقرير — ${escapeHtmlText(study.full_name)}</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; font-family: system-ui, -apple-system, sans-serif; }
    body { background: #0f172a; color: #f8fafc; height: 100vh; display: flex; flex-direction: column; }
    header { padding: 10px 16px; background: #1e293b; border-bottom: 1px solid #334155; display: flex; align-items: center; justify-content: space-between; gap: 12px; }
    .meta { display: flex; align-items: center; gap: 10px; font-size: 13px; }
    .badge { background: #0f766e; color: #fff; padding: 3px 10px; border-radius: 999px; font-size: 11px; font-weight: 700; }
    .btn { background: #0ea5e9; color: #fff; border: none; padding: 7px 16px; border-radius: 8px; font-weight: 700; cursor: pointer; font-size: 13px; }
    .btn:hover { background: #0284c7; }
    iframe { flex: 1; width: 100%; border: none; background: #334155; }
    @media print { header { display: none; } }
  </style>
</head>
<body>
  <header>
    <div class="meta">
      <span class="badge">${escapeHtmlText(badge)}</span>
      <strong>${escapeHtmlText(study.full_name)}</strong>
      <span>· ${escapeHtmlText(study.study_name || '')} (${escapeHtmlText(study.accession_number || '')})</span>
    </div>
    <button class="btn" id="printNowBtn" type="button">طباعة فورية (Print)</button>
  </header>
  <iframe id="pdfFrame" src="${escapeHtmlText(pdfSrc)}" title="Report PDF"></iframe>
  <script>
    (function () {
      var frame = document.getElementById('pdfFrame');
      var btn = document.getElementById('printNowBtn');
      function triggerPrint() {
        try {
          if (frame && frame.contentWindow) {
            frame.contentWindow.focus();
            frame.contentWindow.print();
            return;
          }
        } catch (_e) {}
        window.print();
      }
      btn.addEventListener('click', triggerPrint);
      frame.addEventListener('load', function () {
        setTimeout(triggerPrint, 350);
      });
    })();
  </script>
</body>
</html>`);
  });

  // Study-scoped real-time SSE stream for the Word Add-in Case Card
  router.get('/studies/:id/events', authenticateWordAddinRead, async (req, res) => {
    const id = parsePositiveId(req.params.id);
    if (!id) return res.status(400).json({ error: 'معرّف الفحص غير صالح.' });

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    if (typeof res.flushHeaders === 'function') res.flushHeaders();

    res.write(`event: connected\ndata: ${JSON.stringify({ study_id: id, timestamp: Date.now() })}\n\n`);

    const unsubscribe = typeof subscribeEvents === 'function'
      ? subscribeEvents((eventName, payload) => {
        if (!payload || Number(payload.study_id) !== id) return;
        try {
          res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
        } catch (_err) { /* socket closed */ }
      })
      : () => {};

    const pingTimer = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch (_err) {
        clearInterval(pingTimer);
        unsubscribe();
      }
    }, 20000);
    pingTimer.unref();

    req.on('close', () => {
      clearInterval(pingTimer);
      unsubscribe();
    });
  });

  return router;
}

module.exports = { createWordAddinRouter, plainTextToHtml, extractSmartSummary };
