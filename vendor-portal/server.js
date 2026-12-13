'use strict';

const crypto = require('crypto');
const express = require('express');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const licensing = require('../lib/licensing');

const DEFAULT_STUDIO_PORT = Number(process.env.MK_LICENSE_PORT) || 4120;
const DEFAULT_CUSTOMERS_PATH = path.join(__dirname, 'customers.json');
const DEFAULT_KEYS_DIR = path.join(__dirname, 'keys');
const PUBLIC_ASSETS_DIR = path.resolve(__dirname, '..', 'public');

const EGYPT_GOVERNORATES = Object.freeze([
  'القاهرة', 'الجيزة', 'الإسكندرية', 'الدقهلية', 'الشرقية', 'المنوفية',
  'القليوبية', 'البحيرة', 'الغربية', 'بور سعيد', 'دمياط', 'الإسماعيلية',
  'السويس', 'كفر الشيخ', 'الفيوم', 'بني سويف', 'المنيا', 'أسيوط',
  'سوهاج', 'قنا', 'الأقصر', 'أسوان', 'البحر الأحمر', 'الوادي الجديد',
  'مطروح', 'شمال سيناء', 'جنوب سيناء'
]);

const PLAN_PRESETS = Object.freeze({
  '14d': { code: '14d', label_ar: 'تجريبي (14 يوم)', duration_days: 14 },
  '30d': { code: '30d', label_ar: 'اشتراك شهري (30 يوم)', duration_days: 30 },
  '90d': { code: '90d', label_ar: 'اشتراك ربع سنوي (90 يوم)', duration_days: 90 },
  '365d': { code: '365d', label_ar: 'اشتراك سنوي (365 يوم)', duration_days: 365 },
  lifetime: { code: 'lifetime', label_ar: 'ترخيص مدى الحياة (Lifetime)', duration_days: null }
});

const CUSTOM_PLAN_DAYS_MIN = 1;
const CUSTOM_PLAN_DAYS_MAX = 3650;

function normalizeEgyptWhatsAppPhone(rawPhone) {
  const digits = String(rawPhone || '').replace(/\D+/g, '');
  if (!digits) return '';
  if (digits.startsWith('0020')) return digits.slice(2);
  if (digits.startsWith('20') && digits.length >= 12) return digits;
  if (digits.startsWith('01') && digits.length === 11) return `2${digits}`;
  return digits;
}

function evaluateRenewalRadar(customer, nowMs = Date.now()) {
  const expiresAt = String((customer && customer.expires_at) || 'lifetime').trim();
  if (!expiresAt || expiresAt.toLowerCase() === 'lifetime') {
    return {
      radar_status: 'lifetime',
      radar_label_ar: 'مدى الحياة',
      badge_color: 'emerald',
      days_remaining: null,
      needs_attention: false
    };
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(expiresAt);
  const expMs = match
    ? Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 23, 59, 59, 999)
    : Date.parse(expiresAt);

  if (!Number.isFinite(expMs)) {
    return {
      radar_status: 'unknown',
      radar_label_ar: 'غير محدد',
      badge_color: 'slate',
      days_remaining: null,
      needs_attention: false
    };
  }

  const diffDays = Math.ceil((expMs - nowMs) / 86400000);
  if (diffDays < 0) {
    const overdue = Math.abs(diffDays);
    return {
      radar_status: 'expired',
      radar_label_ar: `منتهي منذ ${overdue} يوم`,
      badge_color: 'rose',
      days_remaining: diffDays,
      overdue_days: overdue,
      needs_attention: true
    };
  }
  if (diffDays <= licensing.RENEWAL_WARNING_DAYS) {
    return {
      radar_status: 'expiring_soon',
      radar_label_ar: diffDays === 0 ? 'ينتهي اليوم!' : `ينتهي خلال ${diffDays} يوم`,
      badge_color: 'amber',
      days_remaining: diffDays,
      needs_attention: true
    };
  }
  return {
    radar_status: 'active',
    radar_label_ar: `نشط (${diffDays} يوم متبقٍ)`,
    badge_color: 'teal',
    days_remaining: diffDays,
    needs_attention: false
  };
}

// Keep legacy customer rows without a recorded mode readable as radiology.
// Explicit choices at issue/renewal endpoints are validated separately and
// never fall back to another facility type.
function resolveModeKey(rawMode) {
  return licensing.normalizeFacilityMode(rawMode) || 'radiology';
}

function invalidFacilityModeResponse(res) {
  return res.status(400).json({
    error: `نوع المنشأة غير صالح. الأنماط المدعومة: ${licensing.ALLOWED_FACILITY_MODES.join(', ')}.`,
    code: 'INVALID_FACILITY_MODE'
  });
}

function canonicalPublicKeyDer(publicKeyPem) {
  try {
    return crypto.createPublicKey(String(publicKeyPem || '').replace(/\\n/g, '\n')).export({ type: 'spki', format: 'der' });
  } catch (_) {
    return null;
  }
}

function publicKeysMatch(leftPem, rightPem) {
  const left = canonicalPublicKeyDer(leftPem);
  const right = canonicalPublicKeyDer(rightPem);
  return Boolean(left && right && left.equals(right));
}

function getClientEmbeddedPublicKeyPem(overridePem = null) {
  return String(overridePem || process.env.RIS_LICENSE_PUBLIC_KEY_PEM || licensing.DEFAULT_PUBLIC_KEY_PEM || '').trim();
}

function buildWhatsAppRenewalPayload({ customer, licenseKey, actionLabelAr = 'تفعيل' }) {
  const modeKey = resolveModeKey(customer.facility_mode);
  const modeDef = licensing.FACILITY_MODE_META[modeKey] || licensing.FACILITY_MODE_META.radiology;
  const validityText = customer.expires_at === 'lifetime'
    ? 'مدى الحياة (Lifetime)'
    : `حتى تاريخ ${customer.expires_at}`;
  const greetingName = customer.doctor_name ? `أهلاً بحضرتك ${customer.doctor_name}` : 'أهلاً بحضرتك';
  const lines = [
    `${greetingName}،`,
    `تم إصدار مفتاح ${actionLabelAr} منظومة *MedCore* بنجاح:`,
    `• المنشأة: ${customer.facility_name}`,
    `• التخصص: ${modeDef.label_ar}`,
    `• بصمة الجهاز: ${customer.hardware_id}`,
    `• الصلاحية: ${validityText}`,
    '',
    'انسخ مفتاح التفعيل التالي والصقه في شاشة (الإدارة -> ترخيص النظام):',
    licenseKey,
    '',
    'مع خالص التحية — دعم MedCore (Powered by MK)'
  ];
  const messageText = lines.join('\n');
  const intlPhone = normalizeEgyptWhatsAppPhone(customer.whatsapp_phone);
  const whatsappUrl = intlPhone
    ? `https://wa.me/${intlPhone}?text=${encodeURIComponent(messageText)}`
    : `https://wa.me/?text=${encodeURIComponent(messageText)}`;
  return {
    whatsapp_text: messageText,
    whatsapp_url: whatsappUrl,
    whatsapp_phone_intl: intlPhone
  };
}

function loadCustomers(filePath = DEFAULT_CUSTOMERS_PATH) {
  try {
    if (!fs.existsSync(filePath)) return [];
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (_) {
    return [];
  }
}

function saveCustomers(customers, filePath = DEFAULT_CUSTOMERS_PATH) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(customers, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function resolveOrInitVendorKeyPair({ privateKeyPem = null, keysDir = DEFAULT_KEYS_DIR, clientPublicKeyPem = null } = {}) {
  const clientPubPem = getClientEmbeddedPublicKeyPem(clientPublicKeyPem);
  if (privateKeyPem) {
    const privObj = crypto.createPrivateKey(privateKeyPem);
    const pubPem = crypto.createPublicKey(privObj).export({ type: 'spki', format: 'pem' });
    return {
      privateKeyPem,
      publicKeyPem: pubPem,
      source: 'options',
      matchesClientPublicKey: publicKeysMatch(pubPem, clientPubPem)
    };
  }

  const envPem = String(process.env.RIS_LICENSE_PRIVATE_KEY_PEM || '').trim();
  if (envPem) {
    const normalized = envPem.replace(/\\n/g, '\n');
    const privObj = crypto.createPrivateKey(normalized);
    const pubPem = crypto.createPublicKey(privObj).export({ type: 'spki', format: 'pem' });
    return {
      privateKeyPem: normalized,
      publicKeyPem: pubPem,
      source: 'env',
      matchesClientPublicKey: publicKeysMatch(pubPem, clientPubPem)
    };
  }

  const envKeyPath = String(process.env.RIS_LICENSE_PRIVATE_KEY_PATH || '').trim();
  if (envKeyPath && fs.existsSync(envKeyPath)) {
    const filePem = fs.readFileSync(envKeyPath, 'utf8');
    const privObj = crypto.createPrivateKey(filePem);
    const pubPem = crypto.createPublicKey(privObj).export({ type: 'spki', format: 'pem' });
    return {
      privateKeyPem: filePem,
      publicKeyPem: pubPem,
      source: envKeyPath,
      matchesClientPublicKey: publicKeysMatch(pubPem, clientPubPem)
    };
  }

  fs.mkdirSync(keysDir, { recursive: true });
  const privFile = path.join(keysDir, 'ed25519-private.pem');
  const pubFile = path.join(keysDir, 'ed25519-public.pem');

  if (!fs.existsSync(privFile)) {
    const generated = crypto.generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    });
    fs.writeFileSync(privFile, generated.privateKey, { encoding: 'utf8', mode: 0o600 });
    fs.writeFileSync(pubFile, generated.publicKey, { encoding: 'utf8', mode: 0o644 });
  }

  const loadedPriv = fs.readFileSync(privFile, 'utf8');
  const privObj = crypto.createPrivateKey(loadedPriv);
  const pubPem = crypto.createPublicKey(privObj).export({ type: 'spki', format: 'pem' });
  if (!fs.existsSync(pubFile)) {
    fs.writeFileSync(pubFile, pubPem, 'utf8');
  }

  return {
    privateKeyPem: loadedPriv,
    publicKeyPem: pubPem,
    source: privFile,
    matchesClientPublicKey: publicKeysMatch(pubPem, clientPubPem)
  };
}

function createVendorPortalApp(options = {}) {
  const customersPath = options.customersFilePath || DEFAULT_CUSTOMERS_PATH;
  const keysDir = options.keysDir || DEFAULT_KEYS_DIR;
  const getNowMs = typeof options.getNowMs === 'function' ? options.getNowMs : () => Date.now();
  let synchronizedClientPublicKeyPem = null;

  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '512kb' }));

  // Reuse offline fonts & Tailwind CSS from root public/ without external CDN requests
  app.get('/tailwind.css', (_req, res) => res.sendFile(path.join(PUBLIC_ASSETS_DIR, 'tailwind.css')));
  app.get('/fonts.css', (_req, res) => res.sendFile(path.join(PUBLIC_ASSETS_DIR, 'fonts.css')));
  app.use('/fonts', express.static(path.join(PUBLIC_ASSETS_DIR, 'fonts')));
  app.use(express.static(path.join(__dirname, 'public')));

  function getSigningMaterial() {
    return resolveOrInitVendorKeyPair({
      privateKeyPem: options.privateKeyPem || null,
      keysDir,
      clientPublicKeyPem: synchronizedClientPublicKeyPem || options.clientPublicKeyPem || null
    });
  }

  function requireCompatibleSigningKey(res, signing) {
    if (signing.matchesClientPublicKey) return true;
    res.status(503).json({
      error: 'مفتاح التوقيع في لوحة الترخيص لا يطابق المفتاح العام المضمّن في MedCore. أوقف إصدار التراخيص واضبط زوج المفاتيح الصحيح أولاً.',
      code: 'LICENSE_SIGNING_KEY_MISMATCH'
    });
    return false;
  }

  function decorateCustomer(c) {
    const nowMs = getNowMs();
    const radar = evaluateRenewalRadar(c, nowMs);
    const modeKey = resolveModeKey(c.facility_mode);
    const modeDef = licensing.FACILITY_MODE_META[modeKey] || licensing.FACILITY_MODE_META.radiology;
    const wa = c.last_license_key
      ? buildWhatsAppRenewalPayload({ customer: c, licenseKey: c.last_license_key, actionLabelAr: 'تفعيل / تجديد' })
      : null;
    return {
      ...c,
      facility_mode_label_ar: modeDef.label_ar,
      radar,
      whatsapp_url: wa ? wa.whatsapp_url : '',
      whatsapp_text: wa ? wa.whatsapp_text : ''
    };
  }

  function resolvePlanExpiry(planType, customExpiresAt, baseMs, durationDays) {
    const cleanPlan = String(planType || '365d').trim().toLowerCase();
    if (cleanPlan === 'lifetime') {
      return { license_type: 'lifetime', duration_days: null, expires_at: 'lifetime' };
    }
    if (cleanPlan === 'custom_days') {
      // Precise validity: the vendor types the exact number of days (or lifetime).
      const days = Number(durationDays);
      if (!Number.isInteger(days) || days < CUSTOM_PLAN_DAYS_MIN || days > CUSTOM_PLAN_DAYS_MAX) {
        return { error: `عدد أيام الصلاحية المخصص يجب أن يكون رقماً صحيحاً بين ${CUSTOM_PLAN_DAYS_MIN} و ${CUSTOM_PLAN_DAYS_MAX} يوماً.` };
      }
      return { license_type: 'custom_days', duration_days: days, expires_at: licensing.computeExpiresAtFromDays(days, baseMs) };
    }
    if (cleanPlan === 'custom' && customExpiresAt && /^\d{4}-\d{2}-\d{2}$/.test(String(customExpiresAt).trim())) {
      return { license_type: 'custom', duration_days: null, expires_at: String(customExpiresAt).trim() };
    }
    const preset = PLAN_PRESETS[cleanPlan] || PLAN_PRESETS['365d'];
    const expires_at = licensing.computeExpiresAtFromDays(preset.duration_days, baseMs);
    return {
      license_type: preset.code,
      duration_days: preset.duration_days,
      expires_at
    };
  }

  app.get('/api/studio/summary', (_req, res) => {
    const signing = getSigningMaterial();
    const list = loadCustomers(customersPath).map(decorateCustomer);
    const counts = {
      total: list.length,
      active: list.filter((c) => c.radar.radar_status === 'active' || c.radar.radar_status === 'lifetime').length,
      expiring_soon: list.filter((c) => c.radar.radar_status === 'expiring_soon').length,
      expired: list.filter((c) => c.radar.radar_status === 'expired').length,
      lifetime: list.filter((c) => c.radar.radar_status === 'lifetime').length
    };
    res.json({
      ok: true,
      portal: 'MK License Dashboard',
      product: 'MedCore',
      counts,
      keypair: {
        matches_client_public_key: signing.matchesClientPublicKey,
        public_key_pem: signing.publicKeyPem,
        source: path.basename(String(signing.source || 'key'))
      },
      governorates: EGYPT_GOVERNORATES,
      modes: Object.entries(licensing.FACILITY_MODE_META).map(([key, m]) => ({
        key,
        label_ar: m.label_ar,
        badge_ar: m.badge_ar
      })),
      plans: Object.entries(PLAN_PRESETS).map(([key, preset]) => ({ key, ...preset })),
      custom_plan_days: { min: CUSTOM_PLAN_DAYS_MIN, max: CUSTOM_PLAN_DAYS_MAX }
    });
  });

  app.get('/api/customers', (req, res) => {
    const filter = String(req.query.filter || 'all').trim().toLowerCase();
    const q = String(req.query.q || '').trim().toLowerCase();
    let list = loadCustomers(customersPath).map(decorateCustomer);

    if (filter === 'expiring_soon') list = list.filter((c) => c.radar.radar_status === 'expiring_soon');
    else if (filter === 'expired') list = list.filter((c) => c.radar.radar_status === 'expired');
    else if (filter === 'lifetime') list = list.filter((c) => c.radar.radar_status === 'lifetime');
    else if (filter === 'attention') list = list.filter((c) => c.radar.needs_attention);

    if (q) {
      list = list.filter((c) => [
        c.facility_name,
        c.doctor_name,
        c.whatsapp_phone,
        c.governorate,
        c.hardware_id,
        c.facility_mode_label_ar
      ].some((val) => String(val || '').toLowerCase().includes(q)));
    }

    // Priority sort: expired first, then expiring_soon, then most recently updated
    const rank = { expired: 0, expiring_soon: 1, active: 2, lifetime: 3, unknown: 4 };
    list.sort((a, b) => {
      const rDiff = (rank[a.radar.radar_status] ?? 9) - (rank[b.radar.radar_status] ?? 9);
      if (rDiff !== 0) return rDiff;
      return String(b.updated_at || '').localeCompare(String(a.updated_at || ''));
    });

    res.json({ ok: true, customers: list });
  });

  app.post('/api/customers', (req, res) => {
    try {
      const body = req.body || {};
      const facility_name = String(body.facility_name || '').trim();
      const hardware_id = String(body.hardware_id || '').trim().toUpperCase();
      if (!facility_name) return res.status(400).json({ error: 'يرجى إدخال اسم المركز أو المنشأة الطبية.' });
      if (!hardware_id) return res.status(400).json({ error: 'يرجى إدخال بصمة الجهاز (Hardware ID).' });

      const facility_mode = body.facility_mode === undefined
        ? 'radiology'
        : licensing.normalizeFacilityMode(body.facility_mode);
      if (!facility_mode) return invalidFacilityModeResponse(res);
      const nowMs = getNowMs();
      const todayIso = new Date(nowMs).toISOString().slice(0, 10);
      const planInfo = resolvePlanExpiry(body.plan_type || '365d', body.expires_at, nowMs, body.duration_days);
      if (planInfo.error) return res.status(400).json({ error: planInfo.error });
      const signing = getSigningMaterial();
      if (!requireCompatibleSigningKey(res, signing)) return;
      const features = licensing.normalizeLicenseFeatures(body.features);

      const licenseKey = licensing.signLicensePayload(
        {
          hardware_id,
          facility_mode,
          facility_name,
          issued_at: todayIso,
          expires_at: planInfo.expires_at,
          plan_type: planInfo.license_type,
          features
        },
        signing.privateKeyPem
      );

      const customers = loadCustomers(customersPath);
      const nowStamp = new Date(nowMs).toISOString();
      const record = {
        id: `CUST-${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
        facility_name,
        doctor_name: String(body.doctor_name || '').trim(),
        whatsapp_phone: String(body.whatsapp_phone || '').trim(),
        governorate: String(body.governorate || '').trim(),
        hardware_id,
        facility_mode,
        license_type: planInfo.license_type,
        duration_days: planInfo.duration_days,
        issued_at: todayIso,
        expires_at: planInfo.expires_at,
        features: [...features],
        last_license_key: licenseKey,
        notes: String(body.notes || '').trim(),
        created_at: nowStamp,
        updated_at: nowStamp,
        history: [
          {
            action: 'initial_issue',
            facility_mode,
            license_type: planInfo.license_type,
            expires_at: planInfo.expires_at,
            features: [...features],
            issued_at: nowStamp,
            license_key: licenseKey
          }
        ]
      };

      customers.push(record);
      saveCustomers(customers, customersPath);

      const decorated = decorateCustomer(record);
      const wa = buildWhatsAppRenewalPayload({ customer: record, licenseKey, actionLabelAr: 'تفعيل' });

      res.status(201).json({
        ok: true,
        customer: decorated,
        license_key: licenseKey,
        ...wa,
        message: 'تم تسجيل العميل وتوليد مفتاح التفعيل المشفّر بنجاح.'
      });
    } catch (err) {
      res.status(500).json({ error: err.message || 'تعذر تسجيل العميل وتوليد المفتاح.' });
    }
  });

  app.put('/api/customers/:id', (req, res) => {
    const customers = loadCustomers(customersPath);
    const idx = customers.findIndex((c) => c.id === req.params.id);
    if (idx === -1) return res.status(404).json({ error: 'سجل العميل غير موجود.' });

    const body = req.body || {};
    const existing = customers[idx];
    const updated = {
      ...existing,
      facility_name: body.facility_name !== undefined ? String(body.facility_name).trim() || existing.facility_name : existing.facility_name,
      doctor_name: body.doctor_name !== undefined ? String(body.doctor_name).trim() : existing.doctor_name,
      whatsapp_phone: body.whatsapp_phone !== undefined ? String(body.whatsapp_phone).trim() : existing.whatsapp_phone,
      governorate: body.governorate !== undefined ? String(body.governorate).trim() : existing.governorate,
      hardware_id: body.hardware_id !== undefined ? String(body.hardware_id).trim().toUpperCase() || existing.hardware_id : existing.hardware_id,
      notes: body.notes !== undefined ? String(body.notes).trim() : existing.notes,
      updated_at: new Date(getNowMs()).toISOString()
    };
    customers[idx] = updated;
    saveCustomers(customers, customersPath);
    res.json({ ok: true, customer: decorateCustomer(updated), message: 'تم تحديث بيانات العميل.' });
  });

  app.delete('/api/customers/:id', (req, res) => {
    const customers = loadCustomers(customersPath);
    const next = customers.filter((c) => c.id !== req.params.id);
    if (next.length === customers.length) return res.status(404).json({ error: 'سجل العميل غير موجود.' });
    saveCustomers(next, customersPath);
    res.json({ ok: true, message: 'تم حذف سجل العميل.' });
  });

  app.post('/api/customers/:id/issue-key', (req, res) => {
    try {
      const customers = loadCustomers(customersPath);
      const idx = customers.findIndex((c) => c.id === req.params.id);
      if (idx === -1) return res.status(404).json({ error: 'سجل العميل غير موجود.' });

      const current = customers[idx];
      const body = req.body || {};
      const currentMode = resolveModeKey(current.facility_mode);
      const nextMode = body.facility_mode === undefined
        ? currentMode
        : licensing.normalizeFacilityMode(body.facility_mode);
      if (!nextMode) return invalidFacilityModeResponse(res);
      const isModeUpgrade = nextMode !== currentMode;

      const nowMs = getNowMs();
      // If renewing an active subscription that hasn't expired yet, extend from its current expiry date!
      let baseRenewalMs = nowMs;
      if (current.expires_at && current.expires_at !== 'lifetime') {
        const expiryText = String(current.expires_at).trim();
        const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(expiryText);
        const curExpMs = dateOnly
          ? Date.UTC(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3]), 23, 59, 59, 999)
          : Date.parse(expiryText);
        if (Number.isFinite(curExpMs) && curExpMs > nowMs && body.extend_from_current !== false) {
          baseRenewalMs = curExpMs;
        }
      }

      const planInfo = resolvePlanExpiry(body.plan_type || current.license_type || '365d', body.expires_at, baseRenewalMs, body.duration_days);
      if (planInfo.error) return res.status(400).json({ error: planInfo.error });
      const signing = getSigningMaterial();
      if (!requireCompatibleSigningKey(res, signing)) return;
      const todayIso = new Date(nowMs).toISOString().slice(0, 10);
      // Renewals keep the customer's existing paid add-ons unless the body
      // explicitly passes a new features list (add/remove at renewal time).
      const nextFeatures = body.features !== undefined
        ? licensing.normalizeLicenseFeatures(body.features)
        : licensing.normalizeLicenseFeatures(Array.isArray(current.features) ? current.features : []);

      const licenseKey = licensing.signLicensePayload(
        {
          hardware_id: current.hardware_id,
          facility_mode: nextMode,
          facility_name: current.facility_name,
          issued_at: todayIso,
          expires_at: planInfo.expires_at,
          plan_type: planInfo.license_type,
          features: nextFeatures
        },
        signing.privateKeyPem
      );

      const nowStamp = new Date(nowMs).toISOString();
      const actionType = isModeUpgrade ? 'upgrade_niche' : 'renewal';
      const updated = {
        ...current,
        facility_mode: nextMode,
        license_type: planInfo.license_type,
        duration_days: planInfo.duration_days,
        issued_at: todayIso,
        expires_at: planInfo.expires_at,
        features: [...nextFeatures],
        last_license_key: licenseKey,
        updated_at: nowStamp,
        history: [
          ...(Array.isArray(current.history) ? current.history : []),
          {
            action: actionType,
            facility_mode: nextMode,
            license_type: planInfo.license_type,
            expires_at: planInfo.expires_at,
            features: [...nextFeatures],
            issued_at: nowStamp,
            license_key: licenseKey
          }
        ]
      };

      customers[idx] = updated;
      saveCustomers(customers, customersPath);

      const actionLabelAr = isModeUpgrade ? 'ترقية وتفعيل' : 'تجديد اشتراك';
      const wa = buildWhatsAppRenewalPayload({ customer: updated, licenseKey, actionLabelAr });

      res.json({
        ok: true,
        customer: decorateCustomer(updated),
        license_key: licenseKey,
        ...wa,
        message: isModeUpgrade
          ? 'تم إصدار مفتاح ترقية التخصص بنجاح!'
          : 'تم إصدار مفتاح تجديد الاشتراك بنجاح!'
      });
    } catch (err) {
      res.status(500).json({ error: err.message || 'تعذر إصدار المفتاح.' });
    }
  });

  app.post('/api/keypair/sync-public-key', (_req, res) => {
    try {
      const signing = getSigningMaterial();
      const licensingFile = options.licensingFilePath || path.resolve(__dirname, '..', 'lib', 'licensing.js');
      const content = fs.readFileSync(licensingFile, 'utf8');
      const keyLines = signing.publicKeyPem
        .trim()
        .split(/\r?\n/)
        .map((line) => `  '${line.trim()}'`)
        .join(',\n');
      const replacement = `const DEFAULT_PUBLIC_KEY_PEM = [\n${keyLines}\n].join('\\n');`;
      const regex = /const DEFAULT_PUBLIC_KEY_PEM = \[[\s\S]*?\]\.join\('\\n'\);/;
      if (!regex.test(content)) {
        return res.status(400).json({ error: 'تعذر العثور على موضع المفتاح العام داخل lib/licensing.js.' });
      }
      fs.writeFileSync(licensingFile, content.replace(regex, replacement), 'utf8');
      // Keep this Dashboard process's compatibility check aligned with the
      // public key just written. This never changes the private signing key;
      // MedCore must still be rebuilt/restarted to trust this public key.
      synchronizedClientPublicKeyPem = signing.publicKeyPem;
      res.json({
        ok: true,
        public_key_pem: signing.publicKeyPem,
        message: 'تمت مزامنة المفتاح العام في مصدر MedCore فقط. لم يتغير مفتاح التوقيع الخاص؛ أعد بناء/تشغيل MedCore قبل استخدام المفاتيح الجديدة.'
      });
    } catch (err) {
      res.status(500).json({ error: err.message || 'فشلت مزامنة المفتاح العام.' });
    }
  });

  return app;
}

function openStudioBrowser(url) {
  if (process.env.MK_STUDIO_NO_BROWSER === '1' || process.env.CI) return;
  try {
    if (process.platform === 'win32') {
      spawn('cmd.exe', ['/c', 'start', '""', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch (_) {}
}

function startVendorPortal(port = DEFAULT_STUDIO_PORT) {
  const app = createVendorPortalApp();
  const server = app.listen(port, '127.0.0.1', () => {
    const addr = server.address();
    const actualPort = typeof addr === 'object' && addr ? addr.port : port;
    const url = `http://127.0.0.1:${actualPort}/`;
    console.log('\n============================================================');
    console.log('  MK License Dashboard — بوابة إدارة عملاء وتراخيص MedCore');
    console.log(`  الرابط المحلي الآمن: ${url}`);
    console.log('  (معزولة بالكامل عن حزمة العميل MedCore-Setup.exe)');
    console.log('============================================================\n');
    openStudioBrowser(url);
  });
  return server;
}

if (require.main === module) {
  startVendorPortal();
}

module.exports = {
  EGYPT_GOVERNORATES,
  PLAN_PRESETS,
  normalizeEgyptWhatsAppPhone,
  evaluateRenewalRadar,
  buildWhatsAppRenewalPayload,
  loadCustomers,
  saveCustomers,
  resolveOrInitVendorKeyPair,
  createVendorPortalApp,
  startVendorPortal
};
