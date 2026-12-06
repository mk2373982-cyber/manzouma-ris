(function () {
  'use strict';
  const status = document.getElementById('printStatus');
  const print = document.getElementById('printButton');
  const waOutbox = document.getElementById('whatsappOutboxButton');
  const retry = document.getElementById('retryButton');
  let loadedStudy = null;
  print.addEventListener('click', () => window.print());
  retry.addEventListener('click', () => window.location.reload());
  if (waOutbox) {
    waOutbox.addEventListener('click', async () => {
      if (!loadedStudy || waOutbox.disabled) return;
      const originalLabel = waOutbox.textContent;
      waOutbox.disabled = true;
      waOutbox.textContent = 'جاري الإضافة لصندوق واتساب…';
      try {
        const meRes = await fetch('/api/me', { cache: 'no-store' });
        if (!meRes.ok) throw new Error('انتهت الجلسة؛ أعد تسجيل الدخول.');
        const me = await meRes.json();
        const outboxRes = await fetch('/api/whatsapp-outbox/from-study', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-CSRF-Token': me.csrf_token || ''
          },
          body: JSON.stringify({ study_id: Number(loadedStudy.id), recipient: 'patient' })
        });
        const payload = await outboxRes.json().catch(() => ({}));
        if (!outboxRes.ok) throw new Error(payload.error || 'تعذر إضافة الملف لصندوق واتساب.');
        waOutbox.textContent = payload.duplicate ? 'مضاف مسبقاً في صندوق واتساب ✓' : 'تمت الإضافة لصندوق واتساب ✓';
      } catch (err) {
        status.textContent = err.message;
        waOutbox.disabled = false;
        waOutbox.textContent = originalLabel;
      }
    });
  }
  async function load() {
    let pdf;
    try {
      const query = new URLSearchParams(window.location.search);
      const id = query.get('study'), revision = query.get('revision');
      if (!/^[1-9]\d*$/.test(id || '') || !/^[a-f0-9-]{36}$/.test(revision || '')) throw new Error('رابط الطباعة غير صالح.');
      const response = await fetch(`/api/studies/${id}`, { cache:'no-store' });
      if (!response.ok) throw new Error('تعذر الوصول إلى الحالة. تأكد من تسجيل الدخول والصلاحيات.');
      const study = await response.json();
      if (study.status !== 'completed' || study.approved_pdf_revision !== revision) throw new Error('النسخة المطلوبة غير معتمدة أو تغيرت؛ أعد فتحها من ملف المريض.');
      loadedStudy = { ...study, id: Number(study.id) || Number(id) };
      const url = `/api/studies/${id}/approved-pdf?v=${encodeURIComponent(revision)}`;
      const link = document.getElementById('pdfLink'); link.href = study.comprehensive_pdf_url; link.hidden = false;
      const file = await fetch(url, { cache:'no-store' });
      if (!file.ok) throw new Error('ملف النسخة المعتمدة غير متاح.');
      const pdfjs = await import('/vendor/pdfjs/pdf.min.mjs');
      pdfjs.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/pdf.worker.min.mjs';
      pdf = await pdfjs.getDocument({ data:new Uint8Array(await file.arrayBuffer()), isEvalSupported:false, cMapUrl:'/vendor/pdfjs/cmaps/', cMapPacked:true, standardFontDataUrl:'/vendor/pdfjs/standard_fonts/' }).promise;
      const container = document.getElementById('pages');
      for (let number = 1; number <= pdf.numPages; number++) {
        status.textContent = `تجهيز الصفحة ${number} من ${pdf.numPages}…`;
        const page = await pdf.getPage(number);
        // Render the stored PDF, never HTML. Bound resolution on very large studies.
        const viewport = page.getViewport({ scale:pdf.numPages > 30 ? 1.5 : 2 });
        const section = document.createElement('section'); section.className = 'print-page';
        section.style.setProperty('--page-width', `${page.getViewport({scale:1}).width / 72 * 25.4}mm`);
        const canvas = document.createElement('canvas');
        // PDF glyph positions are already resolved, including Arabic. Do not
        // let the surrounding RTL UI reorder encoded font glyphs a second time.
        canvas.dir = 'ltr';
        canvas.width = Math.ceil(viewport.width); canvas.height = Math.ceil(viewport.height);
        canvas.setAttribute('aria-label', `صفحة ${number}`);
        section.append(canvas); container.append(section);
        const context = canvas.getContext('2d');
        context.direction = 'ltr';
        await page.render({canvasContext:context,viewport}).promise;
        page.cleanup();
      }
      status.textContent = `${study.full_name} · ملف ${study.patient_code} · ${pdf.numPages} صفحة · نسخة معتمدة`;
      document.title = `طباعة ${study.patient_code} — ${study.study_name}`;
      print.disabled = false;
      if (waOutbox && study.phone) waOutbox.hidden = false;
      if (query.get('auto') === '1') requestAnimationFrame(() => requestAnimationFrame(() => window.print()));
    } catch (error) { status.textContent = error.message; retry.hidden = false; }
    finally { if (pdf) await pdf.destroy(); }
  }
  void load();
})();
