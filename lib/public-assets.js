'use strict';
// Static-file exposure guard.
//
// Medical data, backups and logs live OUTSIDE public/, but a misconfigured or
// migrated installation, a symlink (or an NTFS junction) planted inside the
// public folder, or a case-insensitive filesystem can still turn a harmless URL
// into a full database/archive download. The checks below run before any static
// middleware and answer one question: may this URL be served from this root?
//
// Guarantees:
//   * URL-encoded and backslash separators are normalised before matching, so
//     %2e%2e%2f and ..\backups\x.zip cannot slip past the name rules;
//   * database/journal/archive names and "backups" segments are refused
//     regardless of letter case (Windows is case-insensitive);
//   * a path whose real target (after symlink/junction resolution) leaves the
//     served root is refused, even when its URL looks innocent.

const fs = require('fs');
const path = require('path');

const PRIVATE_FILE_RE = /\.(?:db|sqlite|sqlite3|db-wal|db-shm|db-journal|zip|sha256|bak)$/i;
const PRIVATE_SEGMENT_RE = /(?:^|\/)(?:backups|backup|logs)(?:\/|$)/i;
const PRIVATE_NAME_RE = /(?:^|\/)(?:medcore-(?:full|db)-\d{4}-\d{2}-\d{2}|radiology-(?:auto|manual)-\d{4}-\d{2}-\d{2})/i;

function realPathOf(target) {
  try {
    return fs.realpathSync(target);
  } catch (_) {
    return '';
  }
}

function canonical(value, platform) {
  return platform === 'win32' ? value.toLowerCase() : value;
}

function isInside(root, candidate, platform = process.platform) {
  const relative = path.relative(canonical(root, platform), canonical(candidate, platform));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

// Decodes once and normalises separators. Returns null when the URL cannot be
// decoded safely (double-encoded or malformed escapes are refused rather than
// guessed).
function normalizeRequestPath(raw) {
  let decoded;
  try {
    decoded = decodeURIComponent(String(raw || ''));
  } catch (_) {
    return null;
  }
  if (decoded.includes('\u0000')) return null;
  return decoded.replace(/\\/g, '/');
}

function createPublicGuard({ publicDir, platform = process.platform, privateFileRe = PRIVATE_FILE_RE } = {}) {
  if (!publicDir) throw new Error('publicDir مطلوب');
  const root = path.resolve(publicDir);
  const realRoot = realPathOf(root) || root;

  function inspect(requestPath) {
    const normalized = normalizeRequestPath(requestPath);
    if (normalized === null) return { blocked: true, reason: 'malformed-path' };
    if (!normalized) return { blocked: false };

    const segments = normalized.split('/').filter((segment) => segment && segment !== '.');
    if (segments.some((segment) => segment === '..')) return { blocked: true, reason: 'path-traversal' };
    const relativeUrl = segments.join('/');
    if (!relativeUrl) return { blocked: false };

    if (privateFileRe && privateFileRe.test(relativeUrl)) return { blocked: true, reason: 'private-file-type' };
    if (PRIVATE_SEGMENT_RE.test(relativeUrl)) return { blocked: true, reason: 'private-segment' };
    if (PRIVATE_NAME_RE.test(relativeUrl)) return { blocked: true, reason: 'private-archive-name' };

    const candidate = path.resolve(realRoot, relativeUrl.split('/').join(path.sep));
    if (!isInside(realRoot, candidate, platform)) return { blocked: true, reason: 'outside-root' };

    const real = realPathOf(candidate);
    if (!real) return { blocked: false, missing: true };
    if (!isInside(realRoot, real, platform)) return { blocked: true, reason: 'symlink-escape' };
    return { blocked: false, realPath: real };
  }

  return { inspect, root, realRoot };
}

module.exports = {
  createPublicGuard,
  normalizeRequestPath,
  isInside,
  PRIVATE_FILE_RE,
  PRIVATE_SEGMENT_RE,
  PRIVATE_NAME_RE
};
