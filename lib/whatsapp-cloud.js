'use strict';
// No browser automation, public report links or credentials in the client.
// Upload the private approved PDF, then send ONE document+caption (or template).
const crypto = require('node:crypto');
const fs = require('node:fs');
const express = require('express');
const { parsePositiveId } = require('./validation');
const fail = (status, message) => Object.assign(new Error(message), { status });
const hash = value => crypto.createHash('sha256').update(value).digest('hex');

function configuration(env = process.env) {
  const token = env.RIS_WA_ACCESS_TOKEN || '';
  const phoneId = env.RIS_WA_PHONE_NUMBER_ID || '';
  const version = env.RIS_WA_API_VERSION || 'v23.0';
  const template = env.RIS_WA_TEMPLATE_NAME || '';
  const language = env.RIS_WA_TEMPLATE_LANGUAGE || 'ar';
  return { token, phoneId, version, template, language,
    enabled: Boolean(token && /^\d+$/.test(phoneId) && /^v\d+\.\d+$/.test(version) && (!template || /^[a-z0-9_]+$/.test(template))),
    appSecret: env.RIS_WA_APP_SECRET || '', verifyToken: env.RIS_WA_VERIFY_TOKEN || '' };
}
function createProvider(config, request = globalThis.fetch) {
  const root = `https://graph.facebook.com/${config.version}/${config.phoneId}`;
  return async ({ bytes, filename, phone, message, windowConfirmed, onSending }) => {
    if (!config.enabled) throw fail(503, 'الإرسال الرسمي غير مهيأ على السيرفر.');
    if (!config.template && !windowConfirmed) throw fail(400, 'أكد وجود محادثة بدأها المستلم خلال آخر 24 ساعة، أو استخدم قالباً معتمداً.');
    async function call(endpoint, body, json = false) {
      const response = await request(`${root}/${endpoint}`, { method: 'POST',
        headers: { authorization: `Bearer ${config.token}`, ...(json ? { 'content-type': 'application/json' } : {}) },
        body: json ? JSON.stringify(body) : body, signal: AbortSignal.timeout(30000), redirect: 'error' });
      // Never expose the provider response: it may contain access/request details.
      if (!response.ok) throw fail(502, 'رفض مزود واتساب الطلب. تحقق من صلاحيات الرقم والقالب ونافذة المحادثة.');
      return response.json();
    }
    const form = new FormData();
    form.set('messaging_product', 'whatsapp');
    form.set('file', new Blob([bytes], { type: 'application/pdf' }), filename);
    const media = await call('media', form);
    if (!/^\d+$/.test(media.id || '')) throw fail(502, 'لم يؤكد واتساب رفع الملف.');
    const document = { id: media.id, filename };
    const payload = config.template ? {
      messaging_product: 'whatsapp', to: phone, type: 'template',
      template: { name: config.template, language: { code: config.language }, components: [
        { type: 'header', parameters: [{ type: 'document', document }] },
        { type: 'body', parameters: [{ type: 'text', text: message.replace(/\s+/g, ' ').trim() }] }
      ] }
    } : { messaging_product: 'whatsapp', to: phone, type: 'document', document: { ...document, caption: message } };
    onSending();
    const result = await call('messages', payload, true);
    if (!result.messages?.[0]?.id) throw new Error('Missing provider receipt');
    return result.messages[0].id;
  };
}

function registerWebhook(app, db, config = configuration()) {
  app.get('/integrations/whatsapp', (req, res) => {
    if (!config.verifyToken || req.query['hub.mode'] !== 'subscribe' || req.query['hub.verify_token'] !== config.verifyToken) return res.sendStatus(403);
    res.type('text').send(String(req.query['hub.challenge'] || '').slice(0, 200));
  });
  // Register before express.json: verify the exact original bytes, outside CSRF routes.
  app.post('/integrations/whatsapp', express.raw({ type: 'application/json', limit: '256kb' }), async (req, res) => {
    if (!config.appSecret || !Buffer.isBuffer(req.body)) return res.sendStatus(403);
    const supplied = String(req.get('x-hub-signature-256') || '');
    const expected = 'sha256=' + crypto.createHmac('sha256', config.appSecret).update(req.body).digest('hex');
    if (!/^sha256=[a-f0-9]{64}$/.test(supplied) || !crypto.timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))) return res.sendStatus(403);
    try {
      const payload = JSON.parse(req.body.toString('utf8'));
      for (const entry of payload.entry || []) for (const change of entry.changes || []) {
        if (change.value?.metadata?.phone_number_id !== config.phoneId) continue;
        for (const item of change.value?.statuses || []) {
          if (!['sent', 'delivered', 'read', 'failed'].includes(item.status) || typeof item.id !== 'string') continue;
          // Out-of-order webhooks cannot downgrade delivered/read to sent/failed.
          const allowed = item.status === 'read' ? ['sending', 'unknown', 'accepted', 'sent', 'delivered', 'failed']
            : item.status === 'delivered' ? ['sending', 'unknown', 'accepted', 'sent', 'failed']
              : item.status === 'failed' ? ['sending', 'unknown', 'accepted', 'sent'] : ['sending', 'unknown', 'accepted'];
          await db.run(`INSERT INTO whatsapp_receipts(provider_id,status) VALUES(?,?)
            ON CONFLICT(provider_id) DO UPDATE SET status=excluded.status,updated_at=CURRENT_TIMESTAMP
            WHERE whatsapp_receipts.status IN (${allowed.map(() => '?').join(',')})`, [item.id, item.status, ...allowed]);
          await db.run(`UPDATE whatsapp_dispatches SET status=?,updated_at=CURRENT_TIMESTAMP WHERE provider_id=? AND status IN (${allowed.map(() => '?').join(',')})`, [item.status, item.id, ...allowed]);
        }
      }
      res.sendStatus(200);
    } catch (_) { res.sendStatus(500); }
  });
}

function registerRoutes(app, { db, requireRoles, lock, reportStudy, assertAuthor, getPdf, financeFail, broadcastEvent,
  recordPermissions, resolveUserRecordPermissions, config = configuration(), provider = createProvider(config) }) {
  const guard = requireRoles('reception', 'admin', 'doctor');
  app.get('/api/whatsapp-cloud/status', guard, (_req, res) => res.json({ configured: config.enabled,
    mode: config.template ? 'template' : 'session', receipt_tracking: Boolean(config.appSecret && config.verifyToken) }));
  app.get('/api/studies/:id/whatsapp-dispatches', guard, async (req, res) => {
    try {
      const study = await reportStudy(db, parsePositiveId(req.params.id));
      if (!study) throw fail(404, 'الفحص غير موجود.');
      await assertAuthor(study, req.user);
      res.json(await db.all(`SELECT id,recipient,phone,revision,status,created_at,updated_at FROM whatsapp_dispatches WHERE study_id=? ORDER BY created_at DESC LIMIT 100`, [study.id]));
    } catch (error) { financeFail(res, error, 'تعذر تحميل سجل واتساب.'); }
  });
  app.post('/api/studies/:id/whatsapp-dispatches', guard, lock, async (req, res) => {
    let reserved = false, attemptedSend = false, dispatchId;
    try {
      if (!config.enabled) throw fail(503, 'الإرسال الرسمي يحتاج تهيئة WhatsApp Business على السيرفر.');
      const { phone, recipient, revision, consent, message, request_id: id, window_confirmed: windowConfirmed } = req.body || {};
      dispatchId = id;
      if (!/^[a-f0-9-]{36}$/.test(id || '') || !/^[1-9]\d{7,14}$/.test(phone || '') || !['patient', 'doctor', 'custom'].includes(recipient) || consent !== true || typeof message !== 'string' || !message.trim() || message.length > 1024) throw fail(400, 'تحقق من الرقم والرسالة وموافقة المستلم.');
      if (!config.template && windowConfirmed !== true) throw fail(400, 'أكد نافذة المحادثة النشطة أو هيئ قالباً معتمداً.');
      const study = await reportStudy(db, parsePositiveId(req.params.id));
      if (!study) throw fail(404, 'الفحص غير موجود.');
      await assertAuthor(study, req.user);
      // Sending a patient document through the official provider is the
      // "share documents" capability. Checked BEFORE a dispatch row is
      // reserved or media is uploaded — an unauthorized attempt must not reach
      // the provider at all, and must not consume the caller's rate limit.
      if (recordPermissions && resolveUserRecordPermissions) {
        const effective = await resolveUserRecordPermissions(req.user);
        if (!recordPermissions.hasPermission(effective, 'share_documents')) {
          throw fail(403, 'ليس لديك صلاحية مشاركة مستندات المرضى.');
        }
      }
      const file = getPdf(study);
      if (!file || revision !== study.approved_pdf_revision || !fs.existsSync(file)) throw fail(409, 'النسخة المعتمدة غير جاهزة أو تغيرت؛ أعد تحميل الحالة.');
      const fingerprint = hash(JSON.stringify([study.id, req.user.id, phone, recipient, revision, message, windowConfirmed === true]));
      const reservation = await db.withTransaction(async tx => {
        const existing = await tx.get('SELECT * FROM whatsapp_dispatches WHERE id=?', [id]);
        if (existing) {
          if (existing.request_hash !== fingerprint) throw fail(409, 'معرّف الإرسال مستخدم لطلب مختلف.');
          return { existing };
        }
        const recent = await tx.get(`SELECT id FROM whatsapp_dispatches WHERE study_id=? AND phone=? AND revision=? AND status NOT IN ('failed','rejected') AND created_at > datetime('now','-2 minutes')`, [study.id, phone, revision]);
        if (recent) throw fail(409, 'يوجد إرسال حديث لنفس النسخة والرقم؛ راجع السجل قبل تكراره.');
        const count = await tx.get(`SELECT COUNT(*) AS total FROM whatsapp_dispatches WHERE user_id=? AND created_at > datetime('now','-1 minute')`, [req.user.id]);
        if (count.total >= 10) throw fail(429, 'طلبات كثيرة؛ انتظر دقيقة قبل الإرسال.');
        await tx.run(`INSERT INTO whatsapp_dispatches(id,study_id,user_id,recipient,phone,revision,request_hash) VALUES(?,?,?,?,?,?,?)`, [id, study.id, req.user.id, recipient, phone, revision, fingerprint]);
        await db.createAuditLog({ study_id: study.id, action_type: 'edit', old_values: '{}', new_values: JSON.stringify({ dispatch_id:id, recipient, phone, revision, consent:true }), reason:'whatsapp_cloud_requested', changed_by:req.user.id }, tx);
        return {};
      });
      if (reservation.existing) return res.json({ id, status: reservation.existing.status, duplicate: true });
      reserved = true;
      const bytes = fs.readFileSync(file);
      if (bytes.length > 50 * 1024 * 1024) throw fail(400, 'الملف أكبر من حد الإرسال الآمن (50 ميجابايت).');
      const providerId = await provider({ bytes, filename: `report-${study.patient_code}-${study.id}.pdf`, phone, message:message.trim(), windowConfirmed,
        onSending: () => { attemptedSend = true; } });
      await db.run(`UPDATE whatsapp_dispatches SET provider_id=?,status='accepted',updated_at=CURRENT_TIMESTAMP WHERE id=?`, [providerId, id]);
      // A webhook can beat the HTTP acknowledgement; reconcile its durable receipt.
      const receipt = await db.get('SELECT status FROM whatsapp_receipts WHERE provider_id=?', [providerId]);
      if (receipt) await db.run('UPDATE whatsapp_dispatches SET status=?,updated_at=CURRENT_TIMESTAMP WHERE id=?', [receipt.status, id]);
      broadcastEvent('study:updated', { study_id:study.id, status:'completed' });
      res.status(201).json({ id, status:receipt?.status || 'accepted', message:'قبِل واتساب الملف والرسالة في طلب واحد؛ لا يعني ذلك تأكيد التسليم.' });
    } catch (error) {
      if (reserved) {
        // Lost acknowledgements MUST NOT trigger an automatic duplicate medical message.
        const status = attemptedSend ? (error.status === 502 ? 'rejected' : 'unknown') : 'failed';
        await db.run('UPDATE whatsapp_dispatches SET status=?,updated_at=CURRENT_TIMESTAMP WHERE id=?', [status, dispatchId]).catch(() => {});
        if (status === 'unknown') return res.status(502).json({ error:'لم نستطع تأكيد نتيجة الإرسال. تحقق من سجل واتساب قبل أي إعادة إرسال.', dispatch_id:dispatchId, status });
      }
      financeFail(res, error, 'تعذر الإرسال الرسمي. راجع السجل قبل إعادة المحاولة.');
    }
  });
}
module.exports = { configuration, createProvider, registerWebhook, registerRoutes };
