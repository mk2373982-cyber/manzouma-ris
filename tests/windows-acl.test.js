'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  secureWindowsTree,
  icaclsExecutable,
  icaclsArguments,
  PROTECTED_GROUP_SIDS
} = require('../lib/windows-acl');

test('Windows data ACL policy removes broad groups and grants only service/admin full control', () => {
  const args = icaclsArguments('D:\\MedCore Data');
  assert.equal(args[0], 'D:\\MedCore Data');
  assert.ok(args.includes('/inheritance:r'));
  for (const sid of PROTECTED_GROUP_SIDS) {
    assert.ok(args.includes('/remove:g'));
    assert.ok(args.includes(sid));
  }
  assert.ok(args.includes('*S-1-5-18:(OI)(CI)F'));
  assert.ok(args.includes('*S-1-5-32-544:(OI)(CI)F'));
  assert.ok(args.includes('/T'), 'existing nested data and files are included');
  assert.ok(args.includes('/C'));
  assert.equal(icaclsExecutable({ SystemRoot: 'C:\\Windows' }), 'C:\\Windows\\System32\\icacls.exe');
});

test('Windows ACL hardening invokes icacls with argument-safe paths and fails closed', async () => {
  let invocation;
  await secureWindowsTree('D:\\MedCore Data', {
    platform: 'win32', env: { SystemRoot: 'C:\\Windows' },
    execFileImpl(executable, args, options, callback) {
      invocation = { executable, args, options };
      callback(null, 'processed', '');
    }
  });
  assert.equal(invocation.executable, 'C:\\Windows\\System32\\icacls.exe');
  assert.equal(invocation.args[0], 'D:\\MedCore Data');
  assert.equal(invocation.options.windowsHide, true);

  await assert.rejects(() => secureWindowsTree('D:\\MedCore Data', {
    platform: 'win32', env: { SystemRoot: 'C:\\Windows' },
    execFileImpl(_executable, _args, _options, callback) {
      callback(Object.assign(new Error('Access denied'), { code: 5 }), '', 'Access denied');
    }
  }), (error) => error.code === 'WINDOWS_ACL_HARDENING_FAILED');

  assert.deepEqual(await secureWindowsTree('/tmp/non-windows', { platform: 'linux' }), { skipped: true });
});

test('Windows PowerShell ACL migration strips legacy Users grants on existing nested files', {
  skip: process.platform !== 'win32'
}, (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { execFileSync } = require('node:child_process');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'medcore-acl-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const tree = path.join(root, 'MedCore');
  fs.mkdirSync(path.join(tree, 'data', 'nested'), { recursive: true });
  fs.writeFileSync(path.join(tree, 'data', 'radiology.db'), 'test database');
  fs.writeFileSync(path.join(tree, 'data', 'nested', 'backup.zip'), 'test backup');

  execFileSync(icaclsExecutable(), [tree, '/grant', '*S-1-5-32-545:(OI)(CI)M', '/T', '/C'], { windowsHide: true });
  const script = path.resolve(__dirname, '../installer/secure-data-acls.ps1');
  const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  execFileSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Root', tree], { windowsHide: true });

  const quotedRoot = `'${tree.replace(/'/g, "''")}'`;
  const inspect = `$root=${quotedRoot}; $items=@((Get-Item -LiteralPath $root -Force)) + @(Get-ChildItem -LiteralPath $root -Force -Recurse); foreach($item in $items){ $acl=if($item.PSIsContainer){[System.IO.Directory]::GetAccessControl($item.FullName)}else{[System.IO.File]::GetAccessControl($item.FullName)}; foreach($rule in $acl.Access){ $sid=$rule.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value; Write-Output ($sid+'|'+$rule.AccessControlType+'|'+$rule.IsInherited) } }`;
  const rows = execFileSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', inspect], { encoding: 'utf8', windowsHide: true })
    .split(/\r?\n/).filter(Boolean);
  assert.ok(rows.length >= 8, `expected protected ACLs on root, folders and files; got: ${rows.join(', ')}`);
  for (const row of rows) {
    const [sid, type] = row.split('|');
    assert.ok(['S-1-5-18', 'S-1-5-32-544'].includes(sid), `unexpected trustee after hardening: ${row}`);
    assert.equal(type, 'Allow', `unexpected deny ACE after hardening: ${row}`);
  }
});
