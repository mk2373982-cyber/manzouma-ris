'use strict';

// Windows service / automatic startup control. The commands are mocked: no test
// can (or should) touch a real Service Control Manager. Parsing is exercised
// with both English and localized (Arabic) `sc.exe` output.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { createSystemService, parseScQueryState, parseScStartType, parsePowerShellState } = require('../lib/system-service');

test('service state parsing tolerates localized sc.exe output and PowerShell enums', () => {
  assert.equal(parseScQueryState('SERVICE_NAME: MedCoreService\n        TYPE               : 10  WIN32_OWN_PROCESS\n        STATE              : 4  RUNNING'), 'running');
  assert.equal(parseScQueryState('        STATE              : 1  STOPPED'), 'stopped');
  assert.equal(parseScQueryState('الحالة              : 4  RUNNING'), 'running');
  assert.equal(parseScQueryState('STATE : 3'), 'stop_pending');
  assert.equal(parseScQueryState('The specified service does not exist'), 'unknown');
  assert.equal(parseScStartType('        START_TYPE         : 2   AUTO_START'), 'auto_start');
  assert.equal(parseScStartType('START_TYPE : 3   DEMAND_START'), 'demand_start');
  assert.equal(parsePowerShellState('Running\n'), 'running');
  assert.equal(parsePowerShellState('Stopped'), 'stopped');
  assert.equal(parsePowerShellState('StartPending'), 'start_pending');
});

function mockedWindows({ state = 'Running', startType = 'Automatic', task = false } = {}) {
  const calls = [];
  let current = state;
  const execFileImpl = (file, args, options, callback) => {
    calls.push([file, ...args]);
    const command = args.join(' ');
    const done = (err, stdout) => process.nextTick(() => callback(err, stdout || '', ''));
    if (file === 'powershell.exe' && /Get-Service -Name/.test(command) && /\.Status/.test(command)) {
      return done(null, current + '\n');
    }
    if (file === 'powershell.exe' && /StartType/.test(command)) return done(null, startType + '\n');
    if (file === 'powershell.exe' && /Get-ScheduledTask/.test(command)) {
      return task ? done(null, 'Ready\n') : done(Object.assign(new Error('not found'), { code: 1 }), '');
    }
    if (file === 'sc.exe' && args[0] === 'stop') { current = 'Stopped'; return done(null, 'STOP_PENDING'); }
    if (file === 'sc.exe' && args[0] === 'start') { current = 'Running'; return done(null, 'RUNNING'); }
    return done(Object.assign(new Error('unexpected'), { code: 1 }), '');
  };
  return { calls, execFileImpl };
}

test('an installed automatic Windows service is reported with autostart enabled', async () => {
  const mock = mockedWindows();
  const service = createSystemService({ platform: 'win32', serviceName: 'MedCoreService', execFileImpl: mock.execFileImpl });
  const status = await service.status();
  assert.equal(status.supported, true);
  assert.equal(status.service.name, 'MedCoreService');
  assert.equal(status.service.state, 'running');
  assert.equal(status.service.start_type, 'automatic');
  assert.equal(status.service.autostart, true);
  assert.equal(status.autostart.configured, true);
  assert.equal(status.autostart.mode, 'service');
  assert.equal(status.can_control, true);

  const started = await service.control('start');
  assert.equal(started.ok, true);
  assert.ok(mock.calls.some((call) => call[0] === 'sc.exe' && call[1] === 'start' && call[2] === 'MedCoreService'));
});

test('a scheduled task is reported when no service is installed', async () => {
  const mock = mockedWindows({ state: 'Stopped', startType: 'Manual', task: true });
  const service = createSystemService({ platform: 'win32', serviceName: 'MedCoreService', execFileImpl: mock.execFileImpl });
  const status = await service.status();
  assert.equal(status.service.autostart, false);
  assert.equal(status.scheduled_task.exists, true);
  assert.equal(status.autostart.mode, 'scheduled-task');
  assert.equal(status.autostart.configured, true);
});

test('restart runs stop+start in a detached shell that outlives this process', async () => {
  const mock = mockedWindows();
  const spawns = [];
  const service = createSystemService({
    platform: 'win32',
    serviceName: 'MedCoreService',
    execFileImpl: mock.execFileImpl,
    spawnImpl: (file, args, options) => {
      spawns.push({ file, args, options });
      return { unref: () => {} };
    }
  });
  const restarted = await service.control('restart');
  assert.equal(restarted.ok, true);
  assert.equal(restarted.queued, true);
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].file, 'powershell.exe');
  const script = spawns[0].args.join(' ');
  // Stop, wait for the SCM to report Stopped, then start: a fixed sleep races
  // with STOP_PENDING and can leave the service stopped.
  assert.match(script, /Stop-Service -Name \$name -Force/);
  assert.match(script, /while \(\(Get-Service -Name \$name\)\.Status -ne 'Stopped'/);
  assert.match(script, /Start-Sleep -Milliseconds 500/);
  assert.match(script, /Start-Service -Name \$name/);
  assert.doesNotMatch(script, /ping -n 8/);
  assert.ok(script.indexOf('Stop-Service') < script.indexOf('Start-Service'), 'stop must precede start');
  assert.ok(script.indexOf("Status -ne 'Stopped'") < script.indexOf('Start-Service'), 'start must wait for Stopped');
  assert.equal(spawns[0].options.detached, true);

  // A restart must not issue a bare sc stop from this process.
  assert.equal(mock.calls.filter((call) => call[0] === 'sc.exe').length, 0);

  const stopped = await service.control('stop');
  assert.equal(stopped.ok, true);
  assert.ok(mock.calls.some((call) => call[0] === 'sc.exe' && call[1] === 'stop'));
});

test('service names from the environment are validated before being passed to sc.exe', async () => {
  const mock = mockedWindows();
  const service = createSystemService({ platform: 'win32', serviceName: 'Bad Name & calc.exe', execFileImpl: mock.execFileImpl });
  assert.equal(service.serviceName, 'MedCoreService');
  const status = await service.status();
  assert.equal(status.service.name, 'MedCoreService');
  for (const call of mock.calls) {
    if (call[0] !== 'sc.exe') continue;
    assert.doesNotMatch(call[2], /[&|;"]/);
  }
});

test('non-Windows hosts report unsupported service control instead of failing silently', async () => {
  const service = createSystemService({ platform: 'linux' });
  const status = await service.status();
  assert.equal(status.supported, false);
  assert.equal(status.can_control, false);
  assert.match(status.detail, /Windows/);
  await assert.rejects(() => service.control('restart'), /Windows فقط/);
  await assert.rejects(() => service.control('explode'), /غير معروف|Windows/);
});

test('the Windows service host asks for a graceful stop and never restarts a stopping server', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const host = fs.readFileSync(path.resolve(__dirname, '../installer/MedCoreServiceHost.cs'), 'utf8');

  // Windows shutdown/restart notifies a service through OnShutdown; without
  // CanShutdown the process is simply terminated.
  assert.match(host, /CanShutdown = true;/);
  assert.match(host, /protected override void OnShutdown\(\)/);
  assert.match(host, /StopServerProcess\(\);/);

  // Graceful first, kill only as the timeout fallback.
  const graceful = host.indexOf('File.WriteAllText(Path.Combine(_logsDir, "shutdown.request")');
  const kill = host.indexOf('process.Kill()');
  assert.ok(graceful > 0, 'the host must write the graceful shutdown request file');
  assert.ok(kill > graceful, 'the kill must only run after the graceful request timed out');
  assert.match(host, /MEDCORE_SERVICE_STOP_FILE/);
  assert.match(host, /Path.Combine\(_logsDir, "shutdown\.request"\)/);
  assert.match(host, /File.Delete\(stopRequestFile\)/, 'stale requests are removed before a supervised child starts');

  // A stop request must not race the supervisor into launching a new server.
  assert.match(host, /lock \(_lifecycleLock\)\s*\n\s*\{\s*\n\s*if \(_stopping\) break;/);
  assert.match(host, /supervisor\.Join/);
});

test('the server watches the service stop request file in service mode', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const server = fs.readFileSync(path.resolve(__dirname, '../server.js'), 'utf8');
  const watcherStart = server.indexOf('function watchServiceStopRequests()');
  const watcherEnd = server.indexOf('// Stop accepting connections', watcherStart);
  const watcher = server.slice(watcherStart, watcherEnd);

  assert.match(server, /const SERVICE_STOP_REQUEST_FILE = 'shutdown\.request';/);
  assert.match(server, /function watchServiceStopRequests\(\)/);
  assert.match(server, /MEDCORE_SERVICE_MODE/);
  assert.match(server, /MEDCORE_SERVICE_STOP_FILE/);
  assert.match(server, /path\.isAbsolute\(configuredFile\)/);
  assert.match(server, /path\.basename\(configuredFile\) !== SERVICE_STOP_REQUEST_FILE/);
  assert.match(server, /fs\.lstatSync\(file\)/);
  assert.match(server, /stat\.isSymbolicLink\(\)/);
  assert.doesNotMatch(watcher, /path\.join\(LOGS_DIR/);
  assert.match(server, /shutdown\('SERVICE_STOP'\)/);
  assert.match(server, /watchServiceStopRequests\(\);/);
  // The watcher must be cleared when the process shuts down.
  assert.match(server, /clearInterval\(serviceStopWatcher\)/);
});

test('the Windows installer removes broad Users ACLs and hardens existing ProgramData files', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const installer = fs.readFileSync(path.resolve(__dirname, '../installer/medcore-setup.iss'), 'utf8');
  const portableSetup = fs.readFileSync(path.resolve(__dirname, '../installer/install-autostart.ps1'), 'utf8');
  const aclScript = fs.readFileSync(path.resolve(__dirname, '../installer/secure-data-acls.ps1'), 'utf8');
  const dirs = installer.slice(installer.indexOf('[Dirs]'), installer.indexOf('[Files]'));

  assert.doesNotMatch(dirs, /users-modify/i);
  assert.match(dirs, /admins-full system-full/);
  assert.match(installer, /secure-data-acls\.ps1/);
  assert.match(installer, /DestDir: "\{app\}"; Flags: ignoreversion\nSource: "secure-data-acls\.ps1"; Flags: dontcopy/,
    'include one copy for portable setup and one temporary pre-copy for installer upgrades');
  assert.match(installer, /CurStep = ssInstall/);
  assert.match(installer, /ExtractTemporaryFile\('secure-data-acls\.ps1'\)/);
  assert.match(installer, /ResultCode <> 0/);
  assert.match(aclScript, /SetAccessRuleProtection\(\$true, \$false\)/);
  assert.match(aclScript, /RemoveAccessRuleSpecific/);
  assert.match(aclScript, /S-1-5-18/);
  assert.match(aclScript, /S-1-5-32-544/);
  assert.match(aclScript, /FileAttributes\]::ReparsePoint/);
  assert.match(aclScript, /Reparse points are not permitted/);
  assert.match(portableSetup, /Join-Path \$PSScriptRoot "secure-data-acls\.ps1"/);
  assert.match(portableSetup, /Join-Path \$programData "MedCore"/);
  assert.match(portableSetup, /if \(\$LASTEXITCODE -ne 0\)/);
  assert.match(portableSetup, /\[System\.IO\.Directory\]::GetAccessControl\(\$Path\)/);
  assert.match(portableSetup, /catch \{[\s\S]*?return \$true[\s\S]*?\n    \}/,
    'an unreadable install-directory ACL must fail closed');
  assert.doesNotMatch(portableSetup, /\bGet-Acl\b/);
  assert.match(aclScript, /\[System\.IO\.Directory\]::GetAccessControl\(\$Item\.FullName\)/);
  assert.match(aclScript, /\[System\.IO\.File\]::GetAccessControl\(\$Item\.FullName\)/);
  assert.doesNotMatch(aclScript, /\b(?:Get-Acl|Set-Acl)\b/);
  assert.ok(portableSetup.indexOf('secure-data-acls.ps1') < portableSetup.indexOf('Register-ScheduledTask'),
    'portable setup must harden ProgramData before the SYSTEM task can run');
});
