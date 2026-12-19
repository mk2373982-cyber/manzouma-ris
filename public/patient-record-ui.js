/* Permanent patient medical record — doctor screen (read-only).
 *
 * The Smart Helper inside Word is the primary clinical workspace; this modal
 * gives the doctor the SAME server-built record from the browser screen when
 * Word is not open. It is deliberately read-only: notes are written from the
 * Smart Helper (or the record API), so there is exactly one editing surface and
 * no duplicated clinical controls.
 *
 * Permissions are enforced by the API. This module hides what the server already
 * refuses and never blocks anything on its own.
 */
(function (global) {
  'use strict';

  const state = {
    patientId: null,
    record: null,
    tab: 'card',
    overlay: null,
    loading: false,
    // Monotonic request generation. Every open()/close() invalidates the
    // previous one so a slow response for patient A can never render into the
    // modal that now shows patient B.
    generation: 0
  };

  function examNameEn(value) {
    const terms = global.RISClinicalTerms;
    return terms && typeof terms.toEnglishExamName === 'function'
      ? terms.toEnglishExamName(value)
      : String(value === undefined || value === null ? '' : value);
  }

  function esc(value) {
    return String(value === undefined || value === null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function api() {
    return global.RIS && typeof global.RIS.apiFetch === 'function'
      ? global.RIS.apiFetch
      : null;
  }

  function toast(message, type) {
    if (global.RIS && typeof global.RIS.showToast === 'function') global.RIS.showToast(message, type || 'info');
  }

  function shortDate(value) {
    const raw = String(value || '');
    return raw ? raw.slice(0, 10) : '—';
  }

  const DEPT_LABELS = { radiology: 'أشعة', lab: 'معمل', clinic: 'عيادة', physio: 'تأهيل' };

  function deptLabel(key) {
    return DEPT_LABELS[key] || key || '';
  }

  // Mirror the SERVER-resolved permissions so the viewer never offers an action
  // the API would refuse. The API remains the only control: a link is shown
  // because the server said yes, never because it was hard-coded here.
  function can(record, key) {
    const perms = record && record.permissions;
    if (!perms || typeof perms[key] !== 'boolean') return false;
    return perms[key];
  }

  function cardPane(record) {
    const patient = record.patient || {};
    const summary = record.summary || {};
    const rows = [
      ['رقم الملف الدائم', patient.patient_code || '—'],
      ['الاسم', patient.full_name || '—'],
      ['السن / النوع', `${patient.age === null || patient.age === undefined ? '—' : patient.age} · ${patient.gender || '—'}`],
      ['الهاتف', patient.phone || '—'],
      ['الطبيب المحوّل', patient.referring_doctor || '—'],
      ['الزيارات', String(summary.total_visits || 0)],
      ['الفحوصات', String(summary.total_examinations || 0)],
      ['تقارير معتمدة', String(summary.approved_examinations || 0)],
      ['المستحقات المتبقية', `${(summary.total_remaining || 0).toFixed(2)} ج.م`]
    ];
    return `<dl class="space-y-1.5">${rows.map(([label, value]) => `
      <div class="flex items-baseline justify-between gap-3 text-xs bg-slate-50 border border-slate-200 rounded-lg px-3 py-1.5">
        <dt class="text-slate-500 font-semibold shrink-0">${esc(label)}</dt>
        <dd class="text-slate-900 font-bold text-left">${esc(value)}</dd>
      </div>`).join('')}</dl>`;
  }

  function historyPane(record) {
    const reports = Array.isArray(record.reports) ? record.reports : [];
    const diagnoses = Array.isArray(record.diagnoses) ? record.diagnoses : [];
    const prescriptions = Array.isArray(record.prescriptions) ? record.prescriptions : [];
    const labs = Array.isArray(record.lab_results) ? record.lab_results : [];
    const physio = Array.isArray(record.physiotherapy_sessions) ? record.physiotherapy_sessions : [];
    const blocks = [];

    if (reports.length) {
      blocks.push(`<div class="space-y-1.5">
        <h4 class="text-[11px] font-extrabold text-slate-700">التقارير المعتمدة (${reports.length})</h4>
        ${reports.slice(0, 12).map((r) => `
          <div class="border border-slate-200 rounded-lg px-3 py-2 bg-white">
            <div class="flex items-center justify-between gap-2 text-[11px] font-bold text-[#0f3b68]">
              <span>${esc(r.modality)} · ${esc(examNameEn(r.study_name))}</span>
              <span class="font-mono text-slate-500">${esc(shortDate(r.created_at))}</span>
            </div>
            <div class="text-[11px] text-slate-600 mt-1 leading-relaxed">${esc(r.summary || 'لا يوجد ملخص')}</div>
          </div>`).join('')}
      </div>`);
    }
    if (diagnoses.length) {
      blocks.push(`<div class="space-y-1.5">
        <h4 class="text-[11px] font-extrabold text-slate-700">التشخيصات (${diagnoses.length})</h4>
        ${diagnoses.slice(0, 12).map((d) => `
          <div class="border border-slate-200 rounded-lg px-3 py-2 bg-white">
            <div class="flex items-center justify-between gap-2 text-[11px] text-slate-500 font-mono">
              <span>${esc(deptLabel(d.department))}</span><span>${esc(shortDate(d.date))}</span>
            </div>
            <div class="text-[11px] text-slate-800 mt-1">${esc(d.text)}</div>
          </div>`).join('')}
      </div>`);
    }
    if (prescriptions.length) {
      blocks.push(`<div class="space-y-1.5">
        <h4 class="text-[11px] font-extrabold text-slate-700">الروشتات (${prescriptions.length})</h4>
        ${prescriptions.slice(0, 8).map((p) => `
          <div class="border border-slate-200 rounded-lg px-3 py-2 bg-white">
            <div class="text-[11px] text-slate-500 font-mono mb-1">${esc(shortDate(p.date))}</div>
            <div class="text-[11px] text-slate-800 leading-relaxed">${(p.medications || []).map((m) =>
              esc([m.drug_name, m.dosage, m.frequency, m.duration].filter(Boolean).join(' — '))).join('<br>')}</div>
          </div>`).join('')}
      </div>`);
    }
    if (labs.length) {
      blocks.push(`<div class="space-y-1.5">
        <h4 class="text-[11px] font-extrabold text-slate-700">نتائج التحاليل (${labs.length})</h4>
        ${labs.slice(0, 8).map((l) => `
          <div class="border border-slate-200 rounded-lg px-3 py-2 bg-white">
            <div class="text-[11px] text-slate-500 font-mono mb-1">${esc(l.sample_type || 'تحليل')} · ${esc(shortDate(l.date))}</div>
            <div class="text-[11px] text-slate-800 leading-relaxed">${(l.rows || []).map((row) =>
              `${esc(row.test_name)}: <b>${esc(row.result)}</b> ${esc(row.unit || '')}`).join('<br>')}</div>
          </div>`).join('')}
      </div>`);
    }
    if (physio.length) {
      blocks.push(`<div class="space-y-1.5">
        <h4 class="text-[11px] font-extrabold text-slate-700">جلسات العلاج الطبيعي (${physio.length})</h4>
        ${physio.slice(0, 8).map((p) => `
          <div class="border border-slate-200 rounded-lg px-3 py-2 bg-white">
            <div class="text-[11px] text-slate-500 font-mono mb-1">${esc(p.session_label || 'جلسة')} · ${esc(shortDate(p.date))}</div>
            <div class="text-[11px] text-slate-800 leading-relaxed">${esc([p.rom && `المدى ${p.rom}`, p.exercises].filter(Boolean).join(' · '))}</div>
          </div>`).join('')}
      </div>`);
    }
    const notes = Array.isArray(record.notes) ? record.notes : [];
    if (notes.length) {
      blocks.push(`<div class="space-y-1.5">
        <h4 class="text-[11px] font-extrabold text-slate-700">الملاحظات السريرية (${notes.length})</h4>
        ${notes.slice(0, 10).map((n) => `
          <div class="border border-slate-200 rounded-lg px-3 py-2 bg-white">
            <div class="flex items-center justify-between gap-2 text-[11px] font-bold text-[#0f3b68]">
              <span>${esc(n.title || n.note_type)}</span>
              <span class="font-mono text-slate-500">${esc(shortDate(n.created_at))}${n.version > 1 ? ` · نسخة ${n.version}` : ''}</span>
            </div>
            <div class="text-[11px] text-slate-800 mt-1 whitespace-pre-wrap leading-relaxed">${esc(n.body)}</div>
          </div>`).join('')}
      </div>`);
    }

    if (!blocks.length) {
      return '<div class="text-center text-xs text-slate-400 py-8 border border-dashed border-slate-200 rounded-xl">لا توجد بيانات سريرية مسجلة بعد.</div>';
    }
    return `<div class="space-y-4">${blocks.join('')}</div>`;
  }

  function visitsPane(record) {
    const visits = Array.isArray(record.visits) ? record.visits : [];
    if (!visits.length) {
      return '<div class="text-center text-xs text-slate-400 py-8 border border-dashed border-slate-200 rounded-xl">هذه أول زيارة مسجلة للمريض.</div>';
    }
    return `<div class="space-y-2">${visits.map((visit) => `
      <div class="border border-slate-200 rounded-lg px-3 py-2 bg-white">
        <div class="flex items-center justify-between gap-2">
          <span class="text-[11px] font-extrabold text-[#0f3b68]">زيارة #${esc(visit.visit_id)}</span>
          <span class="text-[10px] font-mono text-slate-500">${esc(shortDate(visit.date))}</span>
        </div>
        <div class="flex flex-wrap gap-1 mt-1">
          ${(visit.departments || []).map((d) => `<span class="px-2 py-0.5 rounded bg-teal-50 text-teal-800 border border-teal-200 text-[10px] font-bold">${esc(deptLabel(d))}</span>`).join('')}
          <span class="px-2 py-0.5 rounded bg-slate-100 text-slate-600 border border-slate-200 text-[10px] font-bold">${esc(visit.examination_count)} فحص</span>
        </div>
        <div class="mt-1.5 space-y-1">
          ${(visit.examinations || []).map((exam) => `
            <div class="flex items-center justify-between gap-2 text-[11px] bg-slate-50 border border-slate-100 rounded px-2 py-1">
              <span class="font-bold text-slate-800">${esc(exam.modality)} · ${esc(examNameEn(exam.study_name))}</span>
              <span class="${exam.approved ? 'text-emerald-700' : 'text-amber-700'} font-bold">${exam.approved ? 'معتمد' : 'قيد التنفيذ'}</span>
            </div>`).join('')}
        </div>
      </div>`).join('')}</div>`;
  }

  function documentsPane(record) {
    const attachments = Array.isArray(record.attachments) ? record.attachments : [];
    if (!attachments.length) {
      return '<div class="text-center text-xs text-slate-400 py-8 border border-dashed border-slate-200 rounded-xl">لا توجد مستندات مرفقة، أو أن أرشيف المستندات غير مفعّل في ترخيص المنشأة.</div>';
    }
    const CATEGORY = {
      prior_studies: 'فحوصات سابقة', lab_report: 'تقرير تحاليل', radiology_report: 'تقرير أشعة',
      prescription: 'روشتة', clinical_note: 'ملاحظة سريرية', discharge_summary: 'ملخص خروج',
      referral: 'تحويل', consent: 'إقرار', other: 'أخرى'
    };
    return `<div class="space-y-2">${attachments.map((att) => `
      <div class="border border-slate-200 rounded-lg px-3 py-2 bg-white">
        <div class="flex items-center justify-between gap-2">
          <span class="text-[11px] font-bold text-[#0f3b68]">${esc(att.title)}</span>
          <span class="text-[10px] font-mono text-slate-500">${esc(shortDate(att.created_at))}</span>
        </div>
        <div class="flex flex-wrap gap-1 mt-1">
          <span class="px-2 py-0.5 rounded bg-slate-100 text-slate-600 border border-slate-200 text-[10px] font-bold">${esc(CATEGORY[att.category] || att.category)}</span>
          ${att.study_id ? `<span class="px-2 py-0.5 rounded bg-slate-100 text-slate-600 border border-slate-200 text-[10px] font-mono">فحص #${esc(att.study_id)}</span>` : ''}
        </div>
        ${att.notes ? `<div class="text-[11px] text-slate-600 mt-1">${esc(att.notes)}</div>` : ''}
        <div class="flex gap-1.5 mt-1.5">
          ${can(record, 'view_attachments') ? `<a class="px-2 py-0.5 rounded border border-slate-300 text-[10px] font-bold text-[#0f3b68] hover:bg-slate-50" href="${esc(att.url || `/api/patient-attachments/${att.id}/file`)}" target="_blank" rel="noopener">معاينة</a>` : ''}
          ${can(record, 'download_attachments') ? `<a class="px-2 py-0.5 rounded border border-slate-300 text-[10px] font-bold text-[#0f3b68] hover:bg-slate-50" href="${esc(att.download_url || `/api/patient-attachments/${att.id}/file?download=1`)}">تنزيل</a>` : ''}
        </div>
      </div>`).join('')}</div>`;
  }

  function paneFor(tab, record) {
    if (tab === 'history') return historyPane(record);
    if (tab === 'visits') return visitsPane(record);
    if (tab === 'documents') return documentsPane(record);
    return cardPane(record);
  }

  // Replaces whatever is on screen with a neutral loading state. Used both when
  // opening another patient and when a load fails, so no stale identifier stays
  // visible next to a different patient's context.
  function resetOverlayBody() {
    if (!state.overlay) return;
    const name = state.overlay.querySelector('[data-record-name]');
    const code = state.overlay.querySelector('[data-record-code]');
    if (name) name.textContent = '';
    if (code) code.textContent = '';
    const body = state.overlay.querySelector('[data-record-body]');
    if (body) {
      body.innerHTML = '<div class="text-center text-xs text-slate-400 py-10">جارٍ تحميل الملف الطبي…</div>';
    }
  }

  function render() {
    if (!state.overlay || !state.record) return;
    const record = state.record;
    state.overlay.querySelector('[data-record-name]').textContent = record.patient.full_name || '';
    state.overlay.querySelector('[data-record-code]').textContent = record.patient.patient_code || '';
    state.overlay.querySelector('[data-record-body]').innerHTML = paneFor(state.tab, record);
    state.overlay.querySelectorAll('[data-record-modal-tab]').forEach((btn) => {
      const active = btn.getAttribute('data-record-modal-tab') === state.tab;
      btn.className = active
        ? 'px-3 py-1.5 rounded-lg text-[11px] font-extrabold bg-white text-[#0f3b68] shadow-sm'
        : 'px-3 py-1.5 rounded-lg text-[11px] font-bold text-slate-400 hover:text-white';
    });
  }

  function ensureOverlay() {
    if (state.overlay) return state.overlay;
    const overlay = document.createElement('div');
    overlay.className = 'fixed inset-0 z-[75] bg-[#071426]/80 backdrop-blur-sm flex items-center justify-center p-3 sm:p-5';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', 'الملف الطبي الدائم للمريض');
    overlay.innerHTML = `
      <div class="bg-white rounded-2xl shadow-2xl w-full max-w-3xl max-h-full flex flex-col overflow-hidden" dir="rtl">
        <div class="flex items-center justify-between gap-3 px-4 py-3 border-b border-slate-200 bg-[#0b1f3a] text-white">
          <div class="min-w-0">
            <div class="text-[10px] font-mono text-teal-300" data-record-code dir="ltr"></div>
            <div class="text-sm font-extrabold truncate" data-record-name></div>
          </div>
          <div class="flex items-center gap-2 shrink-0">
            <span class="text-[10px] font-bold text-slate-300 border border-slate-600 rounded-full px-2 py-0.5">قراءة فقط — التعديل من المساعد الذكي داخل Word</span>
            <button type="button" data-record-close class="px-2 py-1 rounded-lg bg-rose-600 hover:bg-rose-500 text-xs font-bold">إغلاق</button>
          </div>
        </div>
        <div class="grid grid-cols-4 gap-1 p-1 bg-slate-100 border-b border-slate-200" role="tablist">
          <button type="button" data-record-modal-tab="card" class="px-3 py-1.5 rounded-lg text-[11px] font-extrabold bg-white text-[#0f3b68] shadow-sm">البطاقة</button>
          <button type="button" data-record-modal-tab="history" class="px-3 py-1.5 rounded-lg text-[11px] font-bold text-slate-500">التاريخ المرضي</button>
          <button type="button" data-record-modal-tab="visits" class="px-3 py-1.5 rounded-lg text-[11px] font-bold text-slate-500">الزيارات</button>
          <button type="button" data-record-modal-tab="documents" class="px-3 py-1.5 rounded-lg text-[11px] font-bold text-slate-500">المستندات</button>
        </div>
        <div class="flex-1 overflow-y-auto p-4 ris-scroll" data-record-body>
          <div class="text-center text-xs text-slate-400 py-10">جاري تحميل الملف الطبي الدائم...</div>
        </div>
      </div>`;
    overlay.querySelector('[data-record-close]').addEventListener('click', close);
    overlay.addEventListener('click', (event) => { if (event.target === overlay) close(); });
    overlay.querySelectorAll('[data-record-modal-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.tab = btn.getAttribute('data-record-modal-tab');
        render();
      });
    });
    document.addEventListener('keydown', onKeydown);
    document.body.appendChild(overlay);
    state.overlay = overlay;
    return overlay;
  }

  function onKeydown(event) {
    if (event.key === 'Escape') close();
  }

  function close() {
    // Invalidate any in-flight load so it cannot render after the modal closes.
    state.generation += 1;
    if (state.overlay) {
      state.overlay.remove();
      state.overlay = null;
    }
    document.removeEventListener('keydown', onKeydown);
    state.record = null;
    state.patientId = null;
    state.tab = 'card';
    state.loading = false;
  }

  async function open(patientId, studyId) {
    const fetchJson = api();
    if (!fetchJson) {
      toast('تعذر تحميل الملف الطبي: الواجهة غير جاهزة.', 'error');
      return;
    }
    if (!patientId) {
      toast('اختر حالة/مريضاً أولاً لعرض الملف الطبي الدائم.', 'warning');
      return;
    }
    ensureOverlay();
    const generation = ++state.generation;
    state.patientId = patientId;
    state.tab = 'card';
    state.record = null;
    state.loading = true;
    // Clearing `state.record` only stops render() from repainting: the overlay
    // still shows the PREVIOUS patient's name, code and document links until
    // the new response lands. Wipe the visible content immediately so a switch
    // can never display one patient's data under another patient's context.
    resetOverlayBody();
    try {
      const params = studyId ? `?study_id=${encodeURIComponent(studyId)}` : '';
      const data = await fetchJson(`/api/patients/${encodeURIComponent(patientId)}/medical-record${params}`);
      // A newer open()/close() happened while this was in flight: drop it.
      if (generation !== state.generation) return;
      state.record = data.record || null;
      if (!state.record) throw new Error('لم يتم إرجاع ملف طبي.');
      render();
    } catch (err) {
      if (generation !== state.generation) return;
      if (state.overlay) {
        state.overlay.querySelector('[data-record-body]').innerHTML =
          `<div class="text-center text-xs text-rose-600 py-8">${esc(err.message || 'تعذر تحميل الملف الطبي الدائم')}</div>`;
      }
      toast(err.message || 'تعذر تحميل الملف الطبي الدائم', 'error');
    } finally {
      if (generation === state.generation) state.loading = false;
    }
  }

  global.RISPatientRecord = { open, close, isOpen: () => Boolean(state.overlay) };
})(window);
