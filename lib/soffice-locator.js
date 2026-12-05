'use strict';

// Automatic discovery of the LibreOffice executable ("soffice") used to render
// report PDFs. The Windows installer does not register soffice on PATH, and the
// macOS bundle is inside /Applications, so when RIS_SOFFICE_PATH is unset the
// server scans PATH and then the well-known install locations per platform.
// An explicit RIS_SOFFICE_PATH always wins unchanged (including intentionally
// broken test stubs); discovery runs only without it, and the found path is
// cached so repeated report renders never re-scan the filesystem.
const fs = require('node:fs');
const path = require('node:path');

const WIN_NAMES = ['soffice.exe', 'soffice.com'];
const UNIX_NAMES = ['soffice', 'libreoffice'];

function wellKnownCandidates(platform, env) {
  const candidates = [];
  if (platform === 'win32') {
    const base = [env.ProgramFiles, env['ProgramFiles(x86)'], env.LocalAppData && path.win32.join(env.LocalAppData, 'Programs')]
      .filter(Boolean);
    for (const dir of base) candidates.push(path.win32.join(dir, 'LibreOffice', 'program', 'soffice.exe'));
  } else if (platform === 'darwin') {
    candidates.push('/Applications/LibreOffice.app/Contents/MacOS/soffice');
    if (env.HOME) candidates.push(path.join(env.HOME, 'Applications', 'LibreOffice.app', 'Contents', 'MacOS', 'soffice'));
  } else {
    candidates.push(
      '/usr/bin/soffice',
      '/usr/local/bin/soffice',
      '/usr/lib/libreoffice/program/soffice',
      '/opt/libreoffice/program/soffice',
      '/opt/libreofficedev*/program/soffice'.replace('*', ''),
      '/snap/bin/libreoffice',
      '/snap/bin/soffice'
    );
  }
  return candidates;
}

function scanPath(platform, env, exists) {
  const separator = platform === 'win32' ? ';' : ':';
  const names = platform === 'win32' ? WIN_NAMES : UNIX_NAMES;
  for (const directory of String(env.PATH || '').split(separator)) {
    if (!directory) continue;
    for (const name of names) {
      const candidate = (platform === 'win32' ? path.win32 : path).join(directory, name);
      if (exists(candidate)) return candidate;
    }
  }
  return null;
}

// Pure and injectable so tests can fake env, platform and the filesystem.
function resolveSofficePath({ env = process.env, platform = process.platform, exists = fs.existsSync } = {}) {
  const explicit = String(env.RIS_SOFFICE_PATH || '').trim();
  if (explicit) return explicit;
  return scanPath(platform, env, exists) || wellKnownCandidates(platform, env).find(candidate => exists(candidate)) || null;
}

// Process-wide resolver with one-time logging; `notFoundMessage` is reported once
// so operators know why the simplified fallback renderer is being used.
function createSofficeResolver({ env = process.env, platform = process.platform, exists = fs.existsSync, log = console.info } = {}) {
  let cached = null;
  let announced = false;
  return function resolveSoffice() {
    const explicit = String(env.RIS_SOFFICE_PATH || '').trim();
    // The configured path is honored as-is (never re-verified): a missing or
    // failing binary surfaces as the renderer's own fallback warning.
    if (explicit) return explicit;
    if (cached) return cached;
    const found = resolveSofficePath({ env, platform, exists });
    if (found) {
      cached = found;
      if (!announced) { announced = true; log(`[soffice] LibreOffice found at: ${found}`); }
      return cached;
    }
    if (!announced) {
      announced = true;
      log('[soffice] LibreOffice was not found automatically (PATH and default install locations). Using the built-in fallback PDF renderer; set RIS_SOFFICE_PATH to override.');
    }
    return null;
  };
}

module.exports = { resolveSofficePath, createSofficeResolver };
