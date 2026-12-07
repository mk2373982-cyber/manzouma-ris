(function () {
  'use strict';

  const state = {
    filter: 'all',
    query: '',
    customers: [],
    modes: [],
    plans: {},
    customPlanDays: { min: 1, max: 3650 }
  };

  // Fallback mirror of vendor-portal/server.js PLAN_PRESETS; refreshed from
  // GET /api/studio/summary so the preview always matches server-side signing.
  const BUILTIN_PLAN_DAYS = { '14d': 14, '30d': 30, '90d': 90, '365d': 365, lifetime: null };

  const els = {
    keypairBadge: document.getElementById('keypairMatchBadge'),
    syncPublicKeyBtn: document.getElementById('syncPublicKeyBtn'),
    kpiTotal: document.getElementById('kpiTotalCustomers'),
    kpiExpiring: document.getElementById('kpiExpiringSoon'),
    kpiExpired: document.getElementById('kpiExpired'),
    kpiLifetime: document.getElementById('kpiLifetime'),
    resultCard: document.getElementById('generatedKeyResultCard'),
    resultTitle: document.getElementById('resultFacilityTitle'),
    resultTextarea: document.getElementById('generatedKeyTextarea'),
    copyKeyBtn: document.getElementById('copyGeneratedKeyBtn'),
    whatsappLink: document.getElementById('sendWhatsAppKeyLink'),
    form: document.getElementById('createCustomerForm'),
    facilityName: document.getElementById('custFacilityName'),
    doctorName: document.getElementById('custDoctorName'),
    governorate: document.getElementById('custGovernorate'),
    whatsappPhone: document.getElementById('custWhatsAppPhone'),
    hardwareId: document.getElementById('custHardwareId'),
    facilityMode: document.getElementById('custFacilityMode'),
    planType: document.getElementById('custPlanType'),
    planShortcuts: document.getElementById('custPlanShortcuts'),
    customDaysWrap: document.getElementById('custCustomDaysWrap'),
    customDays: document.getElementById('custCustomDays'),
    expiryPreview: document.getElementById('custExpiryPreview'),
    priorStudiesArchive: document.getElementById('custPriorStudiesArchive'),
    notes: document.getElementById('custNotes'),
    searchInput: document.getElementById('customerSearchInput'),
    refreshBtn: document.getElementById('refreshCustomersBtn'),
    tableBody: document.getElementById('customersTableBody'),
    toast: document.getElementById('studioToast')
  };

  function escapeHtml(raw) {
    return String(raw ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function showToast(msg) {
    if (!els.toast) return;
    els.toast.textContent = msg;
    els.toast.classList.remove('hidden');
    clearTimeout(showToast._timer);
    showToast._timer = setTimeout(() => {
      els.toast.classList.add('hidden');
    }, 3600);
  }

  async function apiJson(url, options = {}) {
    const res = await fetch(url, {
      headers: { 'Content-Type': 'application/json' },
      ...options
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `خطأ (${res.status})`);
    return data;
  }

  function showGeneratedKeyBanner(customer, key, whatsappUrl) {
    if (!els.resultCard) return;
    els.resultTitle.textContent = `${customer.facility_name} — ${customer.facility_mode_label_ar || customer.facility_mode} (${customer.expires_at === 'lifetime' ? 'مدى الحياة' : customer.expires_at})`;
    els.resultTextarea.value = key;
    els.whatsappLink.href = whatsappUrl || '#';
    els.resultCard.classList.remove('hidden');
    els.resultCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  function planDurationDays(planValue) {
    if (planValue === 'lifetime') return null;
    if (planValue === 'custom_days') return Math.floor(Number(els.customDays && els.customDays.value));
    const preset = state.plans[planValue];
    if (preset && preset.duration_days !== undefined) return preset.duration_days;
    return BUILTIN_PLAN_DAYS[planValue];
  }

  function formatArabicDate(isoDate) {
    try {
      return new Intl.DateTimeFormat('ar-EG', { dateStyle: 'long', timeZone: 'UTC' }).format(new Date(`${isoDate}T00:00:00Z`));
    } catch (_) {
      return isoDate;
    }
  }

  // Live expiry preview: exactly what signLicensePayload will bake into the key.
  function renderExpiryPreview() {
    if (!els.expiryPreview) return;
    const planValue = els.planType ? els.planType.value : '365d';
    if (planValue === 'lifetime') {
      els.expiryPreview.textContent = 'رخصة دائمة — مدى الحياة (بدون تاريخ انتهاء، تُوقّع كـ expires_at=lifetime).';
      return;
    }
    const days = planDurationDays(planValue);
    const { min, max } = state.customPlanDays || { min: 1, max: 3650 };
    if (!Number.isInteger(days) || days < min || days > max) {
      els.expiryPreview.textContent = `أدخل عدد أيام صحيحاً بين ${min} و ${max} لحساب تاريخ الانتهاء.`;
      return;
    }
    const expiresIso = new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    els.expiryPreview.textContent = `تاريخ انتهاء الرخصة المحسوب: ${expiresIso} (${formatArabicDate(expiresIso)}) — بعد ${days} يوم من اليوم، ويُوقّع داخل المفتاح قبل الإرسال.`;
  }

  function syncCustomDaysVisibility() {
    if (!els.planType || !els.customDaysWrap) return;
    els.customDaysWrap.classList.toggle('hidden', els.planType.value !== 'custom_days');
    renderExpiryPreview();
  }

  function badgeClassesForRadar(color) {
    if (color === 'rose') return 'bg-rose-100 text-rose-900 border-rose-300';
    if (color === 'amber') return 'bg-amber-100 text-amber-950 border-amber-300';
    if (color === 'emerald') return 'bg-emerald-100 text-emerald-900 border-emerald-300';
    return 'bg-teal-50 text-teal-900 border-teal-200';
  }

  function renderCustomersTable() {
    if (!state.customers.length) {
      els.tableBody.innerHTML = '<tr><td colspan="4" class="py-10 text-center text-slate-400">لا يوجد عملاء مطابقون للفلتر الحالي.</td></tr>';
      return;
    }

    els.tableBody.innerHTML = state.customers.map((c) => {
      const radar = c.radar || {};
      const badgeCls = badgeClassesForRadar(radar.badge_color);
      const modeOptions = (state.modes.length ? state.modes : [
        { key: 'radiology', label_ar: 'مركز أشعة' },
        { key: 'lab', label_ar: 'معمل تحاليل' },
        { key: 'clinic', label_ar: 'عيادة طبية' },
        { key: 'physio', label_ar: 'علاج طبيعي' },
        { key: 'polyclinic', label_ar: 'مجمع طبي شامل' }
      ]).map((m) => `<option value="${escapeHtml(m.key)}" ${m.key === c.facility_mode ? 'selected' : ''}>${escapeHtml(m.label_ar)}</option>`).join('');

      return `
        <tr class="hover:bg-slate-50/90 align-top">
          <td class="py-3 px-2 space-y-0.5">
            <div class="font-extrabold text-[#0B1F3A] text-xs sm:text-sm">${escapeHtml(c.facility_name)}</div>
            <div class="text-[11px] text-slate-600">${escapeHtml(c.doctor_name || '—')} ${c.governorate ? `· ${escapeHtml(c.governorate)}` : ''}</div>
            ${c.whatsapp_phone ? `<div class="font-mono text-[11px] text-teal-700" dir="ltr">${escapeHtml(c.whatsapp_phone)}</div>` : ''}
          </td>
          <td class="py-3 px-2 space-y-1">
            <code dir="ltr" class="inline-block font-mono text-[11px] font-bold bg-slate-100 px-2 py-0.5 rounded border border-slate-200">${escapeHtml(c.hardware_id)}</code>
            <div class="text-[11px] font-bold text-slate-700">${escapeHtml(c.facility_mode_label_ar)}</div>
            ${(Array.isArray(c.features) && c.features.length) ? `<div class="inline-block px-2 py-0.5 rounded-full text-[10px] font-bold bg-indigo-50 text-indigo-800 border border-indigo-200">Pro: ${c.features.includes('prior_studies_archive') ? 'أرشيف الفحوصات السابقة + تصوير الموبايل' : escapeHtml(c.features.join(', '))}</div>` : ''}
          </td>
          <td class="py-3 px-2 space-y-1">
            <span class="inline-block px-2.5 py-0.5 rounded-full text-[11px] font-bold border ${badgeCls}">${escapeHtml(radar.radar_label_ar || '')}</span>
            <div class="font-mono text-[11px] text-slate-500" dir="ltr">${escapeHtml(c.expires_at === 'lifetime' ? 'Lifetime' : `Exp: ${c.expires_at}`)}</div>
          </td>
          <td class="py-3 px-2">
            <div class="flex flex-wrap items-center justify-end gap-1.5">
              <button type="button" data-action="renew" data-id="${escapeHtml(c.id)}" data-plan="30d" class="px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-teal-100 text-slate-800 font-bold text-[11px]">+30 يوم</button>
              <button type="button" data-action="renew" data-id="${escapeHtml(c.id)}" data-plan="90d" class="px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-teal-100 text-slate-800 font-bold text-[11px]">+90 يوم</button>
              <button type="button" data-action="renew" data-id="${escapeHtml(c.id)}" data-plan="365d" class="px-2.5 py-1 rounded-lg bg-teal-600 hover:bg-teal-700 text-white font-bold text-[11px]">تجديد سنة</button>
              <button type="button" data-action="renew" data-id="${escapeHtml(c.id)}" data-plan="lifetime" class="px-2.5 py-1 rounded-lg bg-indigo-50 hover:bg-indigo-100 text-indigo-900 border border-indigo-200 font-bold text-[11px]">مدى الحياة</button>
              <select data-upgrade-select="${escapeHtml(c.id)}" aria-label="ترقية التخصص" class="rounded-lg border border-slate-300 px-2 py-1 text-[11px] bg-white">
                ${modeOptions}
              </select>
              ${c.last_license_key ? `<button type="button" data-action="copy" data-id="${escapeHtml(c.id)}" class="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-950 text-white font-bold text-[11px]">نسخ المفتاح</button>` : ''}
              ${c.whatsapp_url ? `<a href="${escapeHtml(c.whatsapp_url)}" target="_blank" rel="noopener noreferrer" class="px-2.5 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-[11px]">واتساب</a>` : ''}
              <button type="button" data-action="delete" data-id="${escapeHtml(c.id)}" class="px-2 py-1 rounded-lg text-rose-600 hover:bg-rose-50 font-bold text-[11px]">حذف</button>
            </div>
          </td>
        </tr>
      `;
    }).join('');
  }

  async function loadSummaryAndCustomers() {
    const [summary, listResp] = await Promise.all([
      apiJson('/api/studio/summary'),
      apiJson(`/api/customers?filter=${encodeURIComponent(state.filter)}&q=${encodeURIComponent(state.query)}`)
    ]);

    state.modes = summary.modes || [];
    if (Array.isArray(summary.plans) && summary.plans.length) {
      state.plans = Object.fromEntries(summary.plans.map((plan) => [plan.key || plan.code, plan]));
    }
    if (summary.custom_plan_days) state.customPlanDays = summary.custom_plan_days;
    if (els.governorate && !els.governorate.options.length) {
      els.governorate.innerHTML = ['<option value="">اختر المحافظة</option>']
        .concat((summary.governorates || []).map((g) => `<option value="${escapeHtml(g)}">${escapeHtml(g)}</option>`))
        .join('');
    }

    els.kpiTotal.textContent = String(summary.counts.total || 0);
    els.kpiExpiring.textContent = String(summary.counts.expiring_soon || 0);
    els.kpiExpired.textContent = String(summary.counts.expired || 0);
    els.kpiLifetime.textContent = String(summary.counts.lifetime || 0);

    if (summary.keypair && summary.keypair.matches_client_public_key) {
      els.keypairBadge.textContent = 'مفتاح التوقيع متطابق مع MedCore ✓';
      els.keypairBadge.className = 'px-3 py-1.5 rounded-xl text-xs font-bold bg-emerald-500/20 text-emerald-200 border border-emerald-400/40';
      els.syncPublicKeyBtn.classList.add('hidden');
    } else {
      els.keypairBadge.textContent = 'مفتاح مطور جديد — اضغط مزامنة قبل بناء العميل';
      els.keypairBadge.className = 'px-3 py-1.5 rounded-xl text-xs font-bold bg-amber-500/20 text-amber-200 border border-amber-400/40';
      els.syncPublicKeyBtn.classList.remove('hidden');
    }

    state.customers = listResp.customers || [];
    renderCustomersTable();
  }

  els.syncPublicKeyBtn?.addEventListener('click', async () => {
    try {
      const resp = await apiJson('/api/keypair/sync-public-key', { method: 'POST', body: '{}' });
      showToast(resp.message);
      await loadSummaryAndCustomers();
    } catch (err) {
      showToast(err.message);
    }
  });

  els.form?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const { min, max } = state.customPlanDays || { min: 1, max: 3650 };
    const payload = {
      facility_name: els.facilityName.value.trim(),
      doctor_name: els.doctorName.value.trim(),
      governorate: els.governorate.value,
      whatsapp_phone: els.whatsappPhone.value.trim(),
      hardware_id: els.hardwareId.value.trim(),
      facility_mode: els.facilityMode.value,
      plan_type: els.planType.value,
      features: els.priorStudiesArchive?.checked ? ['prior_studies_archive'] : [],
      notes: els.notes.value.trim()
    };
    if (payload.plan_type === 'custom_days') {
      const days = Math.floor(Number(els.customDays?.value));
      if (!Number.isInteger(days) || days < min || days > max) {
        showToast(`عدد أيام الصلاحية المخصص يجب أن يكون رقماً صحيحاً بين ${min} و ${max} يوماً.`);
        els.customDays?.focus();
        return;
      }
      payload.duration_days = days;
    }
    try {
      const resp = await apiJson('/api/customers', {
        method: 'POST',
        body: JSON.stringify(payload)
      });
      els.form.reset();
      showGeneratedKeyBanner(resp.customer, resp.license_key, resp.whatsapp_url);
      showToast(resp.message);
      await loadSummaryAndCustomers();
    } catch (err) {
      showToast(err.message);
    }
  });

  // Duration shortcuts: one click picks the plan; custom_days reveals the precise input.
  els.planShortcuts?.addEventListener('click', (ev) => {
    const pickBtn = ev.target.closest('[data-plan-pick]');
    if (!pickBtn || !els.planType) return;
    els.planType.value = pickBtn.getAttribute('data-plan-pick');
    syncCustomDaysVisibility();
  });
  els.planType?.addEventListener('change', syncCustomDaysVisibility);
  els.customDays?.addEventListener('input', renderExpiryPreview);
  syncCustomDaysVisibility();

  els.copyKeyBtn?.addEventListener('click', async () => {
    const text = els.resultTextarea.value.trim();
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      showToast('تم نسخ مفتاح التفعيل إلى الحافظة ✓');
    } catch (_) {
      els.resultTextarea.select();
      showToast('حدد المفتاح واضغط Ctrl+C للنسخ');
    }
  });

  document.querySelectorAll('[data-radar-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.filter = btn.getAttribute('data-radar-filter') || 'all';
      loadSummaryAndCustomers().catch((err) => showToast(err.message));
    });
  });

  els.searchInput?.addEventListener('input', () => {
    state.query = els.searchInput.value.trim();
    loadSummaryAndCustomers().catch((err) => showToast(err.message));
  });

  els.refreshBtn?.addEventListener('click', () => {
    loadSummaryAndCustomers().catch((err) => showToast(err.message));
  });

  els.tableBody?.addEventListener('click', async (ev) => {
    const btn = ev.target.closest('button[data-action]');
    if (!btn) return;
    const action = btn.getAttribute('data-action');
    const id = btn.getAttribute('data-id');
    const customer = state.customers.find((item) => item.id === id);
    if (!customer) return;

    if (action === 'copy') {
      if (customer.last_license_key && navigator.clipboard) {
        await navigator.clipboard.writeText(customer.last_license_key).catch(() => {});
      }
      showGeneratedKeyBanner(customer, customer.last_license_key, customer.whatsapp_url);
      showToast('تم نسخ مفتاح العميل ✓');
      return;
    }

    if (action === 'delete') {
      if (!window.confirm(`هل تريد حذف سجل "${customer.facility_name}"؟`)) return;
      try {
        await apiJson(`/api/customers/${encodeURIComponent(id)}`, { method: 'DELETE' });
        showToast('تم حذف السجل.');
        await loadSummaryAndCustomers();
      } catch (err) {
        showToast(err.message);
      }
      return;
    }

    if (action === 'renew') {
      const plan = btn.getAttribute('data-plan') || '365d';
      try {
        const resp = await apiJson(`/api/customers/${encodeURIComponent(id)}/issue-key`, {
          method: 'POST',
          body: JSON.stringify({ plan_type: plan })
        });
        showGeneratedKeyBanner(resp.customer, resp.license_key, resp.whatsapp_url);
        showToast(resp.message);
        await loadSummaryAndCustomers();
      } catch (err) {
        showToast(err.message);
      }
    }
  });

  els.tableBody?.addEventListener('change', async (ev) => {
    const select = ev.target.closest('select[data-upgrade-select]');
    if (!select) return;
    const id = select.getAttribute('data-upgrade-select');
    const nextMode = select.value;
    try {
      const resp = await apiJson(`/api/customers/${encodeURIComponent(id)}/issue-key`, {
        method: 'POST',
        body: JSON.stringify({ facility_mode: nextMode, extend_from_current: false })
      });
      showGeneratedKeyBanner(resp.customer, resp.license_key, resp.whatsapp_url);
      showToast(resp.message);
      await loadSummaryAndCustomers();
    } catch (err) {
      showToast(err.message);
    }
  });

  loadSummaryAndCustomers().catch((err) => showToast(err.message));
})();
