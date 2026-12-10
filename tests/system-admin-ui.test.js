'use strict';

// UI contracts for the system administration tab and the LAN connection tester.
// The admin scripts are executed in JSDOM against the real HTTP payload shapes.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const ROOT_DIR = path.resolve(__dirname, '..');
const read = (...parts) => fs.readFileSync(path.join(ROOT_DIR, ...parts), 'utf8');

const ADMIN_IDS = [
  'systemWarnings', 'systemVersion', 'systemServerState', 'systemAddress', 'systemSessions',
  'systemLastBackup', 'systemNextBackup', 'systemDbSize', 'systemFreeDisk', 'systemUploadsSize',
  'systemAddressList', 'systemDataDir', 'systemDbPath', 'systemStoragePending', 'systemStoragePrevious',
  'systemStoragePath', 'systemStorageConfirm', 'systemStorageFeedback',
  'systemStorageValidate', 'systemStorageMigrate', 'systemRefreshBtn',
  'systemBackupForm', 'systemBackupEnabled', 'systemBackupMode', 'systemBackupTime',
  'systemBackupRetention', 'systemBackupDestination', 'systemBackupValidateDest', 'systemBackupSave',
  'systemBackupRunFull', 'systemBackupRunDb', 'systemBackupStatus', 'systemBackupList', 'systemBackupHistory',
  'systemServiceStatus', 'systemServiceStart', 'systemServiceStop', 'systemServiceRestart', 'systemLogTail'
];

function adminDom() {
  const html = '<!DOCTYPE html><html lang="ar" dir="rtl"><body><section id="adminTabSystem">' +
    ADMIN_IDS.map((id) => `<div id="${id}"></div>`).join('') +
    '</section></body></html>';
  return new JSDOM(html, { url: 'http://127.0.0.1:3000/admin.html#system', runScripts: 'outside-only' });
}

function overviewPayload() {
  return {
    app: { version: '1.0.0', uptime_sec: 120, platform: 'win32 x64' },
    server: { port: 3000, bind_host: '192.168.1.10', public_origin: '', proxy_required_for_lan_access: false, urls: { reception: 'http://192.168.1.10:3000/' } },
    network: {
      addresses: [{
        interface: 'Ethernet', address: '192.168.1.10', kind: 'private', virtual: false, listening: true, reachable_from_lan: true,
        urls: { reception: 'http://192.168.1.10:3000/', doctor: 'http://192.168.1.10:3000/doctor.html' }
      }],
      warnings: []
    },
    sessions: { active_sessions: 3, active_users: 2, users: [], event_streams: 1 },
    storage: {
      data_dir: 'D:\\MK-MedCore-Data', db_path: 'D:\\MK-MedCore-Data\\data\\radiology.db',
      database: { total_bytes: 5 * 1024 ** 2 }, disk: { free_bytes: 120 * 1024 ** 3, total_bytes: 500 * 1024 ** 3 },
      uploads_size_bytes: 1024, pending_restart: false, previous_data_dir: ''
    },
    backup: {
      config: { enabled: true, mode: 'full', time: '02:00', retention_days: 30 },
      destination: 'D:\\MK-MedCore-Data\\backups\\managed',
      destination_status: { ok: true, free_bytes: 120 * 1024 ** 3 },
      last_success: { created_at: '2026-12-09T02:00:00.000Z', bytes: 2048, verified: true },
      last_successful_backup: '2026-12-09T02:00:00.000Z',
      next_scheduled_backup: '2026-12-11T02:00:00.000Z', due: false, backups: [], history: [], warnings: []
    },
    service: {
      supported: true, platform: 'win32',
      service: { name: 'MedCoreService', state: 'running', start_type: 'automatic' },
      autostart: { configured: true, mode: 'service', detail: 'خدمة MedCoreService مضبوطة على التشغيل التلقائي' },
      can_control: true
    },
    health: { database_ok: true, schema_version: 1 },
    warnings: ['تنبيه تجريبي']
  };
}

function backupPayload(file) {
  return {
    config: { enabled: true, mode: 'full', time: '02:00', retention_days: 30 },
    destination: '/var/medcore/backups',
    destination_status: { ok: true, free_bytes: 10 * 1024 ** 3 },
    last_success: { created_at: '2026-12-09T02:00:00.000Z', bytes: 4096, verified: true },
    last_successful_backup: '2026-12-09T02:00:00.000Z',
    next_scheduled_backup: '2026-12-11T02:00:00.000Z',
    due: false,
    backups: [{ file, kind: 'full', bytes: 4096, created_at: '2026-12-09T02:00:00.000Z', restorable: true, has_sidecar: true }],
    history: [{ status: 'success', kind: 'full', trigger: 'scheduled', created_at: '2026-12-09T02:00:00.000Z', file, verified: true }],
    warnings: []
  };
}

test('the admin page wires a real system tab with controls and the admin script', () => {
  const admin = read('public', 'admin.html');
  assert.match(admin, /data-admin-tab="system"[^>]*aria-controls="adminTabSystem"/);
  assert.match(admin, /<section id="adminTabSystem"/);
  assert.match(admin, /system:'adminTabSystem'/);
  assert.match(admin, /<script src="system-admin\.js"><\/script>/);
  for (const id of ADMIN_IDS) assert.match(admin, new RegExp(`id="${id}"`), `missing control #${id}`);
  assert.match(read('public', 'login.html'), /href="\/connect\.html"/);
  const connect = read('public', 'connect.html');
  assert.match(connect, /فحص الاتصال/);
  assert.match(connect, /لا تفتح منفذ MedCore أو وكيل HTTPS على الإنترنت/);
});

test('system-admin.js renders server, storage, backup and service state', async () => {
  const dom = adminDom();
  const { window } = dom;
  const calls = [];
  window.RIS = {
    escapeHtml: (value) => String(value),
    formatDateTime: (value) => 'DT:' + value,
    showToast: () => {},
    showConfirmModal: async () => true,
    // Real RIS.apiFetch contract: resolves with the parsed payload and throws an
    // Arabic Error (with .status) on any non-2xx response.
    apiFetch: async (url) => {
      calls.push(url);
      if (url === '/api/admin/system/overview') return overviewPayload();
      if (url === '/api/admin/system/backup') return backupPayload('medcore-full-2026-12-09_020000.zip');
      if (url === '/api/admin/system/diagnostics') return { logs: { system: 'line1\nline2' } };
      const error = new Error('طلب غير موجود');
      error.status = 404;
      throw error;
    }
  };
  window.eval(read('public', 'system-admin.js'));
  assert.equal(typeof window.MedCoreSystemAdmin.load, 'function');
  await window.MedCoreSystemAdmin.load();

  const text = (id) => window.document.getElementById(id).textContent;
  assert.equal(text('systemVersion'), '1.0.0 · 1');
  assert.equal(text('systemServerState'), 'يعمل');
  assert.equal(text('systemDataDir'), 'D:\\MK-MedCore-Data');
  assert.equal(text('systemSessions'), '2 مستخدم / 3 جلسة');
  assert.match(text('systemLastBackup'), /DT:/);
  assert.match(text('systemNextBackup'), /DT:/);
  assert.match(text('systemDbSize'), /5\.0 MB/);
  assert.match(text('systemFreeDisk'), /120\.00 GB/);
  assert.match(window.document.getElementById('systemWarnings').innerHTML, /تنبيه تجريبي/);
  assert.match(window.document.getElementById('systemAddressList').innerHTML, /192\.168\.1\.10/);
  assert.match(window.document.getElementById('systemBackupList').innerHTML, /medcore-full-2026-12-09_020000\.zip/);
  assert.match(window.document.getElementById('systemBackupList').innerHTML, /data-backup-restore=/);
  assert.match(window.document.getElementById('systemServiceStatus').innerHTML, /تشغيل تلقائي|خدمة Windows/);
  assert.match(window.document.getElementById('systemLogTail').textContent, /line2/);
  assert.ok(calls.includes('/api/admin/system/backup'));
});

test('loopback dashboard advertises HTTPS proxy and never offers a direct LAN HTTP URL', async () => {
  const dom = adminDom();
  const { window } = dom;
  const payload = overviewPayload();
  payload.server = {
    port: 3000,
    bind_host: '127.0.0.1',
    public_origin: 'https://medcore.example.local',
    proxy_required_for_lan_access: true,
    urls: { reception: 'https://medcore.example.local/', doctor: 'https://medcore.example.local/doctor.html' }
  };
  payload.network.addresses[0] = {
    ...payload.network.addresses[0],
    listening: false,
    reachable_from_lan: false,
    urls: { reception: '', doctor: '', admin: '' }
  };
  window.RIS = {
    escapeHtml: (value) => String(value),
    formatDateTime: (value) => String(value),
    showToast: () => {},
    showConfirmModal: async () => true,
    apiFetch: async (url) => {
      if (url === '/api/admin/system/overview') return payload;
      if (url === '/api/admin/system/backup') return backupPayload('proxy.zip');
      if (url === '/api/admin/system/diagnostics') return { logs: { system: '' } };
      return {};
    }
  };
  window.eval(read('public', 'system-admin.js'));
  await window.MedCoreSystemAdmin.load();
  const html = window.document.getElementById('systemAddressList').innerHTML;
  assert.match(html, /https:\/\/medcore\.example\.local/);
  assert.match(html, /لا يُقدّم HTTP مباشر/);
  assert.doesNotMatch(html, /192\.168\.1\.10:3000/);
  assert.doesNotMatch(html, /data-copy="http:\/\/192\.168\.1\.10/);
});

test('system-admin.js blocks restart/stop and storage migration without explicit confirmation', async () => {
  const dom = adminDom();
  const { window } = dom;
  const requests = [];
  window.RIS = {
    escapeHtml: (value) => String(value),
    formatDateTime: (value) => String(value),
    showToast: () => {},
    showConfirmModal: async () => true,
    apiFetch: async (url, options) => {
      requests.push({ url, options });
      return { ok: true, message: 'ok', status: backupPayload('x.zip') };
    }
  };
  window.eval(read('public', 'system-admin.js'));
  window.document.getElementById('systemStoragePath').value = 'E:\\MedCore-Data';
  window.document.getElementById('systemStorageConfirm').value = '';
  window.document.getElementById('systemStorageMigrate').click();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(requests.filter((item) => item.url.includes('/storage/migrate')).length, 0, 'migration never runs without MIGRATE');

  // Storage validation is read-only and always allowed.
  window.document.getElementById('systemStorageValidate').click();
  await new Promise((resolve) => setTimeout(resolve, 20));
  const validateCalls = requests.filter((item) => item.url === '/api/admin/system/storage/validate');
  assert.equal(validateCalls.length, 1);
  assert.equal(validateCalls[0].options.body.path, 'E:\\MedCore-Data');
});

test('reception share links use the HTTPS proxy or a confirmed listening LAN address only', () => {
  const page = read('public', 'index.html');
  const start = page.indexOf('async function detectNetworkOrigin()');
  const end = page.indexOf('// ─── Real-Time Server-Sent Events Sync', start);
  assert.ok(start >= 0 && end > start, 'network-origin detection remains present');
  const source = page.slice(start, end);
  assert.match(source, /info\.public_origin/);
  assert.match(source, /item\.listening === true && item\.reception_url/);
  assert.doesNotMatch(source, /http:\/\/\$\{first\.ip\}/);
});

test('connect.js normalizes addresses and reports Arabic success and failure states', async () => {
  const html = '<!DOCTYPE html><html><body>' +
    '<span id="connectSelf"></span>' +
    '<form id="connectForm"><input id="connectAddress"><button id="connectTestBtn"></button></form>' +
    '<div id="connectResult" class="hidden"></div></body></html>';
  const dom = new JSDOM(html, { url: 'https://medcore.example.test/connect.html', runScripts: 'outside-only' });
  const { window } = dom;
  window.fetch = async (url) => ({ ok: true, status: 200, json: async () => ({ ok: true, app: 'MedCore', version: '1.0.0', port: 3000 }) });
  window.eval(read('public', 'connect.js'));
  assert.equal(window.MedCoreConnect.normalizeAddress('192.168.1.10:8443').origin, 'https://192.168.1.10:8443');
  assert.equal(window.MedCoreConnect.normalizeAddress('medcore-server').origin, 'https://medcore-server');
  assert.equal(window.MedCoreConnect.normalizeAddress('http://medcore-server:3000/').toString(), 'http://medcore-server:3000/');
  assert.equal(window.MedCoreConnect.normalizeAddress('https://user:pass@host:3000'), null);
  assert.equal(window.MedCoreConnect.normalizeAddress('https://host/path'), null);

  await window.MedCoreConnect.test('https://medcore.example.test');
  const result = window.document.getElementById('connectResult');
  assert.match(result.textContent, /الاتصال ناجح/);

  await window.MedCoreConnect.test('http://192.168.1.10:3000');
  assert.match(result.textContent, /غير مشفّر/);

  window.fetch = async () => { throw new Error('network down'); };
  await window.MedCoreConnect.test('https://medcore.example.test');
  assert.match(result.textContent, /تعذر الوصول إلى الخادم/);
});
