#!/usr/bin/env node
'use strict';

/**
 * Builds the standalone Windows x64 executable `dist/Manzouma-Word-Helper.exe`
 * bundling `listener.js`, `com-bridge.js`, and the Node.js runtime via `@yao-pkg/pkg`
 * so doctor workstations never need Node.js installed or any CLI commands.
 *
 * Flags:
 *   --verify-only : Validates entrypoints, package config, silent launcher,
 *                   and Inno Setup script without downloading remote base binaries.
 */

const fs = require('fs');
const path = require('path');

const ROOT_DIR = __dirname;
const DIST_DIR = path.join(ROOT_DIR, 'dist');
// node18-win-x64: newest Node runtime whose binaries still load on
// Windows 7 SP1 (Node 20.3+ imports GetSystemTimePreciseAsFileTime from
// KERNEL32.dll, which does not exist on Windows 7).
const TARGET = process.env.MANZOUMA_PKG_TARGET || 'node18-win-x64';
const OUTPUT_EXE = path.join(DIST_DIR, 'Manzouma-Word-Helper.exe');
const SILENT_VBS_SRC = path.join(ROOT_DIR, 'installer', 'launch-helper-silent.vbs');
const SILENT_VBS_DEST = path.join(DIST_DIR, 'launch-helper-silent.vbs');
const INNO_SCRIPT = path.join(ROOT_DIR, 'installer', 'setup.iss');

function validateSourceArtifacts() {
  const pkgJsonPath = path.join(ROOT_DIR, 'package.json');
  const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));

  const requiredFiles = [
    path.join(ROOT_DIR, 'listener.js'),
    path.join(ROOT_DIR, 'com-bridge.js'),
    SILENT_VBS_SRC,
    INNO_SCRIPT
  ];
  for (const file of requiredFiles) {
    if (!fs.existsSync(file)) {
      throw new Error(`Missing required build file: ${file}`);
    }
  }

  if (!pkgJson.pkg || !Array.isArray(pkgJson.pkg.scripts) || !pkgJson.pkg.scripts.includes('com-bridge.js')) {
    throw new Error('desktop-listener/package.json must declare com-bridge.js in pkg.scripts.');
  }

  fs.mkdirSync(DIST_DIR, { recursive: true });
  fs.copyFileSync(SILENT_VBS_SRC, SILENT_VBS_DEST);

  return {
    ok: true,
    version: pkgJson.version,
    target: TARGET,
    outputExe: OUTPUT_EXE,
    silentLauncher: SILENT_VBS_DEST,
    innoSetupScript: INNO_SCRIPT
  };
}

async function main() {
  const verifyOnly = process.argv.includes('--verify-only');
  const meta = validateSourceArtifacts();

  if (verifyOnly) {
    process.stdout.write(`${JSON.stringify({ mode: 'verify-only', ...meta })}\n`);
    return;
  }

  let pkgExec = null;
  try {
    ({ exec: pkgExec } = require('@yao-pkg/pkg'));
  } catch {
    try {
      ({ exec: pkgExec } = require('pkg'));
    } catch {
      throw new Error(
        'Bundler "@yao-pkg/pkg" is not installed. Run "npm --prefix desktop-listener install" first.'
      );
    }
  }

  console.log(`[Build] Packaging Manzouma-Word-Helper.exe for ${TARGET}...`);
  await pkgExec([
    ROOT_DIR,
    '--targets',
    TARGET,
    '--output',
    OUTPUT_EXE
  ]);

  if (!fs.existsSync(OUTPUT_EXE)) {
    throw new Error(`Expected output executable was not created at ${OUTPUT_EXE}`);
  }
  const sizeMb = (fs.statSync(OUTPUT_EXE).size / (1024 * 1024)).toFixed(2);
  console.log(`[Build] Ready: ${OUTPUT_EXE} (${sizeMb} MB)`);
  console.log(`[Build] Next step (Windows Inno Setup): iscc "${INNO_SCRIPT}" -> dist/Manzouma-Word-Setup.exe`);
}

if (require.main === module) {
  main().catch((err) => {
    console.error('[Build] Failed:', err.message || err);
    process.exitCode = 1;
  });
}

module.exports = {
  TARGET,
  OUTPUT_EXE,
  INNO_SCRIPT,
  validateSourceArtifacts
};
