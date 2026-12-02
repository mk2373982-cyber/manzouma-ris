'use strict';
// GET /api/dicom/worklist-export — DICOM MWL JSON or HL7 v2.5 ORM^O01 for the
// modality consoles. Formatting lives in lib/worklist-format.js.
const { buildDicomAndHl7Item } = require('../lib/worklist-format');
const { parsePositiveId, getTodayDateString } = require('../lib/validation');

module.exports = function registerWorklistRoutes(app, { db, requireRoles, allowedStatuses }) {
  app.get('/api/dicom/worklist-export', requireRoles('reception', 'admin'), async (req, res) => {
    try {
      const format = req.query.format === 'hl7' ? 'hl7' : 'json';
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

      const items = rows.map(buildDicomAndHl7Item);
      const stamp = getTodayDateString();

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
};
