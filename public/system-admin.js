/* ============================================================================
 * MedCore — System Administration (server, storage, backup, Windows service)
 * Loaded by admin.html. Every request is admin-only on the server; this module
 * only renders state and sends explicitly confirmed actions.
 * ============================================================================ */
(function () {
  'use strict';

  const state = {
    overview: null,
    backup: null,
    loading: false,
    busy: '',
    serviceStatus: null
  };

  function ris() { return window.RIS && typeof window.RIS === 'object' ? window.RIS : null; }
  function el(id) { return document.getElementById(id); }

  function toast(message, type) {
    const api = ris();
    if (api && typeof api.showToast === 'function') api.showToast(message, type || 'success', 7000);
  }

  function escapeHtml(value) {
    const api = ris();
    if (api && typeof api.escapeHtml === 'function') return api.escapeHtml(value);
    return String(value === undefined || value === null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function bytes(value) {
    const n = Number(value) || 0;
    if (n <= 0) return '0 B';
    if (n < 1024) return n + ' B';
    if (n < 1024 ** 2) return (n / 1024).toFixed(1) + ' KB';
    if (n < 1024 ** 3) return (n / 1024 ** 2).toFixed(1) + ' MB';
    return (n / 1024 ** 3).toFixed(2) + ' GB';
  }

  function dateTime(value) {
    if (!value) return '—';
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) return String(value);
    const api = ris();
    if (api && typeof api.formatDateTime === 'function') return api.formatDateTime(parsed.toISOString());
    return parsed.toLocaleString('ar-EG');
  }

  // RIS.apiFetch already parses JSON, attaches X-CSRF-Token and throws an Arabic
  // Error (with `.status`) for any non-2xx response, so its payload is returned
  // as-is. Never treat it as a Response object.
  async function request(url, options) {
    const api = ris();
    if (!api || typeof api.apiFetch !== 'function') throw new Error('لم يتم تحميل واجهة النظام بعد. أعد تحميل الصفحة.');
    return api.apiFetch(url, options || {});
  }

  function setText(id, value) {
    const node = el(id);
    if (node) node.textContent = value === undefined || value === null || value === '' ? '—' : String(value);
  }

  function setButtonBusy(button, busy, label) {
    if (!button) return;
    if (busy) {
      button.dataset.originalLabel = button.dataset.originalLabel || button.textContent;
      button.disabled = true;
      button.textContent = label || 'جارٍ التنفيذ…';
    } else {
      button.disabled = false;
      if (button.dataset.originalLabel) {
        button.textContent = button.dataset.originalLabel;
        delete button.dataset.originalLabel;
      }
    }
  }

  function refreshWarnings() {
    const overviewWarnings = state.overview && Array.isArray(state.overview.warnings) ? state.overview.warnings : [];
    const backupWarnings = state.backup && Array.isArray(state.backup.warnings) ? state.backup.warnings : [];
    renderWarnings([...overviewWarnings, ...backupWarnings]);
  }

  function renderWarnings(warnings) {
    const box = el('systemWarnings');
    if (!box) return;
    const list = Array.isArray(warnings) ? warnings.filter(Boolean) : [];
    box.innerHTML = list.map((warning) => (
      '<div class="rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-xs font-semibold text-amber-900 leading-relaxed">' +
      escapeHtml(warning) + '</div>'
    )).join('');
    box.classList.toggle('hidden', list.length === 0);
  }

  function renderAddresses(overview) {
    const box = el('systemAddressList');
    if (!box) return;
    const addresses = overview && overview.network && Array.isArray(overview.network.addresses) ? overview.network.addresses : [];
    const server = overview && overview.server ? overview.server : {};
    const proxyNote = server.public_origin
      ? '<p class="text-xs font-semibold text-emerald-800">رابط HTTPS للمحطات: <span dir="ltr">' + escapeHtml(server.public_origin) + '</span></p>'
      : (server.proxy_required_for_lan_access
        ? '<p class="text-xs font-semibold text-amber-800">الخادم يستمع على localhost فقط. يلزم إعداد وكيل عكسي محلي بشهادة HTTPS قبل توصيل محطات العمل.</p>'
        : '');
    if (!addresses.length) {
      box.innerHTML = proxyNote + '<p class="text-xs text-rose-700 font-semibold">لم يتم العثور على عنوان شبكة محلية. وصّل الخادم بالراوتر أو السويتش وتحقق من إعدادات كارت الشبكة.</p>';
      return;
    }
    box.innerHTML = proxyNote + addresses.map((item) => {
      const direct = item.listening === true || item.reachable_from_lan === true;
      const badge = direct && item.reachable_from_lan
        ? '<span class="text-[11px] font-bold text-emerald-700">HTTP مباشر مفعّل بعد قبول المخاطر</span>'
        : '<span class="text-[11px] font-bold text-amber-700">' + (item.virtual ? 'كارت افتراضي — غير مستمع' : 'لا يُقدّم HTTP مباشر على هذه الواجهة') + '</span>';
      const urls = item.urls || {};
      const links = direct && item.reachable_from_lan
        ? '<div class="flex flex-wrap gap-1.5 pt-1">' +
          '<button type="button" class="text-[11px] font-bold px-2.5 py-1.5 rounded-lg bg-teal-50 text-teal-800 border border-teal-200" data-copy="' + escapeHtml(urls.reception || '') + '">نسخ رابط الريسبشن</button>' +
          '<button type="button" class="text-[11px] font-bold px-2.5 py-1.5 rounded-lg bg-slate-50 text-slate-700 border border-slate-200" data-copy="' + escapeHtml(urls.doctor || '') + '">نسخ رابط الطبيب</button>' +
          '</div>' : '';
      return (
        '<div class="rounded-xl border border-slate-200 bg-white px-3.5 py-3 space-y-1.5">' +
        '<div class="flex flex-wrap items-center justify-between gap-2">' +
        '<div class="font-mono text-sm font-bold text-[#0B1F3A]" dir="ltr">' + escapeHtml(item.address) + (direct ? ':' + escapeHtml(server.port) : '') + '</div>' +
        '<div class="flex items-center gap-2">' + badge + '</div>' +
        '</div>' +
        '<div class="text-[11px] text-slate-500">' + escapeHtml(item.interface) + '</div>' + links +
        '</div>'
      );
    }).join('');
  }

  function renderStorage(overview) {
    const storage = overview.storage || {};
    setText('systemDataDir', storage.data_dir);
    setText('systemDbPath', storage.db_path);
    setText('systemDbSize', bytes(storage.database && storage.database.total_bytes));
    setText('systemUploadsSize', bytes(storage.uploads_size_bytes));
    setText('systemFreeDisk', storage.disk ? bytes(storage.disk.free_bytes) + ' من ' + bytes(storage.disk.total_bytes) : 'غير متاح');
    const pending = el('systemStoragePending');
    if (pending) {
      pending.classList.toggle('hidden', !storage.pending_restart);
      pending.textContent = storage.pending_restart
        ? 'تم تسجيل مسار بيانات جديد: ' + storage.data_dir + '. أعد تشغيل الخادم من زر التشغيل/الإعادة لتفعيله.'
        : '';
    }
    const previous = el('systemStoragePrevious');
    if (previous) {
      previous.classList.toggle('hidden', !storage.previous_data_dir);
      previous.textContent = storage.previous_data_dir ? 'المسار السابق (لم يُحذف): ' + storage.previous_data_dir : '';
    }
    if (storage.config_error && el('systemStorageFeedback')) {
      el('systemStorageFeedback').textContent = storage.config_error;
    }
  }

  function renderService(service) {
    state.serviceStatus = service || {};
    const box = el('systemServiceStatus');
    if (!service || !service.supported) {
      if (box) box.innerHTML = '<p class="text-xs font-semibold text-slate-600 leading-relaxed">' + escapeHtml((service && service.detail) || 'التحكم في الخدمة غير متاح على هذا النظام.') + '</p>';
      ['systemServiceStart', 'systemServiceStop', 'systemServiceRestart'].forEach((id) => {
        const button = el(id);
        if (button) { button.disabled = true; button.title = 'غير متاح على هذا النظام'; }
      });
      return;
    }
    const svc = service.service || {};
    const autostart = service.autostart || {};
    const stateLabels = {
      running: 'تعمل', stopped: 'متوقفة', start_pending: 'جارٍ التشغيل', stop_pending: 'جارٍ الإيقاف',
      paused: 'متوقفة مؤقتاً', not_found: 'غير مثبتة', unknown: 'غير معروف'
    };
    const modeLabels = { service: 'خدمة Windows (تلقائي)', 'scheduled-task': 'مهمة مجدولة', none: 'غير مُهيّأ' };
    if (box) {
      box.innerHTML =
        '<div class="grid grid-cols-1 sm:grid-cols-3 gap-3">' +
        '<div class="rounded-xl border border-slate-200 bg-white px-3.5 py-3"><div class="text-[11px] text-slate-500">خدمة MedCore</div><div class="font-bold text-sm text-[#0B1F3A]">' + escapeHtml(svc.name || '') + '</div><div class="text-[11px] text-slate-600 mt-1">' + escapeHtml(stateLabels[svc.state] || svc.state || '—') + '</div></div>' +
        '<div class="rounded-xl border border-slate-200 bg-white px-3.5 py-3"><div class="text-[11px] text-slate-500">التشغيل التلقائي مع Windows</div><div class="font-bold text-sm ' + (autostart.configured ? 'text-emerald-700' : 'text-rose-700') + '">' + escapeHtml(modeLabels[autostart.mode] || autostart.mode || '—') + '</div><div class="text-[11px] text-slate-600 mt-1">' + escapeHtml(autostart.detail || '') + '</div></div>' +
        '<div class="rounded-xl border border-slate-200 bg-white px-3.5 py-3"><div class="text-[11px] text-slate-500">نوع بدء الخدمة</div><div class="font-bold text-sm text-[#0B1F3A]">' + escapeHtml(svc.start_type || '—') + '</div><div class="text-[11px] text-slate-600 mt-1">يبدأ قبل تسجيل دخول أي مستخدم عند التشغيل التلقائي.</div></div>' +
        '</div>';
    }
  }

  function renderOverview(overview) {
    state.overview = overview;
    setText('systemVersion', overview.app.version + ' · ' + overview.health.schema_version);
    setText('systemServerState', overview.health.database_ok ? 'يعمل' : 'قاعدة البيانات لا تستجيب');
    setText('systemAddress', (overview.server.urls.reception || '').replace(/^https?_?\/?\/?/, '') || 'localhost');
    setText('systemSessions', overview.sessions.active_users + ' مستخدم / ' + overview.sessions.active_sessions + ' جلسة');
    setText('systemLastBackup', overview.backup && overview.backup.last_successful_backup ? dateTime(overview.backup.last_successful_backup) : 'لا يوجد بعد');
    setText('systemNextBackup', overview.backup ? dateTime(overview.backup.next_scheduled_backup) : '—');
    refreshWarnings();
    renderAddresses(overview);
    renderStorage(overview);
    renderService(overview.service);
  }

  function renderBackup(backup) {
    state.backup = backup;
    const box = el('systemBackupStatus');
    if (box) {
      const last = backup.last_success;
      const destination = backup.destination_status || {};
      box.innerHTML =
        '<div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">' +
        '<div class="rounded-xl border border-slate-200 bg-white px-3.5 py-3"><div class="text-[11px] text-slate-500">آخر نسخة ناجحة</div><div class="font-bold text-sm text-[#0B1F3A]">' + escapeHtml(last ? dateTime(last.created_at) : 'لا يوجد بعد') + '</div>' + (last ? '<div class="text-[11px] text-slate-600 mt-1">' + escapeHtml(bytes(last.bytes)) + ' · ' + (last.verified ? 'تم التحقق' : 'بدون تحقق') + '</div>' : '') + '</div>' +
        '<div class="rounded-xl border border-slate-200 bg-white px-3.5 py-3"><div class="text-[11px] text-slate-500">النسخة المجدولة القادمة</div><div class="font-bold text-sm text-[#0B1F3A]">' + escapeHtml(backup.config.enabled ? dateTime(backup.next_scheduled_backup) : 'التجديل معطل') + '</div><div class="text-[11px] ' + (backup.due ? 'text-rose-700 font-bold' : 'text-slate-600') + ' mt-1">' + escapeHtml(backup.due ? 'الموعد حان ولم يُنفَّذ' : 'في الموعد') + '</div></div>' +
        '<div class="rounded-xl border border-slate-200 bg-white px-3.5 py-3"><div class="text-[11px] text-slate-500">وجهة النسخ</div><div class="font-mono text-xs font-bold text-[#0B1F3A] break-all" dir="ltr">' + escapeHtml(backup.destination) + '</div><div class="text-[11px] ' + (destination.ok ? 'text-emerald-700' : 'text-rose-700 font-bold') + ' mt-1">' + escapeHtml(destination.ok ? 'متاحة' : (destination.error || 'غير متاحة')) + '</div></div>' +
        '<div class="rounded-xl border border-slate-200 bg-white px-3.5 py-3"><div class="text-[11px] text-slate-500">المساحة الحرة في الوجهة</div><div class="font-bold text-sm text-[#0B1F3A]">' + escapeHtml(destination.free_bytes === null || destination.free_bytes === undefined ? 'غير متاح' : bytes(destination.free_bytes)) + '</div><div class="text-[11px] text-slate-600 mt-1">سياسة الاحتفاظ: ' + escapeHtml(backup.config.retention_days) + ' يوم</div></div>' +
        '</div>';
    }
    const list = el('systemBackupList');
    if (list) {
      const rows = Array.isArray(backup.backups) ? backup.backups : [];
      if (!rows.length) {
        list.innerHTML = '<p class="text-xs text-slate-500">لا توجد نسخ احتياطية محفوظة في الوجهة الحالية بعد.</p>';
      } else {
        list.innerHTML = '<div class="overflow-x-auto"><table class="w-full text-xs"><thead><tr class="text-slate-500 text-right"><th class="py-2 px-2">الملف</th><th class="py-2 px-2">التاريخ</th><th class="py-2 px-2">الحجم</th><th class="py-2 px-2">بصمة</th><th class="py-2 px-2">إجراءات</th></tr></thead><tbody>' +
          rows.map((item) => (
            '<tr class="border-t border-slate-100">' +
            '<td class="py-2 px-2 font-mono text-[11px] break-all" dir="ltr">' + escapeHtml(item.file) + '</td>' +
            '<td class="py-2 px-2 whitespace-nowrap">' + escapeHtml(dateTime(item.created_at)) + '</td>' +
            '<td class="py-2 px-2 whitespace-nowrap">' + escapeHtml(bytes(item.bytes)) + '</td>' +
            '<td class="py-2 px-2">' + (item.has_sidecar ? '✓' : '—') + '</td>' +
            '<td class="py-2 px-2"><div class="flex flex-wrap gap-1.5">' +
            '<button type="button" class="px-2 py-1 rounded-md bg-slate-100 hover:bg-slate-200 font-bold" data-backup-verify="' + escapeHtml(item.file) + '">تحقق</button>' +
            (item.restorable ? '<button type="button" class="px-2 py-1 rounded-md bg-teal-50 text-teal-800 border border-teal-200 font-bold" data-backup-restore="' + escapeHtml(item.file) + '">استعادة</button>' : '') +
            '<a class="px-2 py-1 rounded-md bg-slate-100 hover:bg-slate-200 font-bold" href="/api/admin/system/backup/download?file=' + encodeURIComponent(item.file) + '">تنزيل</a>' +
            '</div></td></tr>'
          )).join('') + '</tbody></table></div>';
      }
    }
    const history = el('systemBackupHistory');
    if (history) {
      const rows = Array.isArray(backup.history) ? backup.history : [];
      if (!rows.length) {
        history.innerHTML = '<p class="text-xs text-slate-500">لا توجد عمليات مسجلة بعد.</p>';
      } else {
        history.innerHTML = '<ul class="space-y-1.5">' + rows.slice(0, 12).map((entry) => (
          '<li class="text-[11px] rounded-lg px-3 py-2 border ' + (entry.status === 'success' ? 'border-emerald-200 bg-emerald-50 text-emerald-900' : 'border-rose-200 bg-rose-50 text-rose-900') + '">' +
          '<span class="font-bold">' + (entry.status === 'success' ? 'نجحت' : 'فشلت') + '</span> · ' + escapeHtml(dateTime(entry.created_at)) +
          ' · ' + escapeHtml(entry.kind === 'full' ? 'شاملة' : 'قاعدة بيانات') +
          ' · ' + escapeHtml(entry.trigger === 'scheduled' ? 'تلقائية' : 'يدوية') +
          (entry.file ? ' · ' + escapeHtml(entry.file) : '') +
          (entry.error ? ' · ' + escapeHtml(entry.error) : '') +
          '</li>'
        )).join('') + '</ul>';
      }
    }
    const form = el('systemBackupForm');
    if (form && !form.dataset.dirty) {
      const config = backup.config || {};
      if (el('systemBackupEnabled')) el('systemBackupEnabled').checked = Boolean(config.enabled);
      if (el('systemBackupMode')) el('systemBackupMode').value = config.mode === 'database' ? 'database' : 'full';
      if (el('systemBackupTime')) el('systemBackupTime').value = config.time || '02:00';
      if (el('systemBackupRetention')) el('systemBackupRetention').value = config.retention_days || 30;
      if (el('systemBackupDestination')) el('systemBackupDestination').value = config.destination || '';
    }
    refreshWarnings();
  }

  async function loadOverview() {
    const overview = await request('/api/admin/system/overview');
    renderOverview(overview);
    return overview;
  }

  async function loadBackup() {
    const backup = await request('/api/admin/system/backup');
    renderBackup(backup);
    return backup;
  }

  async function load(force) {
    if (state.loading && !force) return;
    state.loading = true;
    const refresh = el('systemRefreshBtn');
    setButtonBusy(refresh, true, 'جارٍ التحديث…');
    try {
      const [, , diagnostics] = await Promise.all([
        loadOverview(),
        loadBackup(),
        request('/api/admin/system/diagnostics').catch(() => null)
      ]);
      const tail = el('systemLogTail');
      if (tail && diagnostics && diagnostics.logs) {
        tail.textContent = String(diagnostics.logs.system || '').trim().split('\n').slice(-12).join('\n') || 'لا توجد أحداث مسجلة بعد.';
      }
    } catch (err) {
      toast(err.message || 'تعذر تحميل حالة الخادم.', 'error');
    } finally {
      state.loading = false;
      setButtonBusy(refresh, false);
    }
  }

  async function validateStorage() {
    const pathValue = (el('systemStoragePath') && el('systemStoragePath').value || '').trim();
    const feedback = el('systemStorageFeedback');
    if (!pathValue) { toast('أدخل مسار التخزين الجديد أولاً.', 'warning'); return; }
    const button = el('systemStorageValidate');
    setButtonBusy(button, true, 'جارٍ التحقق…');
    try {
      const report = await request('/api/admin/system/storage/validate', { method: 'POST', body: { path: pathValue } });
      if (feedback) {
        feedback.innerHTML = '<p class="text-xs font-bold text-emerald-800">المسار صالح للاستخدام. المساحة الحرة: ' + escapeHtml(bytes(report.free_bytes)) + '، والمطلوب للنقل: ' + escapeHtml(bytes(report.required_bytes)) + '.</p>' +
          (report.warnings || []).map((warning) => '<p class="text-[11px] text-amber-800">' + escapeHtml(warning) + '</p>').join('');
      }
      toast('المسار صالح للنقل.', 'success');
    } catch (err) {
      const details = err.data && Array.isArray(err.data.errors) ? err.data.errors : [err.message];
      if (feedback) feedback.innerHTML = details.map((detail) => '<p class="text-xs font-bold text-rose-800">' + escapeHtml(detail) + '</p>').join('');
      toast(err.message, 'error');
    } finally {
      setButtonBusy(button, false);
    }
  }

  async function migrateStorage() {
    const pathValue = (el('systemStoragePath') && el('systemStoragePath').value || '').trim();
    const confirmValue = (el('systemStorageConfirm') && el('systemStorageConfirm').value || '').trim();
    if (!pathValue) { toast('أدخل مسار التخزين الجديد أولاً.', 'warning'); return; }
    if (confirmValue !== 'MIGRATE') { toast('للتأكيد اكتب MIGRATE في خانة التأكيد.', 'warning'); return; }
    const api = ris();
    if (api && typeof api.showConfirmModal === 'function') {
      const ok = await api.showConfirmModal({
        title: 'نقل بيانات المرضى',
        message: 'سيتم نسخ قاعدة البيانات والمرفقات إلى ' + pathValue + ' ثم تفعيلها بعد إعادة تشغيل الخادم. البيانات الحالية لن تُحذف. هل تريد المتابعة؟',
        confirmLabel: 'نقل البيانات',
        dangerous: true
      });
      if (!ok) return;
    }
    const button = el('systemStorageMigrate');
    setButtonBusy(button, true, 'جارٍ نقل البيانات… قد يستغرق عدة دقائق');
    try {
      const report = await request('/api/admin/system/storage/migrate', { method: 'POST', body: { path: pathValue, confirm: 'MIGRATE' } });
      toast(report.message || 'تم نقل البيانات بنجاح.', 'success');
      if (el('systemStorageFeedback')) {
        el('systemStorageFeedback').innerHTML = '<p class="text-xs font-bold text-emerald-800">' + escapeHtml(report.message) + '</p>' +
          '<p class="text-[11px] text-slate-600">الملفات المنقولة: ' + escapeHtml(report.files_copied) + ' · الحجم: ' + escapeHtml(bytes(report.bytes_copied)) + '</p>';
      }
      await load(true);
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      setButtonBusy(button, false);
    }
  }

  async function saveBackupConfig() {
    const button = el('systemBackupSave');
    const form = el('systemBackupForm');
    setButtonBusy(button, true, 'جارٍ الحفظ…');
    try {
      const payload = {
        enabled: Boolean(el('systemBackupEnabled') && el('systemBackupEnabled').checked),
        mode: el('systemBackupMode') ? el('systemBackupMode').value : 'full',
        time: el('systemBackupTime') ? el('systemBackupTime').value : '02:00',
        retention_days: el('systemBackupRetention') ? Number(el('systemBackupRetention').value) : 30,
        destination: el('systemBackupDestination') ? el('systemBackupDestination').value.trim() : ''
      };
      const result = await request('/api/admin/system/backup/config', { method: 'PUT', body: payload });
      if (form) delete form.dataset.dirty;
      renderBackup(result.status);
      toast('تم حفظ إعدادات النسخ الاحتياطي.', 'success');
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      setButtonBusy(button, false);
    }
  }

  async function validateDestination() {
    const value = (el('systemBackupDestination') && el('systemBackupDestination').value || '').trim();
    if (!value) { toast('أدخل مسار وجهة النسخ الاحتياطي.', 'warning'); return; }
    const button = el('systemBackupValidateDest');
    setButtonBusy(button, true, 'جارٍ التحقق…');
    try {
      const report = await request('/api/admin/system/backup/validate-destination', { method: 'POST', body: { path: value } });
      toast(report.ok ? 'الوجهة متاحة وتقبل الكتابة.' : (report.error || 'الوجهة غير متاحة.'), report.ok ? 'success' : 'error');
    } catch (err) {
      toast((err.data && err.data.error) || err.message, 'error');
    } finally {
      setButtonBusy(button, false);
    }
  }

  async function runBackup(kind) {
    const button = el(kind === 'database' ? 'systemBackupRunDb' : 'systemBackupRunFull');
    setButtonBusy(button, true, 'جارٍ إنشاء النسخة…');
    try {
      const result = await request('/api/admin/system/backup/run', { method: 'POST', body: { kind: kind } });
      renderBackup(result.status);
      await loadOverview();
      toast(result.message || 'تم إنشاء النسخة الاحتياطية.', 'success');
    } catch (err) {
      toast(err.message, 'error');
      await loadBackup().catch(() => {});
    } finally {
      setButtonBusy(button, false);
    }
  }

  async function verifyBackup(file) {
    if (!file) return;
    const button = document.querySelector('[data-backup-verify="' + file.replace(/"/g, '\\"') + '"]');
    setButtonBusy(button, true, '…');
    try {
      const report = await request('/api/admin/system/backup/verify', { method: 'POST', body: { file: file } });
      toast(report.detail || 'النسخة سليمة.', 'success');
    } catch (err) {
      const detail = err.data && (err.data.error || err.data.detail);
      toast(detail || err.message, 'error');
    } finally {
      setButtonBusy(button, false);
    }
  }

  async function restoreBackup(file) {
    if (!file) return;
    const api = ris();
    if (api && typeof api.showConfirmModal === 'function') {
      const ok = await api.showConfirmModal({
        title: 'استعادة نسخة شاملة',
        message: 'سيتم استبدال قاعدة البيانات والمرفقات بحالة النسخة ' + file + '. سيتم إنشاء نسخة أمان قبل الاستعادة، وسيُطلب من الجميع تسجيل الدخول مجدداً. لا تُوقف العمل على الأجهزة أثناء الاستعادة.',
        confirmLabel: 'استعادة',
        dangerous: true
      });
      if (!ok) return;
    }
    const typed = window.prompt('لتأكيد الاستعادة اكتب RESTORE:', '');
    if (String(typed || '').trim() !== 'RESTORE') { toast('لم يتم التأكيد؛ أُلغيت الاستعادة.', 'warning'); return; }
    try {
      const result = await request('/api/admin/system/backup/restore', { method: 'POST', body: { file: file, confirm: 'RESTORE' } });
      toast((result && result.message) || 'تمت الاستعادة بنجاح. يرجى تسجيل الدخول مجدداً.', 'success');
      setTimeout(() => { window.location.href = '/login.html?next=' + encodeURIComponent('/admin.html#system'); }, 2500);
    } catch (err) {
      const message = (err.data && (err.data.error || err.data.message)) || err.message;
      toast(message, 'error');
    }
  }

  async function serviceAction(action) {
    const api = ris();
    if (action !== 'start' && api && typeof api.showConfirmModal === 'function') {
      const ok = await api.showConfirmModal({
        title: action === 'restart' ? 'إعادة تشغيل الخادم' : 'إيقاف الخادم',
        message: action === 'restart'
          ? 'سيتم إعادة تشغيل خدمة MedCore. ستنقطع الجلسات الحالية لدقيقة تقريباً. هل تريد المتابعة؟'
          : 'سيتم إيقاف خدمة MedCore وستتوقف جميع الأجهزة عن العمل حتى إعادة التشغيل. هل تريد المتابعة؟',
        confirmLabel: action === 'restart' ? 'إعادة التشغيل' : 'إيقاف',
        dangerous: true
      });
      if (!ok) return;
    }
    const button = el('systemService' + action.charAt(0).toUpperCase() + action.slice(1));
    setButtonBusy(button, true, 'جارٍ التنفيذ…');
    try {
      const result = await request('/api/admin/system/service/' + action, { method: 'POST', body: {} });
      toast(result.message || (result.ok ? 'تم تنفيذ الأمر.' : 'لم يُنفَّذ الأمر: ' + (result.output || '')), result.ok ? 'success' : 'error');
      if (action !== 'start') setTimeout(() => window.location.reload(), 12000);
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      setButtonBusy(button, false);
    }
  }

  function bind() {
    const on = (id, event, handler) => {
      const node = el(id);
      if (node) node.addEventListener(event, handler);
    };
    on('systemRefreshBtn', 'click', () => load(true));
    on('systemStorageValidate', 'click', validateStorage);
    on('systemStorageMigrate', 'click', migrateStorage);
    on('systemBackupSave', 'click', saveBackupConfig);
    on('systemBackupValidateDest', 'click', validateDestination);
    on('systemBackupRunFull', 'click', () => runBackup('full'));
    on('systemBackupRunDb', 'click', () => runBackup('database'));
    on('systemServiceStart', 'click', () => serviceAction('start'));
    on('systemServiceStop', 'click', () => serviceAction('stop'));
    on('systemServiceRestart', 'click', () => serviceAction('restart'));
    const form = el('systemBackupForm');
    if (form) form.addEventListener('input', () => { form.dataset.dirty = '1'; });

    const section = el('adminTabSystem');
    if (section) {
      section.addEventListener('click', (event) => {
        const target = event.target;
        if (!(target instanceof HTMLElement)) return;
        const copy = target.getAttribute('data-copy');
        if (copy) {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(copy).then(() => toast('تم نسخ الرابط.', 'success')).catch(() => toast('تعذر النسخ؛ انسخ الرابط يدوياً.', 'warning'));
          } else {
            toast(copy, 'info');
          }
          return;
        }
        const verify = target.getAttribute('data-backup-verify');
        if (verify) { verifyBackup(verify); return; }
        const restore = target.getAttribute('data-backup-restore');
        if (restore) restoreBackup(restore);
      });
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind);
  else bind();

  window.MedCoreSystemAdmin = { load: load, refresh: load, state: state };
})();
