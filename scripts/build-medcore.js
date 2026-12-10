#!/usr/bin/env node
'use strict';

/**
 * MedCore Commercial Packaging Script (`npm run build:medcore`)
 *
 * Compiles the main server into a closed Windows x64 executable (`MedCore-Server.exe`),
 * strictly excluding `vendor-portal/`, private Ed25519 signing keys, `customers.json`,
 * and test suites, while configuring writable runtime storage in `%PROGRAMDATA%\MedCore`.
 *
 * Flags:
 *   --verify-only / --stage-only : Stages the clean client bundle, runs the security
 *                                  exclusion audit, and validates `installer/medcore-setup.iss`
 *                                  without requiring remote pkg base-binary downloads.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT_DIR = path.resolve(__dirname, '..');
const DIST_ROOT = path.join(ROOT_DIR, 'dist');
const STAGE_DIR = path.join(DIST_ROOT, 'medcore-stage');
const RELEASE_DIR = path.join(DIST_ROOT, 'medcore-release');
const INNO_SCRIPT_PATH = path.join(ROOT_DIR, 'installer', 'medcore-setup.iss');
const CLIENT_INNO_SCRIPT_PATH = path.join(ROOT_DIR, 'installer', 'medcore-client-setup.iss');
const SERVICE_CS_PATH = path.join(ROOT_DIR, 'installer', 'MedCoreServiceHost.cs');
const LAUNCHER_VBS_PATH = path.join(ROOT_DIR, 'installer', 'Open-MedCore.vbs');
const CONNECT_WIZARD_VBS_PATH = path.join(ROOT_DIR, 'installer', 'MedCore-Connect.vbs');
// Node 18 is the newest pkg base binary that still loads on Windows 7 SP1 x64:
// Node 20.3+ runtimes import GetSystemTimePreciseAsFileTime (Windows 8+) from
// KERNEL32.dll and fail at load time on Windows 7, before any code runs.
const PKG_TARGET = 'node18-win-x64';
const CLIENT_ENTRY_FILES = Object.freeze([
  'server.js',
  'database.js',
  'report-documents.js',
  'full-restore.js'
]);

const FORBIDDEN_PATTERNS = Object.freeze([
  /(?:^|[\\/])vendor-portal(?:[\\/]|$)/i,
  /(?:^|[\\/])customers\.json$/i,
  /(?:^|[\\/])tests(?:[\\/]|$)/i,
  /(?:^|[\\/])\.env(?:\..+)?$/i,
  /private.*\.pem$/i,
  /ed25519-private/i,
  // Client-specific branding assets must never ship in the default
  // distribution bundle (each client uploads its own logo at runtime).
  /(?:^|[\\/])(?:client|alamal)[-_.][^\\/]*\.(?:png|jpe?g|webp|svg|gif)$/i
]);

function copyRecursiveFiltered(srcDir, destDir, filterFn) {
  if (!fs.existsSync(srcDir)) return;
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (filterFn && !filterFn(srcPath, entry)) continue;
    if (entry.isDirectory()) {
      copyRecursiveFiltered(srcPath, destPath, filterFn);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function collectFilesRecursive(dirPath, baseDir = dirPath) {
  if (!fs.existsSync(dirPath)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const abs = path.join(dirPath, entry.name);
    const rel = path.relative(baseDir, abs);
    if (entry.isDirectory()) {
      results.push(...collectFilesRecursive(abs, baseDir));
    } else if (entry.isFile()) {
      results.push({ abs, rel });
    }
  }
  return results;
}

function auditStagedClientTree(targetDir) {
  const files = collectFilesRecursive(targetDir);
  for (const file of files) {
    for (const pattern of FORBIDDEN_PATTERNS) {
      if (pattern.test(file.rel)) {
        throw new Error(`Security Audit Failed: Forbidden developer/secret file staged in client build: ${file.rel}`);
      }
    }
    if (/\.(?:js|json|pem|txt|env)$/i.test(file.rel)) {
      const text = fs.readFileSync(file.abs, 'utf8');
      if (text.includes('BEGIN PRIVATE KEY') || text.includes('BEGIN EC PRIVATE KEY') || text.includes('BEGIN RSA PRIVATE KEY')) {
        throw new Error(`Security Audit Failed: Private cryptographic key material detected inside ${file.rel}`);
      }
    }
  }
  return { auditedFiles: files.length, passed: true };
}

function resolvePkgRunner() {
  const candidates = [
    path.join(ROOT_DIR, 'node_modules', '@yao-pkg', 'pkg'),
    path.join(ROOT_DIR, 'desktop-listener', 'node_modules', '@yao-pkg', 'pkg')
  ];
  for (const modPath of candidates) {
    if (fs.existsSync(modPath)) {
      const mod = require(modPath);
      if (mod && typeof mod.exec === 'function') return mod.exec;
    }
  }
  return null;
}

function stageCleanClientBundle(options = {}) {
  const stageDir = options.stageDir || STAGE_DIR;
  const releaseDir = options.releaseDir || RELEASE_DIR;

  for (const requiredFile of [INNO_SCRIPT_PATH, CLIENT_INNO_SCRIPT_PATH, SERVICE_CS_PATH, LAUNCHER_VBS_PATH, CONNECT_WIZARD_VBS_PATH]) {
    if (!fs.existsSync(requiredFile)) {
      throw new Error(`Missing required MedCore installer file: ${requiredFile}`);
    }
  }

  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.mkdirSync(stageDir, { recursive: true });
  fs.mkdirSync(releaseDir, { recursive: true });

  for (const fileName of CLIENT_ENTRY_FILES) {
    const src = path.join(ROOT_DIR, fileName);
    if (!fs.existsSync(src)) throw new Error(`Missing client entry file: ${fileName}`);
    fs.copyFileSync(src, path.join(stageDir, fileName));
  }

  // Copy lib/ modules (public verification key only, zero private keys)
  copyRecursiveFiltered(
    path.join(ROOT_DIR, 'lib'),
    path.join(stageDir, 'lib'),
    (srcPath) => !/private.*\.pem$/i.test(srcPath)
  );

  // Copy public/ UI assets while excluding local dev/customer uploaded branding
  // files and any client-specific logo assets (alamal-*/client-* images)
  copyRecursiveFiltered(
    path.join(ROOT_DIR, 'public'),
    path.join(stageDir, 'public'),
    (srcPath) => {
      const rel = path.relative(path.join(ROOT_DIR, 'public'), srcPath);
      if (rel.startsWith(`uploads${path.sep}`) || rel === 'uploads') return false;
      if (rel.startsWith(`__inline__${path.sep}`) || rel === '__inline__') return false;
      if (FORBIDDEN_PATTERNS.some((pattern) => pattern.test(rel))) return false;
      return true;
    }
  );
  fs.mkdirSync(path.join(stageDir, 'public', 'uploads', 'branding'), { recursive: true });

  // Copy optional Word Helper pre-built installer if already compiled
  const wordHelperDist = path.join(ROOT_DIR, 'desktop-listener', 'dist');
  if (fs.existsSync(wordHelperDist)) {
    copyRecursiveFiltered(
      wordHelperDist,
      path.join(stageDir, 'desktop-listener', 'dist')
    );
  }

  const rootPkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));
  const stagedPkg = {
    name: 'medcore-server',
    version: rootPkg.version || '1.0.0',
    description: 'MedCore Medical Facility Management Server (Powered by MK)',
    main: 'server.js',
    bin: 'server.js',
    dependencies: rootPkg.dependencies,
    pkg: {
      scripts: [
        'database.js',
        'report-documents.js',
        'full-restore.js',
        'lib/**/*.js'
      ],
      assets: [
        'public/**/*',
        'desktop-listener/dist/**/*',
        'node_modules/@fontsource*/**/*',
        'node_modules/dejavu-fonts-ttf/**/*',
        'node_modules/pdfkit/js/data/**/*'
      ],
      outputPath: releaseDir
    }
  };
  fs.writeFileSync(path.join(stageDir, 'package.json'), JSON.stringify(stagedPkg, null, 2), 'utf8');

  // Copy installer helper scripts alongside release output
  fs.copyFileSync(SERVICE_CS_PATH, path.join(releaseDir, 'MedCoreServiceHost.cs'));
  fs.copyFileSync(LAUNCHER_VBS_PATH, path.join(releaseDir, 'Open-MedCore.vbs'));
  fs.copyFileSync(CONNECT_WIZARD_VBS_PATH, path.join(releaseDir, 'MedCore-Connect.vbs'));

  const audit = auditStagedClientTree(stageDir);
  const manifest = {
    product: 'MedCore',
    powered_by: 'Powered by MK',
    version: stagedPkg.version,
    target: PKG_TARGET,
    executable_name: 'MedCore-Server.exe',
    writable_data_root: '%PROGRAMDATA%\\MedCore',
    excluded_paths: ['vendor-portal/**', 'tests/**', '*.pem (private keys)', 'customers.json', 'client branding logos (client-*/alamal-* images)'],
    audited_files: audit.auditedFiles,
    inno_setup_script: 'installer/medcore-setup.iss',
    client_inno_setup_script: 'installer/medcore-client-setup.iss',
    built_at: new Date().toISOString()
  };
  fs.writeFileSync(path.join(releaseDir, 'build-manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');

  return {
    ok: true,
    stageDir,
    releaseDir,
    outputExe: path.join(releaseDir, 'MedCore-Server.exe'),
    innoScriptPath: INNO_SCRIPT_PATH,
    auditedFiles: audit.auditedFiles,
    manifest
  };
}

async function buildMedCoreRelease(options = {}) {
  const verifyOnly = Boolean(options.verifyOnly);
  if (!options.skipCssBuild) {
    execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build:css'], {
      cwd: ROOT_DIR,
      stdio: 'inherit',
      shell: process.platform === 'win32'
    });
  }

  const staged = stageCleanClientBundle(options);
  if (verifyOnly) {
    return { mode: 'verify-only', ...staged };
  }

  // Symlink or reference production node_modules inside stageDir so pkg resolves dependencies cleanly
  const stageNodeModules = path.join(staged.stageDir, 'node_modules');
  if (!fs.existsSync(stageNodeModules)) {
    fs.symlinkSync(
      path.join(ROOT_DIR, 'node_modules'),
      stageNodeModules,
      process.platform === 'win32' ? 'junction' : 'dir'
    );
  }

  const pkgExec = resolvePkgRunner();
  if (!pkgExec) {
    throw new Error(
      'Bundler "@yao-pkg/pkg" not found. Run "npm --prefix desktop-listener ci" first.'
    );
  }

  console.log(`[MedCore Build] Compiling closed binary ${staged.outputExe} (${PKG_TARGET})...`);
  await pkgExec([
    staged.stageDir,
    '--targets',
    PKG_TARGET,
    '--output',
    staged.outputExe
  ]);

  if (!fs.existsSync(staged.outputExe)) {
    throw new Error(`Expected MedCore-Server.exe was not generated at ${staged.outputExe}`);
  }

  auditStagedClientTree(staged.releaseDir);
  return { mode: 'compiled', ...staged };
}

async function main() {
  const verifyOnly = process.argv.includes('--verify-only') || process.argv.includes('--stage-only');
  const result = await buildMedCoreRelease({ verifyOnly });
  if (verifyOnly) {
    console.log(JSON.stringify({
      ok: true,
      mode: result.mode,
      auditedFiles: result.auditedFiles,
      innoScriptPath: result.innoScriptPath,
      outputExe: result.outputExe
    }));
  } else {
    console.log(`[MedCore Build] Ready: ${result.outputExe}`);
    console.log(`[MedCore Build] Build Windows installers via Inno Setup: iscc "${result.innoScriptPath}" -> dist/installer/MK-MedCore-Server-Setup.exe`);
    console.log(`[MedCore Build] and: iscc "installer/medcore-client-setup.iss" -> dist/installer/MK-MedCore-Client-Setup.exe`);
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('[MedCore Build] Error:', err.message || err);
    process.exit(1);
  });
}

module.exports = {
  CLIENT_ENTRY_FILES,
  FORBIDDEN_PATTERNS,
  auditStagedClientTree,
  stageCleanClientBundle,
  buildMedCoreRelease
};
