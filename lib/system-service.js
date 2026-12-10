'use strict';
// Windows service / automatic startup control for administrators.
//
// The installed product runs as the MedCoreService Windows service (auto start,
// before any interactive login). This module reports its state and allows a
// start / stop / restart from the administration dashboard.
//
// On Linux/macOS, or when the server was started manually, the controls report
// "unsupported" with an Arabic explanation instead of pretending to work. No
// shell string is ever built from user input: the service name comes from the
// environment and is validated.

const { execFile, spawn } = require('child_process');

const SERVICE_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const STATE_BY_CODE = {
  1: 'stopped',
  2: 'start_pending',
  3: 'stop_pending',
  4: 'running',
  5: 'continue_pending',
  6: 'pause_pending',
  7: 'paused'
};

function parseScQueryState(text) {
  const source = String(text || '');
  const numeric = /(?:STATE|start_type)\s*:\s*(\d+)/i.exec(source) || /\b(\d)\s+(?:STOPPED|START_PENDING|STOP_PENDING|RUNNING|CONTINUE_PENDING|PAUSE_PENDING|PAUSED)\b/.exec(source);
  if (numeric) return STATE_BY_CODE[Number(numeric[1])] || 'unknown';
  for (const name of Object.values(STATE_BY_CODE)) {
    if (new RegExp(`\\b${name}\\b`, 'i').test(source)) return name;
  }
  return 'unknown';
}

function parsePowerShellState(text) {
  const value = String(text || '').trim().toLowerCase();
  if (!value) return 'unknown';
  const states = ['running', 'stopped', 'startpending', 'stoppending', 'paused', 'pausepending', 'continuepending'];
  if (states.includes(value)) return value.replace('pending', '_pending');
  return 'unknown';
}

function parseScStartType(text) {
  const source = String(text || '');
  const numeric = /START_TYPE\s*:\s*(\d+)\s+([A-Z_]+)/i.exec(source);
  if (numeric) return numeric[2].toLowerCase();
  const word = /\b(AUTO_START|DEMAND_START|DISABLED|BOOT_START|SYSTEM_START)\b/i.exec(source);
  return word ? word[1].toLowerCase() : 'unknown';
}

function createSystemService({
  platform = process.platform,
  serviceName = process.env.MEDCORE_SERVICE_NAME || 'MedCoreService',
  taskName = process.env.MEDCORE_TASK_NAME || 'MedCoreServer',
  execFileImpl = execFile,
  spawnImpl = spawn,
  env = process.env,
  timeoutMs = 8000,
  logger = null
} = {}) {
  const log = (level, event, meta) => {
    if (logger && typeof logger.log === 'function') logger.log(level, event, meta);
  };
  const validName = SERVICE_NAME_RE.test(serviceName) ? serviceName : 'MedCoreService';
  const supported = platform === 'win32';
  const supervised = String(env.MEDCORE_RESTART_SUPERVISED || '') === '1';

  // Detached restart helper: survives the service stopping this process.
  //
  // The old implementation used a fixed "ping -n 8" delay between sc stop and
  // sc start. sc returns as soon as the stop request is accepted, so the start
  // could run while the service was still STOP_PENDING (error 1056 "already
  // running") and the clinic was left with a stopped server. The helper now
  // waits for the SCM to report Stopped before starting, with a bounded
  // deadline, and it never starts the service if the stop itself failed.
  function restartDetached() {
    const script = [
      "$ErrorActionPreference = 'SilentlyContinue'",
      `$name = '${validName}'`,
      '$svc = Get-Service -Name $name',
      'if ($null -eq $svc) { exit 2 }',
      "if ($svc.Status -ne 'Stopped') { Stop-Service -Name $name -Force }",
      '$deadline = (Get-Date).AddSeconds(60)',
      'while ((Get-Service -Name $name).Status -ne \'Stopped\' -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 500 }',
      'if ((Get-Service -Name $name).Status -ne \'Stopped\') { exit 3 }',
      'Start-Service -Name $name',
      'exit 0'
    ].join('; ');
    return new Promise((resolve) => {
      try {
        const child = spawnImpl('powershell.exe', [
          '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden',
          '-Command', script
        ], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true
        });
        if (child && typeof child.unref === 'function') child.unref();
        resolve({ ok: true, output: 'تم جدولة إعادة تشغيل الخدمة في الخلفية (انتظار توقف الخدمة ثم تشغيلها).' });
      } catch (err) {
        resolve({ ok: false, output: err.message });
      }
    });
  }

  function exec(args) {
    return new Promise((resolve) => {
      execFileImpl(args[0], args.slice(1), { timeout: timeoutMs, windowsHide: true }, (error, stdout, stderr) => {
        resolve({
          ok: !error,
          code: error && typeof error.code === 'number' ? error.code : (error ? 1 : 0),
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
          message: error ? String(error.message || error) : ''
        });
      });
    });
  }

  async function powershell(command) {
    return exec(['powershell.exe', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command]);
  }

  async function queryServiceState() {
    if (!supported) return { exists: false, state: 'unsupported', source: 'none' };
    const ps = await powershell(`try { $s = Get-Service -Name '${validName}' -ErrorAction Stop; Write-Output $s.Status } catch { exit 3 }`);
    if (ps.ok) {
      const state = parsePowerShellState(ps.stdout);
      if (state !== 'unknown') return { exists: true, state, source: 'powershell' };
    }
    const sc = await exec(['sc.exe', 'query', validName]);
    const state = parseScQueryState(`${sc.stdout}\n${sc.stderr}`);
    return {
      exists: state !== 'unknown' && !/does not exist|1060|لا يمكن/i.test(`${sc.stdout}${sc.stderr}`),
      state: sc.ok ? state : (state === 'unknown' ? 'not_found' : state),
      source: 'sc'
    };
  }

  async function queryStartType() {
    if (!supported) return 'unknown';
    const ps = await powershell(`try { (Get-Service -Name '${validName}' -ErrorAction Stop).StartType } catch { exit 3 }`);
    if (ps.ok) {
      const value = ps.stdout.trim().toLowerCase();
      if (['automatic', 'manual', 'disabled', 'boot', 'system'].includes(value)) return value;
    }
    const sc = await exec(['sc.exe', 'qc', validName]);
    return parseScStartType(sc.stdout);
  }

  async function queryScheduledTask() {
    if (!supported) return { exists: false, status: 'unsupported' };
    const ps = await powershell(`try { $t = Get-ScheduledTask -TaskName '${taskName}' -ErrorAction Stop; Write-Output $t.State } catch { exit 3 }`);
    if (ps.ok) {
      const value = ps.stdout.trim();
      if (value) return { exists: true, status: value.toLowerCase() };
    }
    const schtasks = await exec(['schtasks.exe', '/Query', '/TN', taskName, '/FO', 'LIST']);
    return { exists: schtasks.ok, status: schtasks.ok ? 'ready' : 'not_found' };
  }

  async function status() {
    if (!supported) {
      return {
        supported: false,
        platform,
        service: { name: validName, exists: false, state: 'unsupported', start_type: 'unknown' },
        scheduled_task: { name: taskName, exists: false, status: 'unsupported' },
        autostart: { configured: false, mode: 'unsupported' },
        can_control: false,
        supervised,
        detail: 'التحكم التلقائي في الخدمة متاح على خادم Windows فقط. على هذا النظام شغّل الخادم عبر مدير الخدمات أو systemd.'
      };
    }
    const [state, startType, task] = await Promise.all([queryServiceState(), queryStartType(), queryScheduledTask()]);
    const serviceAutostart = state.exists && ['automatic', 'boot', 'system'].includes(startType);
    const mode = serviceAutostart ? 'service' : (task.exists ? 'scheduled-task' : 'none');
    return {
      supported: true,
      platform,
      service: { name: validName, exists: state.exists, state: state.state, start_type: startType, autostart: serviceAutostart, source: state.source },
      scheduled_task: { name: task.name, exists: task.exists, status: task.status },
      autostart: {
        configured: mode !== 'none',
        mode,
        detail: mode === 'service'
          ? 'خدمة MedCoreService مضبوطة على التشغيل التلقائي مع بدء Windows (قبل تسجيل دخول أي مستخدم).'
          : mode === 'scheduled-task'
            ? `المهمة المجدولة ${taskName} تضبط التشغيل التلقائي عند بدء Windows.`
            : 'لم يتم العثور على خدمة أو مهمة تشغيل تلقائي. ثبّت الخدمة أو استخدم سكربت التشغيل التلقائي المرفق.'
      },
      can_control: true,
      supervised,
      detail: ''
    };
  }

  async function control(action) {
    if (!supported) {
      const error = new Error('التحكم في الخدمة متاح على خادم Windows فقط. استخدم مدير الخدمات في نظام التشغيل.');
      error.status = 501;
      throw error;
    }
    if (!['start', 'stop', 'restart'].includes(action)) {
      const error = new Error('إجراء غير معروف.');
      error.status = 400;
      throw error;
    }
    const before = await queryServiceState();
    const run = async (verb) => exec(['sc.exe', verb, validName]);
    log('info', `service.${action}.requested`, { service: validName, state: before.state });
    if (action === 'start') {
      const result = await run('start');
      return { action, ok: result.ok, output: `${result.stdout}${result.stderr}`.trim(), state: await queryServiceState() };
    }
    if (action === 'stop') {
      const result = before.state === 'stopped' ? { ok: true, stdout: '', stderr: '' } : await run('stop');
      return { action, ok: result.ok, output: `${result.stdout}${result.stderr}`.trim(), state: await queryServiceState() };
    }
    // restart: `sc stop` kills the service child, which is this very process
    // when the server runs under MedCoreService. Stopping and starting from the
    // same process would therefore never reach `sc start`, so the whole sequence
    // runs in a detached shell that survives this process.
    const result = await restartDetached();
    return { action, ok: result.ok, restarting: result.ok, output: result.output, queued: true };
  }

  return { status, control, supported, serviceName: validName, supervised, _internal: { exec, queryServiceState } };
}

module.exports = {
  createSystemService,
  parseScQueryState,
  parseScStartType,
  parsePowerShellState,
  STATE_BY_CODE
};
