'use strict';

// Administrator-facing controls for the MedCore Windows service
// (auto-start, crash recovery, Start/Stop/Restart/Status). Everything is
// guarded: only the built-in `sc.exe` control manager is used, only on win32,
// with hard timeouts. On other platforms the module reports
// { supported: false } and every action fails with a clear Arabic error —
// nothing is ever faked.

const { execFile } = require('child_process');

const SERVICE_NAME = 'MedCoreService';
const ACTION_TIMEOUT_MS = 30000;

function isSupportedPlatform(platform = process.platform) {
  return platform === 'win32';
}

function runSc(args, timeoutMs = ACTION_TIMEOUT_MS) {
  return new Promise((resolve) => {
    execFile('sc.exe', args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 64 * 1024 }, (err, stdout, stderr) => {
      resolve({ err, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

// sc.exe prints English state names (RUNNING/STOPPED/...); parse defensively.
function parseQueryState(output) {
  const match = /STATE\s*:\s*\d+\s+([A-Z_]+)/.exec(output);
  if (!match) return null;
  const state = match[1];
  if (state === 'RUNNING') return 'running';
  if (state === 'STOPPED') return 'stopped';
  if (state === 'START_PENDING' || state === 'STOP_PENDING' || state === 'CONTINUE_PENDING' || state === 'PAUSE_PENDING') {
    return 'pending';
  }
  if (state === 'PAUSED') return 'paused';
  return state.toLowerCase();
}

async function getStatus(platform = process.platform) {
  if (!isSupportedPlatform(platform)) {
    return {
      supported: false,
      platform,
      service_name: SERVICE_NAME,
      installed: false,
      state: 'unsupported',
      message: 'أتمتة خدمة الويندوز متاحة فقط على نظام ويندوز؛ على هذا النظام يُشغَّل الخادم عبر مدير الخدمات المعتاد (systemd/mosquitto أو الوسيط المفضّل).'
    };
  }
  const { err, stdout } = await runSc(['query', SERVICE_NAME]);
  if (err && /1060/.test(`${stdout}${err.message}`)) {
    return {
      supported: true,
      platform,
      service_name: SERVICE_NAME,
      installed: false,
      state: 'not_installed',
      message: 'خدمة MedCoreService غير مثبتة على هذا الجهاز. ثبّت الحزمة الرسمية MK-MedCore-Server-Setup.exe لإنشاء الخدمة التلقائية.'
    };
  }
  const state = parseQueryState(stdout);
  if (!state) {
    return {
      supported: true,
      platform,
      service_name: SERVICE_NAME,
      installed: Boolean(!err),
      state: 'unknown',
      message: 'تعذر قراءة حالة خدمة MedCoreService من مدير خدمات ويندوز.',
      detail: (stdout || '').slice(0, 300)
    };
  }
  return {
    supported: true,
    platform,
    service_name: SERVICE_NAME,
    installed: true,
    state,
    message: state === 'running'
      ? 'خدمة الخادم المركز MedCoreService تعمل الآن.'
      : `حالة خدمة MedCoreService: ${state}.`
  };
}

async function control(action, platform = process.platform) {
  if (!['start', 'stop', 'restart'].includes(action)) {
    const error = new Error('إجراء خدمة غير معروف؛ المسموح: start أو stop أو restart.');
    error.status = 400;
    error.code = 'INVALID_SERVICE_ACTION';
    throw error;
  }
  if (!isSupportedPlatform(platform)) {
    const error = new Error(
      'أتمتة خدمة الويندوز (تشغيل/إيقاف/إعادة التشغيل) متاحة فقط على ويندوز. ' +
      'على هذا النظام أعد تشغيل الخادم عبر مدير الخدمات المثبت لديك.'
    );
    error.status = 501;
    error.code = 'UNSUPPORTED_PLATFORM';
    throw error;
  }

  const before = await getStatus(platform);
  if (!before.installed) {
    const error = new Error(
      'خدمة MedCoreService غير مثبتة؛ ثبّت MK-MedCore-Server-Setup.exe أولاً لتفعيل التشغيل التلقائي.'
    );
    error.status = 409;
    error.code = 'SERVICE_NOT_INSTALLED';
    throw error;
  }

  if (action === 'start' || action === 'restart') {
    if (action === 'restart' && before.state === 'running') {
      const stopResult = await runSc(['stop', SERVICE_NAME]);
      if (stopResult.err && !/1062|1060/.test(`${stopResult.stdout}${stopResult.err.message}`)) {
        const error = new Error('تعذر إيقاف خدمة MedCoreService؛ أعد المحاولة أو أعد تشغيل الجهاز.');
        error.status = 500;
        error.code = 'SERVICE_STOP_FAILED';
        throw error;
      }
      // Give SCM a moment to report STOPPED before restarting.
      for (let i = 0; i < 20; i++) {
        const mid = await getStatus(platform);
        if (mid.state === 'stopped') break;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
    if (action === 'start') {
      const current = await getStatus(platform);
      if (current.state === 'running') {
        return { action, changed: false, status: await getStatus(platform), message: 'خدمة الخادم تعمل بالفعل؛ لم يتم تنفيذ إجراء إضافي.' };
      }
    }
    const startResult = await runSc(['start', SERVICE_NAME], ACTION_TIMEOUT_MS + 15000);
    if (startResult.err && !/1056/.test(`${startResult.stdout}${startResult.err.message}`)) {
      const error = new Error('تعذر تشغيل خدمة MedCoreService من مدير خدمات ويندوز. راجع سجلات النظام (Event Viewer) أو أعد تشغيل الجهاز.');
      error.status = 500;
      error.code = 'SERVICE_START_FAILED';
      throw error;
    }
  } else if (action === 'stop') {
    const stopResult = await runSc(['stop', SERVICE_NAME]);
    if (stopResult.err && !/1062|1060/.test(`${stopResult.stdout}${stopResult.err.message}`)) {
      const error = new Error('تعذر إيقاف خدمة MedCoreService؛ أعد المحاولة.');
      error.status = 500;
      error.code = 'SERVICE_STOP_FAILED';
      throw error;
    }
  }

  // Wait briefly for the requested state to settle so the response is honest.
  let final = await getStatus(platform);
  for (let i = 0; i < 20 && final.state === 'pending'; i++) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    final = await getStatus(platform);
  }

  const messages = {
    start: 'تم إرسال أمر تشغيل خدمة الخادم المركز MedCoreService.',
    stop: 'تم إرسال أمر إيقاف خدمة الخادم المركز MedCoreService. لن يصل إليه أحد على الشبكة حتى إعادة تشغيلها.',
    restart: 'تمت إعادة تشغيل خدمة الخادم المركز MedCoreService.'
  };
  return { action, changed: true, status: final, message: messages[action] };
}

module.exports = { SERVICE_NAME, isSupportedPlatform, getStatus, control };
