/* ============================================================================
 * MedCore — LAN connectivity tester (/connect.html)
 * Public page: verifies that this workstation can reach a MedCore server by
 * calling the database-free /api/ping endpoint and shows Arabic recovery steps.
 * ============================================================================ */
(function () {
  'use strict';

  const DEFAULT_PORT = window.location.port || '3000';
  const TIMEOUT_MS = 6000;

  function el(id) { return document.getElementById(id); }

  function normalizeAddress(raw) {
    let value = String(raw || '').trim();
    if (!value) return null;
    value = value.replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(value)) value = 'http://' + value;
    if (!/^https?:\/\/[^/]+:\d+/i.test(value)) {
      const match = /^(https?:\/\/)([^/:]+)(:\d+)?(\/.*)?$/i.exec(value);
      if (match && !match[3]) value = match[1] + match[2] + ':' + DEFAULT_PORT + (match[4] || '');
    }
    try {
      const url = new URL(value);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
      return url;
    } catch (_) {
      return null;
    }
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
      show('error', 'العنوان غير صالح.', 'اكتب عنواناً مثل 192.168.1.10:3000');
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
      show('success', 'الاتصال ناجح بخادم MedCore (إصدار ' + (data.version || 'غير معروف') + ').', 'يمكنك فتح ' + url.origin + '/ وتسجيل الدخول.');
    } catch (err) {
      clearTimeout(timer);
      const aborted = err && err.name === 'AbortError';
      show('error',
        aborted ? 'انتهت مهلة الاتصال دون رد من الخادم.' : 'تعذر الوصول إلى الخادم من هذا الجهاز.',
        'راجع الخطوات أدناه: تأكد أن الخادم يعمل، وأن الجهاز على نفس شبكة المركز، وأن جدار الحماية يسمح بالمنفذ على الشبكة المحلية فقط.');
    } finally {
      if (button) { button.disabled = false; button.textContent = 'فحص الاتصال'; }
    }
  }

  function init() {
    const self = el('connectSelf');
    if (self) self.textContent = window.location.origin;
    const input = el('connectAddress');
    if (input) input.value = window.location.host;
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
