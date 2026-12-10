/* ============================================================================
 * MedCore — connectivity tester (/connect.html)
 * Public page: verifies a MedCore server through the database-free /api/ping
 * endpoint and shows Arabic recovery steps. HTTPS is the default; explicit HTTP
 * is supported only for the site's signed private-LAN risk exception.
 * ============================================================================ */
(function () {
  'use strict';

  const DEFAULT_HTTP_PORT = '3000';
  const DEFAULT_PROTOCOL = window.location.protocol === 'https:' ? 'https:' : 'http:';
  const TIMEOUT_MS = 6000;

  function el(id) { return document.getElementById(id); }

  function normalizeAddress(raw) {
    let value = String(raw || '').trim();
    if (!value) return null;
    value = value.replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(value)) value = DEFAULT_PROTOCOL + '//' + value;
    try {
      const url = new URL(value);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
          (url.pathname !== '/' && url.pathname !== '') || url.search || url.hash) return null;
      // MedCore's loopback HTTP backend defaults to port 3000. For HTTPS, the
      // browser's standards-compliant port 443 default is used.
      if (url.protocol === 'http:' && !url.port) url.port = DEFAULT_HTTP_PORT;
      return url;
    } catch (_) {
      return null;
    }
  }

  function isLoopback(hostname) {
    const host = String(hostname || '').toLowerCase();
    return host === 'localhost' || host === '::1' || /^127\./.test(host);
  }

  function show(kind, message, details) {
    const box = el('connectResult');
    if (!box) return;
    const styles = {
      success: 'border-emerald-300 bg-emerald-50 text-emerald-900',
      error: 'border-rose-300 bg-rose-50 text-rose-900',
      pending: 'border-slate-300 bg-slate-50 text-slate-800'
    };
    box.className = 'rounded-xl border px-4 py-3 text-xs font-bold leading-relaxed ' + (styles[kind] || styles.pending);
    box.textContent = message + (details ? ' — ' + details : '');
    box.classList.remove('hidden');
  }

  async function test(address) {
    const url = normalizeAddress(address);
    if (!url) {
      show('error', 'العنوان غير صالح.', 'اكتب عنوان HTTPS مثل https://medcore.example.local؛ لا تضف مساراً أو بيانات دخول.');
      return;
    }
    const button = el('connectTestBtn');
    if (button) { button.disabled = true; button.textContent = 'جارٍ الفحص…'; }
    show('pending', 'جارٍ الاتصال بـ ' + url.origin + ' …');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const response = await fetch(url.origin + '/api/ping', {
        method: 'GET',
        cache: 'no-store',
        mode: 'cors',
        credentials: 'omit',
        signal: controller.signal
      });
      clearTimeout(timer);
      if (!response.ok) {
        show('error', 'وصل الطلب إلى خادم لكنه رد بخطأ (' + response.status + ').', 'تأكد من أن العنوان يخص خادم MedCore وليس خدمة أخرى.');
        return;
      }
      const data = await response.json().catch(() => null);
      if (!data || !data.ok || data.app !== 'MedCore') {
        show('error', 'الخدمة على هذا العنوان ليست خادم MedCore.', 'تحقق من عنوان الخادم أو المنفذ.');
        return;
      }
      const insecureLan = url.protocol === 'http:' && !isLoopback(url.hostname);
      show('success', 'الاتصال ناجح بخادم MedCore (إصدار ' + (data.version || 'غير معروف') + ').',
        insecureLan
          ? 'تحذير: هذا اتصال LAN غير مشفّر؛ لا تستخدمه إلا بعد قبول مخاطر الموقع الموقّع. انقل التشغيل إلى HTTPS في أقرب وقت.'
          : 'يمكنك فتح ' + url.origin + '/ وتسجيل الدخول.');
    } catch (err) {
      clearTimeout(timer);
      const aborted = err && err.name === 'AbortError';
      show('error',
        aborted ? 'انتهت مهلة الاتصال دون رد من الخادم.' : 'تعذر الوصول إلى الخادم من هذا الجهاز.',
        'تحقق من تشغيل الخدمة، واسم DNS وشهادة TLS الموثوقة، وإتاحة منفذ وكيل HTTPS لشبكة المركز فقط. لا تفتح TCP 3000 للمحطات.');
    } finally {
      if (button) { button.disabled = false; button.textContent = 'فحص الاتصال'; }
    }
  }

  function init() {
    const self = el('connectSelf');
    if (self) self.textContent = window.location.origin;
    const input = el('connectAddress');
    if (input) input.value = window.location.origin;
    const form = el('connectForm');
    if (form) {
      form.addEventListener('submit', (event) => {
        event.preventDefault();
        test(input ? input.value : '');
      });
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

  window.MedCoreConnect = { test: test, normalizeAddress: normalizeAddress };
})();
