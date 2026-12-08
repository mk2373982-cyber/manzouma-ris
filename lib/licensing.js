'use strict';

// Hardware-locked cryptographic licensing & authoritative facility_mode resolver.
// IMPORTANT: Only the Ed25519 PUBLIC KEY is embedded in server code.
// The matching Ed25519 PRIVATE KEY lives exclusively in the developer's local
// gitignored CLI (`scripts/generate-license.js`) and is never shipped to clients.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const { execFileSync } = require('node:child_process');

const LICENSE_PREFIX = 'MRIS1';
const ALLOWED_FACILITY_MODES = Object.freeze(['radiology', 'lab', 'clinic', 'physio', 'polyclinic']);
const DEFAULT_TRIAL_DAYS = 7;
const DEFAULT_TRIAL_MAX_STUDIES = 30;
const RENEWAL_WARNING_DAYS = 15;
const GRACE_PERIOD_DAYS = 7;
const CLOCK_ROLLBACK_TOLERANCE_MS = 5 * 60 * 1000; // 5 minutes NTP drift tolerance

// Paid add-on features that can be baked into a signed license payload.
// Unknown feature keys are rejected at signing and verification time so a
// forged or hand-edited payload can never unlock an add-on.
const KNOWN_LICENSE_FEATURES = Object.freeze(['prior_studies_archive']);
const LICENSE_FEATURE_META = Object.freeze({
  prior_studies_archive: Object.freeze({
    key: 'prior_studies_archive',
    label_ar: 'أرشيف الفحوصات السابقة والتصوير بالموبايل',
    label_en: 'Patient Prior Studies Archive & Mobile Scan Intake',
    description_ar: 'ربط تحاليل وأشعة وأوراق المريض السابقة (PDF / صور) بملفه مباشرة، وتصوير مستنداته بكاميرا الموبايل عبر رمز QR على الشبكة المحلية، مع ظهورها للطبيب بجانب محرر التقرير.'
  })
});

// Validates the `features` license payload field. Returns a frozen, deduped
// array of known feature keys (order-preserving). Throws with a clear message
// on a non-array or unknown key so bad payloads can never be signed or trusted.
function normalizeLicenseFeatures(rawFeatures) {
  if (rawFeatures === undefined || rawFeatures === null || rawFeatures === '') return Object.freeze([]);
  if (!Array.isArray(rawFeatures)) {
    throw new Error('Invalid license features: expected an array of feature keys.');
  }
  const seen = new Set();
  for (const entry of rawFeatures) {
    if (typeof entry !== 'string' || entry.trim() === '') {
      throw new Error('Invalid license features: every entry must be a non-empty string.');
    }
    const key = entry.trim();
    if (!KNOWN_LICENSE_FEATURES.includes(key)) {
      throw new Error(`Unknown license feature "${key}". Allowed: ${KNOWN_LICENSE_FEATURES.join(', ')}.`);
    }
    seen.add(key);
    if (seen.size > 32) throw new Error('Invalid license features: too many entries.');
  }
  return Object.freeze([...seen]);
}

// Pure capability check: absent or empty features (basic/trial/legacy licenses)
// always resolve to false — add-ons must be explicitly baked into the signature.
function hasLicensedFeature(features, featureKey) {
  if (!Array.isArray(features) || typeof featureKey !== 'string') return false;
  return features.includes(featureKey);
}

const DEFAULT_PUBLIC_KEY_PEM = [
  '-----BEGIN PUBLIC KEY-----',
  'MCowBQYDK2VwAyEAS1GbKqEATmRNZZXXiIjwJ+PG+U8OGjunvGCG0C7C/oE=',
  '-----END PUBLIC KEY-----'
].join('\n');

const FACILITY_MODE_META = Object.freeze({
  radiology: Object.freeze({
    mode: 'radiology',
    labelAr: 'مركز أشعة تشخيصية',
    labelEn: 'Diagnostic Radiology Center',
    badgeAr: 'مركز أشعة',
    modalities: Object.freeze(['X-Ray', 'CT', 'MRI', 'US']),
    capabilities: Object.freeze({
      radiologyEditor: true,
      pacs: true,
      wordCompanion: true,
      labEditor: false,
      clinicPrescription: false,
      physioRehab: false
    })
  }),
  lab: Object.freeze({
    mode: 'lab',
    labelAr: 'معمل تحاليل طبية',
    labelEn: 'Medical Analysis Laboratory',
    badgeAr: 'معمل تحاليل',
    modalities: Object.freeze(['LAB']),
    capabilities: Object.freeze({
      radiologyEditor: false,
      pacs: false,
      wordCompanion: false,
      labEditor: true,
      clinicPrescription: false,
      physioRehab: false
    })
  }),
  clinic: Object.freeze({
    mode: 'clinic',
    labelAr: 'عيادة طبية متخصصة',
    labelEn: 'Specialized Medical Clinic',
    badgeAr: 'عيادة طبية',
    modalities: Object.freeze(['CLINIC']),
    capabilities: Object.freeze({
      radiologyEditor: false,
      pacs: false,
      wordCompanion: false,
      labEditor: false,
      clinicPrescription: true,
      physioRehab: false
    })
  }),
  physio: Object.freeze({
    mode: 'physio',
    labelAr: 'مركز علاج طبيعي وتأهيل',
    labelEn: 'Physiotherapy & Rehabilitation Center',
    badgeAr: 'علاج طبيعي وتأهيل',
    modalities: Object.freeze(['PHYSIO']),
    capabilities: Object.freeze({
      radiologyEditor: false,
      pacs: false,
      wordCompanion: false,
      labEditor: false,
      clinicPrescription: false,
      physioRehab: true
    })
  }),
  polyclinic: Object.freeze({
    mode: 'polyclinic',
    labelAr: 'مجمع طبي شامل (أشعة + معمل + عيادات + علاج طبيعي)',
    labelEn: 'Comprehensive Medical Polyclinic',
    badgeAr: 'مجمع طبي شامل',
    modalities: Object.freeze(['X-Ray', 'CT', 'MRI', 'US', 'LAB', 'CLINIC', 'PHYSIO']),
    capabilities: Object.freeze({
      radiologyEditor: true,
      pacs: true,
      wordCompanion: true,
      labEditor: true,
      clinicPrescription: true,
      physioRehab: true
    })
  })
});

function safeReadTrimmed(filePath) {
  try {
    if (!fs.existsSync(filePath)) return '';
    const val = fs.readFileSync(filePath, 'utf8').trim();
    if (!val || /^0+$/.test(val.replace(/-/g, '')) || /^f+$/i.test(val.replace(/-/g, ''))) return '';
    return val;
  } catch (_) {
    return '';
  }
}

function safeExecLine(file, args) {
  try {
    const out = execFileSync(file, args, {
      encoding: 'utf8',
      timeout: 2500,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore']
    });
    return String(out || '').trim();
  } catch (_) {
    return '';
  }
}

function probeMotherboardUuid() {
  if (process.platform === 'win32') {
    const cimUuid = safeExecLine('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      '(Get-CimInstance -ClassName Win32_ComputerSystemProduct).UUID'
    ]);
    if (cimUuid && !/^f+$/i.test(cimUuid.replace(/-/g, '')) && !/^0+$/.test(cimUuid.replace(/-/g, ''))) {
      return cimUuid.toUpperCase();
    }
    const regOut = safeExecLine('reg.exe', [
      'query',
      'HKLM\\SOFTWARE\\Microsoft\\Cryptography',
      '/v',
      'MachineGuid'
    ]);
    const regMatch = /MachineGuid\s+REG_SZ\s+([^\r\n]+)/i.exec(regOut);
    if (regMatch && regMatch[1]) return regMatch[1].trim().toUpperCase();
  }

  if (process.platform === 'darwin') {
    const ioOut = safeExecLine('ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice']);
    const match = /"IOPlatformUUID"\s*=\s*"([^"]+)"/i.exec(ioOut);
    if (match && match[1]) return match[1].trim().toUpperCase();
  }

  const linuxCandidates = [
    '/sys/class/dmi/id/product_uuid',
    '/etc/machine-id',
    '/var/lib/dbus/machine-id'
  ];
  for (const candidate of linuxCandidates) {
    const found = safeReadTrimmed(candidate);
    if (found) return found.toUpperCase();
  }
  return 'GENERIC-BOARD';
}

function probeProcessorId() {
  if (process.platform === 'win32') {
    const winCpu = safeExecLine('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      '(Get-CimInstance -ClassName Win32_Processor | Select-Object -First 1).ProcessorId'
    ]);
    if (winCpu) return winCpu.toUpperCase();
  }
  const cpus = os.cpus() || [];
  const model = cpus[0] && cpus[0].model ? String(cpus[0].model).trim().replace(/\s+/g, ' ') : 'generic-cpu';
  return `${process.arch}:${cpus.length}:${model}`.toUpperCase();
}

// Windows 7 with modern Node/libuv: uv_os_gethostname depends on GetHostNameW
// in ws2_32.dll, which does not exist there, so os.hostname() throws ENOSYS.
// Fall back to the classic COMPUTERNAME/USERNAME environment variables, which
// are present on every Windows version and stay stable per machine, so the
// hardware fingerprint (and any already-issued license) remains consistent.
function safeHostname() {
  try {
    const name = os.hostname();
    if (name) return String(name);
  } catch (_) { /* ENOSYS on Windows 7 — fall through to the env fallback */ }
  const fallback = process.env.COMPUTERNAME || process.env.USERNAME || '';
  return fallback || 'unknown-host';
}

function probeMachineIdentity() {
  const motherboardUuid = probeMotherboardUuid();
  const processorId = probeProcessorId();
  const hostname = String(safeHostname() || 'unknown-host').trim().toLowerCase();
  return { motherboardUuid, processorId, hostname };
}

function computeHardwareId(probeOverride = null) {
  const identity = probeOverride && typeof probeOverride === 'object'
    ? {
        motherboardUuid: String(probeOverride.motherboardUuid || 'GENERIC-BOARD').trim().toUpperCase(),
        processorId: String(probeOverride.processorId || 'GENERIC-CPU').trim().toUpperCase(),
        hostname: String(probeOverride.hostname || 'unknown-host').trim().toLowerCase()
      }
    : probeMachineIdentity();

  const fingerprintSource = `manzouma-ris-hwid-v1|${identity.motherboardUuid}|${identity.processorId}|${identity.hostname}`;
  const hex = crypto.createHash('sha256').update(fingerprintSource, 'utf8').digest('hex').slice(0, 12).toUpperCase();
  return `MK-${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}`;
}

let cachedServerHardwareId = null;
function getServerHardwareId() {
  if (!cachedServerHardwareId) {
    cachedServerHardwareId = computeHardwareId();
  }
  return cachedServerHardwareId;
}

function normalizeHardwareId(raw) {
  if (typeof raw !== 'string') return '';
  return raw.trim().toUpperCase();
}

function isValidHardwareId(raw) {
  return /^MK-[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{4}$/.test(normalizeHardwareId(raw));
}

function normalizeFacilityMode(raw) {
  const cleaned = String(raw || '').trim().toLowerCase();
  return ALLOWED_FACILITY_MODES.includes(cleaned) ? cleaned : null;
}

function getFacilityModeMeta(mode) {
  const valid = normalizeFacilityMode(mode) || 'radiology';
  return FACILITY_MODE_META[valid];
}

function parseExpirationTimestamp(expiresAt) {
  if (typeof expiresAt !== 'string') return { valid: false };
  const trimmed = expiresAt.trim();
  if (!trimmed) return { valid: false };
  if (trimmed.toLowerCase() === 'lifetime') {
    return { valid: true, isLifetime: true, expiresAtNormalized: 'lifetime', expiryMs: Infinity };
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const ms = Date.parse(`${trimmed}T23:59:59.999Z`);
    if (!Number.isFinite(ms)) return { valid: false };
    return { valid: true, isLifetime: false, expiresAtNormalized: trimmed, expiryMs: ms };
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return { valid: false };
  return { valid: true, isLifetime: false, expiresAtNormalized: new Date(ms).toISOString(), expiryMs: ms };
}

function computeExpiresAtFromDays(durationDays, baseMs = Date.now()) {
  const days = Number(durationDays);
  if (!Number.isFinite(days) || days <= 0) {
    throw new Error(`Invalid duration_days "${durationDays}". Must be a positive number of days.`);
  }
  const targetMs = baseMs + Math.round(days) * 24 * 60 * 60 * 1000;
  return new Date(targetMs).toISOString().slice(0, 10);
}

function signLicensePayload(payloadInput, privateKeyPem) {
  if (!privateKeyPem || typeof privateKeyPem !== 'string') {
    throw new Error('Ed25519 private key PEM is required to sign a license.');
  }
  const hardware_id = normalizeHardwareId(payloadInput && payloadInput.hardware_id);
  if (!isValidHardwareId(hardware_id)) {
    throw new Error(`Invalid hardware_id "${payloadInput && payloadInput.hardware_id}". Expected format MK-XXXX-XXXX-XXXX.`);
  }
  const facility_mode = normalizeFacilityMode(payloadInput && payloadInput.facility_mode);
  if (!facility_mode) {
    throw new Error(`Invalid facility_mode "${payloadInput && payloadInput.facility_mode}". Allowed: ${ALLOWED_FACILITY_MODES.join(', ')}.`);
  }
  const facility_name = String((payloadInput && payloadInput.facility_name) || '').trim().slice(0, 160);
  if (!facility_name) {
    throw new Error('facility_name is required in license payload.');
  }
  const issuedIso = (payloadInput && payloadInput.issued_at) || new Date().toISOString();
  const baseMs = Number.isFinite(Date.parse(issuedIso)) ? Date.parse(issuedIso) : Date.now();
  const rawExpiresInput = payloadInput && payloadInput.duration_days !== undefined && payloadInput.duration_days !== null && payloadInput.duration_days !== ''
    ? computeExpiresAtFromDays(payloadInput.duration_days, baseMs)
    : String((payloadInput && payloadInput.expires_at) || 'lifetime');
  const exp = parseExpirationTimestamp(rawExpiresInput);
  if (!exp.valid) {
    throw new Error(`Invalid expires_at "${rawExpiresInput}". Use YYYY-MM-DD or "lifetime".`);
  }

  const canonicalPayload = {
    v: 1,
    hardware_id,
    facility_name,
    facility_mode,
    expires_at: exp.expiresAtNormalized,
    issued_at: issuedIso
  };
  if (payloadInput && payloadInput.plan_type) {
    canonicalPayload.plan_type = String(payloadInput.plan_type).trim().slice(0, 40);
  }
  if (payloadInput && payloadInput.features !== undefined && payloadInput.features !== null) {
    // Paid add-ons (e.g. prior_studies_archive) are baked into the signed
    // payload; omitted/empty features keep legacy keys byte-compatible.
    const features = normalizeLicenseFeatures(payloadInput.features);
    if (features.length) canonicalPayload.features = features;
  }

  const payloadB64 = Buffer.from(JSON.stringify(canonicalPayload), 'utf8').toString('base64url');
  const signingInput = `${LICENSE_PREFIX}.${payloadB64}`;
  const privateKey = crypto.createPrivateKey(privateKeyPem);
  const sigB64 = crypto.sign(null, Buffer.from(signingInput, 'utf8'), privateKey).toString('base64url');
  return `${signingInput}.${sigB64}`;
}

function getEffectivePublicKeyPem(overridePem = null) {
  if (typeof overridePem === 'string' && overridePem.trim()) return overridePem.trim();
  if (typeof process.env.RIS_LICENSE_PUBLIC_KEY === 'string' && process.env.RIS_LICENSE_PUBLIC_KEY.trim()) {
    return process.env.RIS_LICENSE_PUBLIC_KEY.trim();
  }
  return DEFAULT_PUBLIC_KEY_PEM;
}

function verifyLicenseKey(rawKey, options = null) {
  const opts = options || {};
  const expectedHw = normalizeHardwareId(opts.expectedHardwareId || getServerHardwareId());
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const lastActivityMs = Number.isFinite(opts.lastActivityMs) ? opts.lastActivityMs : null;

  if (typeof rawKey !== 'string' || !rawKey.trim()) {
    return {
      valid: false,
      status: 'missing',
      code: 'LICENSE_MISSING',
      error: 'لم يتم إدخال مفتاح الترخيص.'
    };
  }

  if (lastActivityMs !== null && nowMs + CLOCK_ROLLBACK_TOLERANCE_MS < lastActivityMs) {
    return {
      valid: false,
      status: 'clock_rollback',
      code: 'LICENSE_CLOCK_ROLLBACK',
      error: 'تم رصد تأخير في ساعة الويندوز للخلف عن آخر نشاط زمني مسجل بالنظام. يرجى ضبط تاريخ ووقت الجهاز الصحيح أولاً.',
      last_activity_at: new Date(lastActivityMs).toISOString()
    };
  }

  const compact = rawKey.replace(/\s+/g, '');
  if (compact.length > 4096) {
    return {
      valid: false,
      status: 'invalid',
      code: 'LICENSE_MALFORMED',
      error: 'صيغة مفتاح الترخيص غير صالحة.'
    };
  }

  const parts = compact.split('.');
  if (parts.length !== 3 || parts[0] !== LICENSE_PREFIX || !parts[1] || !parts[2]) {
    return {
      valid: false,
      status: 'invalid',
      code: 'LICENSE_MALFORMED',
      error: 'صيغة مفتاح الترخيص غير صالحة أو تالفة.'
    };
  }

  const [, payloadB64, sigB64] = parts;
  if (!/^[A-Za-z0-9_-]+$/.test(payloadB64) || !/^[A-Za-z0-9_-]+$/.test(sigB64)) {
    return {
      valid: false,
      status: 'invalid',
      code: 'LICENSE_MALFORMED',
      error: 'صيغة مفتاح الترخيص غير صالحة.'
    };
  }

  let signatureValid = false;
  try {
    const publicKey = crypto.createPublicKey(getEffectivePublicKeyPem(opts.publicKeyPem));
    const signingBytes = Buffer.from(`${LICENSE_PREFIX}.${payloadB64}`, 'utf8');
    const sigBytes = Buffer.from(sigB64, 'base64url');
    if (sigBytes.length !== 64) {
      return {
        valid: false,
        status: 'invalid',
        code: 'LICENSE_INVALID_SIGNATURE',
        error: 'التوقيع الرقمي لمفتاح الترخيص غير صحيح (مفتاح مزور أو تم التلاعب به).'
      };
    }
    signatureValid = crypto.verify(null, signingBytes, publicKey, sigBytes);
  } catch (_) {
    signatureValid = false;
  }

  if (!signatureValid) {
    return {
      valid: false,
      status: 'invalid',
      code: 'LICENSE_INVALID_SIGNATURE',
      error: 'التوقيع الرقمي لمفتاح الترخيص غير صحيح (مفتاح مزور أو تم التلاعب به).'
    };
  }

  let payload;
  try {
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch (_) {
    return {
      valid: false,
      status: 'invalid',
      code: 'LICENSE_MALFORMED',
      error: 'محتوى مفتاح الترخيص تالف.'
    };
  }

  const payloadHw = normalizeHardwareId(payload && payload.hardware_id);
  const facilityMode = normalizeFacilityMode(payload && payload.facility_mode);
  const facilityName = String((payload && payload.facility_name) || '').trim();
  const exp = parseExpirationTimestamp(String((payload && payload.expires_at) || ''));

  if (!isValidHardwareId(payloadHw) || !facilityMode || !facilityName || !exp.valid) {
    return {
      valid: false,
      status: 'invalid',
      code: 'LICENSE_INVALID_PAYLOAD',
      error: 'بيانات مفتاح الترخيص غير مكتملة أو غير صالحة.'
    };
  }

  // Signed add-on features must be well-formed; a tampered or hand-edited
  // features array invalidates the whole license payload.
  let payloadFeatures;
  try {
    payloadFeatures = normalizeLicenseFeatures(payload && payload.features);
  } catch (_) {
    return {
      valid: false,
      status: 'invalid',
      code: 'LICENSE_INVALID_PAYLOAD',
      error: 'قائمة الميزات داخل مفتاح الترخيص غير صالحة (تلاعب محتمل).'
    };
  }

  if (expectedHw && payloadHw !== expectedHw) {
    return {
      valid: false,
      status: 'hardware_mismatch',
      code: 'LICENSE_HARDWARE_MISMATCH',
      error: `مفتاح الترخيص مربوط بجهاز آخر (${payloadHw}) ولا يعمل على هذا السيرفر (${expectedHw}).`,
      token_hardware_id: payloadHw,
      expected_hardware_id: expectedHw
    };
  }

  if (!exp.isLifetime && nowMs > exp.expiryMs) {
    return {
      valid: false,
      status: 'expired',
      code: 'LICENSE_EXPIRED',
      error: `انتهت صلاحية مفتاح الترخيص بتاريخ ${exp.expiresAtNormalized}. يرجى التجديد من المطور.`,
      expires_at: exp.expiresAtNormalized,
      expiry_ms: exp.expiryMs,
      overdue_ms: nowMs - exp.expiryMs,
      hardware_id: payloadHw,
      facility_mode: facilityMode,
      facility_name: facilityName,
      issued_at: payload.issued_at || null
    };
  }

  const daysRemaining = exp.isLifetime
    ? null
    : Math.max(0, Math.ceil((exp.expiryMs - nowMs) / (24 * 60 * 60 * 1000)));

  return {
    valid: true,
    status: 'licensed',
    code: 'LICENSE_OK',
    error: '',
    hardware_id: payloadHw,
    facility_mode: facilityMode,
    facility_name: facilityName,
    expires_at: exp.expiresAtNormalized,
    expiry_ms: exp.expiryMs,
    is_lifetime: exp.isLifetime,
    days_remaining: daysRemaining,
    issued_at: payload.issued_at || null,
    features: payloadFeatures,
    payload
  };
}

function parseSqliteUtcMs(ts) {
  if (!ts) return Date.now();
  const str = String(ts).trim();
  const parsed = Date.parse(str.includes('T') ? str : `${str.replace(' ', 'T')}Z`);
  return Number.isFinite(parsed) ? parsed : Date.now();
}

function resolveLicenseState(input = {}) {
  const hardware_id = normalizeHardwareId(input.hardwareId || getServerHardwareId());
  const nowMs = Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
  const lastActivityMs = Number.isFinite(input.lastActivityMs) ? input.lastActivityMs : null;
  const rawKey = typeof input.licenseKey === 'string' ? input.licenseKey.trim() : '';

  const envTrialDays = Number(process.env.RIS_TRIAL_DAYS);
  const envTrialStudies = Number(process.env.RIS_TRIAL_MAX_STUDIES);
  const trialMaxDays = Number.isFinite(input.trialMaxDays)
    ? input.trialMaxDays
    : (Number.isFinite(envTrialDays) && envTrialDays >= 0 ? envTrialDays : DEFAULT_TRIAL_DAYS);
  const trialMaxStudies = Number.isFinite(input.trialMaxStudies)
    ? input.trialMaxStudies
    : (Number.isFinite(envTrialStudies) && envTrialStudies >= 0 ? envTrialStudies : DEFAULT_TRIAL_MAX_STUDIES);
  const gracePeriodDays = Number.isFinite(input.gracePeriodDays)
    ? Math.max(0, input.gracePeriodDays)
    : GRACE_PERIOD_DAYS;
  const renewalWarningDays = Number.isFinite(input.renewalWarningDays)
    ? Math.max(0, input.renewalWarningDays)
    : RENEWAL_WARNING_DAYS;
  const studyCount = Math.max(0, Number(input.studyCount) || 0);

  // Anti-Clock-Rollback guard: block new activity if OS clock was rolled backward
  if (lastActivityMs !== null && nowMs + CLOCK_ROLLBACK_TOLERANCE_MS < lastActivityMs) {
    const fallbackMeta = getFacilityModeMeta('radiology');
    return {
      is_active: false,
      status: 'clock_rollback',
      code: 'LICENSE_CLOCK_ROLLBACK',
      clock_rollback: true,
      message: 'تم اكتشاف تأخير في ساعة الويندوز للخلف عن آخر حركة مسجلة بالنظام. يرجى ضبط التاريخ والوقت الصحيح لاستئناف تسجيل الحالات.',
      hardware_id,
      facility_mode: 'radiology',
      facility_mode_label_ar: fallbackMeta.labelAr,
      facility_mode_label_en: fallbackMeta.labelEn,
      facility_mode_badge_ar: fallbackMeta.badgeAr,
      allowed_modalities: [...fallbackMeta.modalities],
      capabilities: { ...fallbackMeta.capabilities },
      licensed_facility_name: '',
      features: [],
      expires_at: null,
      is_lifetime: false,
      days_remaining: 0,
      renewal_warning: false,
      in_grace_period: false,
      grace_days_remaining: 0,
      issued_at: null,
      trial: null
    };
  }

  if (rawKey) {
    const verified = verifyLicenseKey(rawKey, {
      expectedHardwareId: hardware_id,
      publicKeyPem: input.publicKeyPem || null,
      nowMs,
      lastActivityMs
    });
    if (verified.valid) {
      const meta = getFacilityModeMeta(verified.facility_mode);
      const renewalWarning = Boolean(
        !verified.is_lifetime &&
        verified.days_remaining !== null &&
        verified.days_remaining <= renewalWarningDays
      );
      return {
        is_active: true,
        status: 'licensed',
        code: 'LICENSE_OK',
        clock_rollback: false,
        message: renewalWarning
          ? `الترخيص ساري ويتبقى ${verified.days_remaining} يوم على موعد التجديد (${verified.expires_at}).`
          : 'الترخيص مفعل وصالح على هذا الجهاز.',
        hardware_id,
        facility_mode: verified.facility_mode,
        facility_mode_label_ar: meta.labelAr,
        facility_mode_label_en: meta.labelEn,
        facility_mode_badge_ar: meta.badgeAr,
        allowed_modalities: [...meta.modalities],
        capabilities: { ...meta.capabilities },
        licensed_facility_name: verified.facility_name,
        features: [...(verified.features || [])],
        expires_at: verified.expires_at,
        is_lifetime: verified.is_lifetime,
        days_remaining: verified.days_remaining,
        renewal_warning: renewalWarning,
        in_grace_period: false,
        grace_days_remaining: 0,
        issued_at: verified.issued_at,
        trial: null
      };
    }

    // 7-day Grace Period after subscription expiry (keeps center running smoothly while awaiting renewal key)
    if (verified.code === 'LICENSE_EXPIRED' && Number.isFinite(verified.expiry_ms)) {
      const overdueDays = (nowMs - verified.expiry_ms) / (24 * 60 * 60 * 1000);
      const expiredMode = verified.facility_mode || 'radiology';
      const meta = getFacilityModeMeta(expiredMode);
      if (overdueDays > 0 && overdueDays <= gracePeriodDays) {
        const graceRemaining = Math.max(1, Math.ceil(gracePeriodDays - overdueDays));
        return {
          is_active: true,
          status: 'grace_period',
          code: 'LICENSE_GRACE_PERIOD',
          clock_rollback: false,
          message: `انتهت مدة الاشتراك بتاريخ ${verified.expires_at} — يعمل النظام حالياً خلال فترة سماح للتجديد (${graceRemaining} أيام متبقية).`,
          hardware_id,
          facility_mode: expiredMode,
          facility_mode_label_ar: meta.labelAr,
          facility_mode_label_en: meta.labelEn,
          facility_mode_badge_ar: meta.badgeAr,
          allowed_modalities: [...meta.modalities],
          capabilities: { ...meta.capabilities },
          licensed_facility_name: verified.facility_name || '',
          features: [...(verified.features || [])],
          expires_at: verified.expires_at,
          is_lifetime: false,
          days_remaining: 0,
          renewal_warning: true,
          in_grace_period: true,
          grace_days_remaining: graceRemaining,
          issued_at: verified.issued_at || null,
          trial: null
        };
      }

      // Grace period ended -> lock new registrations, keep historical archive readable in its true mode
      return {
        is_active: false,
        status: 'expired',
        code: 'LICENSE_EXPIRED',
        clock_rollback: false,
        message: `انتهت صلاحية الاشتراك وفترة السماح (${verified.expires_at}). أرشيف المرضى والتقارير السابقة متاح للقراءة؛ أدخل مفتاح التجديد لفتح تسجيل الحالات الجديدة.`,
        hardware_id,
        facility_mode: expiredMode,
        facility_mode_label_ar: meta.labelAr,
        facility_mode_label_en: meta.labelEn,
        facility_mode_badge_ar: meta.badgeAr,
        allowed_modalities: [...meta.modalities],
        capabilities: { ...meta.capabilities },
        licensed_facility_name: verified.facility_name || '',
        features: [...(verified.features || [])],
        is_lifetime: false,
        days_remaining: 0,
        renewal_warning: false,
        in_grace_period: false,
        grace_days_remaining: 0,
        issued_at: verified.issued_at || null,
        trial: null
      };
    }

    const fallbackMeta = getFacilityModeMeta('radiology');
    return {
      is_active: false,
      status: verified.status || 'invalid',
      code: verified.code || 'LICENSE_INVALID',
      clock_rollback: false,
      message: verified.error || 'مفتاح الترخيص المخزن غير صالح لهذا الجهاز.',
      hardware_id,
      facility_mode: 'radiology',
      facility_mode_label_ar: fallbackMeta.labelAr,
      facility_mode_label_en: fallbackMeta.labelEn,
      facility_mode_badge_ar: fallbackMeta.badgeAr,
      allowed_modalities: [...fallbackMeta.modalities],
      capabilities: { ...fallbackMeta.capabilities },
      licensed_facility_name: verified.facility_name || '',
      features: [],
      expires_at: verified.expires_at || null,
      is_lifetime: false,
      days_remaining: 0,
      renewal_warning: false,
      in_grace_period: false,
      grace_days_remaining: 0,
      issued_at: null,
      trial: null
    };
  }

  // No license key installed yet -> evaluate built-in trial grace period.
  const startedMs = parseSqliteUtcMs(input.trialStartedAt);
  const elapsedDays = Math.max(0, (nowMs - startedMs) / (24 * 60 * 60 * 1000));
  const trialDaysRemaining = Math.max(0, Math.ceil(trialMaxDays - elapsedDays));
  const trialStudiesRemaining = Math.max(0, trialMaxStudies - studyCount);
  const withinTrial = elapsedDays < trialMaxDays && studyCount < trialMaxStudies;
  const trialMeta = getFacilityModeMeta('radiology');

  return {
    is_active: withinTrial,
    status: withinTrial ? 'trial' : 'trial_expired',
    code: withinTrial ? 'TRIAL_ACTIVE' : 'TRIAL_EXPIRED',
    clock_rollback: false,
    message: withinTrial
      ? `وضع تجريبي مؤقت (${trialDaysRemaining} يوم / ${trialStudiesRemaining} حالة متبقية) — أرسل بصمة الجهاز للمطور للتفعيل الدائم وتحديد نوع المنشأة.`
      : 'انتهت الفترة التجريبية. يرجى إرسال بصمة الجهاز (Hardware ID) للمطور لإصدار مفتاح التفعيل الرسمي.',
    hardware_id,
    facility_mode: 'radiology',
    facility_mode_label_ar: trialMeta.labelAr,
    facility_mode_label_en: trialMeta.labelEn,
    facility_mode_badge_ar: trialMeta.badgeAr,
    allowed_modalities: [...trialMeta.modalities],
    capabilities: { ...trialMeta.capabilities },
    licensed_facility_name: '',
    features: [],
    expires_at: null,
    is_lifetime: false,
    days_remaining: trialDaysRemaining,
    renewal_warning: false,
    in_grace_period: false,
    grace_days_remaining: 0,
    issued_at: null,
    trial: {
      max_days: trialMaxDays,
      max_studies: trialMaxStudies,
      days_remaining: trialDaysRemaining,
      studies_used: studyCount,
      studies_remaining: trialStudiesRemaining
    }
  };
}

module.exports = {
  LICENSE_PREFIX,
  ALLOWED_FACILITY_MODES,
  FACILITY_MODE_META,
  KNOWN_LICENSE_FEATURES,
  LICENSE_FEATURE_META,
  normalizeLicenseFeatures,
  hasLicensedFeature,
  DEFAULT_PUBLIC_KEY_PEM,
  DEFAULT_TRIAL_DAYS,
  DEFAULT_TRIAL_MAX_STUDIES,
  RENEWAL_WARNING_DAYS,
  GRACE_PERIOD_DAYS,
  CLOCK_ROLLBACK_TOLERANCE_MS,
  probeMachineIdentity,
  computeHardwareId,
  getServerHardwareId,
  normalizeHardwareId,
  isValidHardwareId,
  normalizeFacilityMode,
  getFacilityModeMeta,
  computeExpiresAtFromDays,
  signLicensePayload,
  verifyLicenseKey,
  resolveLicenseState
};
