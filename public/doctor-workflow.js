/* global RIS */
(function () {
  'use strict';
  function create({ current, html, baseline, signature = () => undefined, exportWord, onApproved }) {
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
        const focusable = [...overlay.querySelectorAll('button:not(:disabled), input, a[href], iframe')];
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
      const { overlay, close } = dialog('كيف تود كتابة التقرير؟', `<div class="workflow-patient"><strong>${RIS.escapeHtml(study.full_name)}</strong><span>ملف ${RIS.escapeHtml(study.patient_code)} · ${RIS.escapeHtml(study.study_name)}</span></div>
        <div class="workflow-choices"><button type="button" data-editor="system"><span class="workflow-choice-icon">Aa</span><strong>محرر النظام</strong><small>ابدأ فوراً أو أكمل مسودتك، مع قوالب وتاريخ المريض بجانبك.</small></button>
        <button type="button" data-editor="word"><span class="workflow-choice-icon">W</span><strong>Microsoft Word</strong><small>نزّل التقرير بفورمة المركز وبيانات الحالة، حرّره في Word ثم ارفع DOCX هنا.</small></button></div>
        <p class="workflow-note">بعد الكتابة: أضف الصور وPDF ← راجع الملف كاملاً ← اعتمد واحفظ وافتح الطباعة.</p>`);
      overlay.querySelector('[data-editor="system"]').addEventListener('click', () => { close(); document.getElementById('reportEditor')?.focus(); });
      overlay.querySelector('[data-editor="word"]').addEventListener('click', () => { close(); exportWord(); });
    }
    async function review() {
      const study = current();
      if (!study || busy) return;
      if (study.status === 'completed') { RIS.openApprovedPrint(study); return; }
      if (study.status === 'cancelled') return;
      const report = html();
      const signatureName = signature();
      if (signatureName !== undefined && !signatureName.trim()) return RIS.showToast('اكتب اسم الطبيب في التوقيع أولاً.', 'warning');
      if (!document.getElementById('reportEditor').textContent.trim()) return RIS.showToast('اكتب التقرير أو ارفع ملف Word أولاً.', 'warning');
      const { overlay, close } = dialog('المراجعة النهائية للملف الموحد', `<div class="workflow-review-info"><strong>${RIS.escapeHtml(study.full_name)} · ملف ${RIS.escapeHtml(study.patient_code)}</strong><span data-summary>جاري تجهيز التقرير والصور ومرفقات PDF…</span></div>
        <div class="workflow-preview"><div class="workflow-preview-bar"><p data-loading role="status">جاري تجهيز نسخة واحدة للمراجعة والأرشفة والطباعة…</p><button type="button" data-print-preview class="doc-approve-btn" hidden>طباعة المعاينة</button></div><div data-preview class="workflow-preview-pages" aria-label="معاينة صفحات التقرير"></div></div>
        <footer class="workflow-review-footer"><p data-error role="alert"></p><label><input type="checkbox" data-reviewed disabled> راجعت جميع الصفحات وبيانات المريض والمرفقات وأوافق على اعتماد هذه النسخة.</label><div class="workflow-review-actions"><button type="button" data-approve disabled class="doc-approve-btn">اعتماد وحفظ وفتح الطباعة</button></div><small>يتم حفظ النسخة المعروضة نفسها أولاً، ثم فتحها للطباعة. إلغاء الطباعة لا يلغي الاعتماد، ولا يمكن للمتصفح تأكيد خروج الورق.</small></footer>`, true);
      const error = overlay.querySelector('[data-error]');
      const approve = overlay.querySelector('[data-approve]');
      const check = overlay.querySelector('[data-reviewed]');
      const previewHost = overlay.querySelector('[data-preview]');
      const printPreviewBtn = overlay.querySelector('[data-print-preview]');
      let prepared;
      let previewHtml = '';
      let previewMode = 'html';
      let previewCanvases = null;
      busy = true;
      try {
        prepared = await RIS.apiFetch(`/api/studies/${study.id}/report-review`, { method: 'POST', body: { report_text: report, expected_report_text: baseline(), signature_name: signatureName } });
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
          try {
            if (typeof RIS.paginateConfiguredReport === 'function') {
              const pages = await RIS.paginateConfiguredReport(study, signatureName);
              previewHtml = `<div class="alamal-a4-document">${pages.map((p) => p.outerHTML).join('')}</div>`;
            } else {
              previewHtml = RIS.buildA4ReportHtml(study, signatureName);
            }
          } catch (_) {
            // Layout measurement unavailable (e.g. headless test env): fall back to
            // a single-sheet HTML preview so the dialog still works and printing is possible.
            previewHtml = RIS.buildA4ReportHtml(study, signatureName);
          }
          previewHost.innerHTML = previewHtml;
        }
        overlay.querySelector('[data-loading]').hidden = true;
        printPreviewBtn.hidden = false;
        overlay.querySelector('[data-summary]').textContent = previewMode === 'pdf'
          ? `${prepared.page_count} صفحة · نسخة الاعتماد نفسها (التقرير والصور والمرفقات) — المعاينة مطابقة تماماً لما سيُطبع`
          : `${prepared.page_count} صفحة · التقرير + الصور + PDF · نسخة للمراجعة قبل الاعتماد`;
        check.disabled = false;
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
        if (current()?.id !== study.id || html() !== report || signature() !== signatureName) { error.textContent = 'تغير التقرير أو اسم التوقيع؛ أغلق النافذة وأعد المعاينة.'; approve.disabled = true; return; }
        // Reserve a tab during the gesture; never lose a successful archive to a popup blocker.
        const printWindow = window.open('about:blank', '_blank');
        if (printWindow) { printWindow.opener = null; printWindow.document.title = 'جاري حفظ النسخة المعتمدة'; }
        busy = true; approve.disabled = true; check.disabled = true;
        approve.textContent = 'جاري الاعتماد والحفظ الآمن…';
        try {
          const updated = await RIS.apiFetch(`/api/studies/${study.id}/report`, { method: 'PUT', body: { status: 'completed', report_text: report, expected_report_text: baseline(), review_id: prepared.id, signature_name: signatureName } });
          if (printWindow) printWindow.location.replace(RIS.approvedPrintUrl(updated));
          await onApproved(updated);
          busy = false; close();
          RIS.showToast(printWindow ? 'تم اعتماد وأرشفة نفس النسخة وفتحها للطباعة. أصبحت متاحة للاستقبال.' : 'تم الاعتماد والأرشفة. المتصفح منع نافذة الطباعة؛ استخدم فتح النسخة المعتمدة.', 'success', 7000);
        } catch (err) {
          printWindow?.close(); error.textContent = err.message;
          // A response could be lost after commit. Reload instead of blindly approving again.
          approve.textContent = 'أغلق وحدث الحالة قبل إعادة المحاولة';
        } finally { busy = false; }
      });
    }
    return { choose, review };
  }
  window.RISDoctorWorkflow = { create };
})();
