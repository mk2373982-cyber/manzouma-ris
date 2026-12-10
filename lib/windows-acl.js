'use strict';

const path = require('node:path');
const { execFile } = require('node:child_process');

const PROTECTED_GROUP_SIDS = Object.freeze(['*S-1-1-0', '*S-1-5-32-545', '*S-1-5-11']);

function icaclsExecutable(env = process.env) {
  const windowsRoot = String(env.SystemRoot || env.WINDIR || 'C:\\Windows').trim();
  return path.win32.join(windowsRoot, 'System32', 'icacls.exe');
}

function icaclsArguments(directory) {
  const args = [String(directory), '/inheritance:r'];
  for (const sid of PROTECTED_GROUP_SIDS) args.push('/remove:g', sid);
  args.push(
    '/grant:r',
    '*S-1-5-18:(OI)(CI)F', // LocalSystem: the service identity
    '*S-1-5-32-544:(OI)(CI)F', // Built-in Administrators: controlled recovery
    '/T', '/C'
  );
  return args;
}

function secureWindowsTree(directory, { platform = process.platform, env = process.env, execFileImpl = execFile } = {}) {
  if (platform !== 'win32') return Promise.resolve({ skipped: true });
  if (typeof directory !== 'string' || !directory.trim()) {
    return Promise.reject(new TypeError('A data directory is required for Windows ACL hardening.'));
  }
  const executable = icaclsExecutable(env);
  const args = icaclsArguments(directory);
  return new Promise((resolve, reject) => {
    execFileImpl(executable, args, { windowsHide: true }, (error, stdout, stderr) => {
      if (error) {
        const detail = String(stderr || error.message || '').trim().slice(0, 500);
        reject(Object.assign(new Error(`تعذر تأمين صلاحيات مجلد البيانات على Windows: ${detail}`), {
          code: 'WINDOWS_ACL_HARDENING_FAILED',
          cause: error
        }));
        return;
      }
      resolve({ skipped: false, stdout: String(stdout || '').trim() });
    });
  });
}

module.exports = { secureWindowsTree, icaclsExecutable, icaclsArguments, PROTECTED_GROUP_SIDS };
