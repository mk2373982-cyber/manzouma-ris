const express = require('express');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const multer = require('multer');
const archiver = require('archiver');
const sharp = require('sharp');
const QRCode = require('qrcode');
const { Parser } = require('htmlparser2');
const sqlite3 = require('sqlite3').verbose();
const db = require('./database');
const registerWhatsAppOutbox = require('./whatsapp-outbox');
const fullBackup = require('./full-backup');
const fullRestore = require('./full-restore');
const reportDocuments = require('./report-documents');
const { securityHeaders } = require('./lib/security-headers');
const { resolveReportSignature } = require('./lib/report-signature');
const { createEventBus } = require('./lib/realtime');
const { sanitizeHtml, escapeHtmlServer, cleanText } = require('./lib/sanitize');
const { parseNonNegativeNumber, parsePositiveId, isValidDateString, getTodayDateString, getMonthPrefixString } = require('./lib/validation');
const registerWorklistRoutes = require('./routes/worklist');
const { createWordAddinRouter } = require('./routes/word-addin');
const { studyInstanceUidFor, isValidDicomUid } = require('./lib/worklist-format');
const { createOrthancPacsService } = require('./lib/orthanc-pacs');
const whatsappCloud = require('./lib/whatsapp-cloud');
const { resolveRuntimePaths, ensureRuntimeDirectories } = require('./lib/runtime-paths');
const licensing = require('./lib/licensing');
const { createRotatingErrorLogger, createRotatingEventLogger, readLogTail } = require('./lib/error-logger');
const { spawn: spawnChildProcess } = require('child_process');
const recordPermissions = require('./lib/patient-record-permissions');
const medicalRecord = require('./lib/medical-record');
const storageConfig = require('./lib/storage-config');
const { createStorageManager } = require('./lib/storage-manager');
const { createBackupManager } = require('./lib/backup-manager');
const { createSystemService } = require('./lib/system-service');
const { resolveBindHost, isLoopbackHost, validateDirectLanBind } = require('./lib/network-bind-policy');
const { createPublicGuard } = require('./lib/public-assets');
const { acquireServerLock } = require('./lib/server-lock');
const systemInfo = require('./lib/system-info');

let APP_VERSION = '0.0.0';
try { APP_VERSION = String(require('./package.json').version || APP_VERSION); } catch (_) { /* packaged without package.json */ }

const pacsService = createOrthancPacsService();
const runtimePaths = ensureRuntimeDirectories(resolveRuntimePaths());
const errorLogger = createRotatingErrorLogger({ logsDir: runtimePaths.logsDir });
// Operational diagnostics: startup/shutdown, backups, storage migrations and
// service control. Kept separate from server-errors.log stack traces.
const systemLog = createRotatingEventLogger({ logsDir: runtimePaths.logsDir });
const STARTED_AT = new Date();

// Plain HTTP is loopback-only by default. Remote workstations must use a
// same-host TLS reverse proxy; direct LAN HTTP needs an explicit environment
// opt-in plus the site's signed risk acceptance (see the network policy docs).
const BIND_HOST = resolveBindHost();

const storageManager = createStorageManager({ currentPaths: runtimePaths, logger: systemLog });
const systemService = createSystemService({ logger: systemLog });
const backupManager = createBackupManager({
  db,
  paths: runtimePaths,
  fullBackup,
  createDbSnapshot: (destination) => db.createSnapshot(destination),
  createFullBackup: (destination, options) => writeManagedFullBackup(destination, options || {}),
  logger: systemLog
});
let serverLock = null;

const app = express();
// Direct LAN connections must not trust client-supplied forwarding headers.
// Only opt in when direct access is blocked and the listed proxies are trusted.
const proxySetting = (process.env.RIS_TRUST_PROXY || 'false').trim();
if (proxySetting === 'false' || proxySetting === '') app.set('trust proxy', false);
else if (/^[1-9]\d*$/.test(proxySetting)) app.set('trust proxy', Number(proxySetting));
else if (proxySetting === 'true' || proxySetting === '0') throw new Error('RIS_TRUST_PROXY must be false, a positive hop count, or trusted proxy addresses.');
else app.set('trust proxy', proxySetting.split(',').map(value => value.trim()).filter(Boolean));
const configuredOrigin = process.env.RIS_PUBLIC_ORIGIN || '';
let publicOrigin = '';
if (configuredOrigin) {
  const parsed = new URL(configuredOrigin);
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password ||
      parsed.pathname !== '/' || parsed.search || parsed.hash) throw new Error('RIS_PUBLIC_ORIGIN must be an HTTPS origin without a path.');
  publicOrigin = parsed.origin;
}
const PORT = parseInt(process.env.PORT, 10) || 3000;

// Baseline browser hardening (frame-ancestors / X-Frame-Options, nosniff,
// Referrer-Policy); RIS_FRAME_ANCESTORS widens framing for a trusted host.
app.disable('x-powered-by');
app.use(securityHeaders({ frameAncestors: process.env.RIS_FRAME_ANCESTORS }));

const UPLOADS_DIR = runtimePaths.uploadsDir;
const PATIENT_HISTORY_DIR = runtimePaths.patientHistoryDir;
const PUBLIC_DIR = runtimePaths.publicDir;
const BRANDING_DIR = runtimePaths.brandingDir;
const LOGS_DIR = runtimePaths.logsDir;
fs.mkdirSync(UPLOADS_DIR, { recursive: true });
fs.mkdirSync(BRANDING_DIR, { recursive: true });
fs.mkdirSync(LOGS_DIR, { recursive: true });

const ALLOWED_ROLES = ['admin', 'reception', 'doctor'];
const ALLOWED_FACILITY_TYPES = ['radiology', 'clinic', 'lab', 'physio', 'polyclinic'];
const ALLOWED_MODALITIES = ['X-Ray', 'CT', 'MRI', 'US', 'LAB', 'CLINIC', 'PHYSIO'];
const ALLOWED_ENTITY_TYPES = ['company', 'syndicate', 'doctor'];
const RADIOLOGY_MODALITIES = ['X-Ray', 'CT', 'MRI', 'US'];
const ALLOWED_PAYMENT_METHODS = ['Cash', 'InstaPay', 'Card', 'Wallet', 'Vodafone Cash', 'Insurance'];
const ALLOWED_STATUSES = ['waiting', 'in_progress', 'in_review', 'ready_for_review', 'completed', 'cancelled', 'rescheduled'];

const FEATURE_TOGGLE_CATALOG = Object.freeze([
  {
    key: 'enable_provider_commissions',
    label_ar: 'تفعيل نسب ومستحقات القائم بالخدمة (الأطباء / الأخصائيين)',
    desc_ar: 'احتساب نسب مئوية أو مبالغ ثابتة للأطباء والأخصائيين عن الحالات أو الجلسات المعتمدة.',
    modes: ['radiology', 'lab', 'clinic', 'physio', 'polyclinic'],
    defaultFor: () => true
  },
  {
    key: 'enable_referring_commissions',
    label_ar: 'تفعيل عمولات الأطباء والجهات المحوِّلة',
    desc_ar: 'احتساب وكشف حساب عمولات الأطباء المحوِّلين عن الحالات المحوَّلة للمنشأة.',
    modes: ['radiology', 'lab', 'physio', 'polyclinic'],
    defaultFor: (m) => ['radiology', 'lab', 'physio', 'polyclinic'].includes(m)
  },
  {
    key: 'require_performing_provider',
    label_ar: 'إلزام اختيار القائم بالخدمة عند تسجيل الزيارة',
    desc_ar: 'منع حفظ تسجيل حالة جديدة في الاستقبال دون تحديد الطبيب أو الأخصائي القائم بالخدمة.',
    modes: ['radiology', 'lab', 'clinic', 'physio', 'polyclinic'],
    defaultFor: () => false
  },
  {
    key: 'strict_provider_privacy',
    label_ar: 'قفل قائمة الانتظار على الحالات المسندة للطبيب/الأخصائي فقط',
    desc_ar: 'عزل شاشة الطبيب/الأخصائي بحيث يرى حالاته المسندة إليه فقط ولا يطلع على الحالات غير المسندة أو حالات الأطباء الآخرين.',
    modes: ['clinic', 'physio', 'polyclinic', 'radiology', 'lab'],
    defaultFor: (m) => m === 'polyclinic' || m === 'clinic'
  },
  {
    key: 'block_unpaid_delivery',
    label_ar: 'منع تسليم النتيجة / التقرير قبل سداد المديونية بالكامل',
    desc_ar: 'حظر موظف الاستقبال من طباعة أو إرسال التقرير النهائي للحالات التي عليها متبقٍ غير مسدد (إلا بتجاوز المدير).',
    modes: ['lab', 'radiology', 'clinic', 'physio', 'polyclinic'],
    defaultFor: () => false
  },
  {
    key: 'enable_petty_cash_shifts',
    label_ar: 'تفعيل المصروفات النثرية وتقرير إغلاق الوردية (Z-Report)',
    desc_ar: 'إتاحة تسجيل المصروفات النثرية بالاستقبال واحتساب صافي النقدية الفعلي في الدرج عند تسليم الوردية.',
    modes: ['radiology', 'lab', 'clinic', 'physio', 'polyclinic'],
    defaultFor: () => true
  },
  {
    key: 'lock_after_receipt_print',
    label_ar: 'قفل تعديل السعر أو الخصم أو الحذف بعد طباعة الإيصال',
    desc_ar: 'منع موظف الاستقبال العادي من تعديل السعر/الخصم أو حذف الحالة بعد طباعة الإيصال إلا بصلاحية المدير (Admin).',
    modes: ['radiology', 'lab', 'clinic', 'physio', 'polyclinic'],
    defaultFor: () => true
  },
  {
    key: 'enable_lab_packages',
    label_ar: 'تفعيل باقات التحاليل وقوالب النتائج السريعة',
    desc_ar: 'إتاحة الفورمات والباقات المعملية المجمعة للأخصائي والاستقبال.',
    modes: ['lab', 'polyclinic'],
    defaultFor: () => true
  },
  {
    key: 'enable_physio_installments',
    label_ar: 'تفعيل خطط التأهيل الجاهزة وتقسيط باقات الجلسات',
    desc_ar: 'إتاحة باقات جلسات العلاج الطبيعي وتقسيط مدفوعاتها وخطط التأهيل.',
    modes: ['physio', 'polyclinic'],
    defaultFor: () => true
  },
  {
    key: 'enable_word_helper',
    label_ar: 'تفعيل مساعد الكتابة المباشرة في Microsoft Word (Word Helper)',
    desc_ar: 'إظهار زر الفتح في الوورد ومربع اختيار المسار للأطباء؛ عند إيقافه يُستخدم محرر المتصفح المدمج فقط دون أي نوافذ اختيار. متاح لجميع أنواع المنشآت — يتكيّف المساعد مع تخصص المنشأة تلقائياً.',
    modes: ['radiology', 'lab', 'clinic', 'physio', 'polyclinic'],
    defaultFor: () => true
  },
  {
    key: 'enable_smart_macros',
    label_ar: 'تفعيل القوالب الذكية الجاهزة السريعة (Smart Macros)',
    desc_ar: 'إتاحة حفظ واستدعاء القوالب الجاهزة السريعة داخل محررات التقارير والروشتات وخطط التأهيل.',
    modes: ['radiology', 'lab', 'clinic', 'physio', 'polyclinic'],
    defaultFor: () => true
  },
  {
    key: 'enable_daily_auto_backup',
    label_ar: 'تفعيل النسخ الاحتياطي التلقائي اليومي لقاعدة البيانات',
    desc_ar: 'إنشاء لقطة احتياطية يومية تلقائية لقاعدة بيانات SQLite مع الاحتفاظ بآخر 14 يوماً.',
    modes: ['radiology', 'lab', 'clinic', 'physio', 'polyclinic'],
    defaultFor: () => true
  }
]);

function parseJsonSafe(raw, fallback = {}) {
  if (!raw) return fallback;
  if (typeof raw === 'object') return raw;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function resolveEffectiveFeatureToggles(facilityMode, rawJson) {
  const mode = ALLOWED_FACILITY_TYPES.includes(facilityMode) ? facilityMode : 'radiology';
  const stored = parseJsonSafe(rawJson, {});
  const toggles = {};
  const available = [];
  for (const item of FEATURE_TOGGLE_CATALOG) {
    const applicable = item.modes.includes(mode);
    const defaultVal = Boolean(item.defaultFor(mode));
    const val = applicable
      ? (typeof stored[item.key] === 'boolean' ? stored[item.key] : defaultVal)
      : false;
    toggles[item.key] = val;
    if (applicable) {
      available.push({
        key: item.key,
        label_ar: item.label_ar,
        desc_ar: item.desc_ar,
        default_value: defaultVal,
        enabled: val
      });
    }
  }
  return { toggles, available };
}

async function getEffectiveFeatureToggles() {
  const settings = await db.getCenterSettings();
  const mode = settings.facility_mode || settings.facility_type || 'radiology';
  return resolveEffectiveFeatureToggles(mode, settings.feature_toggles_json).toggles;
}
const ALLOWED_EXPENSE_CATEGORIES = ['مستلزمات طبية', 'أفلام وورق', 'ضيافة وبوفيه', 'صيانة', 'نثريات أخرى'];
const ALLOWED_RECEIPT_PAPER_SIZES = ['a4_split', 'a5_half', 'thermal_80mm', 'thermal_58mm'];
const ALLOWED_REPORT_PAPER_SIZES = ['A4', 'A5'];
const ALLOWED_PRINT_MODES = ['digital_letterhead', 'preprinted_paper'];
const ALLOWED_IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp']);
const ALLOWED_IMAGE_MIMES = new Set([
  'image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'image/gif', 'image/bmp'
]);
// Study attachments may also be PDF documents (external reports, referrals, scanned CDs...)
const ALLOWED_DOCUMENT_EXTS = new Set(['.pdf']);
const ALLOWED_DOCUMENT_MIMES = new Set(['application/pdf', 'application/x-pdf', 'application/octet-stream']);
const ALLOWED_BRANDING_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp']);
const ALLOWED_BRANDING_MIMES = new Set([
  'image/jpeg', 'image/jpg', 'image/png', 'image/webp'
]);

// New uploads exclude BMP: the bundled Sharp build cannot decode it, so it was
// accepted by the filter and then failed later. Legacy BMP files stay viewable.
const UPLOAD_IMAGE_EXTS = new Set([...ALLOWED_IMAGE_EXTS].filter(ext => ext !== '.bmp'));
const UPLOAD_IMAGE_MIMES = new Set([...ALLOWED_IMAGE_MIMES].filter(mime => mime !== 'image/bmp'));
const uploadStudyImages = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024, files: 30 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    const mime = (file.mimetype || '').toLowerCase();
    if (UPLOAD_IMAGE_EXTS.has(ext) && UPLOAD_IMAGE_MIMES.has(mime)) {
      return cb(null, true);
    }
    if (ALLOWED_DOCUMENT_EXTS.has(ext) && ALLOWED_DOCUMENT_MIMES.has(mime)) {
      return cb(null, true);
    }
    return cb(new Error('يُسمح برفع الصور (JPG, PNG, WEBP, GIF) أو ملفات PDF فقط.'));
  }
});

function isPdfUpload(file) {
  const ext = path.extname((file && file.originalname) || '').toLowerCase();
  return ALLOWED_DOCUMENT_EXTS.has(ext);
}

// PDFs are stored byte-for-byte (no re-encoding) after a magic-number check.
function savePdfDocument(file, targetDir) {
  const buffer = file && file.buffer;
  if (!buffer || buffer.length < 8 || buffer.subarray(0, 5).toString('latin1') !== '%PDF-') {
    throw new Error('الملف المرفوع ليس ملف PDF صالحاً.');
  }
  const rawExt = path.extname(file.originalname || '').toLowerCase();
  const rawStem = path.basename(file.originalname || 'document', rawExt)
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .replace(/_+/g, '_')
    .slice(0, 50) || 'document';
  const unique = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const filename = `${unique}-${rawStem}.pdf`;
  const destPath = path.resolve(targetDir, filename);
  if (!destPath.startsWith(targetDir + path.sep)) {
    throw new Error('مسار حفظ الملف غير آمن.');
  }
  fs.mkdirSync(targetDir, { recursive: true });
  fs.writeFileSync(destPath, buffer, { flag: 'wx' });
  return {
    filename,
    original_name: file.originalname || filename,
    original_bytes: buffer.length,
    compressed_bytes: buffer.length,
    stored_bytes: buffer.length
  };
}

// Every new image is an attachment directory with an immutable original,
// a separate display derivative and a small manifest. Publishing is a single
// directory rename, so galleries never see a half-written attachment.
const STUDY_IMAGE_NAME_RE = /^img-([a-f0-9]{32})-display\.webp$/;
const IMAGE_FORMAT_EXTS = { jpeg: ['.jpg', '.jpeg'], png: ['.png'], webp: ['.webp'], gif: ['.gif'], bmp: ['.bmp'] };

async function saveStudyImage(file, targetDir) {
  const ext = path.extname(file.originalname || '').toLowerCase();
  const input = sharp(file.buffer, { failOn: 'error', limitInputPixels: 100_000_000 });
  const metadata = await input.metadata();
  if (!IMAGE_FORMAT_EXTS[metadata.format]?.includes(ext)) {
    throw new Error('صيغة الصورة لا تطابق محتوى الملف.');
  }
  const id = crypto.randomBytes(16).toString('hex');
  const parent = path.join(targetDir, 'images');
  const staging = path.join(parent, `.staging-${id}`);
  const directory = path.join(parent, id);
  const originalFile = `original${ext}`;
  const filename = `img-${id}-display.webp`;
  const originalName = path.basename(file.originalname || originalFile).replace(/[\x00-\x1f\x7f]/g, '_').slice(0, 200) || originalFile;
  fs.mkdirSync(parent, { recursive: true });
  fs.mkdirSync(staging);
  try {
    fs.writeFileSync(path.join(staging, originalFile), file.buffer, { flag: 'wx' });
    const info = await input.rotate()
      .resize({ width: 2048, height: 2048, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 88, effort: 4, smartSubsample: true })
      .toFile(path.join(staging, 'display.webp'));
    const manifest = {
      version: 1, original_file: originalFile, display_file: 'display.webp',
      original_name: originalName, original_format: metadata.format,
      original_width: metadata.width, original_height: metadata.height,
      original_bytes: file.buffer.length, display_width: info.width,
      display_height: info.height, display_bytes: info.size
    };
    const manifestJson = JSON.stringify(manifest);
    fs.writeFileSync(path.join(staging, 'attachment.json'), manifestJson, { flag: 'wx' });
    fs.renameSync(staging, directory);
    return { filename, image_directory: directory, original_bytes: file.buffer.length, compressed_bytes: info.size || 0,
      stored_bytes: file.buffer.length + (info.size || 0) + Buffer.byteLength(manifestJson) };
  } catch (err) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw err;
  }
}

// Resolve only generated attachment IDs and regular files. If a manifest was
// lost, recover an unambiguous original by its fixed filename rather than
// silently returning the derivative as an original.
function getStudyImageFiles(studyDir, filename) {
  const match = STUDY_IMAGE_NAME_RE.exec(filename);
  if (!match) return null;
  const id = match[1];
  const directory = path.join(studyDir, 'images', id);
  try {
    if (!fs.lstatSync(directory).isDirectory()) return null;
    const entries = fs.readdirSync(directory, { withFileTypes: true });
    const originals = entries.filter(entry => entry.isFile() && /^original\.[a-z]+$/.test(entry.name)
      && ALLOWED_IMAGE_EXTS.has(path.extname(entry.name).toLowerCase()));
    const displayEntry = entries.find(entry => entry.isFile() && entry.name === 'display.webp');
    let manifest = {};
    try { manifest = JSON.parse(fs.readFileSync(path.join(directory, 'attachment.json'), 'utf8')); } catch (_) {}
    const originalEntry = originals.length === 1 ? originals[0] : null;
    const originalPath = originalEntry ? path.join(directory, originalEntry.name) : null;
    const displayPath = displayEntry ? path.join(directory, displayEntry.name) : null;
    const originalName = typeof manifest.original_name === 'string'
      ? path.basename(manifest.original_name).replace(/[\x00-\x1f\x7f]/g, '_').slice(0, 200) : '';
    return { id, directory, originalPath, displayPath,
      originalFile: originalEntry?.name || null,
      originalName: originalName || (originalEntry ? `image-${id}${path.extname(originalEntry.name)}` : null), manifest };
  } catch (err) {
    if (err.code !== 'ENOENT') console.warn('Image attachment lookup warning:', err.message);
    return null;
  }
}

const brandingStorage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    try {
      fs.mkdirSync(BRANDING_DIR, { recursive: true });
      cb(null, BRANDING_DIR);
    } catch (err) {
      cb(err);
    }
  },
  filename: (_req, file, cb) => {
    const rawExt = path.extname(file.originalname || '').toLowerCase();
    const safeExt = ALLOWED_BRANDING_EXTS.has(rawExt) ? rawExt : '.png';
    const prefix = file.fieldname === 'letterhead' ? 'letterhead' : 'logo';
    const unique = `${Date.now()}-${crypto.randomBytes(5).toString('hex')}`;
    cb(null, `${prefix}-${unique}${safeExt}`);
  }
});

const uploadBrandingAssets = multer({
  storage: brandingStorage,
  limits: { fileSize: 15 * 1024 * 1024, files: 2 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (ALLOWED_BRANDING_EXTS.has(ext) && ALLOWED_BRANDING_MIMES.has((file.mimetype || '').toLowerCase())) {
      return cb(null, true);
    }
    return cb(new Error('يُسمح فقط برفع صور اللوجو أو الفورمة بصيغة PNG أو JPG أو WEBP.'));
  }
});

// ─── Real-Time Server-Sent Events (SSE) Bus ─────────────────────────────────
// Streams are bound to the session that opened them; see lib/realtime.js.
async function shouldDeliverSseEvent(meta, eventName, payload) {
  if (meta.role !== 'doctor' || !meta.strictProviderPrivacy) return true;
  const scope = { userId: Number(meta.userId), strict: true };
  const studyId = parsePositiveId(payload.study_id || (/^study:/.test(eventName) ? payload.id : null));
  if (studyId) {
    const study = await db.get('SELECT performing_provider_id, assigned_doctor_id FROM studies WHERE id = ?', [studyId]);
    return Boolean(study && providerScopeAllows(scope, study));
  }
  const patientId = parsePositiveId(payload.patient_id);
  if (patientId) return patientHasProviderVisibleStudy(patientId, scope);
  const hasPatientIdentifiers = ['patient_id', 'study_id', 'patient_code', 'full_name', 'accession_number', 'study_name']
    .some(key => payload[key] !== undefined && payload[key] !== null);
  if (hasPatientIdentifiers || /^(study|patient|approval|pacs|finance|expense|physio):/.test(eventName)) return false;
  return true;
}
const { sseClients, broadcastEvent, subscribeEvents, closeEventStreams, setStrictProviderPrivacy } = createEventBus({
  db,
  shouldDeliver: shouldDeliverSseEvent
});

// ─── Authentication, HTTP-Only Sessions & RBAC Guards ──────────────────────

const SESSION_COOKIE_NAME = 'ris_session';
const SESSION_TTL_SECONDS = 12 * 60 * 60; // 12 hours
const LOGIN_RATE_WINDOW_MS = 10 * 60 * 1000; // 10 minutes
const LOGIN_MAX_ATTEMPTS = 12;
const LOGIN_MAX_ATTEMPTS_PER_IP = 60;
const loginAttemptsMap = new Map();
const ipLoginAttemptsMap = new Map();
// Verified against when the username does not exist (timing equalization).
const DUMMY_PASSWORD_HASH = db.hashPassword(crypto.randomBytes(16).toString('hex'));
const MIN_PASSWORD_LENGTH = 8;

function passwordPolicyError(password) {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH || password.length > 128) {
    return `كلمة المرور يجب أن تكون ${MIN_PASSWORD_LENGTH} أحرف على الأقل (وحتى 128 حرفاً).`;
  }
  if (password.toLowerCase() === db.WELL_KNOWN_DEFAULT_PASSWORD) {
    return 'لا يمكن استخدام كلمة المرور الافتراضية المعروفة.';
  }
  return null;
}
const pinAttemptsMap = new Map();

function parseCookies(req) {
  const header = req.headers.cookie;
  const parsed = {};
  if (!header || typeof header !== 'string') return parsed;
  for (const part of header.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (!key) continue;
    try {
      parsed[key] = decodeURIComponent(val);
    } catch (_) {
      parsed[key] = val;
    }
  }
  return parsed;
}

function isSecureRequest(req) {
  return req.secure;
}

function setSessionCookie(req, res, rawToken, maxAgeSeconds = SESSION_TTL_SECONDS) {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(rawToken)}`,
    'Path=/',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
    'HttpOnly'
  ];
  if (isSecureRequest(req)) {
    parts.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(req, res) {
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'Max-Age=0',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
    'HttpOnly'
  ];
  if (isSecureRequest(req)) {
    parts.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

function extractRawSessionToken(req) {
  const cookies = parseCookies(req);
  if (cookies[SESSION_COOKIE_NAME]) {
    return cookies[SESSION_COOKIE_NAME];
  }
  const authHeader = String(req.headers.authorization || '');
  if (authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  return '';
}

function getHomeRouteForRole(role) {
  if (role === 'admin') return '/admin.html';
  if (role === 'doctor') return '/doctor.html';
  return '/index.html';
}

async function resolveSessionUser(req) {
  if (req._sessionResolved) return req.user || null;
  req._sessionResolved = true;
  const rawToken = extractRawSessionToken(req);
  if (!rawToken || rawToken.length < 32) {
    req.user = null;
    return null;
  }
  const tokenHash = db.hashSessionToken(rawToken);
  const row = await db.get(
    `SELECT u.id, u.username, u.full_name, u.role, u.is_active, u.must_change_password, s.token_hash
     FROM user_sessions s
     INNER JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ?
       AND s.expires_at > datetime('now')
       AND u.is_active = 1
     LIMIT 1`,
    [tokenHash]
  );
  if (!row) {
    req.user = null;
    return null;
  }
  req.sessionTokenHash = row.token_hash;
  req.user = {
    id: row.id,
    username: row.username,
    full_name: row.full_name,
    role: row.role,
    is_active: row.is_active,
    must_change_password: false // Compatibility field: password changes are voluntary.
  };
  return req.user;
}

async function requireAuth(req, res, next) {
  try {
    const user = await resolveSessionUser(req);
    if (!user) {
      return res.status(401).json({ error: 'يرجى تسجيل الدخول للمتابعة.', code: 'UNAUTHENTICATED' });
    }
    return next();
  } catch (err) {
    console.error('requireAuth error:', err);
    return res.status(500).json({ error: 'تعذر التحقق من جلسة المستخدم.' });
  }
}

function requireRoles(...allowedRoles) {
  return async (req, res, next) => {
    try {
      const user = await resolveSessionUser(req);
      if (!user) {
        return res.status(401).json({ error: 'يرجى تسجيل الدخول للمتابعة.', code: 'UNAUTHENTICATED' });
      }
      if (!allowedRoles.includes(user.role)) {
        return res.status(403).json({ error: 'ليس لديك صلاحية تنفيذ هذا الإجراء.', code: 'FORBIDDEN' });
      }
      return next();
    } catch (err) {
      console.error('requireRoles error:', err);
      return res.status(500).json({ error: 'تعذر التحقق من صلاحيات المستخدم.' });
    }
  };
}

// ─── Granular patient-record permissions (server-side enforcement) ─────────
// Resolves the caller's effective map from the role defaults plus the
// administrator-set overrides stored on the user row. Cached per request only.
// NOTE: the resolved map is cached in a WeakMap keyed by the request's user
// object — never on the object itself, which /api/me serializes verbatim.
const recordPermissionCache = new WeakMap();
async function resolveUserRecordPermissions(user) {
  if (!user || !user.id) return recordPermissions.resolveEffectivePermissions('reception', '{}');
  const cached = recordPermissionCache.get(user);
  if (cached) return cached;
  const row = await db.getUserRecordPermissions(user.id);
  const effective = recordPermissions.resolveEffectivePermissions(
    (row && row.role) || user.role,
    row ? row.record_permissions_json : '{}'
  );
  // The account's own clinical department (polyclinic boundary). Kept next to
  // the permissions because both are needed to decide what a doctor may read.
  Object.defineProperty(effective, 'department', {
    value: row ? recordPermissions.normalizeDepartment(row.department) : '',
    enumerable: false
  });
  recordPermissionCache.set(user, effective);
  return effective;
}

async function getRecordContext() {
  const settings = await db.getCenterSettings();
  const facilityMode = settings.facility_mode || settings.facility_type || 'radiology';
  return { settings, facilityMode };
}

// Builds a guard that answers 403 (Arabic, explicit code) when the caller lacks
// a record permission. Runs AFTER requireAuth so req.user is resolved.
function requireRecordPermission(permissionKey) {
  return async (req, res, next) => {
    try {
      const user = await resolveSessionUser(req);
      if (!user) {
        return res.status(401).json({ error: 'يرجى تسجيل الدخول للمتابعة.', code: 'UNAUTHENTICATED' });
      }
      const effective = await resolveUserRecordPermissions(user);
      if (!recordPermissions.hasPermission(effective, permissionKey)) {
        const meta = recordPermissions.RECORD_PERMISSIONS[permissionKey];
        return res.status(403).json({
          error: `ليس لديك صلاحية «${meta ? meta.label_ar : permissionKey}» على ملف المريض. راجع مدير النظام.`,
          code: 'RECORD_PERMISSION_DENIED',
          permission: permissionKey
        });
      }
      return next();
    } catch (err) {
      console.error('requireRecordPermission error:', err);
      return res.status(500).json({ error: 'تعذر التحقق من صلاحيات ملف المريض.' });
    }
  };
}

// ─── Attachment scope ────────────────────────────────────────────────────────
// ONE gate for every attachment surface (patient list, byte delivery, metadata
// update, delete and the Word relay). An attachment inherits the department of
// the study it is linked to, so a doctor who cannot open that department must
// not read its bytes, its title or its notes — regardless of which route asks.
//
// Cross-department READS are allowed only with view_cross_department; that
// grant never implies a write or a download.
async function resolveRecordScopeFor(user) {
  const effective = await resolveUserRecordPermissions(user);
  const { facilityMode } = await getRecordContext();
  return recordPermissions.createRecordScope({
    facilityMode,
    effectivePermissions: effective,
    userDepartment: effective.department || ''
  });
}

// Returns the attachment row when the caller may see it, else throws.
// `purpose` is 'read' (list/preview) or 'write' (rename/delete).
async function assertAttachmentScope(row, user, { purpose = 'read' } = {}) {
  if (!row) throw financeError(404, 'المرفق غير موجود.');
  // purpose === 'read'  → department boundary + licence (view_cross_department
  //                       may widen it)
  // purpose === 'write' → the stricter write predicate; the cross-department
  //                       read grant never implies it
  const scope = await resolveRecordScopeFor(user);
  if (!row.study_id) {
    // Unlinked documents belong to the patient card itself, not to a
    // department; the patient-visibility check is the control for those.
    return { row, scope, department: '' };
  }
  const study = await db.get(
    'SELECT id, modality, clinical_data_json FROM studies WHERE id = ?',
    [Number(row.study_id)]
  );
  if (!study) return { row, scope, department: '' };
  let clinical = {};
  try { clinical = JSON.parse(study.clinical_data_json || '{}'); } catch (_) { clinical = {}; }
  const description = scope.describeStudy(study, clinical);
  if (!description.content_visible) {
    throw Object.assign(
      financeError(403, 'هذا المستند يخص قسماً آخر؛ لا تملك صلاحية الوصول إليه.'),
      { code: 'RECORD_DEPARTMENT_DENIED', department: description.department }
    );
  }
  // Rename/delete is a WRITE. `view_cross_department` widens reads only, so a
  // cross-department reader must not be able to retitle or remove a document
  // that belongs to a department they cannot write.
  if (purpose === 'write' && !scope.canWriteDepartment(description.department)) {
    throw Object.assign(
      financeError(403, 'لا تملك صلاحية تعديل مستند في قسم آخر.'),
      { code: 'RECORD_DEPARTMENT_DENIED', department: description.department }
    );
  }
  return { row, scope, department: description.department };
}

// Cheap inline check for routes that already resolved the caller with
// requireAuth. Used where a *delivery* action (print / share) needs the
// granular permission but the record permission middleware chain is too broad.
// Some routes record WHY a request was refused (document_print_denied,
// document_share_denied, ...) AFTER this helper returns null. Writing the
// response here would commit the 403 to the client before that audit row
// exists, so a caller that reads the audit log immediately after the 403 sees
// nothing. The refusal payload is therefore stashed on req and emitted by
// denyRecordPermissionInline() once the handler's audit write has finished.
function buildRecordPermissionDenial(req, permissionKey) {
  const user = req.user || null;
  if (!user) {
    return { status: 401, body: { error: 'يرجى تسجيل الدخول للمتابعة.', code: 'UNAUTHENTICATED' } };
  }
  const meta = recordPermissions.RECORD_PERMISSIONS[permissionKey];
  return {
    status: 403,
    body: {
      error: `ليس لديك صلاحية «${meta ? meta.label_ar : permissionKey}». راجع مدير النظام.`,
      code: 'RECORD_PERMISSION_DENIED',
      permission: permissionKey
    }
  };
}

/** Emits a stashed refusal, or 403s if the caller forgot to resolve it. */
function denyRecordPermissionInline(req, res, permissionKey) {
  const denial = req.recordPermissionDenial || buildRecordPermissionDenial(req, permissionKey);
  req.recordPermissionDenial = null;
  if (!res.headersSent) res.status(denial.status).json(denial.body);
  return undefined;
}

/**
 * Write authority over an EXISTING note.
 *
 * Delegates to the canonical rule in lib/medical-record.js so the pre-flight
 * check here and the check repeated inside the write transaction are the SAME
 * rule. A study-linked note is governed by its owning study — never by its
 * stored `department` label, and never by a snapshot taken before a concurrent
 * reclassification. A note whose owning study has been deleted keeps that
 * owner's authority and is refused, rather than downgraded to a standalone note.
 *
 * Returns `{ status, body }` to refuse, or null to allow.
 */
async function authorizeNoteMutation(req, noteRow, scope) {
  const writeScope = scope || await resolveRecordScopeFor(req.user);
  const decision = medicalRecord.evaluateNoteWriteAuthority(noteRow, writeScope);
  if (decision.allowed) return null;
  return {
    status: decision.status,
    body: {
      error: decision.error,
      code: decision.code,
      ...(decision.department ? { department: decision.department } : {})
    }
  };
}

/**
 * Narrows a flat note list (the standalone notes endpoint) exactly the way
 * `restrictToCurrentVisit` narrows the projection, so the two read paths cannot
 * disagree about which visits the caller may see.
 *
 * Without `view_previous_visits` a caller is confined to the ONE visit they are
 * working on: the study named by `?study_id=`, and only when it belongs to this
 * patient. No study context means no authorized window at all, which yields no
 * notes rather than the patient's whole history.
 */
async function restrictNotesToCurrentVisit(req, patientId, notes) {
  const permissions = req.recordPermissions || {};
  if (recordPermissions.hasPermission(permissions, 'view_previous_visits')) return notes;
  const selectedId = parsePositiveId(req.query.study_id);
  if (!selectedId) return [];
  const selected = await db.get(
    `SELECT id, visit_id, performing_provider_id, assigned_doctor_id
     FROM studies WHERE id = ? AND patient_id = ?`,
    [selectedId, patientId]
  );
  // A study id that is not this patient's — or not a study at all — grants no
  // window. Fail closed.
  if (!selected) return [];
  // A doctor must also be allowed to OPEN the selected study under the provider
  // privacy policy. Without this, a study they cannot read on the worklist would
  // still open a visit window here. Uses the shared predicate, so an unassigned
  // study follows the same strict/non-strict rule as every other study read.
  const providerScope = await studyProviderScope(req.user);
  if (!providerScopeAllows(providerScope, selected)) return [];
  const visitKey = selected.visit_id ? Number(selected.visit_id) : Number(selected.id);
  const allowedStudyIds = new Set((await db.all(
    `SELECT id FROM studies WHERE patient_id = ? AND COALESCE(visit_id, id) = ?`,
    [patientId, visitKey]
  )).map((row) => Number(row.id)));
  if (!allowedStudyIds.size) return [];
  return notes.filter((note) => {
    // Same rule as the projection: a study-linked note follows its STUDY, an
    // unlinked note follows the visit it was written in.
    if (note.study_id) return allowedStudyIds.has(Number(note.study_id));
    return Number(note.visit_id) === visitKey;
  });
}

async function requireRecordPermissionInline(req, res, permissionKey) {
  const user = await resolveSessionUser(req);
  if (!user) {
    req.recordPermissionDenial = buildRecordPermissionDenial(req, permissionKey);
    return null;
  }
  const effective = await resolveUserRecordPermissions(user);
  if (!recordPermissions.hasPermission(effective, permissionKey)) {
    // NB: not written to the response yet — see the comment above.
    req.recordPermissionDenial = buildRecordPermissionDenial(req, permissionKey);
    return null;
  }
  // A granted request must never inherit a refusal from an earlier attempt.
  req.recordPermissionDenial = null;
  return effective;
}

// Resolves the caller's permissions AND the license-derived facility mode once
// per request, and stashes them for the handler.
async function loadRecordAccess(req, res, next) {
  try {
    const user = await resolveSessionUser(req);
    if (!user) {
      return res.status(401).json({ error: 'يرجى تسجيل الدخول للمتابعة.', code: 'UNAUTHENTICATED' });
    }
    req.recordPermissions = await resolveUserRecordPermissions(user);
    req.recordFacility = await getRecordContext();
    return next();
  } catch (err) {
    console.error('loadRecordAccess error:', err);
    return res.status(500).json({ error: 'تعذر تجهيز صلاحيات ملف المريض.' });
  }
}

// Paid add-on gate: the feature key must be baked into the currently-active
// signed license payload (licensing.features). Basic / trial / legacy licenses
// resolve to false by default, so every gated endpoint answers
// 403 FEATURE_NOT_LICENSED until the vendor issues an upgraded key.
const LICENSE_FEATURE_MESSAGES_AR = Object.freeze({
  prior_studies_archive: 'ميزة «أرشيف الفحوصات السابقة والتصوير بالموبايل» غير مفعّلة في ترخيص المنشأة الحالي. هذه إضافة مدفوعة (Pro Add-on) — يرجى التواصل مع المزود لإصدار مفتاح تفعيل يشمل الميزة.'
});

function requireLicensedFeature(featureKey) {
  const deniedMessage = LICENSE_FEATURE_MESSAGES_AR[featureKey]
    || `الميزة المطلوبة (${featureKey}) غير مفعّلة في ترخيص المنشأة الحالي.`;
  return async (_req, res, next) => {
    try {
      const state = await db.getSystemLicenseState();
      if (state.is_active && licensing.hasLicensedFeature(state.features, featureKey)) {
        return next();
      }
      return res.status(403).json({
        error: deniedMessage,
        code: 'FEATURE_NOT_LICENSED',
        feature: featureKey,
        license_status: state.status
      });
    } catch (err) {
      console.error('requireLicensedFeature error:', err);
      return res.status(500).json({ error: 'تعذر التحقق من ميزات الترخيص.' });
    }
  };
}

// Zero-Trust guard: protects any data-edit / status / cancel / reschedule / delete
// path. Allows the request ONLY if a valid manager_pin is supplied (in the body
// as manager_pin, or in the x-manager-pin header — never in the URL, where it
// would leak into logs and browser history) OR the session user has the
// admin role. Otherwise returns 403 Forbidden.
async function requireManagerPin(req, res, next) {
  try {
    const user = await resolveSessionUser(req);
    if (user && user.role === 'admin') {
      req.manager = user;
      req.managerAuthorization = { method: 'admin_session', manager_id: user.id };
      return next();
    }
    const raw = (req.body && req.body.manager_pin)
      || req.headers['x-manager-pin'];
    const supplied = typeof raw === 'string' ? raw.trim() : '';
    if (!supplied) {
      return res.status(403).json({ error: 'هذا الإجراء محجوز للمدیر. أدخل رمز المدير أو سجّل دخول كمدير.', code: 'MANAGER_PIN_REQUIRED' });
    }
    const pinRateKey = req.ip || 'local';
    if (checkLoginRateLimit(pinRateKey, pinAttemptsMap).blocked) {
      return res.status(429).json({ error: 'تم تجاوز الحد المسموح لمحاولات رمز المدير.', code: 'MANAGER_PIN_RATE_LIMIT' });
    }
    // Reserve before awaiting the database so parallel guesses cannot all pass the limit.
    recordRateAttempt(pinRateKey, pinAttemptsMap);
    if (!(await db.isManagerPinSet())) {
      return res.status(403).json({ error: 'لم يتم تعيين رمز المدير في إعدادات المركز.', code: 'MANAGER_PIN_NOT_SET' });
    }
    if (!(await db.verifyManagerPin(supplied))) {
      return res.status(403).json({ error: 'رمز المدير غير صحيح.', code: 'MANAGER_PIN_INVALID' });
    }
    clearFailedLogin(pinRateKey, pinAttemptsMap);
    // A shared center PIN is not linked to any individual manager account.
    req.managerAuthorization = { method: 'shared_manager_pin', manager_id: null };
    return next();
  } catch (err) {
    console.error('requireManagerPin error:', err);
    return res.status(500).json({ error: 'تعذر التحقق من رمز المدير.' });
  }
}

function checkLoginRateLimit(key, attempts = loginAttemptsMap, maxAttempts = LOGIN_MAX_ATTEMPTS) {
  const now = Date.now();
  const entry = attempts.get(key);
  if (!entry || now - entry.windowStart > LOGIN_RATE_WINDOW_MS) {
    return { blocked: false };
  }
  if (entry.count >= maxAttempts) {
    return { blocked: true, retryAfterSec: Math.ceil((LOGIN_RATE_WINDOW_MS - (now - entry.windowStart)) / 1000) };
  }
  return { blocked: false };
}

function recordRateAttempt(key, attempts = loginAttemptsMap) {
  const now = Date.now();
  const entry = attempts.get(key);
  if (!entry || now - entry.windowStart > LOGIN_RATE_WINDOW_MS) {
    attempts.set(key, { count: 1, windowStart: now });
  } else {
    entry.count += 1;
  }
  if (attempts.size > 2000) {
    for (const [k, v] of attempts.entries()) {
      if (now - v.windowStart > LOGIN_RATE_WINDOW_MS) attempts.delete(k);
    }
  }
}

function clearFailedLogin(key, attempts = loginAttemptsMap) {
  attempts.delete(key);
}

// A successful login gives back only its own reservation in the per-IP budget,
// so one valid account cannot reset the counter for guesses against others.
function releaseIpLoginAttempt(key) {
  const entry = ipLoginAttemptsMap.get(key);
  if (!entry) return;
  entry.count -= 1;
  if (entry.count <= 0) ipLoginAttemptsMap.delete(key);
}

// Derive a separate unguessable CSRF value from the HTTP-only session secret.
// The cookie itself is never exposed to JavaScript or sent in this header.
function sessionCsrfToken(rawToken) {
  return crypto.createHash('sha256').update('ris-csrf-v1:').update(rawToken).digest('hex');
}
function matchingRequestOrigin(req) {
  try {
    // Do not use X-Forwarded-Host, even when a proxy is trusted. Proxies must
    // preserve Host; RIS_PUBLIC_ORIGIN is preferred for a fixed deployment.
    const expected = publicOrigin || new URL(`${req.protocol}://${req.get('host')}`).origin;
    const origin = req.get('origin');
    const referer = req.get('referer');
    if (!origin && !referer) return false;
    if (origin) {
      const parsed = new URL(origin);
      if (origin !== parsed.origin || parsed.origin !== expected) return false;
    }
    if (referer && new URL(referer).origin !== expected) return false;
    return true;
  } catch (_) { return false; }
}
async function verifySameOriginMutation(req, res, next) {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return next();
  if (/^Bearer\s+wlt_[0-9a-f]{64}$/i.test(String(req.headers.authorization || '').trim())) {
    return next();
  }
  // Login itself needs origin and a non-simple header to prevent login CSRF.
  const cookieToken = parseCookies(req)[SESSION_COOKIE_NAME];
  try {
    const user = cookieToken ? await resolveSessionUser(req) : null;
    if (user || req.path === '/login') {
      if (!matchingRequestOrigin(req)) return res.status(403).json({ error: 'مصدر الطلب غير صالح.', code: 'CSRF_ORIGIN' });
      if (user) {
        const supplied = String(req.get('x-csrf-token') || '');
        const expected = sessionCsrfToken(cookieToken);
        if (!/^[0-9a-f]{64}$/.test(supplied) || !crypto.timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))) {
          return res.status(403).json({ error: 'رمز حماية الطلب غير صالح.', code: 'CSRF_TOKEN' });
        }
      } else if (req.get('x-requested-with') !== 'XMLHttpRequest') {
        return res.status(403).json({ error: 'طلب تسجيل الدخول غير صالح.', code: 'CSRF_HEADER' });
      }
    }
    return next();
  } catch (err) {
    console.error('CSRF session error:', err);
    return res.status(500).json({ error: 'تعذر التحقق من جلسة المستخدم.' });
  }
}

// Maintenance barrier: freeze new operations and drain all requests which could
// touch DB or managed files. A disconnected operation that never completes is
// deliberately not assumed safe; maintenance times out rather than guessing.
let maintenanceInProgress = false;
const activeRequests = new Set();
const drainListeners = new Set();
function releaseRequest(req) {
  if (!req || !req.maintenanceToken) return;
  activeRequests.delete(req.maintenanceToken);
  req.maintenanceToken = null;
  for (const listener of drainListeners) listener();
}
app.use((req, res, next) => {
  if (maintenanceInProgress) return res.status(503).json({ error: 'النظام قيد النسخ أو الاستعادة؛ أعد المحاولة بعد اكتمال العملية.' });
  const p = req.path;
  const dynamic = p.startsWith('/api/') || p === '/integrations/whatsapp' || p === '/' || ['/index.html', '/doctor.html', '/admin.html', '/login.html', '/approved-print.html',
    '/manifest.json', '/manifest.webmanifest', '/favicon.ico'].includes(p) || p.startsWith('/verify/') || p.startsWith('/app-icon-');
  if (dynamic) {
    req.maintenanceToken = {};
    activeRequests.add(req.maintenanceToken);
    res.once('finish', () => releaseRequest(req));
    // If a client disconnects, the handler may still be writing. Release only
    // when it eventually ends its response, not merely on socket close.
    const end = res.end;
    res.end = function (...args) {
      const result = end.apply(this, args);
      if (this.destroyed) releaseRequest(req);
      return result;
    };
  }
  next();
});
async function beginMaintenance(req) {
  if (maintenanceInProgress) throw Object.assign(new Error('عملية نسخ أو استعادة أخرى جارية.'), { status: 503 });
  maintenanceInProgress = true;
  releaseRequest(req);
  try {
    await new Promise((resolve, reject) => {
      if (!activeRequests.size) return resolve();
      const onDrain = () => { if (!activeRequests.size) { clearTimeout(timer); drainListeners.delete(onDrain); resolve(); } };
      const timer = setTimeout(() => { drainListeners.delete(onDrain); reject(Object.assign(new Error('تعذر انتظار الطلبات الجارية؛ أعد المحاولة أو أعد تشغيل الخادم إذا انقطع أحد الطلبات.'), { status: 503 })); }, 15000);
      drainListeners.add(onDrain);
    });
  } catch (err) { maintenanceInProgress = false; throw err; }
}
function endMaintenance() { maintenanceInProgress = false; }
// API responses carry patient data; never let the browser (or a proxy) keep a
// copy that outlives the session on a shared reception PC. Routes may still
// override this, e.g. the SSE stream.
app.use('/api', (_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});
// Signed callbacks participate in maintenance draining but precede JSON parsing.
whatsappCloud.registerWebhook(app, db);
// Check origin/session proof before accepting or parsing mutation bodies.
app.use('/api', verifySameOriginMutation);
app.use(express.json({ limit: '5mb' }));

// ─── Server-Side Protected HTML Pages (Before express.static) ───────────────

async function serveProtectedHtml(req, res, filename, allowedRoles) {
  try {
    const user = await resolveSessionUser(req);
    if (!user) {
      const nextTarget = filename === 'index.html' ? '' : `?next=${encodeURIComponent(`/${filename}`)}`;
      return res.redirect(302, `/login.html${nextTarget}`);
    }
    if (allowedRoles && !allowedRoles.includes(user.role)) {
      const deniedTag = filename.replace('.html', '');
      return res.redirect(302, `${getHomeRouteForRole(user.role)}?denied=${encodeURIComponent(deniedTag)}`);
    }
    res.setHeader('Cache-Control', 'no-store');
    const license = await db.getSystemLicenseState();
    if (!license.is_active) {
      res.setHeader('X-MedCore-License-Status', String(license.status || 'missing'));
      return res.sendFile(path.join(PUBLIC_DIR, 'activation.html'));
    }
    return res.sendFile(path.join(PUBLIC_DIR, filename));
  } catch (err) {
    console.error(`serveProtectedHtml (${filename}) error:`, err);
    return res.redirect(302, '/login.html');
  }
}

// ─── Installable App (PWA): Dynamic Manifest, Logo Icons & Service Worker ───
// The manifest and icons are generated from center_settings (name + uploaded
// logo) so the desktop/taskbar shortcut always carries the facility identity.

const APP_ICON_SIZES = new Set([32, 180, 192, 512]);
const appIconCache = new Map();
const FALLBACK_APP_ICON_SVG = Buffer.from(`
<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 64 64">
  <circle cx="32" cy="32" r="30" fill="#0F766E"/>
  <circle cx="32" cy="32" r="22" fill="none" stroke="#ffffff" stroke-opacity="0.55" stroke-width="2.4"/>
  <path d="M20 32H44M32 20V44" stroke="#ffffff" stroke-width="3.2" stroke-linecap="round"/>
  <circle cx="32" cy="32" r="4.5" fill="#ffffff"/>
</svg>`);

function resolvePublicAssetFile(assetUrl) {
  if (typeof assetUrl !== 'string' || !assetUrl.startsWith('/') || assetUrl.startsWith('//')) return null;
  let clean;
  try {
    clean = decodeURIComponent(assetUrl.split('?')[0]);
  } catch (_) {
    return null;
  }
  const managed = clean.startsWith('/uploads/branding/');
  const root = managed ? BRANDING_DIR : PUBLIC_DIR;
  const fullPath = managed ? path.resolve(root, clean.slice('/uploads/branding/'.length)) : path.resolve(root, `.${clean}`);
  if (!fullPath.startsWith(root + path.sep)) return null;
  try {
    return fs.statSync(fullPath).isFile() ? fullPath : null;
  } catch (_) {
    return null;
  }
}

async function renderAppIconPng(size, maskable) {
  const settings = await db.getCenterSettings();
  const logoFile = resolvePublicAssetFile(settings.logo_path);
  let mtime = 0;
  try { mtime = logoFile ? fs.statSync(logoFile).mtimeMs : 0; } catch (_) {}
  const cacheKey = `${logoFile || 'fallback'}:${mtime}:${size}:${maskable ? 1 : 0}`;
  if (appIconCache.has(cacheKey)) return appIconCache.get(cacheKey);

  const innerSize = Math.round(size * (maskable ? 0.7 : 0.86));
  const transparent = { r: 255, g: 255, b: 255, alpha: 0 };
  let logoPng;
  try {
    logoPng = await sharp(logoFile || FALLBACK_APP_ICON_SVG, { limitInputPixels: 100_000_000 })
      .resize(innerSize, innerSize, { fit: 'contain', background: transparent })
      .png()
      .toBuffer();
  } catch (_) {
    logoPng = await sharp(FALLBACK_APP_ICON_SVG)
      .resize(innerSize, innerSize, { fit: 'contain', background: transparent })
      .png()
      .toBuffer();
  }

  const radius = maskable ? 0 : Math.round(size * 0.2);
  const plate = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}"><rect width="${size}" height="${size}" rx="${radius}" ry="${radius}" fill="#ffffff"/></svg>`
  );
  const output = await sharp(plate)
    .composite([{ input: logoPng, gravity: 'center' }])
    .png()
    .toBuffer();

  if (appIconCache.size > 24) appIconCache.clear();
  appIconCache.set(cacheKey, output);
  return output;
}

async function sendAppIcon(res, size, maskable) {
  try {
    const png = await renderAppIconPng(size, maskable);
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'public, max-age=300');
    return res.send(png);
  } catch (err) {
    console.error('App icon render error:', err);
    return res.status(500).end();
  }
}

app.get('/app-icon-maskable-512.png', (_req, res) => sendAppIcon(res, 512, true));

app.get('/app-icon-:size.png', (req, res) => {
  const size = Number(req.params.size);
  if (!APP_ICON_SIZES.has(size)) return res.status(404).end();
  return sendAppIcon(res, size, false);
});
app.get('/favicon.ico', (_req, res) => sendAppIcon(res, 32, false));

app.get(['/manifest.json', '/manifest.webmanifest'], async (_req, res) => {
  try {
    const s = await db.getCenterSettings();
    const version = encodeURIComponent(String(s.updated_at || '1'));
    const fullName = [s.center_name_ar, s.center_name_en].filter(Boolean).join(' — ') || 'MedCore — Powered by MK';
    const shortName = String(s.center_name_en || s.center_name_ar || 'MedCore').slice(0, 24);
    res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.send(JSON.stringify({
      id: '/',
      name: fullName,
      short_name: shortName,
      description: `${s.center_name_ar || ''} — نظام الريسبشن وبوابة الطبيب والإدارة`.trim(),
      lang: 'ar',
      dir: 'rtl',
      start_url: '/',
      scope: '/',
      display: 'standalone',
      orientation: 'any',
      background_color: '#E2E8F0',
      theme_color: '#0F766E',
      icons: [
        { src: `/app-icon-192.png?v=${version}`, sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: `/app-icon-512.png?v=${version}`, sizes: '512x512', type: 'image/png', purpose: 'any' },
        { src: `/app-icon-maskable-512.png?v=${version}`, sizes: '512x512', type: 'image/png', purpose: 'maskable' }
      ],
      shortcuts: [
        { name: 'الريسبشن', url: '/', icons: [{ src: `/app-icon-192.png?v=${version}`, sizes: '192x192', type: 'image/png' }] },
        { name: 'بوابة الطبيب', url: '/doctor.html', icons: [{ src: `/app-icon-192.png?v=${version}`, sizes: '192x192', type: 'image/png' }] },
        { name: 'الإدارة والحسابات', url: '/admin.html', icons: [{ src: `/app-icon-192.png?v=${version}`, sizes: '192x192', type: 'image/png' }] }
      ]
    }));
  } catch (err) {
    console.error('GET /manifest.json error:', err);
    res.status(500).json({ error: 'تعذر إنشاء ملف التطبيق.' });
  }
});

// Minimal network-first service worker: makes the system installable and shows
// a friendly Arabic page when the local server is unreachable. Nothing is cached,
// so protected pages/data are never served stale.
const SERVICE_WORKER_SOURCE = `
const OFFLINE_HTML = '<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>الخادم غير متاح</title></head>'
  + '<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#E2E8F0;color:#0F172A;font-family:Tahoma,Arial,sans-serif">'
  + '<div style="background:#fff;border:1.5px solid #94A3B8;border-radius:14px;padding:28px 32px;max-width:440px;text-align:center">'
  + '<h1 style="font-size:20px;margin:0 0 10px">تعذر الاتصال بخادم المركز</h1>'
  + '<p style="color:#334155;line-height:1.8;margin:0 0 18px">تأكد أن جهاز الخادم يعمل وأنك متصل بنفس الشبكة المحلية، ثم أعد المحاولة.</p>'
  + '<button onclick="location.reload()" style="background:#0F766E;color:#fff;border:0;border-radius:10px;padding:10px 24px;font-size:15px;cursor:pointer">إعادة المحاولة</button>'
  + '</div></body></html>';
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (event) => {
  if (event.request.mode !== 'navigate') return;
  event.respondWith(fetch(event.request).catch(() => new Response(OFFLINE_HTML, {
    status: 503,
    headers: { 'Content-Type': 'text/html; charset=utf-8' }
  })));
});
`;

app.get('/sw.js', (_req, res) => {
  res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Service-Worker-Allowed', '/');
  res.send(SERVICE_WORKER_SOURCE);
});

// Legacy accession QR tokens never proved report authenticity. Keep old links
// explicitly retired, without looking up or disclosing patient information.
app.get('/api/studies/:id/verify-qr.png', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.status(410).json({ error: 'خدمة رمز التحقق القديمة متوقفة.' });
});
app.get('/verify/:accession', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.status(410).type('text').send('خدمة التحقق القديمة متوقفة. تواصل مع المركز مباشرة.');
});

app.get('/login.html', async (req, res) => {
  try {
    const user = await resolveSessionUser(req);
    if (user) {
      return res.redirect(302, getHomeRouteForRole(user.role));
    }
  } catch (_) {}
  res.setHeader('Cache-Control', 'no-store');
  return res.sendFile(path.join(PUBLIC_DIR, 'login.html'));
});

app.get(['/', '/index.html'], (req, res) => serveProtectedHtml(req, res, 'index.html', ['reception', 'admin']));
app.get('/approved-print.html', (req, res) => serveProtectedHtml(req, res, 'approved-print.html', ['doctor', 'reception', 'admin']));
app.get('/doctor.html', (req, res) => serveProtectedHtml(req, res, 'doctor.html', ['doctor', 'admin']));
app.get('/admin.html', (req, res) => serveProtectedHtml(req, res, 'admin.html', ['admin']));

app.get('/assets/*.html', (_req, res) => res.redirect(302, '/login.html'));

for (const [url, specifier] of [
  ['/vendor/html2canvas.js', 'html2canvas/dist/html2canvas.min.js'],
  ['/vendor/jspdf.js', 'jspdf/dist/jspdf.umd.min.js'],
  ['/vendor/pdf-lib.js', 'pdf-lib/dist/pdf-lib.min.js'],
  ['/vendor/pdfjs/pdf.min.mjs', 'pdfjs-dist/legacy/build/pdf.min.mjs'],
  ['/vendor/pdfjs/pdf.worker.min.mjs', 'pdfjs-dist/legacy/build/pdf.worker.min.mjs']
]) {
  const assetPath = require.resolve(specifier);
  app.get(url, (_req, res) => res.sendFile(assetPath, { maxAge: '1h' }));
}
// fflate's UMD bundle is not in the package "exports" map, so resolve it by path
// (served locally for the offline Word (.docx) importer in print-engine.js).
const fflateUmdPath = path.join(path.dirname(require.resolve('fflate/package.json')), 'umd', 'index.js');
app.get('/vendor/fflate.js', (_req, res) => res.sendFile(fflateUmdPath, { maxAge: '1h' }));
const pdfjsRoot = path.dirname(require.resolve('pdfjs-dist/package.json'));
for (const directory of ['cmaps', 'standard_fonts']) {
  app.use(`/vendor/pdfjs/${directory}`, express.static(path.join(pdfjsRoot, directory), { index: false, maxAge: '1h' }));
}
for (const [name, css] of [
  ['cairo', '@fontsource-variable/cairo/index.css'],
  ['inter', '@fontsource-variable/inter/index.css'],
  ['ibm-plex-mono', '@fontsource/ibm-plex-mono/400.css'],
  ['ibm-plex-sans-arabic', '@fontsource/ibm-plex-sans-arabic/400.css']
]) {
  const root = path.dirname(require.resolve(css));
  app.use(`/vendor/fonts/${name}`, express.static(root, { index: false, maxAge: '1h' }));
}

// Medical data must never be downloadable through the web server. The database,
// journals and backups live outside public/ by design; the guard below is
// defence in depth for misconfigured or migrated installations and also defeats
// symlink/junction escapes and case-insensitive name bypasses. It runs before
// every static mount, including the branding folder.
const publicGuard = createPublicGuard({ publicDir: PUBLIC_DIR });
const brandingGuard = createPublicGuard({ publicDir: BRANDING_DIR });

function notFoundStatic(res) {
  return res.status(404).type('text/plain; charset=utf-8').send('Not found');
}

app.use((req, res, next) => {
  if (req.path.startsWith('/api/')) return next();
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  const verdict = publicGuard.inspect(req.path);
  if (verdict.blocked) {
    try { systemLog.log('warn', 'static.blocked', { path: req.path, reason: verdict.reason }); } catch (_) {}
    return notFoundStatic(res);
  }
  next();
});

const serveBranding = [
  (req, res, next) => {
    if (brandingGuard.inspect(req.path).blocked) return notFoundStatic(res);
    next();
  },
  express.static(BRANDING_DIR, { index: false }),
  (_req, res) => res.sendStatus(404)
];
app.use('/uploads/branding', serveBranding);
app.use('/assets/uploads/branding', serveBranding);

// A completed migration only takes effect after a restart, so the running server
// keeps the OLD database open. Any record written now would silently disappear
// when the migrated copy is activated — block writes until the restart.
let storageActivationPending = false;
const STORAGE_ACTIVATION_MESSAGE = 'تم نقل بيانات المرضى إلى مسار جديد. أعد تشغيل الخادم (خدمة MedCoreService أو من لوحة الإدارة) لتفعيل المسار الجديد قبل تسجيل أي عملية.';

app.use((req, res, next) => {
  if (!storageActivationPending) return next();
  if (!String(req.path || '').startsWith('/api/')) return next();
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
  const allowed = ['/api/login', '/api/logout', '/api/me', '/api/ping'];
  if (allowed.includes(req.path) || req.path.startsWith('/api/admin/system/')) return next();
  res.setHeader('Cache-Control', 'no-store');
  return res.status(409).json({ error: STORAGE_ACTIVATION_MESSAGE, code: 'STORAGE_RESTART_REQUIRED' });
});

app.use(express.static(PUBLIC_DIR, { index: false }));
app.use('/assets', express.static(PUBLIC_DIR, { index: false }));

// Server-side activation gate: deny every mutating API operation unless the
// central server currently verifies a signed license. Keep authentication,
// activation, diagnostics and explicitly authorized backup/recovery available.
// Read-only GETs remain available for archival review and data export.
const LICENSE_LOCK_MUTATION_EXEMPTIONS = new Set([
  'POST /api/login',
  'POST /api/logout',
  'POST /api/license/activate',
  'POST /api/restore',
  'POST /api/restore/full',
  'POST /api/admin/backups/run-now'
]);
app.use('/api', async (req, res, next) => {
  const method = String(req.method || '').toUpperCase();
  if (['GET', 'HEAD', 'OPTIONS'].includes(method)) return next();
  const requestPath = String(req.originalUrl || req.path || '').split('?')[0];
  const pathKey = `${method} ${requestPath}`;
  if (LICENSE_LOCK_MUTATION_EXEMPTIONS.has(pathKey) || requestPath.startsWith('/api/admin/system/')) return next();
  try {
    const state = await db.getSystemLicenseState();
    if (state.is_active) return next();
    res.setHeader('Cache-Control', 'no-store');
    return res.status(423).json({
      error: state.message || 'يلزم تفعيل ترخيص صالح قبل إجراء عمليات سريرية أو مالية.',
      code: 'LICENSE_REQUIRED',
      license_status: state.status,
      hardware_id: state.hardware_id,
      facility_mode: state.facility_mode
    });
  } catch (err) {
    console.error('license mutation gate error:', err);
    return res.status(503).json({ error: 'تعذر التحقق من الترخيص؛ تم إيقاف العملية حفاظاً على البيانات.', code: 'LICENSE_CHECK_UNAVAILABLE' });
  }
});

// ─── Security & Sanitization Helpers ────────────────────────────────────────





function validateSqliteBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 100) {
    return 'الملف المرفوع صغير جداً أو تالف وليس قاعدة بيانات صالحة.';
  }
  const magic = buffer.subarray(0, 16).toString('utf8');
  if (magic !== 'SQLite format 3\u0000') {
    return 'صيغة الملف غير صحيحة؛ يجب رفع ملف قاعدة بيانات SQLite (.db) صالح.';
  }
  return null;
}

function verifySqliteFileIntegrity(filePath) {
  return new Promise((resolve, reject) => {
    const testDb = new sqlite3.Database(filePath, sqlite3.OPEN_READONLY, (openErr) => {
      if (openErr) {
        return reject(new Error('تعذر فتح ملف قاعدة البيانات المرفوع.'));
      }
      testDb.get('PRAGMA quick_check', [], (checkErr, row) => {
        testDb.close(() => {
          if (checkErr || !row || row.quick_check !== 'ok') {
            return reject(new Error('ملف قاعدة البيانات المرفوع تالف أو غير سليم.'));
          }
          resolve(true);
        });
      });
    });
  });
}


function getStudyUploadDir(patientId, studyId) {
  const pId = parsePositiveId(patientId);
  const sId = parsePositiveId(studyId);
  if (!pId || !sId) return null;
  const folderName = `patient_${pId}_study_${sId}`;
  const fullPath = path.resolve(UPLOADS_DIR, folderName);
  if (!fullPath.startsWith(UPLOADS_DIR + path.sep)) return null;
  return {
    folderName,
    relativePath: `uploads/${folderName}`,
    fullPath
  };
}

function ensureStudyUploadDir(patientId, studyId) {
  const info = getStudyUploadDir(patientId, studyId);
  if (!info) return null;
  fs.mkdirSync(info.fullPath, { recursive: true });
  return info;
}

// ─── Patient Archive Folder (compiled / merged PDFs saved by doctor & reception) ─

function getPatientArchiveDir(patientId) {
  const pId = parsePositiveId(patientId);
  if (!pId) return null;
  const folderName = `patient_${pId}_archive`;
  const fullPath = path.resolve(UPLOADS_DIR, folderName);
  if (!fullPath.startsWith(UPLOADS_DIR + path.sep)) return null;
  return {
    folderName,
    relativePath: `uploads/${folderName}`,
    fullPath
  };
}

function ensurePatientArchiveDir(patientId) {
  const info = getPatientArchiveDir(patientId);
  if (!info) return null;
  fs.mkdirSync(info.fullPath, { recursive: true });
  return info;
}

function listPatientArchives(patientId) {
  const info = getPatientArchiveDir(patientId);
  if (!info || !fs.existsSync(info.fullPath)) return [];
  try {
    const docs = [];
    for (const entry of fs.readdirSync(info.fullPath, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (!ALLOWED_DOCUMENT_EXTS.has(ext)) continue;
      const absFile = path.resolve(info.fullPath, entry.name);
      if (!absFile.startsWith(info.fullPath + path.sep)) continue;
      const stat = fs.statSync(absFile);
      docs.push({
        filename: entry.name,
        display_name: entry.name.replace(/^\d+-[0-9a-f]{8}-/, '') || entry.name,
        type: 'pdf',
        mime: 'application/pdf',
        url: `/api/patients/${patientId}/archives/${encodeURIComponent(entry.name)}`,
        size: stat.size,
        uploaded_at: stat.mtime.toISOString()
      });
    }
    docs.sort((a, b) => new Date(b.uploaded_at).getTime() - new Date(a.uploaded_at).getTime());
    return docs;
  } catch (err) {
    console.warn('listPatientArchives warning:', err.message);
    return [];
  }
}

function listStudyImages(study, strict = false) {
  const info = getStudyUploadDir(study.patient_id, study.id);
  if (!info || !fs.existsSync(info.fullPath)) return [];
  try {
    const images = [];
    // Legacy single-file images remain available as previews; their lost
    // pre-compression originals cannot be reconstructed or claimed as original.
    for (const entry of fs.readdirSync(info.fullPath, { withFileTypes: true })) {
      if (!entry.isFile() || !ALLOWED_IMAGE_EXTS.has(path.extname(entry.name).toLowerCase())) continue;
      const stat = fs.statSync(path.join(info.fullPath, entry.name));
      const url = `/api/studies/${study.id}/images/${encodeURIComponent(entry.name)}`;
      images.push({ filename: entry.name, url, display_url: url, display_path: entry.name,
        original_path: null, original_url: null, original_available: false, legacy: true,
        size: stat.size, uploaded_at: stat.mtime.toISOString() });
    }
    const imageRoot = path.join(info.fullPath, 'images');
    if (fs.existsSync(imageRoot)) {
      for (const entry of fs.readdirSync(imageRoot, { withFileTypes: true })) {
        if (!entry.isDirectory() || !/^[a-f0-9]{32}$/.test(entry.name)) continue;
        const filename = `img-${entry.name}-display.webp`;
        const files = getStudyImageFiles(info.fullPath, filename);
        if (!files) { if (strict) throw new Error('Invalid image attachment'); continue; }
        const displayStat = files.displayPath ? fs.statSync(files.displayPath) : null;
        const originalStat = files.originalPath ? fs.statSync(files.originalPath) : null;
        if (!displayStat && !originalStat) { if (strict) throw new Error('Image attachment files missing'); continue; }
        const url = `/api/studies/${study.id}/images/${encodeURIComponent(filename)}`;
        images.push({ filename, url, display_url: url, display_path: `images/${entry.name}/display.webp`,
          display_available: Boolean(displayStat), original_path: files.originalFile ? `images/${entry.name}/${files.originalFile}` : null,
          original_url: originalStat ? `${url}?quality=original` : null,
          original_available: Boolean(originalStat), original_name: files.originalName,
          original_size: originalStat?.size ?? null, legacy: false,
          size: displayStat?.size ?? 0, uploaded_at: (displayStat || originalStat).mtime.toISOString() });
      }
    }
    images.sort((a, b) => new Date(b.uploaded_at).getTime() - new Date(a.uploaded_at).getTime());
    return images;
  } catch (err) {
    if (strict) throw err;
    console.warn('listStudyImages warning:', err.message);
    return [];
  }
}

// PDF attachments live in the same unified study folder as the images but are
// listed separately so that every existing image consumer (gallery, lightbox,
// unified PDF export, ZIP images/) keeps receiving images only.
function listStudyDocuments(study, strict = false) {
  const info = getStudyUploadDir(study.patient_id, study.id);
  if (!info || !fs.existsSync(info.fullPath)) return [];
  try {
    const docs = [];
    for (const entry of fs.readdirSync(info.fullPath, { withFileTypes: true })) {
      if (!entry.isFile() || entry.name === 'comprehensive.pdf') continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (!ALLOWED_DOCUMENT_EXTS.has(ext)) continue;
      const absFile = path.resolve(info.fullPath, entry.name);
      if (!absFile.startsWith(info.fullPath + path.sep)) continue;
      const stat = fs.statSync(absFile);
      const displayName = entry.name.replace(/^\d+-[0-9a-f]{8}-/, '') || entry.name;
      docs.push({
        filename: entry.name,
        display_name: displayName,
        type: 'pdf',
        mime: 'application/pdf',
        url: `/api/studies/${study.id}/images/${encodeURIComponent(entry.name)}`,
        size: stat.size,
        uploaded_at: stat.mtime.toISOString()
      });
    }
    docs.sort((a, b) => new Date(b.uploaded_at).getTime() - new Date(a.uploaded_at).getTime());
    return docs;
  } catch (err) {
    if (strict) throw err;
    console.warn('listStudyDocuments warning:', err.message);
    return [];
  }
}

function resolveFinalPdfPath(study) {
  if (!study || typeof study.final_pdf_path !== 'string' || !study.final_pdf_path.trim()) return null;
  const directory = getStudyUploadDir(study.patient_id, study.id);
  if (!directory) return null;
  const normalized = study.final_pdf_path.trim().replace(/\\/g, '/').replace(/^uploads\//, '');
  if (!normalized || normalized.includes('..')) return null;
  const candidate = path.resolve(UPLOADS_DIR, ...normalized.split('/'));
  if (!candidate.startsWith(directory.fullPath + path.sep)) return null;
  return candidate;
}

function getApprovedPdfPath(study) {
  const revision = study.approved_pdf_revision;
  if (study.status !== 'completed' || !study.signed_at || typeof revision !== 'string' || !/^[a-f0-9-]{36}$/.test(revision)) return null;
  const directory = getStudyUploadDir(study.patient_id, study.id);
  if (!directory) return null;
  const linked = resolveFinalPdfPath(study);
  if (linked && fs.existsSync(linked)) return linked;
  const current = path.join(directory.fullPath, 'approved', revision, 'comprehensive.pdf');
  // Read older revision-bound approved PDFs, never the old mutable comprehensive.pdf.
  const legacy = path.join(directory.fullPath, 'approved', `${revision}.pdf`);
  return fs.existsSync(current) ? current : fs.existsSync(legacy) ? legacy : current;
}
function getComprehensivePdfPath(study) { return getApprovedPdfPath(study); }
function buildFinalPdfRelativePath(study, revision) {
  return `uploads/patient_${study.patient_id}_study_${study.id}/approved/${revision}/comprehensive.pdf`;
}
function getDraftPdfPath(study) {
  if (!/^[a-f0-9-]{36}$/.test(study.draft_pdf_revision || '') || study.status === 'completed' || study.status === 'cancelled') return null;
  const dir = getStudyUploadDir(study.patient_id, study.id);
  return dir ? path.join(dir.fullPath, 'drafts', `${study.draft_pdf_revision}.pdf`) : null;
}

function sanitizeStudyReport(study) {
  if (!study || typeof study.report_text !== 'string') return study;
  return { ...study, report_text: sanitizeHtml(study.report_text) };
}
function sanitizeStructuredTemplateJson(raw) {
  if (!raw) return '{}';
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    try { return JSON.stringify(raw).slice(0, 30000); } catch (_) { return '{}'; }
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return '{}';
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return JSON.stringify(parsed).slice(0, 30000);
      }
    } catch (_) { /* ignore */ }
  }
  return '{}';
}

function sanitizeTemplate(template) {
  if (!template) return template;
  let structured = {};
  if (template.structured_json) {
    try {
      const parsed = typeof template.structured_json === 'string'
        ? JSON.parse(template.structured_json)
        : template.structured_json;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) structured = parsed;
    } catch (_) { /* ignore */ }
  }
  return {
    ...template,
    template_scope: template.template_scope === 'personal' ? 'personal' : 'center',
    owner_user_id: template.owner_user_id ?? null,
    template_body: sanitizeHtml(template.template_body),
    structured_json: JSON.stringify(structured),
    structured
  };
}

function parseClinicalDataJson(raw) {
  if (!raw) return {};
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string') return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (_) {
    return {};
  }
}

function evaluateLabRowFlag(resultRaw, rangeRaw) {
  const resMatch = /-?\d+(?:\.\d+)?/.exec(String(resultRaw || '').replace(/,/g, '.'));
  if (!resMatch) return '';
  const val = Number(resMatch[0]);
  if (!Number.isFinite(val)) return '';
  const rangeStr = String(rangeRaw || '').replace(/,/g, '.').trim();
  if (!rangeStr) return '';

  const betweenMatch = /(-?\d+(?:\.\d+)?)\s*(?:[-–—~]|to|إلى)\s*(-?\d+(?:\.\d+)?)/i.exec(rangeStr);
  if (betweenMatch) {
    const low = Number(betweenMatch[1]);
    const high = Number(betweenMatch[2]);
    if (Number.isFinite(low) && Number.isFinite(high)) {
      const min = Math.min(low, high);
      const max = Math.max(low, high);
      if (val > max) return 'high';
      if (val < min) return 'low';
      return 'normal';
    }
  }
  const ltMatch = /^(?:<=?|<)\s*(-?\d+(?:\.\d+)?)/.exec(rangeStr);
  if (ltMatch) {
    const max = Number(ltMatch[1]);
    if (Number.isFinite(max)) return val > max ? 'high' : 'normal';
  }
  const gtMatch = /^(?:>=?|>)\s*(-?\d+(?:\.\d+)?)/.exec(rangeStr);
  if (gtMatch) {
    const min = Number(gtMatch[1]);
    if (Number.isFinite(min)) return val < min ? 'low' : 'normal';
  }
  return '';
}

function sanitizeClinicalDataJson(rawInput, fallbackJson = '{}') {
  if (rawInput === undefined) {
    return typeof fallbackJson === 'string' && fallbackJson.trim() ? fallbackJson : '{}';
  }
  const src = typeof rawInput === 'string' ? parseClinicalDataJson(rawInput) : (rawInput && typeof rawInput === 'object' ? rawInput : {});
  const out = {};

  const dept = cleanText(src.department || '', 20).toLowerCase();
  if (['radiology', 'lab', 'clinic', 'physio'].includes(dept)) out.department = dept;

  if (src.sample_type !== undefined) out.sample_type = cleanText(src.sample_type, 120);
  if (src.lab_comment !== undefined) out.lab_comment = cleanText(src.lab_comment, 1200);
  if (Array.isArray(src.lab_rows)) {
    out.lab_rows = src.lab_rows
      .slice(0, 80)
      .map(row => {
        if (!row || typeof row !== 'object') return null;
        const test_name = cleanText(row.test_name, 160);
        const result = cleanText(row.result, 80);
        const unit = cleanText(row.unit, 60);
        const normal_range = cleanText(row.normal_range, 100);
        if (!test_name && !result && !unit && !normal_range) return null;
        const computedFlag = evaluateLabRowFlag(result, normal_range);
        const rawFlag = cleanText(row.flag || '', 12).toLowerCase();
        const flag = computedFlag || (['normal', 'high', 'low'].includes(rawFlag) ? rawFlag : '');
        return { test_name, result, unit, normal_range, flag };
      })
      .filter(Boolean);
  }

  if (src.chief_complaint !== undefined) out.chief_complaint = cleanText(src.chief_complaint, 500);
  if (src.diagnosis !== undefined) out.diagnosis = cleanText(src.diagnosis, 600);
  if (src.follow_up !== undefined) out.follow_up = cleanText(src.follow_up, 300);
  if (src.clinical_notes !== undefined || src.clinic_notes !== undefined) {
    out.clinical_notes = cleanText(src.clinical_notes ?? src.clinic_notes, 1200);
  }
  if (src.vitals && typeof src.vitals === 'object') {
    out.vitals = {
      bp: cleanText(src.vitals.bp, 30),
      pulse: cleanText(src.vitals.pulse, 30),
      temp: cleanText(src.vitals.temp, 30),
      weight: cleanText(src.vitals.weight, 30),
      spo2: cleanText(src.vitals.spo2, 30)
    };
  }
  if (Array.isArray(src.medications)) {
    out.medications = src.medications
      .slice(0, 30)
      .map(med => {
        if (!med || typeof med !== 'object') return null;
        const drug_name = cleanText(med.drug_name || med.name, 160);
        const dosage = cleanText(med.dosage, 120);
        const frequency = cleanText(med.frequency, 140);
        const duration = cleanText(med.duration, 80);
        const notes = cleanText(med.notes, 200);
        if (!drug_name && !dosage && !frequency && !duration) return null;
        return { drug_name, dosage, frequency, duration, notes };
      })
      .filter(Boolean);
  }

  // Physiotherapy & Rehabilitation Assessment fields
  if (src.physio_diagnosis !== undefined) out.physio_diagnosis = cleanText(src.physio_diagnosis, 600);
  const rawSessionLabel = src.session_label !== undefined ? src.session_label : src.physio_session_label;
  if (rawSessionLabel !== undefined) out.session_label = cleanText(rawSessionLabel, 160);
  const rawPain = src.pain_scale !== undefined ? src.pain_scale : src.physio_pain_scale;
  if (rawPain !== undefined && rawPain !== null && rawPain !== '') {
    const ps = Math.round(Number(rawPain));
    if (Number.isFinite(ps) && ps >= 1 && ps <= 10) out.pain_scale = ps;
  }
  const rawRom = src.rom !== undefined ? src.rom : src.physio_rom;
  if (rawRom !== undefined) out.rom = cleanText(rawRom, 600);
  const rawStrength = src.muscle_strength !== undefined ? src.muscle_strength : src.physio_muscle_strength;
  if (rawStrength !== undefined) out.muscle_strength = cleanText(rawStrength, 300);
  const rawDevices = src.devices_used !== undefined ? src.devices_used : src.physio_devices;
  if (rawDevices !== undefined) {
    if (Array.isArray(rawDevices)) {
      out.devices_used = rawDevices.slice(0, 20).map(d => cleanText(d, 100)).filter(Boolean);
    } else {
      out.devices_used = cleanText(rawDevices, 600);
    }
  }
  const rawExercises = src.exercises !== undefined ? src.exercises : src.physio_exercises;
  if (rawExercises !== undefined) out.exercises = cleanText(rawExercises, 1200);
  const rawPlan = src.progress_plan !== undefined ? src.progress_plan : src.physio_plan;
  if (rawPlan !== undefined) out.progress_plan = cleanText(rawPlan, 1200);

  return JSON.stringify(out);
}

function attachStudyFolderMeta(study) {
  if (!study) return study;
  const info = getStudyUploadDir(study.patient_id, study.id);
  const images = listStudyImages(study);
  const documents = listStudyDocuments(study);
  const approvedPdf = getApprovedPdfPath(study);
  const hasFinalPdf = Boolean(approvedPdf && fs.existsSync(approvedPdf));
  const canonicalRelPath = hasFinalPdf
    ? (study.final_pdf_path || buildFinalPdfRelativePath(study, study.approved_pdf_revision))
    : null;
  const resolvedUid = study.study_instance_uid || studyInstanceUidFor(study);
  const viewerMeta = pacsService.buildViewerUrls({ ...study, study_instance_uid: resolvedUid });
  const pacsStatus = study.pacs_status || 'none';
  const totalAmount = Number.isFinite(Number(study.total_amount)) && Number(study.total_amount) > 0
    ? Number(study.total_amount)
    : (Number(study.price) || 0);
  const studyRem = Number(study.remaining_amount) || 0;
  const pkgRem = Number(study.package_remaining_amount) || 0;
  const effectiveRemaining = Math.round((studyRem + pkgRem) * 100) / 100;
  const providerId = study.performing_provider_id || study.assigned_doctor_id || null;
  const providerName = study.performing_provider_name || study.assigned_doctor_name || '';
  const printedCount = Number(study.receipt_printed_count) || 0;
  const imagesPurged = Boolean(Number(study.images_purged));
  return {
    ...sanitizeStudyReport(study),
    images_purged: imagesPurged,
    images_purged_at: study.images_purged_at || null,
    images_purged_notice_ar: imagesPurged
      ? 'ملف المريض والتقرير الطبي مكتملان، وتمت أرشفة الصور الخام تلقائياً لتوفير المساحة'
      : null,
    performing_provider_id: providerId,
    performing_provider_name: providerName,
    receipt_printed_count: printedCount,
    receipt_locked: printedCount > 0,
    total_amount: totalAmount,
    effective_remaining_amount: effectiveRemaining,
    clinical_data: parseClinicalDataJson(study.clinical_data_json),
    study_instance_uid: resolvedUid,
    pacs_status: pacsStatus,
    images_ready: pacsStatus === 'Images Ready',
    pacs_viewer_url: viewerMeta.viewerUrl,
    pacs_ohif_url: viewerMeta.ohifUrl,
    pacs_stone_url: viewerMeta.stoneUrl,
    pacs_viewer_type: viewerMeta.viewerType,
    folder_path: info ? info.relativePath : '',
    image_count: images.length,
    document_count: documents.length,
    final_pdf_path: canonicalRelPath,
    final_pdf_url: hasFinalPdf ? `/api/studies/${study.id}/comprehensive-pdf` : null,
    draft_pdf_url: getDraftPdfPath(study) && fs.existsSync(getDraftPdfPath(study)) ? `/api/studies/${study.id}/draft-pdf?v=${study.draft_pdf_revision}` : null,
    approved_pdf_url: hasFinalPdf
      ? `/api/studies/${study.id}/approved-pdf?v=${study.approved_pdf_revision}`
      : null,
    comprehensive_pdf_url: hasFinalPdf
      ? `/api/studies/${study.id}/comprehensive-pdf`
      : null
  };
}

function removeStudyUploadDir(patientId, studyId) {
  const info = getStudyUploadDir(patientId, studyId);
  if (!info) return;
  try {
    if (fs.existsSync(info.fullPath)) {
      fs.rmSync(info.fullPath, { recursive: true, force: true });
    }
  } catch (err) {
    console.warn('removeStudyUploadDir warning:', err.message);
  }
}

function stripHtmlToPlainText(html) {
  if (!html) return 'No radiology report recorded yet.';
  let text = '';
  const parser = new Parser({
    onopentag(name) { if (name === 'li') text += ' - '; if (name === 'br') text += '\n'; },
    ontext(value) { text += value; },
    onclosetag(name) { if (['p', 'div', 'h1', 'h2', 'h3', 'h4', 'li'].includes(name)) text += '\n'; }
  }, { decodeEntities: true });
  parser.end(sanitizeHtml(html));
  return text.replace(/\n{3,}/g, '\n\n').trim();
}

function buildStandaloneReportHtml(study, imageFilenames = [], settings = null) {
  const cfg = settings || db.DEFAULT_CENTER_SETTINGS;
  const safeReport = sanitizeHtml(study.report_text || '<p>Report pending radiologist sign-off.</p>');
  const genderEn = study.gender === 'أنثى' ? 'Female' : study.gender === 'ذكر' ? 'Male' : (study.gender || '—');
  const ageDisplay = study.age ? `${study.age} Yrs` : '—';
  const refDoctor = study.referring_doctor || 'Self / Not Specified';
  const studyDate = study.created_at ? study.created_at.slice(0, 10) : getTodayDateString();
  const imagesSection = imageFilenames.length > 0
    ? `<div style="margin-top:32px; page-break-before:auto;">
         <h3 style="font-size:13px; text-transform:uppercase; letter-spacing:0.06em; color:#0f766e; border-bottom:1px solid #cbd5e1; padding-bottom:4px; margin-bottom:12px;">
           ATTACHED EXAMINATION IMAGES (${imageFilenames.length})
         </h3>
         <div style="display:grid; grid-template-columns:repeat(2, 1fr); gap:14px;">
           ${imageFilenames.map((fn) => `
             <div style="border:1px solid #cbd5e1; padding:8px; border-radius:6px; background:#f8fafc; text-align:center;">
               <img src="images/${encodeURIComponent(fn)}" alt="${escapeHtmlServer(fn)}" style="max-width:100%; max-height:260px; object-fit:contain; display:block; margin:0 auto;">
               <div style="font-size:10px; color:#64748b; margin-top:6px; word-break:break-all;">${escapeHtmlServer(fn)}</div>
             </div>
           `).join('')}
         </div>
       </div>`
    : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Radiology Report - ${escapeHtmlServer(study.accession_number)}</title>
  <style>
    body { font-family: 'Segoe UI', Arial, sans-serif; color: #0f172a; margin: 0; padding: 28px; background: #f8fafc; }
    .sheet { max-width: 820px; margin: 0 auto; background: #fff; padding: 36px 40px; border: 1px solid #e2e8f0; border-radius: 8px; }
    table { width: 100%; border-collapse: collapse; margin: 18px 0 24px; font-size: 13px; }
    td { border: 1px solid #cbd5e1; padding: 7px 10px; }
    td.lbl { background: #f1f5f9; font-weight: 600; color: #475569; width: 18%; }
    h3 { font-size: 13px; color: #0f766e; letter-spacing: 0.05em; text-transform: uppercase; margin: 16px 0 6px; }
    p, li { font-size: 14px; line-height: 1.7; }
    ul { padding-left: 22px; }
    @media print { body { background: #fff; padding: 0; } .sheet { border: none; padding: 0; } }
  </style>
</head>
<body>
  <div class="sheet">
    <div style="display:flex; justify-content:space-between; align-items:flex-end; border-bottom:2px solid #0f172a; padding-bottom:14px;">
      <div>
        <div style="font-size:20px; font-weight:700;">${escapeHtmlServer(cfg.center_name_en || 'DIAGNOSTIC RADIOLOGY CENTER')}</div>
        <div style="font-size:12px; color:#475569; margin-top:2px;">${escapeHtmlServer(cfg.phones || 'Digital X-Ray · Multi-Slice CT · MRI · Ultrasound')}</div>
      </div>
      <div style="text-align:right; direction:rtl;">
        <div style="font-size:18px; font-weight:700; color:#0f766e;">${escapeHtmlServer(cfg.center_name_ar || 'مركز الأشعة التشخيصي')}</div>
        <div style="font-size:11.5px; color:#475569;">${escapeHtmlServer(cfg.tagline || 'الملف الموحد للفحص والتقرير الطبي')}</div>
      </div>
    </div>

    <table>
      <tr>
        <td class="lbl">Patient Name</td>
        <td style="font-weight:700;">${escapeHtmlServer(study.full_name)}</td>
        <td class="lbl">Patient ID</td>
        <td style="font-family:monospace;">${escapeHtmlServer(study.patient_code)}</td>
      </tr>
      <tr>
        <td class="lbl">Age / Gender</td>
        <td>${escapeHtmlServer(ageDisplay)} / ${escapeHtmlServer(genderEn)}</td>
        <td class="lbl">Accession No.</td>
        <td style="font-family:monospace;">${escapeHtmlServer(study.accession_number)}</td>
      </tr>
      <tr>
        <td class="lbl">Referring Doctor</td>
        <td>${escapeHtmlServer(refDoctor)}</td>
        <td class="lbl">Study Date</td>
        <td style="font-family:monospace;">${escapeHtmlServer(studyDate)}</td>
      </tr>
      <tr>
        <td class="lbl">Modality</td>
        <td style="font-weight:700; color:#0f766e;">${escapeHtmlServer(study.modality)}</td>
        <td class="lbl">Examination</td>
        <td style="font-weight:700;">${escapeHtmlServer(study.study_name)}</td>
      </tr>
    </table>

    <div style="text-align:center; margin-bottom:18px;">
      <strong style="font-size:15px; letter-spacing:0.08em; border-bottom:1px solid #cbd5e1; padding-bottom:4px;">RADIOLOGY REPORT</strong>
    </div>

    <div>${safeReport}</div>

    ${imagesSection}

    <div style="margin-top:42px; padding-top:16px; border-top:1px solid #cbd5e1; display:flex; justify-content:space-between; align-items:flex-end; font-size:11px; color:#64748b;">
      <div>
        <div>${escapeHtmlServer(cfg.address || '')}</div>
        <div>${escapeHtmlServer(cfg.center_name_en || 'Local RIS Unified Archive')} · ${escapeHtmlServer(new Date().toISOString())}</div>
      </div>
      <div style="text-align:center; min-width:200px;">
        <div style="height:36px; border-bottom:1px solid #334155; margin-bottom:6px;"></div>
        <div style="font-size:12.5px; font-weight:700; color:#0f172a;">${escapeHtmlServer(cfg.default_doctor_name || 'Consultant Radiologist')}</div>
        <div style="font-size:10.5px; color:#475569; margin-top:2px;">${escapeHtmlServer(cfg.default_doctor_title || 'Consultant Radiologist · Signature & Stamp')}</div>
      </div>
    </div>
  </div>
</body>
</html>`;
}

// ─── Authentication & Staff User Management APIs ────────────────────────────

const USERNAME_RE = /^[a-zA-Z0-9._-]{3,40}$/;

app.post('/api/login', async (req, res) => {
  try {
    const username = cleanText(req.body.username, 60).toLowerCase();
    const password = typeof req.body.password === 'string' ? req.body.password : '';

    if (!username || !password) {
      return res.status(400).json({ error: 'يرجى إدخال اسم المستخدم وكلمة المرور.' });
    }

    const rateKey = `${req.ip || 'local'}:${username}`;
    const ipRateKey = req.ip || 'local';
    const userCheck = checkLoginRateLimit(rateKey);
    const rateCheck = userCheck.blocked ? userCheck
      : checkLoginRateLimit(ipRateKey, ipLoginAttemptsMap, LOGIN_MAX_ATTEMPTS_PER_IP);
    if (rateCheck.blocked) {
      return res.status(429).json({
        error: `تم تجاوز الحد المسموح لمحاولات تسجيل الدخول. يرجى المحاولة بعد ${Math.ceil(rateCheck.retryAfterSec / 60)} دقيقة.`
      });
    }

    // Reserve synchronously before the first database await, including in-flight attempts.
    // The per-IP budget stops one password being sprayed across many usernames.
    recordRateAttempt(rateKey);
    recordRateAttempt(ipRateKey, ipLoginAttemptsMap);
    const userRow = await db.get(
      `SELECT id, username, password_hash, full_name, role, is_active, must_change_password
       FROM users
       WHERE LOWER(username) = LOWER(?)
       LIMIT 1`,
      [username]
    );

    // Always run one scrypt verification so response time does not reveal
    // whether the username exists.
    const passwordOk = db.verifyPassword(password, userRow ? userRow.password_hash : DUMMY_PASSWORD_HASH);
    if (!userRow || !passwordOk) {
      return res.status(401).json({ error: 'اسم المستخدم أو كلمة المرور غير صحيحة.' });
    }

    if (Number(userRow.is_active) !== 1) {
      return res.status(403).json({ error: 'تم تعطيل هذا الحساب من قِبل مدير النظام. تواصل مع الإدارة.' });
    }

    clearFailedLogin(rateKey);
    releaseIpLoginAttempt(ipRateKey);

    // Opportunistically clean expired sessions
    await db.run(`DELETE FROM user_sessions WHERE expires_at <= datetime('now')`);

    const rawToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = db.hashSessionToken(rawToken);
    const expiresAt = new Date(Date.now() + SESSION_TTL_SECONDS * 1000)
      .toISOString()
      .replace('T', ' ')
      .slice(0, 19);

    await db.run(
      `INSERT INTO user_sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)`,
      [tokenHash, userRow.id, expiresAt]
    );

    setSessionCookie(req, res, rawToken, SESSION_TTL_SECONDS);

    const safeUser = {
      id: userRow.id,
      username: userRow.username,
      full_name: userRow.full_name,
      role: userRow.role,
      is_active: userRow.is_active,
      must_change_password: false
    };

    res.setHeader('Cache-Control', 'no-store');
    res.json({
      csrf_token: sessionCsrfToken(rawToken),
      user: safeUser,
      redirect_to: getHomeRouteForRole(safeUser.role),
      message: `مرحباً ${safeUser.full_name}`
    });
  } catch (err) {
    console.error('POST /api/login error:', err);
    res.status(500).json({ error: 'تعذر إتمام تسجيل الدخول حالياً.' });
  }
});

app.post('/api/logout', async (req, res) => {
  try {
    const rawToken = extractRawSessionToken(req);
    if (rawToken) {
      const tokenHash = db.hashSessionToken(rawToken);
      closeEventStreams({ tokenHash });
      await db.run(`DELETE FROM user_sessions WHERE token_hash = ?`, [tokenHash]);
    }
  } catch (err) {
    console.warn('POST /api/logout cleanup warning:', err.message);
  }
  clearSessionCookie(req, res);
  // Drop anything an older version allowed the browser to cache (e.g. patient
  // archive PDFs). Browsers honour this on HTTPS and localhost only.
  res.setHeader('Clear-Site-Data', '"cache"');
  res.json({ message: 'تم تسجيل الخروج بنجاح.' });
});

app.get('/api/me', async (req, res) => {
  try {
    const user = await resolveSessionUser(req);
    if (!user) {
      return res.status(401).json({ authenticated: false, error: 'غير مسجل الدخول.' });
    }
    res.setHeader('Cache-Control', 'no-store');
    // The interface mirrors the SERVER-verified permissions so it never offers
    // an action the API would refuse. The API remains the only control.
    const effectivePermissions = await resolveUserRecordPermissions(user);
    return res.json({
      authenticated: true,
      csrf_token: sessionCsrfToken(extractRawSessionToken(req)),
      user,
      record_permissions: effectivePermissions,
      record_department: effectivePermissions.department || '',
      home_url: getHomeRouteForRole(user.role)
    });
  } catch (err) {
    console.error('GET /api/me error:', err);
    return res.status(500).json({ error: 'تعذر التحقق من بيانات المستخدم.' });
  }
});

// Legacy self-service URL stays explicitly denied, even for administrators.
// Password management is available only through the admin users endpoint.
app.post('/api/me/password', requireAuth, (_req, res) => {
  res.status(403).json({
    error: 'تغيير كلمات المرور متاح لمدير النظام من لوحة الإدارة فقط.',
    code: 'ADMIN_PASSWORD_MANAGEMENT_ONLY'
  });
});

// Active Doctors / Specialists list (available to Reception, Doctor & Admin for quick routing)
app.get('/api/doctors', requireAuth, async (_req, res) => {
  try {
    const rows = await db.all(
      `SELECT id, username, full_name, role
       FROM users
       WHERE role = 'doctor' AND is_active = 1
       ORDER BY id ASC`
    );
    res.json(rows);
  } catch (err) {
    console.error('GET /api/doctors error:', err);
    res.status(500).json({ error: 'تعذر جلب قائمة الأطباء/الأخصائيين النشطين.' });
  }
});

// Admin-Only Staff & Permissions Management
app.get('/api/users', requireRoles('admin'), async (_req, res) => {
  try {
    const rows = await db.all(
      `SELECT id, username, full_name, role, department, is_active, commission_type, commission_value,
              record_permissions_json, created_at, updated_at
       FROM users
       ORDER BY
         CASE role WHEN 'admin' THEN 0 WHEN 'doctor' THEN 1 ELSE 2 END,
         id ASC`
    );
    res.json(rows.map((row) => {
      const { record_permissions_json, ...rest } = row;
      return {
        ...rest,
        record_permissions: recordPermissions.resolveEffectivePermissions(row.role, record_permissions_json),
        record_permission_overrides: recordPermissions.normalizePermissionOverrides(record_permissions_json)
      };
    }));
  } catch (err) {
    console.error('GET /api/users error:', err);
    res.status(500).json({ error: 'تعذر جلب قائمة المستخدمين.' });
  }
});

// Permission catalog for the admin screen: labels, descriptions and the
// built-in default for a role. Read-only; enforcement stays on the server.
app.get('/api/admin/record-permissions', requireRoles('admin'), (req, res) => {
  const role = ALLOWED_ROLES.includes(req.query.role) ? req.query.role : 'doctor';
  res.json({
    permissions: recordPermissions.describePermissions(role),
    role,
    roles: ALLOWED_ROLES
  });
});

app.put('/api/users/:id/record-permissions', requireRoles('admin'), async (req, res) => {
  try {
    const id = parsePositiveId(req.params.id);
    if (!id) return res.status(400).json({ error: 'معرّف المستخدم غير صالح.' });
    const target = await db.get('SELECT id, username, full_name, role, department, record_permissions_json FROM users WHERE id = ?', [id]);
    if (!target) return res.status(404).json({ error: 'المستخدم غير موجود.' });

    const incoming = req.body && (req.body.permissions || req.body.record_permissions || req.body);
    if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
      return res.status(400).json({ error: 'بيانات الصلاحيات غير صالحة.' });
    }
    const overrides = {};
    for (const [key, value] of Object.entries(incoming)) {
      if (!recordPermissions.isRecordPermissionKey(key)) continue;
      if (typeof value === 'boolean') overrides[key] = value;
    }
    // The audit "before" image is re-read INSIDE the transaction below, so two
    // concurrent administrators cannot each describe a stale prior policy (and
    // the audit trail cannot claim a transition that never happened). This
    // snapshot is only a placeholder for the pre-transaction response shape.
    let before = {
      ...recordPermissions.resolveEffectivePermissions(target.role, target.record_permissions_json),
      department: target.department || ''
    };
    // Optional department assignment (polyclinic boundaries). A NON-STRING value
    // is rejected instead of coerced: coercing it to '' would silently clear the
    // department restriction. An explicit empty string stays the supported way
    // to clear it.
    let nextDepartment = target.department || '';
    const departmentProvided = Object.hasOwn(req.body || {}, 'department');
    if (departmentProvided) {
      if (typeof req.body.department !== 'string') {
        return res.status(400).json({ error: 'القسم يجب أن يكون نصاً (اتركه فارغاً لإلغاء التقييد).' });
      }
      const raw = req.body.department.trim().toLowerCase();
      if (raw && !recordPermissions.ALL_DEPARTMENTS.includes(raw)) {
        return res.status(400).json({ error: 'القسم غير صالح.' });
      }
      nextDepartment = raw;
    }
    const after = {
      ...recordPermissions.resolveEffectivePermissions(target.role, JSON.stringify(overrides)),
      department: nextDepartment
    };
    // Department, override map and audit row are ONE policy change: they commit
    // together or not at all, so the account can never be left on a half-applied
    // policy that access checks would immediately honour.
    await db.withTransaction(async (tx) => {
      // Authoritative prior state, read on the transaction connection.
      const currentRow = await tx.get(
        'SELECT role, record_permissions_json, department FROM users WHERE id = ?',
        [id]
      );
      if (!currentRow) {
        const gone = financeError(404, 'المستخدم غير موجود.');
        gone.silent = true;
        throw gone;
      }
      before = {
        ...recordPermissions.resolveEffectivePermissions(currentRow.role, currentRow.record_permissions_json),
        department: currentRow.department || ''
      };
      if (departmentProvided) {
        await tx.run(
          'UPDATE users SET department = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
          [nextDepartment, id]
        );
      }
      await tx.run(
        'UPDATE users SET record_permissions_json = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
        [JSON.stringify(overrides), id]
      );
      // Reuses the existing audit writer on the SAME transaction connection.
      await db.createAuditLog({
        study_id: null,
        action_type: 'edit',
        old_values: JSON.stringify(before),
        new_values: JSON.stringify(after),
        reason: `record_permissions_updated:user=${id}`,
        changed_by: req.user.id,
        approved_by: req.user.id
      }, tx);
    });
    res.json({
      message: `تم تحديث صلاحيات ملف المريض للموظف «${target.full_name}».`,
      user_id: id,
      role: target.role,
      record_permissions: after,
      record_permission_overrides: overrides,
      department: nextDepartment
    });
  } catch (err) {
    // A concurrent delete of the target is a 404, not a server error.
    if (err && err.silent) {
      return res.status(err.status || 404).json({ error: err.message });
    }
    console.error('PUT /api/users/:id/record-permissions error:', err);
    res.status(500).json({ error: 'تعذر حفظ صلاحيات ملف المريض.' });
  }
});

app.post('/api/users', requireRoles('admin'), async (req, res) => {
  try {
    const username = cleanText(req.body.username, 40).toLowerCase();
    const full_name = cleanText(req.body.full_name, 120);
    const role = cleanText(req.body.role, 20);
    const password = typeof req.body.password === 'string' ? req.body.password : '';

    if (!USERNAME_RE.test(username)) {
      return res.status(400).json({ error: 'اسم المستخدم يجب أن يكون بالإنجليزية (3–40 حرفاً/رقماً بدون مسافات).' });
    }
    if (!full_name || full_name.length < 2) {
      return res.status(400).json({ error: 'الاسم الكامل للموظف مطلوب (حرفين على الأقل).' });
    }
    if (!ALLOWED_ROLES.includes(role)) {
      return res.status(400).json({ error: 'صلاحية المستخدم غير صالحة (admin, reception, doctor).' });
    }
    const createPolicyError = passwordPolicyError(password);
    if (createPolicyError) {
      return res.status(400).json({ error: createPolicyError });
    }

    const existing = await db.get(`SELECT id FROM users WHERE LOWER(username) = LOWER(?)`, [username]);
    if (existing) {
      return res.status(409).json({ error: 'اسم المستخدم مسجل مسبقاً. اختر اسماً آخر.' });
    }

    const passwordHash = db.hashPassword(password);
    const result = await db.run(
      `INSERT INTO users (username, password_hash, full_name, role, is_active)
       VALUES (?, ?, ?, ?, 1)`,
      [username, passwordHash, full_name, role]
    );
    const created = await db.get(
      `SELECT id, username, full_name, role, is_active, commission_type, commission_value, created_at, updated_at FROM users WHERE id = ?`,
      [result.lastID]
    );
    res.status(201).json({ ...created, message: `تم إنشاء حساب الموظف "${full_name}" بنجاح.` });
  } catch (err) {
    console.error('POST /api/users error:', err);
    res.status(500).json({ error: 'تعذر إضافة المستخدم الجديد.' });
  }
});

app.put('/api/users/:id/password', requireRoles('admin'), async (req, res) => {
  try {
    const id = parsePositiveId(req.params.id);
    if (!id) return res.status(400).json({ error: 'معرّف المستخدم غير صالح.' });

    const password = typeof req.body.password === 'string' ? req.body.password : '';
    const resetPolicyError = passwordPolicyError(password);
    if (resetPolicyError) {
      return res.status(400).json({ error: resetPolicyError });
    }

    const existing = await db.get(`SELECT id, username, full_name FROM users WHERE id = ?`, [id]);
    if (!existing) return res.status(404).json({ error: 'المستخدم غير موجود.' });

    const passwordHash = db.hashPassword(password);
    await db.run(
      `UPDATE users SET password_hash = ?, must_change_password = 0, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
      [passwordHash, id]
    );

    // Revoke existing sessions for the updated user (keep current admin session if changing own password)
    if (id === req.user.id && req.sessionTokenHash) {
      await db.run(`DELETE FROM user_sessions WHERE user_id = ? AND token_hash != ?`, [id, req.sessionTokenHash]);
      closeEventStreams({ userId: id, exceptTokenHash: req.sessionTokenHash });
    } else {
      await db.run(`DELETE FROM user_sessions WHERE user_id = ?`, [id]);
      closeEventStreams({ userId: id });
    }

    res.json({ message: `تم تحديث كلمة مرور "${existing.full_name}" بنجاح.` });
  } catch (err) {
    console.error('PUT /api/users/:id/password error:', err);
    res.status(500).json({ error: 'تعذر تحديث كلمة المرور.' });
  }
});

// Serialize account removal/disable and recheck the acting administrator inside
// the write transaction: two administrators must not delete/disable each other
// concurrently and leave the installation without an active administrator.
async function requireActiveAccountAdmin(tx, id) {
  const actor = await tx.get("SELECT id FROM users WHERE id = ? AND role = 'admin' AND is_active = 1", [id]);
  if (!actor) throw Object.assign(new Error('لم يعد حساب المدير نشطاً. أعد تسجيل الدخول.'), { status: 403 });
}

async function protectLastAdmin(tx, target) {
  if (target.role !== 'admin' || Number(target.is_active) !== 1) return;
  const row = await tx.get("SELECT COUNT(*) AS count FROM users WHERE role = 'admin' AND is_active = 1 AND id != ?", [target.id]);
  if (!row || row.count === 0) throw Object.assign(new Error('يجب الإبقاء على حساب مدير نشط واحد على الأقل في النظام.'), { status: 400 });
}

app.delete('/api/users/:id', requireRoles('admin'), async (req, res) => {
  try {
    const id = parsePositiveId(req.params.id);
    if (!id) return res.status(400).json({ error: 'معرّف المستخدم غير صالح.' });
    const deleted = await db.withTransaction(async tx => {
      await requireActiveAccountAdmin(tx, req.user.id);
      const target = await tx.get('SELECT id, username, full_name, role, is_active FROM users WHERE id = ?', [id]);
      if (!target) throw Object.assign(new Error('المستخدم غير موجود.'), { status: 404 });
      if (id === req.user.id) throw Object.assign(new Error('لا يمكنك حذف حسابك الحالي أثناء تسجيل الدخول.'), { status: 400 });
      await protectLastAdmin(tx, target);
      // Also protect legacy references without foreign keys and references whose
      // FK action is CASCADE/SET NULL: deleting a login must never erase history.
      const references = [
        ['studies', 'assigned_doctor_id = ? OR performing_provider_id = ? OR collected_by = ? OR receipt_printed_by = ?', [id, id, id, id]],
        ['approval_requests', 'requested_by = ? OR reviewed_by = ?', [id, id]],
        ['study_audit_logs', 'changed_by = ? OR approved_by = ?', [id, id]],
        ['report_reviews', 'user_id = ?', [id]],
        ['report_deliveries', 'user_id = ?', [id]],
        ['whatsapp_dispatches', 'user_id = ?', [id]],
        ['finance_shifts', 'employee_id = ? OR closed_by = ?', [id, id]],
        ['study_payments', 'collected_by = ?', [id]],
        ['doctor_payouts', 'doctor_id = ? OR paid_by = ?', [id, id]],
        ['daily_expenses', 'employee_id = ?', [id]]
      ];
      for (const [table, condition, params] of references) {
        // Table and column expressions above are hard-coded, never client input.
        if (await tx.get(`SELECT 1 FROM ${table} WHERE ${condition} LIMIT 1`, params)) {
          throw Object.assign(new Error('لا يمكن حذف الحساب لارتباطه بفحوصات أو سجلات طبية أو مالية أو سجل مراجعة. يمكنك تعطيله مع الاحتفاظ بالسجلات.'), {
            status: 409, code: 'USER_HAS_HISTORY'
          });
        }
      }
      // Sessions and unsent personal WhatsApp outbox entries are disposable.
      await tx.run('DELETE FROM users WHERE id = ?', [id]);
      return target;
    });
    closeEventStreams({ userId: id });
    res.json({ id, message: `تم حذف حساب "${deleted.full_name}" نهائياً وإلغاء جلساته النشطة.` });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message, ...(err.code ? { code: err.code } : {}) });
    if (err.code === 'SQLITE_CONSTRAINT') return res.status(409).json({ error: 'الحساب مرتبط بسجلات لا يمكن حذفها؛ يمكنك تعطيله بدلاً من ذلك.', code: 'USER_HAS_HISTORY' });
    console.error('DELETE /api/users/:id error:', err);
    res.status(500).json({ error: 'تعذر حذف الحساب.' });
  }
});

app.put('/api/users/:id/toggle', requireRoles('admin'), async (req, res) => {
  try {
    const id = parsePositiveId(req.params.id);
    if (!id) return res.status(400).json({ error: 'معرّف المستخدم غير صالح.' });
    const updated = await db.withTransaction(async tx => {
      await requireActiveAccountAdmin(tx, req.user.id);
      const existing = await tx.get('SELECT id, role, is_active FROM users WHERE id = ?', [id]);
      if (!existing) throw Object.assign(new Error('المستخدم غير موجود.'), { status: 404 });
      const nextActive = req.body.is_active !== undefined
        ? (Number(req.body.is_active) === 1 || req.body.is_active === true ? 1 : 0)
        : (Number(existing.is_active) === 1 ? 0 : 1);
      if (id === req.user.id && nextActive === 0) throw Object.assign(new Error('لا يمكنك تعطيل حسابك الحالي أثناء تسجيل الدخول.'), { status: 400 });
      if (nextActive === 0) await protectLastAdmin(tx, existing);
      await tx.run('UPDATE users SET is_active = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', [nextActive, id]);
      if (nextActive === 0) await tx.run('DELETE FROM user_sessions WHERE user_id = ?', [id]);
      return tx.get('SELECT id, username, full_name, role, is_active, commission_type, commission_value, created_at, updated_at FROM users WHERE id = ?', [id]);
    });
    if (Number(updated.is_active) === 0) closeEventStreams({ userId: id });
    res.json({
      ...updated,
      message: Number(updated.is_active) === 1
        ? `تم تفعيل حساب "${updated.full_name}" بنجاح.`
        : `تم تعطيل حساب "${updated.full_name}" وإلغاء جلساته النشطة.`
    });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('PUT /api/users/:id/toggle error:', err);
    res.status(500).json({ error: 'تعذر تحديث حالة الحساب.' });
  }
});

// ─── Real-Time Events Stream (SSE) & Network Info ───────────────────────────

app.get('/api/events', requireAuth, async (req, res) => {
  let strictProviderPrivacy = req.user.role === 'doctor';
  try {
    const toggles = await getEffectiveFeatureToggles();
    strictProviderPrivacy = Boolean(toggles.strict_provider_privacy);
  } catch (_err) {
    // If scope cannot be read, a doctor stream remains fail-closed.
  }
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();
  releaseRequest(req); // Long-lived event streams do not touch the DB after setup.

  sseClients.set(res, {
    tokenHash: req.sessionTokenHash,
    userId: req.user.id,
    role: req.user.role,
    strictProviderPrivacy
  });
  res.write(`event: connected\ndata: ${JSON.stringify({ status: 'ok', clients: sseClients.size })}\n\n`);

  req.on('close', () => {
    sseClients.delete(res);
  });
});

// Public, database-free connectivity probe. Used by the client connection
// tester (/connect.html) and by desktop launchers; it reveals nothing about the
// centre or its patients. CORS is reflected only for private/LAN or loopback
// origins so a browser can test an address typed by staff.
app.use('/api/ping', (req, res, next) => {
  const requestOrigin = String(req.headers.origin || '');
  const origin = publicOrigin && requestOrigin === publicOrigin
    ? publicOrigin
    : systemInfo.parsePrivateOrigin(requestOrigin);
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Max-Age', '600');
  }
  if (req.method === 'OPTIONS') return res.status(204).end();
  next();
});

app.get('/api/ping', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    ok: true,
    app: 'MedCore',
    powered_by: 'Powered by MK',
    version: APP_VERSION,
    port: PORT,
    server_time: new Date().toISOString()
  });
});

app.get('/api/network-info', requireAuth, (req, res) => {
  const addresses = systemInfo.listNetworkAddresses(os.networkInterfaces(), PORT, { bindHost: BIND_HOST });
  res.json({
    port: PORT,
    bind_host: BIND_HOST,
    localhost: `http://localhost:${PORT}`,
    public_origin: publicOrigin,
    lan_addresses: addresses.map((item) => ({
      interface: item.interface,
      ip: item.address,
      listening: item.listening,
      reception_url: item.urls.reception,
      doctor_url: item.urls.doctor,
      admin_url: item.urls.admin
    }))
  });
});

// ─── Center Branding & Stationery Settings ──────────────────────────────────

function isSafeLocalAssetPath(rawPath) {
  if (rawPath === '') return true;
  if (typeof rawPath !== 'string' || rawPath.length > 260) return false;
  if (rawPath.includes('..') || rawPath.includes('\\')) return false;
  return /^\/(?:uploads\/branding\/)?[a-zA-Z0-9._-]+$/.test(rawPath);
}

function parseClampedMargin(val, fallback) {
  if (val === undefined || val === null || val === '') return fallback;
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(0, Math.min(120, Math.round(num * 10) / 10));
}

function removeOldBrandingFileIfManaged(assetUrl) {
  if (typeof assetUrl !== 'string' || !assetUrl.startsWith('/uploads/branding/')) return;
  const filename = path.basename(assetUrl);
  if (!filename || filename !== assetUrl.slice('/uploads/branding/'.length)) return;
  const fullPath = path.resolve(BRANDING_DIR, filename);
  if (!fullPath.startsWith(BRANDING_DIR + path.sep)) return;
  try {
    if (fs.existsSync(fullPath)) {
      fs.unlinkSync(fullPath);
    }
  } catch (err) {
    console.warn('removeOldBrandingFileIfManaged warning:', err.message);
  }
}

app.get('/api/license/status', requireAuth, async (_req, res) => {
  if (!db.isLicenseEnforcementEnabled()) return res.status(404).json({ error: 'Not found' });
  try {
    const license = await db.getSystemLicenseState();
    res.json(license);
  } catch (err) {
    console.error('GET /api/license/status error:', err);
    res.status(500).json({ error: 'تعذر قراءة حالة ترخيص المنظومة.' });
  }
});

app.post('/api/license/activate', requireRoles('admin'), async (req, res) => {
  if (!db.isLicenseEnforcementEnabled()) return res.status(404).json({ error: 'Not found' });
  try {
    const rawKey = typeof req.body?.license_key === 'string' ? req.body.license_key.trim() : '';
    if (!rawKey) {
      return res.status(400).json({
        error: 'يرجى لصق مفتاح التفعيل (License Key) أولاً.',
        code: 'LICENSE_MISSING'
      });
    }
    const license = await db.activateLicenseKey(rawKey);
    await db.createAuditLog({
      study_id: null,
      action_type: 'edit',
      old_values: '{}',
      new_values: JSON.stringify({
        event: 'license_activated',
        hardware_id: license.hardware_id,
        facility_mode: license.facility_mode,
        licensed_facility_name: license.licensed_facility_name,
        expires_at: license.expires_at
      }),
      reason: 'license_activated',
      changed_by: req.user.id,
      approved_by: req.user.id
    });
    const settings = await db.getCenterSettings();
    broadcastEvent('license:updated', license);
    broadcastEvent('settings:updated', settings);
    res.json({
      message: `تم التحقق من التوقيع الرقمي وتفعيل النظام بوضع (${license.facility_mode_label_ar}) بنجاح!`,
      license,
      settings
    });
  } catch (err) {
    const current = await db.getSystemLicenseState().catch(() => null);
    const status = err && Number.isInteger(err.status) ? err.status : 400;
    res.status(status).json({
      error: err.message || 'فشل التحقق من مفتاح الترخيص.',
      code: err.code || 'LICENSE_INVALID',
      hardware_id: current ? current.hardware_id : undefined
    });
  }
});

app.get('/api/settings', async (_req, res) => {
  try {
    const settings = await db.getCenterSettings();
    const mode = settings.facility_mode || settings.facility_type || 'radiology';
    const resolved = resolveEffectiveFeatureToggles(mode, settings.feature_toggles_json);
    // Paid add-on features baked into the active signed license payload, so
    // every logged-in page can gate its UI without a license-status round trip.
    let licensedFeatures = [];
    try {
      const license = await db.getSystemLicenseState();
      licensedFeatures = license.is_active && Array.isArray(license.features) ? license.features : [];
    } catch (_) { licensedFeatures = []; }
    res.json({
      ...settings,
      feature_toggles: resolved.toggles,
      available_feature_toggles: resolved.available,
      licensed_features: licensedFeatures
    });
  } catch (err) {
    console.error('GET /api/settings error:', err);
    res.status(500).json({ error: 'تعذر تحميل إعدادات المركز.' });
  }
});

app.put('/api/admin/feature-toggles', requireRoles('admin'), async (req, res) => {
  try {
    const current = await db.getCenterSettings();
    const mode = current.facility_mode || current.facility_type || 'radiology';
    const existingObj = parseJsonSafe(current.feature_toggles_json, {});
    const incoming = (req.body && typeof req.body.feature_toggles === 'object' && req.body.feature_toggles !== null)
      ? req.body.feature_toggles
      : (req.body && typeof req.body.toggles === 'object' && req.body.toggles !== null
        ? req.body.toggles
        : (req.body && typeof req.body === 'object' ? req.body : {}));
    const updatedObj = { ...existingObj };
    for (const item of FEATURE_TOGGLE_CATALOG) {
      if (typeof incoming[item.key] === 'boolean') {
        updatedObj[item.key] = incoming[item.key];
      }
    }
    await db.run(
      `UPDATE center_settings SET feature_toggles_json = ?, updated_at = CURRENT_TIMESTAMP WHERE id = 1`,
      [JSON.stringify(updatedObj)]
    );
    await db.createAuditLog({
      study_id: null,
      action_type: 'edit',
      old_values: JSON.stringify(existingObj),
      new_values: JSON.stringify(updatedObj),
      reason: 'feature_toggles_updated',
      changed_by: req.user.id,
      approved_by: req.user.id
    });
    const settings = await db.getCenterSettings();
    const resolved = resolveEffectiveFeatureToggles(mode, settings.feature_toggles_json);
    const payload = {
      ...settings,
      feature_toggles: resolved.toggles,
      available_feature_toggles: resolved.available
    };
    setStrictProviderPrivacy(Boolean(resolved.toggles.strict_provider_privacy));
    broadcastEvent('settings:updated', payload);
    res.json({
      message: 'تم حفظ إعدادات ميزات التشغيل بنجاح.',
      feature_toggles: resolved.toggles,
      available_feature_toggles: resolved.available,
      settings: payload
    });
  } catch (err) {
    console.error('PUT /api/admin/feature-toggles error:', err);
    res.status(500).json({ error: 'تعذر حفظ ميزات التشغيل.' });
  }
});

app.post(
  '/api/settings',
  requireRoles('admin'),
  (req, res, next) => {
    const contentType = req.headers['content-type'] || '';
    if (contentType.includes('multipart/form-data')) {
      return uploadBrandingAssets.fields([
        { name: 'logo', maxCount: 1 },
        { name: 'letterhead', maxCount: 1 }
      ])(req, res, (err) => {
        if (err) {
          return res.status(400).json({ error: err.message || 'فشل رفع ملفات الهوية. تأكد من الصيغة والحجم.' });
        }
        next();
      });
    }
    return next();
  },
  async (req, res) => {
    try {
      const current = await db.getCenterSettings();
      const body = req.body || {};
      if (body.manager_pin !== undefined && cleanText(body.manager_pin, 120).length < 4) {
        return res.status(400).json({ error: 'رمز المدير يجب أن يتكون من 4 أحرف أو أكثر.' });
      }
      const files = req.files || {};

      const uploadedLogo = Array.isArray(files.logo) && files.logo[0] ? files.logo[0] : null;
      const uploadedLetterhead = Array.isArray(files.letterhead) && files.letterhead[0] ? files.letterhead[0] : null;

      const center_name_ar = body.center_name_ar !== undefined
        ? (cleanText(body.center_name_ar, 160) || current.center_name_ar)
        : current.center_name_ar;
      const center_name_en = body.center_name_en !== undefined
        ? (cleanText(body.center_name_en, 160) || current.center_name_en)
        : current.center_name_en;
      const tagline = body.tagline !== undefined ? cleanText(body.tagline, 260) : current.tagline;
      const address = body.address !== undefined ? cleanText(body.address, 260) : current.address;
      const phones = body.phones !== undefined ? cleanText(body.phones, 200) : current.phones;
      const default_doctor_name = body.default_doctor_name !== undefined
        ? (cleanText(body.default_doctor_name, 160) || db.DEFAULT_CENTER_SETTINGS.default_doctor_name)
        : current.default_doctor_name;
      const default_doctor_title = body.default_doctor_title !== undefined
        ? (cleanText(body.default_doctor_title, 200) || db.DEFAULT_CENTER_SETTINGS.default_doctor_title)
        : current.default_doctor_title;
      const receipt_footer_note = body.receipt_footer_note !== undefined
        ? cleanText(body.receipt_footer_note, 300)
        : current.receipt_footer_note;

      let logo_path = current.logo_path;
      let oldLogoToClean = null;
      if (uploadedLogo) {
        oldLogoToClean = current.logo_path;
        logo_path = `/uploads/branding/${uploadedLogo.filename}`;
      } else if (body.remove_logo === '1' || body.remove_logo === true) {
        oldLogoToClean = current.logo_path;
        logo_path = db.DEFAULT_CENTER_SETTINGS.logo_path;
      } else if (body.logo_path !== undefined) {
        const candidate = cleanText(body.logo_path, 260);
        if (!isSafeLocalAssetPath(candidate)) {
          return res.status(400).json({ error: 'مسار اللوجو غير صالح.' });
        }
        logo_path = candidate;
      }

      let letterhead_path = current.letterhead_path;
      let oldLetterheadToClean = null;
      if (uploadedLetterhead) {
        oldLetterheadToClean = current.letterhead_path;
        letterhead_path = `/uploads/branding/${uploadedLetterhead.filename}`;
      } else if (body.remove_letterhead === '1' || body.remove_letterhead === true) {
        oldLetterheadToClean = current.letterhead_path;
        letterhead_path = '';
      } else if (body.letterhead_path !== undefined) {
        const candidate = cleanText(body.letterhead_path, 260);
        if (!isSafeLocalAssetPath(candidate)) {
          return res.status(400).json({ error: 'مسار صورة الفورمة غير صالح.' });
        }
        letterhead_path = candidate;
      }

      const rawCustomFlag = body.use_custom_letterhead;
      let use_custom_letterhead = current.use_custom_letterhead ? 1 : 0;
      if (rawCustomFlag !== undefined) {
        use_custom_letterhead = (rawCustomFlag === 1 || rawCustomFlag === '1' || rawCustomFlag === true || rawCustomFlag === 'true') ? 1 : 0;
      }
      if (!letterhead_path) {
        use_custom_letterhead = 0;
      }

      // SECURITY: Block any attempt to modify facility_mode / facility_type via HTTP settings.
      // The sole trusted source of facility_mode is a verified Ed25519 license_key.
      if (body.facility_mode !== undefined) {
        return res.status(403).json({
          error: 'لا يمكن تعديل نوع المنشأة يدوياً؛ نوع المنشأة مقفل ومرتبط حصرياً بمفتاح الترخيص المشفر (License Key).',
          code: 'FACILITY_MODE_LOCKED'
        });
      }
      if (body.facility_type !== undefined) {
        const attemptedMode = cleanText(body.facility_type, 30).toLowerCase();
        if (attemptedMode && attemptedMode !== current.facility_mode) {
          return res.status(403).json({
            error: 'لا يمكن تعديل نوع المنشأة يدوياً؛ نوع المنشأة مقفل ومرتبط حصرياً بمفتاح الترخيص المشفر (License Key).',
            code: 'FACILITY_MODE_LOCKED'
          });
        }
      }
      const facility_type = ALLOWED_FACILITY_TYPES.includes(current.facility_mode)
        ? current.facility_mode
        : 'radiology';

      const rawReceiptPaperSize = body.receipt_paper_size !== undefined
        ? cleanText(body.receipt_paper_size, 30).toLowerCase()
        : (current.receipt_paper_size || 'a4_split');
      const receipt_paper_size = ALLOWED_RECEIPT_PAPER_SIZES.includes(rawReceiptPaperSize)
        ? rawReceiptPaperSize
        : (ALLOWED_RECEIPT_PAPER_SIZES.includes(current.receipt_paper_size) ? current.receipt_paper_size : 'a4_split');

      const rawReportPaperSize = body.report_paper_size !== undefined
        ? cleanText(body.report_paper_size, 10).toUpperCase()
        : (current.report_paper_size || 'A4');
      const report_paper_size = ALLOWED_REPORT_PAPER_SIZES.includes(rawReportPaperSize)
        ? rawReportPaperSize
        : (ALLOWED_REPORT_PAPER_SIZES.includes(current.report_paper_size) ? current.report_paper_size : 'A4');

      const rawPrintMode = body.print_mode !== undefined
        ? cleanText(body.print_mode, 30).toLowerCase()
        : (current.print_mode || 'digital_letterhead');
      const print_mode = ALLOWED_PRINT_MODES.includes(rawPrintMode)
        ? rawPrintMode
        : (ALLOWED_PRINT_MODES.includes(current.print_mode) ? current.print_mode : 'digital_letterhead');

      const top_margin_mm = parseClampedMargin(body.top_margin_mm, current.top_margin_mm);
      const bottom_margin_mm = parseClampedMargin(body.bottom_margin_mm, current.bottom_margin_mm);

      const auto_prune_images = body.auto_prune_images !== undefined
        ? ((body.auto_prune_images === 1 || body.auto_prune_images === '1' || body.auto_prune_images === true || body.auto_prune_images === 'true') ? 1 : 0)
        : (Number(current.auto_prune_images) ? 1 : 0);
      const min_free_disk_gb = body.min_free_disk_gb !== undefined && Number.isFinite(Number(body.min_free_disk_gb))
        ? Math.max(1, Math.min(2000, Math.round(Number(body.min_free_disk_gb) * 10) / 10))
        : (Number.isFinite(Number(current.min_free_disk_gb)) && Number(current.min_free_disk_gb) > 0 ? Number(current.min_free_disk_gb) : 15);
      const prune_min_age_days = body.prune_min_age_days !== undefined && Number.isFinite(Number(body.prune_min_age_days))
        ? Math.max(1, Math.min(3650, Math.round(Number(body.prune_min_age_days))))
        : (Number.isFinite(Number(current.prune_min_age_days)) && Number(current.prune_min_age_days) > 0 ? Number(current.prune_min_age_days) : 180);

      await db.run(
        `UPDATE center_settings
         SET center_name_ar = ?,
             center_name_en = ?,
             tagline = ?,
             address = ?,
             phones = ?,
             logo_path = ?,
             letterhead_path = ?,
             use_custom_letterhead = ?,
             top_margin_mm = ?,
             bottom_margin_mm = ?,
             default_doctor_name = ?,
             default_doctor_title = ?,
             receipt_footer_note = ?,
             facility_type = ?,
             receipt_paper_size = ?,
             report_paper_size = ?,
             print_mode = ?,
             auto_prune_images = ?,
             min_free_disk_gb = ?,
             prune_min_age_days = ?,
             manager_pin = COALESCE(?, manager_pin),
             updated_at = CURRENT_TIMESTAMP
         WHERE id = 1`,
        [
          center_name_ar,
          center_name_en,
          tagline,
          address,
          phones,
          logo_path,
          letterhead_path,
          use_custom_letterhead,
          top_margin_mm,
          bottom_margin_mm,
          default_doctor_name,
          default_doctor_title,
          receipt_footer_note,
          facility_type,
          receipt_paper_size,
          report_paper_size,
          print_mode,
          auto_prune_images,
          min_free_disk_gb,
          prune_min_age_days,
          body.manager_pin !== undefined ? db.hashManagerPin(cleanText(body.manager_pin, 120)) : null
        ]
      );

      if (body.manager_pin !== undefined) await auditManagerPinChange(req.user, 'center_settings');
      const updated = await db.getCenterSettings();
      const stillUsed = new Set([updated.logo_path, updated.letterhead_path, updated.social_qr_path]);
      if (oldLogoToClean && !stillUsed.has(oldLogoToClean)) {
        removeOldBrandingFileIfManaged(oldLogoToClean);
      }
      if (oldLetterheadToClean && !stillUsed.has(oldLetterheadToClean)) {
        removeOldBrandingFileIfManaged(oldLetterheadToClean);
      }
      broadcastEvent('settings:updated', updated);
      res.json({
        ...updated,
        message: 'تم حفظ وتطبيق إعدادات الهوية والفورمة على النظام بنجاح.'
      });
    } catch (err) {
      console.error('POST /api/settings error:', err);
      res.status(500).json({ error: 'تعذر حفظ إعدادات المركز.' });
    }
  }
);

// Center contact QR settings are distinct from report verification. Images are
// retained byte-for-byte; URLs are encoded locally without fetching the URL.
const uploadSocialQr = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 3 } }).single('qr_image');
app.put('/api/admin/social-qr', requireRoles('admin'), (req, res, next) => {
  if (!(req.headers['content-type'] || '').includes('multipart/form-data')) return next();
  uploadSocialQr(req, res, err => err ? res.status(400).json({ error: 'تعذر رفع صورة QR؛ الحد الأقصى 5 ميجابايت.' }) : next());
}, async (req, res) => {
  let newPath = null;
  try {
    const body = req.body || {};
    let mode = body.mode;
    if (!['disabled', 'url', 'image'].includes(mode)) throw Object.assign(new Error('اختر طريقة رمز التواصل.'), { status: 400 });
    if (typeof body.label !== 'string' && body.label !== undefined) throw Object.assign(new Error('وصف رمز التواصل غير صالح.'), { status: 400 });
    if (mode === 'url' && typeof body.url === 'string' && !body.url.trim() && !req.file) mode = 'disabled';
    const rawLabel = (body.label || '').trim();
    if (rawLabel.length > 100 || /[\x00-\x1f\x7f]/.test(rawLabel)) throw Object.assign(new Error('وصف رمز التواصل يجب ألا يتجاوز 100 حرف.'), { status: 400 });
    const label = mode === 'disabled' ? '' : (rawLabel || 'تواصل مع المركز');
    let url = '', bytes = null, ext = '';
    if (req.file && mode !== 'image') throw Object.assign(new Error('الصورة متاحة في وضع رفع الصورة فقط.'), { status: 400 });
    if (mode === 'url') {
      if (typeof body.url !== 'string' || body.url.length > 512 || /[\x00-\x20\x7f]/.test(body.url)) {
        throw Object.assign(new Error('أدخل رابط تواصل صالحاً حتى 512 حرفاً.'), { status: 400 });
      }
      try {
        const parsed = new URL(body.url);
        if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname || parsed.username || parsed.password) throw new Error('invalid URL');
        url = parsed.href;
        if (url.length > 512) throw new Error('URL too long');
      } catch (_) { throw Object.assign(new Error('يجب أن يكون رابط التواصل HTTP أو HTTPS صالحاً.'), { status: 400 }); }
      bytes = await QRCode.toBuffer(url, { type: 'png', width: 512, margin: 4, errorCorrectionLevel: 'M' });
      ext = '.png';
    } else if (mode === 'image' && req.file) {
      const imageExt = path.extname(req.file.originalname || '').toLowerCase();
      const formats = { '.png': ['png', 'image/png'], '.jpg': ['jpeg', 'image/jpeg'],
        '.jpeg': ['jpeg', 'image/jpeg'], '.webp': ['webp', 'image/webp'] };
      const expected = formats[imageExt];
      if (!expected || req.file.mimetype !== expected[1]) throw Object.assign(new Error('الصورة يجب أن تكون PNG أو JPG أو WebP.'), { status: 400 });
      try {
        const input = sharp(req.file.buffer, { failOn: 'error', limitInputPixels: 20_000_000 });
        const metadata = await input.metadata();
        if (metadata.format !== expected[0] || (metadata.pages || 1) !== 1) throw new Error('Invalid image');
        await input.resize({ width: 64, height: 64, fit: 'inside' }).png().toBuffer();
      } catch (_) { throw Object.assign(new Error('صورة QR غير صالحة أو لا تطابق الصيغة.'), { status: 400 }); }
      bytes = req.file.buffer; ext = imageExt;
    }
    const result = await db.withTransaction(async tx => {
      const current = await tx.get('SELECT social_qr_mode, social_qr_path FROM center_settings WHERE id = 1');
      if (!current) throw new Error('Missing center settings');
      let qrPath = '';
      if (bytes) {
        const filename = `social-qr-${crypto.randomBytes(16).toString('hex')}${ext}`;
        const destination = path.join(BRANDING_DIR, filename);
        const fd = fs.openSync(destination, 'wx', 0o600);
        newPath = destination;
        try { fs.writeFileSync(fd, bytes); } finally { fs.closeSync(fd); }
        qrPath = `/uploads/branding/${filename}`;
      } else if (mode === 'image') {
        if (current.social_qr_mode !== 'image' || !current.social_qr_path) throw Object.assign(new Error('يرجى رفع صورة QR.'), { status: 400 });
        qrPath = current.social_qr_path;
      }
      await tx.run(`UPDATE center_settings SET social_qr_mode = ?, social_qr_url = ?, social_qr_path = ?, social_qr_label = ?, updated_at = CURRENT_TIMESTAMP WHERE id = 1`, [mode, url, qrPath, label]);
      return { oldPath: current.social_qr_path, qrPath };
    });
    newPath = null;
    const settings = await db.getCenterSettings();
    const stillUsed = new Set([settings.logo_path, settings.letterhead_path, settings.social_qr_path]);
    if (result.oldPath && !stillUsed.has(result.oldPath)) removeOldBrandingFileIfManaged(result.oldPath);
    broadcastEvent('settings:updated', settings);
    res.json(settings);
  } catch (err) {
    if (newPath) { try { fs.rmSync(newPath, { force: true }); } catch (_) {} }
    console.error('Social QR update error:', err);
    res.status(err.status || 500).json({ error: err.status ? err.message : 'تعذر حفظ رمز التواصل.' });
  }
});

// ─── Patients CRUD ──────────────────────────────────────────────────────────

app.get('/api/patients', requireAuth, async (req, res) => {
  try {
    const q = cleanText(req.query.q, 100);
    const scope = await studyProviderScope(req.user);
    const countScope = providerScopeSql(scope, 'cs');
    const dateScope = providerScopeSql(scope, 'ds');
    const existsScope = providerScopeSql(scope, 'es');
    const countFilter = countScope.sql ? ` AND ${countScope.sql}` : '';
    const dateFilter = dateScope.sql ? ` AND ${dateScope.sql}` : '';
    const patientFilter = existsScope.sql
      ? `WHERE EXISTS (SELECT 1 FROM studies es WHERE es.patient_id = p.id AND ${existsScope.sql})`
      : '';
    let rows;
    if (q) {
      const like = `%${q}%`;
      const where = existsScope.sql
        ? `WHERE (p.full_name LIKE ? OR p.phone LIKE ? OR p.patient_code LIKE ?)
           AND EXISTS (SELECT 1 FROM studies es WHERE es.patient_id = p.id AND ${existsScope.sql})`
        : `WHERE p.full_name LIKE ? OR p.phone LIKE ? OR p.patient_code LIKE ?`;
      rows = await db.all(
        `SELECT p.*,
                (SELECT COUNT(*) FROM studies cs WHERE cs.patient_id = p.id${countFilter}) AS studies_count,
                (SELECT MAX(ds.created_at) FROM studies ds WHERE ds.patient_id = p.id${dateFilter}) AS last_visit
         FROM patients p
         ${where}
         ORDER BY p.id DESC
         LIMIT 50`,
        [...countScope.params, ...dateScope.params, like, like, like, ...existsScope.params]
      );
    } else {
      rows = await db.all(
        `SELECT p.*,
                (SELECT COUNT(*) FROM studies cs WHERE cs.patient_id = p.id${countFilter}) AS studies_count,
                (SELECT MAX(ds.created_at) FROM studies ds WHERE ds.patient_id = p.id${dateFilter}) AS last_visit
         FROM patients p
         ${patientFilter}
         ORDER BY p.id DESC
         LIMIT 200`,
        [...countScope.params, ...dateScope.params, ...existsScope.params]
      );
    }
    res.json(rows);
  } catch (err) {
    console.error('GET /api/patients error:', err);
    res.status(500).json({ error: 'حدث خطأ أثناء جلب بيانات المرضى.' });
  }
});

// Smart Duplicate Patient Detection (by Phone or Full Name during Registration)
app.get('/api/patients/check-duplicate', requireAuth, async (req, res) => {
  try {
    const rawPhone = cleanText(req.query.phone, 40);
    const rawName = cleanText(req.query.name, 150);
    const phoneDigits = rawPhone.replace(/\D+/g, '');
    const normalizedName = rawName.replace(/\s+/g, ' ').trim();

    if (phoneDigits.length < 6 && normalizedName.length < 3) {
      return res.json({ matches: [] });
    }

    const scope = await studyProviderScope(req.user);
    const countScope = providerScopeSql(scope, 'cs');
    const dateScope = providerScopeSql(scope, 'ds');
    const existsScope = providerScopeSql(scope, 'es');
    const countFilter = countScope.sql ? ` AND ${countScope.sql}` : '';
    const dateFilter = dateScope.sql ? ` AND ${dateScope.sql}` : '';
    const visiblePatientFilter = existsScope.sql
      ? ` AND EXISTS (SELECT 1 FROM studies es WHERE es.patient_id = p.id AND ${existsScope.sql})`
      : '';
    const conditions = [];
    const params = [];

    if (phoneDigits.length >= 6) {
      conditions.push(`REPLACE(REPLACE(REPLACE(COALESCE(p.phone, ''), ' ', ''), '-', ''), '+', '') LIKE ?`);
      params.push(`%${phoneDigits}%`);
    }
    if (normalizedName.length >= 3) {
      conditions.push(`LOWER(TRIM(p.full_name)) = LOWER(?) OR LOWER(p.full_name) LIKE LOWER(?)`);
      params.push(normalizedName, `%${normalizedName}%`);
    }

    const rows = await db.all(
      `SELECT p.*,
              (SELECT COUNT(*) FROM studies cs WHERE cs.patient_id = p.id${countFilter}) AS studies_count,
              (SELECT MAX(ds.created_at) FROM studies ds WHERE ds.patient_id = p.id${dateFilter}) AS last_visit
       FROM patients p
       WHERE (${conditions.join(' OR ')})${visiblePatientFilter}
       ORDER BY
         CASE
           WHEN ? != '' AND REPLACE(REPLACE(REPLACE(COALESCE(p.phone, ''), ' ', ''), '-', ''), '+', '') = ? THEN 0
           WHEN ? != '' AND LOWER(TRIM(p.full_name)) = LOWER(?) THEN 1
           ELSE 2
         END,
         p.id DESC
       LIMIT 5`,
      [...countScope.params, ...dateScope.params, ...params, ...existsScope.params,
        phoneDigits, phoneDigits, normalizedName, normalizedName]
    );

    const matches = rows.map((p) => {
      const pDigits = String(p.phone || '').replace(/\D+/g, '');
      const matchedByPhone = phoneDigits.length >= 6 && pDigits.includes(phoneDigits);
      const matchedByName = normalizedName.length >= 3 && String(p.full_name || '').toLowerCase().includes(normalizedName.toLowerCase());
      return {
        ...p,
        case_id: p.patient_code,
        match_reason: matchedByPhone && matchedByName ? 'both' : matchedByPhone ? 'phone' : 'name'
      };
    });

    res.json({ matches });
  } catch (err) {
    console.error('GET /api/patients/check-duplicate error:', err);
    res.status(500).json({ error: 'تعذر التحقق من تكرار بيانات المريض.' });
  }
});

// Every ID-based patient route (record, history, attachments, archive and
// medical-record APIs) shares the same provider visibility gate. A doctor may
// open a patient only when at least one study is in their provider scope.
app.use('/api/patients/:id', requireAuth, enforcePatientProviderScope);

app.get('/api/patients/:id', requireAuth, async (req, res) => {
  try {
    const id = parsePositiveId(req.params.id);
    if (!id) return res.status(400).json({ error: 'معرّف المريض غير صالح.' });

    const readScope = Object.hasOwn(req, 'patientProviderScope')
      ? req.patientProviderScope
      : await studyProviderScope(req.user);
    const patientScope = providerScopeSql(readScope, 'visible');
    const patient = await db.get(
      `SELECT p.* FROM patients p WHERE p.id = ?${patientScope.sql
        ? ` AND EXISTS (SELECT 1 FROM studies visible WHERE visible.patient_id = p.id AND ${patientScope.sql})`
        : ''}`,
      [id, ...patientScope.params]
    );
    if (!patient) return res.status(404).json({ error: 'المريض غير موجود.' });

    const studyScope = providerScopeSql(readScope, 's');
    const studies = await db.all(
      `SELECT s.* FROM studies s WHERE s.patient_id = ?${studyScope.sql ? ` AND ${studyScope.sql}` : ''} ORDER BY s.id DESC`,
      [id, ...studyScope.params]
    );
    res.json({ ...patient, studies: studies.map(sanitizeStudyReport) });
  } catch (err) {
    console.error('GET /api/patients/:id error:', err);
    res.status(500).json({ error: 'تعذر جلب ملف المريض.' });
  }
});

app.post('/api/patients', requireRoles('reception', 'admin'), async (req, res) => {
  try {
    const full_name = cleanText(req.body.full_name, 150);
    if (!full_name) {
      return res.status(400).json({ error: 'اسم المريض مطلوب.' });
    }
    const ageRaw = req.body.age;
    let age = null;
    if (ageRaw !== undefined && ageRaw !== null && ageRaw !== '') {
      const parsedAge = parseInt(ageRaw, 10);
      if (Number.isNaN(parsedAge) || parsedAge < 0 || parsedAge > 150) {
        return res.status(400).json({ error: 'السن يجب أن يكون رقماً بين 0 و 150.' });
      }
      age = parsedAge;
    }
    const gender = req.body.gender === 'أنثى' ? 'أنثى' : 'ذكر';
    const phone = cleanText(req.body.phone, 40);
    const referring_doctor = cleanText(req.body.referring_doctor, 120);
    const created = await db.withTransaction(async tx => {
      const patient_code = await db.generatePatientCode(tx);
      const result = await tx.run(
        `INSERT INTO patients (patient_code, full_name, age, gender, phone, referring_doctor)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [patient_code, full_name, age, gender, phone, referring_doctor]
      );
      return tx.get(`SELECT * FROM patients WHERE id = ?`, [result.lastID]);
    });
    res.status(201).json(created);
  } catch (err) {
    console.error('POST /api/patients error:', err);
    financeFail(res, err, 'تعذر إضافة بيانات المريض.');
  }
});

app.put('/api/patients/:id', requireRoles('reception', 'admin'), async (req, res) => {
  try {
    const id = parsePositiveId(req.params.id);
    if (!id) return res.status(400).json({ error: 'معرّف المريض غير صالح.' });

    const existing = await db.get(`SELECT * FROM patients WHERE id = ?`, [id]);
    if (!existing) return res.status(404).json({ error: 'المريض غير موجود.' });

    const full_name = cleanText(req.body.full_name ?? existing.full_name, 150);
    if (!full_name) return res.status(400).json({ error: 'اسم المريض مطلوب.' });

    let age = existing.age;
    if (req.body.age !== undefined) {
      if (req.body.age === '' || req.body.age === null) {
        age = null;
      } else {
        const parsedAge = parseInt(req.body.age, 10);
        if (Number.isNaN(parsedAge) || parsedAge < 0 || parsedAge > 150) {
          return res.status(400).json({ error: 'السن غير صالح.' });
        }
        age = parsedAge;
      }
    }
    const gender = req.body.gender ? (req.body.gender === 'أنثى' ? 'أنثى' : 'ذكر') : existing.gender;
    const phone = req.body.phone !== undefined ? cleanText(req.body.phone, 40) : existing.phone;
    const referring_doctor = req.body.referring_doctor !== undefined
      ? cleanText(req.body.referring_doctor, 120)
      : existing.referring_doctor;

    await db.run(
      `UPDATE patients SET full_name = ?, age = ?, gender = ?, phone = ?, referring_doctor = ? WHERE id = ?`,
      [full_name, age, gender, phone, referring_doctor, id]
    );
    const updated = await db.get(`SELECT * FROM patients WHERE id = ?`, [id]);
    res.json(updated);
  } catch (err) {
    console.error('PUT /api/patients/:id error:', err);
    res.status(500).json({ error: 'تعذر تحديث بيانات المريض.' });
  }
});

app.delete('/api/patients/:id', requireRoles('admin'), async (req, res) => {
  try {
    const id = parsePositiveId(req.params.id);
    if (!id) return res.status(400).json({ error: 'معرّف المريض غير صالح.' });

    const patientStudies = await db.all(`SELECT id, patient_id FROM studies WHERE patient_id = ?`, [id]);
    const result = await db.run(`DELETE FROM patients WHERE id = ?`, [id]);
    if (result.changes === 0) return res.status(404).json({ error: 'المريض غير موجود.' });

    for (const st of patientStudies) {
      removeStudyUploadDir(st.patient_id, st.id);
      broadcastEvent('study:deleted', { study_id: st.id });
    }
    res.json({ message: 'تم حذف ملف المريض وجميع فحوصاته ومجلداته بنجاح.' });
  } catch (err) {
    console.error('DELETE /api/patients/:id error:', err);
    financeFail(res, err, 'تعذر حذف المريض.');
  }
});

// Status names in the database are waiting/in_progress/in_review/ready_for_review,
// completed/cancelled/rescheduled (the UI sometimes calls waiting "pending").
// Each workflow has its own role/target/source map; cancelled is terminal.
const STUDY_TRANSITIONS = {
  status: {
    reception: { in_progress: ['waiting', 'rescheduled'] },
    doctor: {},
    admin: { in_progress: ['waiting', 'rescheduled'] }
  },
  send: {
    reception: { in_review: ['waiting', 'in_progress', 'in_review', 'ready_for_review', 'rescheduled'] },
    admin: { in_review: ['waiting', 'in_progress', 'in_review', 'ready_for_review', 'rescheduled'] }
  },
  report: {
    doctor: { in_progress: ['waiting', 'in_progress', 'in_review', 'ready_for_review'], completed: ['waiting', 'in_progress', 'in_review', 'ready_for_review', 'completed'] },
    admin: { in_progress: ['waiting', 'in_progress', 'in_review', 'ready_for_review'], completed: ['waiting', 'in_progress', 'in_review', 'ready_for_review', 'completed'] }
  },
  cancel: {
    reception: { cancelled: ['waiting', 'in_progress', 'in_review', 'ready_for_review', 'rescheduled'] },
    admin: { cancelled: ['waiting', 'in_progress', 'in_review', 'ready_for_review', 'rescheduled'] }
  },
  reschedule: {
    reception: { rescheduled: ['waiting', 'in_progress', 'in_review', 'ready_for_review', 'rescheduled'] },
    admin: { rescheduled: ['waiting', 'in_progress', 'in_review', 'ready_for_review', 'rescheduled'] }
  }
};

function checkStudyTransition(study, user, workflow, target) {
  const requested = typeof target === 'string' ? target : '';
  const error = (status, message) => Object.assign(financeError(status, message), {
    transition: { studyId: study.id, oldStatus: study.status, target: requested.slice(0, 80), workflow }
  });
  if (study.status === 'cancelled') return error(409, 'لا يمكن تغيير حالة فحص ملغى.');
  const roleRules = STUDY_TRANSITIONS[workflow]?.[user.role];
  if (!roleRules) return error(403, 'ليس لديك صلاحية تغيير الحالة بهذه الطريقة.');
  if (!ALLOWED_STATUSES.includes(requested) && !['pending', 'reported', 'approved'].includes(requested)) {
    return error(400, 'حالة الفحص غير صالحة.');
  }
  if (!Object.hasOwn(roleRules, requested)) return error(403, 'ليس لديك صلاحية تغيير الحالة بهذه الطريقة.');
  if (!roleRules[requested].includes(study.status) || (study.signed_at && requested !== 'completed')) {
    return error(409, 'لا يمكن تنفيذ هذا الانتقال من حالة الفحص الحالية.');
  }
  return null;
}

async function logStudyTransition(tx, study, user, target, workflow, outcome = 'accepted', extra = {}) {
  await db.createAuditLog({
    study_id: study.id, action_type: 'edit',
    old_values: JSON.stringify({ status: study.status }),
    new_values: JSON.stringify({ status: target, role: user.role, workflow, outcome, ...extra }),
    reason: `status_transition:${workflow}:${outcome}`, changed_by: user.id
  }, tx);
}

// Rejections must be logged after the failed transaction rolls back. Retain the
// observed old status from the transaction, rather than rereading a raced state.
async function logRejectedTransition(user, error) {
  if (!user || !error.transition) return;
  const { studyId, oldStatus, target, workflow } = error.transition;
  try {
    await db.withTransaction(async tx => {
      if (await tx.get('SELECT id FROM studies WHERE id = ?', [studyId])) {
        await logStudyTransition(tx, { id: studyId, status: oldStatus }, user, target, workflow, 'rejected');
      }
    });
  } catch (auditError) {
    console.error('Failed to audit rejected study transition:', auditError);
  }
}

// Audit role denials that would otherwise be returned by requireRoles before
// the workflow can inspect the study. No PIN or report content is logged.
function requireStudyWorkflowRole(workflow, target, ...roles) {
  return async (req, res, next) => {
    if (roles.includes(req.user.role)) return next();
    const requested = typeof target === 'function' ? target(req) : target;
    if (requested !== undefined) {
      try {
        const id = parsePositiveId(req.params.id);
        const study = id && await db.get('SELECT id, status FROM studies WHERE id = ?', [id]);
        if (study) await logRejectedTransition(req.user, { transition: {
          studyId: study.id, oldStatus: study.status,
          target: typeof requested === 'string' ? requested.slice(0, 80) : '', workflow
        } });
      } catch (error) {
        console.error('Failed to audit denied study workflow:', error);
      }
    }
    return res.status(403).json({ error: 'ليس لديك صلاحية تنفيذ هذا الإجراء.', code: 'FORBIDDEN' });
  };
}

// Explicit allowlists ensure future financial fields cannot silently become
// writable through the ordinary update route. Only the protected workflow may
// change the exam/billing fields supported by the current schema.
const GENERAL_STUDY_EDIT_FIELDS = new Set(['technician_notes']);
const PROTECTED_STUDY_EDIT_FIELDS = new Set([
  'manager_pin', 'reason', 'modality', 'study_name', 'price', 'original_price', 'discount_amount',
  'paid_amount',
  'payment_method', 'expected_paid_amount', 'expected_price', 'technician_notes',
  'debtor_type', 'contracted_entity_id',
  'performing_provider_id', 'assigned_doctor_id', 'preset_id',
  'full_name', 'age', 'phone', 'gender', 'referring_doctor'
]);
function authorizeStudyEdit(mode) {
  return async (req, res, next) => {
    if (!['reception', 'admin'].includes(req.user.role)) {
      return res.status(403).json({ error: 'ليس لديك صلاحية تعديل الفحص.' });
    }
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      return res.status(400).json({ error: 'بيانات التعديل غير صالحة.' });
    }
    // Preserve the dedicated status-route rejection and its audit event.
    if (mode === 'general' && Object.hasOwn(req.body, 'status')) return next();
    if (mode === 'protected') {
      return requireManagerPin(req, res, () => {
        const unsupported = Object.keys(req.body).filter(key => !PROTECTED_STUDY_EDIT_FIELDS.has(key));
        if (unsupported.length) return res.status(400).json({ error: 'يتضمن الطلب حقول تعديل غير مدعومة.' });
        return next();
      });
    }
    const unsupported = Object.keys(req.body).filter(key => !GENERAL_STUDY_EDIT_FIELDS.has(key));
    if (unsupported.length) {
      return res.status(403).json({ error: 'تعديل بيانات الفحص أو القيم المالية يتطلب إجراء تعديل معتمد من المدير.' });
    }
    return next();
  };
}

async function logStudyEdit(tx, { studyId, oldValues, newValues, reason, actorId, actorRole, authorization }) {
  await db.createAuditLog({
    study_id: studyId, action_type: 'edit', old_values: JSON.stringify(oldValues),
    new_values: JSON.stringify({ ...newValues, actor_role: actorRole, authorization }),
    reason, changed_by: actorId, approved_by: authorization.manager_id
  }, tx);
}

// ─── Studies CRUD ───────────────────────────────────────────────────────────

// ── Shared provider-privacy policy for study reads ──────────────────────────
// ONE rule everywhere (worklist, study detail, sibling visit items, visit
// totals, worklist visit aggregates): a doctor only reads studies assigned to
// them — plus unassigned studies unless strict_provider_privacy is on.
// Reception and admin are never scoped. Reused by GET /api/studies, its
// visit_* aggregates, and the GET /api/studies/:id visit projection so a
// doctor can never see a sibling assigned to another provider.
async function studyProviderScope(user) {
  if (!user || user.role !== 'doctor') return null;
  const toggles = await getEffectiveFeatureToggles();
  return { userId: Number(user.id), strict: Boolean(toggles.strict_provider_privacy) };
}
function providerScopeSql(scope, alias) {
  if (!scope) return { sql: '', params: [] };
  const prov = `COALESCE(${alias}.performing_provider_id, ${alias}.assigned_doctor_id)`;
  return scope.strict
    ? { sql: `${prov} = ?`, params: [scope.userId] }
    : { sql: `(${prov} IS NULL OR ${prov} = ?)`, params: [scope.userId] };
}
function providerScopeAllows(scope, row) {
  if (!scope) return true;
  const prov = Number(row && (row.performing_provider_id || row.assigned_doctor_id)) || null;
  if (!prov) return !scope.strict;
  return prov === scope.userId;
}
async function patientHasProviderVisibleStudy(patientId, scope) {
  if (!scope) return true;
  const visible = providerScopeSql(scope, 's');
  const row = await db.get(
    `SELECT 1 FROM studies s WHERE s.patient_id = ? AND ${visible.sql} LIMIT 1`,
    [patientId, ...visible.params]
  );
  return Boolean(row);
}
async function enforcePatientProviderScope(req, res, next) {
  try {
    const patientId = parsePositiveId(req.params.id || req.params.patientId);
    if (!patientId) return next();
    const scope = await studyProviderScope(req.user);
    req.patientProviderScope = scope;
    if (!await patientHasProviderVisibleStudy(patientId, scope)) {
      return res.status(403).json({ error: 'لا تملك صلاحية الوصول إلى ملف هذا المريض.', code: 'PROVIDER_PRIVACY_LOCKED' });
    }
    return next();
  } catch (err) {
    console.error('Patient provider-scope check failed:', err);
    return res.status(503).json({ error: 'تعذر التحقق من صلاحية الوصول؛ أعد المحاولة لاحقاً.' });
  }
}
async function countPatientStudies(patientId, scope) {
  const visible = providerScopeSql(scope, 's');
  const row = await db.get(
    `SELECT COUNT(*) AS total FROM studies s WHERE s.patient_id = ?${visible.sql ? ` AND ${visible.sql}` : ''}`,
    [patientId, ...visible.params]
  );
  return Number(row && row.total) || 0;
}

app.get('/api/studies', requireAuth, async (req, res) => {
  try {
    const conditions = [];
    const params = [];

    if (req.query.modality && ALLOWED_MODALITIES.includes(req.query.modality)) {
      conditions.push(`s.modality = ?`);
      params.push(req.query.modality);
    }
    if (req.query.status === 'pending') {
      conditions.push(`s.status NOT IN ('completed', 'cancelled', 'rescheduled')`);
    } else if (req.query.status === 'review_queue') {
      conditions.push(`s.status IN ('in_review', 'ready_for_review')`);
    } else if (req.query.status && ALLOWED_STATUSES.includes(req.query.status)) {
      conditions.push(`s.status = ?`);
      params.push(req.query.status);
    }

    const rawDate = typeof req.query.date === 'string' ? req.query.date.trim() : '';
    if (rawDate === 'today') {
      conditions.push(`date(s.created_at, 'localtime') = date('now', 'localtime')`);
    } else if (rawDate === 'yesterday') {
      conditions.push(`date(s.created_at, 'localtime') = date('now', 'localtime', '-1 day')`);
    } else if (rawDate === 'last_7_days' || rawDate === '7days') {
      conditions.push(`date(s.created_at, 'localtime') >= date('now', 'localtime', '-6 days')`);
      conditions.push(`date(s.created_at, 'localtime') <= date('now', 'localtime')`);
    } else if (/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) {
      conditions.push(`date(s.created_at, 'localtime') = ?`);
      params.push(rawDate);
    } else if (rawDate !== 'all') {
      if (req.query.from && /^\d{4}-\d{2}-\d{2}$/.test(req.query.from)) {
        conditions.push(`date(s.created_at, 'localtime') >= ?`);
        params.push(req.query.from);
      }
      if (req.query.to && /^\d{4}-\d{2}-\d{2}$/.test(req.query.to)) {
        conditions.push(`date(s.created_at, 'localtime') <= ?`);
        params.push(req.query.to);
      }
    }
    if (req.query.q) {
      const like = `%${cleanText(req.query.q, 100)}%`;
      conditions.push(`(p.full_name LIKE ? OR p.phone LIKE ? OR p.patient_code LIKE ? OR s.accession_number LIKE ? OR s.study_name LIKE ? OR s.report_text LIKE ?)`);
      params.push(like, like, like, like, like, like);
    }
    // Doctor queue must never show cancelled or rescheduled (next-day) studies,
    // and enforces provider queue privacy (never exposing another doctor's assigned cases).
    if (req.user && req.user.role === 'doctor') {
      conditions.push(`s.status NOT IN ('cancelled', 'rescheduled')`);
    }
    const readScope = await studyProviderScope(req.user);
    const effectiveScope = readScope && (readScope.strict || req.query.assigned_only === '1')
      ? { ...readScope, strict: true }
      : readScope;
    if (effectiveScope) {
      const scoped = providerScopeSql(effectiveScope, 's');
      conditions.push(scoped.sql);
      params.push(...scoped.params);
    } else if (req.query.performing_provider_id) {
      const provId = parsePositiveId(req.query.performing_provider_id);
      if (provId) {
        conditions.push(`COALESCE(s.performing_provider_id, s.assigned_doctor_id) = ?`);
        params.push(provId);
      }
    }

    // Visit aggregates follow the same provider policy as the outer row filter
    // (doctor callers only see sibling names/ids of visits they may read).
    // Their bind parameters precede the WHERE parameters in the SQL text.
    const visitAggScope = providerScopeSql(effectiveScope, 'sv');
    const visitAggSql = visitAggScope.sql ? ` AND ${visitAggScope.sql}` : '';
    const visitAggParams = [...visitAggScope.params, ...visitAggScope.params, ...visitAggScope.params];
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = await db.all(
      `SELECT s.*,
              EXISTS(SELECT 1 FROM report_deliveries d WHERE d.study_id=s.id AND d.sent_to='patient') AS delivered_to_patient,
              EXISTS(SELECT 1 FROM report_deliveries d WHERE d.study_id=s.id AND d.sent_to='doctor') AS delivered_to_doctor,
              p.patient_code,
              p.full_name,
              p.age,
              p.gender,
              p.phone,
              p.referring_doctor,
              doc.full_name AS assigned_doctor_name,
              doc.username AS assigned_doctor_username,
              doc.full_name AS performing_provider_name,
              ce.name AS contracted_entity_name,
              ce.entity_type AS contracted_entity_type,
              pp.package_code,
              pp.package_name,
              pp.total_sessions AS package_total_sessions,
              pp.used_sessions AS package_used_sessions,
              pp.remaining_sessions AS package_remaining_sessions,
              pp.remaining_amount AS package_remaining_amount,
              (SELECT COUNT(*) FROM studies s2 WHERE s2.patient_id = s.patient_id) AS patient_study_count,
              (SELECT COUNT(*) FROM approval_requests ar WHERE ar.study_id = s.id AND ar.status = 'pending') AS pending_approvals_count,
              (SELECT COUNT(*) FROM studies sv WHERE COALESCE(sv.visit_id, sv.id) = COALESCE(s.visit_id, s.id) AND sv.status <> 'cancelled'${visitAggSql}) AS visit_study_count,
              (SELECT group_concat(sv.study_name, ' · ') FROM studies sv WHERE COALESCE(sv.visit_id, sv.id) = COALESCE(s.visit_id, s.id) AND sv.status <> 'cancelled'${visitAggSql}) AS visit_study_names,
              (SELECT group_concat(sv.id, ',') FROM studies sv WHERE COALESCE(sv.visit_id, sv.id) = COALESCE(s.visit_id, s.id) AND sv.status <> 'cancelled'${visitAggSql}) AS visit_study_ids
       FROM studies s
       INNER JOIN patients p ON p.id = s.patient_id
       LEFT JOIN users doc ON doc.id = COALESCE(s.performing_provider_id, s.assigned_doctor_id)
       LEFT JOIN contracted_entities ce ON ce.id = s.contracted_entity_id
       LEFT JOIN physio_packages pp ON pp.id = s.package_id
       ${whereClause}
       ORDER BY s.id DESC
       LIMIT 500`,
      [...visitAggParams, ...params]
    );
    res.json(rows.map(attachStudyFolderMeta));
  } catch (err) {
    console.error('GET /api/studies error:', err);
    res.status(500).json({ error: 'حدث خطأ أثناء جلب قائمة الفحوصات.' });
  }
});

app.get('/api/studies/:id', requireAuth, async (req, res) => {
  try {
    const id = parsePositiveId(req.params.id);
    if (!id) return res.status(400).json({ error: 'معرّف الفحص غير صالح.' });

    const row = await db.get(
      `SELECT s.*,
              EXISTS(SELECT 1 FROM report_deliveries d WHERE d.study_id=s.id AND d.sent_to='patient') AS delivered_to_patient,
              EXISTS(SELECT 1 FROM report_deliveries d WHERE d.study_id=s.id AND d.sent_to='doctor') AS delivered_to_doctor,
              p.patient_code,
              p.full_name,
              p.age,
              p.gender,
              p.phone,
              p.referring_doctor,
              doc.full_name AS assigned_doctor_name,
              doc.username AS assigned_doctor_username,
              doc.full_name AS performing_provider_name,
              ce.name AS contracted_entity_name,
              ce.entity_type AS contracted_entity_type,
              pp.package_code,
              pp.package_name,
              pp.total_sessions AS package_total_sessions,
              pp.used_sessions AS package_used_sessions,
              pp.remaining_sessions AS package_remaining_sessions,
              pp.remaining_amount AS package_remaining_amount,
              (SELECT COUNT(*) FROM studies s2 WHERE s2.patient_id = s.patient_id) AS patient_study_count
       FROM studies s
       INNER JOIN patients p ON p.id = s.patient_id
       LEFT JOIN users doc ON doc.id = COALESCE(s.performing_provider_id, s.assigned_doctor_id)
       LEFT JOIN contracted_entities ce ON ce.id = s.contracted_entity_id
       LEFT JOIN physio_packages pp ON pp.id = s.package_id
       WHERE s.id = ?`,
      [id]
    );
    if (!row) return res.status(404).json({ error: 'الفحص غير موجود.' });
    // Same provider-privacy rule as the worklist: a doctor may only open their
    // own cases (plus unassigned ones unless strict privacy is on).
    const readScope = await studyProviderScope(req.user);
    if (!providerScopeAllows(readScope, row)) {
      return res.status(403).json({ error: 'هذه الحالة مسندة لطبيب/أخصائي آخر.', code: 'PROVIDER_PRIVACY_LOCKED' });
    }
    // Every item of the same visit (Visit / Order) for tabs + Job Order receipt.
    // Scope rule: non-cancelled siblings only — the same set the worklist
    // aggregates report — and for doctors only siblings within their provider
    // scope (amounts included), so visit_totals never leaks another provider.
    const visitAnchorId = row.visit_id || row.id;
    const siblingScope = providerScopeSql(readScope, 's');
    const siblingScopeSql = siblingScope.sql ? ` AND ${siblingScope.sql}` : '';
    const visitItems = await db.all(
      `SELECT s.id, s.accession_number, s.modality, s.study_name, s.price, s.original_price, s.discount_amount,
              s.paid_amount, s.remaining_amount, s.payment_method, s.status, s.visit_id, s.created_at,
              s.receptionist_name, s.receipt_printed_count
       FROM studies s
       WHERE COALESCE(s.visit_id, s.id) = ?
         AND s.status <> 'cancelled'${siblingScopeSql}
       ORDER BY s.id ASC`,
      [visitAnchorId, ...siblingScope.params]
    );
    const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
    const visitTotals = {
      count: visitItems.length,
      original_price: round2(visitItems.reduce((acc, it) => acc + (Number(it.original_price) > 0 ? Number(it.original_price) : Number(it.price) || 0), 0)),
      discount_amount: round2(visitItems.reduce((acc, it) => acc + (Number(it.discount_amount) || 0), 0)),
      price: round2(visitItems.reduce((acc, it) => acc + (Number(it.price) || 0), 0)),
      paid_amount: round2(visitItems.reduce((acc, it) => acc + (Number(it.paid_amount) || 0), 0)),
      remaining_amount: round2(visitItems.reduce((acc, it) => acc + (Number(it.remaining_amount) || 0), 0))
    };
    // Every reprint of any sibling must show the SAME original Visit/Order
    // accession: resolve the visit anchor itself (never the reprinting row).
    let visitAccessionNumber = row.accession_number;
    if (visitAnchorId !== row.id) {
      const anchor = await db.get(
        `SELECT accession_number, performing_provider_id, assigned_doctor_id FROM studies WHERE id = ?`,
        [visitAnchorId]
      );
      if (anchor && providerScopeAllows(readScope, anchor)) visitAccessionNumber = anchor.accession_number;
      else if (visitItems.length) visitAccessionNumber = visitItems[0].accession_number;
    }
    res.json({
      ...attachStudyFolderMeta(row),
      visit_items: visitItems,
      visit_totals: visitTotals,
      visit_accession_number: visitAccessionNumber
    });
  } catch (err) {
    console.error('GET /api/studies/:id error:', err);
    res.status(500).json({ error: 'تعذر جلب تفاصيل الفحص.' });
  }
});

// ─── Unified Case ID Lookup & Longitudinal Patient History ──────────────────

async function buildPatientCaseDossier(patientRow, matchedStudyId = null, readScope = null) {
  const rowScope = providerScopeSql(readScope, 's');
  const visitScope = providerScopeSql(readScope, 'sv');
  const visitFilter = visitScope.sql ? ` AND ${visitScope.sql}` : '';
  const studyRows = await db.all(
    `SELECT s.*,
            p.patient_code,
            p.full_name,
            p.age,
            p.gender,
            p.phone,
            p.referring_doctor,
            doc.full_name AS assigned_doctor_name,
            doc.username AS assigned_doctor_username,
            (SELECT COUNT(*) FROM studies sv WHERE COALESCE(sv.visit_id, sv.id) = COALESCE(s.visit_id, s.id) AND sv.status <> 'cancelled'${visitFilter}) AS visit_study_count,
            (SELECT group_concat(sv.study_name, ' · ') FROM studies sv WHERE COALESCE(sv.visit_id, sv.id) = COALESCE(s.visit_id, s.id) AND sv.status <> 'cancelled'${visitFilter}) AS visit_study_names,
            (SELECT group_concat(sv.id, ',') FROM studies sv WHERE COALESCE(sv.visit_id, sv.id) = COALESCE(s.visit_id, s.id) AND sv.status <> 'cancelled'${visitFilter}) AS visit_study_ids
     FROM studies s
     INNER JOIN patients p ON p.id = s.patient_id
     LEFT JOIN users doc ON doc.id = COALESCE(s.performing_provider_id, s.assigned_doctor_id)
     WHERE s.patient_id = ?${rowScope.sql ? ` AND ${rowScope.sql}` : ''}
     ORDER BY datetime(s.created_at) DESC, s.id DESC`,
    [...visitScope.params, ...visitScope.params, ...visitScope.params, patientRow.id, ...rowScope.params]
  );
  if (readScope && !studyRows.length) return null;

  let completedCount = 0;
  let totalImages = 0;
  let totalPrice = 0;
  let totalPaid = 0;
  let totalRemaining = 0;

  const enrichedStudies = studyRows.map((row) => {
    const withMeta = attachStudyFolderMeta(row);
    const images = listStudyImages(row);
    if (row.status === 'completed') completedCount += 1;
    totalImages += images.length;
    totalPrice += Number(row.price) || 0;
    totalPaid += Number(row.paid_amount) || 0;
    totalRemaining += Number(row.remaining_amount) || 0;
    return {
      ...withMeta,
      patient_study_count: studyRows.length,
      images
    };
  });

  const resolvedMatchedStudyId = enrichedStudies.some(study => Number(study.id) === Number(matchedStudyId))
    ? Number(matchedStudyId)
    : (enrichedStudies.length > 0 ? enrichedStudies[0].id : null);

  return {
    patient: {
      ...patientRow,
      case_id: patientRow.patient_code,
      short_case_id: `#${patientRow.id}`
    },
    matched_study_id: resolvedMatchedStudyId,
    summary: {
      total_studies: enrichedStudies.length,
      completed_studies: completedCount,
      pending_studies: Math.max(0, enrichedStudies.length - completedCount),
      total_images: totalImages,
      total_price: Math.round(totalPrice * 100) / 100,
      total_paid: Math.round(totalPaid * 100) / 100,
      total_remaining: Math.round(totalRemaining * 100) / 100
    },
    studies: enrichedStudies
  };
}

app.get('/api/cases/lookup', requireAuth, async (req, res) => {
  try {
    const rawQuery = cleanText(req.query.q, 120);
    if (!rawQuery) {
      return res.status(400).json({ error: 'أدخل رقم الحالة (ID) أو كود المريض أو رقم الفحص للبحث.' });
    }

    const readScope = await studyProviderScope(req.user);
    const normalized = rawQuery.replace(/^#/, '').trim();
    let matchedPatient = null;
    let matchedStudyId = null;

    // 1. Exact case-insensitive match on Unified Case ID (patient_code e.g. 1001 or legacy PAT-2026-0001)
    matchedPatient = await db.get(
      `SELECT * FROM patients WHERE UPPER(patient_code) = UPPER(?) LIMIT 1`,
      [normalized]
    );

    // 2. Exact numeric fallback: check patients.id, then studies.id
    if (!matchedPatient && /^\d+$/.test(normalized)) {
      const numericId = parsePositiveId(normalized);
      if (numericId) {
        matchedPatient = await db.get(`SELECT * FROM patients WHERE id = ?`, [numericId]);
        if (!matchedPatient) {
          const studyMatch = await db.get(`SELECT id, patient_id FROM studies WHERE id = ?`, [numericId]);
          if (studyMatch) {
            matchedStudyId = studyMatch.id;
            matchedPatient = await db.get(`SELECT * FROM patients WHERE id = ?`, [studyMatch.patient_id]);
          }
        }
      }
    }

    // 3. Exact case-insensitive match on accession_number (e.g. ACC-20261129-001)
    if (!matchedPatient) {
      const studyByAcc = await db.get(
        `SELECT id, patient_id FROM studies WHERE UPPER(accession_number) = UPPER(?) LIMIT 1`,
        [normalized]
      );
      if (studyByAcc) {
        matchedStudyId = studyByAcc.id;
        matchedPatient = await db.get(`SELECT * FROM patients WHERE id = ?`, [studyByAcc.patient_id]);
      }
    }

    // 4. Fallback: exact phone or partial match on code / accession / phone / full_name
    if (!matchedPatient) {
      const like = `%${normalized}%`;
      const candidates = await db.all(
        `SELECT DISTINCT p.*
         FROM patients p
         LEFT JOIN studies s ON s.patient_id = p.id
         WHERE UPPER(p.patient_code) LIKE UPPER(?)
            OR UPPER(COALESCE(s.accession_number, '')) LIKE UPPER(?)
            OR p.phone LIKE ?
            OR p.full_name LIKE ?
         ORDER BY p.id DESC
         LIMIT 10`,
        [like, like, like, like]
      );

      const visibleCandidates = [];
      for (const candidate of candidates) {
        if (await patientHasProviderVisibleStudy(candidate.id, readScope)) visibleCandidates.push(candidate);
      }
      if (visibleCandidates.length === 1) {
        matchedPatient = visibleCandidates[0];
        const matchingStudy = await db.get(
          `SELECT id FROM studies WHERE patient_id = ? AND UPPER(accession_number) LIKE UPPER(?) ORDER BY id DESC LIMIT 1`,
          [matchedPatient.id, like]
        );
        if (matchingStudy) matchedStudyId = matchingStudy.id;
      } else if (visibleCandidates.length > 1) {
        const listWithCounts = await Promise.all(
          visibleCandidates.map(async (p) => ({
            ...p,
            case_id: p.patient_code,
            short_case_id: `#${p.id}`,
            study_count: await countPatientStudies(p.id, readScope)
          }))
        );
        return res.json({
          multiple: true,
          matches: listWithCounts
        });
      }
    }

    if (!matchedPatient) {
      return res.status(404).json({ error: `لم يتم العثور على ملف حالة مطابق لـ "${rawQuery}".` });
    }

    const dossier = await buildPatientCaseDossier(matchedPatient, matchedStudyId, readScope);
    if (!dossier) return res.status(404).json({ error: `لم يتم العثور على ملف حالة مطابق لـ "${rawQuery}".` });
    res.json({ multiple: false, ...dossier });
  } catch (err) {
    console.error('GET /api/cases/lookup error:', err);
    res.status(500).json({ error: 'حدث خطأ أثناء البحث عن ملف الحالة.' });
  }
});

app.get('/api/patients/:id/history', requireAuth, async (req, res) => {
  try {
    const patientId = parsePositiveId(req.params.id);
    if (!patientId) return res.status(400).json({ error: 'معرّف الحالة غير صالح.' });

    const patient = await db.get(`SELECT * FROM patients WHERE id = ?`, [patientId]);
    if (!patient) return res.status(404).json({ error: 'ملف المريض غير موجود.' });

    const readScope = Object.hasOwn(req, 'patientProviderScope')
      ? req.patientProviderScope
      : await studyProviderScope(req.user);
    const dossier = await buildPatientCaseDossier(patient, null, readScope);
    if (!dossier) return res.status(404).json({ error: 'ملف المريض غير موجود.' });
    res.json(dossier);
  } catch (err) {
    console.error('GET /api/patients/:id/history error:', err);
    res.status(500).json({ error: 'تعذر تحميل سجل الفحوصات السابقة للمريض.' });
  }
});

// ─── Patient Prior Studies Archive & Mobile Scan Intake (Pro Add-on) ────────
// License-gated (`prior_studies_archive` baked into the signed license payload).
// Files live under uploads/patient-history/<patient_id>/ — fully excluded from
// smart image-only pruning and captured by full backup/restore.

// Uploadable document families for the permanent patient record.
// Word (.docx) and Excel (.xlsx) are accepted as OPAQUE documents: they are
// validated by magic bytes, stored under a server-generated name and are NEVER
// rendered in the interface — only offered for download. This preserves the
// existing PDF/image safety model and adds no new active content path.
const PATIENT_ATTACHMENT_EXTS = new Set(['.pdf', '.jpg', '.jpeg', '.png', '.webp', '.docx', '.xlsx']);
const PATIENT_ATTACHMENT_MIMES = new Set([
  'application/pdf', 'image/jpeg', 'image/png', 'image/webp',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/octet-stream', 'application/zip'
]);
const PATIENT_ATTACHMENT_MIME_BY_EXT = Object.freeze({
  '.pdf': 'application/pdf', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
});
const PATIENT_ATTACHMENT_OPAQUE_EXTS = new Set(['.docx', '.xlsx']);
const PATIENT_ATTACHMENT_CATEGORIES = Object.freeze([
  'prior_studies', 'lab_report', 'radiology_report', 'prescription', 'other',
  'clinical_note', 'discharge_summary', 'referral', 'consent'
]);
const PATIENT_ATTACHMENT_MAX_BYTES = 15 * 1024 * 1024;
const PATIENT_ATTACHMENT_MAX_FILES = 10;
const MOBILE_SCAN_TOKEN_TTL_MS = 30 * 60 * 1000;
const MOBILE_SCAN_TOKEN_MAX_FILES = 200;

const uploadPatientAttachments = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: PATIENT_ATTACHMENT_MAX_BYTES, files: PATIENT_ATTACHMENT_MAX_FILES },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    const mime = (file.mimetype || '').toLowerCase();
    if (PATIENT_ATTACHMENT_EXTS.has(ext) && PATIENT_ATTACHMENT_MIMES.has(mime)) return cb(null, true);
    return cb(new Error('يُسمح فقط بملفات PDF أو صور JPG / PNG / WebP أو مستندات Word (.docx) و Excel (.xlsx). لا تُقبل الملفات التنفيذية أو المضغوطة.'));
  }
});

// Multer middleware errors (size/count limits, rejected file types) must surface
// as 400 with a clear Arabic message instead of falling through to the 500
// global error handler (the middleware runs BEFORE the route's try/catch).
function withPatientAttachmentUploadErrors(multerMiddleware) {
  return (req, res, next) => {
    multerMiddleware(req, res, (err) => {
      if (!err) return next();
      if (err instanceof multer.MulterError) {
        const isSize = err.code === 'LIMIT_FILE_SIZE';
        return res.status(400).json({
          error: isSize ? 'حجم الملف يتجاوز الحد الأقصى (15 ميجابايت للملف).' : (err.message || 'تعذر رفع الملفات.'),
          code: isSize ? 'FILE_TOO_LARGE' : 'UPLOAD_INVALID'
        });
      }
      return res.status(400).json({ error: err.message || 'تعذر رفع الملفات.', code: 'UPLOAD_INVALID' });
    });
  };
}

// True content sniffing: the extension and declared mimetype are never trusted
// on their own; the magic bytes must match one of the allowed formats.
function detectPatientAttachmentMime(buffer, declaredExt = '') {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  if (buffer.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  if (buffer[0] === 0xFF && buffer[1] === 0xD8 && buffer[2] === 0xFF) return 'image/jpeg';
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4E && buffer[3] === 0x47) return 'image/png';
  if (buffer.subarray(0, 4).toString('latin1') === 'RIFF' && buffer.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  // OOXML (Word/Excel) files are ZIP containers. The archive is treated as an
  // opaque blob; the declared extension only selects the stored MIME label.
  const isZip = buffer[0] === 0x50 && buffer[1] === 0x4B && (buffer[2] === 0x03 || buffer[2] === 0x05 || buffer[2] === 0x07);
  if (isZip && PATIENT_ATTACHMENT_OPAQUE_EXTS.has(declaredExt)) return PATIENT_ATTACHMENT_MIME_BY_EXT[declaredExt];
  return null;
}

function getPatientHistoryDir(patientId) {
  const resolvedRoot = path.resolve(PATIENT_HISTORY_DIR);
  const dir = path.resolve(resolvedRoot, String(patientId));
  if (!dir.startsWith(resolvedRoot + path.sep)) {
    throw financeError(400, 'مسار ملف المريض غير آمن.');
  }
  return dir;
}

function savePatientAttachmentFile(file, patientDir) {
  const declaredExt = path.extname(file.originalname || '').toLowerCase();
  const realMime = detectPatientAttachmentMime(file.buffer, declaredExt);
  if (!realMime) {
    throw financeError(400, `محتوى الملف «${path.basename(file.originalname || 'ملف')}» لا يطابق صيغة PDF أو صورة JPG / PNG / WebP أو مستند Word / Excel صالح.`);
  }
  const ext = Object.entries(PATIENT_ATTACHMENT_MIME_BY_EXT).find(([, mime]) => mime === realMime)?.[0] || '.bin';
  const stem = path.basename(file.originalname || 'attachment', path.extname(file.originalname || ''))
    .replace(/[^\p{L}\p{N}_-]+/gu, '_')
    .replace(/_+/g, '_')
    .slice(0, 60) || 'attachment';
  const filename = `att-${Date.now()}-${crypto.randomBytes(5).toString('hex')}-${stem}${ext}`;
  const destPath = path.resolve(patientDir, filename);
  if (!destPath.startsWith(path.resolve(patientDir) + path.sep)) {
    throw financeError(400, 'مسار حفظ الملف غير آمن.');
  }
  fs.mkdirSync(patientDir, { recursive: true });
  fs.writeFileSync(destPath, file.buffer, { flag: 'wx' });
  return {
    filename,
    relative_path: `patient-history/${path.basename(patientDir)}/${filename}`,
    mime_type: realMime,
    file_size: file.buffer.length
  };
}

function sanitizePatientAttachmentRow(row) {
  const filename = path.basename(String(row.file_path || ''));
  const isImage = String(row.mime_type || '').startsWith('image/');
  return {
    id: row.id,
    patient_id: row.patient_id,
    study_id: row.study_id || null,
    title: row.title,
    category: row.category,
    file: filename,
    mime_type: row.mime_type,
    file_ext: path.extname(filename).toLowerCase(),
    is_image: isImage,
    file_size: Number(row.file_size) || 0,
    uploaded_by: row.uploaded_by || null,
    uploaded_by_name: row.uploaded_by_name || '',
    created_at: row.created_at,
    url: `/api/patient-attachments/${row.id}/file`,
    download_url: `/api/patient-attachments/${row.id}/file?download=1`
  };
}

async function assertPatientVisibleToDoctor(patientId, user) {
  if (!user || user.role !== 'doctor') return;
  const toggles = await getEffectiveFeatureToggles();
  if (!toggles.strict_provider_privacy) return;
  const row = await db.get(
    `SELECT id FROM studies
     WHERE patient_id = ?
       AND COALESCE(performing_provider_id, assigned_doctor_id) = ?
     LIMIT 1`,
    [patientId, user.id]
  );
  if (!row) {
    throw financeError(403, 'لا توجد حالات مسندة لك لهذا المريض؛ عرض أرشيفه متاح للطبيب المسند فقط (خصوصية القوائم).');
  }
}

// Short-lived Mobile Scan Token: reception prints/shows a QR code, the phone
// opens the LAN URL and uploads patient documents without any login session.
// Tokens are kept hashed in memory only (sha256) and expire automatically.
const mobileScanTokens = new Map();

function mintMobileScanToken(patientId, user) {
  // Opportunistic cleanup of expired tokens.
  const now = Date.now();
  for (const [hash, entry] of mobileScanTokens) {
    if (entry.expiresAtMs <= now) mobileScanTokens.delete(hash);
  }
  if (mobileScanTokens.size >= 50) {
    throw financeError(429, 'هناك عدد كبير من رموز التصوير بالموبايل النشطة حالياً؛ أعد المحاولة بعد قليل.');
  }
  const rawToken = crypto.randomBytes(24).toString('base64url');
  const tokenHash = crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex');
  mobileScanTokens.set(tokenHash, {
    patientId,
    createdById: user.id,
    createdByName: user.full_name || user.username,
    expiresAtMs: now + MOBILE_SCAN_TOKEN_TTL_MS,
    uploadedFiles: 0
  });
  return { rawToken, expiresAtMs: now + MOBILE_SCAN_TOKEN_TTL_MS };
}

function resolveMobileScanToken(rawToken) {
  const tokenHash = crypto.createHash('sha256').update(String(rawToken || ''), 'utf8').digest('hex');
  const entry = mobileScanTokens.get(tokenHash);
  if (!entry) return null;
  if (entry.expiresAtMs <= Date.now()) {
    mobileScanTokens.delete(tokenHash);
    return null;
  }
  return { tokenHash, entry };
}

function resolveMobileScanUploadOrigin() {
  // Mobile upload tokens are bearer credentials in the URL. Never construct
  // that URL from X-Forwarded-Host or silently downgrade a TLS deployment.
  if (publicOrigin) return publicOrigin;

  // The only supported plaintext exception is an explicitly acknowledged,
  // private-LAN bind. Use the configured private address rather than the
  // request Host header so a crafted Host cannot poison the QR destination.
  if (!isLoopbackHost(BIND_HOST) && process.env.MEDCORE_ALLOW_INSECURE_LAN_HTTP === '1') {
    const addresses = systemInfo.listNetworkAddresses(os.networkInterfaces(), PORT, { bindHost: BIND_HOST })
      .filter((item) => item.reachable_from_lan);
    const address = BIND_HOST === '0.0.0.0' ? addresses[0]?.address : BIND_HOST;
    if (address) return `http://${address}:${PORT}`;
  }

  throw financeError(503, 'لإنشاء رابط تصوير آمن، اضبط RIS_PUBLIC_ORIGIN على عنوان HTTPS للوكيل المحلي.');
}

// A doctor may also attach documents to the permanent record (e.g. an external
// lab report during a consultation) when the administrator granted the granular
// upload permission. The paid add-on still gates the archive itself.
app.post('/api/patients/:patientId/attachments',
  requireRoles('reception', 'doctor', 'admin'),
  requireRecordPermission('upload_attachments'),
  requireLicensedFeature('prior_studies_archive'),
  withPatientAttachmentUploadErrors(uploadPatientAttachments.array('files', PATIENT_ATTACHMENT_MAX_FILES)),
  async (req, res) => {
    try {
      const patientId = parsePositiveId(req.params.patientId);
      if (!patientId) throw financeError(400, 'معرّف المريض غير صالح.');
      const patient = await db.get('SELECT id, patient_code, full_name FROM patients WHERE id = ?', [patientId]);
      if (!patient) throw financeError(404, 'المريض غير موجود.');

      // Widening the guard to doctors must not let a doctor write into a chart
      // that strict provider privacy prevents them from opening.
      await assertPatientVisibleToDoctor(patientId, req.user);

      const category = PATIENT_ATTACHMENT_CATEGORIES.includes(req.body?.category) ? req.body.category : 'prior_studies';
      const notes = cleanText(req.body?.notes, 500);
      const files = Array.isArray(req.files) ? req.files : [];
      if (!files.length) throw financeError(400, 'لم يتم إرفاق أي ملفات للرفع.');

      let studyId = null;
      const rawStudyId = req.body?.study_id;
      if (rawStudyId !== undefined && rawStudyId !== null && rawStudyId !== '') {
        studyId = parsePositiveId(rawStudyId);
        if (!studyId) throw financeError(400, 'معرّف الحالة المرتبط غير صالح.');
        const study = await db.get(
          'SELECT id, patient_id, modality, clinical_data_json FROM studies WHERE id = ?',
          [studyId]
        );
        if (!study || Number(study.patient_id) !== Number(patientId)) {
          throw financeError(400, 'الحالة المحددة لا تنتمي لهذا المريض.');
        }
        // Patient ownership is not write scope: filing a document under another
        // department's examination needs write access to that department, or a
        // department-limited doctor could attach to a chart they cannot read.
        let uploadClinical = {};
        try { uploadClinical = JSON.parse(study.clinical_data_json || '{}'); } catch (_) { uploadClinical = {}; }
        const uploadScope = await resolveRecordScopeFor(req.user);
        const uploadDescription = uploadScope.describeStudy(study, uploadClinical);
        if (!uploadScope.canWriteDepartment(uploadDescription.department)) {
          throw Object.assign(
            financeError(403, 'لا تملك صلاحية إضافة مستند إلى حالة في قسم آخر.'),
            { code: 'RECORD_DEPARTMENT_DENIED', department: uploadDescription.department }
          );
        }
      }

      const patientDir = getPatientHistoryDir(patientId);
      const created = [];
      for (const file of files) {
        const saved = savePatientAttachmentFile(file, patientDir);
        const title = cleanText(req.body?.title, 150)
          || path.basename(file.originalname || 'مرفق', path.extname(file.originalname || '')).slice(0, 150)
          || 'مرفق ملف المريض';
        const insert = await db.run(
          `INSERT INTO patient_attachments (patient_id, study_id, title, category, notes, file_path, mime_type, file_size, uploaded_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [patientId, studyId, title, category, notes, saved.relative_path, saved.mime_type, saved.file_size, req.user.id]
        );
        created.push({
          id: Number(insert.lastID),
          title,
          category,
          file: saved.filename,
          mime_type: saved.mime_type,
          file_size: saved.file_size,
          url: `/api/patient-attachments/${Number(insert.lastID)}/file`
        });
      }

      await db.createAuditLog({
        study_id: studyId,
        action_type: 'edit',
        old_values: '{}',
        new_values: JSON.stringify({ event: 'patient_attachments_uploaded', patient_id: patientId, count: created.length, category }),
        reason: 'patient_attachment_uploaded',
        changed_by: req.user.id,
        approved_by: null
      });
      broadcastEvent('patient:attachments_updated', { patient_id: patientId });

      const totalRow = await db.get('SELECT COUNT(*) AS count, COALESCE(SUM(file_size),0) AS total FROM patient_attachments WHERE patient_id = ?', [patientId]);
      res.status(201).json({
        ok: true,
        patient: { id: patient.id, patient_code: patient.patient_code, full_name: patient.full_name },
        created,
        count: Number(totalRow.count) || 0,
        total_size: Number(totalRow.total) || 0,
        message: `تم إضافة ${created.length} ملف إلى أرشيف الفحوصات السابقة للمريض بنجاح.`
      });
    } catch (err) {
      if (err && err.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({ error: `حجم الملف يتجاوز الحد الأقصى (15 ميجابايت للملف).`, code: 'FILE_TOO_LARGE' });
      }
      if (err instanceof multer.MulterError) {
        return res.status(400).json({ error: err.message || 'تعذر رفع الملفات.', code: 'UPLOAD_INVALID' });
      }
      financeFail(res, err, 'تعذر رفع ملفات أرشيف الفحوصات السابقة.');
    }
  });

app.get('/api/patients/:patientId/attachments',
  requireAuth,
  requireRecordPermission('view_attachments'),
  requireLicensedFeature('prior_studies_archive'),
  async (req, res) => {
  try {
    const patientId = parsePositiveId(req.params.patientId);
    if (!patientId) return res.status(400).json({ error: 'معرّف المريض غير صالح.' });
    const patient = await db.get('SELECT id, patient_code, full_name FROM patients WHERE id = ?', [patientId]);
    if (!patient) return res.status(404).json({ error: 'المريض غير موجود.' });

    await assertPatientVisibleToDoctor(patientId, req.user);

    const rows = await db.all(
      `SELECT pa.*, u.full_name AS uploaded_by_name
       FROM patient_attachments pa
       LEFT JOIN users u ON u.id = pa.uploaded_by
       WHERE pa.patient_id = ?
       ORDER BY pa.created_at DESC, pa.id DESC`,
      [patientId]
    );
    // Department-scoped: documents that belong to a department this caller may
    // not open are removed from the list, not merely hidden in the interface.
    //
    // The scope is resolved ONCE for the whole list and the linked studies are
    // fetched in a single batch — resolving the facility and licence per row
    // made the cost grow with the archive size. Only an explicit scope DENIAL
    // drops a row; any other failure propagates, so a broken lookup cannot
    // silently return a short list that looks complete.
    const listScope = await resolveRecordScopeFor(req.user);
    const linkedStudyIds = [...new Set(rows.filter((r) => r.study_id).map((r) => Number(r.study_id)))];
    const linkedStudies = new Map();
    if (linkedStudyIds.length) {
      const studyRows = await db.all(
        `SELECT id, modality, clinical_data_json FROM studies
         WHERE id IN (${linkedStudyIds.map(() => '?').join(',')})`,
        linkedStudyIds
      );
      for (const row of studyRows) linkedStudies.set(Number(row.id), row);
    }
    const departmentOfAttachment = (row) => {
      if (!row.study_id) return '';
      const linked = linkedStudies.get(Number(row.study_id));
      if (!linked) return '';
      let clinical = {};
      try { clinical = JSON.parse(linked.clinical_data_json || '{}'); } catch (_) { clinical = {}; }
      return listScope.describeStudy(linked, clinical).department;
    };
    const visible = rows.filter((row) => listScope.canAccessDepartment(departmentOfAttachment(row)));
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ok: true,
      patient: { id: patient.id, patient_code: patient.patient_code, full_name: patient.full_name },
      count: visible.length,
      total_size: visible.reduce((sum, row) => sum + (Number(row.file_size) || 0), 0),
      attachments: visible.map(sanitizePatientAttachmentRow)
    });
  } catch (err) {
    financeFail(res, err, 'تعذر تحميل أرشيف الفحوصات السابقة للمريض.');
  }
});

app.get('/api/patient-attachments/:id/file',
  requireAuth,
  requireRecordPermission('view_attachments'),
  requireLicensedFeature('prior_studies_archive'),
  async (req, res) => {
  try {
    const id = parsePositiveId(req.params.id);
    if (!id) return res.status(400).json({ error: 'معرّف المرفق غير صالح.' });
    const row = await db.get('SELECT * FROM patient_attachments WHERE id = ?', [id]);
    if (!row) return res.status(404).json({ error: 'المرفق غير موجود.' });

    // A document the caller's department may not open is not served at all.
    await assertAttachmentScope(row, req.user);
    await assertPatientVisibleToDoctor(Number(row.patient_id), req.user);

    const wantsDownload = req.query.download === '1' || req.query.download === 'true';
    // Word / Excel are OPAQUE documents: they are never rendered in-app, so
    // "preview" and "download" are the same operation. Changing
    // Content-Disposition is not an access control, so these types require the
    // download grant even when the request is classified as a preview.
    const opaqueOffice = ['word', 'excel'].includes(medicalRecord.attachmentTypeOf(row));
    if (wantsDownload || opaqueOffice) {
      const effective = await resolveUserRecordPermissions(req.user);
      if (!recordPermissions.hasPermission(effective, 'download_attachments')) {
        return res.status(403).json({
          error: 'ليس لديك صلاحية «تنزيل المرفقات».',
          code: 'RECORD_PERMISSION_DENIED',
          permission: 'download_attachments'
        });
      }
    }

    // file_path is stored relative to the managed uploads root
    // (patient-history/<patient_id>/<file>) so backups/restores stay portable.
    const resolvedRoot = path.resolve(UPLOADS_DIR);
    const historyRoot = path.resolve(PATIENT_HISTORY_DIR);
    const filePath = path.resolve(resolvedRoot, String(row.file_path || ''));
    if (!filePath.startsWith(historyRoot + path.sep) || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      return res.status(404).json({ error: 'ملف المرفق غير موجود على القرص.' });
    }
    const download = wantsDownload || opaqueOffice;
    const safeName = String(row.title || 'attachment').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, 120) || 'attachment';
    // `no-store`, like the list route: a cached copy would survive a permission
    // change for the lifetime of the cache and defeat the check above.
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', String(row.mime_type || 'application/octet-stream'));
    res.setHeader('Content-Disposition', `${download ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(safeName)}`);
    return res.sendFile(filePath);
  } catch (err) {
    financeFail(res, err, 'تعذر عرض ملف المرفق.');
  }
});

app.delete('/api/patient-attachments/:id',
  requireRoles('reception', 'admin'),
  requireLicensedFeature('prior_studies_archive'),
  async (req, res) => {
    try {
      const id = parsePositiveId(req.params.id);
      if (!id) throw financeError(400, 'معرّف المرفق غير صالح.');
      const row = await db.get('SELECT * FROM patient_attachments WHERE id = ?', [id]);
      if (!row) throw financeError(404, 'المرفق غير موجود.');
      await assertAttachmentScope(row, req.user, { purpose: 'write' });

      const resolvedRoot = path.resolve(UPLOADS_DIR);
      const historyRoot = path.resolve(PATIENT_HISTORY_DIR);
      const filePath = path.resolve(resolvedRoot, String(row.file_path || ''));
      if (filePath.startsWith(historyRoot + path.sep) && fs.existsSync(filePath)) {
        fs.rmSync(filePath, { force: true });
      }
      await db.run('DELETE FROM patient_attachments WHERE id = ?', [id]);
      await db.createAuditLog({
        study_id: null,
        action_type: 'delete',
        old_values: JSON.stringify({ patient_id: row.patient_id, title: row.title, category: row.category, file_path: row.file_path }),
        new_values: '{}',
        reason: 'patient_attachment_deleted',
        changed_by: req.user.id,
        approved_by: req.user.id
      });
      broadcastEvent('patient:attachments_updated', { patient_id: row.patient_id });
      res.json({ ok: true, message: 'تم حذف المرفق من أرشيف الفحوصات السابقة بنجاح.' });
    } catch (err) {
      financeFail(res, err, 'تعذر حذف المرفق.');
    }
  });

app.post('/api/patients/:patientId/mobile-scan-token',
  requireRoles('reception', 'admin'),
  requireLicensedFeature('prior_studies_archive'),
  async (req, res) => {
    try {
      const patientId = parsePositiveId(req.params.patientId);
      if (!patientId) throw financeError(400, 'معرّف المريض غير صالح.');
      const patient = await db.get('SELECT id, patient_code, full_name FROM patients WHERE id = ?', [patientId]);
      if (!patient) throw financeError(404, 'المريض غير موجود.');

      const { rawToken, expiresAtMs } = mintMobileScanToken(patientId, req.user);
      const uploadUrl = `${resolveMobileScanUploadOrigin(req)}/mobile-upload.html?token=${encodeURIComponent(rawToken)}`;
      const qrDataUrl = await QRCode.toDataURL(uploadUrl, { width: 320, margin: 1, errorCorrectionLevel: 'M' });
      res.status(201).json({
        ok: true,
        token: rawToken,
        upload_url: uploadUrl,
        qr_data_url: qrDataUrl,
        expires_at: new Date(expiresAtMs).toISOString(),
        expires_in_seconds: Math.round((expiresAtMs - Date.now()) / 1000),
        patient: { id: patient.id, patient_code: patient.patient_code, full_name: patient.full_name },
        message: 'امسح رمز QR بكاميرا الموبايل لفتح صفحة التصوير ورفع أوراق المريض مباشرة.'
      });
    } catch (err) {
      financeFail(res, err, 'تعذر إنشاء رمز التصوير بالموبايل.');
    }
  });

app.get('/api/mobile-scan/:token/info', async (req, res) => {
  try {
    const resolved = resolveMobileScanToken(req.params.token);
    if (!resolved) return res.status(404).json({ error: 'رمز التصوير غير صالح أو منتهي الصلاحية؛ اطلب رمزاً جديداً من موظف الاستقبال.' });
    const license = await db.getSystemLicenseState();
    if (!license.is_active || !licensing.hasLicensedFeature(license.features, 'prior_studies_archive')) {
      return res.status(403).json({ error: 'ميزة التصوير بالموبايل غير مفعّلة في ترخيص المنشأة.', code: 'FEATURE_NOT_LICENSED' });
    }
    const patient = await db.get('SELECT id, patient_code, full_name FROM patients WHERE id = ?', [resolved.entry.patientId]);
    if (!patient) return res.status(404).json({ error: 'المريض غير موجود.' });
    const countRow = await db.get('SELECT COUNT(*) AS count FROM patient_attachments WHERE patient_id = ?', [patient.id]);
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ok: true,
      patient: { id: patient.id, patient_code: patient.patient_code, full_name: patient.full_name },
      created_by: resolved.entry.createdByName,
      existing_count: Number(countRow.count) || 0,
      expires_at: new Date(resolved.entry.expiresAtMs).toISOString(),
      max_files: Math.max(0, MOBILE_SCAN_TOKEN_MAX_FILES - resolved.entry.uploadedFiles)
    });
  } catch (err) {
    console.error('GET /api/mobile-scan/:token/info error:', err);
    res.status(500).json({ error: 'تعذر التحقق من رمز التصوير.' });
  }
});

app.post('/api/mobile-scan/:token/attachments',
  withPatientAttachmentUploadErrors(uploadPatientAttachments.array('files', PATIENT_ATTACHMENT_MAX_FILES)),
  async (req, res) => {
    try {
      const resolved = resolveMobileScanToken(req.params.token);
      if (!resolved) return res.status(404).json({ error: 'رمز التصوير غير صالح أو منتهي الصلاحية؛ اطلب رمزاً جديداً من موظف الاستقبال.' });
      const license = await db.getSystemLicenseState();
      if (!license.is_active || !licensing.hasLicensedFeature(license.features, 'prior_studies_archive')) {
        return res.status(403).json({ error: 'ميزة التصوير بالموبايل غير مفعّلة في ترخيص المنشأة.', code: 'FEATURE_NOT_LICENSED' });
      }
      const { tokenHash, entry } = resolved;
      const files = Array.isArray(req.files) ? req.files : [];
      if (!files.length) return res.status(400).json({ error: 'لم يتم إرفاق أي صور للرفع.' });
      if (entry.uploadedFiles + files.length > MOBILE_SCAN_TOKEN_MAX_FILES) {
        return res.status(400).json({ error: 'تم استهلاك الحد الأقصى للملفات لهذا الرمز.' });
      }
      const patient = await db.get('SELECT id, patient_code, full_name FROM patients WHERE id = ?', [entry.patientId]);
      if (!patient) return res.status(404).json({ error: 'المريض غير موجود.' });

      const patientDir = getPatientHistoryDir(entry.patientId);
      const created = [];
      for (const file of files) {
        const saved = savePatientAttachmentFile(file, patientDir);
        const title = cleanText(req.body?.title, 150)
          || path.basename(file.originalname || 'تصوير موبايل', path.extname(file.originalname || '')).slice(0, 150)
          || 'تصوير موبايل';
        const insert = await db.run(
          `INSERT INTO patient_attachments (patient_id, study_id, title, category, file_path, mime_type, file_size, uploaded_by)
           VALUES (?, NULL, ?, 'prior_studies', ?, ?, ?, ?)`,
          [entry.patientId, title, saved.relative_path, saved.mime_type, saved.file_size, entry.createdById]
        );
        created.push({ id: Number(insert.lastID), title, file: saved.filename, mime_type: saved.mime_type, file_size: saved.file_size });
      }
      entry.uploadedFiles += files.length;
      if (entry.uploadedFiles >= MOBILE_SCAN_TOKEN_MAX_FILES) mobileScanTokens.delete(tokenHash);

      await db.createAuditLog({
        study_id: null,
        action_type: 'edit',
        old_values: '{}',
        new_values: JSON.stringify({ event: 'mobile_scan_upload', patient_id: entry.patientId, count: created.length }),
        reason: 'mobile_scan_upload',
        changed_by: entry.createdById,
        approved_by: null
      });
      broadcastEvent('patient:attachments_updated', { patient_id: entry.patientId });
      res.status(201).json({
        ok: true,
        created,
        remaining_files: Math.max(0, MOBILE_SCAN_TOKEN_MAX_FILES - entry.uploadedFiles),
        message: `تم رفع ${created.length} ملف إلى ملف المريض بنجاح.`
      });
    } catch (err) {
      if (err && err.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({ error: `حجم الملف يتجاوز الحد الأقصى (15 ميجابايت للملف).`, code: 'FILE_TOO_LARGE' });
      }
      if (err instanceof multer.MulterError) {
        return res.status(400).json({ error: err.message || 'تعذر رفع الملفات.', code: 'UPLOAD_INVALID' });
      }
      console.error('POST /api/mobile-scan/:token/attachments error:', err);
      res.status(500).json({ error: 'تعذر رفع صور التصوير بالموبايل.' });
    }
  });


// ─── Permanent Patient Medical Record API ──────────────────────────────────
// Every route here is permission-gated SERVER-SIDE. The permission map is
// resolved from the role defaults plus the administrator overrides and is never
// trusted from the client. Licensing is checked BEFORE permissions: an inactive
// license or a missing paid add-on can never be bypassed by granting a user a
// record permission.

const MEDICAL_RECORD_MAX_NOTE_BODY = 20000;

async function loadPatientRecordAccess(req, res, patientId) {
  const patient = await db.get(`SELECT * FROM patients WHERE id = ?`, [patientId]);
  if (!patient) {
    res.status(404).json({ error: 'ملف المريض غير موجود.' });
    return null;
  }
  // Doctor-side provider privacy toggle (existing safeguard) still applies.
  try {
    await assertPatientVisibleToDoctor(patientId, req.user);
  } catch (err) {
    financeFail(res, err, 'تعذر التحقق من صلاحية الوصول لملف المريض.');
    return null;
  }
  return patient;
}

async function auditRecordAccess(req, patientId, { studyId = null, visitId = null, entityType, entityId = null, action, permission, details = {} }) {
  try {
    await medicalRecord.recordRecordAudit(db, {
      patientId,
      studyId,
      visitId,
      entityType,
      entityId,
      action,
      permission,
      user: req.user,
      details: { ...details, ip: req.ip || '' }
    });
  } catch (err) {
    // Audit failures must never silently drop the clinical operation, but they
    // must be loud in the server log.
    console.error('patient record audit error:', err);
  }
}

// The complete permanent record: demographics, visits, examinations, structured
// clinical data, reports, laboratory results, physiotherapy sessions, documents,
// and (only when permitted) clinical notes.
app.get(
  '/api/patients/:id/medical-record',
  loadRecordAccess,
  requireRecordPermission('view_patient_record'),
  async (req, res) => {
    try {
      const patientId = parsePositiveId(req.params.id);
      if (!patientId) return res.status(400).json({ error: 'معرّف المريض غير صالح.' });
      const patient = await loadPatientRecordAccess(req, res, patientId);
      if (!patient) return undefined;

      const canViewNotes = recordPermissions.hasPermission(req.recordPermissions, 'view_clinical_notes');
      const canViewPrevious = recordPermissions.hasPermission(req.recordPermissions, 'view_previous_visits');
      // Attachment metadata (titles, notes, categories) is archive content: the
      // same active-licence + paid add-on gate as the list and file routes must
      // apply here too, while the REST of the record stays available.
      const licenseState = await db.getSystemLicenseState();
      const archiveLicensed = Boolean(licenseState.is_active)
        && licensing.hasLicensedFeature(licenseState.features, 'prior_studies_archive');
      const canViewAttachments = recordPermissions.hasPermission(req.recordPermissions, 'view_attachments')
        && archiveLicensed;

      const record = await medicalRecord.buildPatientRecord(db, {
        patientId,
        facilityMode: req.recordFacility.facilityMode,
        effectivePermissions: req.recordPermissions,
        userDepartment: req.recordPermissions.department || '',
        currentStudyId: parsePositiveId(req.query.study_id) || null,
        includeNotes: canViewNotes
      });

      // Without "view previous visits" the caller still sees the patient card,
      // but EVERY historical projection is narrowed to the visit they are
      // actually working on — reports, diagnoses, prescriptions, lab results,
      // physiotherapy sessions, notes and attachments included. This decision
      // lives in one shared helper so the Word Helper cannot diverge.
      let scoped = record;
      if (!canViewPrevious) {
        // The helper rebuilds the summary from the allowed visit — do not
        // re-add lifetime figures on top, they are exactly what must not leak.
        scoped = medicalRecord.restrictToCurrentVisit(scoped, {
          currentStudyId: parsePositiveId(req.query.study_id) || null
        });
      }
      if (!canViewAttachments) {
        // Denied attachment access removes the metadata AND every count that
        // would imply it: the record-level total, the per-visit examination
        // counts and the document list itself.
        scoped.attachments = [];
        scoped.unlinked_attachments = [];
        scoped.summary = { ...scoped.summary, total_attachments: 0 };
        scoped.examinations = scoped.examinations.map((e) => ({ ...e, attachments: [], attachment_count: 0 }));
      }

      await auditRecordAccess(req, patientId, {
        action: 'record_viewed',
        entityType: 'record',
        entityId: patientId,
        permission: 'view_patient_record',
        details: { facility_mode: req.recordFacility.facilityMode }
      });
      res.json({ ok: true, record: scoped });
    } catch (err) {
      financeFail(res, err, 'تعذر تجهيز الملف الطبي الدائم للمريض.');
    }
  }
);

// Chronological visit list only (cheap refresh for the sidebar).
app.get(
  '/api/patients/:id/medical-record/visits',
  loadRecordAccess,
  requireRecordPermission('view_previous_visits'),
  async (req, res) => {
    try {
      const patientId = parsePositiveId(req.params.id);
      if (!patientId) return res.status(400).json({ error: 'معرّف المريض غير صالح.' });
      const patient = await loadPatientRecordAccess(req, res, patientId);
      if (!patient) return undefined;
      const canViewNotes = recordPermissions.hasPermission(req.recordPermissions, 'view_clinical_notes');
      const record = await medicalRecord.buildPatientRecord(db, {
        patientId,
        facilityMode: req.recordFacility.facilityMode,
        effectivePermissions: req.recordPermissions,
        userDepartment: req.recordPermissions.department || '',
        includeNotes: canViewNotes
      });
      // Document counts are attachment metadata: they are withheld with the
      // same grant as the documents themselves, so this route cannot imply how
      // many files exist in an archive the caller may not open.
      const visitsCanViewAttachments = recordPermissions.hasPermission(req.recordPermissions, 'view_attachments')
        && await (async () => {
          const licenseState = await db.getSystemLicenseState();
          return Boolean(licenseState.is_active)
            && licensing.hasLicensedFeature(licenseState.features, 'prior_studies_archive');
        })();
      const summary = visitsCanViewAttachments
        ? record.summary
        : { ...record.summary, total_attachments: 0 };
      const visits = visitsCanViewAttachments ? record.visits : record.visits.map((visit) => ({
        ...visit,
        attachment_count: 0,
        examinations: (visit.examinations || []).map((e) => ({ ...e, attachment_count: 0 }))
      }));
      res.json({ ok: true, patient: record.patient, summary, visits });
    } catch (err) {
      financeFail(res, err, 'تعذر تحميل زيارات المريض.');
    }
  }
);

app.get(
  '/api/patients/:id/medical-record/notes',
  loadRecordAccess,
  // Reading notes requires the record itself AND the notes grant. The record
  // projection applies exactly this pair, so a caller holding only the notes
  // grant can no longer read the same rows through this second door.
  requireRecordPermission('view_patient_record'),
  requireRecordPermission('view_clinical_notes'),
  async (req, res) => {
    try {
      const patientId = parsePositiveId(req.params.id);
      if (!patientId) return res.status(400).json({ error: 'معرّف المريض غير صالح.' });
      const patient = await loadPatientRecordAccess(req, res, patientId);
      if (!patient) return undefined;
      // Same department scope as the record projection — this route must not
      // become an unfiltered second door onto the same notes. A study-linked
      // note is authorized by its OWNING STUDY, exactly as in the projection;
      // the stored label only decides for unlinked notes.
      const scope = await resolveRecordScopeFor(req.user);
      const rawNotes = await medicalRecord.listNotes(db, patientId, { includeVoided: true, scope });
      const linkedIds = [...new Set(rawNotes.filter((n) => n.study_id).map((n) => Number(n.study_id)))];
      const studyById = new Map();
      if (linkedIds.length) {
        const rows = await db.all(
          `SELECT id, modality, clinical_data_json FROM studies
           WHERE patient_id = ? AND id IN (${linkedIds.map(() => '?').join(',')})`,
          [patientId, ...linkedIds]
        );
        for (const row of rows) studyById.set(Number(row.id), row);
      }
      // ONE rule, shared with the record projection: a linked note is
      // authorized by its owning study, an unowned note by its label, and a
      // note whose owner is gone or unverifiable is withheld. `listNotes` is
      // called WITH the scope so the decision is made on the raw owner join.
      const notes = rawNotes;
      res.json({ ok: true, notes: await restrictNotesToCurrentVisit(req, patientId, notes) });
    } catch (err) {
      financeFail(res, err, 'تعذر تحميل الملاحظات السريرية.');
    }
  }
);

// Adding a note is always an OPTIONAL clinical action — no specialty template
// is required. A free-text body is enough (traditional paper-card behaviour).
app.post(
  '/api/patients/:id/medical-record/notes',
  loadRecordAccess,
  requireRecordPermission('add_clinical_notes'),
  async (req, res) => {
    try {
      const patientId = parsePositiveId(req.params.id);
      if (!patientId) return res.status(400).json({ error: 'معرّف المريض غير صالح.' });
      const patient = await loadPatientRecordAccess(req, res, patientId);
      if (!patient) return undefined;

      const body = String(req.body.body || req.body.note_body || '');
      if (body.length > MEDICAL_RECORD_MAX_NOTE_BODY) {
        return res.status(400).json({ error: 'نص الملاحظة أطول من الحد المسموح (٢٠٠٠٠ حرف).' });
      }
      let studyId = null;
      let visitId = null;
      if (req.body.study_id !== undefined && req.body.study_id !== null && req.body.study_id !== '') {
        studyId = parsePositiveId(req.body.study_id);
        if (!studyId) return res.status(400).json({ error: 'معرّف الفحص المرتبط غير صالح.' });
        const study = await db.get(
          `SELECT id, patient_id, visit_id, modality, clinical_data_json FROM studies WHERE id = ?`,
          [studyId]
        );
        if (!study || Number(study.patient_id) !== patientId) {
          return res.status(400).json({ error: 'الفحص المحدد لا ينتمي لهذا المريض.' });
        }
        // A doctor may only attach a note to a study whose department they can
        // open: patient ownership alone is not write scope.
        const writeScope = await resolveRecordScopeFor(req.user);
        let studyClinical = {};
        try { studyClinical = JSON.parse(study.clinical_data_json || '{}'); } catch (_) { studyClinical = {}; }
        const studyDescription = writeScope.describeStudy(study, studyClinical);
        // `view_cross_department` widens READS only; a note is a write, so the
        // stricter write predicate decides here.
        if (!writeScope.canWriteDepartment(studyDescription.department)) {
          return res.status(403).json({
            error: 'الفحص المحدد يخص قسماً آخر؛ لا تملك صلاحية إضافة ملاحظة عليه.',
            code: 'RECORD_DEPARTMENT_DENIED',
            department: studyDescription.department
          });
        }
        // The note is stamped with the STUDY's department, not an arbitrary one.
        req.noteDepartmentOverride = studyDescription.department;
        visitId = study.visit_id ? Number(study.visit_id) : Number(study.id);
      }
      if (!studyId && req.body.visit_id !== undefined && req.body.visit_id !== '') {
        visitId = parsePositiveId(req.body.visit_id) || null;
        if (!visitId) return res.status(400).json({ error: 'معرّف الزيارة غير صالح.' });
        // A visit is the `visit_id` grouping of this patient's studies. Accept
        // the identifier only when at least one of THIS patient's studies
        // carries it, so a note can never be filed under another patient's
        // visit (or a visit that does not exist). Notes with no visit link stay
        // valid, exactly as before.
        // The grouping key is COALESCE(visit_id, id) — the same expression the
        // record projection groups visits by — so a legacy ungrouped study is
        // still addressable while a bare examination id that belongs to a
        // DIFFERENT visit is rejected instead of being accepted as a visit.
        const ownedVisit = await db.get(
          `SELECT 1 AS ok FROM studies
           WHERE patient_id = ? AND COALESCE(visit_id, id) = ? LIMIT 1`,
          [patientId, visitId]
        );
        if (!ownedVisit) {
          return res.status(400).json({ error: 'الزيارة المحددة لا تنتمي لهذا المريض.' });
        }
      }

      // A single-specialty license stamps the facility's own department; a
      // polyclinic honors the department the doctor is writing in, but only when
      // that department is actually licensed.
      const requestedDept = cleanText(req.body.department, 20).toLowerCase();
      const primaryDept = recordPermissions.resolvePrimaryDepartment(req.recordFacility.facilityMode);
      // A note linked to a study inherits that study's department, so it can
      // never be filed under a different department than the content it is
      // attached to. A standalone note may only be filed in a department the
      // caller may actually WRITE: a licensed department the caller is
      // restricted out of must not be selectable, otherwise the requested
      // department would silently override the account's own boundary.
      const accountDept = recordPermissions.normalizeDepartment(req.recordPermissions.department || '');
      const noteWriteScope = await resolveRecordScopeFor(req.user);
      const department = req.noteDepartmentOverride
        || (requestedDept && noteWriteScope.canWriteDepartment(requestedDept)
          ? requestedDept
          : (primaryDept || accountDept || ''));
      if (!req.noteDepartmentOverride && !noteWriteScope.canWriteDepartment(department)) {
        return res.status(403).json({
          error: 'لا تملك صلاحية إضافة ملاحظة في هذا القسم.',
          code: 'RECORD_DEPARTMENT_DENIED'
        });
      }

      // The owning study, its approval state and the caller's write scope are
      // all re-asserted INSIDE createNote's transaction, so the checks above are
      // a fast pre-flight rather than the authority: a study reclassified
      // between them cannot slip a note through.
      const note = await medicalRecord.createNote(db, {
        patientId,
        studyId,
        visitId,
        noteType: req.body.note_type,
        title: req.body.title,
        body,
        specialtyFields: req.body.specialty_fields,
        department,
        user: req.user,
        authorize: studyId ? { scope: await resolveRecordScopeFor(req.user) } : null
      });
      await auditRecordAccess(req, patientId, {
        studyId,
        visitId,
        action: 'note_added',
        entityType: 'note',
        entityId: note.id,
        permission: 'add_clinical_notes',
        details: { note_type: note.note_type }
      });
      broadcastEvent('patient:record_updated', { patient_id: patientId });
      res.status(201).json({ ok: true, note, message: 'تمت إضافة الملاحظة إلى الملف الطبي الدائم.' });
    } catch (err) {
      financeFail(res, err, 'تعذر حفظ الملاحظة السريرية.');
    }
  }
);

// Corrections create a NEW version and keep the previous one; nothing is
// overwritten in place.
app.post(
  '/api/patients/:id/medical-record/notes/:noteId/correct',
  loadRecordAccess,
  requireRecordPermission('edit_clinical_notes'),
  async (req, res) => {
    try {
      const patientId = parsePositiveId(req.params.id);
      const noteId = parsePositiveId(req.params.noteId);
      if (!patientId || !noteId) return res.status(400).json({ error: 'معرّف غير صالح.' });
      const patient = await loadPatientRecordAccess(req, res, patientId);
      if (!patient) return undefined;
      const body = req.body.body === undefined ? undefined : String(req.body.body);
      if (body !== undefined && body.length > MEDICAL_RECORD_MAX_NOTE_BODY) {
        return res.status(400).json({ error: 'نص الملاحظة أطول من الحد المسموح.' });
      }
      // Write scope for an EXISTING note is decided by the note's OWNING STUDY,
      // never by its stored department label. The label is what the author
      // chose; the study is the authority, and reading already authorizes a
      // study-linked note by that study. Authorizing the mutation by the label
      // would let a clinician whose label happens to sit in their department
      // replace or void a note whose study is outside their write scope.
      // Re-read the owner through the shared loader: the same row shape the
      // canonical rule expects, so this pre-flight cannot drift from the
      // authoritative check inside correctNote/voidNote.
      const existingNote = await medicalRecord.loadNoteAuthority(db, noteId, patientId);
      if (existingNote) {
        const deny = await authorizeNoteMutation(req, existingNote);
        if (deny) return res.status(deny.status).json(deny.body);
      }
      const note = await medicalRecord.correctNote(db, {
        noteId,
        patientId,
        title: req.body.title,
        body,
        specialtyFields: req.body.specialty_fields,
        reason: req.body.reason,
        user: req.user,
        authorize: { scope: await resolveRecordScopeFor(req.user) }
      });
      // correctNote writes its own audit row inside the same transaction.
      res.status(201).json({ ok: true, note, message: 'تم حفظ تصحيح الملاحظة كنسخة جديدة مع الاحتفاظ بالأصل.' });
    } catch (err) {
      financeFail(res, err, 'تعذر تصحيح الملاحظة.');
    }
  }
);

app.delete(
  '/api/patients/:id/medical-record/notes/:noteId',
  loadRecordAccess,
  requireRecordPermission('edit_clinical_notes'),
  async (req, res) => {
    try {
      const patientId = parsePositiveId(req.params.id);
      const noteId = parsePositiveId(req.params.noteId);
      if (!patientId || !noteId) return res.status(400).json({ error: 'معرّف غير صالح.' });
      const patient = await loadPatientRecordAccess(req, res, patientId);
      if (!patient) return undefined;
      // Write scope, mirroring the correction route: the owning study decides.
      // Re-read the owner through the shared loader: the same row shape the
      // canonical rule expects, so this pre-flight cannot drift from the
      // authoritative check inside correctNote/voidNote.
      const existingNote = await medicalRecord.loadNoteAuthority(db, noteId, patientId);
      if (existingNote) {
        const deny = await authorizeNoteMutation(req, existingNote);
        if (deny) return res.status(deny.status).json(deny.body);
      }
      // voidNote writes its own audit row inside the same transaction.
      const result = await medicalRecord.voidNote(db, {
        noteId,
        patientId,
        reason: req.body?.reason,
        user: req.user,
        authorize: { scope: await resolveRecordScopeFor(req.user) }
      });
      res.json({ ok: true, ...result, message: 'تم إلغاء الملاحظة مع الاحتفاظ بها في السجل.' });
    } catch (err) {
      financeFail(res, err, 'تعذر إلغاء الملاحظة.');
    }
  }
);

// Rename / recategorize / describe an uploaded document. The file itself never
// moves and never changes bytes.
app.put(
  '/api/patients/:id/medical-record/attachments/:attachmentId',
  loadRecordAccess,
  requireRecordPermission('upload_attachments'),
  async (req, res) => {
    try {
      const patientId = parsePositiveId(req.params.id);
      const attachmentId = parsePositiveId(req.params.attachmentId);
      if (!patientId || !attachmentId) return res.status(400).json({ error: 'معرّف غير صالح.' });
      const patient = await loadPatientRecordAccess(req, res, patientId);
      if (!patient) return undefined;
      const row = await db.get(`SELECT * FROM patient_attachments WHERE id = ? AND patient_id = ?`, [attachmentId, patientId]);
      if (!row) return res.status(404).json({ error: 'المرفق غير موجود على ملف هذا المريض.' });
      // Renaming/recategorising another department's document is a WRITE: the
      // cross-department read grant never implies it.
      await assertAttachmentScope(row, req.user, { purpose: 'write' });

      const title = req.body.title !== undefined ? cleanText(req.body.title, 150) : row.title;
      if (!title) return res.status(400).json({ error: 'اسم المستند مطلوب.' });
      const category = req.body.category !== undefined
        ? (PATIENT_ATTACHMENT_CATEGORIES.includes(req.body.category) ? req.body.category : row.category)
        : row.category;
      const notes = req.body.notes !== undefined ? cleanText(req.body.notes, 500) : (row.notes || '');

      await db.run(
        `UPDATE patient_attachments SET title = ?, category = ?, notes = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
        [title, category, notes, attachmentId]
      );
      await auditRecordAccess(req, patientId, {
        studyId: row.study_id,
        action: 'attachment_updated',
        entityType: 'attachment',
        entityId: attachmentId,
        permission: 'upload_attachments',
        details: { title, category }
      });
      const updated = await db.get(`SELECT * FROM patient_attachments WHERE id = ?`, [attachmentId]);
      res.json({ ok: true, attachment: medicalRecord.sanitizeAttachment(updated), message: 'تم تحديث بيانات المستند.' });
    } catch (err) {
      financeFail(res, err, 'تعذر تحديث بيانات المستند.');
    }
  }
);

// Explicit audit of a document download / print / share action. Bytes are only
// served through the existing secure attachment route; this records intent.
app.post(
  '/api/patients/:id/medical-record/attachments/:attachmentId/:action(download|print|share)',
  loadRecordAccess,
  async (req, res) => {
    try {
      const patientId = parsePositiveId(req.params.id);
      const attachmentId = parsePositiveId(req.params.attachmentId);
      const action = String(req.params.action || '');
      if (!patientId || !attachmentId || !['download', 'print', 'share'].includes(action)) {
        return res.status(400).json({ error: 'طلب غير صالح.' });
      }
      const needed = action === 'download' ? 'download_attachments' : action === 'print' ? 'print_documents' : 'share_documents';
      if (!recordPermissions.hasPermission(req.recordPermissions, needed)) {
        const meta = recordPermissions.RECORD_PERMISSIONS[needed];
        return res.status(403).json({ error: `ليس لديك صلاحية «${meta.label_ar}».`, code: 'RECORD_PERMISSION_DENIED', permission: needed });
      }
      const patient = await loadPatientRecordAccess(req, res, patientId);
      if (!patient) return undefined;
      const row = await db.get(`SELECT id, study_id FROM patient_attachments WHERE id = ? AND patient_id = ?`, [attachmentId, patientId]);
      if (!row) return res.status(404).json({ error: 'المرفق غير موجود على ملف هذا المريض.' });
      await auditRecordAccess(req, patientId, {
        studyId: row.study_id,
        action: `attachment_${action}`,
        entityType: 'attachment',
        entityId: attachmentId,
        permission: needed
      });
      res.json({ ok: true });
    } catch (err) {
      financeFail(res, err, 'تعذر تسجيل عملية المستند.');
    }
  }
);

// Sensitive-access audit trail for administrators (who viewed/printed/shared).
app.get(
  '/api/patients/:id/medical-record/audit',
  loadRecordAccess,
  requireRecordPermission('view_patient_record'),
  async (req, res) => {
    try {
      const patientId = parsePositiveId(req.params.id);
      if (!patientId) return res.status(400).json({ error: 'معرّف المريض غير صالح.' });
      if (!['admin', 'doctor'].includes(req.user.role)) {
        return res.status(403).json({ error: 'سجل التدقيق الطبي متاح للأطباء ومدير النظام فقط.' });
      }
      // The audit trail names documents and correction reasons, so it must be
      // guarded by exactly the same patient-visibility rule as the record.
      // Without this, strict provider privacy could block the record but not
      // its access history.
      const patient = await loadPatientRecordAccess(req, res, patientId);
      if (!patient) return undefined;
      const rows = await db.all(
        `SELECT * FROM patient_record_audit WHERE patient_id = ?
         ORDER BY datetime(created_at) DESC, id DESC LIMIT 200`,
        [patientId]
      );
      // Entries about another department's studies are withheld, matching the
      // record projection. Entries with no study link (record views, policy
      // changes) stay visible to anyone who may open the record.
      const auditScope = await resolveRecordScopeFor(req.user);
      const visibleStudyIds = new Set();
      for (const row of rows) {
        if (!row.study_id) continue;
        const st = await db.get('SELECT id, modality, clinical_data_json FROM studies WHERE id = ?', [Number(row.study_id)]);
        if (!st) continue;
        let clinical = {};
        try { clinical = JSON.parse(st.clinical_data_json || '{}'); } catch (_) { clinical = {}; }
        if (auditScope.describeStudy(st, clinical).content_visible) visibleStudyIds.add(Number(row.study_id));
      }
      res.json({
        ok: true,
        entries: rows.filter((row) => !row.study_id || visibleStudyIds.has(Number(row.study_id))).map((row) => ({
          id: Number(row.id),
          patient_id: Number(row.patient_id),
          study_id: row.study_id ? Number(row.study_id) : null,
          entity_type: row.entity_type,
          entity_id: row.entity_id ? Number(row.entity_id) : null,
          action: row.action,
          permission: row.permission,
          user_id: row.user_id ? Number(row.user_id) : null,
          user_name: row.user_name,
          details: (() => { try { return JSON.parse(row.details_json || '{}'); } catch (_) { return {}; } })(),
          created_at: row.created_at
        }))
      });
    } catch (err) {
      financeFail(res, err, 'تعذر تحميل سجل تدقيق الملف الطبي.');
    }
  }
);

// ─── Quick Registration Exam Presets (Admin-Configurable Ready Forms) ───────

// ─── Quick Registration Exam Presets (Admin-Configurable Ready Forms) ───────

app.get('/api/presets', requireAuth, async (req, res) => {
  try {
    const modality = req.query.modality;
    let rows;
    if (modality && ALLOWED_MODALITIES.includes(modality)) {
      rows = await db.all(
        `SELECT ep.*, rt.title AS template_title
         FROM exam_presets ep
         LEFT JOIN report_templates rt ON rt.id = ep.default_template_id
         WHERE ep.modality = ?
         ORDER BY ep.sort_order ASC, ep.id ASC`,
        [modality]
      );
    } else {
      rows = await db.all(
        `SELECT ep.*, rt.title AS template_title
         FROM exam_presets ep
         LEFT JOIN report_templates rt ON rt.id = ep.default_template_id
         ORDER BY ep.sort_order ASC, ep.id ASC`
      );
    }
    res.json(rows);
  } catch (err) {
    console.error('GET /api/presets error:', err);
    res.status(500).json({ error: 'تعذر تحميل الفورمات الجاهزة.' });
  }
});

function parseOptionalCommissionNum(val, maxVal) {
  if (val === undefined || val === null || val === '') return null;
  const num = Number(val);
  if (!Number.isFinite(num) || num < 0 || num > maxVal) return NaN;
  return Math.round(num * 100) / 100;
}

app.post('/api/presets', requireRoles('admin'), async (req, res) => {
  try {
    const preset_name = cleanText(req.body.preset_name, 140);
    const modality = req.body.modality;
    const study_name = cleanText(req.body.study_name, 200);
    const default_price = parseNonNegativeNumber(req.body.default_price, null);
    const default_notes = cleanText(req.body.default_notes, 400);
    const sort_order = Number.isFinite(Number(req.body.sort_order)) ? Math.max(0, Math.min(9999, parseInt(req.body.sort_order, 10))) : 0;
    const commission_percent = parseOptionalCommissionNum(req.body.commission_percent, 100);
    const commission_fixed = parseOptionalCommissionNum(req.body.commission_fixed, 1000000);
    const referring_commission_percent = parseOptionalCommissionNum(req.body.referring_commission_percent, 100);
    const referring_commission_fixed = parseOptionalCommissionNum(req.body.referring_commission_fixed, 1000000);
    if ([commission_percent, commission_fixed, referring_commission_percent, referring_commission_fixed].some(Number.isNaN)) {
      return res.status(400).json({ error: 'قيمة النسبة (0–100%) أو المبلغ الثابت للعمولة غير صالحة.' });
    }
    let default_template_id = null;

    if (req.body.default_template_id !== undefined && req.body.default_template_id !== null && req.body.default_template_id !== '') {
      const parsedTplId = parsePositiveId(req.body.default_template_id);
      if (!parsedTplId) return res.status(400).json({ error: 'معرّف قالب التقرير غير صالح.' });
      const tplExists = await db.get(`SELECT id FROM report_templates WHERE id = ?`, [parsedTplId]);
      if (!tplExists) return res.status(400).json({ error: 'قالب التقرير المرتبط غير موجود.' });
      default_template_id = parsedTplId;
    }

    if (!preset_name) return res.status(400).json({ error: 'اسم الفورمة السريعة مطلوب.' });
    if (!ALLOWED_MODALITIES.includes(modality)) return res.status(400).json({ error: 'نوع الجهاز غير صالح.' });
    if (!study_name) return res.status(400).json({ error: 'اسم الفحص الرسمي مطلوب.' });
    if (default_price === null) return res.status(400).json({ error: 'السعر الافتراضي غير صالح.' });

    const result = await db.run(
      `INSERT INTO exam_presets (preset_name, modality, study_name, default_price, default_notes, default_template_id, sort_order, commission_percent, commission_fixed, referring_commission_percent, referring_commission_fixed)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [preset_name, modality, study_name, default_price, default_notes, default_template_id, sort_order, commission_percent, commission_fixed, referring_commission_percent, referring_commission_fixed]
    );
    const created = await db.get(
      `SELECT ep.*, rt.title AS template_title
       FROM exam_presets ep
       LEFT JOIN report_templates rt ON rt.id = ep.default_template_id
       WHERE ep.id = ?`,
      [result.lastID]
    );
    broadcastEvent('presets:updated', { action: 'create', preset_id: created.id });
    res.status(201).json(created);
  } catch (err) {
    console.error('POST /api/presets error:', err);
    res.status(500).json({ error: 'تعذر إضافة الفورمة الجاهزة.' });
  }
});

app.put('/api/presets/:id', requireRoles('admin'), async (req, res) => {
  try {
    const id = parsePositiveId(req.params.id);
    if (!id) return res.status(400).json({ error: 'معرّف الفورمة غير صالح.' });

    const existing = await db.get(`SELECT * FROM exam_presets WHERE id = ?`, [id]);
    if (!existing) return res.status(404).json({ error: 'الفورمة غير موجودة.' });

    const preset_name = req.body.preset_name !== undefined ? cleanText(req.body.preset_name, 140) : existing.preset_name;
    const modality = req.body.modality !== undefined ? req.body.modality : existing.modality;
    const study_name = req.body.study_name !== undefined ? cleanText(req.body.study_name, 200) : existing.study_name;
    const default_price = req.body.default_price !== undefined ? parseNonNegativeNumber(req.body.default_price, null) : existing.default_price;
    const default_notes = req.body.default_notes !== undefined ? cleanText(req.body.default_notes, 400) : existing.default_notes;
    const sort_order = req.body.sort_order !== undefined && Number.isFinite(Number(req.body.sort_order))
      ? Math.max(0, Math.min(9999, parseInt(req.body.sort_order, 10)))
      : existing.sort_order;
    const commission_percent = req.body.commission_percent !== undefined
      ? parseOptionalCommissionNum(req.body.commission_percent, 100)
      : existing.commission_percent;
    const commission_fixed = req.body.commission_fixed !== undefined
      ? parseOptionalCommissionNum(req.body.commission_fixed, 1000000)
      : existing.commission_fixed;
    const referring_commission_percent = req.body.referring_commission_percent !== undefined
      ? parseOptionalCommissionNum(req.body.referring_commission_percent, 100)
      : existing.referring_commission_percent;
    const referring_commission_fixed = req.body.referring_commission_fixed !== undefined
      ? parseOptionalCommissionNum(req.body.referring_commission_fixed, 1000000)
      : existing.referring_commission_fixed;
    if ([commission_percent, commission_fixed, referring_commission_percent, referring_commission_fixed].some(Number.isNaN)) {
      return res.status(400).json({ error: 'قيمة النسبة (0–100%) أو المبلغ الثابت للعمولة غير صالحة.' });
    }

    let default_template_id = existing.default_template_id;
    if (req.body.default_template_id !== undefined) {
      if (req.body.default_template_id === null || req.body.default_template_id === '') {
        default_template_id = null;
      } else {
        const parsedTplId = parsePositiveId(req.body.default_template_id);
        if (!parsedTplId) return res.status(400).json({ error: 'معرّف قالب التقرير غير صالح.' });
        const tplExists = await db.get(`SELECT id FROM report_templates WHERE id = ?`, [parsedTplId]);
        if (!tplExists) return res.status(400).json({ error: 'قالب التقرير المرتبط غير موجود.' });
        default_template_id = parsedTplId;
      }
    }

    if (!preset_name) return res.status(400).json({ error: 'اسم الفورمة السريعة مطلوب.' });
    if (!ALLOWED_MODALITIES.includes(modality)) return res.status(400).json({ error: 'نوع الجهاز غير صالح.' });
    if (!study_name) return res.status(400).json({ error: 'اسم الفحص الرسمي مطلوب.' });
    if (default_price === null) return res.status(400).json({ error: 'السعر الافتراضي غير صالح.' });

    await db.run(
      `UPDATE exam_presets
       SET preset_name = ?, modality = ?, study_name = ?, default_price = ?, default_notes = ?, default_template_id = ?, sort_order = ?,
           commission_percent = ?, commission_fixed = ?, referring_commission_percent = ?, referring_commission_fixed = ?
       WHERE id = ?`,
      [preset_name, modality, study_name, default_price, default_notes, default_template_id, sort_order,
        commission_percent, commission_fixed, referring_commission_percent, referring_commission_fixed, id]
    );
    const updated = await db.get(
      `SELECT ep.*, rt.title AS template_title
       FROM exam_presets ep
       LEFT JOIN report_templates rt ON rt.id = ep.default_template_id
       WHERE ep.id = ?`,
      [id]
    );
    broadcastEvent('presets:updated', { action: 'update', preset_id: updated.id });
    res.json(updated);
  } catch (err) {
    console.error('PUT /api/presets/:id error:', err);
    res.status(500).json({ error: 'تعذر تحديث الفورمة الجاهزة.' });
  }
});

app.delete('/api/presets/:id', requireRoles('admin'), async (req, res) => {
  try {
    const id = parsePositiveId(req.params.id);
    if (!id) return res.status(400).json({ error: 'معرّف الفورمة غير صالح.' });

    const result = await db.run(`DELETE FROM exam_presets WHERE id = ?`, [id]);
    if (result.changes === 0) return res.status(404).json({ error: 'الفورمة غير موجودة.' });
    broadcastEvent('presets:updated', { action: 'delete', preset_id: id });
    res.json({ message: 'تم حذف الفورمة الجاهزة بنجاح.' });
  } catch (err) {
    console.error('DELETE /api/presets/:id error:', err);
    res.status(500).json({ error: 'تعذر حذف الفورمة الجاهزة.' });
  }
});

// Validates ONE registration item (study/service) of a visit. Legacy single
// item bodies pass their own top-level body here, so every field name and
// error message stays exactly as before.
function validateVisitItem(itemBody, licenseState, { requireExplicitOriginalPrice = false } = {}) {
  const modality = itemBody.modality;
  if (!ALLOWED_MODALITIES.includes(modality)) {
    throw financeError(400, 'نوع القسم / الجهاز غير صالح.');
  }
  if (!licenseState.allowed_modalities.includes(modality)) {
    throw Object.assign(
      financeError(403, `القسم (${modality}) غير متاح ضمن ترخيص المنشأة الحالي (${licenseState.facility_mode_label_ar}).`),
      { code: 'MODALITY_NOT_LICENSED' }
    );
  }
  const clinical_data_json = sanitizeClinicalDataJson(itemBody.clinical_data, '{}');
  const study_name = cleanText(itemBody.study_name, 200);
  if (!study_name) {
    throw financeError(400, 'اسم الفحص مطلوب.');
  }
  const rawPriceInput = itemBody.price !== undefined && itemBody.price !== ''
    ? itemBody.price
    : itemBody.total_amount;
  const priceRaw = parseNonNegativeNumber(rawPriceInput, null);
  if (priceRaw === null) {
    throw financeError(400, 'التكلفة يجب أن تكون رقماً صحيحاً غير سالب.');
  }
  // Extra visit items (index > 0) must carry an EXPLICIT original price so a
  // blank field can never be silently stored as a free service; an explicit
  // zero stays valid for genuinely free services.
  if (requireExplicitOriginalPrice
    && (itemBody.original_price === undefined || itemBody.original_price === null || itemBody.original_price === '')) {
    throw financeError(400, 'السعر الأصلي مطلوب لكل عنصر إضافي في الزيارة (اكتب 0 للخدمة المجانية).');
  }
  const original_price = itemBody.original_price !== undefined && itemBody.original_price !== ''
    ? parseNonNegativeNumber(itemBody.original_price, null)
    : priceRaw;
  if (original_price === null) {
    throw financeError(400, 'السعر الأصلي يجب أن يكون رقماً صحيحاً غير سالب.');
  }
  financeMoney(original_price, 'السعر الأصلي');
  const discount_amount = parseNonNegativeNumber(
    itemBody.discount_amount !== undefined && itemBody.discount_amount !== '' ? itemBody.discount_amount : 0,
    0
  );
  if (discount_amount === null) {
    throw financeError(400, 'مبلغ الخصم غير صالح.');
  }
  financeMoney(discount_amount, 'الخصم');
  if (discount_amount > original_price) {
    throw financeError(400, 'الخصم لا يمكن أن يزيد عن السعر الأصلي.');
  }
  // price / total_amount = التكلفة الصافية المطلوبة بعد الخصم
  const price = Math.max(0, Math.round((original_price - discount_amount) * 100) / 100);
  const total_amount = price;
  const paid_amount = parseNonNegativeNumber(
    itemBody.paid_amount !== undefined && itemBody.paid_amount !== '' ? itemBody.paid_amount : price,
    null
  );
  if (paid_amount === null) {
    throw financeError(400, 'المبلغ المدفوع غير صالح.');
  }
  financeMoney(price, 'التكلفة');
  financeMoney(paid_amount, 'المدفوع');
  if (paid_amount > price) throw financeError(400, 'المدفوع لا يمكن أن يزيد عن التكلفة.');
  const remaining_amount = Math.max(0, Math.round((price - paid_amount) * 100) / 100);
  const payment_method = ALLOWED_PAYMENT_METHODS.includes(itemBody.payment_method)
    ? itemBody.payment_method
    : 'Cash';
  const technician_notes = cleanText(itemBody.technician_notes, 500);
  const preset_id = itemBody.preset_id !== undefined && itemBody.preset_id !== '' && itemBody.preset_id !== null
    ? parsePositiveId(itemBody.preset_id)
    : null;
  if (itemBody.preset_id && !preset_id) {
    throw financeError(400, 'معرّف الفورم السريع غير صالح.');
  }
  return {
    modality,
    study_name,
    clinical_data_json,
    original_price,
    discount_amount,
    price,
    total_amount,
    paid_amount,
    remaining_amount,
    payment_method,
    technician_notes,
    preset_id
  };
}

app.post('/api/studies', requireRoles('reception', 'admin'), async (req, res) => {
  try {
    const licenseState = await db.getSystemLicenseState();
    if (!licenseState.is_active) {
      return res.status(403).json({
        error: licenseState.message || 'يلزم تفعيل ترخيص المنظومة على هذا الجهاز للمتابعة.',
        code: 'LICENSE_REQUIRED',
        hardware_id: licenseState.hardware_id,
        license_status: licenseState.status
      });
    }
    // ── Multi-item visit registration (Visit / Order) ─────────────────────
    // A single save can register several studies/services for one patient in
    // one visit. Legacy single-item bodies (no `items` array) are wrapped into
    // a one-element list and behave exactly as before.
    const rawItems = Array.isArray(req.body.items) && req.body.items.length
      ? req.body.items
      : [req.body];
    if (rawItems.length > 20) {
      return res.status(400).json({ error: 'عدد عناصر الزيارة يتجاوز الحد المسموح (20 عنصر كحد أقصى).' });
    }
    const validatedItems = [];
    for (let itemIndex = 0; itemIndex < rawItems.length; itemIndex += 1) {
      const itemBody = rawItems[itemIndex];
      if (!itemBody || typeof itemBody !== 'object' || Array.isArray(itemBody)) {
        return res.status(400).json({ error: 'بيانات عنصر الزيارة غير صالحة.' });
      }
      validatedItems.push(validateVisitItem(itemBody, licenseState, {
        requireExplicitOriginalPrice: Array.isArray(req.body.items) && req.body.items.length > 0 && itemIndex > 0
      }));
    }
    const rawEntityId = req.body.contracted_entity_id !== undefined && req.body.contracted_entity_id !== '' && req.body.contracted_entity_id !== null
      ? parsePositiveId(req.body.contracted_entity_id)
      : null;
    if (req.body.contracted_entity_id && !rawEntityId) {
      return res.status(400).json({ error: 'معرّف الجهة المتعاقدة غير صالح.' });
    }
    const debtor_type = rawEntityId
      ? 'entity'
      : (req.body.debtor_type === 'entity' ? 'entity' : 'patient');
    if (debtor_type === 'entity' && !rawEntityId) {
      return res.status(400).json({ error: 'يرجى اختيار الجهة المتعاقدة عند تسجيل مديونية على شركة أو طبيب.' });
    }

    const rawProviderInput = req.body.performing_provider_id !== undefined && req.body.performing_provider_id !== '' && req.body.performing_provider_id !== null
      ? req.body.performing_provider_id
      : (req.body.assigned_doctor_id !== undefined && req.body.assigned_doctor_id !== '' && req.body.assigned_doctor_id !== null ? req.body.assigned_doctor_id : null);
    const performingProviderId = rawProviderInput !== null ? parsePositiveId(rawProviderInput) : null;
    if (rawProviderInput !== null && !performingProviderId) {
      return res.status(400).json({ error: 'معرّف القائم بالخدمة غير صالح.' });
    }

    const toggles = await getEffectiveFeatureToggles();
    if (toggles.require_performing_provider && !performingProviderId) {
      return res.status(400).json({ error: 'يجب تحديد القائم بالخدمة (الطبيب / الأخصائي) قبل حفظ الزيارة.', code: 'PERFORMING_PROVIDER_REQUIRED' });
    }

    const receptionistName = cleanText(req.user.full_name || req.user.username || '', 120);

    const { visitRows, todayCountRow } = await db.withTransaction(async tx => {
      if (rawEntityId) {
        const entityExists = await tx.get(`SELECT id FROM contracted_entities WHERE id = ?`, [rawEntityId]);
        if (!entityExists) throw financeError(404, 'الجهة المتعاقدة غير موجودة.');
      }
      if (performingProviderId) {
        const provRow = await tx.get(`SELECT id FROM users WHERE id = ? AND role = 'doctor' AND is_active = 1`, [performingProviderId]);
        if (!provRow) throw financeError(400, 'القائم بالخدمة المختار غير موجود أو حسابه معطّل.');
      }
      let patientId = req.body.patient_id ? parsePositiveId(req.body.patient_id) : null;
      if (req.body.patient_id && !patientId) {
        throw financeError(400, 'معرّف المريض غير صالح.');
      }

      if (patientId) {
        const existingPatient = await tx.get(`SELECT * FROM patients WHERE id = ?`, [patientId]);
        if (!existingPatient) {
          throw financeError(404, 'المريض المحدد غير موجود في قاعدة البيانات.');
        }
        // Update referring_doctor or phone if supplied with visit
        const updatedDoc = req.body.referring_doctor !== undefined
          ? cleanText(req.body.referring_doctor, 120)
          : existingPatient.referring_doctor;
        const updatedPhone = req.body.phone !== undefined && cleanText(req.body.phone, 40)
          ? cleanText(req.body.phone, 40)
          : existingPatient.phone;
        await tx.run(
          `UPDATE patients SET referring_doctor = ?, phone = ? WHERE id = ?`,
          [updatedDoc, updatedPhone, patientId]
        );
      } else {
        const full_name = cleanText(req.body.full_name || req.body.patient_name, 150);
        if (!full_name) {
          throw financeError(400, 'اسم المريض مطلوب لتسجيل حالة جديدة.');
        }
        const ageRaw = req.body.age ?? req.body.patient_age;
        let age = null;
        if (ageRaw !== undefined && ageRaw !== null && ageRaw !== '') {
          const parsedAge = parseInt(ageRaw, 10);
          if (Number.isNaN(parsedAge) || parsedAge < 0 || parsedAge > 150) {
            throw financeError(400, 'السن غير صالح.');
          }
          age = parsedAge;
        }
        const genderRaw = req.body.gender || req.body.patient_gender;
        const gender = genderRaw === 'أنثى' ? 'أنثى' : 'ذكر';
        const phone = cleanText(req.body.phone, 40);
        const referring_doctor = cleanText(req.body.referring_doctor, 120);
        const patient_code = await db.generatePatientCode(tx);

        const patResult = await tx.run(
          `INSERT INTO patients (patient_code, full_name, age, gender, phone, referring_doctor)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [patient_code, full_name, age, gender, phone, referring_doctor]
        );
        patientId = patResult.lastID;
      }

      // Insert every item of the visit; the first row is the visit anchor and
      // its id becomes visit_id for ALL rows of this visit (including itself).
      let anchorId = null;
      for (const item of validatedItems) {
        let resolvedPresetId = null;
        if (item.preset_id) {
          const pRow = await tx.get(`SELECT id FROM exam_presets WHERE id = ?`, [item.preset_id]);
          if (pRow) resolvedPresetId = pRow.id;
        } else {
          const matchedPreset = await tx.get(
            `SELECT id FROM exam_presets WHERE modality = ? AND study_name = ? COLLATE NOCASE ORDER BY id ASC LIMIT 1`,
            [item.modality, item.study_name]
          );
          if (matchedPreset) resolvedPresetId = matchedPreset.id;
        }

        const accession_number = await db.generateAccessionNumber(tx);
        const studyResult = await tx.run(
          `INSERT INTO studies (
            accession_number, patient_id, modality, study_name, price, total_amount, original_price, discount_amount, paid_amount,
            remaining_amount, debtor_type, contracted_entity_id, payment_method, status, report_text, clinical_data_json, technician_notes,
            collected_by, assigned_doctor_id, performing_provider_id, preset_id, visit_id, receptionist_name, created_by
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'waiting', '', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            accession_number,
            patientId,
            item.modality,
            item.study_name,
            item.price,
            item.total_amount,
            item.original_price,
            item.discount_amount,
            item.paid_amount,
            item.remaining_amount,
            debtor_type,
            rawEntityId,
            item.payment_method,
            item.clinical_data_json,
            item.technician_notes,
            item.paid_amount > 0 ? req.user.id : null,
            performingProviderId,
            performingProviderId,
            resolvedPresetId,
            anchorId,
            receptionistName,
            req.user.id
          ]
        );
        if (anchorId === null) {
          anchorId = studyResult.lastID;
          await tx.run(`UPDATE studies SET visit_id = id WHERE id = ?`, [anchorId]);
        }
        await logStudyTransition(tx, { id: studyResult.lastID, status: null }, req.user, 'waiting', 'register');

        const generatedStudyUid = studyInstanceUidFor({
          id: studyResult.lastID,
          accession_number
        });
        await tx.run(
          `UPDATE studies SET study_instance_uid = ? WHERE id = ?`,
          [generatedStudyUid, studyResult.lastID]
        );
      }

      const visitRows = await tx.all(
        `SELECT s.*,
                p.patient_code,
                p.full_name,
                p.age,
                p.gender,
                p.phone,
                p.referring_doctor,
                doc.full_name AS assigned_doctor_name,
                doc.username AS assigned_doctor_username,
                doc.full_name AS performing_provider_name,
                ce.name AS contracted_entity_name,
                ce.entity_type AS contracted_entity_type
         FROM studies s
         INNER JOIN patients p ON p.id = s.patient_id
         LEFT JOIN users doc ON doc.id = COALESCE(s.performing_provider_id, s.assigned_doctor_id)
         LEFT JOIN contracted_entities ce ON ce.id = s.contracted_entity_id
         WHERE COALESCE(s.visit_id, s.id) = ?
         ORDER BY s.id ASC`,
        [anchorId]
      );
      const createdStudy = visitRows[0];

      const todayCountRow = await tx.get(
        `SELECT COUNT(*) AS queue_number FROM studies WHERE date(created_at, 'localtime') = date('now', 'localtime') AND id <= ?`,
        [anchorId]
      );

      return { createdStudy, visitRows, todayCountRow };
    });

    // Auto-save the referring (treating) doctor into the contacts table so the
    // name appears in the reception autocomplete list for future cases.
    const referringDoctorForContact = cleanText(req.body.referring_doctor, 120);
    if (referringDoctorForContact) {
      try {
        await db.run(
          `INSERT INTO referring_doctor_contacts (doctor_name, whatsapp_phone, updated_at)
           VALUES (?, '', CURRENT_TIMESTAMP)
           ON CONFLICT(doctor_name) DO UPDATE SET updated_at = CURRENT_TIMESTAMP`,
          [referringDoctorForContact]
        );
      } catch (err) { console.warn('Referring doctor autocomplete update failed:', err.message); }
    }

    for (const row of visitRows) {
      try {
        ensureStudyUploadDir(row.patient_id, row.id);
      } catch (err) {
        console.warn('Study folder creation will be retried when accessed:', err.message);
      }
    }
    void db.recordSystemClockActivity();

    // Automatic DICOM Modality Worklist (MWL) push to Orthanc PACS for CT, MRI, X-Ray, US
    const pacsCfg = pacsService.getConfig();
    for (const row of visitRows) {
      if (
        licenseState.capabilities.pacs &&
        RADIOLOGY_MODALITIES.includes(row.modality) &&
        (pacsCfg.orthancUrl || pacsCfg.mwlDir)
      ) {
        try {
          const settings = await db.getCenterSettings();
          const mwlResult = await pacsService.pushModalityWorklist(row, settings);
          if (mwlResult.pushed) {
            await db.run(
              `UPDATE studies SET pacs_status = 'mwl_pushed', mwl_pushed_at = CURRENT_TIMESTAMP WHERE id = ?`,
              [row.id]
            );
            row.pacs_status = 'mwl_pushed';
          }
        } catch (mwlErr) {
          console.warn(`Automatic MWL push warning for study #${row.id}:`, mwlErr.message);
          await db.run(`UPDATE studies SET pacs_status = 'mwl_failed' WHERE id = ?`, [row.id]).catch(() => {});
          row.pacs_status = 'mwl_failed';
        }
      }
    }

    const enrichedVisitItems = visitRows.map((row) => attachStudyFolderMeta(row));
    const enriched = enrichedVisitItems[0];

    const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
    const visitTotals = {
      count: enrichedVisitItems.length,
      original_price: round2(validatedItems.reduce((acc, it) => acc + it.original_price, 0)),
      discount_amount: round2(validatedItems.reduce((acc, it) => acc + it.discount_amount, 0)),
      price: round2(validatedItems.reduce((acc, it) => acc + it.price, 0)),
      paid_amount: round2(validatedItems.reduce((acc, it) => acc + it.paid_amount, 0)),
      remaining_amount: round2(validatedItems.reduce((acc, it) => acc + it.remaining_amount, 0))
    };

    broadcastEvent('study:created', {
      study_id: enriched.id,
      accession_number: enriched.accession_number,
      full_name: enriched.full_name,
      modality: enriched.modality,
      study_name: enriched.study_name,
      visit_id: enriched.visit_id,
      visit_item_count: enrichedVisitItems.length
    });

    res.status(201).json({
      ...enriched,
      queue_number: todayCountRow ? todayCountRow.queue_number : 1,
      // Visit / Order level payload: unified id + every item of the visit.
      visit_id: enriched.visit_id || enriched.id,
      visit_accession_number: enriched.accession_number,
      items: enrichedVisitItems,
      visit_totals: visitTotals,
      message: 'تم تسجيل الحالة وإنشاء مجلد المريض الموحد بنجاح.'
    });
  } catch (err) {
    console.error('POST /api/studies error:', err);
    financeFail(res, err, 'حدث خطأ أثناء تسجيل الحالة.');
  }
});

async function updateStudyMetadata(req, res) {
  try {
    const id = parsePositiveId(req.params.id);
    if (!id) return res.status(400).json({ error: 'معرّف الفحص غير صالح.' });

    await db.withTransaction(async tx => {
      const existing = await tx.get(`SELECT * FROM studies WHERE id = ?`, [id]);
      if (!existing) throw financeError(404,'الفحص غير موجود.');
      if (req.body.status !== undefined) {
        const target = typeof req.body.status === 'string' ? req.body.status.slice(0, 80) : '';
        throw Object.assign(financeError(existing.status === 'cancelled' ? 409 : 403, 'غيّر الحالة عبر الإجراء المخصص فقط.'), {
          transition: { studyId: id, oldStatus: existing.status, target, workflow: 'update' }
        });
      }

      const technicianNotes = req.body.technician_notes !== undefined
        ? cleanText(req.body.technician_notes, 500) : existing.technician_notes;
      if (technicianNotes !== existing.technician_notes) {
        await tx.run('UPDATE studies SET technician_notes = ? WHERE id = ?', [technicianNotes, id]);
        await logStudyEdit(tx, { studyId: id, oldValues: { technician_notes: existing.technician_notes },
          newValues: { technician_notes: technicianNotes }, reason: 'تعديل ملاحظات الفني',
          actorId: req.user.id, actorRole: req.user.role,
          authorization: { method: 'ordinary_metadata', manager_id: null } });
      }

    });

    const updated = await db.get(
      `SELECT s.*, p.patient_code, p.full_name, p.age, p.gender, p.phone, p.referring_doctor,
              doc.full_name AS assigned_doctor_name, doc.username AS assigned_doctor_username
       FROM studies s
       INNER JOIN patients p ON p.id = s.patient_id
       LEFT JOIN users doc ON doc.id = s.assigned_doctor_id
       WHERE s.id = ?`,
      [id]
    );
    const enriched = attachStudyFolderMeta(updated);
    broadcastEvent('study:updated', {
      study_id: enriched.id,
      status: enriched.status,
      accession_number: enriched.accession_number,
      full_name: enriched.full_name,
      modality: enriched.modality,
      study_name: enriched.study_name
    });
    res.json(enriched);
  } catch (err) {
    await logRejectedTransition(req.user, err);
    console.error('PUT /api/studies/:id error:', err);
    financeFail(res, err, 'تعذر تحديث بيانات الفحص.');
  }
}

for (const method of ['put', 'patch']) {
  app[method]('/api/studies/:id', requireAuth,
    requireStudyWorkflowRole('update', req => req.body?.status, 'reception', 'admin'),
    authorizeStudyEdit('general'), updateStudyMetadata);
}

app.put('/api/studies/:id/status', requireAuth, async (req, res) => {
  try {
    const id = parsePositiveId(req.params.id);
    if (!id) return res.status(400).json({ error: 'معرّف الفحص غير صالح.' });

    const status = req.body.status;
    const updated = await db.withTransaction(async tx => {
      const existing = await tx.get('SELECT * FROM studies WHERE id = ?', [id]);
      if (!existing) throw financeError(404, 'الفحص غير موجود.');
      const denied = checkStudyTransition(existing, req.user, 'status', status);
      if (denied) throw denied;
      await tx.run('UPDATE studies SET status = ? WHERE id = ?', [status, id]);
      if (existing.status !== status) await logStudyTransition(tx, existing, req.user, status, 'status');
      return tx.get(`SELECT s.*, p.patient_code, p.full_name, p.age, p.gender, p.phone, p.referring_doctor,
              doc.full_name AS assigned_doctor_name, doc.username AS assigned_doctor_username
       FROM studies s INNER JOIN patients p ON p.id = s.patient_id
       LEFT JOIN users doc ON doc.id = s.assigned_doctor_id WHERE s.id = ?`, [id]);
    });
    const enriched = attachStudyFolderMeta(updated);

    if (status === 'ready_for_review') {
      broadcastEvent('study:ready_for_review', {
        study_id: enriched.id,
        accession_number: enriched.accession_number,
        full_name: enriched.full_name,
        modality: enriched.modality,
        study_name: enriched.study_name,
        image_count: enriched.image_count
      });
    } else {
      broadcastEvent('study:updated', {
        study_id: enriched.id,
        status: enriched.status,
        accession_number: enriched.accession_number,
        full_name: enriched.full_name,
        modality: enriched.modality,
        study_name: enriched.study_name
      });
    }

    res.json({
      ...enriched,
      message: status === 'ready_for_review'
        ? 'تم إرسال تنبيه فوري للطبيب ونقل الحالة لأعلى قائمة المراجعة.'
        : 'تم تحديث حالة الفحص بنجاح.'
    });
  } catch (err) {
    await logRejectedTransition(req.user, err);
    console.error('PUT /api/studies/:id/status error:', err);
    financeFail(res, err, 'تعذر تحديث حالة الفحص.');
  }
});

// Direct Reception -> Doctor / Specialist Routing with Real-Time SSE Alert
app.post('/api/studies/:id/send-to-doctor', requireAuth, requireStudyWorkflowRole('send', 'in_review', 'reception', 'admin'), async (req, res) => {
  try {
    const id = parsePositiveId(req.params.id);
    if (!id) return res.status(400).json({ error: 'معرّف الفحص غير صالح.' });

    const updated = await db.withTransaction(async tx => {
      const existing = await tx.get(`SELECT * FROM studies WHERE id = ?`, [id]);
      if (!existing) throw financeError(404, 'الفحص غير موجود.');
      const denied = checkStudyTransition(existing, req.user, 'send', 'in_review');
      if (denied) throw denied;

      let assignedDoctorId = null;
      const requestedDoctorRaw = req.body ? req.body.assigned_doctor_id : undefined;

      if (requestedDoctorRaw !== undefined && requestedDoctorRaw !== null && requestedDoctorRaw !== '') {
        const parsedDocId = parsePositiveId(requestedDoctorRaw);
        if (!parsedDocId) {
          throw financeError(400, 'معرّف الطبيب/الأخصائي غير صالح.');
        }
        const docRow = await tx.get(
          `SELECT id, full_name FROM users WHERE id = ? AND role = 'doctor' AND is_active = 1`,
          [parsedDocId]
        );
        if (!docRow) {
          throw financeError(400, 'الطبيب/الأخصائي المختار غير موجود أو حسابه معطّل.');
        }
        assignedDoctorId = docRow.id;
      } else {
        const activeDoctors = await tx.all(
          `SELECT id, full_name FROM users WHERE role = 'doctor' AND is_active = 1 ORDER BY id ASC`
        );
        if (activeDoctors.length > 0) {
          const currentMatch = existing.assigned_doctor_id
            ? activeDoctors.find((d) => d.id === existing.assigned_doctor_id)
            : null;
          assignedDoctorId = currentMatch ? currentMatch.id : activeDoctors[0].id;
        }
      }

      await tx.run(
        `UPDATE studies
         SET status = 'in_review',
             assigned_doctor_id = ?,
             performing_provider_id = ?,
             sent_to_doctor_at = CURRENT_TIMESTAMP
         WHERE id = ?`,
        [assignedDoctorId, assignedDoctorId, id]
      );

      if (existing.status !== 'in_review') await logStudyTransition(tx, existing, req.user, 'in_review', 'send');
      return tx.get(
        `SELECT s.*,
                p.patient_code,
                p.full_name,
                p.age,
                p.gender,
                p.phone,
                p.referring_doctor,
                doc.full_name AS assigned_doctor_name,
                doc.username AS assigned_doctor_username,
                doc.full_name AS performing_provider_name,
                (SELECT COUNT(*) FROM studies s2 WHERE s2.patient_id = s.patient_id) AS patient_study_count
         FROM studies s
         INNER JOIN patients p ON p.id = s.patient_id
         LEFT JOIN users doc ON doc.id = COALESCE(s.performing_provider_id, s.assigned_doctor_id)
         WHERE s.id = ?`,
        [id]
      );
    });
    const enriched = attachStudyFolderMeta(updated);

    broadcastEvent('study:sent_to_doctor', {
      study_id: enriched.id,
      accession_number: enriched.accession_number,
      patient_code: enriched.patient_code,
      full_name: enriched.full_name,
      modality: enriched.modality,
      study_name: enriched.study_name,
      image_count: enriched.image_count,
      status: enriched.status,
      assigned_doctor_id: enriched.assigned_doctor_id,
      assigned_doctor_name: enriched.assigned_doctor_name || '',
      sent_to_doctor_at: enriched.sent_to_doctor_at
    });

    const recipientLabel = enriched.assigned_doctor_name ? ` (${enriched.assigned_doctor_name})` : '';
    res.json({
      ...enriched,
      message: `تم إرسال الحالة بنجاح إلى${recipientLabel || ' الطبيب المختص'} وتثبيتها أعلى قائمة المراجعة.`
    });
  } catch (err) {
    await logRejectedTransition(req.user, err);
    console.error('POST /api/studies/:id/send-to-doctor error:', err);
    financeFail(res, err, 'تعذر إرسال الحالة للطبيب/الأخصائي حالياً.');
  }
});

// Serialize report publication and media mutations for each study. A request
// releases only on response completion, not on client socket disconnect.
// The key is the parsed numeric id, so "/studies/01" and "/studies/1" share it.
const STUDY_LOCK_WAIT_MS = 60 * 1000;
const STUDY_LOCK_MAX_HOLD_MS = 5 * 60 * 1000;
const studyMutationTails = new Map();
async function studyMutationLock(req, res, next) {
  const id = parsePositiveId(req.params.id);
  if (!id) return next(); // the route handler answers 400 for invalid ids
  const key = String(id);
  const previous = studyMutationTails.get(key) || Promise.resolve();
  let release;
  const current = new Promise(resolve => { release = resolve; });
  studyMutationTails.set(key, current);
  let waitTimer;
  const timedOut = await Promise.race([
    previous.then(() => false),
    new Promise(resolve => { waitTimer = setTimeout(() => resolve(true), STUDY_LOCK_WAIT_MS); })
  ]);
  clearTimeout(waitTimer);
  if (timedOut) {
    // Keep ordering for later requests: this slot frees only after the holder.
    previous.then(() => {
      if (studyMutationTails.get(key) === current) studyMutationTails.delete(key);
      release();
    });
    return res.status(503).json({ error: 'عملية أخرى على هذا الفحص ما زالت جارية؛ أعد المحاولة بعد قليل.', code: 'STUDY_BUSY' });
  }
  let released = false;
  const unlock = () => {
    if (released) return;
    released = true;
    clearTimeout(holdTimer);
    if (studyMutationTails.get(key) === current) studyMutationTails.delete(key);
    release();
  };
  // A handler that never answers must not block the study until a restart.
  const holdTimer = setTimeout(() => {
    console.error(`Study ${key} mutation lock held for over ${STUDY_LOCK_MAX_HOLD_MS / 1000}s; releasing it.`);
    unlock();
  }, STUDY_LOCK_MAX_HOLD_MS);
  holdTimer.unref();
  res.once('finish', unlock);
  const end = res.end;
  res.end = function (...args) { const result = end.apply(this, args); if (this.destroyed) unlock(); return result; };
  next();
}
async function assertReportAuthor(study, user) {
  const scope = await studyProviderScope(user);
  if (!providerScopeAllows(scope, study)) {
    throw financeError(403, 'هذا الفحص مخصص لطبيب آخر أو غير مسند للطبيب الحالي.');
  }
}
async function reportStudy(tx, id) {
  return tx.get(`SELECT s.*, p.patient_code, p.full_name, p.age, p.gender, p.phone, p.referring_doctor,
    doc.full_name AS assigned_doctor_name, doc.username AS assigned_doctor_username
    FROM studies s JOIN patients p ON p.id=s.patient_id LEFT JOIN users doc ON doc.id=s.assigned_doctor_id WHERE s.id=?`, [id]);
}
// A PDF rendered outside the transaction is committed only if the study row
// (status, report, demographics, assignment...) is exactly what was rendered.
function assertStudyUnchanged(snapshot, current) {
  if (JSON.stringify(snapshot) !== JSON.stringify(current)) {
    throw financeError(409, 'تغيرت بيانات الفحص أثناء تجهيز الملف الموحد؛ أعد تحميل الحالة وحاول مرة أخرى.');
  }
}
async function renderUnifiedReport(study, html, signer, options = null) {
  const settings = await db.getCenterSettings();
  const dir = getStudyUploadDir(study.patient_id, study.id);
  const images = listStudyImages(study, true).map(img => {
    const files = getStudyImageFiles(dir.fullPath, img.filename);
    const file = files ? files.displayPath : path.join(dir.fullPath, img.filename);
    if (!file || !fs.existsSync(file)) throw financeError(409, 'إحدى صور الفحص غير متاحة؛ تعذر إنشاء الملف الموحد.');
    return file;
  });
  const documents = listStudyDocuments(study, true).map(doc => path.join(dir.fullPath, doc.filename));
  const qr = settings.social_qr_mode !== 'disabled' && settings.social_qr_path ? resolvePublicAssetFile(settings.social_qr_path) : null;
  if (settings.social_qr_mode !== 'disabled' && (!qr || !fs.existsSync(qr))) throw financeError(409, 'رمز التواصل المهيأ غير متاح؛ تحقق من إعدادات المركز.');
  const letterhead = settings.use_custom_letterhead && settings.print_mode !== 'preprinted_paper'
    ? resolvePublicAssetFile(settings.letterhead_path) : null;
  const effectiveOptions = {
    ...(options || {}),
    clinicalData: (options && options.clinicalData) || parseClinicalDataJson(study.clinical_data_json)
  };
  const rendered = await reportDocuments.renderReport(study, settings, html, signer, qr, resolvePublicAssetFile(settings.logo_path), letterhead, effectiveOptions);
  return { bytes: await reportDocuments.mergeAttachments(rendered.bytes, images, documents), renderer: rendered.renderer };
}
function writeReportPdf(study, revision, kind, bytes) {
  const dir = ensureStudyUploadDir(study.patient_id, study.id).fullPath;
  const target = kind === 'approved' ? path.join(dir, 'approved', revision, 'comprehensive.pdf') : path.join(dir, 'drafts', `${revision}.pdf`);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  let fd, created = false;
  try {
    fd = fs.openSync(target, 'wx', 0o600); created = true;
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
    fs.closeSync(fd); fd = null;
    fullRestore.syncDir(path.dirname(target));
    return target;
  } catch (error) {
    if (fd !== undefined && fd !== null) fs.closeSync(fd);
    if (created) fs.rmSync(target, { force: true });
    throw error;
  }
}

// The same source fingerprint binds review, approval and the immutable archive.
const reviewedReportBytes = require('./lib/report-review')({
  app, db, requireRoles, lock: studyMutationLock, reportStudy,
  assertAuthor: assertReportAuthor, sanitizeHtml, render: renderUnifiedReport,
  directory: getStudyUploadDir, financeFail,
  source: async (study, signer) => {
    const dir = getStudyUploadDir(study.patient_id, study.id);
    const media = [...listStudyImages(study, true), ...listStudyDocuments(study, true)].map(item => {
      const file = path.join(dir.fullPath, item.display_path || item.filename);
      const stat = fs.statSync(file);
      return [item.filename, stat.size, stat.mtimeMs];
    });
    return crypto.createHash('sha256').update(JSON.stringify([study, signer, await db.getCenterSettings(), media])).digest('hex');
  }
});

let whatsAppOutbox = null;

app.put('/api/studies/:id/report', requireAuth, studyMutationLock, async (req, res) => {
  try {
    const licenseState = await db.getSystemLicenseState();
    if (!licenseState.is_active) {
      return res.status(403).json({
        error: licenseState.message || 'يلزم تفعيل ترخيص المنظومة على هذا الجهاز للمتابعة.',
        code: 'LICENSE_REQUIRED',
        hardware_id: licenseState.hardware_id,
        license_status: licenseState.status
      });
    }
    const id = parsePositiveId(req.params.id);
    if (!id) return res.status(400).json({ error: 'معرّف الفحص غير صالح.' });

    const targetStatus = req.body.status === 'final' ? 'completed' : req.body.status;
    const sanitizedReport = sanitizeHtml(req.body.report_text || '');
    const signedByName = resolveReportSignature(req.body.signature_name, req.user);
    const assertReportUpdate = async (existing) => {
      if (!existing) throw financeError(404, 'الفحص غير موجود.');
      const denied = checkStudyTransition(existing, req.user, 'report', targetStatus);
      if (denied) throw denied;
      await assertReportAuthor(existing, req.user);
      if (req.body.expected_report_text !== undefined && sanitizeHtml(req.body.expected_report_text) !== sanitizeHtml(existing.report_text || '')) throw financeError(409, 'تغير التقرير في جلسة أخرى؛ أعد تحميل الحالة قبل الحفظ.');
      if (existing.status === 'completed' || existing.signed_at) throw financeError(409, 'التقرير معتمد ومقفل.');
      // The displayed name is editable; authorization and audit identity still
      // come from the session. Reject empty reports and missing target status.
      const reportText = (sanitizedReport ? stripHtmlToPlainText(sanitizedReport) : '').replace(/[\s\u200b-\u200d\ufeff]/g, '');
      if (targetStatus === 'completed' && (!reportText || !signedByName)) {
        throw financeError(400, 'لا يمكن اعتماد تقرير فارغ أو بدون اسم الموقّع.');
      }
    };
    let writtenPdf = null;
    let finalPdfRelativePath = null;
    let updated;
    try {
      // Render the unified PDF (LibreOffice may take seconds) BEFORE taking the
      // SQLite write lock, so reception/finance writes are never blocked by it.
      // The transaction then re-validates and commits only if nothing changed.
      const snapshot = await reportStudy(db, id);
      await assertReportUpdate(snapshot);
      const nextClinicalDataJson = sanitizeClinicalDataJson(req.body.clinical_data, snapshot.clinical_data_json);
      const parsedNextClinicalData = parseClinicalDataJson(nextClinicalDataJson);
      const renderOpts = {
        ...(req.body.single_page_fit ? { singlePageFit: true } : {}),
        clinicalData: parsedNextClinicalData
      };
      const revision = targetStatus === 'completed' ? crypto.randomUUID() : null;
      if (revision) {
        const bytes = req.body.review_id
          ? await reviewedReportBytes(snapshot, sanitizedReport, req.user, req.body.review_id, signedByName)
          : (await renderUnifiedReport(snapshot, sanitizedReport, signedByName, renderOpts)).bytes;
        writtenPdf = writeReportPdf(snapshot, revision, 'approved', bytes);
        finalPdfRelativePath = buildFinalPdfRelativePath(snapshot, revision);
      }
      updated = await db.withTransaction(async tx => {
        const existing = await reportStudy(tx, id);
        await assertReportUpdate(existing);
        assertStudyUnchanged(snapshot, existing);
        await tx.run(
          `UPDATE studies SET report_text = ?, clinical_data_json = ?, status = ?, report_stage = ?, signed_by_name = ?,
            signed_at = CASE WHEN ? IS NULL THEN NULL ELSE CURRENT_TIMESTAMP END,
            approved_pdf_revision = ?, final_pdf_path = ?, draft_pdf_revision = NULL WHERE id = ?`,
          [
            sanitizedReport,
            nextClinicalDataJson,
            targetStatus,
            targetStatus === 'completed' ? 'final' : (req.body.report_stage === 'partial' ? 'partial' : (targetStatus === 'in_progress' ? 'draft' : 'none')),
            signedByName,
            revision,
            revision,
            finalPdfRelativePath,
            id
          ]
        );
        if (existing.status !== targetStatus || targetStatus === 'completed') {
          await logStudyTransition(tx, existing, req.user, targetStatus, 'report', 'accepted', {
            signature_name: signedByName,
            ...(finalPdfRelativePath ? { final_pdf_path: finalPdfRelativePath } : {})
          });
        }
        return tx.get(
          `SELECT s.*, p.patient_code, p.full_name, p.age, p.gender, p.phone, p.referring_doctor,
                  doc.full_name AS assigned_doctor_name, doc.username AS assigned_doctor_username
           FROM studies s
           INNER JOIN patients p ON p.id = s.patient_id
           LEFT JOIN users doc ON doc.id = s.assigned_doctor_id
           WHERE s.id = ?`,
          [id]
        );
      });
    } catch (error) {
      if (writtenPdf) fs.rmSync(writtenPdf, { force: true });
      throw error;
    }
    const enriched = attachStudyFolderMeta(updated);

    let whatsappOutboxResult = undefined;
    // Enqueuing builds a DRAFT (a handoff the clinician still has to act on);
    // the delivery itself is gated on the outbox routes. Gating here as well
    // would silently break a documented workflow while adding no privacy.
    if (targetStatus === 'completed' && req.body.auto_queue_whatsapp === true && whatsAppOutbox) {
      try {
        const queued = await whatsAppOutbox.enqueueApprovedStudyPdf({
          studyId: enriched.id,
          userId: req.user.id,
          phone: req.body.whatsapp_phone,
          recipient: req.body.whatsapp_recipient || 'patient'
        });
        whatsappOutboxResult = { queued: true, ...queued };
      } catch (waErr) {
        whatsappOutboxResult = { queued: false, error: waErr.message };
      }
    }

    if (targetStatus === 'completed') {
      broadcastEvent('study:report_completed', {
        study_id: enriched.id,
        accession_number: enriched.accession_number,
        full_name: enriched.full_name,
        modality: enriched.modality,
        study_name: enriched.study_name,
        final_pdf_url: enriched.final_pdf_url
      });
    } else {
      broadcastEvent('study:updated', {
        study_id: enriched.id,
        status: enriched.status,
        accession_number: enriched.accession_number,
        full_name: enriched.full_name,
        modality: enriched.modality,
        study_name: enriched.study_name
      });
    }

    res.json({
      ...enriched,
      ...(whatsappOutboxResult ? { whatsapp_outbox: whatsappOutboxResult } : {}),
      message: targetStatus === 'completed' ? 'تم اعتماد وحفظ التقرير الطبي بنجاح.' : 'تم حفظ مسودة التقرير.'
    });
  } catch (err) {
    await logRejectedTransition(req.user, err);
    console.error('PUT /api/studies/:id/report error:', err);
    financeFail(res, err, 'تعذر حفظ التقرير الطبي.');
  }
});

// Preview is rendered with the same server pipeline but remains unsigned and is
// never published as the approved artifact or stored as a completed report.
app.post('/api/studies/:id/report-preview', requireRoles('doctor', 'admin'), studyMutationLock, async (req, res) => {
  try {
    const id = parsePositiveId(req.params.id), html = sanitizeHtml(req.body?.report_text || '');
    if (!id || !reportDocuments.plainText(html).trim()) throw financeError(400, 'اكتب نص التقرير أولاً.');
    // Read-only: no transaction, so rendering never holds the SQLite write lock.
    const study = await reportStudy(db, id);
    if (!study) throw financeError(404, 'الفحص غير موجود.');
    await assertReportAuthor(study, req.user);
    if (['completed', 'cancelled'].includes(study.status) || study.signed_at) throw financeError(409, 'التقرير مقفل.');
    const previewClinicalData = req.body?.clinical_data !== undefined
      ? parseClinicalDataJson(sanitizeClinicalDataJson(req.body.clinical_data, study.clinical_data_json))
      : parseClinicalDataJson(study.clinical_data_json);
    const merged = await renderUnifiedReport(study, html, 'PREVIEW - NOT APPROVED', { clinicalData: previewClinicalData });
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Report-Renderer', merged.renderer);
    res.type('application/pdf').send(merged.bytes);
  } catch (error) { financeFail(res, error, 'تعذر تجهيز معاينة الملف الموحد.'); }
});

function resolveRequestServerOrigin(req) {
  const candidate = String(req.query?.server_url || req.body?.server_url || '').trim();
  if (candidate) {
    try {
      const parsed = new URL(candidate);
      if (['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password) {
        return parsed.origin;
      }
    } catch { /* fall through */ }
  }
  if (publicOrigin) return publicOrigin;
  try {
    return new URL(`${req.protocol}://${req.get('host')}`).origin;
  } catch {
    return 'http://localhost:3000';
  }
}

async function mintWordLaunchToken(studyId, user, { templateId = null, signatureName } = {}) {
  const sigCandidate = typeof signatureName === 'string' && signatureName.trim() ? signatureName : undefined;
  const resolvedSig = resolveReportSignature(sigCandidate, user);
  const rawToken = `wlt_${crypto.randomBytes(32).toString('hex')}`;
  const tokenHash = db.hashSessionToken(rawToken);
  await db.run(`DELETE FROM word_launch_tokens WHERE expires_at <= datetime('now')`);
  await db.run(
    `INSERT INTO word_launch_tokens (token_hash, user_id, study_id, template_id, signature_name, finalized_at, expires_at)
     VALUES (?, ?, ?, ?, ?, NULL, datetime('now', '+2 hours'))`,
    [tokenHash, user.id, studyId, templateId, resolvedSig]
  );
  return { rawToken, signatureName: resolvedSig };
}

async function authenticateWordLaunchOrSession(req, res, next) {
  try {
    const authHeader = String(req.headers.authorization || '').trim();
    if (/^Bearer\s+wlt_[0-9a-f]{64}$/i.test(authHeader)) {
      const rawToken = authHeader.replace(/^Bearer\s+/i, '').trim();
      const studyId = parsePositiveId(req.params.id);
      if (!studyId) return res.status(400).json({ error: 'معرّف الفحص غير صالح.' });
      const tokenHash = db.hashSessionToken(rawToken);
      const row = await db.get(
        `SELECT w.token_hash, w.study_id, w.template_id, w.signature_name, w.finalized_at,
                u.id, u.username, u.full_name, u.role, u.is_active
         FROM word_launch_tokens w
         INNER JOIN users u ON u.id = w.user_id
         WHERE w.token_hash = ?
           AND w.study_id = ?
           AND w.finalized_at IS NULL
           AND w.expires_at > datetime('now')
           AND u.is_active = 1
         LIMIT 1`,
        [tokenHash, studyId]
      );
      if (!row) {
        return res.status(401).json({ error: 'انتهت صلاحية جلسة Word المباشرة؛ أعد الفتح من شاشة الطبيب.', code: 'UNAUTHENTICATED' });
      }
      if (!['doctor', 'admin'].includes(row.role)) {
        return res.status(403).json({ error: 'ليس لديك صلاحية تنفيذ هذا الإجراء.', code: 'FORBIDDEN' });
      }
      req._sessionResolved = true;
      req.user = {
        id: row.id,
        username: row.username,
        full_name: row.full_name,
        role: row.role,
        is_active: row.is_active,
        must_change_password: false
      };
      req.wordLaunch = {
        rawToken,
        tokenHash: row.token_hash,
        studyId: row.study_id,
        templateId: row.template_id ? Number(row.template_id) : null,
        signatureName: row.signature_name || ''
      };
      return next();
    }
    return requireRoles('doctor', 'admin')(req, res, next);
  } catch (err) {
    console.error('authenticateWordLaunchOrSession error:', err);
    return res.status(500).json({ error: 'تعذر التحقق من صلاحيات جلسة Word.' });
  }
}

async function authenticateWordAddinRead(req, res, next) {
  try {
    const authHeader = String(req.headers.authorization || '').trim();
    const queryToken = String(req.query?.token || '').trim();
    const rawToken = /^Bearer\s+wlt_[0-9a-f]{64}$/i.test(authHeader)
      ? authHeader.replace(/^Bearer\s+/i, '').trim()
      : (/^wlt_[0-9a-f]{64}$/i.test(queryToken) ? queryToken : '');
    if (rawToken) {
      // Study-scoped routes (/studies/:id/...) bind the token to that study.
      // Token-authenticated routes WITHOUT a study parameter (the Smart
      // Helper facility config) resolve the token on its own: expiry,
      // role (doctor/admin) and active-user checks still apply, and the
      // response carries no patient data — study isolation is untouched
      // for every study-scoped route.
      const hasStudyParam = Boolean(req.params && req.params.id !== undefined);
      const studyId = parsePositiveId(req.params.id);
      if (hasStudyParam && !studyId) return res.status(400).json({ error: 'معرّف الفحص غير صالح.' });
      const tokenHash = db.hashSessionToken(rawToken);
      const row = studyId
        ? await db.get(
          `SELECT w.token_hash, w.study_id, w.template_id, w.signature_name, w.finalized_at,
                  u.id, u.username, u.full_name, u.role, u.is_active
           FROM word_launch_tokens w
           INNER JOIN users u ON u.id = w.user_id
           WHERE w.token_hash = ?
             AND w.study_id = ?
             AND w.expires_at > datetime('now')
             AND u.is_active = 1
           LIMIT 1`,
          [tokenHash, studyId]
        )
        : await db.get(
          `SELECT w.token_hash, w.study_id, w.template_id, w.signature_name, w.finalized_at,
                  u.id, u.username, u.full_name, u.role, u.is_active
           FROM word_launch_tokens w
           INNER JOIN users u ON u.id = w.user_id
           WHERE w.token_hash = ?
             AND w.expires_at > datetime('now')
             AND u.is_active = 1
           LIMIT 1`,
          [tokenHash]
        );
      if (!row) {
        return res.status(401).json({ error: 'رمز جلسة الإضافة غير صالح أو منتهي الصلاحية.', code: 'UNAUTHENTICATED' });
      }
      if (!['doctor', 'admin'].includes(row.role)) {
        return res.status(403).json({ error: 'ليس لديك صلاحية تنفيذ هذا الإجراء.', code: 'FORBIDDEN' });
      }
      req._sessionResolved = true;
      req.user = {
        id: row.id,
        username: row.username,
        full_name: row.full_name,
        role: row.role,
        is_active: row.is_active,
        must_change_password: false
      };
      req.wordLaunch = {
        rawToken,
        tokenHash: row.token_hash,
        studyId: row.study_id,
        templateId: row.template_id ? Number(row.template_id) : null,
        signatureName: row.signature_name || '',
        finalizedAt: row.finalized_at || null
      };
      return next();
    }
    return requireRoles('doctor', 'admin')(req, res, next);
  } catch (err) {
    console.error('authenticateWordAddinRead error:', err);
    return res.status(500).json({ error: 'تعذر التحقق من صلاحيات جلسة الإضافة.' });
  }
}

async function buildStudyWordDocumentBytes(study, { templateId = null, reportText = undefined, forceTemplate = false, customProps = null } = {}) {
  const template = templateId ? await db.get('SELECT * FROM report_templates WHERE id = ?', [templateId]) : null;
  if (templateId && !template) throw financeError(404, 'القالب غير موجود.');
  const existingPlain = reportDocuments.plainText(study.report_text || '').trim();
  let html;
  if (template && (forceTemplate || !existingPlain)) {
    html = template.template_body;
  } else if (reportText !== undefined) {
    html = reportText;
  } else if (existingPlain) {
    html = study.report_text;
  } else if (template) {
    html = template.template_body;
  } else {
    html = '<p></p>';
  }
  const settings = await db.getCenterSettings();
  const asset = (url, label, enabled = true) => {
    if (!enabled || !url) return null;
    const file = resolvePublicAssetFile(url);
    if (!file) throw financeError(409, `${label} غير متاح؛ أعد رفعه من إعدادات المركز قبل تصدير Word.`);
    return file;
  };
  const digital = settings.print_mode !== 'preprinted_paper';
  const custom = Number(settings.use_custom_letterhead) === 1 && Boolean(settings.letterhead_path);
  const qrEnabled = settings.social_qr_mode !== 'disabled';
  if (qrEnabled && !settings.social_qr_path) throw financeError(409, 'رمز التواصل غير متاح؛ راجع إعدادات المركز.');
  const assets = {
    letterhead: asset(settings.letterhead_path, 'خلفية التقرير', digital && custom),
    logo: asset(settings.logo_path, 'شعار المركز', digital && !custom),
    qr: asset(settings.social_qr_path, 'رمز التواصل', qrEnabled)
  };
  const bytes = await reportDocuments.makeDocx(study, settings, sanitizeHtml(html || '<p></p>'), '', assets, customProps);
  if (bytes.length > 10 * 1024 * 1024) {
    throw financeError(413, 'ملف Word أكبر من حد الاستيراد؛ قلّل حجم صورة الفورمة أو الشعار ثم أعد المحاولة.');
  }
  return bytes;
}

// Word template generation (manual fallback download): embeds studyId, launchToken & serverUrl
// so both the Smart Word Add-in AND manual re-upload (/word-import) work seamlessly.
app.post('/api/studies/:id/word-template', requireRoles('doctor', 'admin'), studyMutationLock, async (req, res) => {
  try {
    const id = parsePositiveId(req.params.id), templateId = req.body?.template_id ? parsePositiveId(req.body.template_id) : null;
    if (!id || (req.body?.template_id && !templateId)) throw financeError(400, 'اختر فحصاً وقالباً صالحين.');
    const study = await reportStudy(db, id);
    if (!study) throw financeError(404, 'الفحص غير موجود.');
    await assertReportAuthor(study, req.user);
    if (['completed', 'cancelled'].includes(study.status) || study.signed_at) throw financeError(409, 'التقرير مقفل.');
    const { rawToken } = await mintWordLaunchToken(id, req.user, {
      templateId,
      signatureName: req.body?.signature_name
    });
    const serverUrl = resolveRequestServerOrigin(req);
    const bytes = await buildStudyWordDocumentBytes(study, {
      templateId,
      reportText: req.body?.report_text,
      forceTemplate: Boolean(templateId),
      customProps: {
        studyId: String(id),
        launchToken: rawToken,
        serverUrl
      }
    });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    res.setHeader('Content-Disposition', `attachment; filename="report-${id}.docx"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(bytes);
  } catch (error) { financeFail(res, error, 'تعذر إنشاء ملف Word.'); }
});

// Zero-Download Word Workflow: mint a case-scoped ephemeral token for desktop-listener
app.post('/api/studies/:id/word-launch-token', requireRoles('doctor', 'admin'), studyMutationLock, async (req, res) => {
  try {
    const licenseState = await db.getSystemLicenseState();
    if (!licenseState.is_active) {
      return res.status(403).json({
        error: licenseState.message || 'يلزم تفعيل ترخيص المنظومة على هذا الجهاز.',
        code: 'LICENSE_REQUIRED',
        hardware_id: licenseState.hardware_id
      });
    }
    if (!licenseState.capabilities.wordCompanion) {
      return res.status(403).json({
        error: 'ميزة Microsoft Word غير متاحة ضمن ترخيص هذا المركز.',
        code: 'CAPABILITY_NOT_LICENSED'
      });
    }
    const id = parsePositiveId(req.params.id);
    const rawTpl = req.body?.template_id;
    const templateId = rawTpl !== undefined && rawTpl !== null && rawTpl !== '' ? parsePositiveId(rawTpl) : null;
    if (!id || (rawTpl !== undefined && rawTpl !== null && rawTpl !== '' && !templateId)) {
      throw financeError(400, 'اختر فحصاً وقالباً صالحين.');
    }
    const study = await reportStudy(db, id);
    if (!study) throw financeError(404, 'الفحص غير موجود.');
    await assertReportAuthor(study, req.user);
    if (['completed', 'cancelled'].includes(study.status) || study.signed_at) {
      throw financeError(409, 'التقرير معتمد أو ملغى ولا يمكن فتحه للتعديل.');
    }
    if (templateId) {
      const tpl = await db.get('SELECT id FROM report_templates WHERE id = ?', [templateId]);
      if (!tpl) throw financeError(404, 'القالب المختار غير موجود.');
    }
    const { rawToken, signatureName } = await mintWordLaunchToken(id, req.user, {
      templateId,
      signatureName: req.body?.signature_name
    });
    res.status(201).json({
      token: rawToken,
      study_id: id,
      template_id: templateId,
      signature_name: signatureName,
      expires_in_seconds: 7200
    });
  } catch (error) {
    financeFail(res, error, 'تعذر إصدار رمز فتح Word المباشر.');
  }
});

// Zero-Download Word Workflow: download pre-populated DOCX with patient demographics, letterhead, template & Add-in custom properties
app.get('/api/studies/:id/word-report', authenticateWordLaunchOrSession, studyMutationLock, async (req, res) => {
  try {
    const id = parsePositiveId(req.params.id);
    const queryTpl = req.query.template_id ? parsePositiveId(req.query.template_id) : null;
    if (!id || (req.query.template_id && !queryTpl)) {
      throw financeError(400, 'اختر فحصاً وقالباً صالحين.');
    }
    const study = await reportStudy(db, id);
    if (!study) throw financeError(404, 'الفحص غير موجود.');
    await assertReportAuthor(study, req.user);
    if (['completed', 'cancelled'].includes(study.status) || study.signed_at) {
      throw financeError(409, 'التقرير مقفل.');
    }
    const templateId = queryTpl || (req.wordLaunch ? req.wordLaunch.templateId : null);
    const forceTemplate = req.query.force_template === '1';
    const launchToken = req.wordLaunch?.rawToken
      || (await mintWordLaunchToken(id, req.user, { templateId })).rawToken;
    const serverUrl = resolveRequestServerOrigin(req);
    const bytes = await buildStudyWordDocumentBytes(study, {
      templateId,
      forceTemplate,
      customProps: {
        studyId: String(id),
        launchToken,
        serverUrl
      }
    });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    res.setHeader('Content-Disposition', `attachment; filename="Report_Case_${id}.docx"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(bytes);
  } catch (error) {
    financeFail(res, error, 'تعذر تحميل ملف Word للحالة.');
  }
});
const { WordImportError } = require('./lib/word-import-error');
const uploadWord = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 1, fields: 0 } }).single('document');
app.post('/api/studies/:id/word-import', requireRoles('doctor', 'admin'), studyMutationLock, (req, res, next) => {
  uploadWord(req, res, err => {
    if (err || !req.file || !/\.docx$/i.test(req.file.originalname || '')) return res.status(400).json({ error: 'اختر ملف DOCX صالحاً لا يزيد عن 10 ميجابايت.' });
    next();
  });
}, async (req, res) => {
  let written = null;
  try {
    const id = parsePositiveId(req.params.id);
    if (!id) throw financeError(400, 'معرّف الفحص غير صالح.');
    let html;
    try { html = await reportDocuments.importDocx(req.file.buffer, sanitizeHtml); }
    catch (error) {
      if (error instanceof WordImportError) return res.status(400).json({ error: error.message, code: error.code });
      throw error;
    }
    const assertImportAllowed = async (study) => {
      if (!study) throw financeError(404, 'الفحص غير موجود.');
      const denied = checkStudyTransition(study, req.user, 'report', 'in_progress');
      if (denied) throw denied;
      await assertReportAuthor(study, req.user);
    };
    // Do not start or commit an import after the uploading client has gone away.
    // A disconnect racing an in-flight database commit still has an unknown result.
    const assertConnected = () => {
      if (req.aborted || res.destroyed) throw financeError(499, 'انقطع الاتصال أثناء استيراد Word.');
    };
    // Render before the write transaction (see PUT /report), then re-validate.
    assertConnected();
    const snapshot = await reportStudy(db, id);
    await assertImportAllowed(snapshot);
    const revision = crypto.randomUUID();
    const merged = await renderUnifiedReport(snapshot, html, '');
    assertConnected();
    written = writeReportPdf(snapshot, revision, 'draft', merged.bytes);
    const result = await db.withTransaction(async tx => {
      const study = await reportStudy(tx, id);
      await assertImportAllowed(study);
      assertStudyUnchanged(snapshot, study);
      assertConnected();
      await tx.run("UPDATE studies SET report_text=?, status='in_progress', signed_by_name='', signed_at=NULL, draft_pdf_revision=? WHERE id=?", [html, revision, id]);
      await db.createAuditLog({ study_id: id, action_type: 'edit', old_values: JSON.stringify({status: study.status}),
        new_values: JSON.stringify({status:'in_progress', word_import: true, renderer:merged.renderer}), reason:'word_import', changed_by:req.user.id }, tx);
      return { study: await reportStudy(tx, id), renderer: merged.renderer };
    });
    const enriched = attachStudyFolderMeta(result.study);
    broadcastEvent('study:updated', {study_id:id, status:enriched.status});
    res.json({ study: enriched, renderer: result.renderer, message:'تم استيراد Word وتجهيز مسودة الملف الموحد. راجعها قبل الاعتماد.' });
  } catch (error) {
    if (written) fs.rmSync(written, {force:true});
    await logRejectedTransition(req.user, error);
    financeFail(res, error, 'تعذر استيراد Word أو دمج المرفقات.');
  }
});

// Zero-Download Word Workflow: automatic sync from desktop-listener on Ctrl+S (Draft) or Finalize (Final)
const uploadWordSync = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 1, fields: 4, fieldSize: 4096 }
}).single('document');
const rawWordSync = express.raw({
  type: [
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/octet-stream'
  ],
  limit: '10mb'
});

app.options('/api/studies/:id/word-sync', (_req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Report-Status, X-Signature-Name');
  res.status(204).end();
});

app.post(
  '/api/studies/:id/word-sync',
  (req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Report-Status, X-Signature-Name');
    next();
  },
  authenticateWordLaunchOrSession,
  studyMutationLock,
  (req, res, next) => {
    const ct = String(req.headers['content-type'] || '').toLowerCase();
    if (ct.startsWith('multipart/form-data')) {
      return uploadWordSync(req, res, (err) => {
        if (err || !req.file) {
          return res.status(400).json({ error: 'اختر ملف DOCX صالحاً لا يزيد عن 10 ميجابايت.' });
        }
        req._wordBuffer = req.file.buffer;
        return next();
      });
    }
    return rawWordSync(req, res, (err) => {
      if (err || !Buffer.isBuffer(req.body) || req.body.length === 0) {
        return res.status(400).json({ error: 'ملف DOCX المرسل فارغ أو يتجاوز 10 ميجابايت.' });
      }
      req._wordBuffer = req.body;
      return next();
    });
  },
  async (req, res) => {
    let written = null;
    try {
      const id = parsePositiveId(req.params.id);
      if (!id) throw financeError(400, 'معرّف الفحص غير صالح.');

      const rawStatus = String(
        req.query.status ||
        (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body) ? req.body.status : '') ||
        req.get('x-report-status') ||
        'in_progress'
      ).trim().toLowerCase();

      let targetStatus;
      let reportStage;
      if (rawStatus === 'final' || rawStatus === 'completed') {
        targetStatus = 'completed';
        reportStage = 'final';
      } else if (rawStatus === 'partial') {
        targetStatus = 'in_progress';
        reportStage = 'partial';
      } else if (rawStatus === 'draft' || rawStatus === 'in_progress') {
        targetStatus = 'in_progress';
        reportStage = 'draft';
      } else {
        throw financeError(400, 'حالة مزامنة التقرير غير صالحة (استخدم draft أو partial أو final).');
      }

      let html;
      try {
        html = await reportDocuments.importDocx(req._wordBuffer, sanitizeHtml);
      } catch (error) {
        if (error instanceof WordImportError) {
          return res.status(400).json({ error: error.message, code: error.code });
        }
        throw error;
      }

      const rawSig = req.query.signature_name
        || (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body) ? req.body.signature_name : '')
        || req.get('x-signature-name')
        || (req.wordLaunch ? req.wordLaunch.signatureName : '')
        || undefined;
      const signedByName = targetStatus === 'completed'
        ? resolveReportSignature(rawSig, req.user)
        : '';

      const assertSyncAllowed = async (existing) => {
        if (!existing) throw financeError(404, 'الفحص غير موجود.');
        const denied = checkStudyTransition(existing, req.user, 'report', targetStatus);
        if (denied) throw denied;
        await assertReportAuthor(existing, req.user);
        if (existing.status === 'completed' || existing.signed_at) {
          throw financeError(409, 'التقرير معتمد ومقفل.');
        }
        if (targetStatus === 'completed') {
          const plain = (html ? stripHtmlToPlainText(html) : '').replace(/[\s\u200b-\u200d\ufeff]/g, '');
          if (!plain || !signedByName) {
            throw financeError(400, 'لا يمكن اعتماد تقرير فارغ أو بدون اسم الموقّع.');
          }
        }
      };

      const assertConnected = () => {
        if (req.aborted || res.destroyed) throw financeError(499, 'انقطع الاتصال أثناء مزامنة Word.');
      };

      assertConnected();
      const snapshot = await reportStudy(db, id);
      await assertSyncAllowed(snapshot);
      const revision = crypto.randomUUID();
      const bannerSigner = targetStatus === 'completed'
        ? signedByName
        : (reportStage === 'partial' ? 'PRELIMINARY / PARTIAL REPORT' : '');
      const merged = await renderUnifiedReport(snapshot, html, bannerSigner);
      assertConnected();
      written = writeReportPdf(snapshot, revision, targetStatus === 'completed' ? 'approved' : 'draft', merged.bytes);
      const finalPdfRelativePath = targetStatus === 'completed'
        ? buildFinalPdfRelativePath(snapshot, revision)
        : null;

      const result = await db.withTransaction(async (tx) => {
        const existing = await reportStudy(tx, id);
        await assertSyncAllowed(existing);
        assertStudyUnchanged(snapshot, existing);
        assertConnected();

        if (targetStatus === 'completed') {
          await tx.run(
            `UPDATE studies
             SET report_text = ?,
                 status = 'completed',
                 report_stage = 'final',
                 signed_by_name = ?,
                 signed_at = CURRENT_TIMESTAMP,
                 approved_pdf_revision = ?,
                 final_pdf_path = ?,
                 draft_pdf_revision = NULL
             WHERE id = ?`,
            [html, signedByName, revision, finalPdfRelativePath, id]
          );
          await tx.run(`UPDATE word_launch_tokens SET finalized_at = CURRENT_TIMESTAMP WHERE study_id = ?`, [id]);
          await logStudyTransition(tx, existing, req.user, 'completed', 'report', 'accepted', {
            signature_name: signedByName,
            word_sync: true,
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
            new_values: JSON.stringify({ status: 'in_progress', report_stage: reportStage, word_sync: true, renderer: merged.renderer }),
            reason: `word_sync_${reportStage}`,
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
      let whatsappOutboxResult = undefined;
      const autoQueueWa = req.query.auto_queue_whatsapp === '1'
        || (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body) && req.body.auto_queue_whatsapp === 'true');
      // Drafts are workflow; DELIVERY is gated once, on the outbox routes
      // (share_documents), which every send path converges on.
      if (targetStatus === 'completed' && autoQueueWa && whatsAppOutbox) {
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

      if (targetStatus === 'completed') {
        broadcastEvent('study:report_completed', {
          study_id: enriched.id,
          source: 'word_listener',
          accession_number: enriched.accession_number,
          full_name: enriched.full_name,
          modality: enriched.modality,
          study_name: enriched.study_name,
          final_pdf_url: enriched.final_pdf_url
        });
        broadcastEvent('study:approved_pdf_ready', {
          study_id: enriched.id,
          revision: enriched.approved_pdf_revision,
          final_pdf_url: enriched.final_pdf_url
        });
      } else {
        broadcastEvent('study:updated', {
          study_id: enriched.id,
          status: enriched.status,
          report_stage: reportStage,
          source: 'word_listener',
          accession_number: enriched.accession_number,
          full_name: enriched.full_name,
          modality: enriched.modality,
          study_name: enriched.study_name,
          draft_pdf_url: enriched.draft_pdf_url
        });
      }

      res.json({
        study: { ...enriched, report_stage: reportStage },
        report_stage: reportStage,
        renderer: result.renderer,
        ...(whatsappOutboxResult ? { whatsapp_outbox: whatsappOutboxResult } : {}),
        message: targetStatus === 'completed'
          ? 'تم اعتماد التقرير من Word وتوليد ملف PDF النهائي بنجاح.'
          : (reportStage === 'partial'
            ? 'تم حفظ التقرير المبدئي (Partial) من Word بنجاح.'
            : 'تمت مزامنة مسودة Word تلقائياً مع السيرفر.')
      });
    } catch (error) {
      if (written) fs.rmSync(written, { force: true });
      await logRejectedTransition(req.user, error);
      financeFail(res, error, 'تعذر مزامنة ملف Word مع السيرفر.');
    }
  }
);
app.get('/api/studies/:id/draft-pdf', requireRoles('doctor', 'admin'), resolveStudyMiddleware, async (req, res) => {
  try {
    await assertReportAuthor(req.studyRecord, req.user);
    const file = getDraftPdfPath(req.studyRecord);
    if (!file || req.query.v !== req.studyRecord.draft_pdf_revision || !fs.existsSync(file)) return res.status(404).json({error:'مسودة الملف غير متاحة.'});
    res.setHeader('Cache-Control', 'no-store');
    res.type('application/pdf').sendFile(file);
  } catch (error) { financeFail(res, error, 'تعذر فتح المسودة.'); }
});

// Re-check the receipt lock INSIDE the write transaction. The middleware
// check runs before the handler, so a concurrent recording can commit between
// that check and this transaction — SQLite serializes the writes, not the
// earlier check. Mirrors the middleware rules exactly: only covered money
// changes (price / original / discount) and deletes are blocked, admin
// bypasses, toggle respected; throws RECEIPT_LOCKED so no covered mutation
// can commit after the lock.
async function assertReceiptLockUnlockedInTx(tx, id, user, moneyChanged) {
  if (!moneyChanged) return;
  if (!user || user.role === 'admin') return;
  const toggles = await getEffectiveFeatureToggles();
  if (!toggles.lock_after_receipt_print) return;
  const row = await tx.get('SELECT receipt_printed_count FROM studies WHERE id = ?', [id]);
  if (row && Number(row.receipt_printed_count) > 0) {
    throw Object.assign(
      financeError(403, 'تم قفل هذه الحالة بعد طباعة الإيصال؛ التعديل متاح لحساب المدير (Admin) فقط.'),
      { code: 'RECEIPT_LOCKED' }
    );
  }
}

function enforceReceiptLockForNonAdmin(mode) {
  return async (req, res, next) => {
    try {
      if (!req.user || req.user.role === 'admin') return next();
      const id = parsePositiveId(req.params.id);
      if (!id) return next();
      const toggles = await getEffectiveFeatureToggles();
      if (!toggles.lock_after_receipt_print) return next();
      const existing = await db.get(
        `SELECT id, price, original_price, discount_amount, receipt_printed_count, receipt_printed_at FROM studies WHERE id = ?`,
        [id]
      );
      if (!existing || !(Number(existing.receipt_printed_count) > 0)) return next();

      if (mode === 'delete') {
        await db.createAuditLog({
          study_id: id,
          action_type: 'delete',
          old_values: JSON.stringify({ price: existing.price, receipt_printed_count: existing.receipt_printed_count }),
          new_values: JSON.stringify({ blocked: true, actor_role: req.user.role }),
          reason: 'blocked_delete_after_receipt_print',
          changed_by: req.user.id,
          approved_by: null
        });
        return res.status(403).json({
          error: 'تم قفل حذف الحالة بعد طباعة الإيصال؛ الحذف متاح لحساب المدير (Admin) فقط.',
          code: 'RECEIPT_LOCKED'
        });
      }

      const body = req.body || {};
      const nextOrig = body.original_price !== undefined ? Number(body.original_price) : Number(existing.original_price);
      const nextDisc = body.discount_amount !== undefined ? Number(body.discount_amount) : Number(existing.discount_amount);
      const nextPrice = (body.original_price !== undefined || body.discount_amount !== undefined)
        ? Math.max(0, Math.round((nextOrig - nextDisc) * 100) / 100)
        : (body.price !== undefined ? Number(body.price) : Number(existing.price));
      const priceChanged = Math.round(nextPrice * 100) !== Math.round(Number(existing.price) * 100);
      const origChanged = body.original_price !== undefined && Math.round(nextOrig * 100) !== Math.round(Number(existing.original_price) * 100);
      const discChanged = body.discount_amount !== undefined && Math.round(nextDisc * 100) !== Math.round(Number(existing.discount_amount) * 100);

      if (priceChanged || origChanged || discChanged) {
        await db.createAuditLog({
          study_id: id,
          action_type: 'edit',
          old_values: JSON.stringify({ price: existing.price, original_price: existing.original_price, discount_amount: existing.discount_amount, receipt_printed_count: existing.receipt_printed_count }),
          new_values: JSON.stringify({ attempted_price: nextPrice, attempted_discount: nextDisc, blocked: true, actor_role: req.user.role }),
          reason: 'blocked_price_edit_after_receipt_print',
          changed_by: req.user.id,
          approved_by: null
        });
        return res.status(403).json({
          error: 'تم قفل تعديل السعر أو الخصم بعد طباعة الإيصال؛ التعديل متاح لحساب المدير (Admin) فقط.',
          code: 'RECEIPT_LOCKED'
        });
      }
      return next();
    } catch (err) {
      return next(err);
    }
  };
}

// Recording a printed Job Order locks the visit's finances, so only the
// printing roles (reception / admin) may call it — the same gate the rest of
// the reception receipt workflow uses.
//
// `scope` matches the document that was issued: 'visit' (default, the
// two-copy Job Order covers every item) marks the whole visit; 'study' marks
// only the single study the legacy thermal receipt printed. `printed_visit_total`
// is the version the paper was generated from — a mismatch still locks (paper
// exists) but answers stale_print:true so reception can reprint.
app.post('/api/studies/:id/receipt-printed', requireRoles('reception', 'admin'), async (req, res) => {
  try {
    const id = parsePositiveId(req.params.id);
    if (!id) return res.status(400).json({ error: 'معرّف الفحص غير صالح.' });
    const scope = req.body && req.body.scope === 'study' ? 'study' : 'visit';
    const printedTotalRaw = req.body ? req.body.printed_visit_total : undefined;
    const printedTotal = printedTotalRaw !== undefined && printedTotalRaw !== null && printedTotalRaw !== ''
      ? Number(printedTotalRaw)
      : null;

    const out = await db.withTransaction(async (tx) => {
      const existing = await tx.get(`SELECT id, visit_id, price, receipt_printed_count, receipt_printed_at FROM studies WHERE id = ?`, [id]);
      if (!existing) throw financeError(404, 'الفحص غير موجود.');
      const nextCount = (Number(existing.receipt_printed_count) || 0) + 1;
      const visitAnchorId = existing.visit_id || existing.id;
      // The Job Order receipt covers the WHOLE visit: printing it locks every
      // item of the visit (price/discount edits) exactly like a single one.
      // A thermal single-study receipt only locks the study it printed.
      if (scope === 'study') {
        await tx.run(
          `UPDATE studies
           SET receipt_printed_count = receipt_printed_count + 1,
               receipt_printed_at = COALESCE(receipt_printed_at, CURRENT_TIMESTAMP),
               receipt_printed_by = COALESCE(receipt_printed_by, ?)
           WHERE id = ?`,
          [req.user.id, id]
        );
      } else {
        await tx.run(
          `UPDATE studies
           SET receipt_printed_count = receipt_printed_count + 1,
               receipt_printed_at = COALESCE(receipt_printed_at, CURRENT_TIMESTAMP),
               receipt_printed_by = COALESCE(receipt_printed_by, ?)
           WHERE COALESCE(visit_id, id) = ?`,
          [req.user.id, visitAnchorId]
        );
      }
      // Validate the version the paper was generated from: any authorized
      // edit that landed between preview and recording makes the printed
      // copy stale (the lock still applies — paper exists).
      let stalePrint = false;
      if (printedTotal !== null && Number.isFinite(printedTotal)) {
        const currentTotal = scope === 'study'
          ? Number(existing.price) || 0
          : Number((await tx.get(
              `SELECT COALESCE(SUM(price), 0) AS total FROM studies WHERE COALESCE(visit_id, id) = ? AND status <> 'cancelled'`,
              [visitAnchorId]
            )).total) || 0;
        stalePrint = Math.round(printedTotal * 100) !== Math.round(currentTotal * 100);
      }
      await db.createAuditLog({
        study_id: id,
        action_type: 'edit',
        old_values: JSON.stringify({ receipt_printed_count: existing.receipt_printed_count || 0 }),
        new_values: JSON.stringify({ receipt_printed_count: nextCount, printed_by: req.user.id, scope, ...(stalePrint ? { stale_print: true } : {}) }),
        reason: 'receipt_printed',
        changed_by: req.user.id,
        approved_by: null
      }, tx);
      const row = await tx.get(
        `SELECT s.*, p.patient_code, p.full_name, p.age, p.gender, p.phone, p.referring_doctor,
                doc.full_name AS assigned_doctor_name, doc.username AS assigned_doctor_username,
                doc.full_name AS performing_provider_name,
                ce.name AS contracted_entity_name, ce.entity_type AS contracted_entity_type
         FROM studies s
         INNER JOIN patients p ON p.id = s.patient_id
         LEFT JOIN users doc ON doc.id = COALESCE(s.performing_provider_id, s.assigned_doctor_id)
         LEFT JOIN contracted_entities ce ON ce.id = s.contracted_entity_id
         WHERE s.id = ?`,
        [id]
      );
      return { row, stalePrint };
    });
    const enriched = attachStudyFolderMeta(out.row);
    broadcastEvent('study:updated', { study_id: id, receipt_locked: true, receipt_printed_count: enriched.receipt_printed_count });
    res.json({ study: enriched, receipt_printed_count: enriched.receipt_printed_count, receipt_locked: true, stale_print: out.stalePrint });
  } catch (err) {
    financeFail(res, err, 'تعذر تسجيل طباعة الإيصال.');
  }
});

app.delete('/api/studies/:id', requireAuth, enforceReceiptLockForNonAdmin('delete'), requireManagerPin, studyMutationLock, async (req, res) => {
  try {
    const id = parsePositiveId(req.params.id);
    if (!id) return res.status(400).json({ error: 'معرّف الفحص غير صالح.' });

    const existing = await db.get(`SELECT id, patient_id, visit_id, status, price, paid_amount, remaining_amount, payment_method FROM studies WHERE id = ?`, [id]);
    if (!existing) return res.status(404).json({ error: 'الفحص غير موجود.' });

    // The visit anchor carries the original Visit/Order accession that every
    // sibling reprint prints. Deleting it while siblings survive would give
    // the same visit two different printed order numbers — delete the
    // siblings first (each survivor stays deletable), then the anchor.
    if (!existing.visit_id || Number(existing.visit_id) === id) {
      const survivors = await db.get('SELECT COUNT(*) AS n FROM studies WHERE visit_id = ? AND id <> ?', [id, id]);
      if (Number(survivors && survivors.n) > 0) {
        return res.status(409).json({
          error: 'لا يمكن حذف درج الزيارة الأساسي قبل حذف بقية عناصر الزيارة؛ احذف العناصر الأخرى أولاً للحفاظ على رقم الزيارة الأصلي.',
          code: 'VISIT_ANCHOR_LOCKED'
        });
      }
    }

    await db.withTransaction(async (tx) => {
      await assertReceiptLockUnlockedInTx(tx, id, req.user, true);
      // Notes belonging to this examination SURVIVE its deletion (they are
      // retained clinical content). Before the row goes, record that they were
      // owned by it: the foreign key is ON DELETE SET NULL, so without this a
      // linked note would silently become a standalone note and be scoped by
      // its author-supplied label. Stamping the owner here keeps the note bound
      // to an authority that no longer exists — which the read and write rules
      // both treat as DENIED, never as unrestricted.
      await tx.run(
        `UPDATE patient_clinical_notes
         SET owner_study_id = COALESCE(owner_study_id, study_id),
             owner_department = CASE
               WHEN owner_department <> '' THEN owner_department
               ELSE department
             END
         WHERE study_id = ?`,
        [id]
      );
      await tx.run(`DELETE FROM studies WHERE id = ?`, [id]);
      await db.createAuditLog({
        study_id: null, action_type: 'delete',
        old_values: JSON.stringify({ study_id: id, status: existing.status, price: existing.price, paid_amount: existing.paid_amount, remaining_amount: existing.remaining_amount, payment_method: existing.payment_method }),
        new_values: '{}',
        reason: cleanText(req.body.reason, 500) || 'حذف فحص',
        changed_by: req.user.id,
        approved_by: req.user.role === 'admin' ? null : req.user.id
      }, tx);
    });
    removeStudyUploadDir(existing.patient_id, existing.id);
    broadcastEvent('study:deleted', { study_id: id });
    res.json({ message: 'تم حذف الفحص ومجلد الصور الخاص به بنجاح.' });
  } catch (err) {
    console.error('DELETE /api/studies/:id error:', err);
    financeFail(res, err, 'تعذر حذف الفحص.');
  }
});

// ─── Zero-Trust: Edit / Cancel / Reschedule / Request-change ───────────────

function computeStudyFields(existing, body, isAdmin = false) {
  const modality = body.modality !== undefined ? body.modality : existing.modality;
  if (!ALLOWED_MODALITIES.includes(modality)) {
    const err = new Error('نوع الجهاز غير صالح.'); err.status = 400; throw err;
  }
  const study_name = body.study_name !== undefined ? cleanText(body.study_name, 200) : existing.study_name;
  if (!study_name) { const err = new Error('اسم الفحص مطلوب.'); err.status = 400; throw err; }

  const hasDiscount = body.original_price !== undefined || body.discount_amount !== undefined;
  const original_price = body.original_price !== undefined
    ? financeMoney(body.original_price, 'السعر الأصلي')
    : existing.original_price;
  const discount_amount = body.discount_amount !== undefined
    ? financeMoney(body.discount_amount, 'الخصم')
    : existing.discount_amount;
  if (original_price === null || discount_amount === null) {
    const err = new Error('قيم السعر الأصلي أو الخصم غير صالحة.'); err.status = 400; throw err;
  }
  if (discount_amount > original_price) {
    const err = new Error('الخصم لا يمكن أن يزيد عن السعر الأصلي.'); err.status = 400; throw err;
  }
  // price = التكلفة الصافية بعد الخصم
  const price = hasDiscount
    ? Math.max(0, Math.round((original_price - discount_amount) * 100) / 100)
    : (body.price !== undefined ? financeMoney(body.price, 'التكلفة') : existing.price);
  const paid_amount = body.paid_amount !== undefined ? financeMoney(body.paid_amount, 'المدفوع') : existing.paid_amount;
  if (body.expected_paid_amount !== undefined && financeMoney(body.expected_paid_amount) !== existing.paid_amount) {
    throw financeError(409, 'تغير رصيد الفحص؛ حدّث البيانات ثم أعد التحصيل.');
  }
  if (body.expected_price !== undefined && financeMoney(body.expected_price) !== existing.price) {
    throw financeError(409, 'تغيرت تكلفة الفحص؛ حدّث البيانات ثم أعد التحصيل.');
  }
  if (price === null || paid_amount === null) {
    const err = new Error('القيم المالية غير صالحة.'); err.status = 400; throw err;
  }
  if (paid_amount > price && (paid_amount !== existing.paid_amount || price !== existing.price)) {
    const err = new Error('المدفوع لا يمكن أن يزيد عن التكلفة.'); err.status = 400; throw err;
  }
  const paymentChanged = Math.round(paid_amount * 100) !== Math.round(existing.paid_amount * 100);
  if (paymentChanged && existing.status === 'cancelled') {
    throw financeError(409, 'لا يمكن تغيير المدفوع لفحص ملغى أو استرداده مرة أخرى.');
  }
  if (paymentChanged && paid_amount < existing.paid_amount && !isAdmin) {
    const err = new Error('تصحيح أو استرداد المدفوع متاح للإدارة فقط.'); err.status = 403; throw err;
  }
  const remaining_amount = Math.max(0, Math.round((price - paid_amount) * 100) / 100);
  if (body.payment_method !== undefined && !ALLOWED_PAYMENT_METHODS.includes(body.payment_method)) {
    throw financeError(400, 'وسيلة السداد غير صالحة.');
  }
  const payment_method = body.payment_method !== undefined ? body.payment_method : existing.payment_method;
  if (payment_method !== existing.payment_method && existing.paid_amount > 0) {
    throw financeError(409, 'لا يمكن تغيير وسيلة السداد بعد تسجيل دفعة؛ تبقى الدفعات السابقة بوسيلتها الأصلية.');
  }
  const technician_notes = body.technician_notes !== undefined
    ? cleanText(body.technician_notes, 500)
    : existing.technician_notes;
  const debtor_type = body.debtor_type !== undefined
    ? (body.debtor_type === 'entity' ? 'entity' : 'patient')
    : (existing.debtor_type || 'patient');
  const rawEntityVal = body.contracted_entity_id !== undefined ? body.contracted_entity_id : existing.contracted_entity_id;
  const contracted_entity_id = debtor_type === 'entity' ? parsePositiveId(rawEntityVal) : null;
  if (debtor_type === 'entity' && !contracted_entity_id) {
    throw financeError(400, 'يرجى اختيار الجهة المتعاقدة عند تحديد المديونية على جهة.');
  }
  return { modality, study_name, price, original_price, discount_amount, paid_amount, remaining_amount, payment_method, technician_notes, debtor_type, contracted_entity_id, paymentChanged };
}

// Secretary submits an edit/cancel/reschedule request for manager approval.
// No data is changed here; the request is stored as pending.
app.post('/api/studies/:id/request-change', requireRoles('reception', 'admin'), async (req, res) => {
  try {
    const id = parsePositiveId(req.params.id);
    if (!id) return res.status(400).json({ error: 'معرّف الفحص غير صالح.' });

    const existing = await db.get(`SELECT id, paid_amount, payment_method FROM studies WHERE id = ?`, [id]);
    if (!existing) return res.status(404).json({ error: 'الفحص غير موجود.' });

    const request_type = cleanText(req.body.request_type, 30).toLowerCase();
    if (!['edit', 'cancel', 'reschedule'].includes(request_type)) {
      return res.status(400).json({ error: 'نوع الطلب غير صالح (تعديل، إلغاء، تأجيل).' });
    }
    const reason = cleanText(req.body.reason, 500);
    if (!reason.trim()) {
      return res.status(400).json({ error: 'سبب الطلب مطلوب.' });
    }

    let payload = {};
    if (request_type === 'edit') {
      const detail = await db.get(`SELECT * FROM studies WHERE id = ?`, [id]);
      requireExpectedBalance(req.body);
      const computed = computeStudyFields(detail, req.body || {}, req.user.role === 'admin');
      const editableFields = ['modality', 'study_name', 'price', 'original_price', 'discount_amount', 'paid_amount', 'payment_method', 'technician_notes'];
      payload = { preconditions: {} };
      for (const field of editableFields) {
        if (req.body[field] !== undefined) {
          payload[field] = computed[field];
          payload.preconditions[field] = detail[field];
        }
      }
      // Include patient fields for the approval flow.
      const patientBody = req.body || {};
      if (patientBody.full_name !== undefined || patientBody.age !== undefined
          || patientBody.phone !== undefined || patientBody.gender !== undefined
          || patientBody.referring_doctor !== undefined) {
        payload.patient = {
          full_name: patientBody.full_name !== undefined ? cleanText(patientBody.full_name, 150) : undefined,
          age: patientBody.age !== undefined ? patientBody.age : undefined,
          phone: patientBody.phone !== undefined ? cleanText(patientBody.phone, 40) : undefined,
          gender: patientBody.gender !== undefined ? patientBody.gender : undefined,
          referring_doctor: patientBody.referring_doctor !== undefined ? cleanText(patientBody.referring_doctor, 120) : undefined
        };
      }
    } else if (request_type === 'cancel') {
      const refund = financeMoney(req.body.refund_amount, 'مبلغ الاسترداد');
      if (refund > existing.paid_amount) throw financeError(400, 'مبلغ الاسترداد غير صالح أو يتجاوز المدفوع.');
      const refundMethod = req.body.refund_payment_method === undefined ? existing.payment_method : req.body.refund_payment_method;
      if (!ALLOWED_PAYMENT_METHODS.includes(refundMethod)) throw financeError(400, 'وسيلة الاسترداد غير صالحة.');
      payload = { refund_amount: refund, refund_payment_method: refundMethod };
    } else if (request_type === 'reschedule') {
      const scheduled_date = cleanText(req.body.scheduled_date, 30);
      if (!isValidDateString(scheduled_date)) throw financeError(400, 'تاريخ التأجيل غير صالح.');
      payload = { scheduled_date };
    }

    const created = await db.createApprovalRequest({
      study_id: id,
      request_type,
      payload_json: JSON.stringify(payload),
      reason,
      requested_by: req.user.id
    });

    broadcastEvent('approval:new', {
      approval_id: created.id,
      study_id: id,
      request_type,
      reason,
      requested_by: req.user.full_name || req.user.username
    });
    res.status(201).json({ message: 'تم إرسال طلب التعديل إلى المدير للموافقة.', request: created });
  } catch (err) {
    console.error('POST /api/studies/:id/request-change error:', err);
    financeFail(res, err, 'تعذر إرسال طلب التعديل.');
  }
});

// A paid balance is a snapshot, not an increment. Require the caller's baseline
// so concurrent edits cannot silently overwrite a newer collection.
function requireExpectedBalance(body) {
  if (Object.hasOwn(body || {}, 'paid_amount') && !Object.hasOwn(body || {}, 'expected_paid_amount')) {
    throw financeError(400, 'يجب إرسال رصيد المدفوع المتوقع عند تعديله؛ حدّث البيانات أولاً.');
  }
}

// Execute an edit immediately. Requires manager PIN or admin role (Zero-Trust).
app.put('/api/studies/:id/edit-details', requireAuth, enforceReceiptLockForNonAdmin('edit'), authorizeStudyEdit('protected'), async (req, res) => {
  try {
    const id = parsePositiveId(req.params.id);
    if (!id) return res.status(400).json({ error: 'معرّف الفحص غير صالح.' });
    const reason = cleanText(req.body.reason, 500) || 'تعديل مباشر';

    await db.withTransaction(async (tx) => {
      const existing = await tx.get(`SELECT * FROM studies WHERE id = ?`, [id]);
      if (!existing) { const e = new Error('الفحص غير موجود.'); e.status = 404; throw e; }
      const is_admin = req.user && req.user.role === 'admin';
      requireExpectedBalance(req.body);
      const fields = computeStudyFields(existing, req.body || {}, is_admin);
      // Same covered set as the middleware: price / original / discount. The
      // in-transaction re-check closes the gap where a concurrent recording
      // commits after the middleware passed this request.
      const moneyChanged = Math.round((Number(fields.price) || 0) * 100) !== Math.round((Number(existing.price) || 0) * 100)
        || Math.round((Number(fields.original_price) || 0) * 100) !== Math.round((Number(existing.original_price) || 0) * 100)
        || Math.round((Number(fields.discount_amount) || 0) * 100) !== Math.round((Number(existing.discount_amount) || 0) * 100);
      await assertReceiptLockUnlockedInTx(tx, id, req.user, moneyChanged);
      const body = req.body || {};
      let nextProviderId = existing.performing_provider_id || existing.assigned_doctor_id || null;
      if (body.performing_provider_id !== undefined || body.assigned_doctor_id !== undefined) {
        const rawProv = body.performing_provider_id !== undefined ? body.performing_provider_id : body.assigned_doctor_id;
        if (rawProv === '' || rawProv === null) {
          nextProviderId = null;
        } else {
          const parsedProv = parsePositiveId(rawProv);
          if (!parsedProv) { const e = new Error('معرّف الطبيب / الأخصائي المنفذ غير صالح.'); e.status = 400; throw e; }
          const provRow = await tx.get(`SELECT id FROM users WHERE id = ? AND role IN ('doctor', 'admin')`, [parsedProv]);
          if (!provRow) { const e = new Error('الطبيب / الأخصائي المنفذ غير موجود.'); e.status = 404; throw e; }
          nextProviderId = parsedProv;
        }
      }

      // Optionally update patient (name / age / phone / gender / referring doctor).
      let patientNew = null, patientBefore = null;
      const patientOld = await tx.get(`SELECT * FROM patients WHERE id = ?`, [existing.patient_id]);
      if (patientOld) {
        const patientOldValues = {
          full_name: patientOld.full_name, age: patientOld.age, phone: patientOld.phone,
          gender: patientOld.gender, referring_doctor: patientOld.referring_doctor
        };
        patientBefore = patientOldValues;
        const patientNewValues = { ...patientOldValues };
        if (body.full_name !== undefined) {
          const fn = cleanText(body.full_name, 150);
          if (!fn) { const e = new Error('اسم المريض مطلوب.'); e.status = 400; throw e; }
          patientNewValues.full_name = fn;
        }
        if (body.age !== undefined) {
          if (body.age === '' || body.age === null) patientNewValues.age = null;
          else {
            const a = parseInt(body.age, 10);
            if (Number.isNaN(a) || a < 0 || a > 150) { const e = new Error('السن غير صالح.'); e.status = 400; throw e; }
            patientNewValues.age = a;
          }
        }
        if (body.phone !== undefined) patientNewValues.phone = cleanText(body.phone, 40);
        if (body.gender !== undefined) patientNewValues.gender = body.gender === 'أنثى' ? 'أنثى' : 'ذكر';
        if (body.referring_doctor !== undefined) patientNewValues.referring_doctor = cleanText(body.referring_doctor, 120);
        patientNew = patientNewValues;
        if (JSON.stringify(patientOldValues) !== JSON.stringify(patientNewValues)) {
          await tx.run(
            `UPDATE patients SET full_name = ?, age = ?, phone = ?, gender = ?, referring_doctor = ? WHERE id = ?`,
            [patientNewValues.full_name, patientNewValues.age, patientNewValues.phone, patientNewValues.gender, patientNewValues.referring_doctor, existing.patient_id]
          );
        }
      }

      const old_values = {
        modality: existing.modality, study_name: existing.study_name, price: existing.price,
        original_price: existing.original_price, discount_amount: existing.discount_amount,
        paid_amount: existing.paid_amount, remaining_amount: existing.remaining_amount,
        payment_method: existing.payment_method, technician_notes: existing.technician_notes,
        debtor_type: existing.debtor_type || 'patient', contracted_entity_id: existing.contracted_entity_id || null,
        patient: patientBefore
      };
      await tx.run(
        `UPDATE studies
         SET modality = ?, study_name = ?, price = ?, total_amount = ?, original_price = ?, discount_amount = ?, paid_amount = ?, remaining_amount = ?,
             payment_method = ?, technician_notes = ?, debtor_type = ?, contracted_entity_id = ?, collected_by = ?,
             performing_provider_id = ?, assigned_doctor_id = ?
         WHERE id = ?`,
        [fields.modality, fields.study_name, fields.price, fields.price, fields.original_price, fields.discount_amount, fields.paid_amount, fields.remaining_amount,
          fields.payment_method, fields.technician_notes, fields.debtor_type, fields.contracted_entity_id,
          fields.paymentChanged ? req.user.id : existing.collected_by, nextProviderId, nextProviderId, id]
      );

      await logStudyEdit(tx, {
        studyId: id, oldValues: old_values,
        newValues: { modality: fields.modality, study_name: fields.study_name, price: fields.price,
          original_price: fields.original_price, discount_amount: fields.discount_amount,
          paid_amount: fields.paid_amount, remaining_amount: fields.remaining_amount,
          payment_method: fields.payment_method, technician_notes: fields.technician_notes,
          debtor_type: fields.debtor_type, contracted_entity_id: fields.contracted_entity_id,
          performing_provider_id: nextProviderId,
          patient: patientNew },
        reason, actorId: req.user.id, actorRole: req.user.role, authorization: req.managerAuthorization
      });

      return tx.get(`SELECT * FROM studies WHERE id = ?`, [id]);
    });

    const full = await db.get(
      `SELECT s.*, p.patient_code, p.full_name, p.age, p.gender, p.phone, p.referring_doctor,
              doc.full_name AS assigned_doctor_name, doc.username AS assigned_doctor_username,
              doc.full_name AS performing_provider_name,
              ce.name AS contracted_entity_name, ce.entity_type AS contracted_entity_type
       FROM studies s INNER JOIN patients p ON p.id = s.patient_id
       LEFT JOIN users doc ON doc.id = COALESCE(s.performing_provider_id, s.assigned_doctor_id)
       LEFT JOIN contracted_entities ce ON ce.id = s.contracted_entity_id
       WHERE s.id = ?`, [id]);
    const enriched = attachStudyFolderMeta(full);
    broadcastEvent('study:updated', { study_id: enriched.id, status: enriched.status, accession_number: enriched.accession_number, full_name: enriched.full_name, modality: enriched.modality, study_name: enriched.study_name });
    res.json({ message: 'تم تعديل بيانات الفحص بنجاح.', study: enriched });
  } catch (err) {
    console.error('PUT /api/studies/:id/edit-details error:', err);
    financeFail(res, err, 'تعذر تعديل بيانات الفحص.');
  }
});

// Cancellation refunds are separate negative movements: paid_amount remains
// the pre-cancellation balance, so do not trigger a second correction entry.
// Like collections, the actual actor's first movement opens their shift.
async function recordCancellationRefund(tx, study, amount, actorId, paymentMethod) {
  const refund = financeMoney(amount, 'مبلغ الاسترداد');
  if (!ALLOWED_PAYMENT_METHODS.includes(paymentMethod)) throw financeError(400, 'وسيلة الاسترداد غير صالحة.');
  if (refund > financeMoney(study.paid_amount, 'المدفوع')) {
    throw financeError(400, 'مبلغ الاسترداد يتجاوز المدفوع.');
  }
  if (!refund) return;
  if (await tx.get("SELECT id FROM study_payments WHERE study_id = ? AND kind IN ('refund','legacy_refund')", [study.id])) {
    throw financeError(409, 'تم تسجيل استرداد لهذا الفحص بالفعل.');
  }
  await tx.run(`INSERT INTO finance_shifts(employee_id)
    SELECT ? WHERE NOT EXISTS (SELECT 1 FROM finance_shifts WHERE employee_id = ? AND closed_at IS NULL)`,
    [actorId, actorId]);
  const shift = await tx.get('SELECT id FROM finance_shifts WHERE employee_id = ? AND closed_at IS NULL', [actorId]);
  if (!shift) throw financeError(409, 'لا توجد وردية مفتوحة لتسجيل الاسترداد.');
  await tx.run(`INSERT INTO study_payments(study_id,collected_by,shift_id,amount,payment_method,kind)
    VALUES (?,?,?,?,?,'refund')`, [study.id, actorId, shift.id, -refund, paymentMethod]);
}

// Cancel/withdraw a study immediately. Requires manager PIN or admin role.
app.post('/api/studies/:id/cancel', requireAuth, requireStudyWorkflowRole('cancel', 'cancelled', 'reception', 'admin'), requireManagerPin, async (req, res) => {
  try {
    const id = parsePositiveId(req.params.id);
    if (!id) return res.status(400).json({ error: 'معرّف الفحص غير صالح.' });
    const reason = cleanText(req.body.reason, 500);
    if (!reason.trim()) return res.status(400).json({ error: 'سبب الإلغاء مطلوب.' });
    const refund_amount = financeMoney(req.body.refund_amount, 'مبلغ الاسترداد');
    const is_admin = req.user && req.user.role === 'admin';

    await db.withTransaction(async (tx) => {
      const existing = await tx.get(`SELECT * FROM studies WHERE id = ?`, [id]);
      if (!existing) { const e = new Error('الفحص غير موجود.'); e.status = 404; throw e; }
      const denied = checkStudyTransition(existing, req.user, 'cancel', 'cancelled');
      if (denied) throw denied;
      if (existing.status === 'cancelled' || refund_amount > existing.paid_amount) throw financeError(400, 'الفحص ملغى أو مبلغ الاسترداد يتجاوز المدفوع.');
      const old_values = { status: existing.status, refund_amount: existing.refund_amount };

      await tx.run(
        `UPDATE studies SET status = 'cancelled', cancel_reason = ?, cancelled_at = CURRENT_TIMESTAMP, refund_amount = ? WHERE id = ?`,
        [reason, refund_amount, id]
      );
      const refundMethod = req.body.refund_payment_method === undefined ? existing.payment_method : req.body.refund_payment_method;
      await recordCancellationRefund(tx, existing, refund_amount, req.user.id, refundMethod);
      if (existing.status !== 'cancelled') await logStudyTransition(tx, existing, req.user, 'cancelled', 'cancel');
      await db.createAuditLog({
        study_id: id, action_type: 'cancel', old_values: JSON.stringify(old_values),
        new_values: JSON.stringify({ status: 'cancelled', cancel_reason: reason, cancelled_at: new Date().toISOString(), refund_amount, refund_payment_method: refundMethod }),
        reason, changed_by: req.user.id, approved_by: is_admin ? null : req.user.id
      }, tx);
      return tx.get(`SELECT * FROM studies WHERE id = ?`, [id]);
    });

    const full = await db.get(
      `SELECT s.*, p.patient_code, p.full_name, p.age, p.gender, p.phone, p.referring_doctor,
              doc.full_name AS assigned_doctor_name, doc.username AS assigned_doctor_username
       FROM studies s INNER JOIN patients p ON p.id = s.patient_id
       LEFT JOIN users doc ON doc.id = s.assigned_doctor_id WHERE s.id = ?`, [id]);
    const enriched = attachStudyFolderMeta(full);
    broadcastEvent('study:updated', { study_id: enriched.id, status: enriched.status, accession_number: enriched.accession_number, full_name: enriched.full_name, modality: enriched.modality, study_name: enriched.study_name });
    if (refund_amount > 0) broadcastEvent('finance:updated', { kind: 'refund', study_id: id });
    res.json({ message: 'تم إلغاء الفحص بنجاح.', study: enriched });
  } catch (err) {
    await logRejectedTransition(req.user, err);
    console.error('POST /api/studies/:id/cancel error:', err);
    financeFail(res, err, 'تعذر إلغاء الفحص.');
  }
});

// Reschedule a study to another day. Payments remain unchanged.
app.post('/api/studies/:id/reschedule', requireAuth, requireStudyWorkflowRole('reschedule', 'rescheduled', 'reception', 'admin'), requireManagerPin, async (req, res) => {
  try {
    const id = parsePositiveId(req.params.id);
    if (!id) return res.status(400).json({ error: 'معرّف الفحص غير صالح.' });
    const scheduled_date = cleanText(req.body.scheduled_date, 30);
    if (!isValidDateString(scheduled_date)) return res.status(400).json({ error: 'تاريخ التأجيل غير صالح.' });
    const reason = cleanText(req.body.reason, 500) || 'تأجيل إلى يوم آخر';
    const is_admin = req.user && req.user.role === 'admin';

    await db.withTransaction(async (tx) => {
      const existing = await tx.get(`SELECT * FROM studies WHERE id = ?`, [id]);
      if (!existing) { const e = new Error('الفحص غير موجود.'); e.status = 404; throw e; }
      const denied = checkStudyTransition(existing, req.user, 'reschedule', 'rescheduled');
      if (denied) throw denied;
      if (existing.status === 'cancelled') throw financeError(400, 'لا يمكن تأجيل فحص ملغى.');
      const old_values = { status: existing.status, scheduled_date: existing.scheduled_date };

      await tx.run(`UPDATE studies SET status = 'rescheduled', scheduled_date = ? WHERE id = ?`, [scheduled_date, id]);
      if (existing.status !== 'rescheduled') await logStudyTransition(tx, existing, req.user, 'rescheduled', 'reschedule');
      await db.createAuditLog({
        study_id: id, action_type: 'reschedule', old_values: JSON.stringify(old_values),
        new_values: JSON.stringify({ status: 'rescheduled', scheduled_date }),
        reason, changed_by: req.user.id, approved_by: is_admin ? null : req.user.id
      }, tx);
      return tx.get(`SELECT * FROM studies WHERE id = ?`, [id]);
    });

    const full = await db.get(
      `SELECT s.*, p.patient_code, p.full_name, p.age, p.gender, p.phone, p.referring_doctor,
              doc.full_name AS assigned_doctor_name, doc.username AS assigned_doctor_username
       FROM studies s INNER JOIN patients p ON p.id = s.patient_id
       LEFT JOIN users doc ON doc.id = s.assigned_doctor_id WHERE s.id = ?`, [id]);
    const enriched = attachStudyFolderMeta(full);
    broadcastEvent('study:updated', { study_id: enriched.id, status: enriched.status, accession_number: enriched.accession_number, full_name: enriched.full_name, modality: enriched.modality, study_name: enriched.study_name });
    res.json({ message: 'تم تأجيل الفحص بنجاح.', study: enriched });
  } catch (err) {
    await logRejectedTransition(req.user, err);
    console.error('POST /api/studies/:id/reschedule error:', err);
    financeFail(res, err, 'تعذر تأجيل الفحص.');
  }
});

// ─── Manager approvals console (admin only) ──────────────────────────────────

app.get('/api/admin/approvals', requireRoles('admin'), async (req, res) => {
  try {
    const status = req.query.status ? cleanText(req.query.status, 30) : '';
    const rows = await db.listApprovalRequests({ status });
    res.json({ approvals: rows });
  } catch (err) {
    console.error('GET /api/admin/approvals error:', err);
    financeFail(res, err, 'تعذر تحميل طلبات الموافقة.');
  }
});

app.get('/api/admin/audit-logs', requireRoles('admin'), async (req, res) => {
  try {
    const study_id = req.query.study_id ? parsePositiveId(req.query.study_id) : null;
    const rows = await db.listAuditLogs({ study_id });
    res.json({ logs: rows });
  } catch (err) {
    console.error('GET /api/admin/audit-logs error:', err);
    financeFail(res, err, 'تعذر تحميل سجل المراقبة.');
  }
});

function enrichApproval(row) {
  if (!row) return row;
  try { row.payload = JSON.parse(row.payload_json || '{}'); } catch { row.payload = {}; }
  return row;
}

// Execute a pending request (edit / cancel / reschedule) after manager approval.
app.post('/api/admin/approvals/:id/approve', requireRoles('admin'), async (req, res) => {
  try {
    const id = parsePositiveId(req.params.id);
    if (!id) return res.status(400).json({ error: 'معرّف الطلب غير صالح.' });

    const reviewer = req.user;
    const request = await db.withTransaction(async (tx) => {
      const request = await tx.get('SELECT * FROM approval_requests WHERE id = ?', [id]);
      if (!request) throw financeError(404, 'الطلب غير موجود.');
      if (request.status !== 'pending') throw financeError(409, 'الطلب تم التعامل معه مسبقاً.');
      const payload = enrichApproval(request).payload || {};
      const study = await tx.get('SELECT * FROM studies WHERE id = ?', [request.study_id]);
      if (!study) throw financeError(404, 'الفحص غير موجود.');
      if (request.request_type === 'edit') {
        // Legacy queued financial requests without an observed balance cannot
        // safely be approved after later collections; require resubmission.
        if (Object.hasOwn(payload, 'paid_amount') && !Object.hasOwn(payload.preconditions || {}, 'paid_amount')) {
          throw financeError(409, 'طلب تعديل المدفوع قديم ولا يتضمن الرصيد الأصلي؛ أعد تقديمه بعد تحديث البيانات.');
        }
        // New requests carry original values so a delayed approval cannot undo
        // a newer financial or exam edit. Legacy requests have no preconditions.
        if (payload.preconditions && typeof payload.preconditions === 'object') {
          for (const field of ['modality', 'study_name', 'price', 'original_price', 'discount_amount', 'paid_amount', 'payment_method', 'technician_notes']) {
            if (Object.hasOwn(payload.preconditions, field) && payload.preconditions[field] !== study[field]) {
              throw financeError(409, 'تغيرت بيانات الفحص منذ إرسال الطلب؛ أعد تقديمه بعد تحديث البيانات.');
            }
          }
        }
        const fields = computeStudyFields(study, payload, true);
        const old_values = {
          modality: study.modality, study_name: study.study_name, price: study.price,
          original_price: study.original_price, discount_amount: study.discount_amount,
          paid_amount: study.paid_amount, remaining_amount: study.remaining_amount,
          payment_method: study.payment_method, technician_notes: study.technician_notes
        };
        // Patient fields (if included in the approved payload).
        let patientNew = null, patientBefore = null;
        const patientPayload = payload.patient || {};
        const patientOld = await tx.get(`SELECT * FROM patients WHERE id = ?`, [study.patient_id]);
        if (patientOld && Object.keys(patientPayload).length > 0) {
          const patientOldValues = {
            full_name: patientOld.full_name, age: patientOld.age, phone: patientOld.phone,
            gender: patientOld.gender, referring_doctor: patientOld.referring_doctor
          };
          patientBefore = patientOldValues;
          const patientNewValues = { ...patientOldValues };
          if (patientPayload.full_name !== undefined) {
            patientNewValues.full_name = cleanText(patientPayload.full_name, 150);
            if (!patientNewValues.full_name) throw financeError(400, 'اسم المريض مطلوب.');
          }
          if (patientPayload.age !== undefined) {
            if (patientPayload.age === '' || patientPayload.age === null) patientNewValues.age = null;
            else {
              const age = Number(patientPayload.age);
              if (!Number.isInteger(age) || age < 0 || age > 150) throw financeError(400, 'السن غير صالح.');
              patientNewValues.age = age;
            }
          }
          if (patientPayload.phone !== undefined) patientNewValues.phone = cleanText(patientPayload.phone, 40);
          if (patientPayload.gender !== undefined) patientNewValues.gender = patientPayload.gender === 'أنثى' ? 'أنثى' : 'ذكر';
          if (patientPayload.referring_doctor !== undefined) patientNewValues.referring_doctor = cleanText(patientPayload.referring_doctor, 120);
          patientNew = patientNewValues;
          if (JSON.stringify(patientOldValues) !== JSON.stringify(patientNewValues)) {
            await tx.run(
              `UPDATE patients SET full_name = ?, age = ?, phone = ?, gender = ?, referring_doctor = ? WHERE id = ?`,
              [patientNewValues.full_name, patientNewValues.age, patientNewValues.phone, patientNewValues.gender, patientNewValues.referring_doctor, study.patient_id]
            );
          }
        }
        await tx.run(
          `UPDATE studies
           SET modality = ?, study_name = ?, price = ?, total_amount = ?, original_price = ?, discount_amount = ?, paid_amount = ?, remaining_amount = ?,
               payment_method = ?, technician_notes = ?, collected_by = ?
           WHERE id = ?`,
          [fields.modality, fields.study_name, fields.price, fields.price, fields.original_price, fields.discount_amount, fields.paid_amount, fields.remaining_amount,
            fields.payment_method, fields.technician_notes,
            fields.paymentChanged ? reviewer.id : study.collected_by, request.study_id]
        );
        const requester = await tx.get('SELECT role FROM users WHERE id = ?', [request.requested_by]);
        await logStudyEdit(tx, { studyId: request.study_id, oldValues: { ...old_values, patient: patientBefore },
          newValues: { modality: fields.modality, study_name: fields.study_name, price: fields.price,
            original_price: fields.original_price, discount_amount: fields.discount_amount,
            paid_amount: fields.paid_amount, remaining_amount: fields.remaining_amount,
            payment_method: fields.payment_method, technician_notes: fields.technician_notes, patient: patientNew },
          reason: request.reason, actorId: request.requested_by, actorRole: requester?.role || null,
          authorization: { method: 'admin_approval', manager_id: reviewer.id } });
      } else if (request.request_type === 'cancel') {
        const denied = checkStudyTransition(study, reviewer, 'cancel', 'cancelled');
        if (denied) throw denied;
        const refundAmount = financeMoney(payload.refund_amount, 'مبلغ الاسترداد');
        if (refundAmount > study.paid_amount) throw financeError(400, 'مبلغ الاسترداد يتجاوز المدفوع.');
        const old_values = { status: study.status, refund_amount: study.refund_amount };
        await tx.run(
          `UPDATE studies SET status = 'cancelled', cancel_reason = ?, cancelled_at = CURRENT_TIMESTAMP, refund_amount = ? WHERE id = ?`,
          [request.reason, refundAmount, request.study_id]
        );
        const refundMethod = payload.refund_payment_method === undefined ? study.payment_method : payload.refund_payment_method;
        await recordCancellationRefund(tx, study, refundAmount, reviewer.id, refundMethod);
        if (study.status !== 'cancelled') await logStudyTransition(tx, study, reviewer, 'cancelled', 'cancel');
        await db.createAuditLog({
          study_id: request.study_id, action_type: 'cancel', old_values: JSON.stringify(old_values),
          new_values: JSON.stringify({ status: 'cancelled', cancel_reason: request.reason, refund_amount: refundAmount, refund_payment_method: refundMethod }),
          reason: request.reason, changed_by: request.requested_by, approved_by: reviewer.id
        }, tx);
      } else if (request.request_type === 'reschedule') {
        const denied = checkStudyTransition(study, reviewer, 'reschedule', 'rescheduled');
        if (denied) throw denied;
        if (study.status === 'cancelled' || !isValidDateString(payload.scheduled_date)) throw financeError(400, 'لا يمكن تأجيل فحص ملغى أو تحديد تاريخ غير صالح.');
        const old_values = { status: study.status, scheduled_date: study.scheduled_date };
        await tx.run(`UPDATE studies SET status = 'rescheduled', scheduled_date = ? WHERE id = ?`,
          [payload.scheduled_date, request.study_id]);
        if (study.status !== 'rescheduled') await logStudyTransition(tx, study, reviewer, 'rescheduled', 'reschedule');
        await db.createAuditLog({
          study_id: request.study_id, action_type: 'reschedule', old_values: JSON.stringify(old_values),
          new_values: JSON.stringify({ status: 'rescheduled', scheduled_date: payload.scheduled_date }),
          reason: request.reason, changed_by: request.requested_by, approved_by: reviewer.id
        }, tx);
      }
      await db.updateApprovalStatus(id, 'approved', reviewer.id, tx);
      return request;
    });

    const updated = await db.get(
      `SELECT s.*, p.patient_code, p.full_name, p.age, p.gender, p.phone, p.referring_doctor,
              doc.full_name AS assigned_doctor_name, doc.username AS assigned_doctor_username
       FROM studies s INNER JOIN patients p ON p.id = s.patient_id
       LEFT JOIN users doc ON doc.id = s.assigned_doctor_id WHERE s.id = ?`, [request.study_id]);
    const enriched = attachStudyFolderMeta(updated);
    broadcastEvent('study:updated', { study_id: enriched.id, status: enriched.status, accession_number: enriched.accession_number, full_name: enriched.full_name, modality: enriched.modality, study_name: enriched.study_name });
    if (request.request_type === 'cancel' && updated.refund_amount > 0) {
      broadcastEvent('finance:updated', { kind: 'refund', study_id: request.study_id });
    }
    broadcastEvent('approval:resolved', { approval_id: id, study_id: request.study_id, status: 'approved' });
    res.json({ message: 'تمت الموافقة وتنفيذ الطلب بنجاح.', study: enriched });
  } catch (err) {
    await logRejectedTransition(req.user, err);
    console.error('POST /api/admin/approvals/:id/approve error:', err);
    financeFail(res, err, 'تعذر تنفيذ طلب الموافقة.');
  }
});

app.post('/api/admin/approvals/:id/reject', requireRoles('admin'), async (req, res) => {
  try {
    const id = parsePositiveId(req.params.id);
    if (!id) return res.status(400).json({ error: 'معرّف الطلب غير صالح.' });

    const request = await db.withTransaction(async (tx) => {
      const row = await tx.get('SELECT * FROM approval_requests WHERE id = ?', [id]);
      if (!row) throw financeError(404, 'الطلب غير موجود.');
      if (row.status !== 'pending') throw financeError(409, 'الطلب تم التعامل معه مسبقاً.');
      await db.updateApprovalStatus(id, 'rejected', req.user.id, tx);
      return row;
    });
    broadcastEvent('approval:resolved', { approval_id: id, study_id: request.study_id, status: 'rejected' });
    res.json({ message: 'تم رفض الطلب.' });
  } catch (err) {
    console.error('POST /api/admin/approvals/:id/reject error:', err);
    financeFail(res, err, 'تعذر رفض الطلب.');
  }
});

// Set/change the manager PIN (admin only).
// Record who changed the shared PIN and when (never the PIN or its hash).
async function auditManagerPinChange(user, source) {
  try {
    await db.createAuditLog({ study_id: null, action_type: 'edit', old_values: '{}',
      new_values: JSON.stringify({ manager_pin: 'changed', source, actor_role: user.role }),
      reason: 'manager_pin_changed', changed_by: user.id });
  } catch (err) {
    console.error('Failed to audit manager PIN change:', err);
  }
}

app.put('/api/admin/manager-pin', requireRoles('admin'), async (req, res) => {
  try {
    const pin = cleanText(req.body.manager_pin, 120);
    if (pin.length < 4) {
      return res.status(400).json({ error: 'رمز المدير يجب أن يتكون من 4 أحرف أو أكثر.' });
    }
    await db.setManagerPin(pin);
    await auditManagerPinChange(req.user, 'admin_manager_pin_endpoint');
    broadcastEvent('settings:updated', await db.getCenterSettings());
    res.json({ message: 'تم تعيين رمز المدير بنجاح.' });
  } catch (err) {
    console.error('PUT /api/admin/manager-pin error:', err);
    financeFail(res, err, 'تعذر تعيين رمز المدير.');
  }
});

// ─── Unified Patient Study Folder: Images CRUD & ZIP Archive ────────────────

async function resolveStudyMiddleware(req, res, next) {
  try {
    const id = parsePositiveId(req.params.id);
    if (!id) return res.status(400).json({ error: 'معرّف الفحص غير صالح.' });

    const study = await db.get(
      `SELECT s.*, p.patient_code, p.full_name, p.age, p.gender, p.phone, p.referring_doctor,
              doc.full_name AS assigned_doctor_name, doc.username AS assigned_doctor_username
       FROM studies s
       INNER JOIN patients p ON p.id = s.patient_id
       LEFT JOIN users doc ON doc.id = s.assigned_doctor_id
       WHERE s.id = ?`,
      [id]
    );
    if (!study) return res.status(404).json({ error: 'الفحص غير موجود.' });
    const scope = await studyProviderScope(req.user);
    if (!providerScopeAllows(scope, study)) {
      return res.status(403).json({ error: 'هذه الحالة مسندة لطبيب/أخصائي آخر.', code: 'PROVIDER_PRIVACY_LOCKED' });
    }

    // Reads must not create empty folders for every study that is merely viewed.
    const readOnly = req.method === 'GET' || req.method === 'HEAD';
    const dirInfo = readOnly ? getStudyUploadDir(study.patient_id, study.id) : ensureStudyUploadDir(study.patient_id, study.id);
    if (!dirInfo) return res.status(400).json({ error: 'تعذر تجهيز مجلد المريض.' });

    req.studyRecord = study;
    req.studyDirInfo = dirInfo;
    next();
  } catch (err) {
    console.error('resolveStudyMiddleware error:', err);
    res.status(500).json({ error: 'حدث خطأ أثناء الوصول لمجلد الفحص.' });
  }
}

function requireEditableMedia(req, res, next) {
  if (['completed', 'cancelled'].includes(req.studyRecord.status) || req.studyRecord.signed_at) {
    return res.status(409).json({ error: 'مرفقات الفحص المعتمد أو الملغى مقفلة.' });
  }
  return next();
}

app.get('/api/studies/:id/images', requireAuth, resolveStudyMiddleware, (req, res) => {
  const images = listStudyImages(req.studyRecord);
  const documents = listStudyDocuments(req.studyRecord);
  const imagesPurged = Boolean(Number(req.studyRecord.images_purged));
  res.json({
    study_id: req.studyRecord.id,
    patient_id: req.studyRecord.patient_id,
    folder_path: req.studyDirInfo.relativePath,
    image_count: images.length,
    document_count: documents.length,
    images_purged: imagesPurged,
    images_purged_at: req.studyRecord.images_purged_at || null,
    images_purged_notice_ar: imagesPurged
      ? 'ملف المريض والتقرير الطبي مكتملان، وتمت أرشفة الصور الخام تلقائياً لتوفير المساحة'
      : null,
    images,
    documents
  });
});

app.post(
  '/api/studies/:id/images',
  requireAuth,
  studyMutationLock,
  resolveStudyMiddleware,
  requireEditableMedia,
  (req, res, next) => {
    uploadStudyImages.array('images', 30)(req, res, (err) => {
      if (err) {
        return res.status(400).json({ error: err.message || 'فشل رفع الصور. تأكد من الصيغة والحجم.' });
      }
      next();
    });
  },
  async (req, res) => {
    const incomingFiles = req.files || [];
    if (incomingFiles.length === 0) {
      return res.status(400).json({ error: 'لم يتم اختيار أي صور أو ملفات PDF للرفع.' });
    }

    const savedResults = [];
    let totalOriginalBytes = 0;
    let totalCompressedBytes = 0;
    let savedImageCount = 0;
    let savedPdfCount = 0;
    let totalStoredBytes = 0;

    try {
      for (const file of incomingFiles) {
        if (isPdfUpload(file)) {
          const result = savePdfDocument(file, req.studyDirInfo.fullPath);
          savedResults.push(result);
          savedPdfCount += 1;
          totalOriginalBytes += result.original_bytes;
          totalCompressedBytes += result.compressed_bytes;
          totalStoredBytes += result.stored_bytes;
          continue;
        }
        const result = await saveStudyImage(file, req.studyDirInfo.fullPath);
        savedResults.push(result);
        savedImageCount += 1;
        totalStoredBytes += result.stored_bytes;
        totalOriginalBytes += result.original_bytes;
        totalCompressedBytes += result.compressed_bytes;
      }
    } catch (err) {
      console.error('Attachment processing error:', err);
      // Clean up any files written before failure
      for (const item of savedResults) {
        const cleanupPath = item.image_directory || path.resolve(req.studyDirInfo.fullPath, item.filename);
        if (cleanupPath.startsWith(req.studyDirInfo.fullPath + path.sep)) {
          try { fs.rmSync(cleanupPath, { recursive: true, force: true }); } catch (cleanupError) {
            console.warn('Attachment rollback cleanup failed:', cleanupError.message);
          }
        }
      }
      const pdfError = err && typeof err.message === 'string' && err.message.includes('PDF');
      return res.status(400).json({
        error: pdfError ? err.message : 'تعذر معالجة أحد الملفات المرفوعة. تأكد أن الصور أو ملفات PDF صالحة وغير تالفة.'
      });
    }

    const images = listStudyImages(req.studyRecord);
    const documents = listStudyDocuments(req.studyRecord);
    broadcastEvent('study:images_updated', {
      study_id: req.studyRecord.id,
      accession_number: req.studyRecord.accession_number,
      full_name: req.studyRecord.full_name,
      image_count: images.length,
      document_count: documents.length,
      added_count: savedResults.length,
      format: 'webp',
      action: 'upload'
    });

    const messageParts = [];
    if (savedImageCount) {
      messageParts.push(`${savedImageCount} صورة أصلية مع نسخة معاينة WebP`);
    }
    if (savedPdfCount) {
      messageParts.push(`${savedPdfCount} ملف PDF`);
    }

    res.status(201).json({
      message: `تم رفع ${messageParts.join(' و ')} بنجاح.`,
      folder_path: req.studyDirInfo.relativePath,
      added_count: savedResults.length,
      added_image_count: savedImageCount,
      added_document_count: savedPdfCount,
      format: 'webp',
      original_bytes: totalOriginalBytes,
      compressed_bytes: totalCompressedBytes,
      saved_percent: null,
      stored_bytes: totalStoredBytes,
      uploaded: savedResults.map((r) => r.filename),
      image_count: images.length,
      document_count: documents.length,
      images,
      documents
    });
  }
);

app.get(['/api/studies/:id/images/:filename', '/api/studies/:id/document-content'], requireAuth, resolveStudyMiddleware, (req, res) => {
  const raw = req.params.filename === undefined;
  const rawName = raw ? req.query.file : req.params.filename;
  if (typeof rawName !== 'string' || !rawName || path.basename(rawName) !== rawName) {
    return res.status(400).json({ error: 'اسم الملف غير صالح.' });
  }
  const ext = path.extname(rawName).toLowerCase();
  const isDocument = ALLOWED_DOCUMENT_EXTS.has(ext);
  if (!ALLOWED_IMAGE_EXTS.has(ext) && !isDocument) {
    return res.status(400).json({ error: 'نوع الملف غير مسموح به.' });
  }
  const quality = req.query.quality;
  if (quality !== undefined && quality !== 'original' && quality !== 'display') {
    return res.status(400).json({ error: 'جودة الصورة غير صالحة.' });
  }
  if (isDocument && quality !== undefined) return res.status(400).json({ error: 'خيار الجودة متاح للصور فقط.' });
  const files = !isDocument ? getStudyImageFiles(req.studyDirInfo.fullPath, rawName) : null;
  let targetPath = files ? (quality === 'original' ? files.originalPath : files.displayPath)
    : path.resolve(req.studyDirInfo.fullPath, rawName);
  // Never present a legacy compressed image as a recoverable original.
  if (!isDocument && quality === 'original' && !files) {
    return res.status(404).json({ error: 'الصورة الأصلية غير متوفرة لهذه الصورة القديمة.', code: 'ORIGINAL_UNAVAILABLE' });
  }
  if (!targetPath || !targetPath.startsWith(req.studyDirInfo.fullPath + path.sep) || !fs.existsSync(targetPath)) {
    return res.status(404).json({ error: quality === 'original' ? 'الصورة الأصلية غير متوفرة.' : (isDocument ? 'الملف غير موجود.' : 'الصورة غير موجودة.') });
  }
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, no-store');
  if (!isDocument && quality === 'original') {
    res.attachment(files.originalName);
    res.type(path.extname(files.originalFile));
    return res.sendFile(targetPath);
  }
  if (raw && isDocument) {
    // Serve bytes for PDF.js without invoking the browser's inline PDF viewer.
    res.setHeader('Content-Type', 'application/octet-stream');
  } else if (isDocument) {
    // Open inline in the browser's built-in PDF viewer (new tab) instead of forcing a download.
    const asciiName = rawName.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${asciiName}"`);
  }
  res.sendFile(targetPath);
});

async function deleteAuditedAttachment(req, targetPath, studyId, metadata) {
  const tombstone = path.join(path.dirname(targetPath), `.deleted-${crypto.randomUUID()}`);
  let staged = false, audited = false;
  try {
    fs.renameSync(targetPath, tombstone); staged = true;
    await db.withTransaction(async tx => {
      await db.createAuditLog({ study_id: studyId, action_type: 'delete', old_values: JSON.stringify(metadata),
        new_values: JSON.stringify({ actor_role: req.user.role, authorization: req.managerAuthorization }),
        reason: 'attachment_deleted', changed_by: req.user.id, approved_by: req.managerAuthorization.manager_id }, tx);
    });
    audited = true;
    try { fs.rmSync(tombstone, { recursive: true, force: true }); }
    catch (cleanupError) { console.error('Attachment tombstone cleanup failed:', cleanupError); }
  } catch (error) {
    if (staged && !audited) {
      try { fs.renameSync(tombstone, targetPath); }
      catch (recoveryError) { console.error('Attachment recovery failed:', recoveryError); }
    }
    throw error;
  }
}

app.delete('/api/studies/:id/images/:filename', requireAuth, requireManagerPin, studyMutationLock, resolveStudyMiddleware, requireEditableMedia, async (req, res) => {
  const rawName = req.params.filename || '';
  if (!rawName || path.basename(rawName) !== rawName) {
    return res.status(400).json({ error: 'اسم الملف غير صالح.' });
  }
  const deleteExt = path.extname(rawName).toLowerCase();
  if (!ALLOWED_IMAGE_EXTS.has(deleteExt) && !ALLOWED_DOCUMENT_EXTS.has(deleteExt)) {
    return res.status(400).json({ error: 'نوع الملف غير مسموح به.' });
  }
  const files = ALLOWED_IMAGE_EXTS.has(deleteExt) ? getStudyImageFiles(req.studyDirInfo.fullPath, rawName) : null;
  const targetPath = files ? files.directory : path.resolve(req.studyDirInfo.fullPath, rawName);
  if (!targetPath.startsWith(req.studyDirInfo.fullPath + path.sep)) {
    return res.status(403).json({ error: 'وصول غير مصرح به.' });
  }
  if (!fs.existsSync(targetPath)) {
    return res.status(404).json({ error: 'الصورة غير موجودة.' });
  }

  try {
    await deleteAuditedAttachment(req, targetPath, req.studyRecord.id, {
      attachment: rawName, type: ALLOWED_IMAGE_EXTS.has(deleteExt) ? 'image' : 'pdf'
    });
    const images = listStudyImages(req.studyRecord);
    const documents = listStudyDocuments(req.studyRecord);
    broadcastEvent('study:images_updated', {
      study_id: req.studyRecord.id,
      accession_number: req.studyRecord.accession_number,
      full_name: req.studyRecord.full_name,
      image_count: images.length,
      document_count: documents.length,
      action: 'delete'
    });
    res.json({
      message: ALLOWED_DOCUMENT_EXTS.has(deleteExt) ? 'تم حذف ملف PDF من مجلد المريض.' : 'تم حذف الصورة من مجلد المريض.',
      image_count: images.length,
      document_count: documents.length,
      images,
      documents
    });
  } catch (err) {
    console.error('DELETE image error:', err);
    res.status(500).json({ error: 'تعذر حذف المرفق أو تسجيله.' });
  }
});

app.put('/api/studies/:id/approved-pdf', requireAuth, (_req, res) => {
  res.status(403).json({ error: 'الملف المعتمد ينشئه الخادم عند توقيع التقرير فقط.' });
});

async function assertUnpaidDeliveryAllowed(study, user, preloadedToggles = null) {
  if (!user || user.role === 'admin' || user.role === 'doctor') return;
  const toggles = preloadedToggles || await getEffectiveFeatureToggles();
  if (!toggles.block_unpaid_delivery) return;
  const remaining = Number(study && study.remaining_amount) || 0;
  if (remaining > 0 && study.debtor_type !== 'entity') {
    const err = financeError(403, `لا يمكن تسليم التقرير / النتيجة قبل سداد المديونية المتبقية (${remaining} ج.م).`);
    err.code = 'UNPAID_DELIVERY_BLOCKED';
    throw err;
  }
}

app.get('/api/studies/:id/approved-pdf', requireAuth, resolveStudyMiddleware, async (req, res) => {
  try {
    // Delivering the approved document out of the system is the "print
    // authorized documents" capability; it is gated server-side, never by a
    // hidden button. Refusals are audited with the patient they belong to.
    const perms = await requireRecordPermissionInline(req, res, 'print_documents');
    if (!perms) {
      await auditRecordAccess(req, req.studyRecord.patient_id, {
        studyId: req.studyRecord.id,
        action: 'document_print_denied',
        entityType: 'study',
        entityId: req.studyRecord.id,
        permission: 'print_documents'
      });
        // Respond only AFTER the refusal is recorded, so the audit
        // row exists by the time the caller sees the 403.
        return denyRecordPermissionInline(req, res, 'print_documents');
    }
    const study = req.studyRecord;
    await assertUnpaidDeliveryAllowed(study, req.user);
    const file = getApprovedPdfPath(study);
    if (!file || req.query.v !== study.approved_pdf_revision || !fs.existsSync(file)) {
      return res.status(404).json({ error: 'ملف هذا الاعتماد غير متاح.' });
    }
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'application/octet-stream');
    res.sendFile(file);
  } catch (err) {
    if (err && err.code) return res.status(err.status || 403).json({ error: err.message, code: err.code });
    financeFail(res, err, 'تعذر تحميل الملف المعتمد.');
  }
});

// ─── Comprehensive unified PDF (report + exam images + attached PDFs) ─────────
// Saved by the doctor's workstation after "اعتماد / طباعة الملف الشامل" and used
// as the single ready-to-print / ready-to-send file for reception & WhatsApp.
app.post('/api/studies/:id/comprehensive-pdf', requireAuth, (_req, res) => {
  res.status(403).json({ error: 'الملف المعتمد مقفل ولا يقبل الرفع المباشر.' });
});

app.get('/api/studies/:id/comprehensive-pdf', requireAuth, resolveStudyMiddleware, async (req, res) => {
  try {
    const perms = await requireRecordPermissionInline(req, res, 'print_documents');
    if (!perms) {
      await auditRecordAccess(req, req.studyRecord.patient_id, {
        studyId: req.studyRecord.id,
        action: 'document_print_denied',
        entityType: 'study',
        entityId: req.studyRecord.id,
        permission: 'print_documents'
      });
        // Respond only AFTER the refusal is recorded, so the audit
        // row exists by the time the caller sees the 403.
        return denyRecordPermissionInline(req, res, 'print_documents');
    }
    const study = req.studyRecord;
    await assertUnpaidDeliveryAllowed(study, req.user);
    const file = getComprehensivePdfPath(study);
    if (!file || !fs.existsSync(file)) {
      return res.status(404).json({ error: 'الملف الموحّد غير متاح بعد.' });
    }
    const safeCode = String(study.patient_code || study.patient_id || 'patient').replace(/[^a-zA-Z0-9_-]/g, '_');
    const safeAcc = String(study.accession_number || study.id).replace(/[^a-zA-Z0-9_-]/g, '_');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="Report_${safeCode}_${safeAcc}.pdf"`);
    res.sendFile(file);
  } catch (err) {
    if (err && err.code) return res.status(err.status || 403).json({ error: err.message, code: err.code });
    financeFail(res, err, 'تعذر تحميل الملف الموحّد.');
  }
});

// ─── Save a client-generated compiled PDF into the patient archive folder ────
app.post(
  '/api/studies/:id/save-compiled',
  requireAuth,
  resolveStudyMiddleware,
  express.raw({ type: 'application/pdf', limit: '50mb' }),
  async (req, res) => {
    try {
      const study = req.studyRecord;
      const buffer = Buffer.isBuffer(req.body) ? req.body : null;
      if (!buffer || buffer.length < 8 || buffer.subarray(0, 5).toString('latin1') !== '%PDF-') {
        return res.status(400).json({ error: 'الملف المرسل ليس ملف PDF صالحاً.' });
      }
      const info = ensurePatientArchiveDir(study.patient_id);
      if (!info) return res.status(400).json({ error: 'معرّف المريض غير صالح.' });

      let rawName = String(req.query.filename || req.headers['x-filename'] || 'case_archive.pdf');
      const stem = path.basename(rawName, path.extname(rawName))
        .replace(/[^a-zA-Z0-9_-]/g, '_')
        .replace(/_+/g, '_')
        .slice(0, 60) || 'case_archive';
      const unique = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
      const filename = `${unique}-${stem}.pdf`;
      const destPath = path.resolve(info.fullPath, filename);
      if (!destPath.startsWith(info.fullPath + path.sep)) {
        return res.status(403).json({ error: 'مسار حفظ الملف غير آمن.' });
      }
      fs.writeFileSync(destPath, buffer, { flag: 'wx' });

      const archives = listPatientArchives(study.patient_id);
      const archive = archives.find((a) => a.filename === filename) || {
        filename,
        display_name: filename,
        url: `/api/patients/${study.patient_id}/archives/${encodeURIComponent(filename)}`,
        size: buffer.length,
        type: 'pdf',
        mime: 'application/pdf',
        uploaded_at: new Date().toISOString()
      };
      broadcastEvent('patient:archive_updated', {
        patient_id: study.patient_id,
        study_id: study.id,
        full_name: study.full_name,
        filename,
        action: 'save'
      });
      res.json({
        message: 'تم حفظ الملف المجمّع في أرشيف المريض.',
        filename,
        archive,
        archives
      });
    } catch (err) {
      console.error('POST /api/studies/:id/save-compiled error:', err);
      res.status(500).json({ error: 'تعذر حفظ الملف في أرشيف المريض.' });
    }
  }
);

// ─── Patient Archive: list / serve / delete compiled & merged PDFs ──────────
app.get('/api/patients/:id/archives', requireAuth, async (req, res) => {
  try {
    const patientId = parsePositiveId(req.params.id);
    if (!patientId) return res.status(400).json({ error: 'معرّف المريض غير صالح.' });
    res.json({ archives: listPatientArchives(patientId) });
  } catch (err) {
    console.error('GET /api/patients/:id/archives error:', err);
    res.status(500).json({ error: 'تعذر تحميل أرشيف المريض.' });
  }
});

app.get(['/api/patients/:id/archives/:filename', '/api/patients/:id/archive-content'], requireAuth, async (req, res) => {
  try {
    const patientId = parsePositiveId(req.params.id);
    const raw = req.params.filename === undefined;
    const rawName = raw ? req.query.file : req.params.filename;
    if (typeof rawName !== 'string' || !rawName || path.basename(rawName) !== rawName || path.extname(rawName).toLowerCase() !== '.pdf') {
      return res.status(400).json({ error: 'اسم الملف غير صالح.' });
    }
    const info = getPatientArchiveDir(patientId);
    if (!info) return res.status(400).json({ error: 'معرّف المريض غير صالح.' });
    const targetPath = path.resolve(info.fullPath, rawName);
    if (!targetPath.startsWith(info.fullPath + path.sep)) {
      return res.status(403).json({ error: 'وصول غير مصرح به.' });
    }
    if (!fs.existsSync(targetPath)) return res.status(404).json({ error: 'الملف غير موجود.' });
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Content-Type', raw ? 'application/octet-stream' : 'application/pdf');
    if (!raw) res.setHeader('Content-Disposition', `inline; filename="${rawName.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '')}"`);
    res.sendFile(targetPath);
  } catch (err) {
    console.error('GET patient archive error:', err);
    res.status(500).json({ error: 'تعذر تحميل الملف.' });
  }
});

app.delete('/api/patients/:id/archives/:filename', requireAuth, requireManagerPin, async (req, res) => {
  try {
    const patientId = parsePositiveId(req.params.id);
    const rawName = req.params.filename || '';
    if (!rawName || path.basename(rawName) !== rawName || path.extname(rawName).toLowerCase() !== '.pdf') {
      return res.status(400).json({ error: 'اسم الملف غير صالح.' });
    }
    const info = getPatientArchiveDir(patientId);
    if (!info) return res.status(400).json({ error: 'معرّف المريض غير صالح.' });
    const targetPath = path.resolve(info.fullPath, rawName);
    if (!targetPath.startsWith(info.fullPath + path.sep)) {
      return res.status(403).json({ error: 'وصول غير مصرح به.' });
    }
    if (!fs.existsSync(targetPath)) return res.status(404).json({ error: 'الملف غير موجود.' });
    await deleteAuditedAttachment(req, targetPath, null, {patient_id: patientId, attachment: rawName, type:'patient_archive_pdf'});
    broadcastEvent('patient:archive_updated', {
      patient_id: patientId,
      filename: rawName,
      action: 'delete'
    });
    res.json({
      message: 'تم حذف الملف من أرشيف المريض.',
      archives: listPatientArchives(patientId)
    });
  } catch (err) {
    console.error('DELETE patient archive error:', err);
    res.status(500).json({ error: 'تعذر حذف الملف.' });
  }
});

app.get('/api/studies/:id/download-zip', requireAuth, resolveStudyMiddleware, async (req, res) => {
  try {
    const study = req.studyRecord;
    const centerSettings = await db.getCenterSettings();
    const images = listStudyImages(study);
    const safeAcc = (study.accession_number || `study_${study.id}`).replace(/[^a-zA-Z0-9_-]/g, '_');
    const safePatCode = (study.patient_code || `patient_${study.patient_id}`).replace(/[^a-zA-Z0-9_-]/g, '_');
    const zipFilename = `${safePatCode}_${safeAcc}.zip`;

    const archive = typeof archiver === 'function'
      ? archiver('zip', { zlib: { level: 6 } })
      : new archiver.ZipArchive({ zlib: { level: 6 } });

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${zipFilename}"`);

    archive.on('error', (err) => {
      console.error('ZIP archive error:', err);
      if (!res.headersSent) {
        res.status(500).json({ error: 'حدث خطأ أثناء ضغط ملفات المريض.' });
      } else {
        res.end();
      }
    });

    archive.pipe(res);

    // 1. Add all patient study images inside images/
    const imageFilenames = [];
    for (const img of images) {
      const files = getStudyImageFiles(req.studyDirInfo.fullPath, img.filename);
      const absPath = files ? files.displayPath : path.resolve(req.studyDirInfo.fullPath, img.filename);
      if (absPath && absPath.startsWith(req.studyDirInfo.fullPath + path.sep) && fs.existsSync(absPath)) {
        archive.file(absPath, { name: `images/${img.filename}` });
        imageFilenames.push(img.filename);
      }
      if (files?.originalPath && fs.existsSync(files.originalPath)) {
        archive.file(files.originalPath, { name: `originals/${files.id}-${files.originalFile}` });
      }
    }

    // 1b. Add PDF attachments inside attachments/
    for (const doc of listStudyDocuments(study)) {
      const absPath = path.resolve(req.studyDirInfo.fullPath, doc.filename);
      if (absPath.startsWith(req.studyDirInfo.fullPath + path.sep) && fs.existsSync(absPath)) {
        archive.file(absPath, { name: `attachments/${doc.filename}` });
      }
    }

    // 1c. Add the server-generated Final PDF (Single Source of Truth) when approved
    const finalPdfPath = getComprehensivePdfPath(study);
    if (finalPdfPath && fs.existsSync(finalPdfPath)) {
      archive.file(finalPdfPath, { name: `Final_Report_${safeAcc}.pdf` });
    }

    // 2. Add standalone print-ready HTML medical report (with image gallery links)
    const reportHtml = buildStandaloneReportHtml(study, imageFilenames, centerSettings);
    archive.append(reportHtml, { name: `Medical_Report_${safeAcc}.html` });

    // 3. Add plain-text medical report summary
    const plainReport = [
      `${centerSettings.center_name_en || 'RADIOLOGY CENTER'} — MEDICAL REPORT`,
      '============================================================',
      `Patient Name     : ${study.full_name}`,
      `Patient ID       : ${study.patient_code}`,
      `Age / Gender     : ${study.age ?? '-'} / ${study.gender || '-'}`,
      `Phone            : ${study.phone || '-'}`,
      `Referring Doctor : ${study.referring_doctor || '-'}`,
      `Accession No.    : ${study.accession_number}`,
      `Modality         : ${study.modality}`,
      `Examination      : ${study.study_name}`,
      `Status           : ${study.status}`,
      `Date             : ${study.created_at}`,
      `Attached Images  : ${imageFilenames.length}`,
      '============================================================',
      '',
      stripHtmlToPlainText(study.report_text)
    ].join('\r\n');
    archive.append(plainReport, { name: `Medical_Report_${safeAcc}.txt` });

    // 4. Add structured study metadata JSON
    archive.append(
      JSON.stringify(
        {
          patient_code: study.patient_code,
          full_name: study.full_name,
          age: study.age,
          gender: study.gender,
          phone: study.phone,
          referring_doctor: study.referring_doctor,
          accession_number: study.accession_number,
          modality: study.modality,
          study_name: study.study_name,
          status: study.status,
          created_at: study.created_at,
          images: imageFilenames,
          image_attachments: images.map(img => ({ filename: img.filename, legacy: img.legacy,
            display: img.display_available === false ? null : `images/${img.filename}`,
            original: img.original_available ? `originals/${STUDY_IMAGE_NAME_RE.exec(img.filename)[1]}-original${path.extname(img.original_path)}` : null,
            original_name: img.original_name || null }))
        },
        null,
        2
      ),
      { name: 'Study_Info.json' }
    );

    archive.finalize();
  } catch (err) {
    console.error('GET /api/studies/:id/download-zip error:', err);
    if (!res.headersSent) {
      res.status(500).json({ error: 'تعذر إنشاء الملف المضغوط للمريض.' });
    }
  }
});

// ─── Referring (Treating) Doctor WhatsApp Contacts ───────────────────────────

function normalizeContactPhone(raw) {
  const cleaned = String(raw || '').replace(/[^\d+]/g, '').slice(0, 20);
  const digits = cleaned.replace(/\D/g, '');
  if (digits.length < 8 || digits.length > 15) return null;
  return cleaned;
}

app.get('/api/referring-doctor-contacts', requireRoles('reception', 'admin'), async (req, res) => {
  try {
    const name = cleanText(req.query.name, 160);
    if (name) {
      const row = await db.get(
        `SELECT doctor_name, whatsapp_phone, updated_at FROM referring_doctor_contacts WHERE doctor_name = ? COLLATE NOCASE`,
        [name]
      );
      return res.json(row || { doctor_name: name, whatsapp_phone: '' });
    }
    const rows = await db.all(
      `SELECT doctor_name, whatsapp_phone, updated_at FROM referring_doctor_contacts ORDER BY doctor_name COLLATE NOCASE ASC LIMIT 500`
    );
    res.json(rows);
  } catch (err) {
    console.error('GET /api/referring-doctor-contacts error:', err);
    res.status(500).json({ error: 'تعذر تحميل أرقام الأطباء المعالجين.' });
  }
});

app.put('/api/referring-doctor-contacts', requireRoles('reception', 'admin'), async (req, res) => {
  try {
    const doctorName = cleanText(req.body && req.body.doctor_name, 160);
    const phone = normalizeContactPhone(req.body && req.body.whatsapp_phone);
    if (!doctorName) return res.status(400).json({ error: 'اسم الطبيب المعالج مطلوب.' });
    if (!phone) return res.status(400).json({ error: 'رقم واتساب الطبيب غير صالح (8 إلى 15 رقماً).' });
    await db.run(
      `INSERT INTO referring_doctor_contacts (doctor_name, whatsapp_phone, updated_at)
       VALUES (?, ?, CURRENT_TIMESTAMP)
       ON CONFLICT(doctor_name) DO UPDATE SET whatsapp_phone = excluded.whatsapp_phone, updated_at = CURRENT_TIMESTAMP`,
      [doctorName, phone]
    );
    const row = await db.get(
      `SELECT doctor_name, whatsapp_phone, updated_at FROM referring_doctor_contacts WHERE doctor_name = ? COLLATE NOCASE`,
      [doctorName]
    );
    res.json({ ...row, message: 'تم حفظ رقم واتساب الطبيب المعالج.' });
  } catch (err) {
    console.error('PUT /api/referring-doctor-contacts error:', err);
    res.status(500).json({ error: 'تعذر حفظ رقم الطبيب المعالج.' });
  }
});

// Alias endpoint: same as /api/referring-doctor-contacts (GET list / lookup by name).
app.get('/api/referring-doctors', requireRoles('reception', 'admin'), async (req, res) => {
  try {
    const name = cleanText(req.query.name, 160);
    if (name) {
      const row = await db.get(
        `SELECT doctor_name, whatsapp_phone, updated_at FROM referring_doctor_contacts WHERE doctor_name = ? COLLATE NOCASE`,
        [name]
      );
      return res.json(row || { doctor_name: name, whatsapp_phone: '' });
    }
    const rows = await db.all(
      `SELECT doctor_name, whatsapp_phone, updated_at FROM referring_doctor_contacts ORDER BY doctor_name COLLATE NOCASE ASC LIMIT 500`
    );
    res.json(rows);
  } catch (err) {
    console.error('GET /api/referring-doctors error:', err);
    res.status(500).json({ error: 'تعذر تحميل أرقام الأطباء المعالجين.' });
  }
});

whatsAppOutbox = registerWhatsAppOutbox(app, {
  db,
  requireAuth,
  uploadsDir: UPLOADS_DIR,
  broadcastEvent,
  getFinalPdfPath: getComprehensivePdfPath,
  recordPermissions,
  resolveUserRecordPermissions
});
whatsappCloud.registerRoutes(app, { db, requireRoles, lock: studyMutationLock, reportStudy,
  assertAuthor: assertReportAuthor, getPdf: getComprehensivePdfPath, financeFail, broadcastEvent,
  recordPermissions, resolveUserRecordPermissions });

// This records an operator's initiation, not proof that WhatsApp transmitted or
// delivered the file. WhatsApp's wa.me interface supplies no delivery receipt.
app.get('/api/studies/:id/deliveries', requireRoles('reception', 'admin', 'doctor'), async (req, res) => {
  try {
    const id = parsePositiveId(req.params.id);
    if (!id) throw financeError(400, 'معرّف الفحص غير صالح.');
    const study = await db.get('SELECT id FROM studies WHERE id=?', [id]);
    if (!study) throw financeError(404, 'الفحص غير موجود.');
    const rows = await db.all(`SELECT d.id,d.sent_to,d.phone,d.revision,d.created_at,u.full_name AS user_name
      FROM report_deliveries d JOIN users u ON u.id=d.user_id WHERE d.study_id=? ORDER BY d.id DESC LIMIT 200`, [id]);
    res.json(rows);
  } catch (error) { financeFail(res, error, 'تعذر تحميل سجل الإرسال.'); }
});
app.post('/api/studies/:id/deliveries', requireRoles('reception', 'admin'), studyMutationLock, async (req, res) => {
  try {
    const id = parsePositiveId(req.params.id), recipient = req.body?.sent_to;
    const phone = String(req.body?.phone || '');
    if (!id || !['patient', 'doctor', 'custom'].includes(recipient) || !/^[1-9]\d{7,14}$/.test(phone)) throw financeError(400, 'نوع المستلم أو رقم الهاتف غير صالح.');
    const toggles = await getEffectiveFeatureToggles();
    const result = await db.withTransaction(async tx => {
      const study = await reportStudy(tx, id);
      if (!study) throw financeError(404, 'الفحص غير موجود.');
      await assertUnpaidDeliveryAllowed(study, req.user, toggles);
      const file = getComprehensivePdfPath(study);
      if (!file || !fs.existsSync(file) || req.body.revision !== study.approved_pdf_revision) throw financeError(409, 'الملف المعتمد غير متاح أو تغير؛ أعد تحميل الحالة.');
      const saved = await tx.run('INSERT INTO report_deliveries(study_id,sent_to,phone,revision,user_id) VALUES(?,?,?,?,?)', [id,recipient,phone,study.approved_pdf_revision,req.user.id]);
      await tx.run('UPDATE studies SET whatsapp_sent_at=CURRENT_TIMESTAMP WHERE id=?', [id]);
      await db.createAuditLog({study_id:id, action_type:'edit', old_values:'{}',
        new_values:JSON.stringify({delivery_initiated:true,sent_to:recipient,phone,revision:study.approved_pdf_revision}),
        reason:'whatsapp_delivery_initiated', changed_by:req.user.id}, tx);
      return tx.get('SELECT id,sent_to,phone,revision,created_at FROM report_deliveries WHERE id=?', [saved.lastID]);
    });
    broadcastEvent('study:updated', {study_id:id, status:'completed'});
    res.status(201).json({...result, message:'تم تسجيل فتح المحادثة؛ تأكد من إرفاق الملف وإرساله يدوياً.'});
  } catch (error) { financeFail(res, error, 'تعذر تسجيل محاولة الإرسال.'); }
});

// ─── Mark a study as sent via WhatsApp (whatsapp_sent_at) ───────────────────
app.post('/api/studies/:id/whatsapp-sent', requireAuth, resolveStudyMiddleware, async (req, res) => {
  try {
    // Sharing a report through the existing WhatsApp mechanism is the "share
    // via existing mechanisms" capability — enforced server-side.
    const perms = await requireRecordPermissionInline(req, res, 'share_documents');
    if (!perms) {
      await auditRecordAccess(req, req.studyRecord.patient_id, {
        studyId: req.studyRecord.id,
        action: 'document_share_denied',
        entityType: 'study',
        entityId: req.studyRecord.id,
        permission: 'share_documents'
      });
        // Respond only AFTER the refusal is recorded, so the audit
        // row exists by the time the caller sees the 403.
        return denyRecordPermissionInline(req, res, 'share_documents');
    }
    const study = req.studyRecord;
    const target = new Date().toISOString();
    await db.run(`UPDATE studies SET whatsapp_sent_at = ? WHERE id = ?`, [target, study.id]);
    const updated = await db.get(
      `SELECT s.*, p.patient_code, p.full_name, p.age, p.gender, p.phone, p.referring_doctor,
              doc.full_name AS assigned_doctor_name, doc.username AS assigned_doctor_username
       FROM studies s
       INNER JOIN patients p ON p.id = s.patient_id
       LEFT JOIN users doc ON doc.id = s.assigned_doctor_id
       WHERE s.id = ?`,
      [study.id]
    );
    const enriched = attachStudyFolderMeta(updated);
    broadcastEvent('study:updated', {
      study_id: enriched.id,
      status: enriched.status,
      accession_number: enriched.accession_number,
      full_name: enriched.full_name,
      modality: enriched.modality,
      study_name: enriched.study_name
    });
    res.json({ ...enriched, message: 'تم تسجيل وقت إرسال واتساب الحالة.' });
  } catch (err) {
    console.error('POST /api/studies/:id/whatsapp-sent error:', err);
    res.status(500).json({ error: 'تعذر تسجيل وقت إرسال واتساب الحالة.' });
  }
});

// ─── Report Templates CRUD ──────────────────────────────────────────────────

app.get(['/api/templates', '/api/report_templates'], requireAuth, async (req, res) => {
  try {
    let rows;
    if (req.query.modality && ALLOWED_MODALITIES.includes(req.query.modality)) {
      rows = await db.all(
        `SELECT * FROM report_templates
         WHERE modality = ?
           AND (template_scope = 'center' OR template_scope IS NULL OR owner_user_id = ?)
         ORDER BY id ASC`,
        [req.query.modality, req.user.id]
      );
    } else {
      rows = await db.all(
        `SELECT * FROM report_templates
         WHERE template_scope = 'center' OR template_scope IS NULL OR owner_user_id = ?
         ORDER BY modality ASC, id ASC`,
        [req.user.id]
      );
    }
    res.json(rows.map(sanitizeTemplate));
  } catch (err) {
    console.error('GET /api/report_templates error:', err);
    res.status(500).json({ error: 'تعذر تحميل قوالب التقارير.' });
  }
});

app.get(['/api/templates/:id', '/api/report_templates/:id'], requireAuth, async (req, res) => {
  try {
    const id = parsePositiveId(req.params.id);
    if (!id) return res.status(400).json({ error: 'معرف القالب غير صحيح.' });
    const template = await db.get(`SELECT * FROM report_templates WHERE id = ?`, [id]);
    if (!template) return res.status(404).json({ error: 'القالب غير موجود.' });
    if (template.template_scope === 'personal' && Number(template.owner_user_id) !== Number(req.user.id) && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'هذا القالب الشخصي خاص بطبيب آخر.' });
    }
    res.json(sanitizeTemplate(template));
  } catch (err) {
    console.error('GET /api/report_templates/:id error:', err);
    res.status(500).json({ error: 'تعذر تحميل بيانات القالب.' });
  }
});

app.post('/api/templates', requireRoles('admin', 'doctor'), async (req, res) => {
  try {
    const modality = req.body.modality;
    const title = cleanText(req.body.title, 200);
    const exam_name = cleanText(req.body.exam_name || '', 200);
    const template_body = sanitizeHtml(req.body.template_body || '');
    const structured_json = sanitizeStructuredTemplateJson(req.body.structured_json !== undefined ? req.body.structured_json : req.body.structured);
    const template_scope = req.body.template_scope === 'personal' ? 'personal' : 'center';
    const owner_user_id = template_scope === 'personal' ? req.user.id : null;

    if (!ALLOWED_MODALITIES.includes(modality)) {
      return res.status(400).json({ error: 'نوع الجهاز غير صالح.' });
    }
    if (!title || (!template_body && structured_json === '{}')) {
      return res.status(400).json({ error: 'عنوان القالب ومحتوى التقرير مطلوبان.' });
    }

    const result = await db.run(
      `INSERT INTO report_templates (modality, title, exam_name, template_body, structured_json, template_scope, owner_user_id) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [modality, title, exam_name, template_body || '<p></p>', structured_json, template_scope, owner_user_id]
    );
    const created = await db.get(`SELECT * FROM report_templates WHERE id = ?`, [result.lastID]);
    res.status(201).json(sanitizeTemplate(created));
  } catch (err) {
    console.error('POST /api/templates error:', err);
    res.status(500).json({ error: 'تعذر إضافة القالب.' });
  }
});

app.post('/api/templates/seed-defaults', requireRoles('admin', 'doctor'), async (_req, res) => {
  try {
    const defaults = [
      {
        modality: 'CT',
        title: 'CT Brain (Normal)',
        exam_name: 'CT Brain',
        template_body: '<h3><strong>CT SCAN OF THE BRAIN (NON-CONTRAST)</strong></h3><p><strong>TECHNIQUE:</strong> Axial multi-slice CT cuts of the brain were obtained from the skull base to the vertex.</p><p><strong>FINDINGS:</strong></p><ul><li>Normal cerebral and cerebellar parenchymal attenuation with preserved grey-white matter differentiation.</li><li>No acute intracranial hemorrhage, mass effect, or midline shift.</li><li>Ventricular system, basal cisterns, and cortical sulci appear symmetrical and age-appropriate.</li><li>Intact visualized calvarium and paranasal sinuses.</li></ul><p><strong>OPINION:</strong> Unremarkable non-contrast CT examination of the brain.</p>'
      },
      {
        modality: 'CT',
        title: 'HRCT Chest (Normal)',
        exam_name: 'CT Chest',
        template_body: '<h3><strong>HIGH-RESOLUTION CT SCAN OF THE CHEST</strong></h3><p><strong>TECHNIQUE:</strong> Volumetric multi-detector helical CT scan of the thorax with lung and mediastinal windows.</p><p><strong>FINDINGS:</strong></p><ul><li>Both lung fields are clear with no focal consolidation, ground-glass opacity, or pulmonary nodules.</li><li>Normal tracheobronchial tree and patent central airways.</li><li>Normal cardiomediastinal contour with no mediastinal or hilar lymphadenopathy.</li><li>No pleural or pericardial effusion.</li></ul><p><strong>OPINION:</strong> Normal high-resolution CT examination of the chest.</p>'
      },
      {
        modality: 'MRI',
        title: 'MRI Brain (Standard)',
        exam_name: 'MRI Brain',
        template_body: '<h3><strong>MRI OF THE BRAIN</strong></h3><p><strong>TECHNIQUE:</strong> Multiplanar T1W, T2W, FLAIR, and DWI sequences of the brain were acquired.</p><p><strong>FINDINGS:</strong></p><ul><li>Normal signal intensity of both cerebral hemispheres, basal ganglia, brainstem, and cerebellum.</li><li>No restricted diffusion on DWI/ADC to suggest acute ischemia.</li><li>Normal ventricular system with midline septum pellucidum.</li><li>Normal sellar, parasellar, and cerebellopontine angle regions.</li></ul><p><strong>OPINION:</strong> Normal MRI study of the brain.</p>'
      },
      {
        modality: 'MRI',
        title: 'MRI Lumbosacral Spine',
        exam_name: 'MRI Lumbar Spine',
        template_body: '<h3><strong>MRI OF THE LUMBOSACRAL SPINE</strong></h3><p><strong>TECHNIQUE:</strong> Sagittal and axial T1W, T2W, and STIR sequences of the lumbosacral spine.</p><p><strong>FINDINGS:</strong></p><ul><li>Preserved lumbar lordosis and normal vertebral body heights and marrow signal.</li><li>Intervertebral discs maintain normal height and T2 hydration with no significant disc herniation or canal stenosis.</li><li>Normal conus medullaris termination and cauda equina roots.</li><li>Bilateral neural foramina are patent at all lumbar levels.</li></ul><p><strong>OPINION:</strong> Unremarkable MRI of the lumbosacral spine.</p>'
      },
      {
        modality: 'US',
        title: 'Abdominal & Pelvic Ultrasound',
        exam_name: 'Pelvi-Abdominal US',
        template_body: '<h3><strong>ABDOMINAL &amp; PELVIC ULTRASOUND</strong></h3><p><strong>FINDINGS:</strong></p><ul><li><strong>Liver:</strong> Normal size, homogeneous echotexture, smooth outline, and no focal lesions or intrahepatic biliary dilatation.</li><li><strong>Gallbladder:</strong> Normal wall thickness, clear lumen, no calculi or pericholecystic fluid.</li><li><strong>Spleen &amp; Pancreas:</strong> Normal size and parenchymal echogenicity.</li><li><strong>Kidneys:</strong> Both kidneys show normal size, cortical thickness, and corticomedullary differentiation with no stones or hydronephrosis.</li><li><strong>Urinary Bladder &amp; Pelvis:</strong> Adequately distended with normal wall thickness and no free peritoneal fluid.</li></ul><p><strong>OPINION:</strong> Normal abdominal and pelvic sonographic study.</p>'
      },
      {
        modality: 'X-Ray',
        title: 'Chest X-Ray (PA View)',
        exam_name: 'Chest X-Ray',
        template_body: '<h3><strong>CHEST RADIOGRAPH (PA VIEW)</strong></h3><p><strong>FINDINGS:</strong></p><ul><li>Both lung zones are clear with normal bronchovascular markings and no focal consolidation.</li><li>Cardiomediastinal silhouette is within normal limits (normal cardiothoracic ratio).</li><li>Both costophrenic angles and hemidiaphragms are sharp and clear.</li><li>Visualized bony thorax and soft tissues are intact.</li></ul><p><strong>OPINION:</strong> Normal PA chest radiograph.</p>'
      },
      {
        modality: 'CLINIC',
        title: 'روشتة التهاب الجهاز التنفسي العلوي (URTI)',
        exam_name: 'كشف باطنة / عامة',
        template_body: '<p><strong>التشخيص:</strong> التهاب حاد بالجهاز التنفسي العلوي (Acute URTI).</p><p><strong>التوصيات:</strong> راحة تامة + سوائل دافئة + متابعة بعد 5 أيام عند اللزوم.</p>',
        structured: {
          diagnosis: 'التهاب حاد بالجهاز التنفسي العلوي (Acute URTI)',
          clinical_notes: 'احتقان بالحلق بدون علامات التهاب رئوي — ينصح بالراحة وتناول السوائل الدافئة.',
          follow_up: 'إعادة تقييم بعد 5 أيام في حال استمرار الحرارة',
          medications: [
            { drug: 'Augmentin 1g Tab', dose: 'قرص كل 12 ساعة بعد الأكل', duration: '7 أيام' },
            { drug: 'Panadol Advance 500mg Tab', dose: 'قرص كل 8 ساعات عند اللزوم', duration: '5 أيام' },
            { drug: 'Telfast 180mg Tab', dose: 'قرص مساءً قبل النوم', duration: '5 أيام' }
          ]
        }
      },
      {
        modality: 'CLINIC',
        title: 'روشتة آلام أسفل الظهر والشد العضلي',
        exam_name: 'كشف عظام / أعصاب',
        template_body: '<p><strong>التشخيص:</strong> شد عضلي قطني حاد (Acute Lumbar Myofascial Spasm).</p>',
        structured: {
          diagnosis: 'شد عضلي قطني حاد (Acute Lumbar Myofascial Spasm)',
          clinical_notes: 'تجنب حمل الأوزان الثقيلة والجلوس لفترات طويلة مع كمادات دافئة.',
          follow_up: 'متابعة بعد أسبوع أو تحويل لجلسات علاج طبيعي',
          medications: [
            { drug: 'Cataflam 50mg Tab', dose: 'قرص بعد الغداء والعشاء', duration: '5 أيام' },
            { drug: 'Myolgin Cap', dose: 'كبسولة كل 12 ساعة', duration: '5 أيام' },
            { drug: 'Controloc 40mg Tab', dose: 'قرص صباحاً قبل الإفطار بـ 30 دقيقة', duration: '7 أيام' }
          ]
        }
      },
      {
        modality: 'PHYSIO',
        title: 'بروتوكول تأهيل خشونة الركبة (Knee OA Rehab)',
        exam_name: 'جلسة تأهيل الركبة',
        template_body: '<p><strong>خطة التأهيل:</strong> تقوية العضلة الرباعية + موجات فوق صوتية علاجية + TENS لتخفيف الألم.</p>',
        structured: {
          physio_diagnosis: 'خشونة مفصل الركبة من الدرجة الثانية (Grade II Knee Osteoarthritis)',
          treatment_goals: 'تقليل الألم والتورم + استعادة المدى الحركي الكامل + تقوية العضلة الرباعية',
          modalities_used: 'TENS 15 min + Therapeutic Ultrasound 5 min + Hot Pack 10 min',
          home_program: 'تمارين Isometric Quadriceps + Straight Leg Raise (3 مجموعات × 10 عدات مرتين يومياً)',
          progress_note: 'تحسن ملحوظ في مستوى الألم أثناء المشي واستجابة جيدة للجلسة.'
        }
      },
      {
        modality: 'PHYSIO',
        title: 'بروتوكول تأهيل الانزلاق الغضروفي القطني',
        exam_name: 'جلسة تأهيل العمود الفقري',
        template_body: '<p><strong>خطة التأهيل:</strong> تمارين McKenzie + فك التقلص العضلي القطني + إرشادات قوام.</p>',
        structured: {
          physio_diagnosis: 'انزلاق غضروفي قطني L4-L5 مع تقلص عضلي مصاحب',
          treatment_goals: 'تخفيف الضغط العصبي + تحسين المرونة القطنية + تقوية عضلات البطن والظهر الأساسية',
          modalities_used: 'Interferential Current (IFC) 15 min + Infrared 10 min + Manual Myofascial Release',
          home_program: 'تمارين الإطالة القطنية الخفيفة وتجنب الانحناء الأمامي المفاجئ',
          progress_note: 'انخفاض تنميل الطرف السفلي وتحسن القدرة على الوقوف.'
        }
      },
      {
        modality: 'LAB',
        title: 'صورة دم كاملة طبيعية (Normal CBC Summary)',
        exam_name: 'صورة دم كاملة CBC',
        template_body: '<p><strong>CBC Interpretation:</strong> Normal hemoglobin level, total leukocytic count, differential count, and adequate platelet count with normocytic normochromic RBC indices.</p>',
        structured: {
          lab_summary: 'مؤشرات صورة الدم الكاملة (CBC) ضمن الحدود الفسيولوجية الطبيعية للسن والنوع دون دلائل أنيميا أو عدوى نشطة.'
        }
      }
    ];
    let added = 0;
    for (const item of defaults) {
      const exists = await db.get(
        `SELECT id FROM report_templates WHERE modality = ? AND title = ? COLLATE NOCASE`,
        [item.modality, item.title]
      );
      if (!exists) {
        await db.run(
          `INSERT INTO report_templates (modality, title, exam_name, template_body, structured_json) VALUES (?, ?, ?, ?, ?)`,
          [item.modality, item.title, item.exam_name, sanitizeHtml(item.template_body), sanitizeStructuredTemplateJson(item.structured)]
        );
        added += 1;
      }
    }
    const templates = await db.all(`SELECT * FROM report_templates ORDER BY modality ASC, id ASC`);
    res.json({ added, templates: templates.map(sanitizeTemplate) });
  } catch (err) {
    console.error('POST /api/templates/seed-defaults error:', err);
    res.status(500).json({ error: 'تعذر استيراد القوالب القياسية.' });
  }
});

app.put('/api/templates/:id', requireRoles('admin', 'doctor'), async (req, res) => {
  try {
    const id = parsePositiveId(req.params.id);
    if (!id) return res.status(400).json({ error: 'معرّف القالب غير صالح.' });

    const existing = await db.get(`SELECT * FROM report_templates WHERE id = ?`, [id]);
    if (!existing) return res.status(404).json({ error: 'القالب غير موجود.' });
    if (existing.template_scope === 'personal' && Number(existing.owner_user_id) !== Number(req.user.id) && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'لا يمكنك تعديل قالب شخصي يخص طبيباً آخر.' });
    }

    const modality = req.body.modality !== undefined ? req.body.modality : existing.modality;
    const title = req.body.title !== undefined ? cleanText(req.body.title, 200) : existing.title;
    const exam_name = req.body.exam_name !== undefined ? cleanText(req.body.exam_name || '', 200) : (existing.exam_name || '');
    const template_body = req.body.template_body !== undefined
      ? sanitizeHtml(req.body.template_body)
      : sanitizeHtml(existing.template_body);
    const structured_json = (req.body.structured_json !== undefined || req.body.structured !== undefined)
      ? sanitizeStructuredTemplateJson(req.body.structured_json !== undefined ? req.body.structured_json : req.body.structured)
      : sanitizeStructuredTemplateJson(existing.structured_json);

    if (!ALLOWED_MODALITIES.includes(modality)) {
      return res.status(400).json({ error: 'نوع الجهاز غير صالح.' });
    }
    if (!title || (!template_body && structured_json === '{}')) {
      return res.status(400).json({ error: 'عنوان القالب ومحتوى التقرير مطلوبان.' });
    }

    await db.run(
      `UPDATE report_templates SET modality = ?, title = ?, exam_name = ?, template_body = ?, structured_json = ? WHERE id = ?`,
      [modality, title, exam_name, template_body || '<p></p>', structured_json, id]
    );
    const updated = await db.get(`SELECT * FROM report_templates WHERE id = ?`, [id]);
    res.json(sanitizeTemplate(updated));
  } catch (err) {
    console.error('PUT /api/templates/:id error:', err);
    res.status(500).json({ error: 'تعذر تحديث القالب.' });
  }
});

app.delete('/api/templates/:id', requireRoles('admin', 'doctor'), async (req, res) => {
  try {
    const id = parsePositiveId(req.params.id);
    if (!id) return res.status(400).json({ error: 'معرّف القالب غير صالح.' });

    const existing = await db.get(`SELECT id, template_scope, owner_user_id FROM report_templates WHERE id = ?`, [id]);
    if (!existing) return res.status(404).json({ error: 'القالب غير موجود.' });
    if (existing.template_scope === 'personal' && Number(existing.owner_user_id) !== Number(req.user.id) && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'لا يمكنك حذف قالب شخصي يخص طبيباً آخر.' });
    }

    const result = await db.run(`DELETE FROM report_templates WHERE id = ?`, [id]);
    if (result.changes === 0) return res.status(404).json({ error: 'القالب غير موجود.' });
    res.json({ message: 'تم حذف القالب بنجاح.' });
  } catch (err) {
    console.error('DELETE /api/templates/:id error:', err);
    res.status(500).json({ error: 'تعذر حذف القالب.' });
  }
});

// ─── Durable finance: commission settings, case-level settlements and shifts ──
// Money is calculated per case in integer piastres, never accepted as an
// arbitrary payout total from the browser. Dates use the server's local calendar.
function financeError(status, message) { return Object.assign(new Error(message), { status }); }
function financeMoney(value, label = 'المبلغ') {
  if ((typeof value !== 'number' && typeof value !== 'string') || String(value).trim() === '') throw financeError(400, `${label} غير صالح.`);
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0 || number > 1e9 || Math.abs(number * 100 - Math.round(number * 100)) > 0.00001) throw financeError(400, `${label} يجب أن يكون رقماً موجباً أو صفراً بدقة منزلتين عشريتين.`);
  return Math.round(number * 100) / 100;
}
function formatLocalYmd(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}
function financePeriod(input) {
  let from = input.from || null, to = input.to || null;
  if (!from && !to && input.period && input.period !== 'all' && input.period !== 'custom') {
    const now = new Date();
    const todayStr = formatLocalYmd(now);
    if (input.period === 'today') {
      from = todayStr;
      to = todayStr;
    } else if (input.period === 'week') {
      const weekAgo = new Date(now);
      weekAgo.setDate(now.getDate() - 6);
      from = formatLocalYmd(weekAgo);
      to = todayStr;
    } else if (input.period === 'month') {
      from = `${todayStr.slice(0, 8)}01`;
      to = todayStr;
    }
  }
  const valid = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0,10) === value;
  if ((from || to) && (!valid(from) || !valid(to) || from > to)) throw financeError(400, 'الفترة الزمنية غير صالحة؛ أرسل from وto بصيغة YYYY-MM-DD.');
  return { from, to };
}
function financeFail(res, error, fallback) {
  if (error.status) return res.status(error.status).json({ error: error.message, ...(error.code ? { code: error.code } : {}) });
  const message = String(error.message || '');
  if (message.includes('finance_settled_study')) return res.status(409).json({error:'تم صرف مستحقات هذا الفحص؛ لا يمكن تغيير سعره أو طبيبه أو إلغاء اعتماده.'});
  if (message.includes('finance_payout_expense_locked')) return res.status(409).json({error:'هذا المصروف مرتبط بصرف مستحقات طبيب ولا يمكن تعديله أو حذفه.'});
  if (message.includes('FOREIGN KEY constraint failed')) return res.status(409).json({error:'السجل مرتبط بحركات مالية محفوظة ولا يمكن حذفه.'});
  if (error.code === 'SQLITE_BUSY') return res.status(409).json({error:'توجد عملية مالية متزامنة؛ أعد المحاولة.'});
  console.error(fallback, error);
  return res.status(500).json({ error: fallback });
}
function resolveEffectiveStudyPrice(row) {
  const direct = Number(row && row.price) || 0;
  if (direct > 0) return Math.round(direct * 100) / 100;
  const totalSessions = Number(row && row.pkg_total_sessions) || 0;
  const totalPkg = Number(row && row.pkg_total_amount) || 0;
  if (row && row.package_id && totalSessions > 0 && totalPkg > 0) {
    return Math.round((totalPkg / totalSessions) * 100) / 100;
  }
  return 0;
}

function computePerformingCaseCommission(doctor, row) {
  const effectivePrice = resolveEffectiveStudyPrice(row);
  const serviceFixed = Number(row && row.service_commission_fixed) || 0;
  const servicePercent = Number(row && row.service_commission_percent) || 0;
  if (serviceFixed > 0) {
    return {
      commission_type: 'fixed',
      commission_value: serviceFixed,
      effective_price: effectivePrice,
      cents: Math.round(serviceFixed * 100),
      rule_label: `${serviceFixed} ج.م (خدمة)`
    };
  }
  if (servicePercent > 0) {
    return {
      commission_type: 'percentage',
      commission_value: servicePercent,
      effective_price: effectivePrice,
      cents: Math.round(Math.round(effectivePrice * 100) * servicePercent / 100),
      rule_label: `${servicePercent}% (خدمة)`
    };
  }
  const type = doctor && doctor.commission_type === 'fixed' ? 'fixed' : 'percentage';
  const val = Number(doctor && doctor.commission_value) || 0;
  const cents = type === 'fixed'
    ? Math.round(val * 100)
    : Math.round(Math.round(effectivePrice * 100) * val / 100);
  return {
    commission_type: type,
    commission_value: val,
    effective_price: effectivePrice,
    cents,
    rule_label: type === 'fixed' ? `${val} ج.م` : `${val}%`
  };
}

function computeReferringCaseCommission(contact, row) {
  const effectivePrice = resolveEffectiveStudyPrice(row);
  const serviceFixed = Number(row && row.referring_service_fixed) || 0;
  const servicePercent = Number(row && row.referring_service_percent) || 0;
  if (serviceFixed > 0) {
    return {
      commission_type: 'fixed',
      commission_value: serviceFixed,
      effective_price: effectivePrice,
      cents: Math.round(serviceFixed * 100),
      rule_label: `${serviceFixed} ج.م (خدمة)`
    };
  }
  if (servicePercent > 0) {
    return {
      commission_type: 'percentage',
      commission_value: servicePercent,
      effective_price: effectivePrice,
      cents: Math.round(Math.round(effectivePrice * 100) * servicePercent / 100),
      rule_label: `${servicePercent}% (خدمة)`
    };
  }
  const type = contact && contact.commission_type === 'fixed' ? 'fixed' : 'percentage';
  const val = Number(contact && contact.commission_value) || 0;
  const cents = type === 'fixed'
    ? Math.round(val * 100)
    : Math.round(Math.round(effectivePrice * 100) * val / 100);
  return {
    commission_type: type,
    commission_value: val,
    effective_price: effectivePrice,
    cents,
    rule_label: type === 'fixed' ? `${val} ج.م` : `${val}%`
  };
}

async function unpaidDoctorCases(connection, doctorId, period) {
  return connection.all(`SELECT s.id, s.accession_number, s.modality, s.study_name, s.price, s.created_at,
      s.package_id, pp.total_amount AS pkg_total_amount, pp.total_sessions AS pkg_total_sessions,
      COALESCE(ep.commission_percent, ep2.commission_percent, 0) AS service_commission_percent,
      COALESCE(ep.commission_fixed, ep2.commission_fixed, 0) AS service_commission_fixed
    FROM studies s
    LEFT JOIN physio_packages pp ON pp.id = s.package_id
    LEFT JOIN exam_presets ep ON ep.id = s.preset_id
    LEFT JOIN exam_presets ep2 ON s.preset_id IS NULL AND ep2.id = (
      SELECT id FROM exam_presets WHERE modality = s.modality AND study_name = s.study_name ORDER BY id ASC LIMIT 1
    )
    WHERE COALESCE(s.performing_provider_id, s.assigned_doctor_id) = ?
      AND s.status = 'completed'
      AND NOT EXISTS(SELECT 1 FROM doctor_payout_cases pc WHERE pc.study_id = s.id)
      ${period.from ? "AND date(s.created_at,'localtime') BETWEEN ? AND ?" : ''}
    ORDER BY s.id`, period.from ? [doctorId, period.from, period.to] : [doctorId]);
}
function caseCommission(doctor, rowOrPrice) {
  if (rowOrPrice && typeof rowOrPrice === 'object') {
    return computePerformingCaseCommission(doctor, rowOrPrice).cents;
  }
  return doctor.commission_type === 'fixed' ? Math.round(doctor.commission_value * 100)
    : Math.round(Math.round(Number(rowOrPrice || 0) * 100) * doctor.commission_value / 100);
}
async function doctorFinanceSummary(connection, period) {
  const doctors = await connection.all("SELECT id,username,full_name,is_active,commission_type,commission_value FROM users WHERE role='doctor' ORDER BY id");
  for (const doctor of doctors) {
    const rows = await unpaidDoctorCases(connection, doctor.id, period);
    const approvedRows = await connection.all(
      `SELECT s.id, s.price, s.package_id, pp.total_amount AS pkg_total_amount, pp.total_sessions AS pkg_total_sessions
       FROM studies s
       LEFT JOIN physio_packages pp ON pp.id = s.package_id
       WHERE COALESCE(s.performing_provider_id, s.assigned_doctor_id) = ?
         AND s.status = 'completed'
         ${period.from ? "AND date(s.created_at,'localtime') BETWEEN ? AND ?" : ''}`,
      period.from ? [doctor.id, period.from, period.to] : [doctor.id]
    );
    const approvedRevenue = approvedRows.reduce((acc, r) => acc + resolveEffectiveStudyPrice(r), 0);
    const paid = await connection.get('SELECT COALESCE(SUM(amount),0) AS total FROM doctor_payouts WHERE doctor_id=?', [doctor.id]);
    Object.assign(doctor, {
      approved_cases: approvedRows.length,
      approved_revenue: Math.round(approvedRevenue * 100) / 100,
      unpaid_cases: rows.length,
      due_amount: rows.reduce((total, row) => total + caseCommission(doctor, row), 0) / 100,
      paid_total: paid.total
    });
  }
  return doctors;
}
app.put('/api/users/:id/commission', requireRoles('admin'), async (req,res) => {
  try {
    const id=parsePositiveId(req.params.id), type=req.body.commission_type;
    if (!id || !['percentage','fixed'].includes(type)) throw financeError(400,'نوع العمولة غير صالح (percentage أو fixed).');
    const value=financeMoney(req.body.commission_value,'قيمة العمولة');
    if ((type==='percentage' && value>100) || (type==='fixed' && value>1000000)) throw financeError(400,'النسبة بحد أقصى 100% والمبلغ الثابت بحد أقصى مليون.');
    const result=await db.run(`UPDATE users SET commission_type=?,commission_value=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND role='doctor'`,[type,value,id]);
    if (!result.changes) throw financeError(404,'حساب الطبيب/الأخصائي غير موجود.');
    const doctor=await db.get('SELECT id,full_name,commission_type,commission_value FROM users WHERE id=?',[id]);
    broadcastEvent('finance:updated',{kind:'commission',doctor_id:id});
    res.json({...doctor,message:'تم حفظ العمولة. التعديل يطبق على الحالات غير المسوّاة فقط.'});
  } catch(error) {financeFail(res,error,'تعذر حفظ عمولة الطبيب.');}
});
app.get('/api/finance/doctors', requireRoles('admin'), async (req,res) => {
  try {
    const period=financePeriod(req.query);
    const doctors=await db.withTransaction(tx=>doctorFinanceSummary(tx,period));
    res.json({doctors,...period,basis:'study_created_at',message:'النسبة الحالية للحالات المعتمدة غير المسوّاة. المدفوع السابق لا يعاد حسابه.'});
  } catch(error) {financeFail(res,error,'تعذر جلب مستحقات الأطباء.');}
});
app.get('/api/doctor-payouts', requireRoles('admin'), async (req,res) => {
  try {
    const period=financePeriod(req.query), params=[], conditions=[];
    if (req.query.doctor_id !== undefined) {
      const id=parsePositiveId(req.query.doctor_id);
      if (!id) throw financeError(400,'معرّف الطبيب غير صالح.');
      conditions.push('p.doctor_id=?');params.push(id);
    }
    if(period.from) {conditions.push("date(p.paid_at,'localtime') BETWEEN ? AND ?");params.push(period.from,period.to);}
    const rows=await db.all(`SELECT p.*,u.full_name AS doctor_name,actor.full_name AS paid_by_name
      FROM doctor_payouts p JOIN users u ON u.id=p.doctor_id JOIN users actor ON actor.id=p.paid_by
      ${conditions.length?'WHERE '+conditions.join(' AND '):''} ORDER BY p.id DESC LIMIT 200`,params);
    res.json({payouts:rows,limit:200});
  } catch(error) {financeFail(res,error,'تعذر جلب سجل الصرف.');}
});
// Body: {doctor_id, request_key, from?, to?, amount?, cases_count?, period_note?}.
// from/to select study creation dates; amount/cases_count are optimistic guards.
// The endpoint settles ALL eligible cases in that range, not arbitrary advances.
app.post('/api/doctor-payouts', requireRoles('admin'), async (req,res) => {
  try {
    const doctorId=parsePositiveId(req.body.doctor_id), period=financePeriod(req.body);
    if(!doctorId) throw financeError(400,'معرّف الطبيب غير صالح.');
    const key=req.get('Idempotency-Key') || req.body.request_key;
    if(typeof key!=='string' || !/^[a-zA-Z0-9_-]{16,100}$/.test(key)) throw financeError(400,'أرسل request_key فريداً (16–100 حرف أو رقم) لمنع تكرار طلب الصرف.');
    const note=cleanText(req.body.period_note,300);
    const result=await db.withTransaction(async tx=>{
      const existing=await tx.get('SELECT * FROM doctor_payouts WHERE request_key=?',[key]);
      if(existing) {
        if(existing.doctor_id!==doctorId || existing.period_from!==period.from || existing.period_to!==period.to || existing.period_note!==note
          || (req.body.amount!==undefined && financeMoney(req.body.amount)!==existing.amount)
          || (req.body.cases_count!==undefined && Number(req.body.cases_count)!==existing.cases_count)) throw financeError(409,'مفتاح الطلب مستخدم لعملية مختلفة.');
        return {...existing,replayed:true};
      }
      const doctor=await tx.get("SELECT id,full_name,commission_type,commission_value FROM users WHERE id=? AND role='doctor'",[doctorId]);
      if(!doctor) throw financeError(404,'الطبيب غير موجود.');
      const cases=await unpaidDoctorCases(tx,doctorId,period);
      const computedCases = cases.map(row => ({ row, calc: computePerformingCaseCommission(doctor, row) }));
      const cents=computedCases.reduce((total, item)=>total+item.calc.cents,0), amount=cents/100;
      if(!cases.length || cents<=0) throw financeError(409,'لا توجد مستحقات موجبة غير مسوّاة ضمن الفترة.');
      if(req.body.amount!==undefined && financeMoney(req.body.amount)!==amount) throw financeError(409,'تغيرت المستحقات؛ حدّث الملخص قبل تأكيد الصرف.');
      if(req.body.cases_count!==undefined && (!Number.isInteger(req.body.cases_count) || req.body.cases_count!==cases.length)) throw financeError(409,'تغير عدد الحالات؛ حدّث الملخص.');
      const expense=await tx.run("INSERT INTO expenses(title,amount,category) VALUES (?,?,'مستحقات الأطباء')",[`صرف مستحقات ${doctor.full_name} — ${note || (period.from?period.from+' / '+period.to:'جميع الحالات غير المسوّاة')}`.slice(0,200),amount]);
      const payout=await tx.run(`INSERT INTO doctor_payouts(doctor_id,amount,cases_count,period_note,paid_by,expense_id,request_key,period_from,period_to)
        VALUES (?,?,?,?,?,?,?,?,?)`,[doctorId,amount,cases.length,note,req.user.id,expense.lastID,key,period.from,period.to]);
      for(const item of computedCases) await tx.run(`INSERT INTO doctor_payout_cases(study_id,payout_id,commission_type,commission_value,study_price,amount) VALUES (?,?,?,?,?,?)`,
        [item.row.id,payout.lastID,item.calc.commission_type,item.calc.commission_value,item.calc.effective_price,item.calc.cents/100]);
      return tx.get('SELECT * FROM doctor_payouts WHERE id=?',[payout.lastID]);
    });
    broadcastEvent('finance:updated',{kind:'payout',doctor_id:doctorId});
    res.status(result.replayed?200:201).json({...result,message:'تم تسجيل الصرف وخصمه كمصروف واحد في الخزينة.'});
  } catch(error) {financeFail(res,error,'تعذر صرف مستحقات الطبيب.');}
});

async function buildReferringDoctorsSummary(connection, period) {
  const contacts = await connection.all(
    `SELECT id, doctor_name AS name, whatsapp_phone AS phone, specialty, commission_type, commission_value FROM referring_doctor_contacts ORDER BY doctor_name COLLATE NOCASE ASC`
  );
  const byName = new Map();
  for (const c of contacts) {
    byName.set(String(c.name || '').trim().toLowerCase(), {
      id: c.id,
      name: c.name,
      phone: c.phone || '',
      specialty: c.specialty || '',
      commission_type: c.commission_type === 'fixed' ? 'fixed' : 'percentage',
      commission_value: Number(c.commission_value) || 0,
      cases_count: 0,
      total_revenue: 0,
      due_cents: 0
    });
  }

  const studyRows = await connection.all(
    `SELECT s.id, s.price, s.modality, s.study_name, s.created_at,
            s.package_id, pp.total_amount AS pkg_total_amount, pp.total_sessions AS pkg_total_sessions,
            p.referring_doctor,
            COALESCE(ep.referring_commission_percent, ep2.referring_commission_percent, 0) AS referring_service_percent,
            COALESCE(ep.referring_commission_fixed, ep2.referring_commission_fixed, 0) AS referring_service_fixed
     FROM studies s
     INNER JOIN patients p ON p.id = s.patient_id
     LEFT JOIN physio_packages pp ON pp.id = s.package_id
     LEFT JOIN exam_presets ep ON ep.id = s.preset_id
     LEFT JOIN exam_presets ep2 ON s.preset_id IS NULL AND ep2.id = (
       SELECT id FROM exam_presets WHERE modality = s.modality AND study_name = s.study_name ORDER BY id ASC LIMIT 1
     )
     WHERE s.status NOT IN ('cancelled', 'rescheduled')
       AND TRIM(COALESCE(p.referring_doctor, '')) != ''
       ${period.from ? "AND date(s.created_at,'localtime') BETWEEN ? AND ?" : ''}
     ORDER BY s.id ASC`,
    period.from ? [period.from, period.to] : []
  );

  for (const r of studyRows) {
    const rawName = String(r.referring_doctor || '').trim();
    if (!rawName) continue;
    const key = rawName.toLowerCase();
    let entry = byName.get(key);
    if (!entry) {
      entry = {
        id: null,
        name: rawName,
        phone: '',
        specialty: '',
        commission_type: 'percentage',
        commission_value: 0,
        cases_count: 0,
        total_revenue: 0,
        due_cents: 0
      };
      byName.set(key, entry);
    }
    const calc = computeReferringCaseCommission(entry, r);
    entry.cases_count += 1;
    entry.total_revenue = Math.round((entry.total_revenue + calc.effective_price) * 100) / 100;
    entry.due_cents += calc.cents;
  }

  return Array.from(byName.values()).map((entry) => ({
    id: entry.id,
    name: entry.name,
    phone: entry.phone,
    specialty: entry.specialty,
    commission_type: entry.commission_type,
    commission_value: entry.commission_value,
    cases_count: entry.cases_count,
    total_revenue: entry.total_revenue,
    due_amount: entry.due_cents / 100
  }));
}

app.get('/api/referring-doctors/commissions', requireRoles('admin'), async (req, res) => {
  try {
    const period = financePeriod(req.query);
    const referring_doctors = await db.withTransaction((tx) => buildReferringDoctorsSummary(tx, period));
    res.json({ referring_doctors, ...period });
  } catch (error) {
    financeFail(res, error, 'تعذر جلب عمولات الأطباء المحولين.');
  }
});

app.put('/api/referring-doctors/commission', requireRoles('admin'), async (req, res) => {
  try {
    const name = cleanText(req.body.name || '', 120);
    const phone = cleanText(req.body.phone || '', 40);
    const specialty = cleanText(req.body.specialty || '', 120);
    const type = req.body.commission_type;
    if (!name) throw financeError(400, 'اسم الطبيب المحول مطلوب.');
    if (!['percentage', 'fixed'].includes(type)) throw financeError(400, 'نوع العمولة غير صالح (percentage أو fixed).');
    const value = financeMoney(req.body.commission_value, 'قيمة العمولة');
    if ((type === 'percentage' && value > 100) || (type === 'fixed' && value > 1000000)) {
      throw financeError(400, 'النسبة بحد أقصى 100% والمبلغ الثابت بحد أقصى مليون.');
    }

    const saved = await db.withTransaction(async (tx) => {
      const existing = await tx.get(
        `SELECT * FROM referring_doctor_contacts WHERE doctor_name = ? COLLATE NOCASE LIMIT 1`,
        [name]
      );
      if (existing) {
        await tx.run(
          `UPDATE referring_doctor_contacts
           SET commission_type = ?, commission_value = ?,
               whatsapp_phone = CASE WHEN ? != '' THEN ? ELSE whatsapp_phone END,
               specialty = CASE WHEN ? != '' THEN ? ELSE specialty END,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = ?`,
          [type, value, phone, phone, specialty, specialty, existing.id]
        );
        return tx.get(`SELECT *, doctor_name AS name, whatsapp_phone AS phone FROM referring_doctor_contacts WHERE id = ?`, [existing.id]);
      }
      const ins = await tx.run(
        `INSERT INTO referring_doctor_contacts (doctor_name, whatsapp_phone, specialty, commission_type, commission_value)
         VALUES (?, ?, ?, ?, ?)`,
        [name, phone, specialty, type, value]
      );
      return tx.get(`SELECT *, doctor_name AS name, whatsapp_phone AS phone FROM referring_doctor_contacts WHERE id = ?`, [ins.lastID]);
    });

    broadcastEvent('finance:updated', { kind: 'referring_commission', name: saved.name });
    res.json({ ...saved, message: 'تم حفظ إعدادات عمولة الطبيب المحول بنجاح.' });
  } catch (error) {
    financeFail(res, error, 'تعذر حفظ عمولة الطبيب المحول.');
  }
});

async function buildCommissionStatementData(connection, query) {
  const kind = query.kind === 'referring' ? 'referring' : 'performing';
  const period = financePeriod(query);
  const periodLabel = period.from && period.to
    ? `${period.from} → ${period.to}`
    : 'كافة الفترات الزمنية';

  if (kind === 'performing') {
    const providerId = parsePositiveId(query.provider_id || query.doctor_id);
    if (!providerId) throw financeError(400, 'معرّف الطبيب / الأخصائي المنفذ مطلوب.');
    const doctor = await connection.get(
      `SELECT id, username, full_name, role, commission_type, commission_value FROM users WHERE id = ?`,
      [providerId]
    );
    if (!doctor) throw financeError(404, 'الطبيب / الأخصائي غير موجود.');

    const rows = await connection.all(
      `SELECT s.id, s.accession_number, s.modality, s.study_name, s.price, s.status, s.created_at,
              s.package_id, pp.total_amount AS pkg_total_amount, pp.total_sessions AS pkg_total_sessions,
              p.full_name AS patient_name, p.patient_code,
              COALESCE(ep.commission_percent, ep2.commission_percent, 0) AS service_commission_percent,
              COALESCE(ep.commission_fixed, ep2.commission_fixed, 0) AS service_commission_fixed,
              pc.amount AS settled_commission_amount, pc.payout_id, pc.commission_type AS settled_type, pc.commission_value AS settled_value
       FROM studies s
       INNER JOIN patients p ON p.id = s.patient_id
       LEFT JOIN physio_packages pp ON pp.id = s.package_id
       LEFT JOIN exam_presets ep ON ep.id = s.preset_id
       LEFT JOIN exam_presets ep2 ON s.preset_id IS NULL AND ep2.id = (
         SELECT id FROM exam_presets WHERE modality = s.modality AND study_name = s.study_name ORDER BY id ASC LIMIT 1
       )
       LEFT JOIN doctor_payout_cases pc ON pc.study_id = s.id
       WHERE COALESCE(s.performing_provider_id, s.assigned_doctor_id) = ?
         AND s.status = 'completed'
         ${period.from ? "AND date(s.created_at,'localtime') BETWEEN ? AND ?" : ''}
       ORDER BY s.id ASC`,
      period.from ? [providerId, period.from, period.to] : [providerId]
    );

    let totalRevenue = 0;
    let totalCommissionCents = 0;
    let settledCents = 0;
    let unpaidCents = 0;

    const items = rows.map((r) => {
      const calc = computePerformingCaseCommission(doctor, r);
      const isSettled = r.payout_id !== null && r.payout_id !== undefined;
      const commCents = isSettled ? Math.round(Number(r.settled_commission_amount || 0) * 100) : calc.cents;
      totalRevenue = Math.round((totalRevenue + calc.effective_price) * 100) / 100;
      totalCommissionCents += commCents;
      if (isSettled) settledCents += commCents;
      else unpaidCents += commCents;
      return {
        study_id: r.id,
        ref_code: r.accession_number || `#${r.id}`,
        date: String(r.created_at || '').slice(0, 10),
        patient_name: r.patient_name,
        patient_code: r.patient_code,
        modality: r.modality,
        service_name: r.study_name,
        service_price: calc.effective_price,
        rule_label: isSettled
          ? (r.settled_type === 'fixed' ? `${r.settled_value} ج.م (مُسوّى)` : `${r.settled_value}% (مُسوّى)`)
          : calc.rule_label,
        commission_amount: commCents / 100,
        settled: isSettled,
        payout_id: r.payout_id || null
      };
    });

    return {
      kind: 'performing',
      provider_id: doctor.id,
      subject_name: doctor.full_name,
      subject_role_label: 'طبيب / أخصائي منفذ',
      default_rule_label: doctor.commission_type === 'fixed' ? `${doctor.commission_value} ج.م` : `${doctor.commission_value}%`,
      period_label: periodLabel,
      from: period.from,
      to: period.to,
      items,
      cases_count: items.length,
      total_revenue: totalRevenue,
      total_commission: totalCommissionCents / 100,
      settled_amount: settledCents / 100,
      unpaid_amount: unpaidCents / 100
    };
  }

  const doctorName = cleanText(query.doctor_name || query.name || '', 120);
  if (!doctorName) throw financeError(400, 'اسم الطبيب المحول مطلوب.');
  const contact = await connection.get(
    `SELECT *, doctor_name AS name, whatsapp_phone AS phone FROM referring_doctor_contacts WHERE doctor_name = ? COLLATE NOCASE LIMIT 1`,
    [doctorName]
  ) || { name: doctorName, commission_type: 'percentage', commission_value: 0, phone: '', specialty: '' };

  const rows = await connection.all(
    `SELECT s.id, s.accession_number, s.modality, s.study_name, s.price, s.status, s.created_at,
            s.package_id, pp.total_amount AS pkg_total_amount, pp.total_sessions AS pkg_total_sessions,
            p.full_name AS patient_name, p.patient_code, p.referring_doctor,
            COALESCE(ep.referring_commission_percent, ep2.referring_commission_percent, 0) AS referring_service_percent,
            COALESCE(ep.referring_commission_fixed, ep2.referring_service_fixed_compat, ep2.referring_commission_fixed, 0) AS referring_service_fixed
     FROM studies s
     INNER JOIN patients p ON p.id = s.patient_id
     LEFT JOIN physio_packages pp ON pp.id = s.package_id
     LEFT JOIN exam_presets ep ON ep.id = s.preset_id
     LEFT JOIN (
       SELECT id, modality, study_name, referring_commission_percent, referring_commission_fixed, referring_commission_fixed AS referring_service_fixed_compat
       FROM exam_presets
     ) ep2 ON s.preset_id IS NULL AND ep2.id = (
       SELECT id FROM exam_presets WHERE modality = s.modality AND study_name = s.study_name ORDER BY id ASC LIMIT 1
     )
     WHERE s.status NOT IN ('cancelled', 'rescheduled')
       AND TRIM(COALESCE(p.referring_doctor, '')) = ? COLLATE NOCASE
       ${period.from ? "AND date(s.created_at,'localtime') BETWEEN ? AND ?" : ''}
     ORDER BY s.id ASC`,
    period.from ? [doctorName, period.from, period.to] : [doctorName]
  );

  let totalRevenue = 0;
  let totalCommissionCents = 0;
  const items = rows.map((r) => {
    const calc = computeReferringCaseCommission(contact, r);
    totalRevenue = Math.round((totalRevenue + calc.effective_price) * 100) / 100;
    totalCommissionCents += calc.cents;
    return {
      study_id: r.id,
      ref_code: r.accession_number || `#${r.id}`,
      date: String(r.created_at || '').slice(0, 10),
      patient_name: r.patient_name,
      patient_code: r.patient_code,
      modality: r.modality,
      service_name: r.study_name,
      service_price: calc.effective_price,
      rule_label: calc.rule_label,
      commission_amount: calc.cents / 100,
      settled: false,
      payout_id: null
    };
  });

  return {
    kind: 'referring',
    subject_name: contact.name || doctorName,
    subject_role_label: contact.specialty ? `طبيب محوّل (${contact.specialty})` : 'طبيب محوّل خارجي',
    default_rule_label: contact.commission_type === 'fixed' ? `${contact.commission_value || 0} ج.م` : `${contact.commission_value || 0}%`,
    period_label: periodLabel,
    from: period.from,
    to: period.to,
    items,
    cases_count: items.length,
    total_revenue: totalRevenue,
    total_commission: totalCommissionCents / 100,
    settled_amount: 0,
    unpaid_amount: totalCommissionCents / 100
  };
}

app.get('/api/commissions/statement', requireRoles('admin'), async (req, res) => {
  try {
    const statement = await db.withTransaction((tx) => buildCommissionStatementData(tx, req.query));
    res.json(statement);
  } catch (error) {
    financeFail(res, error, 'تعذر إنشاء كشف حساب المستحقات.');
  }
});

app.get('/api/commissions/statement-pdf', requireRoles('admin'), async (req, res) => {
  try {
    const statement = await db.withTransaction((tx) => buildCommissionStatementData(tx, req.query));
    const settings = await db.getCenterSettings();
    const qr = fs.existsSync(path.join(PUBLIC_DIR, 'qr.png')) ? path.join(PUBLIC_DIR, 'qr.png') : null;
    const letterhead = settings.use_custom_letterhead && settings.print_mode !== 'preprinted_paper'
      ? resolvePublicAssetFile(settings.letterhead_path)
      : null;
    const pdfBytes = await reportDocuments.renderCommissionStatementPdf(
      statement,
      settings,
      qr,
      resolvePublicAssetFile(settings.logo_path),
      letterhead
    );
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Disposition', `inline; filename="commission-statement-${statement.kind}.pdf"`);
    res.type('application/pdf').send(pdfBytes);
  } catch (error) {
    financeFail(res, error, 'تعذر تصدير كشف حساب المستحقات بصيغة PDF.');
  }
});
async function shiftSummary(connection, id) {
  return connection.get(`SELECT s.*,u.full_name AS employee_name,u.username,closer.full_name AS closed_by_name,
    COUNT(p.id) AS payments_count, COALESCE(ROUND(SUM(p.amount),2),0) AS collected_total,
    COALESCE(ROUND(SUM(CASE WHEN p.payment_method='Cash' THEN p.amount ELSE 0 END),2),0) AS cash_total,
    COALESCE(ROUND(SUM(CASE WHEN p.payment_method!='Cash' THEN p.amount ELSE 0 END),2),0) AS electronic_total
    FROM finance_shifts s JOIN users u ON u.id=s.employee_id LEFT JOIN users closer ON closer.id=s.closed_by
    LEFT JOIN (
      SELECT id, shift_id, amount, payment_method FROM study_payments
      UNION ALL
      SELECT id, shift_id, amount, payment_method FROM payments_ledger WHERE study_payment_id IS NULL
    ) p ON p.shift_id=s.id WHERE s.id=? GROUP BY s.id`,[id]);
}
app.get('/api/finance/shifts', requireRoles('admin'), async (req,res) => {
  try {
    const period=financePeriod(req.query),params=[],where=[];
    if(req.query.employee_id!==undefined) {
      const id=parsePositiveId(req.query.employee_id);if(!id) throw financeError(400,'معرّف الموظف غير صالح.');
      where.push('s.employee_id=?');params.push(id);
    }
    // Include every open shift even if opened before the selected date range.
    if(period.from) {where.push("(s.closed_at IS NULL OR date(s.closed_at,'localtime') BETWEEN ? AND ?)");params.push(period.from,period.to);}
    const result=await db.withTransaction(async tx=>{
      const ids=await tx.all(`SELECT s.id FROM finance_shifts s ${where.length?'WHERE '+where.join(' AND '):''} ORDER BY s.id DESC`,params);
      const shifts=[];for(const row of ids) shifts.push(await shiftSummary(tx,row.id));
      const legacy=await tx.get("SELECT COUNT(*) AS payments_count,COALESCE(ROUND(SUM(amount),2),0) AS amount FROM study_payments WHERE kind IN ('legacy','legacy_refund')");
      return {shifts,legacy};
    });
    res.json({...result,...period,message:'الوردية تبدأ تلقائياً بأول حركة مالية وتستمر حتى التقفيل. الإجماليات كامل الوردية؛ التسليم نقدي فقط. الأرصدة السابقة للترحيل غير منسوبة لموظف.'});
  } catch(error) {financeFail(res,error,'تعذر جلب ملخص الورديات.');}
});
// Body: {handed_amount, expected_cash, payments_count, note?}.
// expected_cash and payments_count must match the last GET /api/finance/shifts.
app.post('/api/finance/shifts/:id/close', requireRoles('admin'), async (req,res) => {
  try {
    const id=parsePositiveId(req.params.id);if(!id) throw financeError(400,'معرّف الوردية غير صالح.');
    const handed=financeMoney(req.body.handed_amount,'النقدية المسلّمة'),note=cleanText(req.body.note,300);
    const result=await db.withTransaction(async tx=>{
      const shift=await shiftSummary(tx,id);if(!shift) throw financeError(404,'الوردية غير موجودة.');
      if(shift.closed_at) {
        if(shift.handed_amount===handed && shift.close_note===note) return {...shift,replayed:true};
        throw financeError(409,'تم تقفيل الوردية بالفعل؛ لا يمكن تغييرها.');
      }
      if(req.body.expected_cash===undefined || !Number.isFinite(Number(req.body.expected_cash)) || Math.round(Number(req.body.expected_cash)*100)!==Math.round(shift.cash_total*100)
        || !Number.isInteger(req.body.payments_count) || req.body.payments_count!==shift.payments_count) throw financeError(409,'تغيرت حركات الوردية؛ حدّث الملخص قبل التقفيل.');
      await tx.run(`UPDATE finance_shifts SET closed_at=CURRENT_TIMESTAMP,closed_by=?,expected_cash=?,handed_amount=?,difference=?,close_note=? WHERE id=? AND closed_at IS NULL`,
        [req.user.id,shift.cash_total,handed,Math.round((handed-shift.cash_total)*100)/100,note,id]);
      return shiftSummary(tx,id);
    });
    broadcastEvent('finance:updated',{kind:'shift',shift_id:id});
    res.json({...result,message:'تم تقفيل الوردية نهائياً. التحصيل التالي يبدأ وردية جديدة تلقائياً.'});
  } catch(error) {financeFail(res,error,'تعذر تقفيل الوردية.');}
});

// ─── Physiotherapy Packages & Attendance Wallet ─────────────────────────────

function generateStandaloneReceiptCode(prefix = 'RCP-P') {
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const rand = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `${prefix}-${stamp}-${rand}`;
}

async function ensureOpenShiftForUser(tx, userId) {
  await tx.run(
    `INSERT INTO finance_shifts(employee_id)
     SELECT ? WHERE NOT EXISTS (SELECT 1 FROM finance_shifts WHERE employee_id = ? AND closed_at IS NULL)`,
    [userId, userId]
  );
  const shift = await tx.get(
    `SELECT id FROM finance_shifts WHERE employee_id = ? AND closed_at IS NULL`,
    [userId]
  );
  if (!shift) throw financeError(409, 'تعذر فتح وردية نشطة للموظف الحالي.');
  return shift.id;
}

function enrichPhysioPackage(pkg) {
  if (!pkg) return pkg;
  const remainingSessions = Number(pkg.remaining_sessions) || 0;
  const remainingAmount = Number(pkg.remaining_amount) || 0;
  const lowAlert = pkg.status === 'active' && remainingSessions <= 2;
  return {
    ...pkg,
    low_sessions_alert: lowAlert,
    low_sessions_message: lowAlert
      ? (remainingSessions === 0
        ? 'اكتملت جميع جلسات الباقة — يلزم تجديد الباقة للجلسات القادمة.'
        : `تنبيه: اقتربت الباقة من الانتهاء (متبقي ${remainingSessions} جلسة فقط).`)
      : '',
    has_unpaid_balance: remainingAmount > 0
  };
}

app.get('/api/physio/packages', requireAuth, async (req, res) => {
  try {
    const conditions = [];
    const params = [];
    if (req.query.patient_id) {
      const pid = parsePositiveId(req.query.patient_id);
      if (!pid) return res.status(400).json({ error: 'معرّف المريض غير صالح.' });
      conditions.push('pp.patient_id = ?');
      params.push(pid);
    }
    if (req.query.status && ['active', 'completed', 'cancelled'].includes(req.query.status)) {
      conditions.push('pp.status = ?');
      params.push(req.query.status);
    }
    if (req.query.low_only === '1') {
      conditions.push(`pp.status = 'active' AND pp.remaining_sessions <= 2`);
    }
    if (req.query.q) {
      const like = `%${cleanText(req.query.q, 100)}%`;
      conditions.push(`(p.full_name LIKE ? OR p.phone LIKE ? OR p.patient_code LIKE ? OR pp.package_code LIKE ? OR pp.package_name LIKE ?)`);
      params.push(like, like, like, like, like);
    }
    const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = await db.all(
      `SELECT pp.*,
              p.patient_code, p.full_name, p.age, p.gender, p.phone, p.referring_doctor,
              ce.name AS contracted_entity_name, ce.entity_type AS contracted_entity_type,
              u.full_name AS created_by_name
       FROM physio_packages pp
       INNER JOIN patients p ON p.id = pp.patient_id
       LEFT JOIN contracted_entities ce ON ce.id = pp.contracted_entity_id
       LEFT JOIN users u ON u.id = pp.created_by
       ${whereClause}
       ORDER BY pp.id DESC
       LIMIT 300`,
      params
    );
    res.json({ packages: rows.map(enrichPhysioPackage) });
  } catch (err) {
    financeFail(res, err, 'تعذر جلب باقات جلسات العلاج الطبيعي.');
  }
});

app.post('/api/physio/packages', requireRoles('reception', 'admin'), async (req, res) => {
  try {
    const licenseState = await db.getSystemLicenseState();
    if (!licenseState.is_active) {
      return res.status(403).json({
        error: licenseState.message || 'يلزم تفعيل ترخيص المنظومة على هذا الجهاز للمتابعة.',
        code: 'LICENSE_REQUIRED',
        hardware_id: licenseState.hardware_id
      });
    }
    if (!licenseState.capabilities || !licenseState.capabilities.physioRehab) {
      return res.status(403).json({
        error: `باقات جلسات العلاج الطبيعي غير متاحة ضمن ترخيص المنشأة الحالي (${licenseState.facility_mode_label_ar}).`,
        code: 'CAPABILITY_NOT_LICENSED'
      });
    }

    const package_name = cleanText(req.body.package_name, 200);
    if (!package_name) return res.status(400).json({ error: 'اسم باقة الجلسات مطلوب.' });
    const diagnosis_notes = cleanText(req.body.diagnosis_notes || '', 500);
    const total_sessions = parseInt(req.body.total_sessions, 10);
    if (!Number.isInteger(total_sessions) || total_sessions < 1 || total_sessions > 365) {
      return res.status(400).json({ error: 'عدد جلسات الباقة يجب أن يكون رقماً صحيحاً بين 1 و 365.' });
    }
    const total_amount = financeMoney(
      req.body.total_amount !== undefined && req.body.total_amount !== '' ? req.body.total_amount : req.body.price,
      'إجمالي قيمة الباقة'
    );
    const paid_amount = financeMoney(
      req.body.paid_amount !== undefined && req.body.paid_amount !== '' ? req.body.paid_amount : total_amount,
      'المبلغ المدفوع'
    );
    if (paid_amount > total_amount) {
      return res.status(400).json({ error: 'المبلغ المدفوع لا يمكن أن يزيد عن إجمالي قيمة الباقة.' });
    }
    const remaining_amount = Math.max(0, Math.round((total_amount - paid_amount) * 100) / 100);
    const payment_method = ALLOWED_PAYMENT_METHODS.includes(req.body.payment_method) ? req.body.payment_method : 'Cash';
    const rawEntityId = req.body.contracted_entity_id !== undefined && req.body.contracted_entity_id !== '' && req.body.contracted_entity_id !== null
      ? parsePositiveId(req.body.contracted_entity_id)
      : null;
    if (req.body.contracted_entity_id && !rawEntityId) {
      return res.status(400).json({ error: 'معرّف الجهة المتعاقدة غير صالح.' });
    }
    const debtor_type = rawEntityId ? 'entity' : (req.body.debtor_type === 'entity' ? 'entity' : 'patient');
    if (debtor_type === 'entity' && !rawEntityId) {
      return res.status(400).json({ error: 'يرجى اختيار الجهة المتعاقدة عند قيد المديونية على شركة أو طبيب.' });
    }
    const checkInNow = Boolean(req.body.check_in_now);

    const out = await db.withTransaction(async (tx) => {
      if (rawEntityId) {
        const entityExists = await tx.get(`SELECT id FROM contracted_entities WHERE id = ?`, [rawEntityId]);
        if (!entityExists) throw financeError(404, 'الجهة المتعاقدة غير موجودة.');
      }

      let patientId = req.body.patient_id ? parsePositiveId(req.body.patient_id) : null;
      if (req.body.patient_id && !patientId) throw financeError(400, 'معرّف المريض غير صالح.');

      if (patientId) {
        const existingPatient = await tx.get(`SELECT * FROM patients WHERE id = ?`, [patientId]);
        if (!existingPatient) throw financeError(404, 'المريض غير موجود.');
        const updatedDoc = req.body.referring_doctor !== undefined
          ? cleanText(req.body.referring_doctor, 120)
          : existingPatient.referring_doctor;
        const updatedPhone = req.body.phone !== undefined && cleanText(req.body.phone, 40)
          ? cleanText(req.body.phone, 40)
          : existingPatient.phone;
        await tx.run(`UPDATE patients SET referring_doctor = ?, phone = ? WHERE id = ?`, [updatedDoc, updatedPhone, patientId]);
      } else {
        const full_name = cleanText(req.body.full_name || req.body.patient_name, 150);
        if (!full_name) throw financeError(400, 'اسم المريض مطلوب لحجز الباقة.');
        const ageRaw = req.body.age ?? req.body.patient_age;
        let age = null;
        if (ageRaw !== undefined && ageRaw !== null && ageRaw !== '') {
          const parsedAge = parseInt(ageRaw, 10);
          if (Number.isNaN(parsedAge) || parsedAge < 0 || parsedAge > 150) throw financeError(400, 'السن غير صالح.');
          age = parsedAge;
        }
        const gender = (req.body.gender || req.body.patient_gender) === 'أنثى' ? 'أنثى' : 'ذكر';
        const phone = cleanText(req.body.phone, 40);
        const referring_doctor = cleanText(req.body.referring_doctor, 120);
        const patient_code = await db.generatePatientCode(tx);
        const patRes = await tx.run(
          `INSERT INTO patients (patient_code, full_name, age, gender, phone, referring_doctor)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [patient_code, full_name, age, gender, phone, referring_doctor]
        );
        patientId = patRes.lastID;
      }

      const package_code = await db.generatePackageCode(tx);
      const used_sessions = checkInNow ? 1 : 0;
      const remaining_sessions = total_sessions - used_sessions;
      const pkgStatus = remaining_sessions === 0 ? 'completed' : 'active';

      const pkgRes = await tx.run(
        `INSERT INTO physio_packages (
          package_code, patient_id, package_name, diagnosis_notes,
          total_sessions, used_sessions, remaining_sessions,
          total_amount, paid_amount, remaining_amount,
          debtor_type, contracted_entity_id, status, created_by
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          package_code, patientId, package_name, diagnosis_notes,
          total_sessions, used_sessions, remaining_sessions,
          total_amount, paid_amount, remaining_amount,
          debtor_type, rawEntityId, pkgStatus, req.user.id
        ]
      );
      const packageId = pkgRes.lastID;

      let receipt = null;
      if (paid_amount > 0) {
        const shiftId = await ensureOpenShiftForUser(tx, req.user.id);
        const receiptNumber = generateStandaloneReceiptCode('RCP-P');
        const ledgerRes = await tx.run(
          `INSERT INTO payments_ledger (
            receipt_number, package_id, contracted_entity_id, debtor_type,
            amount, payment_method, entry_kind, collected_by, collected_by_name, shift_id, notes
          ) VALUES (?, ?, ?, ?, ?, ?, 'initial', ?, ?, ?, ?)`,
          [
            receiptNumber, packageId, rawEntityId, debtor_type,
            paid_amount, payment_method, req.user.id,
            req.user.full_name || req.user.username, shiftId,
            `دفعة حجز باقة: ${package_name}`
          ]
        );
        receipt = await tx.get(`SELECT * FROM payments_ledger WHERE id = ?`, [ledgerRes.lastID]);
      }

      let checkedInStudy = null;
      if (checkInNow) {
        const accession = await db.generateAccessionNumber(tx);
        const sessionLabel = `جلسة 1 من ${total_sessions}`;
        const studyName = `${package_name} — (${sessionLabel})`;
        const clinicalJson = sanitizeClinicalDataJson({
          department: 'physio',
          session_label: sessionLabel,
          physio_diagnosis: diagnosis_notes
        });
        const stRes = await tx.run(
          `INSERT INTO studies (
            accession_number, patient_id, modality, study_name,
            price, total_amount, original_price, discount_amount, paid_amount, remaining_amount,
            debtor_type, contracted_entity_id, package_id, payment_method, status, clinical_data_json, technician_notes
          ) VALUES (?, ?, 'PHYSIO', ?, 0, 0, 0, 0, 0, 0, ?, ?, ?, ?, 'waiting', ?, ?)`,
          [accession, patientId, studyName, debtor_type, rawEntityId, packageId, payment_method, clinicalJson, diagnosis_notes]
        );
        const uid = studyInstanceUidFor({ id: stRes.lastID, accession_number: accession });
        await tx.run(`UPDATE studies SET study_instance_uid = ? WHERE id = ?`, [uid, stRes.lastID]);
        await logStudyTransition(tx, { id: stRes.lastID, status: null }, req.user, 'waiting', 'register');
        checkedInStudy = await tx.get(
          `SELECT s.*, p.patient_code, p.full_name, p.age, p.gender, p.phone, p.referring_doctor,
                  pp.package_code, pp.package_name, pp.total_sessions AS package_total_sessions,
                  pp.used_sessions AS package_used_sessions, pp.remaining_sessions AS package_remaining_sessions,
                  pp.remaining_amount AS package_remaining_amount
           FROM studies s
           INNER JOIN patients p ON p.id = s.patient_id
           LEFT JOIN physio_packages pp ON pp.id = s.package_id
           WHERE s.id = ?`,
          [stRes.lastID]
        );
      }

      await db.createAuditLog({
        study_id: checkedInStudy ? checkedInStudy.id : null,
        action_type: 'edit',
        old_values: '{}',
        new_values: JSON.stringify({
          package_id: packageId,
          package_code,
          package_name,
          total_sessions,
          total_amount,
          paid_amount,
          remaining_amount,
          debtor_type,
          contracted_entity_id: rawEntityId
        }),
        reason: 'physio_package_created',
        changed_by: req.user.id,
        approved_by: null
      }, tx);

      const pkgRow = await tx.get(
        `SELECT pp.*, p.patient_code, p.full_name, p.age, p.gender, p.phone, p.referring_doctor,
                ce.name AS contracted_entity_name, ce.entity_type AS contracted_entity_type
         FROM physio_packages pp
         INNER JOIN patients p ON p.id = pp.patient_id
         LEFT JOIN contracted_entities ce ON ce.id = pp.contracted_entity_id
         WHERE pp.id = ?`,
        [packageId]
      );
      return { package: enrichPhysioPackage(pkgRow), receipt, study: checkedInStudy ? attachStudyFolderMeta(checkedInStudy) : null };
    });

    broadcastEvent('physio:updated', { package_id: out.package.id });
    if (out.study) {
      broadcastEvent('study:created', {
        study_id: out.study.id,
        accession_number: out.study.accession_number,
        full_name: out.study.full_name,
        modality: 'PHYSIO',
        study_name: out.study.study_name,
        status: 'waiting'
      });
    }
    res.status(201).json({
      ...out,
      message: `تم حجز باقة (${out.package.package_name}) بنجاح — المتبقي ${out.package.remaining_sessions} جلسة.`
    });
  } catch (err) {
    financeFail(res, err, 'تعذر حجز باقة الجلسات.');
  }
});

app.post('/api/physio/packages/:id/check-in', requireRoles('reception', 'admin'), async (req, res) => {
  try {
    const id = parsePositiveId(req.params.id);
    if (!id) return res.status(400).json({ error: 'معرّف الباقة غير صالح.' });

    const licenseState = await db.getSystemLicenseState();
    if (!licenseState.is_active) {
      return res.status(403).json({
        error: licenseState.message || 'يلزم تفعيل ترخيص المنظومة للمتابعة.',
        code: 'LICENSE_REQUIRED',
        hardware_id: licenseState.hardware_id
      });
    }
    if (!licenseState.capabilities || !licenseState.capabilities.physioRehab) {
      return res.status(403).json({
        error: 'قسم العلاج الطبيعي غير مفعل في الترخيص الحالي.',
        code: 'CAPABILITY_NOT_LICENSED'
      });
    }

    const sessionNotes = cleanText(req.body.notes || '', 400);

    const out = await db.withTransaction(async (tx) => {
      const pkg = await tx.get(`SELECT * FROM physio_packages WHERE id = ?`, [id]);
      if (!pkg) throw financeError(404, 'باقة الجلسات غير موجودة.');
      if (pkg.status === 'cancelled') throw financeError(409, 'هذه الباقة ملغاة ولا يمكن خصم جلسات منها.');
      if (pkg.remaining_sessions <= 0 || pkg.status === 'completed') {
        throw financeError(409, 'تم استهلاك جميع جلسات الباقة بالكامل (الرصيد المتبقي 0 جلسة). يرجى حجز باقة جديدة.');
      }

      const newUsed = pkg.used_sessions + 1;
      const newRemaining = pkg.remaining_sessions - 1;
      const newStatus = newRemaining === 0 ? 'completed' : 'active';

      await tx.run(
        `UPDATE physio_packages
         SET used_sessions = ?, remaining_sessions = ?, status = ?, updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`,
        [newUsed, newRemaining, newStatus, id]
      );

      const accession = await db.generateAccessionNumber(tx);
      const sessionLabel = `جلسة ${newUsed} من ${pkg.total_sessions}`;
      const studyName = `${pkg.package_name} — (${sessionLabel})`;
      const clinicalJson = sanitizeClinicalDataJson({
        department: 'physio',
        session_label: sessionLabel,
        physio_diagnosis: pkg.diagnosis_notes || ''
      });
      let physioProviderId = null;
      if (req.body.performing_provider_id !== undefined && req.body.performing_provider_id !== '' && req.body.performing_provider_id !== null) {
        const parsedProv = parsePositiveId(req.body.performing_provider_id);
        if (!parsedProv) throw financeError(400, 'معرّف أخصائي العلاج الطبيعي غير صالح.');
        const provRow = await tx.get(`SELECT id FROM users WHERE id = ? AND role IN ('doctor', 'admin')`, [parsedProv]);
        if (!provRow) throw financeError(404, 'أخصائي العلاج الطبيعي غير موجود.');
        physioProviderId = parsedProv;
      }

      const stRes = await tx.run(
        `INSERT INTO studies (
          accession_number, patient_id, modality, study_name,
          price, total_amount, original_price, discount_amount, paid_amount, remaining_amount,
          debtor_type, contracted_entity_id, package_id, payment_method, status, clinical_data_json, technician_notes,
          performing_provider_id, assigned_doctor_id
        ) VALUES (?, ?, 'PHYSIO', ?, 0, 0, 0, 0, 0, 0, ?, ?, ?, 'Cash', 'waiting', ?, ?, ?, ?)`,
        [
          accession, pkg.patient_id, studyName,
          pkg.debtor_type || 'patient', pkg.contracted_entity_id, pkg.id,
          clinicalJson, sessionNotes || pkg.diagnosis_notes || '',
          physioProviderId, physioProviderId
        ]
      );
      const uid = studyInstanceUidFor({ id: stRes.lastID, accession_number: accession });
      await tx.run(`UPDATE studies SET study_instance_uid = ? WHERE id = ?`, [uid, stRes.lastID]);
      await logStudyTransition(tx, { id: stRes.lastID, status: null }, req.user, 'waiting', 'register');

      await db.createAuditLog({
        study_id: stRes.lastID,
        action_type: 'edit',
        old_values: JSON.stringify({ used_sessions: pkg.used_sessions, remaining_sessions: pkg.remaining_sessions }),
        new_values: JSON.stringify({ package_id: pkg.id, package_code: pkg.package_code, used_sessions: newUsed, remaining_sessions: newRemaining }),
        reason: 'physio_session_checkin',
        changed_by: req.user.id,
        approved_by: null
      }, tx);

      const updatedPkg = await tx.get(
        `SELECT pp.*, p.patient_code, p.full_name, p.age, p.gender, p.phone, p.referring_doctor,
                ce.name AS contracted_entity_name, ce.entity_type AS contracted_entity_type
         FROM physio_packages pp
         INNER JOIN patients p ON p.id = pp.patient_id
         LEFT JOIN contracted_entities ce ON ce.id = pp.contracted_entity_id
         WHERE pp.id = ?`,
        [id]
      );
      const createdStudy = await tx.get(
        `SELECT s.*, p.patient_code, p.full_name, p.age, p.gender, p.phone, p.referring_doctor,
                pp.package_code, pp.package_name, pp.total_sessions AS package_total_sessions,
                pp.used_sessions AS package_used_sessions, pp.remaining_sessions AS package_remaining_sessions,
                pp.remaining_amount AS package_remaining_amount
         FROM studies s
         INNER JOIN patients p ON p.id = s.patient_id
         LEFT JOIN physio_packages pp ON pp.id = s.package_id
         WHERE s.id = ?`,
        [stRes.lastID]
      );
      return {
        package: enrichPhysioPackage(updatedPkg),
        study: attachStudyFolderMeta(createdStudy)
      };
    });

    broadcastEvent('physio:updated', { package_id: out.package.id });
    broadcastEvent('study:created', {
      study_id: out.study.id,
      accession_number: out.study.accession_number,
      full_name: out.study.full_name,
      modality: 'PHYSIO',
      study_name: out.study.study_name,
      status: 'waiting'
    });

    const rem = out.package.remaining_sessions;
    const lowAlert = rem <= 2;
    res.status(201).json({
      ...out,
      low_sessions_alert: lowAlert,
      alert_message: rem === 0
        ? 'تنبيه: هذه آخر جلسة في الباقة (المتبقي 0 جلسة) — يرجى إخطار المريض بتجديد الباقة.'
        : (lowAlert ? `تنبيه: اقتربت الباقة من الانتهاء — متبقي ${rem} جلسة فقط!` : ''),
      message: `تم تسجيل حضور الجلسة (${out.package.used_sessions}/${out.package.total_sessions}) وإرسال الحالة لشاشة الأخصائي.`
    });
  } catch (err) {
    financeFail(res, err, 'تعذر تسجيل حضور الجلسة.');
  }
});

// ─── Unified Debts, Installments & Contracted Entities Ledger ───────────────

app.get('/api/contracted-entities', requireAuth, async (req, res) => {
  try {
    const activeOnly = req.query.active_only === '1';
    const rows = await db.all(
      `SELECT ce.*,
              COALESCE((SELECT ROUND(SUM(s.remaining_amount), 2) FROM studies s WHERE s.contracted_entity_id = ce.id AND s.status NOT IN ('cancelled', 'rescheduled')), 0) +
              COALESCE((SELECT ROUND(SUM(pp.remaining_amount), 2) FROM physio_packages pp WHERE pp.contracted_entity_id = ce.id AND pp.status != 'cancelled'), 0) AS open_balance
       FROM contracted_entities ce
       ${activeOnly ? 'WHERE ce.is_active = 1' : ''}
       ORDER BY ce.name ASC`
    );
    res.json({ entities: rows });
  } catch (err) {
    financeFail(res, err, 'تعذر جلب الجهات المتعاقدة.');
  }
});

app.post('/api/contracted-entities', requireRoles('admin', 'reception'), async (req, res) => {
  try {
    const name = cleanText(req.body.name, 160);
    if (!name) return res.status(400).json({ error: 'اسم الجهة المتعاقدة مطلوب.' });
    const entity_type = ALLOWED_ENTITY_TYPES.includes(req.body.entity_type) ? req.body.entity_type : 'company';
    const contact_person = cleanText(req.body.contact_person || '', 120);
    const phone = cleanText(req.body.phone || '', 40);
    const discount_percent = req.body.discount_percent !== undefined && req.body.discount_percent !== ''
      ? financeMoney(req.body.discount_percent, 'نسبة الخصم')
      : 0;
    if (discount_percent > 100) return res.status(400).json({ error: 'نسبة الخصم لا تزيد عن 100%.' });
    const notes = cleanText(req.body.notes || '', 400);

    const existing = await db.get(`SELECT id FROM contracted_entities WHERE name = ? COLLATE NOCASE`, [name]);
    if (existing) return res.status(409).json({ error: 'يوجد جهة متعاقدة مسجلة بنفس الاسم مسبقاً.' });

    const result = await db.run(
      `INSERT INTO contracted_entities (name, entity_type, contact_person, phone, discount_percent, notes)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [name, entity_type, contact_person, phone, discount_percent, notes]
    );
    const created = await db.get(`SELECT * FROM contracted_entities WHERE id = ?`, [result.lastID]);
    res.status(201).json({ entity: created, message: 'تم تسجيل الجهة المتعاقدة بنجاح.' });
  } catch (err) {
    financeFail(res, err, 'تعذر حفظ الجهة المتعاقدة.');
  }
});

app.put('/api/contracted-entities/:id', requireRoles('admin'), async (req, res) => {
  try {
    const id = parsePositiveId(req.params.id);
    if (!id) return res.status(400).json({ error: 'معرّف الجهة غير صالح.' });
    const existing = await db.get(`SELECT * FROM contracted_entities WHERE id = ?`, [id]);
    if (!existing) return res.status(404).json({ error: 'الجهة المتعاقدة غير موجودة.' });

    const name = req.body.name !== undefined ? cleanText(req.body.name, 160) : existing.name;
    if (!name) return res.status(400).json({ error: 'اسم الجهة مطلوب.' });
    const entity_type = req.body.entity_type !== undefined && ALLOWED_ENTITY_TYPES.includes(req.body.entity_type)
      ? req.body.entity_type
      : existing.entity_type;
    const contact_person = req.body.contact_person !== undefined ? cleanText(req.body.contact_person, 120) : existing.contact_person;
    const phone = req.body.phone !== undefined ? cleanText(req.body.phone, 40) : existing.phone;
    const discount_percent = req.body.discount_percent !== undefined
      ? financeMoney(req.body.discount_percent, 'نسبة الخصم')
      : existing.discount_percent;
    if (discount_percent > 100) return res.status(400).json({ error: 'نسبة الخصم لا تزيد عن 100%.' });
    const notes = req.body.notes !== undefined ? cleanText(req.body.notes, 400) : existing.notes;
    const is_active = req.body.is_active !== undefined ? (req.body.is_active ? 1 : 0) : existing.is_active;

    await db.run(
      `UPDATE contracted_entities
       SET name = ?, entity_type = ?, contact_person = ?, phone = ?, discount_percent = ?, notes = ?, is_active = ?, updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [name, entity_type, contact_person, phone, discount_percent, notes, is_active, id]
    );
    res.json({ entity: await db.get(`SELECT * FROM contracted_entities WHERE id = ?`, [id]), message: 'تم تحديث بيانات الجهة المتعاقدة.' });
  } catch (err) {
    financeFail(res, err, 'تعذر تعديل الجهة المتعاقدة.');
  }
});

app.get('/api/debts/open', requireRoles('reception', 'admin'), async (req, res) => {
  try {
    const debtorType = ['patient', 'entity'].includes(req.query.debtor_type) ? req.query.debtor_type : '';
    const entityId = req.query.contracted_entity_id ? parsePositiveId(req.query.contracted_entity_id) : null;
    const q = req.query.q ? `%${cleanText(req.query.q, 100)}%` : '';

    const studyConds = [`s.status NOT IN ('cancelled', 'rescheduled')`, `ROUND(s.remaining_amount, 2) > 0`];
    const studyParams = [];
    const pkgConds = [`pp.status != 'cancelled'`, `ROUND(pp.remaining_amount, 2) > 0`];
    const pkgParams = [];

    if (debtorType) {
      studyConds.push(`s.debtor_type = ?`);
      studyParams.push(debtorType);
      pkgConds.push(`pp.debtor_type = ?`);
      pkgParams.push(debtorType);
    }
    if (entityId) {
      studyConds.push(`s.contracted_entity_id = ?`);
      studyParams.push(entityId);
      pkgConds.push(`pp.contracted_entity_id = ?`);
      pkgParams.push(entityId);
    }
    if (q) {
      studyConds.push(`(p.full_name LIKE ? OR p.phone LIKE ? OR p.patient_code LIKE ? OR s.accession_number LIKE ? OR s.study_name LIKE ? OR COALESCE(ce.name, '') LIKE ?)`);
      studyParams.push(q, q, q, q, q, q);
      pkgConds.push(`(p.full_name LIKE ? OR p.phone LIKE ? OR p.patient_code LIKE ? OR pp.package_code LIKE ? OR pp.package_name LIKE ? OR COALESCE(ce.name, '') LIKE ?)`);
      pkgParams.push(q, q, q, q, q, q);
    }

    const items = await db.all(
      `SELECT * FROM (
        SELECT
          'study' AS item_type,
          s.id AS item_id,
          s.id AS study_id,
          NULL AS package_id,
          s.accession_number AS ref_code,
          s.modality,
          s.study_name AS service_name,
          CASE WHEN ROUND(s.total_amount, 2) > 0 THEN s.total_amount ELSE s.price END AS total_amount,
          s.paid_amount,
          s.remaining_amount,
          s.debtor_type,
          s.contracted_entity_id,
          ce.name AS contracted_entity_name,
          ce.entity_type AS contracted_entity_type,
          p.id AS patient_id,
          p.patient_code,
          p.full_name AS patient_name,
          p.phone AS patient_phone,
          s.created_at
        FROM studies s
        INNER JOIN patients p ON p.id = s.patient_id
        LEFT JOIN contracted_entities ce ON ce.id = s.contracted_entity_id
        WHERE ${studyConds.join(' AND ')}
        UNION ALL
        SELECT
          'package' AS item_type,
          pp.id AS item_id,
          NULL AS study_id,
          pp.id AS package_id,
          pp.package_code AS ref_code,
          'PHYSIO' AS modality,
          pp.package_name || ' (' || pp.used_sessions || '/' || pp.total_sessions || ' جلسة)' AS service_name,
          pp.total_amount,
          pp.paid_amount,
          pp.remaining_amount,
          pp.debtor_type,
          pp.contracted_entity_id,
          ce.name AS contracted_entity_name,
          ce.entity_type AS contracted_entity_type,
          p.id AS patient_id,
          p.patient_code,
          p.full_name AS patient_name,
          p.phone AS patient_phone,
          pp.created_at
        FROM physio_packages pp
        INNER JOIN patients p ON p.id = pp.patient_id
        LEFT JOIN contracted_entities ce ON ce.id = pp.contracted_entity_id
        WHERE ${pkgConds.join(' AND ')}
      )
      ORDER BY created_at DESC
      LIMIT 500`,
      [...studyParams, ...pkgParams]
    );

    const summaryRow = await db.get(
      `SELECT
        COALESCE(ROUND(SUM(CASE WHEN debtor_type = 'patient' THEN remaining_amount ELSE 0 END), 2), 0) AS patient_debts_total,
        COALESCE(SUM(CASE WHEN debtor_type = 'patient' THEN 1 ELSE 0 END), 0) AS patient_debts_count,
        COALESCE(ROUND(SUM(CASE WHEN debtor_type = 'entity' THEN remaining_amount ELSE 0 END), 2), 0) AS entity_claims_total,
        COALESCE(SUM(CASE WHEN debtor_type = 'entity' THEN 1 ELSE 0 END), 0) AS entity_claims_count
       FROM (
         SELECT debtor_type, remaining_amount FROM studies WHERE status NOT IN ('cancelled', 'rescheduled') AND ROUND(remaining_amount, 2) > 0
         UNION ALL
         SELECT debtor_type, remaining_amount FROM physio_packages WHERE status != 'cancelled' AND ROUND(remaining_amount, 2) > 0
       )`
    );

    res.json({
      items,
      summary: {
        patient_debts_total: Number(summaryRow?.patient_debts_total || 0),
        patient_debts_count: Number(summaryRow?.patient_debts_count || 0),
        entity_claims_total: Number(summaryRow?.entity_claims_total || 0),
        entity_claims_count: Number(summaryRow?.entity_claims_count || 0),
        total_open_receivables: Math.round(((Number(summaryRow?.patient_debts_total || 0)) + (Number(summaryRow?.entity_claims_total || 0))) * 100) / 100
      }
    });
  } catch (err) {
    financeFail(res, err, 'تعذر جلب سجل المديونيات المفتوحة.');
  }
});

app.post('/api/debts/collect', requireRoles('reception', 'admin'), async (req, res) => {
  try {
    const studyId = req.body.study_id ? parsePositiveId(req.body.study_id) : null;
    const packageId = req.body.package_id ? parsePositiveId(req.body.package_id) : null;
    if ((!studyId && !packageId) || (studyId && packageId)) {
      return res.status(400).json({ error: 'يرجى تحديد الفحص أو الباقة المراد تحصيل الدفعة لها.' });
    }

    const amount = financeMoney(req.body.amount, 'مبلغ الدفعة المحصلة');
    if (amount <= 0) return res.status(400).json({ error: 'مبلغ التحصيل يجب أن يكون أكبر من صفر.' });
    const payment_method = ALLOWED_PAYMENT_METHODS.includes(req.body.payment_method)
      ? req.body.payment_method
      : 'Cash';
    const notes = cleanText(req.body.notes || '', 300);

    const result = await db.withTransaction(async (tx) => {
      if (studyId) {
        const study = await tx.get(
          `SELECT s.*, p.full_name AS patient_name, p.patient_code, p.phone AS patient_phone,
                  ce.name AS contracted_entity_name
           FROM studies s
           INNER JOIN patients p ON p.id = s.patient_id
           LEFT JOIN contracted_entities ce ON ce.id = s.contracted_entity_id
           WHERE s.id = ?`,
          [studyId]
        );
        if (!study) throw financeError(404, 'الفحص غير موجود.');
        if (study.status === 'cancelled') throw financeError(409, 'لا يمكن تحصيل دفعة لفحص ملغى.');
        const currentRemaining = Math.round((Number(study.remaining_amount) || 0) * 100) / 100;
        if (currentRemaining <= 0) throw financeError(409, 'تم سداد هذا الفحص بالكامل مسبقاً.');
        if (amount > currentRemaining) {
          throw financeError(400, `مبلغ الدفعة (${amount}) يتجاوز المتبقي المستحق (${currentRemaining}).`);
        }

        const nextPaid = Math.round(((Number(study.paid_amount) || 0) + amount) * 100) / 100;
        const nextRemaining = Math.max(0, Math.round((currentRemaining - amount) * 100) / 100);

        // Updating studies.paid_amount atomically opens/uses req.user.id's active finance_shift,
        // appends to study_payments, and mirrors to payments_ledger via SQLite triggers.
        await tx.run(
          `UPDATE studies
           SET paid_amount = ?, remaining_amount = ?, payment_method = ?, collected_by = ?
           WHERE id = ?`,
          [nextPaid, nextRemaining, payment_method, req.user.id, studyId]
        );

        const ledgerEntry = await tx.get(
          `SELECT * FROM payments_ledger WHERE study_id = ? ORDER BY id DESC LIMIT 1`,
          [studyId]
        );

        await db.createAuditLog({
          study_id: studyId,
          action_type: 'edit',
          old_values: JSON.stringify({ paid_amount: study.paid_amount, remaining_amount: study.remaining_amount }),
          new_values: JSON.stringify({
            paid_amount: nextPaid,
            remaining_amount: nextRemaining,
            collected_installment: amount,
            payment_method,
            receipt_number: ledgerEntry ? ledgerEntry.receipt_number : null,
            shift_id: ledgerEntry ? ledgerEntry.shift_id : null,
            collector_name: req.user.full_name || req.user.username,
            notes
          }),
          reason: 'debt_installment_collected',
          changed_by: req.user.id,
          approved_by: null
        }, tx);

        return {
          item_type: 'study',
          receipt: {
            ...(ledgerEntry || {}),
            patient_name: study.patient_name,
            patient_code: study.patient_code,
            patient_phone: study.patient_phone,
            ref_code: study.accession_number,
            service_name: study.study_name,
            contracted_entity_name: study.contracted_entity_name || '',
            total_amount: Number(study.total_amount || study.price || 0),
            paid_amount_after: nextPaid,
            remaining_amount_after: nextRemaining,
            notes
          }
        };
      }

      // Package installment collection
      const pkg = await tx.get(
        `SELECT pp.*, p.full_name AS patient_name, p.patient_code, p.phone AS patient_phone,
                ce.name AS contracted_entity_name
         FROM physio_packages pp
         INNER JOIN patients p ON p.id = pp.patient_id
         LEFT JOIN contracted_entities ce ON ce.id = pp.contracted_entity_id
         WHERE pp.id = ?`,
        [packageId]
      );
      if (!pkg) throw financeError(404, 'باقة الجلسات غير موجودة.');
      if (pkg.status === 'cancelled') throw financeError(409, 'لا يمكن تحصيل دفعة لباقة ملغاة.');
      const currentRemaining = Math.round((Number(pkg.remaining_amount) || 0) * 100) / 100;
      if (currentRemaining <= 0) throw financeError(409, 'تم سداد قيمة هذه الباقة بالكامل مسبقاً.');
      if (amount > currentRemaining) {
        throw financeError(400, `مبلغ الدفعة (${amount}) يتجاوز المتبقي على الباقة (${currentRemaining}).`);
      }

      const nextPaid = Math.round(((Number(pkg.paid_amount) || 0) + amount) * 100) / 100;
      const nextRemaining = Math.max(0, Math.round((currentRemaining - amount) * 100) / 100);
      const shiftId = await ensureOpenShiftForUser(tx, req.user.id);
      const receiptNumber = generateStandaloneReceiptCode('RCP-P');
      const entryKind = pkg.debtor_type === 'entity' ? 'entity_settlement' : 'installment';

      await tx.run(
        `UPDATE physio_packages
         SET paid_amount = ?, remaining_amount = ?, updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`,
        [nextPaid, nextRemaining, packageId]
      );

      const ledgerRes = await tx.run(
        `INSERT INTO payments_ledger (
          receipt_number, package_id, contracted_entity_id, debtor_type,
          amount, payment_method, entry_kind, collected_by, collected_by_name, shift_id, notes
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          receiptNumber, packageId, pkg.contracted_entity_id, pkg.debtor_type || 'patient',
          amount, payment_method, entryKind, req.user.id,
          req.user.full_name || req.user.username, shiftId,
          notes || `تحصيل قسط باقة: ${pkg.package_name}`
        ]
      );
      const ledgerEntry = await tx.get(`SELECT * FROM payments_ledger WHERE id = ?`, [ledgerRes.lastID]);

      await db.createAuditLog({
        study_id: null,
        action_type: 'edit',
        old_values: JSON.stringify({ package_id: packageId, paid_amount: pkg.paid_amount, remaining_amount: pkg.remaining_amount }),
        new_values: JSON.stringify({
          package_id: packageId,
          package_code: pkg.package_code,
          paid_amount: nextPaid,
          remaining_amount: nextRemaining,
          collected_installment: amount,
          payment_method,
          receipt_number: receiptNumber,
          shift_id: shiftId,
          collector_name: req.user.full_name || req.user.username,
          notes
        }),
        reason: 'debt_installment_collected',
        changed_by: req.user.id,
        approved_by: null
      }, tx);

      return {
        item_type: 'package',
        receipt: {
          ...(ledgerEntry || {}),
          patient_name: pkg.patient_name,
          patient_code: pkg.patient_code,
          patient_phone: pkg.patient_phone,
          ref_code: pkg.package_code,
          service_name: pkg.package_name,
          contracted_entity_name: pkg.contracted_entity_name || '',
          total_amount: Number(pkg.total_amount || 0),
          paid_amount_after: nextPaid,
          remaining_amount_after: nextRemaining,
          notes
        }
      };
    });

    broadcastEvent('finance:updated', { kind: 'debt_collected', study_id: studyId, package_id: packageId });
    if (studyId) broadcastEvent('study:updated', { study_id: studyId });
    if (packageId) broadcastEvent('physio:updated', { package_id: packageId });

    res.status(201).json({
      ...result,
      message: `تم تحصيل دفعة بقيمة ${amount} ج.م بنجاح وإضافتها لوردية (${req.user.full_name || req.user.username}).`
    });
  } catch (err) {
    financeFail(res, err, 'تعذر تسجيل تحصيل الدفعة.');
  }
});

app.get('/api/debts/ledger', requireRoles('reception', 'admin'), async (req, res) => {
  try {
    const period = financePeriod(req.query);
    const conds = [`pl.entry_kind NOT IN ('legacy', 'legacy_refund')`];
    const params = [];
    if (period.from) {
      conds.push(`date(pl.created_at, 'localtime') BETWEEN ? AND ?`);
      params.push(period.from, period.to);
    }
    if (req.query.debtor_type && ['patient', 'entity'].includes(req.query.debtor_type)) {
      conds.push(`pl.debtor_type = ?`);
      params.push(req.query.debtor_type);
    }
    if (req.query.contracted_entity_id) {
      const eid = parsePositiveId(req.query.contracted_entity_id);
      if (!eid) return res.status(400).json({ error: 'معرّف الجهة غير صالح.' });
      conds.push(`pl.contracted_entity_id = ?`);
      params.push(eid);
    }

    const rows = await db.all(
      `SELECT pl.*,
              COALESCE(u.full_name, pl.collected_by_name) AS collector_full_name,
              COALESCE(s.accession_number, pp.package_code) AS ref_code,
              COALESCE(s.study_name, pp.package_name) AS service_name,
              p.full_name AS patient_name,
              p.patient_code,
              ce.name AS contracted_entity_name
       FROM payments_ledger pl
       LEFT JOIN users u ON u.id = pl.collected_by
       LEFT JOIN studies s ON s.id = pl.study_id
       LEFT JOIN physio_packages pp ON pp.id = pl.package_id
       LEFT JOIN patients p ON p.id = COALESCE(s.patient_id, pp.patient_id)
       LEFT JOIN contracted_entities ce ON ce.id = pl.contracted_entity_id
       WHERE ${conds.join(' AND ')}
       ORDER BY pl.id DESC
       LIMIT 300`,
      params
    );

    const periodSum = await db.get(
      `SELECT COALESCE(ROUND(SUM(pl.amount), 2), 0) AS collected_total,
              COUNT(*) AS movements_count
       FROM payments_ledger pl
       WHERE ${conds.join(' AND ')}`,
      params
    );

    const openSummary = await db.get(
      `SELECT
        COALESCE(ROUND(SUM(CASE WHEN debtor_type = 'patient' THEN remaining_amount ELSE 0 END), 2), 0) AS patient_debts_total,
        COALESCE(ROUND(SUM(CASE WHEN debtor_type = 'entity' THEN remaining_amount ELSE 0 END), 2), 0) AS entity_claims_total
       FROM (
         SELECT debtor_type, remaining_amount FROM studies WHERE status NOT IN ('cancelled', 'rescheduled') AND ROUND(remaining_amount, 2) > 0
         UNION ALL
         SELECT debtor_type, remaining_amount FROM physio_packages WHERE status != 'cancelled' AND ROUND(remaining_amount, 2) > 0
       )`
    );

    const auditLogs = await db.all(
      `SELECT sal.*, u.full_name AS changed_by_name
       FROM study_audit_logs sal
       LEFT JOIN users u ON u.id = sal.changed_by
       WHERE sal.reason IN ('debt_installment_collected', 'entity_claim_settled', 'physio_package_created', 'physio_session_checkin')
       ORDER BY sal.id DESC
       LIMIT 150`
    );

    res.json({
      ledger: rows,
      summary: {
        collected_in_period: Number(periodSum?.collected_total || 0),
        movements_count: Number(periodSum?.movements_count || 0),
        patient_debts_total: Number(openSummary?.patient_debts_total || 0),
        entity_claims_total: Number(openSummary?.entity_claims_total || 0)
      },
      audit_logs: auditLogs
    });
  } catch (err) {
    financeFail(res, err, 'تعذر جلب دفتر حركات التحصيل والمديونيات.');
  }
});

async function buildContractedEntityStatement(connection, entityId, period) {
  const entity = await connection.get(`SELECT * FROM contracted_entities WHERE id = ?`, [entityId]);
  if (!entity) throw financeError(404, 'الجهة المتعاقدة غير موجودة.');

  const studyDateSql = period.from ? `AND date(s.created_at, 'localtime') BETWEEN ? AND ?` : '';
  const pkgDateSql = period.from ? `AND date(pp.created_at, 'localtime') BETWEEN ? AND ?` : '';
  const itemParams = period.from
    ? [entityId, period.from, period.to, entityId, period.from, period.to]
    : [entityId, entityId];

  const items = await connection.all(
    `SELECT * FROM (
      SELECT
        'study' AS item_type,
        s.id AS item_id,
        s.accession_number AS ref_code,
        p.full_name AS patient_name,
        p.patient_code,
        s.study_name AS service_name,
        s.modality,
        CASE WHEN ROUND(s.total_amount, 2) > 0 THEN s.total_amount ELSE s.price END AS total_amount,
        s.paid_amount,
        s.remaining_amount,
        s.created_at
      FROM studies s
      INNER JOIN patients p ON p.id = s.patient_id
      WHERE s.contracted_entity_id = ? AND s.status NOT IN ('cancelled', 'rescheduled') ${studyDateSql}
      UNION ALL
      SELECT
        'package' AS item_type,
        pp.id AS item_id,
        pp.package_code AS ref_code,
        p.full_name AS patient_name,
        p.patient_code,
        pp.package_name || ' (' || pp.total_sessions || ' جلسة)' AS service_name,
        'PHYSIO' AS modality,
        pp.total_amount,
        pp.paid_amount,
        pp.remaining_amount,
        pp.created_at
      FROM physio_packages pp
      INNER JOIN patients p ON p.id = pp.patient_id
      WHERE pp.contracted_entity_id = ? AND pp.status != 'cancelled' ${pkgDateSql}
    )
    ORDER BY created_at ASC, item_type ASC, item_id ASC`,
    itemParams
  );

  const payDateSql = period.from ? `AND date(pl.created_at, 'localtime') BETWEEN ? AND ?` : '';
  const payments = await connection.all(
    `SELECT pl.*, COALESCE(u.full_name, pl.collected_by_name) AS collector_name
     FROM payments_ledger pl
     LEFT JOIN users u ON u.id = pl.collected_by
     WHERE pl.contracted_entity_id = ? ${payDateSql}
     ORDER BY pl.id DESC`,
    period.from ? [entityId, period.from, period.to] : [entityId]
  );

  const total_amount = Math.round(items.reduce((acc, r) => acc + (Number(r.total_amount) || 0), 0) * 100) / 100;
  const paid_amount = Math.round(items.reduce((acc, r) => acc + (Number(r.paid_amount) || 0), 0) * 100) / 100;
  const remaining_amount = Math.round(items.reduce((acc, r) => acc + (Number(r.remaining_amount) || 0), 0) * 100) / 100;
  const open_items_count = items.filter(r => Number(r.remaining_amount) > 0).length;

  return {
    entity,
    from: period.from,
    to: period.to,
    items,
    payments,
    total_amount,
    paid_amount,
    remaining_amount,
    open_items_count
  };
}

app.get('/api/debts/entities/:id/statement', requireRoles('admin'), async (req, res) => {
  try {
    const id = parsePositiveId(req.params.id);
    if (!id) return res.status(400).json({ error: 'معرّف الجهة غير صالح.' });
    const period = financePeriod(req.query);
    const statement = await db.withTransaction(tx => buildContractedEntityStatement(tx, id, period));
    res.json(statement);
  } catch (err) {
    financeFail(res, err, 'تعذر جلب كشف حساب الجهة المتعاقدة.');
  }
});

app.get('/api/debts/entities/:id/claim-pdf', requireRoles('admin'), async (req, res) => {
  try {
    const id = parsePositiveId(req.params.id);
    if (!id) return res.status(400).json({ error: 'معرّف الجهة غير صالح.' });
    const period = financePeriod(req.query);
    const statement = await db.withTransaction(tx => buildContractedEntityStatement(tx, id, period));
    const settings = await db.getCenterSettings();
    const qr = settings.social_qr_mode !== 'disabled' && settings.social_qr_path ? resolvePublicAssetFile(settings.social_qr_path) : null;
    const letterhead = settings.use_custom_letterhead && settings.print_mode !== 'preprinted_paper'
      ? resolvePublicAssetFile(settings.letterhead_path)
      : null;
    const pdfBytes = await reportDocuments.renderEntityClaimPdf(
      statement.entity,
      statement,
      settings,
      qr,
      resolvePublicAssetFile(settings.logo_path),
      letterhead
    );
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Disposition', `inline; filename="entity-claim-${id}.pdf"`);
    res.type('application/pdf').send(pdfBytes);
  } catch (err) {
    financeFail(res, err, 'تعذر تصدير مطالبة الجهة المتعاقدة بصيغة PDF.');
  }
});

app.post('/api/debts/entities/:id/settle', requireRoles('admin'), async (req, res) => {
  try {
    const id = parsePositiveId(req.params.id);
    if (!id) return res.status(400).json({ error: 'معرّف الجهة غير صالح.' });
    const period = financePeriod(req.body || {});
    const amount = financeMoney(req.body.amount, 'مبلغ السداد');
    if (amount <= 0) return res.status(400).json({ error: 'مبلغ السداد يجب أن يكون أكبر من صفر.' });
    const payment_method = ALLOWED_PAYMENT_METHODS.includes(req.body.payment_method)
      ? req.body.payment_method
      : 'Cash';
    const notes = cleanText(req.body.notes || '', 300);

    const out = await db.withTransaction(async (tx) => {
      const statement = await buildContractedEntityStatement(tx, id, period);
      const openItems = statement.items.filter(r => Math.round((Number(r.remaining_amount) || 0) * 100) > 0);
      if (!openItems.length) {
        throw financeError(409, 'لا توجد مطالبات مفتوحة غير مسددة لهذه الجهة ضمن الفترة المحددة.');
      }
      if (amount > statement.remaining_amount) {
        throw financeError(400, `مبلغ السداد (${amount}) يتجاوز إجمالي المطالبة المفتوحة (${statement.remaining_amount}).`);
      }

      let leftToAllocate = Math.round(amount * 100) / 100;
      const settledAllocations = [];
      let shiftId = null;

      for (const item of openItems) {
        if (leftToAllocate <= 0) break;
        const itemDue = Math.round((Number(item.remaining_amount) || 0) * 100) / 100;
        const applied = Math.min(leftToAllocate, itemDue);
        if (applied <= 0) continue;

        const nextPaid = Math.round(((Number(item.paid_amount) || 0) + applied) * 100) / 100;
        const nextRemaining = Math.max(0, Math.round((itemDue - applied) * 100) / 100);

        if (item.item_type === 'study') {
          await tx.run(
            `UPDATE studies
             SET paid_amount = ?, remaining_amount = ?, payment_method = ?, collected_by = ?
             WHERE id = ?`,
            [nextPaid, nextRemaining, payment_method, req.user.id, item.item_id]
          );
          const ledgerRow = await tx.get(
            `SELECT receipt_number, shift_id FROM payments_ledger WHERE study_id = ? ORDER BY id DESC LIMIT 1`,
            [item.item_id]
          );
          if (ledgerRow && ledgerRow.shift_id) shiftId = ledgerRow.shift_id;
          settledAllocations.push({
            item_type: 'study',
            item_id: item.item_id,
            ref_code: item.ref_code,
            applied,
            receipt_number: ledgerRow ? ledgerRow.receipt_number : null
          });
        } else {
          if (!shiftId) shiftId = await ensureOpenShiftForUser(tx, req.user.id);
          const receiptNumber = generateStandaloneReceiptCode('RCP-E');
          await tx.run(
            `UPDATE physio_packages
             SET paid_amount = ?, remaining_amount = ?, updated_at = CURRENT_TIMESTAMP
             WHERE id = ?`,
            [nextPaid, nextRemaining, item.item_id]
          );
          await tx.run(
            `INSERT INTO payments_ledger (
              receipt_number, package_id, contracted_entity_id, debtor_type,
              amount, payment_method, entry_kind, collected_by, collected_by_name, shift_id, notes
            ) VALUES (?, ?, ?, 'entity', ?, ?, 'entity_settlement', ?, ?, ?, ?)`,
            [
              receiptNumber, item.item_id, id, applied, payment_method,
              req.user.id, req.user.full_name || req.user.username, shiftId,
              notes || `سداد مطالبة جهة متعاقدة: ${statement.entity.name}`
            ]
          );
          settledAllocations.push({
            item_type: 'package',
            item_id: item.item_id,
            ref_code: item.ref_code,
            applied,
            receipt_number: receiptNumber
          });
        }

        leftToAllocate = Math.max(0, Math.round((leftToAllocate - applied) * 100) / 100);
      }

      await db.createAuditLog({
        study_id: null,
        action_type: 'edit',
        old_values: JSON.stringify({ entity_id: id, entity_name: statement.entity.name, previous_due: statement.remaining_amount }),
        new_values: JSON.stringify({
          entity_id: id,
          entity_name: statement.entity.name,
          settled_amount: amount,
          remaining_after: Math.max(0, Math.round((statement.remaining_amount - amount) * 100) / 100),
          payment_method,
          shift_id: shiftId,
          collector_name: req.user.full_name || req.user.username,
          allocations: settledAllocations,
          notes
        }),
        reason: 'entity_claim_settled',
        changed_by: req.user.id,
        approved_by: req.user.id
      }, tx);

      const updatedStatement = await buildContractedEntityStatement(tx, id, period);
      return { statement: updatedStatement, settled_amount: amount, allocations: settledAllocations };
    });

    broadcastEvent('finance:updated', { kind: 'entity_settled', entity_id: id });
    res.status(201).json({
      ...out,
      message: `تم تسجيل سداد دفعة بقيمة ${amount} ج.م من (${out.statement.entity.name}) بنجاح.`
    });
  } catch (err) {
    financeFail(res, err, 'تعذر تسجيل سداد مطالبة الجهة المتعاقدة.');
  }
});

// ─── Expenses CRUD ──────────────────────────────────────────────────────────

app.get('/api/expenses', requireRoles('admin'), async (req, res) => {
  try {
    const conditions = [];
    const params = [];

    if (req.query.date === 'today') {
      conditions.push(`date(created_at, 'localtime') = date('now', 'localtime')`);
    } else if (req.query.date === 'month') {
      conditions.push(`strftime('%Y-%m', created_at, 'localtime') = strftime('%Y-%m', 'now', 'localtime')`);
    } else if (req.query.date && /^\d{4}-\d{2}-\d{2}$/.test(req.query.date)) {
      conditions.push(`date(created_at, 'localtime') = ?`);
      params.push(req.query.date);
    }

    if (req.query.category) {
      conditions.push(`category = ?`);
      params.push(cleanText(req.query.category, 80));
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = await db.all(
      `SELECT expenses.*, (SELECT id FROM doctor_payouts WHERE expense_id=expenses.id) AS doctor_payout_id
       FROM expenses ${whereClause} ORDER BY id DESC LIMIT 500`,
      params
    );
    res.json(rows);
  } catch (err) {
    console.error('GET /api/expenses error:', err);
    res.status(500).json({ error: 'تعذر جلب المصروفات.' });
  }
});

app.post('/api/expenses', requireRoles('admin'), async (req, res) => {
  try {
    const title = cleanText(req.body.title, 200);
    const amount = parseNonNegativeNumber(req.body.amount, null);
    const category = cleanText(req.body.category, 80) || 'عام';

    if (!title) return res.status(400).json({ error: 'بيان المصروف مطلوب.' });
    if (amount === null || amount <= 0) {
      return res.status(400).json({ error: 'مبلغ المصروف يجب أن يكون أكبر من صفر.' });
    }

    const result = await db.run(
      `INSERT INTO expenses (title, amount, category) VALUES (?, ?, ?)`,
      [title, amount, category]
    );
    const created = await db.get(`SELECT * FROM expenses WHERE id = ?`, [result.lastID]);
    res.status(201).json(created);
  } catch (err) {
    console.error('POST /api/expenses error:', err);
    res.status(500).json({ error: 'تعذر تسجيل المصروف.' });
  }
});

app.put('/api/expenses/:id', requireRoles('admin'), async (req, res) => {
  try {
    const id = parsePositiveId(req.params.id);
    if (!id) return res.status(400).json({ error: 'معرّف المصروف غير صالح.' });

    const existing = await db.get(`SELECT * FROM expenses WHERE id = ?`, [id]);
    if (!existing) return res.status(404).json({ error: 'المصروف غير موجود.' });

    const title = req.body.title !== undefined ? cleanText(req.body.title, 200) : existing.title;
    const amount = req.body.amount !== undefined ? parseNonNegativeNumber(req.body.amount, null) : existing.amount;
    const category = req.body.category !== undefined ? (cleanText(req.body.category, 80) || 'عام') : existing.category;

    if (!title) return res.status(400).json({ error: 'بيان المصروف مطلوب.' });
    if (amount === null || amount <= 0) return res.status(400).json({ error: 'مبلغ المصروف غير صالح.' });

    await db.run(
      `UPDATE expenses SET title = ?, amount = ?, category = ? WHERE id = ?`,
      [title, amount, category, id]
    );
    const updated = await db.get(`SELECT * FROM expenses WHERE id = ?`, [id]);
    res.json(updated);
  } catch (err) {
    console.error('PUT /api/expenses/:id error:', err);
    financeFail(res, err, 'تعذر تحديث المصروف.');
  }
});

app.delete('/api/expenses/:id', requireRoles('admin'), async (req, res) => {
  try {
    const id = parsePositiveId(req.params.id);
    if (!id) return res.status(400).json({ error: 'معرّف المصروف غير صالح.' });

    const result = await db.run(`DELETE FROM expenses WHERE id = ?`, [id]);
    if (result.changes === 0) return res.status(404).json({ error: 'المصروف غير موجود.' });
    res.json({ message: 'تم حذف المصروف بنجاح.' });
  } catch (err) {
    console.error('DELETE /api/expenses/:id error:', err);
    financeFail(res, err, 'تعذر حذف المصروف.');
  }
});

// ─── Daily Expenses (recorded by secretary, managed by manager) ──────────────

app.get('/api/daily-expenses', requireAuth, async (req, res) => {
  try {
    const date = cleanText(req.query.date, 30);
    if (date && !isValidDateString(date)) {
      return res.status(400).json({ error: 'تاريخ المصروفات يجب أن يكون بصيغة YYYY-MM-DD.' });
    }
    const day = date || getTodayDateString();
    const rows = await db.listExpenses(day);
    const totals = await db.getDailyExpensesTotal(day);
    res.json({ expenses: rows, total: totals.total, count: totals.count });
  } catch (err) {
    console.error('GET /api/daily-expenses error:', err);
    res.status(500).json({ error: 'تعذر جلب المصروفات اليومية.' });
  }
});

app.post('/api/daily-expenses', requireRoles('reception', 'admin'), async (req, res) => {
  try {
    const amount = parseNonNegativeNumber(req.body.amount, null);
    if (amount === null || amount <= 0) {
      return res.status(400).json({ error: 'مبلغ المصروف يجب أن يكون رقماً أكبر من صفر.' });
    }
    const rawCategory = cleanText(req.body.category, 60);
    const category = rawCategory || 'أخرى';
    if (!ALLOWED_EXPENSE_CATEGORIES.includes(category)) {
      return res.status(400).json({ error: 'بند المصروف غير صالح.' });
    }
    const description = cleanText(req.body.description || req.body.reason || '', 300);
    const expense_date = cleanText(req.body.expense_date, 30) || getTodayDateString();
    if (!isValidDateString(expense_date)) {
      return res.status(400).json({ error: 'تاريخ المصروف غير صالح.' });
    }
    const openShift = await db.get(
      `SELECT id FROM finance_shifts WHERE employee_id = ? AND closed_at IS NULL ORDER BY id DESC LIMIT 1`,
      [req.user.id]
    );
    const recordedBy = cleanText(req.body.employee_name || '', 120) || (req.user.full_name || req.user.username);

    const created = await db.createExpense({
      amount,
      category,
      description,
      recorded_by: recordedBy,
      employee_id: req.user.id,
      shift_id: openShift ? openShift.id : null,
      expense_kind: req.body.expense_kind === 'general' ? 'general' : 'petty_cash',
      expense_date
    });

    broadcastEvent('expense:created', {
      expense_id: created.id,
      amount,
      category,
      expense_date,
      shift_id: openShift ? openShift.id : null
    });
    res.status(201).json({ message: 'تم تسجيل المصروف النثري بنجاح.', expense: created });
  } catch (err) {
    console.error('POST /api/daily-expenses error:', err);
    financeFail(res, err, 'تعذر تسجيل المصروف.');
  }
});

async function buildShiftZReport(connection, targetShiftId, currentUser) {
  let shift = null;
  if (targetShiftId) {
    shift = await connection.get(
      `SELECT s.*, u.full_name AS employee_name, u.username, closer.full_name AS closed_by_name
       FROM finance_shifts s
       JOIN users u ON u.id = s.employee_id
       LEFT JOIN users closer ON closer.id = s.closed_by
       WHERE s.id = ?`,
      [targetShiftId]
    );
    if (!shift) throw financeError(404, 'الوردية غير موجودة.');
    if (currentUser.role !== 'admin' && Number(shift.employee_id) !== Number(currentUser.id)) {
      throw financeError(403, 'لا يمكنك عرض تقرير تقفيل وردية تخص موظفاً آخر.');
    }
  } else {
    shift = await connection.get(
      `SELECT s.*, u.full_name AS employee_name, u.username, closer.full_name AS closed_by_name
       FROM finance_shifts s
       JOIN users u ON u.id = s.employee_id
       LEFT JOIN users closer ON closer.id = s.closed_by
       WHERE s.employee_id = ? AND s.closed_at IS NULL
       ORDER BY s.id DESC LIMIT 1`,
      [currentUser.id]
    );
  }

  const today = getTodayDateString();
  const byPaymentMethod = {};
  for (const pm of ALLOWED_PAYMENT_METHODS) {
    byPaymentMethod[pm] = { count: 0, amount: 0 };
  }

  let movements = [];
  if (shift) {
    movements = await connection.all(
      `SELECT id, amount, payment_method, kind, created_at FROM (
         SELECT id, amount, payment_method,
           CASE
             WHEN kind IN ('refund', 'legacy_refund') THEN 'refund'
             WHEN (SELECT COUNT(*) FROM study_payments sp2 WHERE sp2.study_id = study_payments.study_id AND sp2.id < study_payments.id AND sp2.amount > 0) > 0 THEN 'installment'
             ELSE 'initial'
           END AS kind,
           created_at
         FROM study_payments WHERE shift_id = ?
         UNION ALL
         SELECT id, amount, payment_method, entry_kind AS kind, created_at
         FROM payments_ledger WHERE study_payment_id IS NULL AND shift_id = ?
       ) ORDER BY created_at ASC, id ASC`,
      [shift.id, shift.id]
    );
  }

  let cashInitial = 0;
  let cashDebtInstallments = 0;
  let cashRefunds = 0;
  let grossTotal = 0;

  for (const m of movements) {
    const pm = byPaymentMethod[m.payment_method] ? m.payment_method : 'Cash';
    const amt = Number(m.amount) || 0;
    byPaymentMethod[pm].count += 1;
    byPaymentMethod[pm].amount = Math.round((byPaymentMethod[pm].amount + amt) * 100) / 100;
    grossTotal = Math.round((grossTotal + amt) * 100) / 100;
    if (pm === 'Cash') {
      if (amt < 0 || m.kind === 'refund') {
        cashRefunds = Math.round((cashRefunds + amt) * 100) / 100;
      } else if (m.kind === 'installment' || m.kind === 'entity_settlement') {
        cashDebtInstallments = Math.round((cashDebtInstallments + amt) * 100) / 100;
      } else {
        cashInitial = Math.round((cashInitial + amt) * 100) / 100;
      }
    }
  }

  let pettyCashItems = [];
  if (shift) {
    const closeFilter = shift.closed_at ? 'AND created_at <= ?' : '';
    const params = shift.closed_at
      ? [shift.id, shift.employee_id, shift.opened_at, shift.closed_at]
      : [shift.id, shift.employee_id, shift.opened_at];
    pettyCashItems = await connection.all(
      `SELECT * FROM daily_expenses
       WHERE shift_id = ?
          OR (shift_id IS NULL AND employee_id = ? AND created_at >= ? ${closeFilter})
       ORDER BY id DESC`,
      params
    );
  } else {
    pettyCashItems = await connection.all(
      `SELECT * FROM daily_expenses
       WHERE expense_date = ? AND (employee_id = ? OR recorded_by = ?)
       ORDER BY id DESC`,
      [today, currentUser.id, currentUser.full_name || currentUser.username]
    );
  }

  const pettyCashTotal = Math.round(pettyCashItems.reduce((s, r) => s + (Number(r.amount) || 0), 0) * 100) / 100;
  const grossCash = byPaymentMethod.Cash ? byPaymentMethod.Cash.amount : 0;
  const electronicTotal = Math.round((grossTotal - grossCash) * 100) / 100;
  const netDrawerCash = Math.round((grossCash - pettyCashTotal) * 100) / 100;

  return {
    has_open_shift: Boolean(shift && !shift.closed_at),
    shift: shift ? {
      id: shift.id,
      employee_id: shift.employee_id,
      employee_name: shift.employee_name,
      opened_at: shift.opened_at,
      closed_at: shift.closed_at || null,
      closed_by_name: shift.closed_by_name || null,
      handed_amount: shift.handed_amount ?? null,
      difference: shift.difference ?? null,
      close_note: shift.close_note || ''
    } : {
      id: null,
      employee_id: currentUser.id,
      employee_name: currentUser.full_name || currentUser.username,
      opened_at: null,
      closed_at: null
    },
    date: today,
    payments_count: movements.length,
    total_collections: grossTotal,
    electronic_total: electronicTotal,
    by_payment_method: byPaymentMethod,
    cash_breakdown: {
      cash_initial: cashInitial,
      cash_debt_installments: cashDebtInstallments,
      cash_refunds: cashRefunds,
      gross_cash: grossCash,
      petty_cash_total: pettyCashTotal,
      net_drawer_cash: netDrawerCash
    },
    petty_cash_items: pettyCashItems,
    petty_cash_total: pettyCashTotal,
    net_drawer_cash: netDrawerCash
  };
}

app.get('/api/shifts/z-report', requireRoles('reception', 'admin'), async (req, res) => {
  try {
    const shiftId = req.query.shift_id ? parsePositiveId(req.query.shift_id) : null;
    if (req.query.shift_id && !shiftId) return res.status(400).json({ error: 'معرّف الوردية غير صالح.' });
    const report = await db.withTransaction((tx) => buildShiftZReport(tx, shiftId, req.user));
    res.setHeader('Cache-Control', 'no-store');
    res.json(report);
  } catch (err) {
    financeFail(res, err, 'تعذر تحميل تقرير تقفيل الوردية (Z-Report).');
  }
});

app.post('/api/shifts/handover-close', requireRoles('reception', 'admin'), requireManagerPin, async (req, res) => {
  try {
    const requestedShiftId = req.body.shift_id ? parsePositiveId(req.body.shift_id) : null;
    const handed = financeMoney(req.body.handed_amount, 'النقدية الفعلية المسلّمة بالدرج');
    const userNote = cleanText(req.body.note || '', 220);

    const out = await db.withTransaction(async (tx) => {
      const zReport = await buildShiftZReport(tx, requestedShiftId, req.user);
      if (!zReport.shift || !zReport.shift.id) {
        throw financeError(409, 'لا توجد وردية مفتوحة حالياً لتقفيلها.');
      }
      const shift = await shiftSummary(tx, zReport.shift.id);
      if (!shift) throw financeError(404, 'الوردية غير موجودة.');
      if (shift.closed_at) throw financeError(409, 'تم تقفيل هذه الوردية بالفعل.');

      const pettyNote = zReport.petty_cash_total > 0
        ? `[مصروفات نثرية: ${zReport.petty_cash_total} ج.م | صافي الدرج المتوقع: ${zReport.net_drawer_cash} ج.م]`
        : '';
      const combinedNote = [userNote, pettyNote].filter(Boolean).join(' — ').slice(0, 300);

      // Keep finance_shifts accounting consistent: expected_cash = shift.cash_total;
      // difference compares handed_amount + petty_cash_total against gross cash (i.e. handed vs net_drawer_cash).
      const effectiveHandedWithVouchers = Math.round((handed + zReport.petty_cash_total) * 100) / 100;
      const drawerDiff = Math.round((handed - zReport.net_drawer_cash) * 100) / 100;

      await tx.run(
        `UPDATE finance_shifts
         SET closed_at = CURRENT_TIMESTAMP,
             closed_by = ?,
             expected_cash = ?,
             handed_amount = ?,
             difference = ?,
             close_note = ?
         WHERE id = ? AND closed_at IS NULL`,
        [req.user.id, shift.cash_total, handed, drawerDiff, combinedNote, shift.id]
      );

      await db.createAuditLog({
        study_id: null,
        action_type: 'edit',
        old_values: JSON.stringify({ shift_id: shift.id, gross_cash: shift.cash_total, petty_cash_total: zReport.petty_cash_total }),
        new_values: JSON.stringify({
          shift_id: shift.id,
          net_drawer_cash: zReport.net_drawer_cash,
          handed_cash: handed,
          effective_with_vouchers: effectiveHandedWithVouchers,
          difference: drawerDiff,
          note: combinedNote
        }),
        reason: 'shift_z_report_handover_close',
        changed_by: req.user.id,
        approved_by: req.user.role === 'admin' ? req.user.id : null
      }, tx);

      return buildShiftZReport(tx, shift.id, req.user);
    });

    broadcastEvent('finance:updated', { kind: 'shift', shift_id: out.shift.id });
    res.json({ ...out, message: 'تم تقفيل الوردية وإصدار إيصال تسليم العهدة بنجاح.' });
  } catch (err) {
    financeFail(res, err, 'تعذر تقفيل الوردية.');
  }
});

app.delete('/api/daily-expenses/:id', requireAuth, requireManagerPin, async (req, res) => {
  try {
    const id = parsePositiveId(req.params.id);
    if (!id) return res.status(400).json({ error: 'معرّف المصروف غير صالح.' });

    await db.withTransaction(async (tx) => {
      const existing = await tx.get('SELECT * FROM daily_expenses WHERE id = ?', [id]);
      if (!existing) throw financeError(404, 'المصروف غير موجود.');
      await tx.run('DELETE FROM daily_expenses WHERE id = ?', [id]);
      await db.createAuditLog({
      study_id: null, action_type: 'delete',
      old_values: JSON.stringify({ expense_id: existing.id, amount: existing.amount, category: existing.category, expense_date: existing.expense_date }),
      new_values: '{}',
      reason: cleanText(req.body.reason, 500) || 'حذف مصروف يومي',
      changed_by: req.user.id,
      approved_by: req.user.role === 'admin' ? null : req.user.id
      }, tx);
    });
    broadcastEvent('expense:deleted', { expense_id: id });
    res.json({ message: 'تم حذف المصروف بنجاح.' });
  } catch (err) {
    console.error('DELETE /api/daily-expenses/:id error:', err);
    financeFail(res, err, 'تعذر حذف المصروف.');
  }
});

// A consistent period snapshot: invoice balances are shown separately from
// dated cash movements. Legacy migrated balances have approximate dates.
app.get('/api/admin/finance-period', requireRoles('admin'), async (req, res) => {
  try {
    const { from, to } = financePeriod(req.query);
    if (!from || !to || (Date.parse(to) - Date.parse(from)) / 86400000 > 365) {
      throw financeError(400, 'اختر فترة صحيحة بحد أقصى 366 يوماً.');
    }
    const data = await db.withTransaction(async tx => {
      const bounds = [from, to];
      const studyWhere = "date(created_at,'localtime') BETWEEN ? AND ? AND status NOT IN ('cancelled','rescheduled')";
      const summary = await tx.get(`SELECT COUNT(*) AS studies_count, COALESCE(SUM(price),0) AS total_revenue,
        COALESCE(SUM(remaining_amount),0) AS remaining_amount FROM studies WHERE ${studyWhere}`, bounds);
      const modality = await tx.all(`SELECT modality, COUNT(*) AS count, COALESCE(SUM(price),0) AS revenue
        FROM studies WHERE ${studyWhere} GROUP BY modality`, bounds);
      const payment = await tx.get(`SELECT ROUND(COALESCE(SUM(amount),0),2) AS total_collection,
        ROUND(COALESCE(SUM(CASE WHEN payment_method='Cash' THEN amount ELSE 0 END),0),2) AS cash_collection,
        ROUND(COALESCE(SUM(CASE WHEN kind IN ('refund','legacy_refund') THEN -amount ELSE 0 END),0),2) AS refunds
        FROM (
          SELECT amount, payment_method, kind, created_at FROM study_payments
          UNION ALL
          SELECT amount, payment_method, entry_kind AS kind, created_at FROM payments_ledger WHERE study_payment_id IS NULL
        ) WHERE date(created_at,'localtime') BETWEEN ? AND ?`, bounds);
      const methods = await tx.all(`SELECT payment_method, COUNT(DISTINCT ref_key) AS count, SUM(amount) AS collected
        FROM (
          SELECT payment_method, 's:' || study_id AS ref_key, amount, created_at FROM study_payments
          UNION ALL
          SELECT payment_method, 'p:' || COALESCE(package_id, id) AS ref_key, amount, created_at FROM payments_ledger WHERE study_payment_id IS NULL
        ) WHERE date(created_at,'localtime') BETWEEN ? AND ? GROUP BY payment_method`, bounds);
      const general = await tx.get(`SELECT COALESCE(SUM(amount),0) AS amount, COUNT(*) AS count
        FROM expenses WHERE date(created_at,'localtime') BETWEEN ? AND ?`, bounds);
      const daily = await tx.get(`SELECT COALESCE(SUM(amount),0) AS amount, COUNT(*) AS count
        FROM daily_expenses WHERE expense_date BETWEEN ? AND ?`, bounds);
      const rows = await tx.all(`SELECT * FROM (
        SELECT 'payment' AS source, sp.id, sp.created_at AS date, sp.amount, sp.payment_method AS category,
          sp.kind, s.study_name, s.accession_number, p.full_name, u.full_name AS actor_name,
          NULL AS title, NULL AS doctor_payout_id
        FROM study_payments sp JOIN studies s ON s.id=sp.study_id JOIN patients p ON p.id=s.patient_id
          LEFT JOIN users u ON u.id=sp.collected_by
        WHERE date(sp.created_at,'localtime') BETWEEN ? AND ?
        UNION ALL
        SELECT 'payment' AS source, pl.id, pl.created_at AS date, pl.amount, pl.payment_method AS category,
          pl.entry_kind AS kind, pp.package_name AS study_name, pp.package_code AS accession_number,
          p.full_name, COALESCE(u.full_name, pl.collected_by_name) AS actor_name,
          NULL AS title, NULL AS doctor_payout_id
        FROM payments_ledger pl JOIN physio_packages pp ON pp.id=pl.package_id JOIN patients p ON p.id=pp.patient_id
          LEFT JOIN users u ON u.id=pl.collected_by
        WHERE pl.study_payment_id IS NULL AND date(pl.created_at,'localtime') BETWEEN ? AND ?
        UNION ALL
        SELECT 'expense', e.id, e.created_at, e.amount, e.category, NULL, NULL, NULL, NULL, NULL, e.title, dp.id
        FROM expenses e LEFT JOIN doctor_payouts dp ON dp.expense_id=e.id
        WHERE date(e.created_at,'localtime') BETWEEN ? AND ?
        UNION ALL
        SELECT 'daily_expense', de.id, de.expense_date || ' 12:00:00', de.amount, de.category, NULL,
          NULL, NULL, NULL, de.recorded_by, de.description, NULL
        FROM daily_expenses de WHERE de.expense_date BETWEEN ? AND ?
      ) ORDER BY date DESC, source, id DESC LIMIT 10001`, [...bounds, ...bounds, ...bounds, ...bounds]);
      const expenses = Math.round((Number(general.amount) + Number(daily.amount)) * 100) / 100;
      return {
        totals: { ...summary, ...payment, total_expenses: expenses, expenses_count: general.count + daily.count,
          net_profit: Math.round((Number(payment.total_collection) - expenses) * 100) / 100,
          net_cash: Math.round((Number(payment.cash_collection) - expenses) * 100) / 100 },
        by_modality: Object.fromEntries(modality.map(row => [row.modality, row])),
        by_payment_method: Object.fromEntries(methods.map(row => [row.payment_method, row])),
        ledger: rows.slice(0, 10000), complete: rows.length <= 10000
      };
    });
    res.setHeader('Cache-Control', 'no-store');
    res.json(data);
  } catch (error) { financeFail(res, error, 'تعذر تحميل حركات الفترة.'); }
});

// ─── Statistics Endpoint ────────────────────────────────────────────────────

app.get('/api/stats', requireRoles('reception', 'admin'), async (req, res) => {
  try {
    const requestedPeriod = ['today', 'month', 'all'].includes(req.query.period) ? req.query.period : 'today';
    const period = req.user.role === 'admin' ? requestedPeriod : 'today';

    const stats = await db.withTransaction(async tx => {
      let studyWhere = "WHERE status NOT IN ('cancelled', 'rescheduled')";
      let expenseWhere = '';
      const studyExclude = `AND status NOT IN ('cancelled', 'rescheduled')`;
      if (period === 'today') {
        studyWhere = `WHERE date(created_at, 'localtime') = date('now', 'localtime') ${studyExclude}`;
        expenseWhere = `WHERE date(created_at, 'localtime') = date('now', 'localtime')`;
      } else if (period === 'month') {
        studyWhere = `WHERE strftime('%Y-%m', created_at, 'localtime') = strftime('%Y-%m', 'now', 'localtime') ${studyExclude}`;
        expenseWhere = `WHERE strftime('%Y-%m', created_at, 'localtime') = strftime('%Y-%m', 'now', 'localtime')`;
      }

      const summary = await tx.get(
        `SELECT COUNT(*) AS studies_count,
                COALESCE(SUM(price), 0) AS total_revenue,
                COALESCE(SUM(paid_amount), 0) AS collected_amount,
                COALESCE(SUM(remaining_amount), 0) AS remaining_amount,
                SUM(CASE WHEN status = 'waiting' THEN 1 ELSE 0 END) AS waiting_count,
                SUM(CASE WHEN status = 'in_progress' THEN 1 ELSE 0 END) AS in_progress_count,
                SUM(CASE WHEN status = 'in_review' THEN 1 ELSE 0 END) AS in_review_count,
                SUM(CASE WHEN status = 'ready_for_review' THEN 1 ELSE 0 END) AS ready_for_review_count,
                SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed_count
         FROM studies ${studyWhere}`
      );

      const todaySummary = await tx.get(
        `SELECT COUNT(*) AS today_studies_count,
                COALESCE(SUM(price), 0) AS today_revenue,
                COALESCE(SUM(paid_amount), 0) AS today_collected,
                COALESCE(SUM(remaining_amount), 0) AS today_remaining
         FROM studies
         WHERE date(created_at, 'localtime') = date('now', 'localtime')
           AND status NOT IN ('cancelled', 'rescheduled')`
      );

      const expRow = await tx.get(
        `SELECT COALESCE(SUM(amount), 0) AS total_expenses, COUNT(*) AS expenses_count FROM expenses ${expenseWhere}`
      );

      // Cash flow is derived from immutable movements on their actual transaction dates.
      const dateCondition = (column) => period === 'today'
        ? ` AND date(${column}, 'localtime') = date('now', 'localtime')`
        : period === 'month' ? ` AND strftime('%Y-%m', ${column}, 'localtime') = strftime('%Y-%m', 'now', 'localtime')` : '';
      const unifiedMovementsSql = `(
        SELECT amount, payment_method, kind, 's:' || study_id AS ref_key, created_at FROM study_payments
        UNION ALL
        SELECT amount, payment_method, entry_kind AS kind, 'p:' || COALESCE(package_id, id) AS ref_key, created_at FROM payments_ledger WHERE study_payment_id IS NULL
      )`;
      const refundRow = await tx.get(
        `SELECT COALESCE(SUM(-amount), 0) AS refunds FROM ${unifiedMovementsSql}
         WHERE kind IN ('refund', 'legacy_refund') ${dateCondition('created_at')}`
      );
      const collectionRow = await tx.get(
        `SELECT COALESCE(SUM(amount), 0) AS collected,
                COALESCE(SUM(CASE WHEN payment_method = 'Cash' THEN amount ELSE 0 END), 0) AS cash_collected
         FROM ${unifiedMovementsSql} WHERE 1=1 ${dateCondition('created_at')}`
      );

      // Daily expenses recorded by the secretary in daily_expenses for today.
      const todayDate = getTodayDateString();
      const dailyExpRow = await tx.get(
        `SELECT COALESCE(SUM(amount), 0) AS daily_expenses_total, COUNT(*) AS daily_expenses_count
         FROM daily_expenses WHERE expense_date = ?`,
        [todayDate]
      );

      const modalityRows = await tx.all(
        `SELECT modality,
                COUNT(*) AS count,
                COALESCE(SUM(price), 0) AS revenue,
                COALESCE(SUM(paid_amount), 0) AS collected
         FROM studies ${studyWhere}
         GROUP BY modality`
      );

      const paymentRows = await tx.all(
        `SELECT payment_method, COUNT(DISTINCT ref_key) AS count,
                COALESCE(SUM(amount), 0) AS collected
         FROM ${unifiedMovementsSql} WHERE 1=1 ${dateCondition('created_at')}
         GROUP BY payment_method`
      );

      const debtsSummaryRow = await tx.get(
        `SELECT
          COALESCE(ROUND(SUM(CASE WHEN debtor_type = 'patient' THEN remaining_amount ELSE 0 END), 2), 0) AS patient_debts_total,
          COALESCE(ROUND(SUM(CASE WHEN debtor_type = 'entity' THEN remaining_amount ELSE 0 END), 2), 0) AS entity_claims_total,
          COALESCE(SUM(CASE WHEN ROUND(remaining_amount, 2) > 0 THEN 1 ELSE 0 END), 0) AS open_debts_count
         FROM (
           SELECT debtor_type, remaining_amount FROM studies WHERE status NOT IN ('cancelled', 'rescheduled') AND ROUND(remaining_amount, 2) > 0
           UNION ALL
           SELECT debtor_type, remaining_amount FROM physio_packages WHERE status != 'cancelled' AND ROUND(remaining_amount, 2) > 0
         )`
      );

      const totalPatientsRow = await tx.get(`SELECT COUNT(*) AS total_patients FROM patients`);

      const byModality = {};
      for (const m of ALLOWED_MODALITIES) {
        const found = modalityRows.find((r) => r.modality === m);
        byModality[m] = {
          count: found ? found.count : 0,
          revenue: found ? found.revenue : 0,
          collected: found ? found.collected : 0
        };
      }

      const byPaymentMethod = {};
      for (const pm of ALLOWED_PAYMENT_METHODS) {
        const found = paymentRows.find((r) => r.payment_method === pm);
        byPaymentMethod[pm] = {
          count: found ? found.count : 0,
          collected: found ? found.collected : 0
        };
      }

      const totalRevenue = Number(summary.total_revenue) || 0;
      const collectedAmount = Number(summary.collected_amount) || 0;
      const remainingAmount = Number(summary.remaining_amount) || 0;
      const totalExpenses = Number(expRow.total_expenses) || 0;
      const refunds = Number(refundRow.refunds) || 0;
      const dailyExpensesTotal = Number(dailyExpRow.daily_expenses_total) || 0;
      const periodDaily = await tx.get(`SELECT COALESCE(SUM(amount), 0) AS total, COUNT(*) AS count FROM daily_expenses WHERE 1=1 ${dateCondition('expense_date')}`);
      const allExpenses = totalExpenses + Number(periodDaily.total || 0);
      const totalCollection = Math.round(Number(collectionRow.collected || 0) * 100) / 100;
      const cashCollection = Math.round(Number(collectionRow.cash_collected || 0) * 100) / 100;
      const netProfit = Math.round((totalCollection - allExpenses) * 100) / 100;
      const netCash = Math.round((cashCollection - allExpenses) * 100) / 100;

      return {
        period,
        date: getTodayDateString(),
        month: getMonthPrefixString(),
        today_studies_count: todaySummary.today_studies_count || 0,
        studies_count: summary.studies_count || 0,
        total_patients: totalPatientsRow ? totalPatientsRow.total_patients : 0,
        total_revenue: totalRevenue,
        collected_amount: collectedAmount,
        remaining_amount: remainingAmount,
        total_expenses: allExpenses,
        expenses_count: (expRow.expenses_count || 0) + (periodDaily.count || 0),
        refunds: refunds,
        cash_collection: cashCollection,
        total_collection: totalCollection,
        daily_expenses_total: dailyExpensesTotal,
        daily_expenses_count: dailyExpRow.daily_expenses_count || 0,
        net_cash: netCash,
        net_profit: netProfit,
        patient_debts_total: Number(debtsSummaryRow?.patient_debts_total || 0),
        entity_claims_total: Number(debtsSummaryRow?.entity_claims_total || 0),
        open_debts_count: Number(debtsSummaryRow?.open_debts_count || 0),
        by_status: {
          waiting: summary.waiting_count || 0,
          in_progress: summary.in_progress_count || 0,
          in_review: summary.in_review_count || 0,
          ready_for_review: summary.ready_for_review_count || 0,
          completed: summary.completed_count || 0
        },
        by_modality: byModality,
        by_payment_method: byPaymentMethod
      };
    });
    res.json(stats);
  } catch (err) {
    console.error('GET /api/stats error:', err);
    res.status(500).json({ error: 'تعذر حساب الإحصائيات المالية.' });
  }
});

// ─── DICOM / HL7 Worklist Export & Orthanc PACS Integration ─────────────────
registerWorklistRoutes(app, {
  db,
  requireRoles,
  allowedStatuses: ALLOWED_STATUSES,
  pacsService,
  broadcastEvent
});

// ─── Smart Office.js Word Add-in API Routes ─────────────────────────────────
app.use(
  '/api/word-addin',
  createWordAddinRouter({
    db,
    publicDir: PUBLIC_DIR,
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
    whatsAppOutboxGetter: () => whatsAppOutbox,
    medicalRecord,
    recordPermissions,
    uploadsDir: UPLOADS_DIR,
    patientHistoryDir: PATIENT_HISTORY_DIR
  })
);

app.post('/api/pacs/webhook', async (req, res) => {
  try {
    const user = await resolveSessionUser(req);
    if (!pacsService.verifyWebhookAuth(req, user)) {
      return res.status(401).json({ error: 'غير مصرح باستقبال إشعارات PACS.', code: 'PACS_WEBHOOK_UNAUTHORIZED' });
    }

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const mainTags = body.MainDicomTags && typeof body.MainDicomTags === 'object' ? body.MainDicomTags : {};
    const patTags = body.PatientMainDicomTags && typeof body.PatientMainDicomTags === 'object' ? body.PatientMainDicomTags : {};

    let orthancStudyId = cleanText(body.OrthancStudyId || body.orthanc_study_id || body.ID || '', 80);
    let studyInstanceUid = cleanText(body.StudyInstanceUID || body.study_instance_uid || mainTags.StudyInstanceUID || '', 64);
    let accessionNumber = cleanText(body.AccessionNumber || body.accession_number || mainTags.AccessionNumber || '', 80);
    let patientCode = cleanText(body.PatientID || body.patient_id || patTags.PatientID || '', 80);
    const explicitStudyId = body.study_id || body.StudyId ? parsePositiveId(body.study_id || body.StudyId) : null;

    if (orthancStudyId && (!studyInstanceUid || !accessionNumber)) {
      const fetched = await pacsService.fetchOrthancStudyDetails(orthancStudyId).catch(() => null);
      if (fetched) {
        orthancStudyId = fetched.orthancStudyId || orthancStudyId;
        if (!studyInstanceUid && fetched.studyInstanceUid) studyInstanceUid = cleanText(fetched.studyInstanceUid, 64);
        if (!accessionNumber && fetched.accessionNumber) accessionNumber = cleanText(fetched.accessionNumber, 80);
        if (!patientCode && fetched.patientId) patientCode = cleanText(fetched.patientId, 80);
      }
    }

    if (studyInstanceUid && !isValidDicomUid(studyInstanceUid)) {
      return res.status(400).json({ error: 'قيمة StudyInstanceUID غير صالحة وفق معيار DICOM.' });
    }

    if (!studyInstanceUid && !accessionNumber && !explicitStudyId) {
      return res.status(400).json({ error: 'يجب إرسال StudyInstanceUID أو AccessionNumber لربط الفحص.' });
    }

    const updated = await db.withTransaction(async (tx) => {
      let target = null;
      if (explicitStudyId) {
        target = await tx.get(`SELECT * FROM studies WHERE id = ?`, [explicitStudyId]);
      }
      if (!target && accessionNumber) {
        target = await tx.get(`SELECT * FROM studies WHERE accession_number = ?`, [accessionNumber]);
      }
      if (!target && studyInstanceUid) {
        target = await tx.get(`SELECT * FROM studies WHERE study_instance_uid = ?`, [studyInstanceUid]);
      }
      if (!target && patientCode) {
        target = await tx.get(
          `SELECT s.* FROM studies s
           INNER JOIN patients p ON p.id = s.patient_id
           WHERE p.patient_code = ? AND s.status NOT IN ('cancelled', 'completed')
           ORDER BY s.id DESC LIMIT 1`,
          [patientCode]
        );
      }
      if (!target) return null;

      const finalUid = studyInstanceUid || target.study_instance_uid || studyInstanceUidFor(target);
      const nextStatus = ['waiting', 'in_review'].includes(target.status) ? 'ready_for_review' : target.status;

      await tx.run(
        `UPDATE studies
         SET study_instance_uid = ?,
             orthanc_study_id = COALESCE(NULLIF(?, ''), orthanc_study_id),
             pacs_status = 'Images Ready',
             pacs_images_ready_at = CURRENT_TIMESTAMP,
             status = ?
         WHERE id = ?`,
        [finalUid, orthancStudyId, nextStatus, target.id]
      );

      await db.createAuditLog({
        study_id: target.id,
        action_type: 'edit',
        old_values: JSON.stringify({ status: target.status, pacs_status: target.pacs_status || 'none' }),
        new_values: JSON.stringify({
          status: nextStatus,
          pacs_status: 'Images Ready',
          study_instance_uid: finalUid,
          ...(orthancStudyId ? { orthanc_study_id: orthancStudyId } : {})
        }),
        reason: 'pacs_images_ready',
        changed_by: user ? user.id : null
      }, tx);

      return tx.get(
        `SELECT s.*, p.patient_code, p.full_name, p.age, p.gender, p.phone, p.referring_doctor,
                doc.full_name AS assigned_doctor_name, doc.username AS assigned_doctor_username
         FROM studies s
         INNER JOIN patients p ON p.id = s.patient_id
         LEFT JOIN users doc ON doc.id = s.assigned_doctor_id
         WHERE s.id = ?`,
        [target.id]
      );
    });

    if (!updated) {
      return res.status(404).json({ error: 'لم يُعثر على فحص مطابق في السجل الطبي لربط صور PACS.' });
    }

    const enriched = attachStudyFolderMeta(updated);
    broadcastEvent('pacs:images_ready', {
      study_id: enriched.id,
      accession_number: enriched.accession_number,
      full_name: enriched.full_name,
      modality: enriched.modality,
      study_name: enriched.study_name,
      study_instance_uid: enriched.study_instance_uid,
      pacs_status: 'Images Ready',
      pacs_viewer_url: enriched.pacs_viewer_url
    });
    if (enriched.status === 'ready_for_review') {
      broadcastEvent('study:ready_for_review', {
        study_id: enriched.id,
        accession_number: enriched.accession_number,
        full_name: enriched.full_name,
        modality: enriched.modality,
        study_name: enriched.study_name,
        image_count: enriched.image_count,
        pacs_status: 'Images Ready'
      });
    } else {
      broadcastEvent('study:updated', {
        study_id: enriched.id,
        status: enriched.status,
        pacs_status: 'Images Ready'
      });
    }

    res.json({
      ok: true,
      study_id: enriched.id,
      accession_number: enriched.accession_number,
      status: enriched.status,
      pacs_status: enriched.pacs_status,
      study_instance_uid: enriched.study_instance_uid,
      pacs_viewer_url: enriched.pacs_viewer_url,
      message: 'تم ربط صور PACS وتحديث حالة الفحص إلى Images Ready بنجاح.'
    });
  } catch (err) {
    console.error('POST /api/pacs/webhook error:', err);
    res.status(500).json({ error: 'تعذر معالجة إشعار PACS.' });
  }
});

// ─── Backup & Restore ───────────────────────────────────────────────────────

function removeTemporaryFile(filePath) {
  try {
    fs.rmSync(filePath, { force: true });
  } catch (err) {
    console.warn('Temporary file cleanup failed:', err.message);
  }
}

async function createBackupSnapshot() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ris-backup-'));
  const filePath = path.join(directory, 'radiology.db');
  const cleanup = () => {
    removeTemporaryFile(filePath);
    try {
      fs.rmdirSync(directory);
    } catch (err) {
      if (err.code !== 'ENOENT') console.warn('Backup directory cleanup failed:', err.message);
    }
  };
  try {
    await db.createSnapshot(filePath);
    return { filePath, cleanup };
  } catch (err) {
    cleanup();
    throw err;
  }
}

const AUTO_BACKUP_RETENTION_DAYS = 14;
let autoBackupTimer = null;

function getAutoBackupDir() {
  const dir = path.join(runtimePaths.backupsDir, 'auto');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function listStoredAutoBackups() {
  const dir = getAutoBackupDir();
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  return entries
    .filter((e) => e.isFile() && /^radiology-(?:auto|manual)-\d{4}-\d{2}-\d{2}(?:-\d{6})?\.db$/.test(e.name))
    .map((e) => {
      const fullPath = path.join(dir, e.name);
      const stat = fs.statSync(fullPath);
      return {
        filename: e.name,
        kind: e.name.startsWith('radiology-manual-') ? 'manual' : 'auto',
        size_bytes: stat.size,
        created_at: stat.mtime.toISOString()
      };
    })
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
}

function pruneOldAutoBackups() {
  try {
    const dir = getAutoBackupDir();
    const cutoffMs = Date.now() - AUTO_BACKUP_RETENTION_DAYS * 86400 * 1000;
    for (const item of listStoredAutoBackups()) {
      if (Date.parse(item.created_at) < cutoffMs) {
        fs.rmSync(path.join(dir, item.filename), { force: true });
      }
    }
  } catch (err) {
    console.warn('Auto-backup prune warning:', err.message);
  }
}

let autoBackupInFlight = null;

async function ensureDailyAutoBackup({ force = false } = {}) {
  if (autoBackupInFlight) return autoBackupInFlight;
  autoBackupInFlight = (async () => {
    const dir = getAutoBackupDir();
    const today = getTodayDateString();
    const now = new Date();
    const hhmmss = `${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}${String(now.getSeconds()).padStart(2, '0')}`;
    const filename = force
      ? `radiology-manual-${today}-${hhmmss}.db`
      : `radiology-auto-${today}.db`;
    const targetPath = path.join(dir, filename);
    if (!force && fs.existsSync(targetPath)) {
      const stat = fs.statSync(targetPath);
      return { created: false, filename, size_bytes: stat.size, created_at: stat.mtime.toISOString() };
    }
    const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
    try {
      await db.createSnapshot(tmpPath);
      fs.renameSync(tmpPath, targetPath);
    } finally {
      if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true });
    }
    pruneOldAutoBackups();
    const stat = fs.statSync(targetPath);
    return { created: true, filename, size_bytes: stat.size, created_at: stat.mtime.toISOString() };
  })();
  try {
    return await autoBackupInFlight;
  } finally {
    autoBackupInFlight = null;
  }
}

app.get('/api/admin/backups', requireRoles('admin'), async (_req, res) => {
  try {
    const toggles = await getEffectiveFeatureToggles();
    if (toggles.enable_daily_auto_backup) {
      await ensureDailyAutoBackup({ force: false }).catch((err) => console.warn('Lazy daily auto-backup warning:', err.message));
    }
    const today = getTodayDateString();
    const backups = listStoredAutoBackups();
    const hasTodayAuto = backups.some((b) => b.filename === `radiology-auto-${today}.db` || b.filename.startsWith(`radiology-manual-${today}`));
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      auto_backup_enabled: Boolean(toggles.enable_daily_auto_backup),
      retention_days: AUTO_BACKUP_RETENTION_DAYS,
      today,
      has_today_backup: hasTodayAuto,
      backups
    });
  } catch (err) {
    console.error('GET /api/admin/backups error:', err);
    res.status(500).json({ error: 'تعذر قراءة سجل النسخ الاحتياطية.' });
  }
});

app.post('/api/admin/backups/run-now', requireRoles('admin'), async (req, res) => {
  try {
    const snap = await ensureDailyAutoBackup({ force: true });
    await db.createAuditLog({
      study_id: null,
      action_type: 'edit',
      old_values: '{}',
      new_values: JSON.stringify(snap),
      reason: 'manual_sqlite_backup_snapshot',
      changed_by: req.user.id,
      approved_by: req.user.id
    });
    res.status(201).json({
      ...snap,
      backups: listStoredAutoBackups(),
      message: `تم حفظ نسخة احتياطية فورية لقاعدة البيانات (${snap.filename}).`
    });
  } catch (err) {
    console.error('POST /api/admin/backups/run-now error:', err);
    res.status(500).json({ error: 'تعذر إنشاء النسخة الاحتياطية الفورية.' });
  }
});

app.get('/api/admin/backups/:filename', requireRoles('admin'), (req, res) => {
  const safeName = path.basename(String(req.params.filename || ''));
  if (!/^radiology-(?:auto|manual)-\d{4}-\d{2}-\d{2}(?:-\d{6})?\.db$/.test(safeName)) {
    return res.status(400).json({ error: 'اسم ملف النسخة الاحتياطية غير صالح.' });
  }
  const fullPath = path.join(getAutoBackupDir(), safeName);
  if (!fs.existsSync(fullPath)) {
    return res.status(404).json({ error: 'ملف النسخة الاحتياطية غير موجود.' });
  }
  res.setHeader('Cache-Control', 'no-store');
  res.download(fullPath, safeName);
});

app.get('/api/backup', requireRoles('admin'), async (req, res) => {
  let snapshot;
  try {
    snapshot = await createBackupSnapshot();
    if (res.destroyed) return snapshot.cleanup();
    const filename = `radiology-backup-${getTodayDateString()}.db`;
    res.setHeader('Cache-Control', 'no-store');
    res.download(snapshot.filePath, filename, (err) => {
      snapshot.cleanup();
      if (err && !res.headersSent) {
        console.error('Backup download error:', err);
        res.status(500).json({ error: 'تعذر تحميل النسخة الاحتياطية.' });
      }
    });
  } catch (err) {
    snapshot?.cleanup();
    console.error('GET /api/backup error:', err);
    res.status(500).json({ error: 'حدث خطأ أثناء تجهيز النسخة الاحتياطية.' });
  }
});

// Hold SQLite's writer reservation while staging: other SQLite writers cannot
// interleave with the snapshot. All managed filesystem writers must run through
// this server and its maintenance barrier (see deployment documentation).
async function withExternalWriterLock(work) {
  const connection = await new Promise((resolve, reject) => {
    const c = new sqlite3.Database(db.DB_PATH, err => err ? reject(err) : resolve(c));
  });
  connection.configure('busyTimeout', 5000);
  const run = sql => new Promise((resolve, reject) => connection.run(sql, err => err ? reject(err) : resolve()));
  let begun = false;
  try {
    await run('BEGIN IMMEDIATE'); begun = true;
    return await work();
  } finally {
    if (begun) await run('ROLLBACK').catch(() => {});
    await new Promise(resolve => connection.close(resolve));
  }
}
async function stageFullBackup() {
  fullRestore.validateTargets([db.DB_PATH, UPLOADS_DIR, BRANDING_DIR]);
  return withExternalWriterLock(() => fullBackup.makeStage({ db, uploadsDir: UPLOADS_DIR, brandingDir: BRANDING_DIR }));
}

app.get('/api/backup/full', requireRoles('admin'), async (req, res) => {
  let stage, locked = false;
  try {
    await beginMaintenance(req); locked = true;
    stage = await stageFullBackup();
    endMaintenance(); locked = false;
    if (res.destroyed) return;
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="ris-full-backup-${getTodayDateString()}.zip"`);
    res.setHeader('Cache-Control', 'no-store');
    await fullBackup.writeArchive(stage, res);
  } catch (err) {
    console.error('Full backup error:', err);
    if (!res.headersSent && !res.destroyed) res.status(err.status || 500).json({ error: err.status ? err.message : 'تعذر إنشاء النسخة الاحتياطية الشاملة.' });
    else if (!res.destroyed) res.destroy();
  } finally {
    if (locked) endMaintenance();
    if (stage) await stage.cleanup().catch(err => console.warn('Backup cleanup failed:', err.message));
  }
});

const fullRestoreUpload = multer({
  storage: multer.diskStorage({
    destination: (req, _file, cb) => {
      try { req.restoreUploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ris-upload-')); cb(null, req.restoreUploadDir); }
      catch (err) { cb(err); }
    },
    filename: (_req, _file, cb) => cb(null, 'archive.zip')
  }),
  limits: { fileSize: 24 * 1024 ** 3, files: 1, fields: 0 }
}).single('backup');

async function readSchemaVersion(file) {
  const connection = await new Promise((resolve, reject) => {
    const c = new sqlite3.Database(file, sqlite3.OPEN_READONLY, err => err ? reject(err) : resolve(c));
  });
  try { return await new Promise((resolve, reject) => connection.get('PRAGMA user_version', (err, row) => err ? reject(err) : resolve(row.user_version))); }
  finally { await new Promise(resolve => connection.close(resolve)); }
}

// Full restore pipeline shared by the upload endpoint and by "restore from a
// stored backup" in the system dashboard. The archive is validated completely
// (manifest, checksums, SQLite header, schema version) before the maintenance
// barrier is taken, a safety backup is written, and the swap is journalled so a
// crash or failure rolls back to the previous data.
async function executeFullRestore(req, res, archivePath) {
  let extracted, plan, safetyStage, locked = false, journalStarted = false, committed = false, failedRecovery = false;
  const targets = [db.DB_PATH, UPLOADS_DIR, BRANDING_DIR];
  const safetyPath = `${db.DB_PATH}.pre-restore-full.zip`;
  const safetyTemp = `${safetyPath}.${crypto.randomBytes(8).toString('hex')}.tmp`;
  try {
    extracted = await fullBackup.extractAndValidate(archivePath);
    const inputDb = path.join(extracted.dir, 'radiology.db');
    const header = Buffer.alloc(100);
    const fd = fs.openSync(inputDb, 'r');
    try { fs.readSync(fd, header, 0, 100, 0); } finally { fs.closeSync(fd); }
    if (validateSqliteBuffer(header)) throw new Error('Invalid SQLite header');
    await verifySqliteFileIntegrity(inputDb);
    if (await readSchemaVersion(inputDb) !== extracted.manifest.schema_version) throw new Error('Database schema version mismatch');
    plan = await fullRestore.prepare(extracted.dir, targets);
    await beginMaintenance(req); locked = true;
    if (fs.existsSync(plan.journal)) throw new Error('Unresolved restore journal; restart the server first');
    safetyStage = await stageFullBackup();
    await fullBackup.writeArchive(safetyStage, fs.createWriteStream(safetyTemp, { flags: 'wx', mode: 0o600 }));
    const safetyFd = fs.openSync(safetyTemp, 'r');
    try { fs.fsyncSync(safetyFd); } finally { fs.closeSync(safetyFd); }
    fs.renameSync(safetyTemp, safetyPath);
    // Persist the safety archive name before touching the active system.
    fullRestore.syncDir(path.dirname(safetyPath));
    await db.closeConnection();
    if (fs.existsSync(`${db.DB_PATH}-wal`) || fs.existsSync(`${db.DB_PATH}-shm`)) {
      throw Object.assign(new Error('قاعدة البيانات ما زالت مفتوحة في عملية أخرى؛ أغلقها ثم أعد المحاولة.'), { status: 409 });
    }
    journalStarted = true;
    fullRestore.begin(plan);
    await db.initDatabase();
    // A restored session table must not revive sessions revoked since the backup.
    await db.run('DELETE FROM user_sessions');
    fullRestore.commit(plan); committed = true;
    appIconCache.clear();
    try { fullRestore.finish(plan); } catch (cleanupError) { console.warn('Restore cleanup deferred until restart:', cleanupError.message); }
    endMaintenance(); locked = false;
    res.json({ message: 'تمت الاستعادة الشاملة. يرجى تسجيل الدخول مجدداً.', safety_backup: path.basename(safetyPath) });
    // Strict-privacy delivery checks are asynchronous; wait until the restore
    // event is written before closing streams so clients can discard stale state.
    await broadcastEvent('system:restored');
    for (const client of sseClients.keys()) client.end();
    sseClients.clear();
  } catch (err) {
    console.error('Full restore error:', err);
    try {
      if (journalStarted && !committed) {
        if (db.getDb()) await db.closeConnection();
        fullRestore.rollback(plan);
      }
      if (!db.getDb()) await db.initDatabase();
    } catch (recoverErr) {
      failedRecovery = true;
      console.error('Full restore recovery failed:', recoverErr);
    }
    if (locked && !failedRecovery) { endMaintenance(); locked = false; }
    if (failedRecovery) res.status(500).json({ error: 'تعذرت استعادة الحالة السابقة؛ أوقف الخادم وراجع نسخة الأمان التلقائية.' });
    else res.status(err.status || 400).json({ error: err.status ? err.message : 'النسخة الشاملة غير صالحة أو تعذرت استعادتها؛ لم يتم اعتماد التغييرات.' });
  } finally {
    if (plan && !journalStarted) fullRestore.cleanupStaging(plan);
    removeTemporaryFile(safetyTemp);
    if (safetyStage) await safetyStage.cleanup().catch(() => {});
    if (extracted) await extracted.cleanup().catch(() => {});
    if (req.restoreUploadDir) fs.rmSync(req.restoreUploadDir, { recursive: true, force: true });
    if (locked && !failedRecovery) endMaintenance();
  }
}

app.post('/api/restore/full', requireRoles('admin'), (req, res, next) => {
  fullRestoreUpload(req, res, err => {
    if (err || !req.file) {
      if (req.restoreUploadDir) fs.rmSync(req.restoreUploadDir, { recursive: true, force: true });
      return res.status(400).json({ error: 'تعذر رفع النسخة الشاملة (ZIP حتى 24 جيجابايت).' });
    }
    next();
  });
}, (req, res) => executeFullRestore(req, res, req.file.path));


// Database-only restore cannot coordinate uploads, branding, or session revocation.
app.post('/api/restore', requireRoles('admin'), (_req, res) => {
  res.status(410).json({ error: 'استعادة قاعدة البيانات وحدها معطلة؛ استخدم الاستعادة الشاملة بصيغة ZIP.' });
});


// ─── System Administration: central server, storage, backups, Windows service ─
//
// Every endpoint here is admin-only. The dashboard is intentionally read-mostly:
// destructive actions require an explicit confirmation string and always keep a
// recoverable copy of the previous state.

async function auditSystemAction(req, reason, details) {
  try {
    await db.createAuditLog({
      study_id: null,
      action_type: 'edit',
      old_values: '{}',
      new_values: JSON.stringify(details || {}),
      reason,
      changed_by: req.user.id,
      approved_by: req.user.id
    });
  } catch (err) {
    console.warn('System audit log warning:', err.message);
  }
}

// A scheduled/managed full backup runs behind the same maintenance barrier and
// SQLite writer reservation as the manual download, so no managed file is being
// written while it is copied.
async function writeManagedFullBackup(destination, { req = null } = {}) {
  let locked = false;
  // Release the calling administration request from the maintenance drain so a
  // dashboard-triggered backup can take the barrier; a scheduled backup passes
  // null and simply waits for other requests.
  await beginMaintenance(req);
  locked = true;
  try {
    const stage = await stageFullBackup();
    try {
      await fullBackup.writeArchive(stage, fs.createWriteStream(destination, { flags: 'wx', mode: 0o600 }));
    } finally {
      await stage.cleanup().catch((err) => console.warn('Backup cleanup failed:', err.message));
    }
  } finally {
    if (locked) endMaintenance();
  }
}

async function readActiveSessions() {
  const rows = await db.all(
    `SELECT s.user_id, s.created_at, s.expires_at, u.username, u.full_name, u.role
       FROM user_sessions s JOIN users u ON u.id = s.user_id
      WHERE s.expires_at > datetime('now')
      ORDER BY u.username ASC, s.created_at ASC`
  ).catch(() => []);
  return systemInfo.summarizeSessions(rows || []);
}

async function buildSystemOverview(req) {
  const started = Date.now();
  const addresses = systemInfo.listNetworkAddresses(os.networkInterfaces(), PORT, { bindHost: BIND_HOST });
  const lanAddress = addresses.find((item) => item.reachable_from_lan);
  const directBase = lanAddress ? `http://${lanAddress.address}:${PORT}` : `http://localhost:${PORT}`;
  const publicBase = publicOrigin || directBase;
  const [sessions, dbRow, schemaRow, backupStatus, serviceStatus] = await Promise.all([
    readActiveSessions(),
    db.get('SELECT 1 AS ok').catch(() => null),
    db.get('PRAGMA user_version').catch(() => null),
    backupManager.getStatus().catch((err) => ({ error: err.message })),
    systemService.status().catch((err) => ({ supported: false, detail: err.message }))
  ]);
  const storage = storageManager.status();
  const disk = systemInfo.diskSpace(runtimePaths.dataRoot);
  const networkWarnings = systemInfo.connectionWarnings({
    addresses,
    publicOrigin,
    port: PORT,
    bindHost: BIND_HOST
  });
  const warnings = [...networkWarnings];
  if (!dbRow) warnings.push('قاعدة البيانات لا تستجيب حالياً. تحقق من مساحة القرص ومن ملفات السجل.');
  if (storage.config_error) warnings.push(storage.config_error);
  if (storage.pending_restart) warnings.push(`تم تغيير مسار البيانات إلى ${storage.data_dir} في ملف الإعدادات؛ أعد تشغيل الخادم لتفعيله.`);
  if (!serviceStatus.autostart || !serviceStatus.autostart.configured) {
    warnings.push('التشغيل التلقائي مع Windows غير مُهيّأ. استخدم مثبّت MedCore أو سكربت التشغيل التلقائي (docs/WINDOWS-AUTOSTART.md) حتى لا يحتاج الموظفون لتشغيل الخادم يدوياً.');
  }
  if (backupStatus && Array.isArray(backupStatus.warnings)) warnings.push(...backupStatus.warnings);
  return {
    app: {
      name: 'MedCore',
      version: APP_VERSION,
      powered_by: 'Powered by MK',
      started_at: STARTED_AT.toISOString(),
      uptime_sec: Math.round((Date.now() - STARTED_AT.getTime()) / 1000),
      pid: process.pid,
      node: process.version,
      platform: `${process.platform} ${process.arch}`,
      server_time: new Date().toISOString(),
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || ''
    },
    server: {
      port: PORT,
      bind_host: BIND_HOST,
      maintenance: maintenanceInProgress,
      single_instance_guard: Boolean(serverLock),
      public_origin: publicOrigin,
      proxy_required_for_lan_access: isLoopbackHost(BIND_HOST),
      urls: {
        localhost: `http://localhost:${PORT}/`,
        reception: `${publicBase}/`,
        doctor: `${publicBase}/doctor.html`,
        admin: `${publicBase}/admin.html`
      },
      requested_by: req && req.ip ? req.ip : ''
    },
    network: {
      addresses,
      public_exposure_detected: addresses.some((item) => item.listening && item.kind === 'public'),
      warnings: networkWarnings
    },
    sessions: {
      active_sessions: sessions.active_sessions,
      active_users: sessions.active_users,
      users: sessions.users,
      event_streams: sseClients.size
    },
    storage: {
      ...storage,
      database: systemInfo.databaseSize(db.DB_PATH),
      disk,
      logs_dir: runtimePaths.logsDir,
      backups_dir: runtimePaths.backupsDir,
      uploads_size_bytes: systemInfo.directoryBytes(runtimePaths.uploadsDir)
    },
    backup: backupStatus,
    service: serviceStatus,
    health: {
      database_ok: Boolean(dbRow && dbRow.ok === 1),
      schema_version: schemaRow ? Number(schemaRow.user_version) || 0 : null,
      response_ms: Date.now() - started
    },
    version: APP_VERSION,
    warnings
  };
}

app.get('/api/admin/system/overview', requireRoles('admin'), async (req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    res.json(await buildSystemOverview(req));
  } catch (err) {
    errorLogger.logServerError('systemOverview', err);
    console.error('GET /api/admin/system/overview error:', err);
    res.status(500).json({ error: 'تعذر قراءة حالة الخادم.' });
  }
});

function renderDiagnosticsText(data) {
  const lines = [];
  const push = (label, value) => lines.push(`${label}: ${value === undefined || value === null ? '' : value}`);
  lines.push('MedCore diagnostics');
  push('generated_at', data.generated_at);
  push('version', data.app.version);
  push('uptime_sec', data.app.uptime_sec);
  push('pid', data.app.pid);
  push('node', data.app.node);
  push('platform', data.app.platform);
  push('port', data.server.port);
  push('bind_host', data.server.bind_host);
  push('data_dir', data.paths.data_dir);
  push('db_path', data.paths.db_path);
  push('uploads_dir', data.paths.uploads_dir);
  push('logs_dir', data.paths.logs_dir);
  push('storage_config', data.paths.config_path);
  push('schema_version', data.database.schema_version);
  push('quick_check', data.database.quick_check);
  push('database_bytes', data.database.size.total_bytes);
  push('free_disk_bytes', data.storage.free_bytes);
  push('backup_destination', data.backup.destination);
  push('backup_last_success', data.backup.last_successful_backup);
  push('service_autostart', data.service.autostart && data.service.autostart.mode);
  push('warnings', data.warnings.join(' | '));
  lines.push('');
  lines.push('--- system.log (tail) ---');
  lines.push(data.logs.system);
  lines.push('--- server-errors.log (tail) ---');
  lines.push(data.logs.errors);
  return lines.join('\n');
}

app.get('/api/admin/system/diagnostics', requireRoles('admin'), async (req, res) => {
  try {
    const overview = await buildSystemOverview(req);
    const quick = await db.get('PRAGMA quick_check').catch(() => null);
    const counts = {};
    for (const table of ['patients', 'studies', 'users', 'user_sessions']) {
      const row = await db.get(`SELECT COUNT(*) AS count FROM ${table}`).catch(() => null);
      counts[table] = row ? Number(row.count) || 0 : null;
    }
    const data = {
      generated_at: new Date().toISOString(),
      app: overview.app,
      server: { port: overview.server.port, bind_host: overview.server.bind_host },
      paths: {
        data_dir: runtimePaths.dataRoot,
        db_path: runtimePaths.dbPath,
        uploads_dir: runtimePaths.uploadsDir,
        branding_dir: runtimePaths.brandingDir,
        backups_dir: runtimePaths.backupsDir,
        logs_dir: runtimePaths.logsDir,
        config_path: storageConfig.resolveStorageConfigPath()
      },
      environment: {
        MEDCORE_SERVICE_MODE: process.env.MEDCORE_SERVICE_MODE === '1',
        MEDCORE_RESTART_SUPERVISED: process.env.MEDCORE_RESTART_SUPERVISED === '1',
        MEDCORE_DATA_DIR_OVERRIDE: Boolean(String(process.env.MEDCORE_DATA_DIR || '').trim()),
        RIS_PUBLIC_ORIGIN_SET: Boolean(publicOrigin),
        RIS_TRUST_PROXY: process.env.RIS_TRUST_PROXY || 'false'
      },
      database: {
        size: systemInfo.databaseSize(db.DB_PATH),
        schema_version: overview.health.schema_version,
        quick_check: quick ? String(Object.values(quick)[0]) : 'unknown',
        counts
      },
      storage: overview.storage,
      backup: overview.backup,
      service: overview.service,
      warnings: overview.warnings,
      logs: {
        system: readLogTail(path.join(runtimePaths.logsDir, 'system.log'), 32 * 1024),
        errors: readLogTail(path.join(runtimePaths.logsDir, 'server-errors.log'), 32 * 1024)
      }
    };
    if (String(req.query.download || '') === '1') {
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="medcore-diagnostics-${getTodayDateString()}.txt"`);
      return res.send(renderDiagnosticsText(data));
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json(data);
  } catch (err) {
    errorLogger.logServerError('systemDiagnostics', err);
    console.error('GET /api/admin/system/diagnostics error:', err);
    res.status(500).json({ error: 'تعذر إنشاء تقرير التشخيص.' });
  }
});

// ─── Data storage location ──────────────────────────────────────────────────

app.get('/api/admin/system/storage', requireRoles('admin'), async (_req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ...storageManager.status(),
      database: systemInfo.databaseSize(db.DB_PATH),
      disk: systemInfo.diskSpace(runtimePaths.dataRoot),
      uploads_size_bytes: systemInfo.directoryBytes(runtimePaths.uploadsDir)
    });
  } catch (err) {
    console.error('GET /api/admin/system/storage error:', err);
    res.status(500).json({ error: 'تعذر قراءة إعدادات التخزين.' });
  }
});

app.post('/api/admin/system/storage/validate', requireRoles('admin'), async (req, res) => {
  try {
    const report = await storageManager.inspect(req.body && req.body.path);
    res.status(report.ok ? 200 : 400).json(report);
  } catch (err) {
    console.error('POST /api/admin/system/storage/validate error:', err);
    res.status(500).json({ ok: false, errors: ['تعذر التحقق من المسار المحدد.'], warnings: [] });
  }
});

app.post('/api/admin/system/storage/migrate', requireRoles('admin'), async (req, res) => {
  const body = req.body || {};
  if (String(body.confirm || '') !== 'MIGRATE') {
    return res.status(400).json({ error: 'لتأكيد نقل بيانات المرضى اكتب كلمة MIGRATE في خانة التأكيد.' });
  }
  let locked = false;
  try {
    // Freeze writes and drain in-flight requests before any file is read.
    await beginMaintenance(req);
    locked = true;
    const report = await storageManager.migrate(body.path);
    await auditSystemAction(req, 'system_storage_migration', {
      target: report.target,
      previous_data_dir: report.previous_data_dir,
      files_copied: report.files_copied,
      bytes_copied: report.bytes_copied
    });
    systemLog.log('info', 'storage.migrate.completed', { by: req.user.username, target: report.target });
    storageActivationPending = true;
    // Belt and braces: the HTTP gate above only covers API requests, so block
    // writes inside the database layer too (scheduled backups, audit trails,
    // timers). The running process still holds the OLD file until the restart.
    db.setWritesBlocked(STORAGE_ACTIVATION_MESSAGE);
    endMaintenance();
    locked = false;
    res.json({
      ...report,
      writes_blocked: true,
      message: 'تم نقل البيانات بنجاح. أعد تشغيل الخادم الآن لتفعيل المسار الجديد؛ تم إيقاف تسجيل البيانات مؤقتاً حتى إعادة التشغيل.'
    });
  } catch (err) {
    console.error('POST /api/admin/system/storage/migrate error:', err);
    if (locked) { endMaintenance(); locked = false; }
    res.status(err.status || 500).json({ error: err.message || 'تعذر نقل بيانات المرضى.' });
  } finally {
    if (locked) endMaintenance();
  }
});

// ─── Backup & restore controls ──────────────────────────────────────────────

app.get('/api/admin/system/backup', requireRoles('admin'), async (_req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    res.json(await backupManager.getStatus());
  } catch (err) {
    console.error('GET /api/admin/system/backup error:', err);
    res.status(500).json({ error: 'تعذر قراءة حالة النسخ الاحتياطي.' });
  }
});

// A backup destination must never overlap a folder the web server publishes.
// Resolve the nearest existing ancestor before checking so symlink/junction
// aliases cannot bypass the policy, including not-yet-created child folders.
const FORBIDDEN_BACKUP_ROOTS = [PUBLIC_DIR, BRANDING_DIR, UPLOADS_DIR];
function canonicalPathWithMissingTail(target) {
  const absolute = path.resolve(target);
  let current = absolute;
  const missing = [];
  while (true) {
    try {
      fs.lstatSync(current);
      break;
    } catch (err) {
      if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') return '';
      const parent = path.dirname(current);
      if (parent === current) return '';
      missing.unshift(path.basename(current));
      current = parent;
    }
  }
  try {
    const real = (fs.realpathSync.native || fs.realpathSync)(current);
    return path.resolve(real, ...missing);
  } catch (_) {
    // In particular, refuse dangling links instead of comparing their lexical
    // path and accidentally approving a target that will resolve after mkdir.
    return '';
  }
}
function pathsOverlap(left, right) {
  const normalize = value => process.platform === 'win32' ? value.toLowerCase() : value;
  const a = normalize(path.resolve(left));
  const b = normalize(path.resolve(right));
  const aToB = path.relative(a, b);
  const bToA = path.relative(b, a);
  const inside = relative => relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
  return inside(aToB) || inside(bToA);
}
function backupDestinationProblem(target) {
  const resolved = canonicalPathWithMissingTail(target);
  if (!resolved) return 'تعذر التحقق من المسار الحقيقي لوجهة النسخ الاحتياطية. اختر مساراً صالحاً وغير مرتبط برابط رمزي غير متاح.';
  for (const root of FORBIDDEN_BACKUP_ROOTS) {
    const resolvedRoot = canonicalPathWithMissingTail(root);
    if (!resolvedRoot) return 'تعذر التحقق من مسار ملفات الويب أو المرفقات؛ أوقف إعداد النسخ الاحتياطي حتى إصلاح المسارات.';
    if (pathsOverlap(resolved, resolvedRoot)) {
      return `لا يمكن استخدام مسار يتداخل مع مجلد يخدمه الخادم عبر الويب أو مع المرفقات (${resolvedRoot}). اختر مجلداً مستقلاً.`;
    }
  }
  return '';
}

app.put('/api/admin/system/backup/config', requireRoles('admin'), async (req, res) => {
  try {
    const body = req.body || {};
    if (body.destination !== undefined && String(body.destination).trim()) {
      const forbidden = backupDestinationProblem(String(body.destination).trim());
      if (forbidden) return res.status(400).json({ error: forbidden });
      const probe = backupManager.destinationStatus(path.resolve(String(body.destination).trim()));
      if (!probe.drive_ok) return res.status(400).json({ error: probe.error || 'وجهة النسخ الاحتياطية غير متاحة.' });
      try {
        fs.mkdirSync(path.resolve(String(body.destination).trim()), { recursive: true, mode: 0o700 });
        fs.accessSync(path.resolve(String(body.destination).trim()), fs.constants.W_OK);
      } catch (err) {
        return res.status(400).json({ error: `لا توجد صلاحية كتابة في وجهة النسخ الاحتياطية: ${err.message}` });
      }
    }
    const config = await backupManager.saveConfig(body);
    await auditSystemAction(req, 'system_backup_config', config);
    systemLog.log('info', 'backup.config.updated', { by: req.user.username, config });
    res.json({ config, status: await backupManager.getStatus() });
  } catch (err) {
    console.error('PUT /api/admin/system/backup/config error:', err);
    res.status(500).json({ error: 'تعذر حفظ إعدادات النسخ الاحتياطي.' });
  }
});

app.post('/api/admin/system/backup/validate-destination', requireRoles('admin'), async (req, res) => {
  try {
    const raw = String((req.body && req.body.path) || '').trim();
    if (!raw) return res.status(400).json({ ok: false, error: 'أدخل مسار وجهة النسخ الاحتياطية.' });
    const target = path.resolve(raw);
    const forbidden = backupDestinationProblem(target);
    if (forbidden) return res.status(400).json({ ok: false, ok_to_use: false, error: forbidden, errors: [forbidden] });
    const status = backupManager.destinationStatus(target);
    res.status(status.ok ? 200 : 400).json({ ...status, ok: status.ok });
  } catch (err) {
    console.error('POST /api/admin/system/backup/validate-destination error:', err);
    res.status(500).json({ ok: false, error: 'تعذر التحقق من وجهة النسخ الاحتياطية.' });
  }
});

app.post('/api/admin/system/backup/run', requireRoles('admin'), async (req, res) => {
  try {
    const kind = req.body && (req.body.kind === 'database' || req.body.kind === 'full') ? req.body.kind : null;
    const result = await backupManager.run({ trigger: 'manual', kind, req });
    await auditSystemAction(req, 'system_backup_run', { file: result.file, bytes: result.bytes, kind: result.kind, verified: result.verified });
    res.status(201).json({
      ...result,
      status: await backupManager.getStatus(),
      message: `تم إنشاء نسخة احتياطية (${result.file}) والتحقق من سلامتها.`
    });
  } catch (err) {
    console.error('POST /api/admin/system/backup/run error:', err);
    res.status(err.status || 500).json({ error: err.message || 'تعذر إنشاء النسخة الاحتياطية.' });
  }
});

app.post('/api/admin/system/backup/verify', requireRoles('admin'), async (req, res) => {
  try {
    const report = await backupManager.verifyBackup(String((req.body && req.body.file) || ''));
    res.status(report.ok ? 200 : 422).json(report);
  } catch (err) {
    console.error('POST /api/admin/system/backup/verify error:', err);
    res.status(err.status || 500).json({ ok: false, error: err.message || 'تعذر التحقق من النسخة الاحتياطية.' });
  }
});

app.get('/api/admin/system/backup/download', requireRoles('admin'), async (req, res) => {
  try {
    const target = await backupManager.restoreTargetPath(String(req.query.file || ''));
    res.setHeader('Cache-Control', 'no-store');
    res.download(target, path.basename(target));
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message || 'ملف النسخة الاحتياطية غير متاح.' });
  }
});

app.post('/api/admin/system/backup/restore', requireRoles('admin'), async (req, res) => {
  const body = req.body || {};
  if (String(body.confirm || '') !== 'RESTORE') {
    return res.status(400).json({ error: 'لتأكيد الاستعادة اكتب كلمة RESTORE في خانة التأكيد.' });
  }
  let archivePath;
  try {
    archivePath = await backupManager.restoreTargetPath(String(body.file || ''));
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message });
  }
  systemLog.log('warn', 'backup.restore.requested', { by: req.user.username, file: path.basename(archivePath) });
  await auditSystemAction(req, 'system_backup_restore', { file: path.basename(archivePath) });
  // Filesystem cleanup is performed by executeFullRestore itself.
  return executeFullRestore(req, res, archivePath);
});

// ─── Windows service / automatic startup ────────────────────────────────────

app.get('/api/admin/system/service', requireRoles('admin'), async (_req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    res.json(await systemService.status());
  } catch (err) {
    console.error('GET /api/admin/system/service error:', err);
    res.status(500).json({ error: 'تعذر قراءة حالة خدمة Windows.' });
  }
});

app.post('/api/admin/system/service/:action', requireRoles('admin'), async (req, res) => {
  const action = String(req.params.action || '').toLowerCase();
  if (!['start', 'stop', 'restart'].includes(action)) {
    return res.status(400).json({ error: 'إجراء غير معروف. المتاح: start أو stop أو restart.' });
  }
  // Restarting or stopping the service terminates this process, so the HTTP
  // response must be flushed before the control command runs.
  if (action !== 'start') {
    const supervised = String(process.env.MEDCORE_RESTART_SUPERVISED || '') === '1';
    const status = await systemService.status().catch(() => ({ can_control: false, supported: false }));
    if (!status.supported && !supervised) {
      return res.status(501).json({ error: status.detail || 'التحكم في الخدمة متاح على خادم Windows فقط.' });
    }
    await auditSystemAction(req, `system_service_${action}`, { service: systemService.serviceName });
    systemLog.log('warn', `service.${action}.scheduled`, { by: req.user.username });
    res.json({ ok: true, action, queued: true, message: action === 'restart' ? 'جارٍ إعادة تشغيل الخادم. أعد تحميل الصفحة بعد حوالي 15 ثانية.' : 'جارٍ إيقاف الخادم.' });
    setTimeout(() => {
      if (status.supported) {
        systemService.control(action).catch((err) => errorLogger.logServerError('serviceControl', err, { action }));
      } else if (supervised) {
        // The MedCore service wrapper restarts the child process automatically.
        process.exitCode = 75;
        process.exit(75);
      }
    }, 750);
    return;
  }
  try {
    const result = await systemService.control(action);
    await auditSystemAction(req, 'system_service_start', { service: systemService.serviceName, ok: result.ok });
    systemLog.log('info', 'service.start.result', { ok: result.ok });
    res.json({ ok: result.ok, action, output: result.output, state: result.state });
  } catch (err) {
    console.error('POST /api/admin/system/service/start error:', err);
    res.status(err.status || 500).json({ error: err.message || 'تعذر بدء الخدمة.' });
  }
});

// ─── Health Monitoring, External Timeout Isolation & Smart Image-Only Pruning ─

function getDiskSpaceMetrics(targetDir = UPLOADS_DIR, simulatedFreeGb = null) {
  let freeBytes = 0;
  let totalBytes = 0;
  try {
    if (typeof fs.statfsSync === 'function') {
      const stats = fs.statfsSync(targetDir);
      const blockSize = Number(stats.bsize) || 4096;
      const availBlocks = Number(stats.bavail ?? stats.bfree) || 0;
      const totalBlocks = Number(stats.blocks) || 0;
      freeBytes = availBlocks * blockSize;
      totalBytes = totalBlocks * blockSize;
    }
  } catch (_) {}

  const envSimulated = process.env.RIS_SIMULATED_FREE_DISK_GB !== undefined && process.env.RIS_SIMULATED_FREE_DISK_GB !== ''
    ? Number(process.env.RIS_SIMULATED_FREE_DISK_GB)
    : null;
  const effectiveSim = Number.isFinite(simulatedFreeGb)
    ? simulatedFreeGb
    : (Number.isFinite(envSimulated) ? envSimulated : null);

  if (effectiveSim !== null && effectiveSim >= 0) {
    freeBytes = Math.round(effectiveSim * (1024 ** 3));
    if (totalBytes < freeBytes) totalBytes = Math.max(freeBytes, 100 * (1024 ** 3));
  }

  return {
    free_bytes: freeBytes,
    total_bytes: totalBytes,
    free_gb: Math.round((freeBytes / (1024 ** 3)) * 100) / 100,
    total_gb: Math.round((totalBytes / (1024 ** 3)) * 100) / 100
  };
}

app.get('/api/health', async (req, res) => {
  const startedAt = Date.now();
  try {
    const [aliveRow, journalRow, syncRow, fkRow, busyRow] = await Promise.all([
      db.get('SELECT 1 AS alive'),
      db.get('PRAGMA journal_mode'),
      db.get('PRAGMA synchronous'),
      db.get('PRAGMA foreign_keys'),
      db.get('PRAGMA busy_timeout')
    ]);
    if (String(req.query.fast || '') === '1') {
      return res.json({
        ok: Boolean(aliveRow && aliveRow.alive === 1),
        app: 'MedCore',
        powered_by: 'Powered by MK',
        response_ms: Date.now() - startedAt
      });
    }
    const settingsRow = await db.get('SELECT auto_prune_images, min_free_disk_gb, prune_min_age_days FROM center_settings WHERE id = 1').catch(() => null);
    const minFreeGb = settingsRow && Number(settingsRow.min_free_disk_gb) > 0 ? Number(settingsRow.min_free_disk_gb) : 15;
    const autoPruneEnabled = Boolean(settingsRow && Number(settingsRow.auto_prune_images));
    const pruneMinAgeDays = settingsRow && Number(settingsRow.prune_min_age_days) > 0 ? Number(settingsRow.prune_min_age_days) : 180;
    const disk = getDiskSpaceMetrics(UPLOADS_DIR);

    const pacsHealth = await pacsService.checkHealth().catch((err) => ({ configured: true, reachable: false, status: 'offline', error: err.message }));

    res.json({
      ok: Boolean(aliveRow && aliveRow.alive === 1),
      app: 'MedCore',
      powered_by: 'Powered by MK',
      uptime_sec: Math.round(process.uptime()),
      response_ms: Date.now() - startedAt,
      timestamp: new Date().toISOString(),
      database: {
        ok: Boolean(aliveRow && aliveRow.alive === 1),
        journal_mode: journalRow ? String(Object.values(journalRow)[0] || '').toLowerCase() : 'unknown',
        synchronous: syncRow ? Number(Object.values(syncRow)[0]) : null,
        foreign_keys: fkRow ? Boolean(Number(Object.values(fkRow)[0])) : false,
        busy_timeout_ms: busyRow ? Number(Object.values(busyRow)[0]) : 0
      },
      storage: {
        ...disk,
        min_free_gb: minFreeGb,
        auto_prune_enabled: autoPruneEnabled,
        prune_min_age_days: pruneMinAgeDays,
        low_disk_warning: disk.total_bytes > 0 && disk.free_gb < minFreeGb
      },
      services: {
        orthanc_pacs: pacsHealth
      }
    });
  } catch (err) {
    errorLogger.logServerError('healthEndpoint', err);
    res.status(503).json({
      ok: false,
      app: 'MedCore',
      error: 'قاعدة البيانات غير جاهزة حالياً.',
      code: 'HEALTH_DEGRADED'
    });
  }
});

function measureDirectoryBytesSync(targetPath) {
  try {
    if (!fs.existsSync(targetPath)) return 0;
    const stat = fs.statSync(targetPath);
    if (stat.isFile()) return stat.size;
    if (!stat.isDirectory()) return 0;
    let total = 0;
    for (const entry of fs.readdirSync(targetPath, { withFileTypes: true })) {
      total += measureDirectoryBytesSync(path.join(targetPath, entry.name));
    }
    return total;
  } catch (_) {
    return 0;
  }
}

/**
 * Purges ONLY raw image files (local `images/` directory + legacy top-level image files
 * + Orthanc PACS raw DICOM study if present) for a completed study.
 * NEVER touches `approved/` PDFs, `drafts/`, `.pdf`, `.docx`, `patient_*_archive/`,
 * `report_text`, `patients`, or any financial ledger tables.
 */
async function purgeSingleStudyRawImages(study, actorUserId = null) {
  const dirInfo = getStudyUploadDir(study.patient_id, study.id);
  let freedBytes = 0;
  let removedFilesCount = 0;

  // HARD GUARD: the license-gated patient prior-studies archive
  // (uploads/patient-history/<patient_id>/) is protected medical documentation
  // and must NEVER be touched by smart image-only pruning under any setting.
  const patientHistoryRoot = path.resolve(PATIENT_HISTORY_DIR);
  if (dirInfo && path.resolve(dirInfo.fullPath).startsWith(patientHistoryRoot + path.sep)) {
    return {
      study_id: study.id,
      freed_bytes: 0,
      removed_images: 0,
      orthanc_purged: false,
      images_purged_at: null,
      skipped_patient_history: true
    };
  }

  if (dirInfo && fs.existsSync(dirInfo.fullPath)) {
    const imagesSubdir = path.join(dirInfo.fullPath, 'images');
    if (fs.existsSync(imagesSubdir)) {
      freedBytes += measureDirectoryBytesSync(imagesSubdir);
      try {
        for (const sub of fs.readdirSync(imagesSubdir)) {
          if (sub) removedFilesCount += 1;
        }
      } catch (_) {}
      fs.rmSync(imagesSubdir, { recursive: true, force: true });
    }

    // Remove only legacy top-level raw image files; strictly forbid touching PDFs/Word/approved/drafts
    for (const entry of fs.readdirSync(dirInfo.fullPath, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (!ALLOWED_IMAGE_EXTS.has(ext)) continue;
      const absImg = path.resolve(dirInfo.fullPath, entry.name);
      if (!absImg.startsWith(dirInfo.fullPath + path.sep)) continue;
      try {
        freedBytes += fs.statSync(absImg).size;
        fs.rmSync(absImg, { force: true });
        removedFilesCount += 1;
      } catch (_) {}
    }
  }

  let orthancPurged = false;
  if (study.orthanc_study_id) {
    try {
      const orthancRes = await pacsService.deleteOrthancStudy(study.orthanc_study_id);
      orthancPurged = Boolean(orthancRes && orthancRes.deleted);
    } catch (_) {
      orthancPurged = false;
    }
  }

  const purgedAt = new Date().toISOString();
  await db.run(
    `UPDATE studies
     SET images_purged = 1,
         images_purged_at = ?
     WHERE id = ?`,
    [purgedAt, study.id]
  );

  await db.createAuditLog({
    study_id: study.id,
    action_type: 'edit',
    old_values: JSON.stringify({ images_purged: 0 }),
    new_values: JSON.stringify({ images_purged: 1, images_purged_at: purgedAt, freed_bytes: freedBytes, orthanc_purged: orthancPurged }),
    reason: 'smart_image_pruning',
    changed_by: actorUserId,
    approved_by: actorUserId
  }).catch(() => {});

  return {
    study_id: study.id,
    freed_bytes: freedBytes,
    removed_images: removedFilesCount,
    orthanc_purged: orthancPurged,
    images_purged_at: purgedAt
  };
}

let smartPruneInFlight = null;

async function runSmartImagePruning({
  manual = false,
  respectThreshold = !manual,
  simulatedFreeGb = null,
  minFreeGbOverride = null,
  minAgeDaysOverride = null,
  actorUserId = null
} = {}) {
  if (smartPruneInFlight) return smartPruneInFlight;
  smartPruneInFlight = (async () => {
    const settingsRow = await db.get('SELECT auto_prune_images, min_free_disk_gb, prune_min_age_days FROM center_settings WHERE id = 1').catch(() => null);
    const autoEnabled = Boolean(settingsRow && Number(settingsRow.auto_prune_images));
    const minFreeGb = Number.isFinite(minFreeGbOverride) && minFreeGbOverride > 0
      ? minFreeGbOverride
      : (settingsRow && Number(settingsRow.min_free_disk_gb) > 0 ? Number(settingsRow.min_free_disk_gb) : 15);
    const minAgeDays = Number.isFinite(minAgeDaysOverride) && minAgeDaysOverride >= 0
      ? minAgeDaysOverride
      : (settingsRow && Number(settingsRow.prune_min_age_days) > 0 ? Number(settingsRow.prune_min_age_days) : 180);

    const initialDisk = getDiskSpaceMetrics(UPLOADS_DIR, simulatedFreeGb);
    if (!manual && !autoEnabled) {
      return {
        ok: true,
        skipped: true,
        reason: 'auto_prune_disabled',
        pruned_count: 0,
        freed_bytes: 0,
        free_gb: initialDisk.free_gb,
        min_free_gb: minFreeGb
      };
    }

    if (respectThreshold && initialDisk.total_bytes > 0 && initialDisk.free_gb >= minFreeGb) {
      return {
        ok: true,
        skipped: true,
        reason: 'sufficient_disk_space',
        pruned_count: 0,
        freed_bytes: 0,
        free_gb: initialDisk.free_gb,
        min_free_gb: minFreeGb
      };
    }

    const candidates = await db.all(
      `SELECT id, patient_id, accession_number, status, orthanc_study_id, created_at, images_purged
       FROM studies
       WHERE status = 'completed'
         AND COALESCE(images_purged, 0) = 0
         AND (julianday('now') - julianday(created_at)) >= ?
       ORDER BY created_at ASC, id ASC`,
      [minAgeDays]
    );

    let totalFreedBytes = 0;
    const prunedStudies = [];
    for (const candidate of candidates) {
      if (respectThreshold && prunedStudies.length > 0) {
        const currentFreeGb = Number.isFinite(simulatedFreeGb) || process.env.RIS_SIMULATED_FREE_DISK_GB
          ? initialDisk.free_gb + (totalFreedBytes / (1024 ** 3))
          : getDiskSpaceMetrics(UPLOADS_DIR).free_gb;
        if (currentFreeGb >= minFreeGb) break;
      }

      const itemResult = await purgeSingleStudyRawImages(candidate, actorUserId);
      totalFreedBytes += itemResult.freed_bytes;
      prunedStudies.push(itemResult);
    }

    const finalFreeGb = Number.isFinite(simulatedFreeGb) || process.env.RIS_SIMULATED_FREE_DISK_GB
      ? Math.round((initialDisk.free_gb + (totalFreedBytes / (1024 ** 3))) * 100) / 100
      : getDiskSpaceMetrics(UPLOADS_DIR).free_gb;

    return {
      ok: true,
      skipped: false,
      manual,
      pruned_count: prunedStudies.length,
      pruned_study_ids: prunedStudies.map((s) => s.study_id),
      freed_bytes: totalFreedBytes,
      freed_mb: Math.round((totalFreedBytes / (1024 * 1024)) * 100) / 100,
      free_gb_before: initialDisk.free_gb,
      free_gb_after: finalFreeGb,
      min_free_gb: minFreeGb,
      prune_min_age_days: minAgeDays
    };
  })();

  try {
    return await smartPruneInFlight;
  } finally {
    smartPruneInFlight = null;
  }
}

app.get('/api/admin/storage-pruning/status', requireRoles('admin'), async (_req, res) => {
  try {
    const settings = await db.getCenterSettings();
    const minFreeGb = Number(settings.min_free_disk_gb) > 0 ? Number(settings.min_free_disk_gb) : 15;
    const minAgeDays = Number(settings.prune_min_age_days) > 0 ? Number(settings.prune_min_age_days) : 180;
    const disk = getDiskSpaceMetrics(UPLOADS_DIR);
    const [eligibleRow, purgedRow] = await Promise.all([
      db.get(
        `SELECT COUNT(*) AS count FROM studies
         WHERE status = 'completed'
           AND COALESCE(images_purged, 0) = 0
           AND (julianday('now') - julianday(created_at)) >= ?`,
        [minAgeDays]
      ),
      db.get(`SELECT COUNT(*) AS count FROM studies WHERE COALESCE(images_purged, 0) = 1`)
    ]);
    res.json({
      ok: true,
      auto_prune_images: Boolean(Number(settings.auto_prune_images)),
      min_free_disk_gb: minFreeGb,
      prune_min_age_days: minAgeDays,
      eligible_completed_studies: eligibleRow ? Number(eligibleRow.count) || 0 : 0,
      already_purged_studies: purgedRow ? Number(purgedRow.count) || 0 : 0,
      storage: disk
    });
  } catch (err) {
    errorLogger.logServerError('storagePruningStatus', err);
    res.status(500).json({ error: 'تعذر قراءة حالة المساحة والأرشفة الذكية.' });
  }
});

app.put('/api/admin/storage-pruning/settings', requireRoles('admin'), async (req, res) => {
  try {
    const body = req.body || {};
    const current = await db.getCenterSettings();
    const auto_prune_images = body.auto_prune_images !== undefined
      ? ((body.auto_prune_images === 1 || body.auto_prune_images === '1' || body.auto_prune_images === true || body.auto_prune_images === 'true') ? 1 : 0)
      : (Number(current.auto_prune_images) ? 1 : 0);
    const min_free_disk_gb = body.min_free_disk_gb !== undefined && Number.isFinite(Number(body.min_free_disk_gb))
      ? Math.max(1, Math.min(2000, Math.round(Number(body.min_free_disk_gb) * 10) / 10))
      : (Number(current.min_free_disk_gb) > 0 ? Number(current.min_free_disk_gb) : 15);
    const prune_min_age_days = body.prune_min_age_days !== undefined && Number.isFinite(Number(body.prune_min_age_days))
      ? Math.max(1, Math.min(3650, Math.round(Number(body.prune_min_age_days))))
      : (Number(current.prune_min_age_days) > 0 ? Number(current.prune_min_age_days) : 180);

    await db.run(
      `UPDATE center_settings
       SET auto_prune_images = ?,
           min_free_disk_gb = ?,
           prune_min_age_days = ?,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = 1`,
      [auto_prune_images, min_free_disk_gb, prune_min_age_days]
    );
    const updated = await db.getCenterSettings();
    broadcastEvent('settings:updated', updated);
    res.json({
      ok: true,
      auto_prune_images: Boolean(auto_prune_images),
      min_free_disk_gb,
      prune_min_age_days,
      message: 'تم حفظ إعدادات الأرشفة الذكية للصور بنجاح.'
    });
  } catch (err) {
    errorLogger.logServerError('storagePruningSettings', err);
    res.status(500).json({ error: 'تعذر حفظ إعدادات الأرشفة الذكية.' });
  }
});

app.post('/api/admin/storage-pruning/run', requireRoles('admin'), async (req, res) => {
  try {
    const body = req.body || {};
    const result = await runSmartImagePruning({
      manual: body.manual !== false,
      respectThreshold: Boolean(body.respect_threshold),
      simulatedFreeGb: body.simulated_free_gb !== undefined ? Number(body.simulated_free_gb) : null,
      minFreeGbOverride: body.min_free_disk_gb !== undefined ? Number(body.min_free_disk_gb) : null,
      minAgeDaysOverride: body.prune_min_age_days !== undefined ? Number(body.prune_min_age_days) : null,
      actorUserId: req.user.id
    });
    res.json({
      ...result,
      message: result.pruned_count > 0
        ? `تمت أرشفة ومسح الصور الخام لعدد ${result.pruned_count} حالة قديمة وتوفير ${result.freed_mb} MB مع الحفاظ التام على جميع التقارير وملفات PDF.`
        : 'لا توجد حالات قديمة مستحقة لتنظيف الصور حالياً — كافة التقارير والملفات محفوظة.'
    });
  } catch (err) {
    errorLogger.logServerError('storagePruningRun', err);
    res.status(500).json({ error: 'تعذر تنفيذ عملية تنظيف الصور القديمة.' });
  }
});

// ─── Global Error Fallback ──────────────────────────────────────────────────

app.use('/api', (req, res) => {
  res.status(404).json({ error: 'المسار المطلوب غير موجود.' });
});

app.use((err, req, res, _next) => {
  // body-parser and similar middleware attach a client-error status; keep it.
  const status = Number(err && (err.status || err.statusCode));
  if (Number.isInteger(status) && status >= 400 && status < 500) {
    if (res.headersSent) return res.end();
    const messages = {
      'entity.parse.failed': 'صيغة البيانات المرسلة (JSON) غير صالحة.',
      'entity.too.large': 'حجم البيانات المرسلة أكبر من المسموح.'
    };
    return res.status(status).json({ error: messages[err.type] || 'الطلب غير صالح.', code: err.type || 'BAD_REQUEST' });
  }
  errorLogger.logServerError('expressGlobalError', err, {
    method: req ? req.method : '',
    path: req ? req.originalUrl : ''
  });
  console.error('Unhandled server error:', err);
  if (res.headersSent) return res.end();
  res.status(500).json({ ok: false, error: 'حدث خطأ داخلي في الخادم.', code: 'INTERNAL_SERVER_ERROR' });
});

// ─── Startup & Single-Instance Lock ─────────────────────────────────────────

let httpServer = null;
let shuttingDown = false;

async function probeRunningServerInstance(port = PORT) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health?fast=1`, {
      method: 'GET',
      signal: AbortSignal.timeout(1500)
    });
    if (res.ok) {
      const data = await res.json().catch(() => null);
      if (data && data.ok) return { running: true, app: data.app || 'MedCore' };
    }
    const fallback = await fetch(`http://127.0.0.1:${port}/api/settings`, {
      method: 'GET',
      signal: AbortSignal.timeout(1500)
    });
    return { running: Boolean(fallback.ok) };
  } catch (_) {
    return { running: false };
  }
}

function openSystemBrowser(targetUrl) {
  if (process.env.RIS_NO_AUTO_BROWSER === '1' || process.env.MEDCORE_SERVICE_MODE === '1' || process.env.CI) {
    return false;
  }
  try {
    if (process.platform === 'win32') {
      const child = spawnChildProcess('cmd.exe', ['/c', 'start', '""', targetUrl], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true
      });
      child.unref();
      return true;
    }
    if (process.platform === 'darwin') {
      const child = spawnChildProcess('open', [targetUrl], { detached: true, stdio: 'ignore' });
      child.unref();
      return true;
    }
    const child = spawnChildProcess('xdg-open', [targetUrl], { detached: true, stdio: 'ignore' });
    child.unref();
    return true;
  } catch (_) {
    return false;
  }
}

function validateNetworkBind() {
  const interfaces = systemInfo.listNetworkAddresses(os.networkInterfaces(), PORT, { bindHost: BIND_HOST });
  return validateDirectLanBind(BIND_HOST, interfaces);
}

async function startServer() {
  try {
    validateNetworkBind();
    // Single-Instance Lock: if MedCore is already listening on PORT, open browser & exit cleanly without EADDRINUSE
    if (require.main === module) {
      const existing = await probeRunningServerInstance(PORT);
      if (existing.running) {
        const localUrl = `http://localhost:${PORT}/`;
        console.log(`نسخة من نظام MedCore تعمل بالفعل على المنفذ ${PORT} — يتم فتح المتصفح على ${localUrl}`);
        openSystemBrowser(localUrl);
        process.exit(0);
        return;
      }
      // Second guard, for the window before the socket is bound (service
      // restart racing a desktop shortcut, two scheduled tasks, etc.).
      try {
        serverLock = acquireServerLock({
          lockPath: path.join(LOGS_DIR, 'medcore-server.lock'),
          port: PORT,
          host: BIND_HOST,
          logger: systemLog
        });
        process.once('exit', () => serverLock.release());
      } catch (lockErr) {
        if (lockErr.code === 'INSTANCE_RUNNING') {
          // The recorded PID may have been recycled by an unrelated process
          // after a crash or reboot. Only refuse when a MedCore server really
          // answers; otherwise take the stale lock over (and mark it).
          const recordedPort = lockErr.existing && lockErr.existing.port ? lockErr.existing.port : PORT;
          const live = await probeRunningServerInstance(recordedPort);
          if (!live.running) {
            try {
              serverLock = acquireServerLock({
                lockPath: path.join(LOGS_DIR, 'medcore-server.lock'),
                port: PORT,
                host: BIND_HOST,
                logger: systemLog,
                assumeStale: true
              });
              process.once('exit', () => serverLock.release());
              systemLog.log('warn', 'server.lock.recycled-pid', { pid: lockErr.existing && lockErr.existing.pid });
              lockErr = null;
            } catch (retryErr) {
              lockErr = retryErr;
            }
          }
        }
        if (lockErr) {
          errorLogger.logServerError('singleInstanceLock', lockErr);
          console.error(lockErr.message);
          systemLog.log('error', 'server.lock.denied', { message: lockErr.message });
          openSystemBrowser(`http://localhost:${PORT}/`);
          process.exit(0);
          return;
        }
      }
    }

    // Recover only a journal that matches the protected service pointer and
    // server-created staging marker. A rejected/unfinished journal is fatal:
    // do not open SQLite or guess which data root is authoritative.
    const storageRecovery = await storageManager.recover().catch((err) => {
      systemLog.log('error', 'storage.recovery.error', { message: err.message });
      throw err;
    });
    if (storageRecovery && storageRecovery.error) {
      const recoveryError = Object.assign(new Error(storageRecovery.error), { code: 'STORAGE_RECOVERY_FAILED' });
      systemLog.log('error', 'storage.recovery.error', { code: recoveryError.code, message: recoveryError.message });
      throw recoveryError;
    }

    // An interrupted restore leaves the database moved aside with a recovery
    // journal; finish that first so the guard below does not mistake it for a
    // lost data root.
    fullRestore.recover([db.DB_PATH, UPLOADS_DIR, BRANDING_DIR]);

    // Never silently create an empty database when the configured location once
    // held live data (disconnected drive, wrong path, failed migration).
    storageConfig.assertExistingDataAvailable({
      dataRoot: runtimePaths.dataRoot,
      dbPath: db.DB_PATH,
      configPath: storageConfig.resolveStorageConfigPath(process.env, Boolean(process.pkg))
    });
    await db.initDatabase();
    const schemaRow = await db.get('PRAGMA user_version').catch(() => null);
    storageConfig.markDataRootInitialized(runtimePaths.dataRoot, {
      appVersion: APP_VERSION,
      dbRelativePath: path.relative(runtimePaths.dataRoot, db.DB_PATH).split(path.sep).join('/')
    });
    systemLog.log('info', 'server.started', {
      version: APP_VERSION,
      port: PORT,
      bind_host: BIND_HOST,
      data_dir: runtimePaths.dataRoot,
      schema_version: schemaRow ? Number(schemaRow.user_version) || 0 : null,
      node: process.version,
      platform: process.platform,
      service_mode: process.env.MEDCORE_SERVICE_MODE === '1',
      packaged: Boolean(process.pkg)
    });

    const initialToggles = await getEffectiveFeatureToggles().catch(() => ({}));
    if (initialToggles.enable_daily_auto_backup) {
      await ensureDailyAutoBackup({ force: false }).catch((err) => console.warn('Initial daily auto-backup warning:', err.message));
    }
    await runSmartImagePruning({ manual: false, respectThreshold: true }).catch((err) => console.warn('Initial smart image pruning warning:', err.message));
    if (!autoBackupTimer) {
      autoBackupTimer = setInterval(() => {
        getEffectiveFeatureToggles()
          .then((toggles) => (toggles.enable_daily_auto_backup ? ensureDailyAutoBackup({ force: false }) : null))
          .catch((err) => console.warn('Scheduled daily auto-backup warning:', err.message));
        runSmartImagePruning({ manual: false, respectThreshold: true })
          .catch((err) => console.warn('Scheduled smart image pruning warning:', err.message));
      }, 6 * 60 * 60 * 1000);
      autoBackupTimer.unref();
    }
    // Service-mode graceful stop handshake (Windows only, no-op elsewhere).
    watchServiceStopRequests();
    // Administrator-configured scheduled backups (full archive or .db snapshot)
    // run in the background; the first check happens one minute after boot.
    backupManager.start();
    httpServer = app.listen(PORT, BIND_HOST, () => {
      const addresses = systemInfo.listNetworkAddresses(os.networkInterfaces(), PORT, { bindHost: BIND_HOST });
      const lanAddresses = addresses.filter((item) => item.reachable_from_lan);
      console.log('\n============================================================');
      console.log('  MedCore — نظام إدارة المنشآت الطبية المتكامل (Powered by MK)');
      console.log('============================================================');
      console.log('  الجهاز المحلي (Localhost):');
      console.log(`    - الريسبشن : http://localhost:${PORT}/`);
      console.log(`    - الطبيب   : http://localhost:${PORT}/doctor.html`);
      console.log(`    - الإدارة  : http://localhost:${PORT}/admin.html`);
      if (publicOrigin) console.log(`\n  رابط HTTPS المعتمد للمستخدمين: ${publicOrigin}/`);
      if (isLoopbackHost(BIND_HOST)) {
        console.log('\n  الوصول من محطات العمل عبر الشبكة غير مفتوح مباشرة. ثبّت وكيلاً عكسياً محلياً مع HTTPS قبل إضافة المحطات.');
      } else {
        console.log('\n  تحذير: HTTP مباشر على LAN مفعّل بعد قبول المخاطر صراحةً؛ لا تفتح هذا المنفذ على الإنترنت.');
        for (const item of lanAddresses) {
          console.log(`    [${item.interface}] الاستقبال: ${item.urls.reception}`);
          console.log(`      • الطبيب: ${item.urls.doctor}`);
          console.log(`      • الإدارة: ${item.urls.admin}`);
        }
      }
      console.log('============================================================\n');
      systemLog.log('info', 'server.listening', { port: PORT, bind_host: BIND_HOST, addresses: addresses.filter((item) => item.listening).map((item) => item.address) });
    });
    httpServer.on('error', async (err) => {
      if (err.code === 'EADDRINUSE') {
        const existing = await probeRunningServerInstance(PORT);
        if (existing.running) {
          const localUrl = `http://localhost:${PORT}/`;
          console.log(`نسخة من نظام MedCore تعمل بالفعل على المنفذ ${PORT} — يتم فتح المتصفح على ${localUrl}`);
          openSystemBrowser(localUrl);
          await db.closeConnection().catch(() => {});
          process.exit(0);
          return;
        }
        console.error(`المنفذ ${PORT} مستخدم بالفعل (ربما توجد نسخة أخرى من الخادم تعمل). أغلقها أو اضبط PORT على منفذ آخر.`);
      } else {
        errorLogger.logServerError('httpServerError', err);
        console.error('HTTP server error:', err);
      }
      process.exit(1);
    });
  } catch (err) {
    errorLogger.logServerError('fatalStartupError', err);
    console.error('Fatal startup error:', err);
    process.exit(1);
  }
}

// The Windows service host cannot send SIGTERM to a child process, so it asks
// for a graceful stop by creating this file instead of killing the process.
// Killing the server during a WAL checkpoint can lose the last committed
// transaction, so the request file is the primary path and the kill in the host
// is only the timeout fallback.
const SERVICE_STOP_REQUEST_FILE = 'shutdown.request';
let serviceStopWatcher = null;

function watchServiceStopRequests() {
  if (serviceStopWatcher || process.platform !== 'win32') return;
  if (String(process.env.MEDCORE_SERVICE_MODE || '') !== '1') return;
  // Only trust the exact control file supplied by the protected Windows
  // service host. Never poll LOGS_DIR or a user-selected data path: those may
  // be on removable/custom storage and must not become a service-control ACL.
  const configuredFile = String(process.env.MEDCORE_SERVICE_STOP_FILE || '').trim();
  if (!configuredFile || !path.isAbsolute(configuredFile) || path.basename(configuredFile) !== SERVICE_STOP_REQUEST_FILE) {
    systemLog.log('warn', 'service.stop.channel.missing');
    return;
  }
  const file = path.resolve(configuredFile);
  serviceStopWatcher = setInterval(() => {
    let stat;
    try { stat = fs.lstatSync(file); }
    catch (error) { if (error.code !== 'ENOENT') systemLog.log('warn', 'service.stop.channel.read-failed', { code: error.code }); return; }
    if (!stat.isFile() || stat.isSymbolicLink()) {
      systemLog.log('warn', 'service.stop.channel.invalid');
      return;
    }
    try { fs.rmSync(file, { force: true }); }
    catch (error) { systemLog.log('warn', 'service.stop.channel.remove-failed', { code: error.code }); return; }
    systemLog.log('info', 'service.stop.requested');
    shutdown('SERVICE_STOP');
  }, 500);
  if (typeof serviceStopWatcher.unref === 'function') serviceStopWatcher.unref();
}

// Stop accepting connections, end event streams, let in-flight requests finish
// and close SQLite cleanly (WAL checkpoint) on Ctrl+C or a service stop.
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  if (autoBackupTimer) {
    clearInterval(autoBackupTimer);
    autoBackupTimer = null;
  }
  if (serviceStopWatcher) {
    clearInterval(serviceStopWatcher);
    serviceStopWatcher = null;
  }
  backupManager.stop();
  systemLog.log('info', 'server.shutdown', { signal });
  console.log(`${signal} received; shutting down the RIS server...`);
  const forceExit = setTimeout(() => {
    console.error('Shutdown timed out; forcing exit.');
    process.exit(1);
  }, 10000);
  forceExit.unref();
  for (const client of sseClients.keys()) {
    try { client.end(); } catch (_) { /* already closed */ }
  }
  sseClients.clear();
  if (httpServer) {
    await new Promise((resolve) => {
      httpServer.close(() => resolve());
      if (typeof httpServer.closeIdleConnections === 'function') httpServer.closeIdleConnections();
    });
  }
  try {
    await db.closeConnection();
  } catch (err) {
    console.error('Database close error during shutdown:', err);
  }
  if (serverLock) serverLock.release();
  process.exit(0);
}

if (require.main === module) {
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  // Fault isolation: log uncaught exceptions & unhandled rejections to rotating logs/server-errors.log without taking the center offline.
  process.on('uncaughtException', (err) => {
    errorLogger.logServerError('uncaughtException', err);
    console.error('Uncaught exception (isolated):', err);
  });
  process.on('unhandledRejection', (reason) => {
    errorLogger.logServerError('unhandledRejection', reason);
    console.error('Unhandled promise rejection (isolated):', reason);
  });
  startServer();
}

module.exports = {
  app,
  startServer,
  shutdown,
  runSmartImagePruning,
  probeRunningServerInstance,
  openSystemBrowser,
  errorLogger
};
