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
  assert.equal(spawns[0].file, 'cmd.exe');
  const script = spawns[0].args.join(' ');
  assert.match(script, /sc stop MedCoreService/);
  assert.match(script, /sc start MedCoreService/);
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
