const express = require('express');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const multer = require('multer');
const archiver = require('archiver');
const sharp = require('sharp');
const QRCode = require('qrcode');
const sanitize = require('sanitize-html');
const { Parser } = require('htmlparser2');
const sqlite3 = require('sqlite3').verbose();
const db = require('./database');
const registerWhatsAppOutbox = require('./whatsapp-outbox');
const fullBackup = require('./full-backup');
const fullRestore = require('./full-restore');
const reportDocuments = require('./report-documents');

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
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password ||
      parsed.pathname !== '/' || parsed.search || parsed.hash) throw new Error('RIS_PUBLIC_ORIGIN must be an HTTP(S) origin without a path.');
  publicOrigin = parsed.origin;
}
const PORT = parseInt(process.env.PORT, 10) || 3000;

// Baseline browser hardening. Pages may only be framed by the RIS origin itself
// (clickjacking protection for approve/delete actions). RIS_FRAME_ANCESTORS can
// widen this for a trusted embedding host, e.g. "'self' https://portal.example".
const frameAncestors = (process.env.RIS_FRAME_ANCESTORS || "'self'").trim();
if (!/^[a-zA-Z0-9\s'.:/*-]+$/.test(frameAncestors)) {
  throw new Error('RIS_FRAME_ANCESTORS must be a space-separated CSP source list (no ";" or ",").');
}
app.disable('x-powered-by');
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy', `frame-ancestors ${frameAncestors}`);
  if (frameAncestors === "'self'") res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  else if (frameAncestors === "'none'") res.setHeader('X-Frame-Options', 'DENY');
  next();
});

const UPLOADS_DIR = path.resolve(process.env.RIS_UPLOADS_DIR || path.join(__dirname, 'uploads'));
const PUBLIC_DIR = path.resolve(__dirname, 'public');
const BRANDING_DIR = path.resolve(process.env.RIS_BRANDING_DIR || path.join(PUBLIC_DIR, 'uploads', 'branding'));
fs.mkdirSync(UPLOADS_DIR, { recursive: true });
fs.mkdirSync(BRANDING_DIR, { recursive: true });

const ALLOWED_ROLES = ['admin', 'reception', 'doctor'];
const ALLOWED_FACILITY_TYPES = ['radiology', 'clinic', 'lab'];
const ALLOWED_MODALITIES = ['X-Ray', 'CT', 'MRI', 'US'];
const ALLOWED_PAYMENT_METHODS = ['Cash', 'InstaPay', 'Vodafone Cash', 'Insurance'];
const ALLOWED_STATUSES = ['waiting', 'in_progress', 'in_review', 'ready_for_review', 'completed', 'cancelled', 'rescheduled'];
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
const ALLOWED_HTML_TAGS = new Set([
  'b', 'strong', 'i', 'em', 'u', 's', 'strike', 'del', 'sub', 'sup',
  'h1', 'h2', 'h3', 'h4', 'p', 'br', 'ul', 'ol', 'li', 'div', 'span', 'font',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'colgroup', 'col'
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

// Each stream remembers the session that opened it, so logout, password resets,
// account disabling and session expiry also stop the flow of patient events.
const sseClients = new Map(); // res -> { tokenHash, userId }

function broadcastEvent(eventName, payload = {}) {
  const frame = `event: ${eventName}\ndata: ${JSON.stringify({ ...payload, timestamp: Date.now() })}\n\n`;
  for (const clientRes of sseClients.keys()) {
    try {
      clientRes.write(frame);
    } catch (_err) {
      sseClients.delete(clientRes);
    }
  }
}

function closeEventStreams({ tokenHash, userId, exceptTokenHash } = {}) {
  for (const [clientRes, meta] of sseClients) {
    const matches = (tokenHash && meta.tokenHash === tokenHash) || (userId && meta.userId === userId);
    if (!matches || (exceptTokenHash && meta.tokenHash === exceptTokenHash)) continue;
    sseClients.delete(clientRes);
    try {
      clientRes.write(`event: session:ended\ndata: ${JSON.stringify({ timestamp: Date.now() })}\n\n`);
      clientRes.end();
    } catch (_err) { /* already closed */ }
  }
}

// Close streams whose session expired or was revoked by any path (including
// direct database changes or a full restore) at the next keep-alive tick.
async function revalidateEventStreams() {
  if (!sseClients.size || !db.getDb()) return;
  const hashes = [...new Set([...sseClients.values()].map(meta => meta.tokenHash))];
  try {
    const rows = await db.all(
      `SELECT s.token_hash FROM user_sessions s INNER JOIN users u ON u.id = s.user_id
       WHERE s.token_hash IN (${hashes.map(() => '?').join(',')}) AND s.expires_at > datetime('now') AND u.is_active = 1`,
      hashes
    );
    const valid = new Set(rows.map(row => row.token_hash));
    for (const tokenHash of hashes) if (!valid.has(tokenHash)) closeEventStreams({ tokenHash });
  } catch (err) {
    console.warn('Event stream session check skipped:', err.message);
  }
}

const sseKeepAlive = setInterval(() => {
  for (const clientRes of sseClients.keys()) {
    try {
      clientRes.write(': ping\n\n');
    } catch (_err) {
      sseClients.delete(clientRes);
    }
  }
  revalidateEventStreams();
}, 20000);
sseKeepAlive.unref();

// ─── Authentication, HTTP-Only Sessions & RBAC Guards ──────────────────────

const SESSION_COOKIE_NAME = 'ris_session';
const SESSION_TTL_SECONDS = 12 * 60 * 60; // 12 hours
const LOGIN_RATE_WINDOW_MS = 10 * 60 * 1000; // 10 minutes
const LOGIN_MAX_ATTEMPTS = 12;
const LOGIN_MAX_ATTEMPTS_PER_IP = 60;
const loginAttemptsMap = new Map();
const ipLoginAttemptsMap = new Map();
const passwordChangeAttemptsMap = new Map();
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
    must_change_password: Number(row.must_change_password) === 1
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
  if (!req.maintenanceToken) return;
  activeRequests.delete(req.maintenanceToken);
  req.maintenanceToken = null;
  for (const listener of drainListeners) listener();
}
app.use((req, res, next) => {
  if (maintenanceInProgress) return res.status(503).json({ error: 'النظام قيد النسخ أو الاستعادة؛ أعد المحاولة بعد اكتمال العملية.' });
  const p = req.path;
  const dynamic = p.startsWith('/api/') || p === '/' || ['/index.html', '/doctor.html', '/admin.html', '/login.html',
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
// Check origin/session proof before accepting or parsing mutation bodies.
app.use('/api', verifySameOriginMutation);
app.use(express.json({ limit: '5mb' }));

// Accounts flagged with must_change_password (e.g. admin / admin123) may only
// read their session, change their password or log out until they do so.
const PASSWORD_CHANGE_ALLOWED_API = new Set(['GET /me', 'POST /me/password', 'POST /logout', 'POST /login', 'GET /settings']);
app.use('/api', async (req, res, next) => {
  if (PASSWORD_CHANGE_ALLOWED_API.has(`${req.method} ${req.path}`)) return next();
  try {
    const user = await resolveSessionUser(req);
    if (user && user.must_change_password) {
      return res.status(403).json({ error: 'يجب تغيير كلمة المرور الافتراضية قبل استخدام النظام.', code: 'PASSWORD_CHANGE_REQUIRED' });
    }
    return next();
  } catch (err) {
    return next(err);
  }
});

// ─── Server-Side Protected HTML Pages (Before express.static) ───────────────

async function serveProtectedHtml(req, res, filename, allowedRoles) {
  try {
    const user = await resolveSessionUser(req);
    if (!user) {
      const nextTarget = filename === 'index.html' ? '' : `?next=${encodeURIComponent(`/${filename}`)}`;
      return res.redirect(302, `/login.html${nextTarget}`);
    }
    if (user.must_change_password) {
      return res.redirect(302, '/login.html?change=1');
    }
    if (allowedRoles && !allowedRoles.includes(user.role)) {
      const deniedTag = filename.replace('.html', '');
      return res.redirect(302, `${getHomeRouteForRole(user.role)}?denied=${encodeURIComponent(deniedTag)}`);
    }
    res.setHeader('Cache-Control', 'no-store');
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
    const fullName = [s.center_name_ar, s.center_name_en].filter(Boolean).join(' — ') || 'Radiology Center';
    const shortName = String(s.center_name_en || s.center_name_ar || 'RIS').slice(0, 24);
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
    if (user && !user.must_change_password) {
      return res.redirect(302, getHomeRouteForRole(user.role));
    }
  } catch (_) {}
  res.setHeader('Cache-Control', 'no-store');
  return res.sendFile(path.join(PUBLIC_DIR, 'login.html'));
});

app.get(['/', '/index.html'], (req, res) => serveProtectedHtml(req, res, 'index.html', ['reception', 'admin']));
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

const serveBranding = [express.static(BRANDING_DIR, { index: false }), (_req, res) => res.sendStatus(404)];
app.use('/uploads/branding', serveBranding);
app.use('/assets/uploads/branding', serveBranding);
app.use(express.static(PUBLIC_DIR, { index: false }));
app.use('/assets', express.static(PUBLIC_DIR, { index: false }));

// ─── Security & Sanitization Helpers ────────────────────────────────────────

// sanitize-html uses an HTML parser and parses CSS declarations before applying
// anchored allowlists. Never admit URLs, event handlers, SVG/MathML or scripts.
const SAFE_CSS_COLOR_RE = /^(?:#[0-9a-f]{3,8}|transparent|rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)|[a-z]{3,20})$/i;
const reportSanitizerOptions = {
  allowedTags: [...ALLOWED_HTML_TAGS],
  allowedAttributes: { '*': ['style', 'align', 'dir'], font: ['face', 'size', 'color'], td: ['colspan', 'rowspan'], th: ['colspan', 'rowspan'] },
  allowedStyles: { '*': {
    'text-align': [/^(?:left|right|center|justify|start|end)$/i],
    'font-size': [/^\d+(?:\.\d+)?(?:px|pt|em|rem|%)$/i],
    'font-family': [/^[a-zA-Z0-9\s,'"-]{1,120}$/],
    'font-weight': [/^(?:normal|bold|[1-9]00)$/i],
    'font-style': [/^(?:normal|italic)$/i],
    'text-decoration': [/^(?:none|underline|line-through|underline\s+line-through|line-through\s+underline)$/i],
    color: [SAFE_CSS_COLOR_RE], 'background-color': [SAFE_CSS_COLOR_RE],
    'line-height': [/^(?:[0-3](?:\.\d{1,2})?|\d+(?:\.\d+)?(?:px|pt|%))$/i],
    direction: [/^(?:ltr|rtl)$/i],
    'border-collapse': [/^(?:collapse|separate)$/i],
    'vertical-align': [/^(?:top|middle|bottom|baseline)$/i]
  } },
  nonTextTags: ['script', 'style', 'textarea', 'option', 'svg', 'math', 'iframe', 'object', 'form', 'select', 'button', 'noscript', 'template'],
  transformTags: { '*': (tagName, attribs) => {
    if (attribs.align && !/^(?:left|right|center|justify)$/i.test(attribs.align)) delete attribs.align;
    if (attribs.dir && !/^(?:ltr|rtl)$/i.test(attribs.dir)) delete attribs.dir;
    if (attribs.face && !/^[a-zA-Z0-9\s,'-]{1,80}$/.test(attribs.face)) delete attribs.face;
    if (attribs.size && !/^[1-7]$/.test(attribs.size)) delete attribs.size;
    if (attribs.color && !SAFE_CSS_COLOR_RE.test(attribs.color)) delete attribs.color;
    for (const attr of ['colspan', 'rowspan']) if (attribs[attr] && !/^[1-9]\d?$/.test(attribs[attr])) delete attribs[attr];
    return { tagName, attribs };
  } }
};
function sanitizeHtml(input) {
  return typeof input === 'string' ? sanitize(input, reportSanitizerOptions).trim() : '';
}

function cleanText(val, maxLen = 300) {
  if (val === undefined || val === null) return '';
  return String(val).trim().slice(0, maxLen);
}

function parseNonNegativeNumber(val, fallback = 0) {
  if (val === undefined || val === null || val === '') return fallback;
  const num = Number(val);
  if (!Number.isFinite(num) || num < 0) return null;
  return Math.round(num * 100) / 100;
}

function parsePositiveId(raw) {
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) return null;
  return id;
}

function getLocalNetworkIPs() {
  const interfaces = os.networkInterfaces();
  const ips = [];
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name] || []) {
      if (iface.family === 'IPv4' && !iface.internal) {
        ips.push({ interface: name, address: iface.address });
      }
    }
  }
  return ips;
}

function isValidDateString(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + 'T00:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function getTodayDateString() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function getMonthPrefixString() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

function formatDicomDate(dateObj) {
  const y = dateObj.getFullYear();
  const m = String(dateObj.getMonth() + 1).padStart(2, '0');
  const d = String(dateObj.getDate()).padStart(2, '0');
  return `${y}${m}${d}`;
}

function formatDicomTime(dateObj) {
  const hh = String(dateObj.getHours()).padStart(2, '0');
  const mm = String(dateObj.getMinutes()).padStart(2, '0');
  const ss = String(dateObj.getSeconds()).padStart(2, '0');
  return `${hh}${mm}${ss}`;
}

// SQLite CURRENT_TIMESTAMP values ("YYYY-MM-DD HH:MM:SS") are UTC. Parse them
// as UTC; DICOM DA/TM and HL7 timestamps are then emitted in server-local time.
function parseSqliteUtc(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const text = value.trim();
  const normalized = /[zZ]|[+-]\d{2}:?\d{2}$/.test(text) ? text.replace(' ', 'T') : `${text.replace(' ', 'T')}Z`;
  const parsed = new Date(normalized);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

// HL7 v2 escape sequences for the standard delimiters (MSH-2 "^~\\&" plus "|").
// Control characters (CR/LF in particular) would start a new segment, so they
// are collapsed to spaces before escaping.
function hl7Escape(value) {
  return String(value ?? '')
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/\\/g, '\\E\\')
    .replace(/\|/g, '\\F\\')
    .replace(/\^/g, '\\S\\')
    .replace(/~/g, '\\R\\')
    .replace(/&/g, '\\T\\');
}

// DICOM PN/LO values: "^" separates PN components and control characters are invalid.
function dicomText(value) {
  return String(value ?? '').replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\^/g, ' ');
}

// Deterministic UUID-derived UID (ISO/IEC 9834-8 "2.25" arc) so the center
// does not need to own an OID root and re-exports keep the same Study UID.
function studyInstanceUidFor(study) {
  const bytes = crypto.createHash('sha256').update(`ris-study-uid:${study.id}:${study.accession_number || ''}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x80; // UUID version 8 (custom, name-based)
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // RFC 4122 variant
  return `2.25.${BigInt(`0x${bytes.toString('hex')}`).toString(10)}`;
}

function buildDicomAndHl7Item(study) {
  const validDate = parseSqliteUtc(study.created_at) || new Date();
  const dicomDate = formatDicomDate(validDate);
  const dicomTime = formatDicomTime(validDate);
  const hl7Timestamp = `${dicomDate}${dicomTime}`;
  const dicomModalityMap = { 'X-Ray': 'CR', 'CT': 'CT', 'MRI': 'MR', 'US': 'US' };
  const dicomModality = dicomModalityMap[study.modality] || 'OT';
  const dicomSex = study.gender === 'أنثى' ? 'F' : study.gender === 'ذكر' ? 'M' : 'O';
  const ageNumber = Number(study.age);
  const dicomAge = Number.isInteger(ageNumber) && ageNumber > 0 && ageNumber < 1000 ? `${String(ageNumber).padStart(3, '0')}Y` : '';
  const studyInstanceUid = studyInstanceUidFor(study);
  const safeName = dicomText(study.full_name);
  const safeDoc = dicomText(study.referring_doctor);
  const studyName = dicomText(study.study_name);
  const h = hl7Escape;

  const hl7Lines = [
    `MSH|^~\\&|RIS_LOCAL|RADIOLOGY_CENTER|MODALITY_MWL|${dicomModality}_STATION|${hl7Timestamp}||ORM^O01|MSG${study.id}|P|2.5`,
    `PID|1||${h(study.patient_code)}^^^RAD_CENTER||${h(study.full_name)}||${dicomAge}|${dicomSex}|||||${h(study.phone)}`,
    `PV1|1|O||||||${h(study.referring_doctor)}`,
    `ORC|NW|${h(study.accession_number)}|${h(study.accession_number)}||SC||||${hl7Timestamp}|||${h(study.referring_doctor)}`,
    `OBR|1|${h(study.accession_number)}|${h(study.accession_number)}|${dicomModality}^${h(study.study_name)}|||${hl7Timestamp}|||||||||${h(study.referring_doctor)}||||||||${dicomModality}`
  ];

  return {
    study_id: study.id,
    accession_number: study.accession_number,
    patient_code: study.patient_code,
    status: study.status,
    dicom_mwl: {
      '00080005': { vr: 'CS', Value: ['ISO_IR 192'] },
      '00080050': { vr: 'SH', Value: [study.accession_number] },
      '00080060': { vr: 'CS', Value: [dicomModality] },
      '00080090': { vr: 'PN', Value: [{ Alphabetic: safeDoc }] },
      '00100010': { vr: 'PN', Value: [{ Alphabetic: safeName }] },
      '00100020': { vr: 'LO', Value: [study.patient_code] },
      '00100040': { vr: 'CS', Value: [dicomSex] },
      '00101010': { vr: 'AS', Value: dicomAge ? [dicomAge] : [] },
      '0020000D': { vr: 'UI', Value: [studyInstanceUid] },
      '00321060': { vr: 'LO', Value: [studyName] },
      '00400100': {
        vr: 'SQ',
        Value: [
          {
            '00080060': { vr: 'CS', Value: [dicomModality] },
            '00400001': { vr: 'AE', Value: [`${dicomModality}_AET`] },
            '00400002': { vr: 'DA', Value: [dicomDate] },
            '00400003': { vr: 'TM', Value: [dicomTime] },
            '00400007': { vr: 'LO', Value: [studyName] },
            '00400009': { vr: 'SH', Value: [`SPS-${study.id}`] },
            '00400020': { vr: 'CS', Value: [study.status === 'completed' ? 'COMPLETED' : 'SCHEDULED'] }
          }
        ]
      }
    },
    hl7_orm_o01: hl7Lines.join('\r\n')
  };
}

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

function escapeHtmlServer(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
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

function getApprovedPdfPath(study) {
  const revision = study.approved_pdf_revision;
  if (study.status !== 'completed' || !study.signed_at || typeof revision !== 'string' || !/^[a-f0-9-]{36}$/.test(revision)) return null;
  const directory = getStudyUploadDir(study.patient_id, study.id);
  if (!directory) return null;
  const current = path.join(directory.fullPath, 'approved', revision, 'comprehensive.pdf');
  // Read older revision-bound approved PDFs, never the old mutable comprehensive.pdf.
  const legacy = path.join(directory.fullPath, 'approved', `${revision}.pdf`);
  return fs.existsSync(current) ? current : fs.existsSync(legacy) ? legacy : current;
}
function getComprehensivePdfPath(study) { return getApprovedPdfPath(study); }
function getDraftPdfPath(study) {
  if (!/^[a-f0-9-]{36}$/.test(study.draft_pdf_revision || '') || study.status === 'completed' || study.status === 'cancelled') return null;
  const dir = getStudyUploadDir(study.patient_id, study.id);
  return dir ? path.join(dir.fullPath, 'drafts', `${study.draft_pdf_revision}.pdf`) : null;
}

function sanitizeStudyReport(study) {
  if (!study || typeof study.report_text !== 'string') return study;
  return { ...study, report_text: sanitizeHtml(study.report_text) };
}
function sanitizeTemplate(template) {
  return template ? { ...template, template_body: sanitizeHtml(template.template_body) } : template;
}

function attachStudyFolderMeta(study) {
  if (!study) return study;
  const info = getStudyUploadDir(study.patient_id, study.id);
  const images = listStudyImages(study);
  const documents = listStudyDocuments(study);
  const approvedPdf = getApprovedPdfPath(study);
  const comprehensivePdf = getComprehensivePdfPath(study);
  return {
    ...sanitizeStudyReport(study),
    folder_path: info ? info.relativePath : '',
    image_count: images.length,
    document_count: documents.length,
    draft_pdf_url: getDraftPdfPath(study) && fs.existsSync(getDraftPdfPath(study)) ? `/api/studies/${study.id}/draft-pdf?v=${study.draft_pdf_revision}` : null,
    approved_pdf_url: approvedPdf && fs.existsSync(approvedPdf)
      ? `/api/studies/${study.id}/approved-pdf?v=${study.approved_pdf_revision}`
      : null,
    comprehensive_pdf_url: comprehensivePdf && fs.existsSync(comprehensivePdf)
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
      must_change_password: Number(userRow.must_change_password) === 1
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
    return res.json({
      authenticated: true,
      csrf_token: sessionCsrfToken(extractRawSessionToken(req)),
      user,
      home_url: getHomeRouteForRole(user.role)
    });
  } catch (err) {
    console.error('GET /api/me error:', err);
    return res.status(500).json({ error: 'تعذر التحقق من بيانات المستخدم.' });
  }
});

// Any signed-in user can change their own password; this is also the only way
// out of a forced change (for example the first login with admin / admin123).
app.post('/api/me/password', requireAuth, async (req, res) => {
  try {
    const current = typeof req.body.current_password === 'string' ? req.body.current_password : '';
    const next = typeof req.body.new_password === 'string' ? req.body.new_password : '';
    const rateKey = `user:${req.user.id}`;
    const rateCheck = checkLoginRateLimit(rateKey, passwordChangeAttemptsMap);
    if (rateCheck.blocked) {
      return res.status(429).json({ error: 'تم تجاوز الحد المسموح لمحاولات تغيير كلمة المرور. حاول لاحقاً.' });
    }
    recordRateAttempt(rateKey, passwordChangeAttemptsMap);
    const row = await db.get(`SELECT password_hash FROM users WHERE id = ?`, [req.user.id]);
    if (!row || !db.verifyPassword(current, row.password_hash)) {
      return res.status(403).json({ error: 'كلمة المرور الحالية غير صحيحة.', code: 'CURRENT_PASSWORD_INVALID' });
    }
    const policyError = passwordPolicyError(next);
    if (policyError) return res.status(400).json({ error: policyError });
    if (next === current) return res.status(400).json({ error: 'اختر كلمة مرور مختلفة عن الحالية.' });
    clearFailedLogin(rateKey, passwordChangeAttemptsMap);
    await db.run(
      `UPDATE users SET password_hash = ?, must_change_password = 0, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
      [db.hashPassword(next), req.user.id]
    );
    // Keep this session; sign out every other session of the same account.
    await db.run(`DELETE FROM user_sessions WHERE user_id = ? AND token_hash != ?`, [req.user.id, req.sessionTokenHash]);
    closeEventStreams({ userId: req.user.id, exceptTokenHash: req.sessionTokenHash });
    res.setHeader('Cache-Control', 'no-store');
    res.json({ message: 'تم تغيير كلمة المرور بنجاح.', redirect_to: getHomeRouteForRole(req.user.role) });
  } catch (err) {
    console.error('POST /api/me/password error:', err);
    res.status(500).json({ error: 'تعذر تغيير كلمة المرور.' });
  }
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
      `SELECT id, username, full_name, role, is_active, commission_type, commission_value, created_at, updated_at
       FROM users
       ORDER BY
         CASE role WHEN 'admin' THEN 0 WHEN 'doctor' THEN 1 ELSE 2 END,
         id ASC`
    );
    res.json(rows);
  } catch (err) {
    console.error('GET /api/users error:', err);
    res.status(500).json({ error: 'تعذر جلب قائمة المستخدمين.' });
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

app.put('/api/users/:id/toggle', requireRoles('admin'), async (req, res) => {
  try {
    const id = parsePositiveId(req.params.id);
    if (!id) return res.status(400).json({ error: 'معرّف المستخدم غير صالح.' });

    const existing = await db.get(
      `SELECT id, username, full_name, role, is_active FROM users WHERE id = ?`,
      [id]
    );
    if (!existing) return res.status(404).json({ error: 'المستخدم غير موجود.' });

    const nextActive = req.body.is_active !== undefined
      ? (Number(req.body.is_active) === 1 || req.body.is_active === true ? 1 : 0)
      : (Number(existing.is_active) === 1 ? 0 : 1);

    if (id === req.user.id && nextActive === 0) {
      return res.status(400).json({ error: 'لا يمكنك تعطيل حسابك الحالي أثناء تسجيل الدخول.' });
    }

    if (existing.role === 'admin' && nextActive === 0) {
      const activeAdmins = await db.get(
        `SELECT COUNT(*) AS count FROM users WHERE role = 'admin' AND is_active = 1 AND id != ?`,
        [id]
      );
      if (!activeAdmins || activeAdmins.count === 0) {
        return res.status(400).json({ error: 'يجب الإبقاء على حساب مدير نشط واحد على الأقل في النظام.' });
      }
    }

    await db.run(
      `UPDATE users SET is_active = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
      [nextActive, id]
    );

    if (nextActive === 0) {
      await db.run(`DELETE FROM user_sessions WHERE user_id = ?`, [id]);
      closeEventStreams({ userId: id });
    }

    const updated = await db.get(
      `SELECT id, username, full_name, role, is_active, commission_type, commission_value, created_at, updated_at FROM users WHERE id = ?`,
      [id]
    );
    res.json({
      ...updated,
      message: nextActive === 1
        ? `تم تفعيل حساب "${updated.full_name}" بنجاح.`
        : `تم تعطيل حساب "${updated.full_name}" وإلغاء جلساته النشطة.`
    });
  } catch (err) {
    console.error('PUT /api/users/:id/toggle error:', err);
    res.status(500).json({ error: 'تعذر تحديث حالة الحساب.' });
  }
});

// ─── Real-Time Events Stream (SSE) & Network Info ───────────────────────────

app.get('/api/events', requireAuth, (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();
  releaseRequest(req); // Long-lived event streams do not touch the DB after setup.

  sseClients.set(res, { tokenHash: req.sessionTokenHash, userId: req.user.id });
  res.write(`event: connected\ndata: ${JSON.stringify({ status: 'ok', clients: sseClients.size })}\n\n`);

  req.on('close', () => {
    sseClients.delete(res);
  });
});

app.get('/api/network-info', requireAuth, (req, res) => {
  const ips = getLocalNetworkIPs();
  res.json({
    port: PORT,
    localhost: `http://localhost:${PORT}`,
    lan_addresses: ips.map((item) => ({
      interface: item.interface,
      ip: item.address,
      reception_url: `http://${item.address}:${PORT}/`,
      doctor_url: `http://${item.address}:${PORT}/doctor.html`,
      admin_url: `http://${item.address}:${PORT}/admin.html`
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

app.get('/api/settings', async (_req, res) => {
  try {
    const settings = await db.getCenterSettings();
    res.json(settings);
  } catch (err) {
    console.error('GET /api/settings error:', err);
    res.status(500).json({ error: 'تعذر تحميل إعدادات المركز.' });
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

      const rawFacilityType = body.facility_type !== undefined
        ? cleanText(body.facility_type, 30).toLowerCase()
        : (current.facility_type || 'radiology');
      const facility_type = ALLOWED_FACILITY_TYPES.includes(rawFacilityType)
        ? rawFacilityType
        : (ALLOWED_FACILITY_TYPES.includes(current.facility_type) ? current.facility_type : 'radiology');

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
    let rows;
    if (q) {
      const like = `%${q}%`;
      rows = await db.all(
        `SELECT p.*,
                (SELECT COUNT(*) FROM studies s WHERE s.patient_id = p.id) AS studies_count,
                (SELECT MAX(created_at) FROM studies s WHERE s.patient_id = p.id) AS last_visit
         FROM patients p
         WHERE p.full_name LIKE ? OR p.phone LIKE ? OR p.patient_code LIKE ?
         ORDER BY p.id DESC
         LIMIT 50`,
        [like, like, like]
      );
    } else {
      rows = await db.all(
        `SELECT p.*,
                (SELECT COUNT(*) FROM studies s WHERE s.patient_id = p.id) AS studies_count,
                (SELECT MAX(created_at) FROM studies s WHERE s.patient_id = p.id) AS last_visit
         FROM patients p
         ORDER BY p.id DESC
         LIMIT 200`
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
              (SELECT COUNT(*) FROM studies s WHERE s.patient_id = p.id) AS studies_count,
              (SELECT MAX(created_at) FROM studies s WHERE s.patient_id = p.id) AS last_visit
       FROM patients p
       WHERE ${conditions.join(' OR ')}
       ORDER BY
         CASE
           WHEN ? != '' AND REPLACE(REPLACE(REPLACE(COALESCE(p.phone, ''), ' ', ''), '-', ''), '+', '') = ? THEN 0
           WHEN ? != '' AND LOWER(TRIM(p.full_name)) = LOWER(?) THEN 1
           ELSE 2
         END,
         p.id DESC
       LIMIT 5`,
      [...params, phoneDigits, phoneDigits, normalizedName, normalizedName]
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

app.get('/api/patients/:id', requireAuth, async (req, res) => {
  try {
    const id = parsePositiveId(req.params.id);
    if (!id) return res.status(400).json({ error: 'معرّف المريض غير صالح.' });

    const patient = await db.get(`SELECT * FROM patients WHERE id = ?`, [id]);
    if (!patient) return res.status(404).json({ error: 'المريض غير موجود.' });

    const studies = await db.all(
      `SELECT * FROM studies WHERE patient_id = ? ORDER BY id DESC`,
      [id]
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

async function logStudyTransition(tx, study, user, target, workflow, outcome = 'accepted') {
  await db.createAuditLog({
    study_id: study.id, action_type: 'edit',
    old_values: JSON.stringify({ status: study.status }),
    new_values: JSON.stringify({ status: target, role: user.role, workflow, outcome }),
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
  'manager_pin', 'reason', 'modality', 'study_name', 'price', 'paid_amount',
  'payment_method', 'expected_paid_amount', 'expected_price', 'technician_notes',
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

app.get('/api/studies', requireAuth, async (req, res) => {
  try {
    const conditions = [];
    const params = [];

    if (req.query.modality && ALLOWED_MODALITIES.includes(req.query.modality)) {
      conditions.push(`s.modality = ?`);
      params.push(req.query.modality);
    }
    if (req.query.status && ALLOWED_STATUSES.includes(req.query.status)) {
      conditions.push(`s.status = ?`);
      params.push(req.query.status);
    }
    if (req.query.date === 'today') {
      conditions.push(`date(s.created_at, 'localtime') = date('now', 'localtime')`);
    } else if (req.query.date && /^\d{4}-\d{2}-\d{2}$/.test(req.query.date)) {
      conditions.push(`date(s.created_at, 'localtime') = ?`);
      params.push(req.query.date);
    }
    if (req.query.q) {
      const like = `%${cleanText(req.query.q, 100)}%`;
      conditions.push(`(p.full_name LIKE ? OR p.phone LIKE ? OR p.patient_code LIKE ? OR s.accession_number LIKE ? OR s.study_name LIKE ? OR s.report_text LIKE ?)`);
      params.push(like, like, like, like, like, like);
    }
    // Doctor queue must never show cancelled or rescheduled (next-day) studies.
    if (req.user && req.user.role === 'doctor') {
      conditions.push(`s.status NOT IN ('cancelled', 'rescheduled')`);
    }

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
              (SELECT COUNT(*) FROM studies s2 WHERE s2.patient_id = s.patient_id) AS patient_study_count,
              (SELECT COUNT(*) FROM approval_requests ar WHERE ar.study_id = s.id AND ar.status = 'pending') AS pending_approvals_count
       FROM studies s
       INNER JOIN patients p ON p.id = s.patient_id
       LEFT JOIN users doc ON doc.id = s.assigned_doctor_id
       ${whereClause}
       ORDER BY s.id DESC
       LIMIT 500`,
      params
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
              (SELECT COUNT(*) FROM studies s2 WHERE s2.patient_id = s.patient_id) AS patient_study_count
       FROM studies s
       INNER JOIN patients p ON p.id = s.patient_id
       LEFT JOIN users doc ON doc.id = s.assigned_doctor_id
       WHERE s.id = ?`,
      [id]
    );
    if (!row) return res.status(404).json({ error: 'الفحص غير موجود.' });
    res.json(attachStudyFolderMeta(row));
  } catch (err) {
    console.error('GET /api/studies/:id error:', err);
    res.status(500).json({ error: 'تعذر جلب تفاصيل الفحص.' });
  }
});

// ─── Unified Case ID Lookup & Longitudinal Patient History ──────────────────

async function buildPatientCaseDossier(patientRow, matchedStudyId = null) {
  const studyRows = await db.all(
    `SELECT s.*,
            p.patient_code,
            p.full_name,
            p.age,
            p.gender,
            p.phone,
            p.referring_doctor,
            doc.full_name AS assigned_doctor_name,
            doc.username AS assigned_doctor_username
     FROM studies s
     INNER JOIN patients p ON p.id = s.patient_id
     LEFT JOIN users doc ON doc.id = s.assigned_doctor_id
     WHERE s.patient_id = ?
     ORDER BY datetime(s.created_at) DESC, s.id DESC`,
    [patientRow.id]
  );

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

  const resolvedMatchedStudyId = matchedStudyId
    || (enrichedStudies.length > 0 ? enrichedStudies[0].id : null);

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

      if (candidates.length === 1) {
        matchedPatient = candidates[0];
        const matchingStudy = await db.get(
          `SELECT id FROM studies WHERE patient_id = ? AND UPPER(accession_number) LIKE UPPER(?) ORDER BY id DESC LIMIT 1`,
          [matchedPatient.id, like]
        );
        if (matchingStudy) matchedStudyId = matchingStudy.id;
      } else if (candidates.length > 1) {
        const listWithCounts = await Promise.all(
          candidates.map(async (p) => {
            const c = await db.get(`SELECT COUNT(*) AS total FROM studies WHERE patient_id = ?`, [p.id]);
            return {
              ...p,
              case_id: p.patient_code,
              short_case_id: `#${p.id}`,
              study_count: c ? c.total : 0
            };
          })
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

    const dossier = await buildPatientCaseDossier(matchedPatient, matchedStudyId);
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

    const dossier = await buildPatientCaseDossier(patient);
    res.json(dossier);
  } catch (err) {
    console.error('GET /api/patients/:id/history error:', err);
    res.status(500).json({ error: 'تعذر تحميل سجل الفحوصات السابقة للمريض.' });
  }
});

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

app.post('/api/presets', requireRoles('admin'), async (req, res) => {
  try {
    const preset_name = cleanText(req.body.preset_name, 140);
    const modality = req.body.modality;
    const study_name = cleanText(req.body.study_name, 200);
    const default_price = parseNonNegativeNumber(req.body.default_price, null);
    const default_notes = cleanText(req.body.default_notes, 400);
    const sort_order = Number.isFinite(Number(req.body.sort_order)) ? Math.max(0, Math.min(9999, parseInt(req.body.sort_order, 10))) : 0;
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
      `INSERT INTO exam_presets (preset_name, modality, study_name, default_price, default_notes, default_template_id, sort_order)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [preset_name, modality, study_name, default_price, default_notes, default_template_id, sort_order]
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
       SET preset_name = ?, modality = ?, study_name = ?, default_price = ?, default_notes = ?, default_template_id = ?, sort_order = ?
       WHERE id = ?`,
      [preset_name, modality, study_name, default_price, default_notes, default_template_id, sort_order, id]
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

app.post('/api/studies', requireRoles('reception', 'admin'), async (req, res) => {
  try {
    const modality = req.body.modality;
    if (!ALLOWED_MODALITIES.includes(modality)) {
      return res.status(400).json({ error: 'نوع الجهاز غير صالح (X-Ray, CT, MRI, US).' });
    }
    const study_name = cleanText(req.body.study_name, 200);
    if (!study_name) {
      return res.status(400).json({ error: 'اسم الفحص مطلوب.' });
    }
    const price = parseNonNegativeNumber(req.body.price, null);
    if (price === null) {
      return res.status(400).json({ error: 'التكلفة يجب أن تكون رقماً صحيحاً غير سالب.' });
    }
    const paid_amount = parseNonNegativeNumber(
      req.body.paid_amount !== undefined && req.body.paid_amount !== '' ? req.body.paid_amount : price,
      null
    );
    if (paid_amount === null) {
      return res.status(400).json({ error: 'المبلغ المدفوع غير صالح.' });
    }
    financeMoney(price, 'التكلفة');
    financeMoney(paid_amount, 'المدفوع');
    if (paid_amount > price) throw financeError(400, 'المدفوع لا يمكن أن يزيد عن التكلفة.');
    const remaining_amount = Math.max(0, Math.round((price - paid_amount) * 100) / 100);
    const payment_method = ALLOWED_PAYMENT_METHODS.includes(req.body.payment_method)
      ? req.body.payment_method
      : 'Cash';
    const technician_notes = cleanText(req.body.technician_notes, 500);

    const { createdStudy, todayCountRow } = await db.withTransaction(async tx => {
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

      const accession_number = await db.generateAccessionNumber(tx);
      const studyResult = await tx.run(
        `INSERT INTO studies (
          accession_number, patient_id, modality, study_name, price, paid_amount,
          remaining_amount, payment_method, status, report_text, technician_notes, collected_by
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'waiting', '', ?, ?)`,
        [
          accession_number,
          patientId,
          modality,
          study_name,
          price,
          paid_amount,
          remaining_amount,
          payment_method,
          technician_notes,
          paid_amount > 0 ? req.user.id : null
        ]
      );

      await logStudyTransition(tx, { id: studyResult.lastID, status: null }, req.user, 'waiting', 'register');

      const createdStudy = await tx.get(
        `SELECT s.*,
                p.patient_code,
                p.full_name,
                p.age,
                p.gender,
                p.phone,
                p.referring_doctor
         FROM studies s
         INNER JOIN patients p ON p.id = s.patient_id
         WHERE s.id = ?`,
        [studyResult.lastID]
      );

      const todayCountRow = await tx.get(
        `SELECT COUNT(*) AS queue_number FROM studies WHERE date(created_at, 'localtime') = date('now', 'localtime') AND id <= ?`,
        [studyResult.lastID]
      );

      return { createdStudy, todayCountRow };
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

    try {
      ensureStudyUploadDir(createdStudy.patient_id, createdStudy.id);
    } catch (err) {
      console.warn('Study folder creation will be retried when accessed:', err.message);
    }
    const enriched = attachStudyFolderMeta(createdStudy);

    broadcastEvent('study:created', {
      study_id: enriched.id,
      accession_number: enriched.accession_number,
      full_name: enriched.full_name,
      modality: enriched.modality,
      study_name: enriched.study_name
    });

    res.status(201).json({
      ...enriched,
      queue_number: todayCountRow ? todayCountRow.queue_number : 1,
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
             sent_to_doctor_at = CURRENT_TIMESTAMP
         WHERE id = ?`,
        [assignedDoctorId, id]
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
                (SELECT COUNT(*) FROM studies s2 WHERE s2.patient_id = s.patient_id) AS patient_study_count
         FROM studies s
         INNER JOIN patients p ON p.id = s.patient_id
         LEFT JOIN users doc ON doc.id = s.assigned_doctor_id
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
function assertReportAuthor(study, user) {
  if (user.role === 'doctor' && study.assigned_doctor_id && Number(study.assigned_doctor_id) !== Number(user.id)) {
    throw financeError(403, 'هذا الفحص مخصص لطبيب آخر.');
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
async function renderUnifiedReport(study, html, signer) {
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
  const rendered = await reportDocuments.renderReport(study, settings, html, signer, qr, resolvePublicAssetFile(settings.logo_path), letterhead);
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

app.put('/api/studies/:id/report', requireAuth, studyMutationLock, async (req, res) => {
  try {
    const id = parsePositiveId(req.params.id);
    if (!id) return res.status(400).json({ error: 'معرّف الفحص غير صالح.' });

    const targetStatus = req.body.status;
    const sanitizedReport = sanitizeHtml(req.body.report_text || '');
    const signedByName = cleanText(req.user.full_name, 160) || cleanText(req.user.username, 160);
    const assertReportUpdate = (existing) => {
      if (!existing) throw financeError(404, 'الفحص غير موجود.');
      const denied = checkStudyTransition(existing, req.user, 'report', targetStatus);
      if (denied) throw denied;
      assertReportAuthor(existing, req.user);
      if (req.body.expected_report_text !== undefined && sanitizeHtml(req.body.expected_report_text) !== sanitizeHtml(existing.report_text || '')) throw financeError(409, 'تغير التقرير في جلسة أخرى؛ أعد تحميل الحالة قبل الحفظ.');
      if (existing.status === 'completed' || existing.signed_at) throw financeError(409, 'التقرير معتمد ومقفل.');
      // The authenticated signing account supplies the signature; never approve
      // an empty/formatting-only payload or silently default a missing status.
      const reportText = (sanitizedReport ? stripHtmlToPlainText(sanitizedReport) : '').replace(/[\s\u200b-\u200d\ufeff]/g, '');
      if (targetStatus === 'completed' && (!reportText || !signedByName)) {
        throw financeError(400, 'لا يمكن اعتماد تقرير فارغ أو بدون اسم الموقّع.');
      }
    };
    let writtenPdf = null;
    let updated;
    try {
      // Render the unified PDF (LibreOffice may take seconds) BEFORE taking the
      // SQLite write lock, so reception/finance writes are never blocked by it.
      // The transaction then re-validates and commits only if nothing changed.
      const snapshot = await reportStudy(db, id);
      assertReportUpdate(snapshot);
      const revision = targetStatus === 'completed' ? crypto.randomUUID() : null;
      if (revision) {
        const merged = await renderUnifiedReport(snapshot, sanitizedReport, signedByName);
        writtenPdf = writeReportPdf(snapshot, revision, 'approved', merged.bytes);
      }
      updated = await db.withTransaction(async tx => {
        const existing = await reportStudy(tx, id);
        assertReportUpdate(existing);
        assertStudyUnchanged(snapshot, existing);
        await tx.run(
          `UPDATE studies SET report_text = ?, status = ?, signed_by_name = ?,
            signed_at = CASE WHEN ? IS NULL THEN NULL ELSE CURRENT_TIMESTAMP END, approved_pdf_revision = ?,
            draft_pdf_revision = NULL, assigned_doctor_id = CASE WHEN ? = 'completed' AND assigned_doctor_id IS NULL AND ? = 'doctor' THEN ? ELSE assigned_doctor_id END WHERE id = ?`,
          [sanitizedReport, targetStatus, signedByName, revision, revision, targetStatus, req.user.role, req.user.id, id]
        );
        if (existing.status !== targetStatus || targetStatus === 'completed') {
          await logStudyTransition(tx, existing, req.user, targetStatus, 'report');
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

    if (targetStatus === 'completed') {
      broadcastEvent('study:report_completed', {
        study_id: enriched.id,
        accession_number: enriched.accession_number,
        full_name: enriched.full_name,
        modality: enriched.modality,
        study_name: enriched.study_name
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
    assertReportAuthor(study, req.user);
    if (['completed', 'cancelled'].includes(study.status) || study.signed_at) throw financeError(409, 'التقرير مقفل.');
    const merged = await renderUnifiedReport(study, html, 'PREVIEW - NOT APPROVED');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Report-Renderer', merged.renderer);
    res.type('application/pdf').send(merged.bytes);
  } catch (error) { financeFail(res, error, 'تعذر تجهيز معاينة الملف الموحد.'); }
});

// Word template generation uses only a stored, sanitized template and canonical
// demographics; the Office header is separate from the editable report body.
app.post('/api/studies/:id/word-template', requireRoles('doctor', 'admin'), studyMutationLock, async (req, res) => {
  try {
    const id = parsePositiveId(req.params.id), templateId = parsePositiveId(req.body?.template_id);
    if (!id || !templateId) throw financeError(400, 'اختر فحصاً وقالباً صالحين.');
    const study = await reportStudy(db, id);
    if (!study) throw financeError(404, 'الفحص غير موجود.');
    assertReportAuthor(study, req.user);
    if (['completed', 'cancelled'].includes(study.status) || study.signed_at) throw financeError(409, 'التقرير مقفل.');
    const template = await db.get('SELECT * FROM report_templates WHERE id=?', [templateId]);
    if (!template) throw financeError(404, 'القالب غير موجود.');
    const bytes = await reportDocuments.makeDocx(study, await db.getCenterSettings(), sanitizeHtml(template.template_body));
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    res.setHeader('Content-Disposition', `attachment; filename="report-${id}.docx"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(bytes);
  } catch (error) { financeFail(res, error, 'تعذر إنشاء ملف Word.'); }
});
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
    catch (_) { throw financeError(400, 'ملف Word غير صالح أو لا يحتوي على نص تقرير قابل للاستيراد.'); }
    const assertImportAllowed = (study) => {
      if (!study) throw financeError(404, 'الفحص غير موجود.');
      const denied = checkStudyTransition(study, req.user, 'report', 'in_progress');
      if (denied) throw denied;
      assertReportAuthor(study, req.user);
    };
    // Render before the write transaction (see PUT /report), then re-validate.
    const snapshot = await reportStudy(db, id);
    assertImportAllowed(snapshot);
    const revision = crypto.randomUUID();
    const merged = await renderUnifiedReport(snapshot, html, '');
    written = writeReportPdf(snapshot, revision, 'draft', merged.bytes);
    const result = await db.withTransaction(async tx => {
      const study = await reportStudy(tx, id);
      assertImportAllowed(study);
      assertStudyUnchanged(snapshot, study);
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
app.get('/api/studies/:id/draft-pdf', requireRoles('doctor', 'admin'), resolveStudyMiddleware, (req, res) => {
  try {
    assertReportAuthor(req.studyRecord, req.user);
    const file = getDraftPdfPath(req.studyRecord);
    if (!file || req.query.v !== req.studyRecord.draft_pdf_revision || !fs.existsSync(file)) return res.status(404).json({error:'مسودة الملف غير متاحة.'});
    res.setHeader('Cache-Control', 'no-store');
    res.type('application/pdf').sendFile(file);
  } catch (error) { financeFail(res, error, 'تعذر فتح المسودة.'); }
});

app.delete('/api/studies/:id', requireAuth, requireManagerPin, studyMutationLock, async (req, res) => {
  try {
    const id = parsePositiveId(req.params.id);
    if (!id) return res.status(400).json({ error: 'معرّف الفحص غير صالح.' });

    const existing = await db.get(`SELECT id, patient_id, status, price, paid_amount, remaining_amount, payment_method FROM studies WHERE id = ?`, [id]);
    if (!existing) return res.status(404).json({ error: 'الفحص غير موجود.' });

    await db.withTransaction(async (tx) => {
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

  const price = body.price !== undefined ? financeMoney(body.price, 'التكلفة') : existing.price;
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
  return { modality, study_name, price, paid_amount, remaining_amount, payment_method, technician_notes, paymentChanged };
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
      const editableFields = ['modality', 'study_name', 'price', 'paid_amount', 'payment_method', 'technician_notes'];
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
app.put('/api/studies/:id/edit-details', requireAuth, authorizeStudyEdit('protected'), async (req, res) => {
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
      const body = req.body || {};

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
        paid_amount: existing.paid_amount, remaining_amount: existing.remaining_amount,
        payment_method: existing.payment_method, technician_notes: existing.technician_notes, patient: patientBefore
      };
      await tx.run(
        `UPDATE studies
         SET modality = ?, study_name = ?, price = ?, paid_amount = ?, remaining_amount = ?,
             payment_method = ?, technician_notes = ?, collected_by = ?
         WHERE id = ?`,
        [fields.modality, fields.study_name, fields.price, fields.paid_amount, fields.remaining_amount,
          fields.payment_method, fields.technician_notes,
          fields.paymentChanged ? req.user.id : existing.collected_by, id]
      );

      await logStudyEdit(tx, {
        studyId: id, oldValues: old_values,
        newValues: { modality: fields.modality, study_name: fields.study_name, price: fields.price,
          paid_amount: fields.paid_amount, remaining_amount: fields.remaining_amount,
          payment_method: fields.payment_method, technician_notes: fields.technician_notes, patient: patientNew },
        reason, actorId: req.user.id, actorRole: req.user.role, authorization: req.managerAuthorization
      });

      return tx.get(`SELECT * FROM studies WHERE id = ?`, [id]);
    });

    const full = await db.get(
      `SELECT s.*, p.patient_code, p.full_name, p.age, p.gender, p.phone, p.referring_doctor,
              doc.full_name AS assigned_doctor_name, doc.username AS assigned_doctor_username
       FROM studies s INNER JOIN patients p ON p.id = s.patient_id
       LEFT JOIN users doc ON doc.id = s.assigned_doctor_id WHERE s.id = ?`, [id]);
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
          for (const field of ['modality', 'study_name', 'price', 'paid_amount', 'payment_method', 'technician_notes']) {
            if (Object.hasOwn(payload.preconditions, field) && payload.preconditions[field] !== study[field]) {
              throw financeError(409, 'تغيرت بيانات الفحص منذ إرسال الطلب؛ أعد تقديمه بعد تحديث البيانات.');
            }
          }
        }
        const fields = computeStudyFields(study, payload, true);
        const old_values = {
          modality: study.modality, study_name: study.study_name, price: study.price,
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
           SET modality = ?, study_name = ?, price = ?, paid_amount = ?, remaining_amount = ?,
               payment_method = ?, technician_notes = ?, collected_by = ?
           WHERE id = ?`,
          [fields.modality, fields.study_name, fields.price, fields.paid_amount, fields.remaining_amount,
            fields.payment_method, fields.technician_notes,
            fields.paymentChanged ? reviewer.id : study.collected_by, request.study_id]
        );
        const requester = await tx.get('SELECT role FROM users WHERE id = ?', [request.requested_by]);
        await logStudyEdit(tx, { studyId: request.study_id, oldValues: { ...old_values, patient: patientBefore },
          newValues: { modality: fields.modality, study_name: fields.study_name, price: fields.price,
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
  res.json({
    study_id: req.studyRecord.id,
    patient_id: req.studyRecord.patient_id,
    folder_path: req.studyDirInfo.relativePath,
    image_count: images.length,
    document_count: documents.length,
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

app.get('/api/studies/:id/approved-pdf', requireAuth, resolveStudyMiddleware, (req, res) => {
  const study = req.studyRecord;
  const file = getApprovedPdfPath(study);
  if (!file || req.query.v !== study.approved_pdf_revision || !fs.existsSync(file)) {
    return res.status(404).json({ error: 'ملف هذا الاعتماد غير متاح.' });
  }
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/octet-stream');
  res.sendFile(file);
});

// ─── Comprehensive unified PDF (report + exam images + attached PDFs) ─────────
// Saved by the doctor's workstation after "اعتماد / طباعة الملف الشامل" and used
// as the single ready-to-print / ready-to-send file for reception & WhatsApp.
app.post('/api/studies/:id/comprehensive-pdf', requireAuth, (_req, res) => {
  res.status(403).json({ error: 'الملف المعتمد مقفل ولا يقبل الرفع المباشر.' });
});

app.get('/api/studies/:id/comprehensive-pdf', requireAuth, resolveStudyMiddleware, (req, res) => {
  const study = req.studyRecord;
  const file = getComprehensivePdfPath(study);
  if (!file || !fs.existsSync(file)) {
    return res.status(404).json({ error: 'الملف الموحّد غير متاح بعد.' });
  }
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Content-Type', 'application/pdf');
  res.sendFile(file);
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

registerWhatsAppOutbox(app, { db, requireAuth, uploadsDir: UPLOADS_DIR, broadcastEvent });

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
    const result = await db.withTransaction(async tx => {
      const study = await reportStudy(tx, id);
      if (!study) throw financeError(404, 'الفحص غير موجود.');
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
        `SELECT * FROM report_templates WHERE modality = ? ORDER BY id ASC`,
        [req.query.modality]
      );
    } else {
      rows = await db.all(`SELECT * FROM report_templates ORDER BY modality ASC, id ASC`);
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
    const template_body = sanitizeHtml(req.body.template_body || '');

    if (!ALLOWED_MODALITIES.includes(modality)) {
      return res.status(400).json({ error: 'نوع الجهاز غير صالح.' });
    }
    if (!title || !template_body) {
      return res.status(400).json({ error: 'عنوان القالب ومحتوى التقرير مطلوبان.' });
    }

    const result = await db.run(
      `INSERT INTO report_templates (modality, title, template_body) VALUES (?, ?, ?)`,
      [modality, title, template_body]
    );
    const created = await db.get(`SELECT * FROM report_templates WHERE id = ?`, [result.lastID]);
    res.status(201).json(created);
  } catch (err) {
    console.error('POST /api/templates error:', err);
    res.status(500).json({ error: 'تعذر إضافة القالب.' });
  }
});

app.put('/api/templates/:id', requireRoles('admin', 'doctor'), async (req, res) => {
  try {
    const id = parsePositiveId(req.params.id);
    if (!id) return res.status(400).json({ error: 'معرّف القالب غير صالح.' });

    const existing = await db.get(`SELECT * FROM report_templates WHERE id = ?`, [id]);
    if (!existing) return res.status(404).json({ error: 'القالب غير موجود.' });

    const modality = req.body.modality !== undefined ? req.body.modality : existing.modality;
    const title = req.body.title !== undefined ? cleanText(req.body.title, 200) : existing.title;
    const template_body = req.body.template_body !== undefined
      ? sanitizeHtml(req.body.template_body)
      : sanitizeHtml(existing.template_body);

    if (!ALLOWED_MODALITIES.includes(modality)) {
      return res.status(400).json({ error: 'نوع الجهاز غير صالح.' });
    }
    if (!title || !template_body) {
      return res.status(400).json({ error: 'عنوان القالب ومحتوى التقرير مطلوبان.' });
    }

    await db.run(
      `UPDATE report_templates SET modality = ?, title = ?, template_body = ? WHERE id = ?`,
      [modality, title, template_body, id]
    );
    const updated = await db.get(`SELECT * FROM report_templates WHERE id = ?`, [id]);
    res.json(updated);
  } catch (err) {
    console.error('PUT /api/templates/:id error:', err);
    res.status(500).json({ error: 'تعذر تحديث القالب.' });
  }
});

app.delete('/api/templates/:id', requireRoles('admin', 'doctor'), async (req, res) => {
  try {
    const id = parsePositiveId(req.params.id);
    if (!id) return res.status(400).json({ error: 'معرّف القالب غير صالح.' });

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
function financePeriod(input) {
  const from = input.from || null, to = input.to || null;
  const valid = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0,10) === value;
  if ((from || to) && (!valid(from) || !valid(to) || from > to)) throw financeError(400, 'الفترة الزمنية غير صالحة؛ أرسل from وto بصيغة YYYY-MM-DD.');
  return { from, to };
}
function financeFail(res, error, fallback) {
  if (error.status) return res.status(error.status).json({ error: error.message });
  const message = String(error.message || '');
  if (message.includes('finance_settled_study')) return res.status(409).json({error:'تم صرف مستحقات هذا الفحص؛ لا يمكن تغيير سعره أو طبيبه أو إلغاء اعتماده.'});
  if (message.includes('finance_payout_expense_locked')) return res.status(409).json({error:'هذا المصروف مرتبط بصرف مستحقات طبيب ولا يمكن تعديله أو حذفه.'});
  if (message.includes('FOREIGN KEY constraint failed')) return res.status(409).json({error:'السجل مرتبط بحركات مالية محفوظة ولا يمكن حذفه.'});
  if (error.code === 'SQLITE_BUSY') return res.status(409).json({error:'توجد عملية مالية متزامنة؛ أعد المحاولة.'});
  console.error(fallback, error);
  return res.status(500).json({ error: fallback });
}
async function unpaidDoctorCases(connection, doctorId, period) {
  return connection.all(`SELECT s.id, s.price FROM studies s
    WHERE s.assigned_doctor_id=? AND s.status='completed'
      AND NOT EXISTS(SELECT 1 FROM doctor_payout_cases pc WHERE pc.study_id=s.id)
      ${period.from ? "AND date(s.created_at,'localtime') BETWEEN ? AND ?" : ''}
    ORDER BY s.id`, period.from ? [doctorId,period.from,period.to] : [doctorId]);
}
function caseCommission(doctor, price) {
  return doctor.commission_type === 'fixed' ? Math.round(doctor.commission_value*100)
    : Math.round(Math.round(price*100)*doctor.commission_value/100);
}
async function doctorFinanceSummary(connection, period) {
  const doctors = await connection.all("SELECT id,username,full_name,is_active,commission_type,commission_value FROM users WHERE role='doctor' ORDER BY id");
  for (const doctor of doctors) {
    const rows = await unpaidDoctorCases(connection,doctor.id,period);
    const approved = await connection.get(`SELECT COUNT(*) AS count, COALESCE(SUM(price),0) AS revenue FROM studies
      WHERE assigned_doctor_id=? AND status='completed' ${period.from ? "AND date(created_at,'localtime') BETWEEN ? AND ?" : ''}`,
      period.from ? [doctor.id,period.from,period.to] : [doctor.id]);
    const paid = await connection.get('SELECT COALESCE(SUM(amount),0) AS total FROM doctor_payouts WHERE doctor_id=?',[doctor.id]);
    Object.assign(doctor, {approved_cases:approved.count, approved_revenue:approved.revenue, unpaid_cases:rows.length,
      due_amount:rows.reduce((total,row)=>total+caseCommission(doctor,row.price),0)/100, paid_total:paid.total});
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
      const cents=cases.reduce((total,row)=>total+caseCommission(doctor,row.price),0), amount=cents/100;
      if(!cases.length || cents<=0) throw financeError(409,'لا توجد مستحقات موجبة غير مسوّاة ضمن الفترة.');
      if(req.body.amount!==undefined && financeMoney(req.body.amount)!==amount) throw financeError(409,'تغيرت المستحقات؛ حدّث الملخص قبل تأكيد الصرف.');
      if(req.body.cases_count!==undefined && (!Number.isInteger(req.body.cases_count) || req.body.cases_count!==cases.length)) throw financeError(409,'تغير عدد الحالات؛ حدّث الملخص.');
      const expense=await tx.run("INSERT INTO expenses(title,amount,category) VALUES (?,?,'مستحقات الأطباء')",[`صرف مستحقات ${doctor.full_name} — ${note || (period.from?period.from+' / '+period.to:'جميع الحالات غير المسوّاة')}`.slice(0,200),amount]);
      const payout=await tx.run(`INSERT INTO doctor_payouts(doctor_id,amount,cases_count,period_note,paid_by,expense_id,request_key,period_from,period_to)
        VALUES (?,?,?,?,?,?,?,?,?)`,[doctorId,amount,cases.length,note,req.user.id,expense.lastID,key,period.from,period.to]);
      for(const row of cases) await tx.run(`INSERT INTO doctor_payout_cases(study_id,payout_id,commission_type,commission_value,study_price,amount) VALUES (?,?,?,?,?,?)`,
        [row.id,payout.lastID,doctor.commission_type,doctor.commission_value,row.price,caseCommission(doctor,row.price)/100]);
      return tx.get('SELECT * FROM doctor_payouts WHERE id=?',[payout.lastID]);
    });
    broadcastEvent('finance:updated',{kind:'payout',doctor_id:doctorId});
    res.status(result.replayed?200:201).json({...result,message:'تم تسجيل الصرف وخصمه كمصروف واحد في الخزينة.'});
  } catch(error) {financeFail(res,error,'تعذر صرف مستحقات الطبيب.');}
});
async function shiftSummary(connection, id) {
  return connection.get(`SELECT s.*,u.full_name AS employee_name,u.username,closer.full_name AS closed_by_name,
    COUNT(p.id) AS payments_count, COALESCE(ROUND(SUM(p.amount),2),0) AS collected_total,
    COALESCE(ROUND(SUM(CASE WHEN p.payment_method='Cash' THEN p.amount ELSE 0 END),2),0) AS cash_total,
    COALESCE(ROUND(SUM(CASE WHEN p.payment_method!='Cash' THEN p.amount ELSE 0 END),2),0) AS electronic_total
    FROM finance_shifts s JOIN users u ON u.id=s.employee_id LEFT JOIN users closer ON closer.id=s.closed_by
    LEFT JOIN study_payments p ON p.shift_id=s.id WHERE s.id=? GROUP BY s.id`,[id]);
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
    const category = cleanText(req.body.category, 60);
    if (!ALLOWED_EXPENSE_CATEGORIES.includes(category)) {
      return res.status(400).json({ error: 'بند المصروف غير صالح.' });
    }
    const description = cleanText(req.body.description, 300);
    const expense_date = cleanText(req.body.expense_date, 30) || getTodayDateString();
    if (!isValidDateString(expense_date)) {
      return res.status(400).json({ error: 'تاريخ المصروف غير صالح.' });
    }

    const created = await db.createExpense({
      amount,
      category,
      description,
      recorded_by: req.user.full_name || req.user.username,
      expense_date
    });

    broadcastEvent('expense:created', {
      expense_id: created.id,
      amount,
      category,
      expense_date
    });
    res.status(201).json({ message: 'تم تسجيل المصروف بنجاح.', expense: created });
  } catch (err) {
    console.error('POST /api/daily-expenses error:', err);
    financeFail(res, err, 'تعذر تسجيل المصروف.');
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
        FROM study_payments WHERE date(created_at,'localtime') BETWEEN ? AND ?`, bounds);
      const methods = await tx.all(`SELECT payment_method, COUNT(DISTINCT study_id) AS count, SUM(amount) AS collected
        FROM study_payments WHERE date(created_at,'localtime') BETWEEN ? AND ? GROUP BY payment_method`, bounds);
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
        SELECT 'expense', e.id, e.created_at, e.amount, e.category, NULL, NULL, NULL, NULL, NULL, e.title, dp.id
        FROM expenses e LEFT JOIN doctor_payouts dp ON dp.expense_id=e.id
        WHERE date(e.created_at,'localtime') BETWEEN ? AND ?
        UNION ALL
        SELECT 'daily_expense', de.id, de.expense_date || ' 12:00:00', de.amount, de.category, NULL,
          NULL, NULL, NULL, de.recorded_by, de.description, NULL
        FROM daily_expenses de WHERE de.expense_date BETWEEN ? AND ?
      ) ORDER BY date DESC, source, id DESC LIMIT 10001`, [...bounds, ...bounds, ...bounds]);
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
      const refundRow = await tx.get(
        `SELECT COALESCE(SUM(-amount), 0) AS refunds FROM study_payments
         WHERE kind IN ('refund', 'legacy_refund') ${dateCondition('created_at')}`
      );
      const collectionRow = await tx.get(
        `SELECT COALESCE(SUM(amount), 0) AS collected,
                COALESCE(SUM(CASE WHEN payment_method = 'Cash' THEN amount ELSE 0 END), 0) AS cash_collected
         FROM study_payments WHERE 1=1 ${dateCondition('created_at')}`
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
        `SELECT payment_method, COUNT(DISTINCT study_id) AS count,
                COALESCE(SUM(amount), 0) AS collected
         FROM study_payments WHERE 1=1 ${dateCondition('created_at')}
         GROUP BY payment_method`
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

// ─── DICOM / HL7 Worklist Export ────────────────────────────────────────────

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
      const statusFilter = ALLOWED_STATUSES.includes(req.query.status) ? req.query.status : null;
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

app.post('/api/restore/full', requireRoles('admin'), (req, res, next) => {
  fullRestoreUpload(req, res, err => {
    if (err || !req.file) {
      if (req.restoreUploadDir) fs.rmSync(req.restoreUploadDir, { recursive: true, force: true });
      return res.status(400).json({ error: 'تعذر رفع النسخة الشاملة (ZIP حتى 24 جيجابايت).' });
    }
    next();
  });
}, async (req, res) => {
  let extracted, plan, safetyStage, locked = false, journalStarted = false, committed = false, failedRecovery = false;
  const targets = [db.DB_PATH, UPLOADS_DIR, BRANDING_DIR];
  const safetyPath = `${db.DB_PATH}.pre-restore-full.zip`;
  const safetyTemp = `${safetyPath}.${crypto.randomBytes(8).toString('hex')}.tmp`;
  try {
    extracted = await fullBackup.extractAndValidate(req.file.path);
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
    broadcastEvent('system:restored');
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
});

// Database-only restore cannot coordinate uploads, branding, or session revocation.
app.post('/api/restore', requireRoles('admin'), (_req, res) => {
  res.status(410).json({ error: 'استعادة قاعدة البيانات وحدها معطلة؛ استخدم الاستعادة الشاملة بصيغة ZIP.' });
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
  console.error('Unhandled server error:', err);
  if (res.headersSent) return res.end();
  res.status(500).json({ error: 'حدث خطأ داخلي في الخادم.' });
});

// ─── Startup ────────────────────────────────────────────────────────────────

let httpServer = null;
let shuttingDown = false;

async function startServer() {
  try {
    fullRestore.recover([db.DB_PATH, UPLOADS_DIR, BRANDING_DIR]);
    await db.initDatabase();
    httpServer = app.listen(PORT, '0.0.0.0', () => {
      const ips = getLocalNetworkIPs();
      console.log('\n============================================================');
      console.log('  نظام إدارة مركز الأشعة التشخيصي (RIS Local Server)');
      console.log('============================================================');
      console.log(`  الجهاز المحلي (Localhost):`);
      console.log(`    - الريسبشن : http://localhost:${PORT}/`);
      console.log(`    - الطبيب   : http://localhost:${PORT}/doctor.html`);
      console.log(`    - الإدارة  : http://localhost:${PORT}/admin.html`);
      if (ips.length > 0) {
        console.log('\n  الشبكة المحلية (Local Wi-Fi / LAN):');
        for (const item of ips) {
          console.log(`    [${item.interface}] IP: ${item.address}`);
          console.log(`      • الريسبشن : http://${item.address}:${PORT}/`);
          console.log(`      • الطبيب   : http://${item.address}:${PORT}/doctor.html`);
          console.log(`      • الإدارة  : http://${item.address}:${PORT}/admin.html`);
        }
      } else {
        console.log('\n  ملاحظة: لم يتم اكتشاف واجهة شبكة خارجية حالياً.');
      }
      console.log('============================================================\n');
    });
    httpServer.on('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        console.error(`المنفذ ${PORT} مستخدم بالفعل (ربما توجد نسخة أخرى من الخادم تعمل). أغلقها أو اضبط PORT على منفذ آخر.`);
      } else {
        console.error('HTTP server error:', err);
      }
      process.exit(1);
    });
  } catch (err) {
    console.error('Fatal startup error:', err);
    process.exit(1);
  }
}

// Stop accepting connections, end event streams, let in-flight requests finish
// and close SQLite cleanly (WAL checkpoint) on Ctrl+C or a service stop.
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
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
  process.exit(0);
}

if (require.main === module) {
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  // A stray rejected promise must not take the whole center offline; log it.
  process.on('unhandledRejection', (reason) => {
    console.error('Unhandled promise rejection:', reason);
  });
  startServer();
}

module.exports = { app, startServer, shutdown };
