'use strict';
// GET /api/dicom/worklist-export — DICOM MWL JSON, Orthanc MWL Tags, or HL7 v2.5 ORM^O01
// POST /api/studies/:id/worklist-push — Push/re-push MWL item to Orthanc PACS
const { buildDicomAndHl7Item, buildOrthancWorklistTags, studyInstanceUidFor } = require('../lib/worklist-format');
const { parsePositiveId, getTodayDateString } = require('../lib/validation');

module.exports = function registerWorklistRoutes(app, {
  db,
  requireRoles,
  allowedStatuses,
  pacsService = null,
  broadcastEvent = null
}) {
  app.get('/api/dicom/worklist-export', requireRoles('reception', 'admin'), async (req, res) => {
    try {
      const format = req.query.format === 'hl7' ? 'hl7' : req.query.format === 'orthanc' ? 'orthanc' : 'json';
      const download = req.query.download === '1' || req.query.download === 'true';
      const studyId = req.query.study_id ? parsePositiveId(req.query.study_id) : null;

      let rows;
      if (studyId) {
        rows = await db.all(
          `SELECT s.*, p.patient_code, p.full_name, p.age, p.gender, p.phone, p.referring_doctor
           FROM studies s INNER JOIN patients p ON p.id = s.patient_id
           WHERE s.id = ?`,
          [studyId]
        );
        if (rows.length === 0) {
          return res.status(404).json({ error: 'الفحص المطلوب غير موجود.' });
        }
      } else {
        const statusFilter = allowedStatuses.includes(req.query.status) ? req.query.status : null;
        if (statusFilter) {
          rows = await db.all(
            `SELECT s.*, p.patient_code, p.full_name, p.age, p.gender, p.phone, p.referring_doctor
             FROM studies s INNER JOIN patients p ON p.id = s.patient_id
             WHERE s.status = ?
             ORDER BY s.id DESC LIMIT 200`,
            [statusFilter]
          );
        } else {
          rows = await db.all(
            `SELECT s.*, p.patient_code, p.full_name, p.age, p.gender, p.phone, p.referring_doctor
             FROM studies s INNER JOIN patients p ON p.id = s.patient_id
             WHERE s.status IN ('waiting', 'in_progress')
             ORDER BY s.id DESC LIMIT 200`
          );
        }
      }

      const stamp = getTodayDateString();

      if (format === 'orthanc') {
        const settings = typeof db.getCenterSettings === 'function' ? await db.getCenterSettings() : {};
        const orthancItems = rows.map((row) => ({
          study_id: row.id,
          accession_number: row.accession_number,
          ...buildOrthancWorklistTags(row, settings)
        }));
        return res.json({
          standard: 'ORTHANC-MWL-TAGS',
          generated_at: new Date().toISOString(),
          station_count: orthancItems.length,
          worklist: orthancItems
        });
      }

      const items = rows.map(buildDicomAndHl7Item);

      if (format === 'hl7') {
        const hl7Payload = items.map((i) => i.hl7_orm_o01).join('\r\n\r\n');
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        if (download) {
          res.setHeader('Content-Disposition', `attachment; filename="worklist-${stamp}.hl7"`);
        }
        return res.send(hl7Payload || '# No scheduled studies in worklist');
      }

      const payload = {
        standard: 'DICOM-MWL-JSON + HL7v2.5-ORM',
        generated_at: new Date().toISOString(),
        station_count: items.length,
        worklist: items
      };

      if (download) {
        const suffix = studyId ? `study-${studyId}` : stamp;
        res.setHeader('Content-Disposition', `attachment; filename="dicom-worklist-${suffix}.json"`);
      }
      res.json(payload);
    } catch (err) {
      console.error('GET /api/dicom/worklist-export error:', err);
      res.status(500).json({ error: 'تعذر تصدير قائمة عمل الأجهزة (DICOM Worklist).' });
    }
  });

  if (pacsService) {
    app.get('/api/pacs/config', requireRoles('reception', 'admin', 'doctor'), (_req, res) => {
      const cfg = pacsService.getConfig();
      res.json({
        configured: cfg.configured,
        orthanc_configured: Boolean(cfg.orthancUrl || cfg.mwlDir),
        viewer_type: cfg.viewerType
      });
    });

    app.post('/api/studies/:id/worklist-push', requireRoles('reception', 'admin', 'doctor'), async (req, res) => {
      try {
        const id = parsePositiveId(req.params.id);
        if (!id) return res.status(400).json({ error: 'معرّف الفحص غير صالح.' });
        const study = await db.get(
          `SELECT s.*, p.patient_code, p.full_name, p.age, p.gender, p.phone, p.referring_doctor
           FROM studies s INNER JOIN patients p ON p.id = s.patient_id
           WHERE s.id = ?`,
          [id]
        );
        if (!study) return res.status(404).json({ error: 'الفحص غير موجود.' });
        const settings = typeof db.getCenterSettings === 'function' ? await db.getCenterSettings() : {};
        const uid = studyInstanceUidFor(study);
        const result = await pacsService.pushModalityWorklist({ ...study, study_instance_uid: uid }, settings);
        if (result.pushed) {
          await db.run(
            `UPDATE studies
             SET study_instance_uid = COALESCE(study_instance_uid, ?),
                 pacs_status = CASE WHEN pacs_status = 'Images Ready' THEN pacs_status ELSE 'mwl_pushed' END,
                 mwl_pushed_at = CURRENT_TIMESTAMP
             WHERE id = ?`,
            [result.studyInstanceUid, id]
          );
          if (typeof broadcastEvent === 'function') {
            broadcastEvent('study:updated', { study_id: id, pacs_status: 'mwl_pushed' });
          }
        }
        res.json({
          ok: result.pushed,
          ...result
        });
      } catch (err) {
        console.error('POST /api/studies/:id/worklist-push error:', err);
        res.status(502).json({ error: `تعذر إرسال بيانات الفحص إلى قائمة عمل PACS (MWL): ${err.message}` });
      }
    });
  }
};
