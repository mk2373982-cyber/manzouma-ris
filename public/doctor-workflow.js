/* global RIS */
(function () {
  'use strict';
  function create({
    current,
    html,
    baseline,
    signature = () => undefined,
    clinicalData = null,
    syncBeforeReview = null,
    ensureSinglePageFit = null,
    openDirectWord,
    onSystemEditor,
    getTemplates = () => [],
    onApproved
  }) {
    let busy = false;
    let lastFocus = null;
    function dialog(title, body, wide = false) {
      document.getElementById('risWorkflowDialog')?.remove();
      lastFocus = document.activeElement;
      const overlay = document.createElement('div');
      overlay.id = 'risWorkflowDialog';
      overlay.className = 'workflow-overlay';
      overlay.innerHTML = `<section class="workflow-dialog ${wide ? 'workflow-wide' : ''}" role="dialog" aria-modal="true" aria-labelledby="workflowTitle" dir="rtl">
        <header class="workflow-dialog-head"><div><span class="workflow-eyebrow">ملف واحد · رحلة واحدة</span><h2 id="workflowTitle">${RIS.escapeHtml(title)}</h2></div><button type="button" data-close aria-label="إغلاق">×</button></header>${body}</section>`;
      document.body.append(overlay);
      const close = () => { if (busy) return; overlay.remove(); document.removeEventListener('keydown', keyboard); lastFocus?.focus(); };
      const keyboard = event => {
        if (event.key === 'Escape') close();
        if (event.key !== 'Tab') return;
        const focusable = [...overlay.querySelectorAll('button:not(:disabled), input, select, a[href], iframe')];
        if (!focusable.length) return;
        if (event.shiftKey && document.activeElement === focusable[0]) { event.preventDefault(); focusable.at(-1).focus(); }
        else if (!event.shiftKey && document.activeElement === focusable.at(-1)) { event.preventDefault(); focusable[0].focus(); }
      };
      document.addEventListener('keydown', keyboard);
      overlay.querySelector('[data-close]').addEventListener('click', close);
      overlay.addEventListener('click', event => { if (event.target === overlay) close(); });
      overlay.querySelector('button')?.focus();
      return { overlay, close };
    }
    function choose(study) {
      if (!study || ['completed', 'cancelled'].includes(study.status)) return;
      const modUpper = String(study.modality || '').toUpperCase();
      if (modUpper === 'LAB' || modUpper === 'CLINIC' || modUpper === 'PHYSIO') {
        return;
      }
      const settings = window.RIS && window.RIS.getCenterSettings ? window.RIS.getCenterSettings() : null;
      if (window.RISFacilityMode && typeof window.RISFacilityMode.isWordHelperAllowed === 'function') {
        if (!window.RISFacilityMode.isWordHelperAllowed(settings, study)) {
          document.getElementById('reportEditor')?.focus();
          return;
        }
      }
      const templates = Array.isArray(getTemplates()) ? getTemplates() : [];
      const matching = templates.filter(t => t.modality === study.modality);
      const others = templates.filter(t => t.modality !== study.modality);
      const orderedTemplates = [...matching, ...others];
      const templateSelectHtml = orderedTemplates.length
        ? `<label class="block text-xs font-bold text-slate-700 px-1 mb-2">قالب التقرير المبدئي (اختياري):
             <select data-choose-template class="mt-1 w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-800">
               <option value="">-- بدون قالب مبدئي --</option>
               ${orderedTemplates.map(t => `<option value="${t.id}">[${RIS.escapeHtml(t.modality)}] ${RIS.escapeHtml(t.title)}${t.exam_name ? ` (${RIS.escapeHtml(t.exam_name)})` : ''}</option>`).join('')}
             </select>
           </label>`
        : '';
      const { overlay, close } = dialog('اختر مسار كتابة التقرير', `<div class="workflow-patient"><strong>${RIS.escapeHtml(study.full_name)}</strong><span>ملف ${RIS.escapeHtml(study.patient_code)} · ${RIS.escapeHtml(study.study_name)}</span></div>
        ${templateSelectHtml}
        <div class="workflow-choices">
          <button type="button" data-editor="word-direct" class="is-primary-choice"><span class="workflow-choice-icon">W⚡</span><strong>الفتح في الوورد</strong><small>يفتح التقرير بالترويسة الرسمية مباشرة في Microsoft Word مع النافذة المرافقة الذكية والاعتماد والطباعة الفورية.</small></button>
          <button type="button" data-editor="system"><span class="workflow-choice-icon">Aa</span><strong>محرر النظام</strong><small>كتابة ومراجعة التقرير مباشرة داخل المتصفح مع القوالب والفحوصات السابقة.</small></button>
        </div>`);
      const tplSelect = overlay.querySelector('[data-choose-template]');
      overlay.querySelector('[data-editor="word-direct"]')?.addEventListener('click', () => {
        const chosenTpl = tplSelect?.value ? Number(tplSelect.value) : null;
        close();
        if (typeof openDirectWord === 'function') {
          openDirectWord({ templateId: chosenTpl });
        }
      });
      overlay.querySelector('[data-editor="system"]').addEventListener('click', () => {
        const chosenTpl = tplSelect?.value ? Number(tplSelect.value) : null;
        close();
        if (typeof onSystemEditor === 'function') {
          onSystemEditor({ templateId: chosenTpl });
        } else {
          document.getElementById('reportEditor')?.focus();
        }
      });
    }
    async function finalizeDirect() {
      const study = current();
      if (!study) return RIS.showToast('اختر الحالة أولاً قبل الاعتماد النهائي.', 'warning');
      if (busy) return;
      if (study.status === 'completed') { RIS.openApprovedPrint(study); return; }
      if (study.status === 'cancelled') return;
      const signatureName = signature();
      if (signatureName !== undefined && !signatureName.trim()) {
        return RIS.showToast('اكتب اسم الطبيب في التوقيع أولاً.', 'warning');
      }
      const editorEl = document.getElementById('reportEditor');
      if (!editorEl || !editorEl.textContent.trim()) {
        return RIS.showToast('اكتب التقرير أو أدرج قالباً أولاً.', 'warning');
      }
      if (typeof ensureSinglePageFit === 'function') {
        ensureSinglePageFit({ silent: true });
      }
      const report = html();
      const finalizeBtn = document.getElementById('directFinalizeReportBtn');
      const approveBtn = document.getElementById('approveReportBtn');
      const saveBtn = document.getElementById('saveDraftBtn');
      busy = true;
      if (finalizeBtn) finalizeBtn.disabled = true;
      if (approveBtn) approveBtn.disabled = true;
      if (saveBtn) saveBtn.disabled = true;
      try {
        const finalizePayload = {
          status: 'completed',
          report_text: report,
          expected_report_text: baseline(),
          signature_name: signatureName,
          single_page_fit: true,
          auto_queue_whatsapp: true
        };
        if (typeof clinicalData === 'function') {
          const cd = clinicalData();
          if (cd !== undefined) finalizePayload.clinical_data = cd;
        }
        const updated = await RIS.apiFetch(`/api/studies/${study.id}/report`, {
          method: 'PUT',
          body: finalizePayload
        });
        await onApproved(updated);
        const waQueued = Boolean(updated && updated.whatsapp_outbox && updated.whatsapp_outbox.queued);
        RIS.showToast(
          waQueued
            ? 'تم اعتماد التقرير النهائي في صفحة واحدة ودمج المرفقات وإدراجه في صندوق واتساب ✓'
            : 'تم اعتماد التقرير النهائي في صفحة واحدة ودمج الصور وملفات PDF المرفقة بنجاح ✓',
          'success',
          6500
        );
        return updated;
      } catch (err) {
        RIS.showToast(err.message || 'تعذر اعتماد التقرير النهائي.', 'error');
        return null;
      } finally {
        busy = false;
        const locked = current()?.status === 'completed' || current()?.status === 'cancelled';
        if (finalizeBtn) finalizeBtn.disabled = locked;
        if (approveBtn) approveBtn.disabled = locked;
        if (saveBtn) saveBtn.disabled = locked;
      }
    }

    async function review() {
      const study = current();
      if (!study || busy) return;
      if (study.status === 'completed') { RIS.openApprovedPrint(study); return; }
      if (study.status === 'cancelled') return;
      const signatureName = signature();
      if (signatureName !== undefined && !signatureName.trim()) return RIS.showToast('اكتب اسم الطبيب في التوقيع أولاً.', 'warning');
      if (!document.getElementById('reportEditor').textContent.trim()) return RIS.showToast('اكتب التقرير أو ارفع ملف Word أولاً.', 'warning');
      if (typeof syncBeforeReview === 'function') {
        await syncBeforeReview();
      }
      const latestReport = html();
      const { overlay, close } = dialog('المراجعة النهائية للملف الموحد', `<div class="workflow-review-info"><strong>${RIS.escapeHtml(study.full_name)} · ملف ${RIS.escapeHtml(study.patient_code)}</strong><span data-summary>جاري تجهيز التقرير والصور ومرفقات PDF…</span></div>
        <div class="workflow-preview"><div class="workflow-preview-bar"><p data-loading role="status">جاري تجهيز نسخة واحدة للمراجعة والأرشفة والطباعة…</p><button type="button" data-print-preview class="doc-approve-btn" hidden>طباعة المعاينة</button></div><div data-preview class="workflow-preview-pages" aria-label="معاينة صفحات التقرير"></div></div>
        <footer class="workflow-review-footer"><p data-error role="alert"></p><label><input type="checkbox" data-reviewed disabled> راجعت جميع الصفحات وبيانات المريض والمرفقات وأوافق على اعتماد هذه النسخة.</label>${study.phone ? '<label><input type="checkbox" data-auto-outbox checked disabled> إضافة ملف PDF النهائي تلقائياً لصندوق واتساب للمريض فور الاعتماد.</label>' : ''}<div class="workflow-review-actions"><button type="button" data-approve disabled class="doc-approve-btn">اعتماد وحفظ وفتح الطباعة</button></div><small>يتم حفظ النسخة المعروضة نفسها أولاً على السيرفر كمرجع وحيد (PDF)، ثم فتحها للطباعة الفورية. إلغاء الطباعة لا يلغي الاعتماد.</small></footer>`, true);
      const error = overlay.querySelector('[data-error]');
      const approve = overlay.querySelector('[data-approve]');
      const check = overlay.querySelector('[data-reviewed]');
      const autoOutbox = overlay.querySelector('[data-auto-outbox]');
      const previewHost = overlay.querySelector('[data-preview]');
      const printPreviewBtn = overlay.querySelector('[data-print-preview]');
      let prepared;
      let previewHtml = '';
      let previewMode = 'html';
      let previewCanvases = null;
      busy = true;
      try {
        const reviewBody = { report_text: latestReport, expected_report_text: baseline(), signature_name: signatureName };
        if (typeof clinicalData === 'function') {
          const cd = clinicalData();
          if (cd !== undefined) reviewBody.clinical_data = cd;
        }
        prepared = await RIS.apiFetch(`/api/studies/${study.id}/report-review`, { method: 'POST', body: reviewBody });
        if (!overlay.isConnected) return;
        // WYSIWYG review: show the frozen review PDF itself (report pages + exam
        // image pages + attached PDF pages, with the server fonts and signature),
        // page by page via pdf.js. These are the exact bytes that approval archives
        // and every printer prints, so what the doctor reviews is what comes out of
        // the printer — not a second HTML re-rendering of the report. The discrete
        // HTML pages below remain only as a fallback when the PDF viewer cannot run,
        // so the dialog still works and printing stays one click.
        try {
          if (typeof RIS.renderPdfPages === 'function' && prepared.url) {
            const loading = overlay.querySelector('[data-loading]');
            previewCanvases = await RIS.renderPdfPages(prepared.url, { onPage: (canvas, number, total) => {
              if (!overlay.isConnected) return;
              const section = document.createElement('section');
              section.className = 'print-page';
              section.style.setProperty('--page-width', `${canvas.dataset.pageWidthMm || 210}mm`);
              section.appendChild(canvas);
              previewHost.appendChild(section);
              if (loading && !loading.hidden) loading.textContent = `جاري تجهيز صفحة المعاينة ${number} من ${total}…`;
            } });
            if (!previewCanvases.length) throw new Error('النسخة المعتمدة بلا صفحات.');
            previewMode = 'pdf';
          }
        } catch (_) {
          // PDF viewing unavailable (old browser, blocked module worker) or the
          // file could not be rendered: clear partial pages and fall back below.
          previewCanvases = null;
          previewMode = 'html';
          previewHost.innerHTML = '';
        }
        if (previewMode !== 'pdf') {
          const previewStudy = { ...study, report_text: latestReport };
          try {
            if (typeof RIS.paginateConfiguredReport === 'function') {
              const pages = await RIS.paginateConfiguredReport(previewStudy, signatureName);
              previewHtml = `<div class="alamal-a4-document">${pages.map((p) => p.outerHTML).join('')}</div>`;
            } else {
              previewHtml = RIS.buildA4ReportHtml(previewStudy, signatureName);
            }
          } catch (_) {
            // Layout measurement unavailable (e.g. headless test env): fall back to
            // a single-sheet HTML preview so the dialog still works and printing is possible.
            previewHtml = RIS.buildA4ReportHtml(previewStudy, signatureName);
          }
          previewHost.innerHTML = previewHtml;
        }
        overlay.querySelector('[data-loading]').hidden = true;
        printPreviewBtn.hidden = false;
        overlay.querySelector('[data-summary]').textContent = previewMode === 'pdf'
          ? `${prepared.page_count} صفحة · نسخة الاعتماد نفسها (التقرير والصور والمرفقات) — المعاينة مطابقة تماماً لما سيُطبع`
          : `${prepared.page_count} صفحة · التقرير + الصور + PDF · نسخة للمراجعة قبل الاعتماد`;
        check.disabled = false;
        if (autoOutbox) autoOutbox.disabled = false;
      } catch (err) {
        error.textContent = err.message || 'تعذر تجهيز المعاينة النهائية.';
        overlay.querySelector('[data-loading]').textContent = 'لم يتم إنشاء المعاينة. أغلق النافذة وحاول مجددًا بعد معالجة الخطأ.';
        overlay.querySelector('[data-summary]').textContent = 'لم يتم اعتماد التقرير أو فتح الطباعة؛ مسودتك لم تتغير.';
      }
      finally { busy = false; }
      printPreviewBtn.addEventListener('click', () => {
        if (previewMode === 'pdf' && previewCanvases && previewCanvases.length) {
          if (typeof RIS.printCanvasPages === 'function') {
            RIS.printCanvasPages(previewCanvases).catch(err => RIS.showToast(err && err.message ? err.message : 'تعذر الطباعة.', 'error'));
          } else {
            RIS.showToast?.('مكوّن الطباعة غير متاح؛ حدّث الصفحة (Ctrl+F5) ثم أعد المحاولة.', 'warning');
          }
          return;
        }
        if (!previewHtml) return;
        RIS.executePrint(previewHtml, 'report');
      });
      check.addEventListener('change', () => { approve.disabled = !check.checked; });
      approve.addEventListener('click', async () => {
        if (!prepared || busy || !check.checked) return;
        if (current()?.id !== study.id || html() !== latestReport || signature() !== signatureName) { error.textContent = 'تغير التقرير أو اسم التوقيع؛ أغلق النافذة وأعد المعاينة.'; approve.disabled = true; return; }
        // Reserve a tab during the gesture; never lose a successful archive to a popup blocker.
        const printWindow = window.open('about:blank', '_blank');
        if (printWindow) { printWindow.opener = null; printWindow.document.title = 'جاري حفظ النسخة المعتمدة'; }
        busy = true; approve.disabled = true; check.disabled = true;
        if (autoOutbox) autoOutbox.disabled = true;
        approve.textContent = 'جاري الاعتماد والحفظ الآمن…';
        try {
          const putBody = { status: 'completed', report_text: latestReport, expected_report_text: baseline(), review_id: prepared.id, signature_name: signatureName };
          if (typeof clinicalData === 'function') {
            const cd = clinicalData();
            if (cd !== undefined) putBody.clinical_data = cd;
          }
          if (autoOutbox && autoOutbox.checked) putBody.auto_queue_whatsapp = true;
          const updated = await RIS.apiFetch(`/api/studies/${study.id}/report`, { method: 'PUT', body: putBody });
          if (printWindow) printWindow.location.replace(RIS.approvedPrintUrl(updated));
          await onApproved(updated);
          busy = false; close();
          const waSuffix = updated && updated.whatsapp_outbox && updated.whatsapp_outbox.queued ? ' وتم تجهيزه في صندوق واتساب.' : '';
          RIS.showToast((printWindow ? 'تم اعتماد وأرشفة ملف PDF النهائي وفتحه للطباعة الفورية.' : 'تم الاعتماد والأرشفة. المتصفح منع نافذة الطباعة؛ استخدم فتح النسخة المعتمدة.') + waSuffix, 'success', 7000);
        } catch (err) {
          printWindow?.close(); error.textContent = err.message;
          // A response could be lost after commit. Reload instead of blindly approving again.
          approve.textContent = 'أغلق وحدث الحالة قبل إعادة المحاولة';
        } finally { busy = false; }
      });
    }
    return { choose, review, finalizeDirect };
  }

  const DATE_FILTER_PRESETS = Object.freeze(['today', 'yesterday', 'last_7_days', 'all']);
  const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

  function normalizeDateFilter(rawDate, customDate = '') {
    const val = String(rawDate || '').trim();
    if (val === 'custom') {
      const cleanCustom = String(customDate || '').trim();
      return ISO_DATE_RE.test(cleanCustom) ? cleanCustom : 'today';
    }
    if (DATE_FILTER_PRESETS.includes(val)) return val;
    if (ISO_DATE_RE.test(val)) return val;
    return 'today';
  }

  function describeDateFilterLabel(rawDate, customDate = '') {
    const effective = normalizeDateFilter(rawDate, customDate);
    if (effective === 'today') return 'اليوم';
    if (effective === 'yesterday') return 'أمس';
    if (effective === 'last_7_days') return 'آخر 7 أيام';
    if (effective === 'all') return 'الكل';
    return effective;
  }

  function buildWorklistQuery({
    dateFilter = 'today',
    customDate = '',
    statusFilter = '',
    modalityFilter = '',
    performingProviderId = '',
    isAdmin = false,
    searchQuery = ''
  } = {}) {
    const params = new URLSearchParams();
    const effectiveDate = normalizeDateFilter(dateFilter, customDate);
    params.set('date', effectiveDate);

    const status = String(statusFilter || '').trim();
    if (status === 'pending') {
      params.set('status', 'pending');
    } else if (status === 'ready_for_review') {
      params.set('status', 'review_queue');
    } else if (status === 'completed') {
      params.set('status', 'completed');
    }

    const mod = String(modalityFilter || '').trim();
    if (mod) {
      params.set('modality', mod);
    }

    const prov = String(performingProviderId || '').trim();
    if (isAdmin && prov) {
      params.set('performing_provider_id', prov);
    }

    const q = String(searchQuery || '').trim();
    if (q) {
      params.set('q', q);
    }

    return params.toString();
  }

  function bindDateFilterToolbar({
    root = document,
    initialFilter = 'today',
    initialCustomDate = '',
    onChange = null
  } = {}) {
    const state = {
      dateFilter: DATE_FILTER_PRESETS.includes(initialFilter)
        ? initialFilter
        : (ISO_DATE_RE.test(String(initialCustomDate || initialFilter)) ? 'custom' : 'today'),
      customDate: ISO_DATE_RE.test(String(initialCustomDate || ''))
        ? String(initialCustomDate)
        : (ISO_DATE_RE.test(String(initialFilter || '')) ? String(initialFilter) : '')
    };

    const getButtons = () => Array.from(root.querySelectorAll('.doc-date-btn[data-doc-date]'));
    const getDateInput = () => root.getElementById ? root.getElementById('docCustomDateInput') : root.querySelector('#docCustomDateInput');
    const getBadge = () => root.getElementById ? root.getElementById('docActiveDateBadge') : root.querySelector('#docActiveDateBadge');

    function syncUI() {
      const effective = normalizeDateFilter(state.dateFilter, state.customDate);
      const isCustom = state.dateFilter === 'custom' && ISO_DATE_RE.test(state.customDate);
      getButtons().forEach((btn) => {
        const active = !isCustom && btn.dataset.docDate === effective;
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
        btn.className = active
          ? 'doc-date-btn py-1 px-1.5 text-[11px] font-bold rounded-lg bg-teal-600 text-white shadow-sm transition-colors'
          : 'doc-date-btn py-1 px-1.5 text-[11px] font-medium rounded-lg text-slate-400 hover:text-white transition-colors';
      });
      const dateInput = getDateInput();
      if (dateInput) {
        if (!isCustom && dateInput.value) dateInput.value = '';
        else if (isCustom && dateInput.value !== state.customDate) dateInput.value = state.customDate;
        dateInput.classList.toggle('border-teal-400', isCustom);
        dateInput.classList.toggle('ring-1', isCustom);
        dateInput.classList.toggle('ring-teal-500/40', isCustom);
        dateInput.classList.toggle('border-slate-700', !isCustom);
      }
      const badge = getBadge();
      if (badge) {
        badge.textContent = describeDateFilterLabel(state.dateFilter, state.customDate);
      }
    }

    function setDateFilter(nextFilter, nextCustomDate = '', { silent = false } = {}) {
      if (ISO_DATE_RE.test(String(nextFilter || '').trim())) {
        state.dateFilter = 'custom';
        state.customDate = String(nextFilter).trim();
      } else if (nextFilter === 'custom' && ISO_DATE_RE.test(String(nextCustomDate || '').trim())) {
        state.dateFilter = 'custom';
        state.customDate = String(nextCustomDate).trim();
      } else if (DATE_FILTER_PRESETS.includes(nextFilter)) {
        state.dateFilter = nextFilter;
        state.customDate = '';
      } else {
        state.dateFilter = 'today';
        state.customDate = '';
      }
      syncUI();
      if (!silent && typeof onChange === 'function') {
        onChange(getState());
      }
      return getState();
    }

    function getState() {
      const effectiveDate = normalizeDateFilter(state.dateFilter, state.customDate);
      return {
        dateFilter: state.dateFilter,
        customDate: state.customDate,
        effectiveDate,
        label: describeDateFilterLabel(state.dateFilter, state.customDate)
      };
    }

    getButtons().forEach((btn) => {
      btn.addEventListener('click', () => {
        setDateFilter(btn.dataset.docDate || 'today');
      });
    });

    const dateInput = getDateInput();
    if (dateInput) {
      dateInput.addEventListener('change', () => {
        const val = String(dateInput.value || '').trim();
        if (ISO_DATE_RE.test(val)) {
          setDateFilter('custom', val);
        } else {
          setDateFilter('today');
        }
      });
    }

    syncUI();
    return { getState, setDateFilter, syncUI };
  }

  window.RISDoctorWorkflow = {
    create,
    DATE_FILTER_PRESETS,
    normalizeDateFilter,
    describeDateFilterLabel,
    buildWorklistQuery,
    bindDateFilterToolbar
  };
})();
