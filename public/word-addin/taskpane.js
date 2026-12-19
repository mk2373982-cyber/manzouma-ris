(function () {
  'use strict';

  const state = {
    mode: 'officejs', // 'companion' (Local COM Bridge) | 'officejs' (Word.run)
    bridgePort: null,
    bridgeUrl: '',
    // Session-scoped credential for the local COM bridge (per helper session,
    // minted by the Word Helper — never the RIS launch token). Presented as
    // the X-Manzouma-Bridge-Token header on every bridge call; the SSE stream
    // passes it as a query parameter because EventSource cannot set headers.
    bridgeToken: '',
    studyId: null,
    launchToken: '',
    serverUrl: '',
    study: null,
    doctor: null,
    templates: { personal: [], center: [] },
    priorStudies: [],
    patientRecord: null,
    recordPermissions: {},
    recordTab: 'card',
    activeTab: 'templates',
    templateScope: 'personal',
    modalityFilter: '',
    printPdfUrl: '',
    printViewUrl: '',
    facility: null,
    sseSource: null,
    bridgeSseSource: null,
    recognition: null,
    isDictating: false,
    toastTimer: null,
    busy: false
  };

  function byId(id) {
    return document.getElementById(id);
  }

  function escapeHtml(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // Arabic study names entered at reception are shown to the doctor in English
  // (shared dictionary served at /clinical-terms.js).
  function examNameEn(value) {
    const terms = window.RISClinicalTerms;
    return terms && typeof terms.toEnglishExamName === 'function'
      ? terms.toEnglishExamName(value)
      : String(value ?? '');
  }

  function htmlToPlainText(html) {
    const raw = String(html || '');
    if (!raw) return '';
    const tmp = document.createElement('div');
    tmp.innerHTML = raw
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(?:p|div|li|h[1-6]|tr)>/gi, '\n');
    return String(tmp.textContent || tmp.innerText || '')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function showToast(message, type) {
    const el = byId('addinToast');
    if (!el) return;
    el.textContent = String(message || '');
    el.className = `toast-banner toast-${type || 'info'}`;
    el.hidden = false;
    if (state.toastTimer) clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => {
      el.hidden = true;
    }, 3600);
  }

  function setSyncIndicator(online, text) {
    const dot = byId('syncStatusDot');
    const lbl = byId('syncStatusText');
    if (dot) dot.classList.toggle('is-offline', !online);
    if (lbl) lbl.textContent = text;
  }

  function formatDateShort(value) {
    const raw = String(value || '');
    if (!raw) return '—';
    const d = new Date(raw.includes('T') ? raw : `${raw.replace(' ', 'T')}Z`);
    if (Number.isNaN(d.getTime())) return raw.slice(0, 10);
    return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
  }

  // ─── Dynamic Office.js Loader (Skipped in Companion Bridge Mode for instant LAN startup) ─

  function ensureOfficeJsLoadedIfNeeded() {
    if (state.mode === 'companion') return Promise.resolve(false);
    if (window.Office && typeof window.Office.onReady === 'function') {
      return Promise.resolve(true);
    }
    // Only attempt CDN load if hosted inside an Office frame/webview query context
    const qs = window.location.search || '';
    if (!qs.includes('_host_Info') && typeof window.external === 'undefined') {
      return Promise.resolve(false);
    }
    return new Promise((resolve) => {
      let settled = false;
      const done = (ok) => {
        if (settled) return;
        settled = true;
        resolve(ok);
      };
      const timer = setTimeout(() => done(false), 2500);
      const script = document.createElement('script');
      script.src = 'https://appsforoffice.microsoft.com/lib/1/hosted/office.js';
      script.crossOrigin = 'anonymous';
      script.onload = () => {
        clearTimeout(timer);
        done(true);
      };
      script.onerror = () => {
        clearTimeout(timer);
        done(false);
      };
      document.head.appendChild(script);
    });
  }

  // ─── Local COM Bridge Client (http://127.0.0.1:<bridgePort>) ──────────────

  function timeoutSignal(ms) {
    // Win7-compatible: AbortSignal.timeout may not exist in older WebViews.
    const controller = new AbortController();
    const timer = setTimeout(() => { try { controller.abort(); } catch (_) { /* ignore */ } }, ms);
    return { signal: controller.signal, cancel: () => clearTimeout(timer) };
  }

  // The abort signal makes a real browser cancel the network op; the race
  // guarantees the await settles even if a fetch implementation ignores the
  // signal (old WebViews, test stubs). Never limits editing time — every
  // call is a discrete HTTP request, not the editing session.
  function withDeadline(promise, ms) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const err = new Error('انتهت مهلة الاتصال — تحقق من الشبكة ثم حاول مرة أخرى.');
        err.name = 'TimeoutError';
        reject(err);
      }, ms);
      Promise.resolve(promise).then(
        (value) => { clearTimeout(timer); resolve(value); },
        (err) => { clearTimeout(timer); reject(err); }
      );
    });
  }

  async function bridgeFetch(endpoint, options) {
    const opts = options || {};
    if (!state.bridgeUrl) {
      throw new Error('جسر الاتصال المحلي مع Word غير مفعّل.');
    }
    const headers = { ...(opts.headers || {}) };
    if (opts.jsonBody !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    if (state.bridgeToken) {
      headers['X-Manzouma-Bridge-Token'] = state.bridgeToken;
    }
    // ABSOLUTE deadline on the loopback bridge call — a wedged Word COM
    // session must surface as an error, never as a permanently disabled
    // taskpane. Save/print calls pass a larger explicit timeout.
    const timeoutMs = Math.max(1000, Number(opts.timeoutMs) || 20000);
    const { signal, cancel } = timeoutSignal(timeoutMs);
    let response;
    let data;
    try {
      // The deadline covers the ENTIRE exchange — connect, response headers
      // AND the body read (not just the headers). A wedged Word COM session
      // that sends headers but never finishes the body now surfaces as an
      // error; Save/Print catch it and reset busy state via their finally
      // blocks, so the taskpane stays usable without a page reload.
      const result = await withDeadline((async () => {
        const res = await fetch(`${state.bridgeUrl}${endpoint}`, {
          method: opts.method || 'GET',
          headers,
          body: opts.jsonBody !== undefined ? JSON.stringify(opts.jsonBody) : undefined,
          signal
        });
        const payload = await res.json().catch(() => ({}));
        return { res, payload };
      })(), timeoutMs);
      response = result.res;
      data = result.payload;
    } catch (err) {
      cancel();
      if (err && (err.name === 'AbortError' || err.name === 'TimeoutError')) {
        throw new Error('انتهت مهلة الاتصال بجسر Word المحلي — تأكد أن مستند Word ما زال مفتوحاً ثم حاول مرة أخرى.');
      }
      throw err;
    }
    cancel();
    if (response.status === 401) {
      // The bridge never relaxes its session-token authentication. A 401 here
      // means this add-in page did not present the session bridge token —
      // almost always because the Word Helper was upgraded before the
      // MedCore server that serves this page (server-first upgrade order).
      throw new Error('رفض الجسر المحلي الطلب (401): رمز جلسة الجسر مفقود أو غير صالح. إذا كنت قد رقّيت مساعد Word قبل خادم MedCore فحدّث الخادم أولاً ثم أعد فتح التقرير.');
    }
    if (!response.ok) {
      throw new Error((data && data.error) || `تعذر التواصل مع مستند Word المفتوح (${response.status}).`);
    }
    return data;
  }

  // ─── Hybrid Word Document Bridge (Companion COM Bridge OR Office.js Word.run) ─

  async function readCustomPropertiesFromWord() {
    if (state.mode === 'companion') return {};
    if (typeof window.Word === 'undefined' || typeof window.Word.run !== 'function') {
      return {};
    }
    try {
      return await window.Word.run(async (context) => {
        const customProps = context.document.properties.customProperties;
        customProps.load('items');
        await context.sync();
        const found = {};
        const items = Array.isArray(customProps.items) ? customProps.items : [];
        for (const prop of items) {
          if (prop && prop.key) {
            found[prop.key] = String(prop.value ?? '');
          }
        }
        return found;
      });
    } catch {
      return {};
    }
  }

  async function insertTextAtWordCursor(textToInsert) {
    const text = String(textToInsert || '');
    if (!text) return false;

    if (state.mode === 'companion') {
      await bridgeFetch('/insert-text', {
        method: 'POST',
        jsonBody: { text, replaceAll: false }
      });
      return true;
    }

    if (typeof window.Word === 'undefined' || typeof window.Word.run !== 'function') {
      return false;
    }
    await window.Word.run(async (context) => {
      const loc = (window.Word.InsertLocation && window.Word.InsertLocation.replace) || 'Replace';
      const sel = context.document.getSelection();
      const insertedRange = sel.insertText(text, loc);
      if (insertedRange && typeof insertedRange.select === 'function') {
        const endMode = (window.Word.SelectionMode && window.Word.SelectionMode.end) || 'End';
        insertedRange.select(endMode);
      }
      await context.sync();
    });
    return true;
  }

  async function insertHtmlIntoWord(htmlContent, plainFallback, replaceBody) {
    if (state.mode === 'companion') {
      const textPayload = String(plainFallback || '').trim() || htmlToPlainText(htmlContent);
      if (!textPayload) return false;
      await bridgeFetch('/insert-text', {
        method: 'POST',
        jsonBody: { text: `${textPayload}\n`, replaceAll: Boolean(replaceBody) }
      });
      return true;
    }

    if (typeof window.Word === 'undefined' || typeof window.Word.run !== 'function') {
      return false;
    }
    await window.Word.run(async (context) => {
      const target = replaceBody ? context.document.body : context.document.getSelection();
      const loc = (window.Word.InsertLocation && window.Word.InsertLocation.replace) || 'Replace';
      if (typeof target.insertHtml === 'function' && htmlContent) {
        target.insertHtml(htmlContent, loc);
      } else {
        target.insertText(plainFallback || htmlToPlainText(htmlContent), loc);
      }
      await context.sync();
    });
    return true;
  }

  async function getSelectedTextInWord() {
    if (state.mode === 'companion') {
      const docState = await bridgeFetch('/document-text');
      return String(docState.selectedText || '').trim();
    }

    if (typeof window.Word === 'undefined' || typeof window.Word.run !== 'function') {
      return '';
    }
    return window.Word.run(async (context) => {
      const selection = context.document.getSelection();
      selection.load('text');
      await context.sync();
      return String(selection.text || '').trim();
    });
  }

  async function getWordDocumentContent() {
    if (state.mode === 'companion') {
      const docState = await bridgeFetch('/document-text');
      return {
        text: String(docState.text || ''),
        html: ''
      };
    }

    if (typeof window.Word === 'undefined' || typeof window.Word.run !== 'function') {
      return { text: '', html: '' };
    }
    return window.Word.run(async (context) => {
      const body = context.document.body;
      body.load('text');
      let htmlResult = null;
      if (typeof body.getHtml === 'function') {
        htmlResult = body.getHtml();
      }
      await context.sync();
      return {
        text: String(body.text || ''),
        html: htmlResult && typeof htmlResult.value === 'string' ? htmlResult.value : ''
      };
    });
  }

  function getCompressedDocxFromOffice() {
    if (state.mode === 'companion') {
      return Promise.resolve(null);
    }
    return new Promise((resolve) => {
      const doc = window.Office && window.Office.context && window.Office.context.document;
      const fileType = window.Office && window.Office.FileType && window.Office.FileType.Compressed;
      const succeeded = window.Office && window.Office.AsyncResultStatus
        ? window.Office.AsyncResultStatus.Succeeded
        : 'succeeded';
      if (!doc || typeof doc.getFileAsync !== 'function' || !fileType) {
        resolve(null);
        return;
      }
      doc.getFileAsync(fileType, { sliceSize: 65536 }, (result) => {
        if (!result || result.status !== succeeded || !result.value) {
          resolve(null);
          return;
        }
        const file = result.value;
        const sliceCount = file.sliceCount || 0;
        const slices = [];
        let idx = 0;

        function nextSlice() {
          if (idx >= sliceCount) {
            file.closeAsync(() => {});
            const totalLen = slices.reduce((acc, chunk) => acc + chunk.length, 0);
            const merged = new Uint8Array(totalLen);
            let offset = 0;
            for (const chunk of slices) {
              merged.set(chunk, offset);
              offset += chunk.length;
            }
            resolve(merged);
            return;
          }
          file.getSliceAsync(idx, (sliceRes) => {
            if (!sliceRes || sliceRes.status !== succeeded || !sliceRes.value) {
              file.closeAsync(() => {});
              resolve(null);
              return;
            }
            const data = sliceRes.value.data;
            const arr = data instanceof Uint8Array
              ? data
              : (Array.isArray(data) ? Uint8Array.from(data) : new Uint8Array(data));
            slices.push(arr);
            idx += 1;
            nextSlice();
          });
        }
        nextSlice();
      });
    });
  }

  async function expandSnippetsInWordBody() {
    const allSnippets = window.ManzoumaSnippets ? window.ManzoumaSnippets.getAllSnippets() : [];
    if (!allSnippets.length) return 0;

    if (state.mode === 'companion') {
      const out = await bridgeFetch('/expand-codes', {
        method: 'POST',
        jsonBody: { snippets: allSnippets }
      });
      return Number(out.replacedCount || 0);
    }

    if (typeof window.Word === 'undefined' || typeof window.Word.run !== 'function') {
      return 0;
    }

    return window.Word.run(async (context) => {
      const searchBatches = allSnippets.map((snippet) => {
        const matches = context.document.body.search(snippet.code, { matchCase: false, matchWholeWord: false });
        matches.load('items');
        return { snippet, matches };
      });
      await context.sync();

      const loc = (window.Word.InsertLocation && window.Word.InsertLocation.replace) || 'Replace';
      let replacedCount = 0;
      for (const batch of searchBatches) {
        const items = Array.isArray(batch.matches.items) ? batch.matches.items : [];
        for (const item of items) {
          item.insertText(batch.snippet.text, loc);
          replacedCount += 1;
        }
      }
      if (replacedCount > 0) {
        await context.sync();
      }
      return replacedCount;
    });
  }

  // ─── RIS Server API Client ────────────────────────────────────────────────

  async function addinFetch(relativePath, options) {
    const opts = options || {};
    const base = state.serverUrl || window.location.origin;
    const url = `${base}${relativePath}`;
    const headers = { ...(opts.headers || {}) };
    if (state.launchToken) {
      headers.Authorization = `Bearer ${state.launchToken}`;
    }
    if (opts.jsonBody !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    // ABSOLUTE deadline on the RIS server call — a stalled response must
    // surface as a toast, never as a silently dead button. Uploads of large
    // documents pass a larger explicit timeoutMs.
    const timeoutMs = Math.max(1000, Number(opts.timeoutMs) || 30000);
    const { signal, cancel } = timeoutSignal(timeoutMs);
    let response;
    let data;
    try {
      // The deadline covers the ENTIRE exchange — connect, response headers
      // AND the body read (not just the headers). A server that sends
      // headers but never finishes the body now surfaces as an error instead
      // of pinning the busy state forever; callers stay usable without a
      // page reload. Uploads of large documents pass a larger explicit
      // timeoutMs (unchanged).
      const result = await withDeadline((async () => {
        const res = await fetch(url, {
          method: opts.method || 'GET',
          headers,
          credentials: state.launchToken ? 'omit' : 'same-origin',
          signal,
          body: opts.rawBody !== undefined
            ? opts.rawBody
            : (opts.jsonBody !== undefined ? JSON.stringify(opts.jsonBody) : undefined)
        });
        const payload = await res.json().catch(() => ({}));
        return { res, payload };
      })(), timeoutMs);
      response = result.res;
      data = result.payload;
    } catch (err) {
      cancel();
      if (err && (err.name === 'AbortError' || err.name === 'TimeoutError')) {
        throw new Error('انتهت مهلة الاتصال بالسيرفر — تحقق من الشبكة ثم حاول مرة أخرى.');
      }
      throw err;
    }
    cancel();
    if (!response.ok) {
      throw new Error((data && data.error) || `خطأ في الاتصال بالسيرفر (${response.status})`);
    }
    return data;
  }

  // ─── UI Rendering ─────────────────────────────────────────────────────────

  function resolveStageMeta(study) {
    if (!study) return { label: 'غير متصل', cls: 'status-none' };
    if (study.status === 'completed' || study.report_stage === 'final') {
      return { label: 'Final · معتمد ✓', cls: 'status-final' };
    }
    if (study.report_stage === 'partial') {
      return { label: 'Partial · تقرير مبدئي', cls: 'status-partial' };
    }
    if (study.status === 'in_progress' || study.report_stage === 'draft') {
      return { label: 'Draft · مسودة محفوظة', cls: 'status-draft' };
    }
    return { label: 'قيد الكتابة', cls: 'status-none' };
  }

  function renderCaseCard() {
    const s = state.study;
    if (!s) return;

    byId('patientNameLabel').textContent = s.full_name || 'مريض غير مسمى';
    const stageMeta = resolveStageMeta(s);
    const badge = byId('reportStageBadge');
    badge.textContent = stageMeta.label;
    badge.className = `status-badge ${stageMeta.cls}`;

    const normGender = window.ManzoumaClinicalGuard
      ? window.ManzoumaClinicalGuard.normalizeGender(s.gender)
      : 'unknown';
    const genderLabel = normGender === 'male'
      ? 'Male · ذكر'
      : (normGender === 'female' ? 'Female · أنثى' : (s.gender || '—'));
    const ageGenderEl = byId('patientAgeGenderChip');
    ageGenderEl.textContent = `${s.age ?? '—'} Y · ${genderLabel}`;
    ageGenderEl.className = `meta-chip ${normGender === 'male' ? 'gender-male' : (normGender === 'female' ? 'gender-female' : '')}`;

    byId('studyModalityNameChip').textContent = `${s.modality || ''} · ${examNameEn(s.study_name) || ''}`;
    byId('accessionChip').textContent = `${s.patient_code || ''} ${s.accession_number ? `· ${s.accession_number}` : ''}`.trim();

    const sigInput = byId('doctorSignatureInput');
    if (sigInput && !sigInput.value) {
      sigInput.value = s.signed_by_name || (state.doctor && state.doctor.default_signature) || '';
    }

    const isLocked = s.status === 'completed';
    byId('btnActionDraft').disabled = isLocked || state.busy;
    byId('btnActionPartial').disabled = isLocked || state.busy;
    byId('btnActionFinal').disabled = isLocked || state.busy;
    byId('btnActionPrint').disabled = state.busy;
    if (sigInput) sigInput.disabled = isLocked;

    const pacsBtn = byId('openPacsBtn');
    if (pacsBtn) {
      // Single source of truth: imaging department + valid viewer URL.
      updatePacsVisibility();
      pacsBtn.textContent = s.images_ready ? '🩻 صور PACS جاهزة ✓' : '🩻 عارض PACS';
    }
  }

  function renderTemplatesPanel() {
    const personal = Array.isArray(state.templates.personal) ? state.templates.personal : [];
    const center = Array.isArray(state.templates.center) ? state.templates.center : [];

    byId('personalTemplatesCount').textContent = String(personal.length);
    byId('centerTemplatesCount').textContent = String(center.length);
    byId('templatesTotalCount').textContent = String(personal.length + center.length);

    byId('scopePersonalBtn').classList.toggle('is-active', state.templateScope === 'personal');
    byId('scopeCenterBtn').classList.toggle('is-active', state.templateScope === 'center');

    document.querySelectorAll('#templateModalityPills .mod-pill').forEach((pill) => {
      pill.classList.toggle('is-active', (pill.dataset.mod || '') === state.modalityFilter);
    });

    const sourceList = state.templateScope === 'personal' ? personal : center;
    const filtered = state.modalityFilter
      ? sourceList.filter((t) => t.modality === state.modalityFilter)
      : sourceList;

    const container = byId('templatesListContainer');
    if (!filtered.length) {
      container.innerHTML = `<div style="text-align:center; padding:14px 8px; color:#64748b; font-size:11.5px;">
        لا توجد قوالب مطابقة في قسم "${state.templateScope === 'personal' ? 'قوالبي الخاصة' : 'قوالب المركز'}".
        حدد نصاً داخل الوورد واضغط "حفظ النص المحدد كقالب جديد".
      </div>`;
      return;
    }

    container.innerHTML = filtered.map((tpl) => {
      const preview = tpl.plain_text || '';
      return `<article class="item-card" data-tpl-card="${tpl.id}">
        <div class="item-card-head">
          <span class="item-title">${escapeHtml(tpl.title)}</span>
          <span class="meta-chip exam-chip">${escapeHtml(tpl.modality)}</span>
        </div>
        ${preview ? `<p class="item-snippet" dir="auto">${escapeHtml(preview.slice(0, 140))}</p>` : ''}
        <div style="display:flex; gap:5px; margin-top:2px;">
          <button type="button" class="btn btn-final" style="flex:1;" data-tpl-insert="${tpl.id}">إدراج بالمؤشر</button>
          <button type="button" class="btn btn-ghost" data-tpl-replace="${tpl.id}" title="استبدال كامل محتوى التقرير بهذا القالب">استبدال الكل</button>
        </div>
      </article>`;
    }).join('');
  }

  function renderSnippetsPanel() {
    const list = window.ManzoumaSnippets ? window.ManzoumaSnippets.getAllSnippets() : [];
    const container = byId('snippetsListContainer');
    container.innerHTML = list.map((sn) => `
      <article class="item-card">
        <div class="item-card-head">
          <span class="item-title">${escapeHtml(sn.title)}</span>
          <span class="snippet-code">${escapeHtml(sn.code)}</span>
        </div>
        <p class="item-snippet" dir="auto">${escapeHtml(sn.text)}</p>
        <button type="button" class="btn btn-draft" data-snippet-code="${escapeHtml(sn.code)}">
          ⚡ إدراج في موضع المؤشر (${escapeHtml(sn.code)})
        </button>
      </article>
    `).join('');
  }

  function renderPriorsPanel() {
    const priors = Array.isArray(state.priorStudies) ? state.priorStudies : [];
    byId('priorsTotalCount').textContent = String(priors.length);
    const container = byId('priorsListContainer');
    const summaryHeader = byId('priorSummaryHeader');

    if (!priors.length) {
      summaryHeader.textContent = 'لا توجد فحوصات أو تقارير سابقة مسجلة لهذا المريض.';
      container.innerHTML = `<div style="text-align:center; padding:14px 8px; color:#64748b; font-size:11.5px;">
        هذا هو الفحص الأول للمريض في السجل الطبي.
      </div>`;
      return;
    }

    summaryHeader.textContent = `إجمالي التقارير السابقة للمريض: ${priors.length} فحص`;
    container.innerHTML = priors.map((p) => {
      const hasReport = Boolean(p.report_plain_text && p.report_plain_text.trim());
      return `<article class="item-card" data-prior-card="${p.id}">
        <div class="item-card-head">
          <span class="item-title">${escapeHtml(p.modality)} · ${escapeHtml(examNameEn(p.study_name))}</span>
          <span class="meta-chip" dir="ltr">${escapeHtml(formatDateShort(p.created_at))}</span>
        </div>
        <div style="font-size:11px; color:#0f766e; font-weight:700;" dir="auto">
          الملخص: ${escapeHtml(p.summary || 'لا يوجد تقرير نصي')}
        </div>
        ${hasReport ? `<details>
          <summary style="cursor:pointer; font-size:11px; color:#0f3b68; font-weight:700;">عرض النص الكامل للتقرير</summary>
          <div class="prior-full-text" dir="auto" style="margin-top:4px;">${escapeHtml(p.report_plain_text)}</div>
        </details>` : ''}
        <div style="display:flex; gap:5px; margin-top:2px;">
          <button type="button" class="btn btn-draft" style="flex:1;" data-prior-copy="${p.id}" ${hasReport ? '' : 'disabled'}>
            📋 نسخ سريع
          </button>
          <button type="button" class="btn btn-ghost" data-prior-compare="${p.id}">
            + إدراج مقارنة
          </button>
        </div>
      </article>`;
    }).join('');
  }

  function switchActiveTab(tabName) {
    state.activeTab = tabName;
    document.querySelectorAll('[data-addin-tab]').forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.addinTab === tabName);
    });
    byId('panelTemplates').hidden = tabName !== 'templates';
    byId('panelSnippets').hidden = tabName !== 'snippets';
    byId('panelPriors').hidden = tabName !== 'priors';
    const recordPanel = byId('panelRecord');
    if (recordPanel) recordPanel.hidden = tabName !== 'record';
    if (tabName === 'record' && !state.patientRecord) void loadPatientRecord(true);
  }


  // ─── Permanent Patient Record (Smart Helper integration) ──────────────────
  // ONE shared implementation for all licensed facility modes; the sections that
  // matter (radiology reports, lab results, clinic notes, physio sessions,
  // documents) come from the SAME record response, so nothing is duplicated.
  // Every action still depends on the SERVER-enforced permission map: the UI
  // only mirrors it, and a 403 from the API is surfaced to the doctor.

  function hasRecordPermission(key) {
    return Boolean(state.recordPermissions && state.recordPermissions[key]);
  }

  function formatRecordDate(value) {
    if (!value) return '—';
    const raw = String(value);
    const datePart = raw.slice(0, 10);
    return datePart || raw;
  }

  function recordDepartmentLabel(dept) {
    const labels = {
      radiology: 'أشعة',
      lab: 'معمل',
      clinic: 'عيادة',
      physio: 'تأهيل'
    };
    return labels[dept] || dept || '';
  }

  function renderRecordCard() {
    const container = byId('recordCardContent');
    if (!container) return;
    const record = state.patientRecord;
    if (!record) {
      container.innerHTML = '<div class="record-empty">لم يتم تحميل الملف الطبي بعد.</div>';
      return;
    }
    const patient = record.patient || {};
    const summary = record.summary || {};
    byId('recordPatientCode').textContent = patient.patient_code || '—';
    byId('recordPatientName').textContent = patient.full_name || 'بطاقة المريض';
    byId('recordVisitCount').textContent = `${summary.total_visits || 0} زيارة`;

    const rows = [
      ['رقم الملف الدائم', patient.patient_code || '—', true],
      ['السن / النوع', `${patient.age ?? '—'} · ${patient.gender || '—'}`],
      ['الهاتف', patient.phone || '—', true],
      ['الطبيب المحوّل', patient.referring_doctor || '—'],
      ['إجمالي الفحوصات', String(summary.total_examinations ?? 0)],
      ['تقارير معتمدة', String(summary.approved_examinations ?? 0)],
      ['قيد التنفيذ', String(summary.pending_examinations ?? 0)]
    ];
    if (hasRecordPermission('view_attachments')) {
      rows.push(['المستندات المرفقة', String(summary.total_attachments ?? 0)]);
    }
    if (hasRecordPermission('view_clinical_notes')) {
      rows.push(['ملاحظات سريرية', String(summary.total_notes ?? 0)]);
    }

    const departments = summary.departments && typeof summary.departments === 'object'
      ? Object.entries(summary.departments)
      : [];
    const departmentChips = departments.length
      ? `<div class="record-chip-row">${departments.map(([dept, count]) =>
        `<span class="record-chip">${escapeHtml(recordDepartmentLabel(dept))} · ${escapeHtml(String(count))}</span>`).join('')}</div>`
      : '';

    container.innerHTML = `
      <dl style="display:flex; flex-direction:column; gap:5px; margin:0;">
        ${rows.map(([label, value, ltr]) => `
          <div class="record-row">
            <dt>${escapeHtml(label)}</dt>
            <dd ${ltr ? 'dir="ltr"' : ''}>${escapeHtml(String(value))}</dd>
          </div>`).join('')}
      </dl>
      ${departmentChips}
      ${renderRecordNotesSection()}
    `;

    const form = byId('recordNoteForm');
    if (form) form.hidden = !hasRecordPermission('add_clinical_notes');
    updateRecordPermissionHints();
  }

  // Notes are shown inside the card pane: they are the classic "card" content
  // (history / diagnosis / plan). Nothing is mandatory; a body alone is enough.
  function renderRecordNotesSection() {
    if (!hasRecordPermission('view_clinical_notes')) {
      return '<div class="record-empty">عرض الملاحظات السريرية غير مصرّح لحسابك.</div>';
    }
    const notes = Array.isArray(state.patientRecord && state.patientRecord.notes)
      ? state.patientRecord.notes
      : [];
    if (!notes.length) {
      return '<div class="record-empty">لا توجد ملاحظات سريرية مسجلة بعد. يمكنك إضافة أول ملاحظة من النموذج أدناه.</div>';
    }
    const typeLabels = {
      clinical_note: 'ملاحظة سريرية',
      medical_history: 'تاريخ مرضي',
      diagnosis: 'تشخيص',
      treatment_plan: 'خطة علاج',
      follow_up: 'متابعة'
    };
    return `
      <div class="record-section-title">الملاحظات السريرية (${escapeHtml(String(notes.length))})</div>
      <div class="record-stack">${notes.map((note) => {
        const statusChip = note.status === 'corrected'
          ? '<span class="record-chip is-warn">مصححة — نسخة سابقة</span>'
          : (note.study_approved ? '<span class="record-chip is-muted">مرتبطة بتقرير معتمد</span>' : '');
        const fields = note.specialty_fields && typeof note.specialty_fields === 'object'
          ? Object.values(note.specialty_fields).filter(Boolean).map((v) => escapeHtml(String(v)))
          : [];
        return `
          <article class="record-entry">
            <div class="record-entry-head">
              <span>${escapeHtml(note.title || typeLabels[note.note_type] || 'ملاحظة')}</span>
              <span class="record-entry-meta">${escapeHtml(formatRecordDate(note.created_at))}</span>
            </div>
            <div class="record-chip-row" style="margin-top:3px;">
              <span class="record-chip is-muted">${escapeHtml(typeLabels[note.note_type] || note.note_type)}</span>
              ${note.version > 1 ? `<span class="record-chip is-muted">نسخة ${escapeHtml(String(note.version))}</span>` : ''}
              ${statusChip}
            </div>
            <div class="record-entry-body">${escapeHtml(note.body || '')}</div>
            ${fields.length ? `<div class="record-entry-body" style="color:#475569;">${fields.join(' · ')}</div>` : ''}
            <div class="record-entry-meta" style="margin-top:3px;">${escapeHtml(note.author_name || '')}</div>
          </article>`;
      }).join('')}</div>
    `;
  }

  function renderRecordHistory() {
    const container = byId('recordHistoryContent');
    if (!container) return;
    const record = state.patientRecord;
    if (!record) {
      container.innerHTML = '<div class="record-empty">لم يتم تحميل الملف الطبي بعد.</div>';
      return;
    }
    const diagnoses = Array.isArray(record.diagnoses) ? record.diagnoses : [];
    const prescriptions = Array.isArray(record.prescriptions) ? record.prescriptions : [];
    const labResults = Array.isArray(record.lab_results) ? record.lab_results : [];
    const physio = Array.isArray(record.physiotherapy_sessions) ? record.physiotherapy_sessions : [];
    const reports = Array.isArray(record.reports) ? record.reports : [];
    const blocks = [];

    if (!hasRecordPermission('view_clinical_notes') && !hasRecordPermission('view_previous_visits')) {
      container.innerHTML = '<div class="record-empty">عرض التاريخ المرضي غير مصرّح لحسابك.</div>';
      return;
    }

    if (reports.length) {
      blocks.push(`
        <div class="record-section-title">التقارير المعتمدة (${escapeHtml(String(reports.length))})</div>
        <div class="record-stack">${reports.slice(0, 10).map((r) => `
          <article class="record-entry">
            <div class="record-entry-head">
              <span>${escapeHtml(r.modality)} · ${escapeHtml(examNameEn(r.study_name))}</span>
              <span class="record-entry-meta">${escapeHtml(formatRecordDate(r.created_at))}</span>
            </div>
            <div class="record-entry-body">${escapeHtml(r.summary || 'لا يوجد ملخص نصي')}</div>
            <div class="record-chip-row" style="margin-top:3px;">
              <span class="record-chip">معتمد ومقفل</span>
              ${r.signed_by_name ? `<span class="record-chip is-muted">${escapeHtml(r.signed_by_name)}</span>` : ''}
            </div>
          </article>`).join('')}</div>`);
    }

    if (diagnoses.length) {
      blocks.push(`
        <div class="record-section-title">التشخيصات (${escapeHtml(String(diagnoses.length))})</div>
        <div class="record-stack">${diagnoses.slice(0, 10).map((d) => `
          <article class="record-entry">
            <div class="record-entry-head">
              <span>${escapeHtml(recordDepartmentLabel(d.department))}</span>
              <span class="record-entry-meta">${escapeHtml(formatRecordDate(d.date))}</span>
            </div>
            <div class="record-entry-body">${escapeHtml(d.text || '')}</div>
          </article>`).join('')}</div>`);
    }

    if (prescriptions.length) {
      blocks.push(`
        <div class="record-section-title">الروشتات (${escapeHtml(String(prescriptions.length))})</div>
        <div class="record-stack">${prescriptions.slice(0, 6).map((p) => `
          <article class="record-entry">
            <div class="record-entry-head">
              <span>روشتة</span>
              <span class="record-entry-meta">${escapeHtml(formatRecordDate(p.date))}</span>
            </div>
            <div class="record-entry-body">${(p.medications || []).map((m) =>
              escapeHtml([m.drug_name, m.dosage, m.frequency, m.duration].filter(Boolean).join(' — '))).join('<br>')}</div>
          </article>`).join('')}</div>`);
    }

    if (labResults.length) {
      blocks.push(`
        <div class="record-section-title">نتائج التحاليل (${escapeHtml(String(labResults.length))})</div>
        <div class="record-stack">${labResults.slice(0, 8).map((l) => `
          <article class="record-entry">
            <div class="record-entry-head">
              <span>تحليل${l.sample_type ? ` · ${escapeHtml(l.sample_type)}` : ''}</span>
              <span class="record-entry-meta">${escapeHtml(formatRecordDate(l.date))}</span>
            </div>
            <div class="record-entry-body">${(l.rows || []).map((row) => {
              const flag = row.flag && row.flag !== 'normal'
                ? ` <span class="record-chip ${row.flag === 'normal' ? 'is-muted' : 'is-warn'}">${row.flag === 'high' ? 'مرتفع' : 'منخفض'}</span>` : '';
              return `${escapeHtml(row.test_name || '')}: <b>${escapeHtml(row.result || '')}</b> ${escapeHtml(row.unit || '')}${flag}`;
            }).join('<br>')}</div>
          </article>`).join('')}</div>`);
    }

    if (physio.length) {
      blocks.push(`
        <div class="record-section-title">جلسات العلاج الطبيعي (${escapeHtml(String(physio.length))})</div>
        <div class="record-stack">${physio.slice(0, 8).map((p) => `
          <article class="record-entry">
            <div class="record-entry-head">
              <span>${escapeHtml(p.session_label || 'جلسة تأهيل')}</span>
              <span class="record-entry-meta">${escapeHtml(formatRecordDate(p.date))}</span>
            </div>
            <div class="record-entry-body">${[
              p.pain_scale !== null && p.pain_scale !== undefined ? `الألم: ${p.pain_scale}/10` : '',
              p.rom ? `المدى الحركي: ${p.rom}` : '',
              p.exercises ? `التمارين: ${p.exercises}` : ''
            ].filter(Boolean).map((line) => escapeHtml(line)).join('<br>')}</div>
          </article>`).join('')}</div>`);
    }

    container.innerHTML = blocks.length
      ? blocks.join('')
      : '<div class="record-empty">لا توجد بيانات سريرية مسجلة بعد لهذا المريض.</div>';
  }

  function renderRecordVisits() {
    const container = byId('recordVisitsContent');
    if (!container) return;
    const record = state.patientRecord;
    if (!record) {
      container.innerHTML = '<div class="record-empty">لم يتم تحميل الملف الطبي بعد.</div>';
      return;
    }
    if (!hasRecordPermission('view_previous_visits')) {
      container.innerHTML = '<div class="record-empty">عرض الزيارات السابقة غير مصرّح لحسابك.</div>';
      return;
    }
    const visits = Array.isArray(record.visits) ? record.visits : [];
    if (!visits.length) {
      container.innerHTML = '<div class="record-empty">هذه أول زيارة مسجلة للمريض.</div>';
      return;
    }
    container.innerHTML = visits.map((visit) => `
      <article class="record-entry">
        <div class="record-entry-head">
          <span>زيارة #${escapeHtml(String(visit.visit_id))}</span>
          <span class="record-entry-meta">${escapeHtml(formatRecordDate(visit.date))}</span>
        </div>
        <div class="record-chip-row" style="margin-top:3px;">
          ${(visit.departments || []).map((d) => `<span class="record-chip">${escapeHtml(recordDepartmentLabel(d))}</span>`).join('')}
          <span class="record-chip is-muted">${escapeHtml(String(visit.examination_count))} فحص</span>
          ${visit.approved_count ? `<span class="record-chip">${escapeHtml(String(visit.approved_count))} معتمد</span>` : ''}
        </div>
        <div class="record-stack" style="margin-top:5px;">
          ${(visit.examinations || []).map((exam) => `
            <div class="record-row" style="flex-direction:column; align-items:stretch; gap:2px;">
              <div style="display:flex; justify-content:space-between; gap:6px;">
                <strong style="font-size:11px;">${escapeHtml(exam.modality)} · ${escapeHtml(examNameEn(exam.study_name))}</strong>
                <span class="record-entry-meta">#${escapeHtml(String(exam.id))}</span>
              </div>
              <div style="display:flex; flex-wrap:wrap; gap:4px; align-items:center;">
                <span class="record-chip ${exam.approved ? '' : 'is-muted'}">${exam.approved ? 'معتمد' : 'قيد التنفيذ'}</span>
                ${exam.attachment_count ? `<span class="record-chip is-muted">${escapeHtml(String(exam.attachment_count))} مستند</span>` : ''}
                ${exam.restricted_department ? '<span class="record-chip is-warn">قسم غير مصرّح</span>' : ''}
              </div>
              ${exam.report_summary && !exam.restricted_department
                ? `<div class="record-entry-body" style="font-size:10.4px; color:#475569;">${escapeHtml(exam.report_summary)}</div>`
                : ''}
            </div>`).join('')}
        </div>
      </article>
    `).join('');
  }

  function renderRecordDocuments() {
    const container = byId('recordDocumentsContent');
    if (!container) return;
    const record = state.patientRecord;
    if (!record) {
      container.innerHTML = '<div class="record-empty">لم يتم تحميل الملف الطبي بعد.</div>';
      return;
    }
    if (!hasRecordPermission('view_attachments')) {
      container.innerHTML = '<div class="record-empty">عرض المستندات والمرفقات غير مصرّح لحسابك.</div>';
      return;
    }
    const attachments = Array.isArray(record.attachments) ? record.attachments : [];
    const licensed = Boolean(state.facility && state.facility.licensed_features
      && state.facility.licensed_features.prior_studies_archive);
    if (!licensed) {
      container.innerHTML = `<div class="record-empty">
        أرشيف مستندات المريض غير مفعّل في ترخيص المنشأة (إضافة مدفوعة).
        التقارير المعتمدة للفحص الحالي تظل متاحة في التبويب «السابقة».
      </div>`;
      return;
    }
    if (!attachments.length) {
      container.innerHTML = '<div class="record-empty">لا توجد مستندات مرفقة بهذا المريض.</div>';
      return;
    }
    const categoryLabels = {
      prior_studies: 'فحوصات سابقة',
      lab_report: 'تقرير تحاليل',
      radiology_report: 'تقرير أشعة',
      prescription: 'روشتة',
      clinical_note: 'ملاحظة سريرية',
      discharge_summary: 'ملخص خروج',
      referral: 'تحويل',
      consent: 'إقرار',
      other: 'أخرى'
    };
    container.innerHTML = attachments.map((att) => {
      const canDownload = hasRecordPermission('download_attachments');
      const typeLabel = att.document_type === 'image' ? 'صورة'
        : att.document_type === 'pdf' ? 'PDF'
          : att.document_type === 'word' ? 'Word'
            : att.document_type === 'excel' ? 'Excel' : 'ملف';
      return `
        <article class="record-entry">
          <div class="record-entry-head">
            <span>${escapeHtml(att.title || 'مستند')}</span>
            <span class="record-entry-meta">${escapeHtml(formatRecordDate(att.created_at))}</span>
          </div>
          <div class="record-chip-row" style="margin-top:3px;">
            <span class="record-chip is-muted">${escapeHtml(typeLabel)}</span>
            <span class="record-chip is-muted">${escapeHtml(categoryLabels[att.category] || att.category)}</span>
            ${att.study_id ? `<span class="record-chip is-muted">فحص #${escapeHtml(String(att.study_id))}</span>` : ''}
          </div>
          ${att.notes ? `<div class="record-entry-body">${escapeHtml(att.notes)}</div>` : ''}
          <div class="record-entry-actions">
            <button type="button" class="record-link-btn" data-record-attachment-open="${att.id}" ${att.document_type === 'word' || att.document_type === 'excel' ? 'disabled title="لا يُعرض Word / Excel داخل المساعد — نزّله للمراجعة"' : ''}>معاينة</button>
            <button type="button" class="record-link-btn" data-record-attachment-download="${att.id}" ${canDownload ? '' : 'disabled'}>تنزيل</button>
          </div>
          <div class="record-entry-meta" style="margin-top:3px;">رفع: ${escapeHtml(att.uploaded_by_name || '—')}</div>
        </article>`;
    }).join('');
  }

  function renderPatientRecord() {
    if (!byId('panelRecord')) return;
    renderRecordCard();
    renderRecordHistory();
    renderRecordVisits();
    renderRecordDocuments();
    document.querySelectorAll('[data-record-tab]').forEach((btn) => {
      btn.classList.toggle('is-active', btn.getAttribute('data-record-tab') === state.recordTab);
    });
    document.querySelectorAll('[data-record-pane]').forEach((pane) => {
      pane.hidden = pane.getAttribute('data-record-pane') !== state.recordTab;
    });
  }

  function switchRecordTab(tabName) {
    state.recordTab = ['card', 'history', 'visits', 'documents'].includes(tabName) ? tabName : 'card';
    renderPatientRecord();
  }

  function updateRecordPermissionHints() {
    const hint = byId('recordHint');
    if (!hint) return;
    const record = state.patientRecord;
    if (!record) return;
    const missing = [];
    if (!hasRecordPermission('view_clinical_notes')) missing.push('الملاحظات السريرية');
    if (!hasRecordPermission('view_previous_visits')) missing.push('الزيارات السابقة');
    if (!hasRecordPermission('view_attachments')) missing.push('المستندات');
    hint.textContent = missing.length
      ? `صلاحيات حسابك لا تشمل: ${missing.join(' · ')}. الأقسام المخفية تُحجب من السيرفر أصلاً.`
      : 'الملف الطبي الدائم مرتبط برقم ملف المريض؛ كل زيارة جديدة تُضاف إليه ولا تستبدله.';
  }

  async function loadPatientRecord(silent) {
    if (!state.studyId) {
      state.patientRecord = null;
      renderPatientRecord();
      return;
    }
    try {
      const data = await addinFetch(`/api/word-addin/studies/${state.studyId}/patient-record`);
      state.patientRecord = data.record || null;
      state.recordPermissions = data.permissions || {};
      renderPatientRecord();
      if (!silent && state.patientRecord) showToast('تم تحديث الملف الطبي الدائم', 'success');
    } catch (err) {
      state.patientRecord = null;
      renderPatientRecord();
      if (!silent) showToast(err.message || 'تعذر تحميل الملف الطبي الدائم', 'error');
      const container = byId('recordCardContent');
      if (container) {
        container.innerHTML = `<div class="record-empty">${escapeHtml(err.message || 'تعذر تحميل الملف الطبي الدائم')}</div>`;
      }
    }
  }

  async function saveRecordNote() {
    const body = String(byId('recordNoteBody') ? byId('recordNoteBody').value : '').trim();
    const title = String(byId('recordNoteTitle') ? byId('recordNoteTitle').value : '').trim();
    if (!body && !title) {
      showToast('أدخل نص الملاحظة أو عنوانها قبل الحفظ.', 'error');
      return;
    }
    const btn = byId('recordSaveNoteBtn');
    if (btn) { btn.disabled = true; btn.textContent = 'جاري الحفظ...'; }
    try {
      await addinFetch(`/api/word-addin/studies/${state.studyId}/patient-record/notes`, {
        method: 'POST',
        jsonBody: {
          note_type: byId('recordNoteType') ? byId('recordNoteType').value : 'clinical_note',
          title,
          body
        }
      });
      if (byId('recordNoteBody')) byId('recordNoteBody').value = '';
      if (byId('recordNoteTitle')) byId('recordNoteTitle').value = '';
      showToast('تمت إضافة الملاحظة إلى الملف الطبي الدائم.', 'success');
      await loadPatientRecord(true);
    } catch (err) {
      showToast(err.message || 'تعذر حفظ الملاحظة.', 'error');
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = 'حفظ الملاحظة في الملف الدائم'; }
    }
  }

  function bindRecordEvents() {
    document.querySelectorAll('[data-record-tab]').forEach((btn) => {
      btn.addEventListener('click', () => switchRecordTab(btn.getAttribute('data-record-tab')));
    });
    byId('recordSaveNoteBtn')?.addEventListener('click', () => { void saveRecordNote(); });

    const documentsHost = byId('recordDocumentsContent');
    documentsHost?.addEventListener('click', (event) => {
      const openBtn = event.target.closest('[data-record-attachment-open]');
      const downloadBtn = event.target.closest('[data-record-attachment-download]');
      const attachmentId = (openBtn || downloadBtn)?.getAttribute(openBtn ? 'data-record-attachment-open' : 'data-record-attachment-download');
      if (!attachmentId) return;
      // The taskpane has no session cookie, so the document is streamed through
      // the token-authenticated helper route — the launch token is appended to
      // the URL and the server verifies it belongs to this study's patient.
      const tokenQs = state.launchToken ? `?token=${encodeURIComponent(state.launchToken)}` : '';
      const downloadQs = `${tokenQs}${tokenQs ? '&' : '?'}download=1`;
      const base = state.serverUrl || window.location.origin;
      const url = `${base}/api/word-addin/studies/${state.studyId}/patient-documents/${attachmentId}${openBtn ? tokenQs : downloadQs}`;
      window.open(url, '_blank', 'noopener');
    });
  }

  // ─── License-aware Smart Helper (facility-specific commands) ───────────────
  // ONE shared helper; the command list adapts to the SERVER-VERIFIED facility
  // mode (never a client-selected mode). Implemented actions call real
  // taskpane functions; unimplemented document types stay disabled and are
  // marked "قريباً" — never offered for purchase or activation.
  const MODE_HELPER_ACTIONS = {
    radiology: [
      { key: 'templates', icon: '📂', label: 'قوالب التقارير', run: () => switchActiveTab('templates') },
      { key: 'snippets', icon: '⚡', label: 'المقتطفات السريعة', run: () => switchActiveTab('snippets'), toggle: 'enable_smart_macros' },
      { key: 'priors', icon: '🗂', label: 'التقارير السابقة', run: () => switchActiveTab('priors') },
      { key: 'patient_record', icon: '📇', label: 'بطاقة المريض والملف الدائم', run: () => switchActiveTab('record') },
      { key: 'pacs', icon: '🩻', label: 'صور الفحص', run: () => byId('openPacsBtn')?.click(), capability: 'pacs' },
      { key: 'guard', icon: '🛡', label: 'فحص الجودة', run: () => byId('runClinicalGuardBtn')?.click() }
    ],
    lab: [
      { key: 'templates', icon: '📂', label: 'قوالب التقارير المعملية', run: () => switchActiveTab('templates') },
      { key: 'snippets', icon: '⚡', label: 'المقتطفات السريعة', run: () => switchActiveTab('snippets'), toggle: 'enable_smart_macros' },
      { key: 'priors', icon: '🗂', label: 'التقارير السابقة', run: () => switchActiveTab('priors') },
      { key: 'patient_record', icon: '📇', label: 'بطاقة المريض والملف الدائم', run: () => switchActiveTab('record') },
      { key: 'lab_results', icon: '🧪', label: 'نتائج التحاليل السابقة', run: () => switchActiveTab('record') },
      { key: 'guard', icon: '🛡', label: 'فحص الجودة', run: () => byId('runClinicalGuardBtn')?.click() }
    ],
    clinic: [
      { key: 'templates', icon: '💊', label: 'الروشتات والتقارير', run: () => switchActiveTab('templates') },
      { key: 'snippets', icon: '⚡', label: 'المقتطفات السريعة', run: () => switchActiveTab('snippets'), toggle: 'enable_smart_macros' },
      { key: 'priors', icon: '🗂', label: 'المستندات السابقة', run: () => switchActiveTab('priors') },
      { key: 'patient_record', icon: '📇', label: 'بطاقة المريض والملف الدائم', run: () => switchActiveTab('record') },
      { key: 'certificate', icon: '📜', label: 'شهادة طبية', soon: true },
      { key: 'guard', icon: '🛡', label: 'فحص الجودة', run: () => byId('runClinicalGuardBtn')?.click() }
    ],
    physio: [
      { key: 'templates', icon: '📋', label: 'التقييمات وخطط العلاج', run: () => switchActiveTab('templates') },
      { key: 'snippets', icon: '⚡', label: 'المقتطفات السريعة', run: () => switchActiveTab('snippets'), toggle: 'enable_smart_macros' },
      { key: 'priors', icon: '🗂', label: 'مستندات المتابعة السابقة', run: () => switchActiveTab('priors') },
      { key: 'patient_record', icon: '📇', label: 'بطاقة المريض وسجل الجلسات', run: () => switchActiveTab('record') },
      { key: 'session_report', icon: '🗓', label: 'تقرير جلسة', soon: true },
      { key: 'guard', icon: '🛡', label: 'فحص الجودة', run: () => byId('runClinicalGuardBtn')?.click() }
    ],
    polyclinic: [
      { key: 'templates', icon: '📂', label: 'قوالب أقسام المجمع', run: () => switchActiveTab('templates') },
      { key: 'snippets', icon: '⚡', label: 'المقتطفات السريعة', run: () => switchActiveTab('snippets'), toggle: 'enable_smart_macros' },
      { key: 'priors', icon: '🗂', label: 'التقارير السابقة', run: () => switchActiveTab('priors') },
      { key: 'patient_record', icon: '📇', label: 'بطاقة المريض والملف الدائم', run: () => switchActiveTab('record') },
      { key: 'pacs', icon: '🩻', label: 'صور الفحص', run: () => byId('openPacsBtn')?.click(), capability: 'pacs' },
      { key: 'lab_results', icon: '🧪', label: 'نتائج التحاليل السابقة', run: () => switchActiveTab('record') },
      { key: 'certificate', icon: '📜', label: 'شهادة طبية', soon: true },
      { key: 'guard', icon: '🛡', label: 'فحص الجودة', run: () => byId('runClinicalGuardBtn')?.click() }
    ]
  };

  const MODE_TAB_LABELS = {
    radiology: 'التقارير',
    lab: 'التقارير المعملية',
    clinic: 'الروشتات',
    physio: 'التقييمات والخطط',
    polyclinic: 'المستندات الطبية'
  };

  // PACS is offered only for an IMAGING study (radiology department) with a
  // server-built, valid viewer URL. LAB/CLINIC/PHYSIO studies — including
  // polyclinic studies routed to those departments — never see the shortcut.
  function hasValidPacsUrl(study) {
    const url = study && typeof study.pacs_viewer_url === 'string' ? study.pacs_viewer_url.trim() : '';
    return /^https?:\/\/\S+$/i.test(url);
  }

  function isPacsVisible() {
    if (!state.facility || !state.study) return false;
    if (!hasValidPacsUrl(state.study)) return false;
    const fm = window.RISFacilityMode;
    if (!fm || typeof fm.isPacsAllowed !== 'function') return false;
    return Boolean(fm.isPacsAllowed(state.facility, state.study));
  }

  function updatePacsVisibility() {
    const visible = isPacsVisible();
    const pacsBtn = byId('openPacsBtn');
    if (pacsBtn) pacsBtn.hidden = !visible;
    return visible;
  }

  function renderFacilityQuickActions(cfg) {
    const wrap = byId('helperQuickActions');
    if (!wrap) return;
    const actions = MODE_HELPER_ACTIONS[cfg.facility_mode] || MODE_HELPER_ACTIONS.radiology;
    const fm = window.RISFacilityMode;
    const modeCfg = fm && typeof fm.getModeConfig === 'function' ? fm.getModeConfig(cfg.facility_mode) : null;
    const chips = [];
    for (const action of actions) {
      if (action.capability && modeCfg && !(modeCfg.capabilities || {})[action.capability]) continue;
      if (action.key === 'pacs' && !isPacsVisible()) continue;
      if (action.toggle && cfg.feature_toggles && cfg.feature_toggles[action.toggle] === false) continue;
      if (action.soon) {
        chips.push(`<button type="button" class="btn btn-ghost" disabled style="opacity:.6; cursor:not-allowed;" title="ميزة قادمة — غير مفعّلة حالياً">${action.icon} ${escapeHtml(action.label)} · قريباً</button>`);
      } else {
        chips.push(`<button type="button" class="btn btn-ghost" data-helper-action="${escapeHtml(action.key)}">${action.icon} ${escapeHtml(action.label)}</button>`);
      }
    }
    wrap.innerHTML = chips.join('');
    wrap.hidden = chips.length === 0;
    wrap.querySelectorAll('[data-helper-action]').forEach((btn) => {
      const action = actions.find((a) => a.key === btn.getAttribute('data-helper-action'));
      if (action && typeof action.run === 'function') {
        btn.addEventListener('click', () => {
          try { action.run(); } catch { /* panel unavailable in this context */ }
        });
      }
    });
  }

  function applyFacilityConfig(cfg) {
    state.facility = cfg;
    const fm = window.RISFacilityMode;
    const modeCfg = fm && typeof fm.getModeConfig === 'function' ? fm.getModeConfig(cfg.facility_mode) : null;
    const chip = byId('facilityModeChip');
    if (chip) {
      chip.textContent = modeCfg ? (modeCfg.badgeAr || modeCfg.labelAr) : String(cfg.facility_mode || '');
      chip.hidden = false;
      chip.title = modeCfg ? (modeCfg.labelEn || modeCfg.labelAr || '') : '';
    }
    if (modeCfg && modeCfg.labelAr) document.title = `MedCore Smart Helper — ${modeCfg.labelAr}`;

    // Template modality pills follow the licensed facility mode only.
    const pillsHost = byId('templateModalityPills');
    if (pillsHost && modeCfg && Array.isArray(modeCfg.modalities) && modeCfg.modalities.length) {
      pillsHost.innerHTML = ['<button type="button" class="mod-pill" data-mod="">الكل</button>']
        .concat(modeCfg.modalities.map((mod) =>
          `<button type="button" class="mod-pill" data-mod="${escapeHtml(mod)}">${escapeHtml(mod)}</button>`))
        .join('');
      pillsHost.querySelectorAll('.mod-pill').forEach((pill) => {
        pill.classList.toggle('is-active', (pill.getAttribute('data-mod') || '') === state.modalityFilter);
      });
    }

    // PACS actions exist only for imaging studies with a valid viewer URL
    // (server-verified mode AND radiology department AND viewer URL).
    updatePacsVisibility();

    const tplTab = byId('tabBtnTemplates');
    if (tplTab) {
      const label = MODE_TAB_LABELS[cfg.facility_mode] || MODE_TAB_LABELS.radiology;
      tplTab.innerHTML = `${escapeHtml(label)} (<span id="templatesTotalCount">0</span>)`;
      const countEl = byId('templatesTotalCount');
      if (countEl) {
        countEl.textContent = String(
          (Array.isArray(state.templates.personal) ? state.templates.personal.length : 0)
          + (Array.isArray(state.templates.center) ? state.templates.center.length : 0)
        );
      }
    }

    renderFacilityQuickActions(cfg);
  }

  async function loadFacilityConfig() {
    try {
      const cfg = await addinFetch('/api/word-addin/config');
      if (cfg && cfg.facility_mode) applyFacilityConfig(cfg);
    } catch (err) {
      // Progressive enhancement: generic labels stay. The refresh button
      // re-runs this loader, so a transient failure self-heals on explicit
      // user refresh — surface that once, quietly.
      showToast('تعذر تحديث إعدادات المنشأة — يمكن إعادة المحاولة من زر «تحديث».', 'warning');
    }
  }

  // ─── Smart Clinical Guard Execution ───────────────────────────────────────

  function openClinicalGuardModal(evaluation, showOverride) {
    const modal = byId('clinicalGuardModal');
    const listEl = byId('guardIssuesList');
    const overrideBtn = byId('guardOverrideFinalBtn');

    listEl.innerHTML = evaluation.issues.map((issue) => `
      <div class="guard-issue is-${escapeHtml(issue.severity || 'warning')}">
        <div style="font-weight:800; margin-bottom:2px;">⚠️ ${escapeHtml(issue.title)}</div>
        <div>${escapeHtml(issue.message)}</div>
      </div>
    `).join('');

    overrideBtn.hidden = !showOverride || !evaluation.canOverride;
    modal.hidden = false;
  }

  function closeClinicalGuardModal() {
    byId('clinicalGuardModal').hidden = true;
  }

  async function runClinicalGuardEvaluation() {
    const docContent = await getWordDocumentContent();
    const reportText = docContent.text || '';
    const patientGender = state.study ? state.study.gender : '';
    return window.ManzoumaClinicalGuard.evaluateReport({
      reportText,
      patientGender
    });
  }

  // ─── Save Actions: Draft / Partial / Final / Print (Hybrid Mode) ──────────

  async function executeReportSave(stage, options) {
    const opts = options || {};
    if (!state.studyId || state.busy) return;

    const signatureName = String(byId('doctorSignatureInput')?.value || '').trim();
    if (stage === 'final' && !signatureName) {
      showToast('يرجى إدخال اسم الطبيب الموقّع قبل الاعتماد النهائي.', 'warning');
      byId('doctorSignatureInput')?.focus();
      return;
    }

    let cachedDocContent = null;
    if (stage === 'final' && !opts.overrideGuard) {
      try {
        cachedDocContent = await getWordDocumentContent();
      } catch (err) {
        showToast(err.message || 'تعذر قراءة نص المستند لفحص الجودة.', 'error');
        return;
      }
      const evaluation = window.ManzoumaClinicalGuard.evaluateReport({
        reportText: cachedDocContent.text || '',
        patientGender: state.study ? state.study.gender : ''
      });
      if (!evaluation.passed) {
        openClinicalGuardModal(evaluation, true);
        return;
      }
    }

    state.busy = true;
    renderCaseCard();
    setSyncIndicator(true, `جاري حفظ ${stage.toUpperCase()}...`);

    try {
      let result = null;

      if (state.mode === 'companion') {
        const shouldCloseWord = stage === 'final';
        if (!shouldCloseWord && !cachedDocContent) {
          cachedDocContent = await getWordDocumentContent().catch(() => ({ text: '', html: '' }));
        }
        const bridgeRes = await bridgeFetch('/save-and-close', {
          method: 'POST',
          timeoutMs: 90000,
          jsonBody: {
            status: stage,
            close: shouldCloseWord,
            signature_name: signatureName
          }
        });
        if (bridgeRes && bridgeRes.syncResult && bridgeRes.syncResult.study) {
          result = bridgeRes.syncResult;
        } else {
          // Fallback if bridge saved/closed Word without uploading directly
          const docContent = cachedDocContent || { text: '', html: '' };
          result = await addinFetch(`/api/word-addin/studies/${state.studyId}/report-action`, {
            method: 'POST',
            jsonBody: {
              status: stage,
              report_html: docContent.html || '',
              report_text: docContent.text || '',
              signature_name: signatureName
            }
          });
        }
      } else {
        const docxBytes = await getCompressedDocxFromOffice();
        if (docxBytes && docxBytes.length > 4) {
          const qs = new URLSearchParams({ status: stage });
          if (signatureName) qs.set('signature_name', signatureName);
          result = await addinFetch(`/api/studies/${state.studyId}/word-sync?${qs.toString()}`, {
            method: 'POST',
            timeoutMs: 60000,
            headers: {
              'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
            },
            rawBody: docxBytes
          });
        } else {
          const docContent = cachedDocContent || await getWordDocumentContent();
          result = await addinFetch(`/api/word-addin/studies/${state.studyId}/report-action`, {
            method: 'POST',
            jsonBody: {
              status: stage,
              report_html: docContent.html || '',
              report_text: docContent.text || '',
              signature_name: signatureName
            }
          });
        }
      }

      if (result && result.study) {
        state.study = result.study;
      }
      if (result && result.print_pdf_url) state.printPdfUrl = result.print_pdf_url;
      if (result && result.print_view_url) state.printViewUrl = result.print_view_url;

      renderCaseCard();
      setSyncIndicator(true, stage === 'final' ? 'تم الاعتماد النهائي ✓' : 'متصل ومحدّث ✓');
      showToast((result && result.message) || 'تم تحديث التقرير بنجاح.', 'success');

      if (state.mode === 'companion' && stage === 'final') {
        setTimeout(() => {
          try { window.close(); } catch { /* listener also closes companion process */ }
        }, 450);
      }
    } catch (err) {
      setSyncIndicator(false, 'تنبيه في الحفظ');
      showToast(err.message || 'تعذر حفظ التقرير.', 'error');
    } finally {
      state.busy = false;
      renderCaseCard();
    }
  }

  async function handlePrintReport() {
    if (state.busy) return;

    if (state.mode === 'companion' && state.bridgeUrl) {
      const signatureName = String(byId('doctorSignatureInput')?.value || '').trim()
        || (state.study && state.study.signed_by_name)
        || (state.doctor && state.doctor.default_signature)
        || '';

      state.busy = true;
      renderCaseCard();
      setSyncIndicator(true, 'جاري الطباعة المباشرة والاعتماد...');

      try {
        const bridgeRes = await bridgeFetch('/print-document', {
          method: 'POST',
          timeoutMs: 90000,
          jsonBody: { signature_name: signatureName }
        });
        if (bridgeRes && bridgeRes.syncResult && bridgeRes.syncResult.study) {
          state.study = bridgeRes.syncResult.study;
        } else {
          await loadCaseContext(true);
        }
        renderCaseCard();
        setSyncIndicator(true, 'تمت الطباعة والاعتماد ✓');
        showToast('تم إرسال التقرير للطابعة الافتراضية واعتماده نهائياً ✓', 'success');
      } catch (err) {
        setSyncIndicator(false, 'تنبيه في الطباعة');
        showToast(err.message || 'تعذر تنفيذ الطباعة المباشرة من Word.', 'error');
      } finally {
        state.busy = false;
        renderCaseCard();
      }
      return;
    }

    const targetUrl = state.printViewUrl || state.printPdfUrl;
    if (window.Office && window.Office.context && window.Office.context.ui && typeof window.Office.context.ui.openBrowserWindow === 'function' && targetUrl) {
      window.Office.context.ui.openBrowserWindow(targetUrl);
      return;
    }
    showToast('جسر الطباعة المحلي غير متصل؛ اطبع مباشرة من داخل برنامج Word (Ctrl+P).', 'warning');
  }

  // ─── Built-in Voice-to-Text Medical Dictation (Web Speech API) ────────────

  function normalizeDictatedPunctuation(transcript, lang) {
    let text = String(transcript || '');
    if (String(lang || '').startsWith('ar')) {
      text = text
        .replace(/\s*(?:سطر جديد|فقرة جديدة)\s*/g, '\n')
        .replace(/\s*نقطة\s*/g, '. ')
        .replace(/\s*فاصلة\s*/g, '، ')
        .replace(/\s*نقطتان\s*/g, ': ');
    } else {
      text = text
        .replace(/\s*\bnew\s+(?:line|paragraph)\b\s*/gi, '\n')
        .replace(/\s*\b(?:full\s+stop|period)\b\s*/gi, '. ')
        .replace(/\s*\bcomma\b\s*/gi, ', ')
        .replace(/\s*\bcolon\b\s*/gi, ': ');
    }
    return text;
  }

  function toggleVoiceDictation() {
    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    const btn = byId('dictationToggleBtn');
    const label = byId('dictationBtnLabel');
    const preview = byId('dictationPreviewBox');

    if (!SpeechRec) {
      showToast('محرك Web Speech API غير مدعوم في هذا المتصفح/البيئة.', 'warning');
      return;
    }

    if (state.isDictating && state.recognition) {
      state.isDictating = false;
      try { state.recognition.stop(); } catch { /* ignore */ }
      btn.classList.remove('is-recording');
      label.textContent = '🎤 إملاء صوتي';
      preview.textContent = 'تم إيقاف الإملاء الصوتي.';
      return;
    }

    const rec = new SpeechRec();
    const lang = byId('dictationLangSelect').value || 'en-US';
    rec.lang = lang;
    rec.continuous = true;
    rec.interimResults = true;

    rec.onstart = () => {
      state.isDictating = true;
      btn.classList.add('is-recording');
      label.textContent = '⏹ إيقاف الإملاء';
      preview.textContent = lang.startsWith('ar')
        ? 'جاري الاستماع الآن... تحدث لإدراج النص في الوورد'
        : 'Listening... Speak medical findings to insert at cursor';
    };

    rec.onresult = async (event) => {
      let interim = '';
      let finalChunk = '';
      const startIndex = event.resultIndex || 0;
      for (let i = startIndex; i < event.results.length; i += 1) {
        const res = event.results[i];
        const transcript = res && res[0] ? res[0].transcript : '';
        if (res.isFinal) {
          finalChunk += transcript;
        } else {
          interim += transcript;
        }
      }
      if (interim) {
        preview.textContent = `🎙 ${interim}`;
      }
      if (finalChunk.trim()) {
        const formatted = normalizeDictatedPunctuation(finalChunk, lang);
        const toInsert = formatted.endsWith('\n') ? formatted : `${formatted.trim()} `;
        preview.textContent = `✓ أُدرج: ${formatted.trim()}`;
        try {
          await insertTextAtWordCursor(toInsert);
        } catch (err) {
          showToast(err.message || 'تعذر إدراج النص المُملى داخل الوورد.', 'error');
        }
      }
    };

    rec.onerror = (ev) => {
      state.isDictating = false;
      btn.classList.remove('is-recording');
      label.textContent = '🎤 إملاء صوتي';
      showToast(`تنبيه الميكروفون: ${(ev && ev.error) || 'تعذر الوصول للميكروفون'}`, 'warning');
    };

    rec.onend = () => {
      if (state.isDictating) {
        try {
          rec.start();
          return;
        } catch { /* ended cleanly */ }
      }
      state.isDictating = false;
      btn.classList.remove('is-recording');
      label.textContent = '🎤 إملاء صوتي';
    };

    state.recognition = rec;
    rec.start();
  }

  // ─── Context Loading & Real-time SSE Sync ─────────────────────────────────

  function subscribeStudyRealtime() {
    if (state.sseSource) {
      try { state.sseSource.close(); } catch { /* ignore */ }
      state.sseSource = null;
    }
    if (state.bridgeSseSource) {
      try { state.bridgeSseSource.close(); } catch { /* ignore */ }
      state.bridgeSseSource = null;
    }
    if (typeof EventSource === 'undefined') return;

    const refresh = () => { void loadCaseContext(true); };

    if (state.studyId) {
      const base = state.serverUrl || window.location.origin;
      const qs = state.launchToken ? `?token=${encodeURIComponent(state.launchToken)}` : '';
      const es = new EventSource(`${base}/api/word-addin/studies/${state.studyId}/events${qs}`);

      es.addEventListener('study:updated', (ev) => {
        try {
          const payload = JSON.parse(ev.data || '{}');
          if (state.study && payload.report_stage) {
            state.study.report_stage = payload.report_stage;
            if (payload.status) state.study.status = payload.status;
            renderCaseCard();
          } else {
            refresh();
          }
        } catch {
          refresh();
        }
      });
      es.addEventListener('study:report_completed', () => {
        setSyncIndicator(true, 'تم الاعتماد النهائي ✓');
        refresh();
      });
      es.addEventListener('pacs:images_ready', () => {
        showToast('وصلت صور الفحص على PACS وأصبحت جاهزة للعرض!', 'info');
        refresh();
      });
      state.sseSource = es;
    }

    if (state.mode === 'companion' && state.bridgeUrl) {
      const bridgeEventsUrl = `${state.bridgeUrl}/events${state.bridgeToken ? `?token=${encodeURIComponent(state.bridgeToken)}` : ''}`;
      const bridgeEs = new EventSource(bridgeEventsUrl);
      bridgeEs.addEventListener('bridge:finalized', (ev) => {
        try {
          const payload = JSON.parse(ev.data || '{}');
          if (payload && payload.syncResult && payload.syncResult.study) {
            state.study = payload.syncResult.study;
            renderCaseCard();
          } else {
            refresh();
          }
          if (payload && payload.source === 'word_before_print') {
            setSyncIndicator(true, 'تم الاعتماد مع طباعة Word ✓');
            showToast('تم حفظ واعتماد التقرير تلقائياً عند الطباعة من Word ✓', 'success');
          }
        } catch {
          refresh();
        }
      });
      state.bridgeSseSource = bridgeEs;
    }
  }

  async function loadCaseContext(silent) {
    if (!state.studyId) {
      setSyncIndicator(false, 'بانتظار فتح حالة');
      byId('patientNameLabel').textContent = 'افتح ملف التقرير من شاشة الطبيب للربط التلقائي';
      return;
    }
    try {
      const ctx = await addinFetch(`/api/word-addin/studies/${state.studyId}/context`);
      const firstLoad = !state.study;
      state.study = ctx.study || null;
      state.doctor = ctx.doctor || null;
      state.templates = ctx.templates || { personal: [], center: [] };
      state.priorStudies = Array.isArray(ctx.prior_studies) ? ctx.prior_studies : [];
      state.printPdfUrl = ctx.print_pdf_url || '';
      state.printViewUrl = ctx.print_view_url || '';

      if (firstLoad && state.study && state.study.modality) {
        state.modalityFilter = state.study.modality;
        if (!state.templates.personal.length && state.templates.center.length) {
          state.templateScope = 'center';
        }
      }

      renderCaseCard();
      renderTemplatesPanel();
      renderSnippetsPanel();
      renderPriorsPanel();
      // The permanent record is fetched on demand (when its tab is opened) but
      // an already-loaded record is refreshed so notes/visits never go stale.
      if (state.patientRecord) void loadPatientRecord(true);
      updatePacsVisibility();
      if (state.facility) renderFacilityQuickActions(state.facility);
      setSyncIndicator(true, state.mode === 'companion' ? 'متصل بـ Word 2016+ ✓' : 'متصل لحظياً ✓');
    } catch (err) {
      setSyncIndicator(false, 'غير متصل');
      if (!silent) showToast(err.message, 'error');
    }
  }

  async function copyTextQuick(text) {
    const val = String(text || '');
    if (!val) return;
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(val);
      return;
    }
    const ta = document.createElement('textarea');
    ta.value = val;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }

  // ─── Event Listeners ──────────────────────────────────────────────────────

  function bindUiEvents() {
    byId('btnActionDraft').addEventListener('click', () => { void executeReportSave('draft'); });
    byId('btnActionPartial').addEventListener('click', () => { void executeReportSave('partial'); });
    byId('btnActionFinal').addEventListener('click', () => { void executeReportSave('final'); });
    byId('btnActionPrint').addEventListener('click', () => { void handlePrintReport(); });
    byId('refreshContextBtn').addEventListener('click', () => {
      // Explicit refresh retries BOTH loads — a transiently failed facility
      // config fetch (e.g. license renewal just missed) is re-attempted here,
      // not only at startup.
      void loadFacilityConfig();
      void loadCaseContext(false);
    });

    byId('openPacsBtn').addEventListener('click', () => {
      if (isPacsVisible()) {
        window.open(state.study.pacs_viewer_url, '_blank', 'noopener');
      }
    });

    byId('runClinicalGuardBtn').addEventListener('click', async () => {
      try {
        const evaluation = await runClinicalGuardEvaluation();
        if (evaluation.passed) {
          showToast('فحص الجودة الذكي سليم ✓ — لا يوجد تناقض جنس وخانة الاستنتاج مستوفاة.', 'success');
        } else {
          openClinicalGuardModal(evaluation, false);
        }
      } catch (err) {
        showToast(err.message || 'تعذر قراءة نص المستند.', 'error');
      }
    });

    byId('guardBackToEditBtn').addEventListener('click', closeClinicalGuardModal);
    byId('guardOverrideFinalBtn').addEventListener('click', () => {
      closeClinicalGuardModal();
      void executeReportSave('final', { overrideGuard: true });
    });

    byId('dictationToggleBtn').addEventListener('click', toggleVoiceDictation);
    byId('dictationLangSelect').addEventListener('change', () => {
      if (state.isDictating && state.recognition) {
        toggleVoiceDictation();
        toggleVoiceDictation();
      }
    });

    document.querySelectorAll('[data-addin-tab]').forEach((btn) => {
      btn.addEventListener('click', () => switchActiveTab(btn.dataset.addinTab));
    });

    bindRecordEvents();

    byId('scopePersonalBtn').addEventListener('click', () => {
      state.templateScope = 'personal';
      renderTemplatesPanel();
    });
    byId('scopeCenterBtn').addEventListener('click', () => {
      state.templateScope = 'center';
      renderTemplatesPanel();
    });

    byId('templateModalityPills').addEventListener('click', (ev) => {
      const pill = ev.target.closest('.mod-pill');
      if (!pill) return;
      state.modalityFilter = pill.dataset.mod || '';
      renderTemplatesPanel();
    });

    // Save selected Word text as a new Personal or Center template in 1 click
    byId('saveSelectionTemplateBtn').addEventListener('click', async () => {
      if (!state.studyId) {
        showToast('اربط الحالة أولاً قبل حفظ القالب.', 'warning');
        return;
      }
      try {
        const selectedText = await getSelectedTextInWord();
        if (!selectedText) {
          showToast('ظلل النص المطلوب داخل مستند الوورد أولاً ثم اضغط حفظ كقالب.', 'warning');
          return;
        }
        const customTitle = byId('newTemplateTitleInput').value.trim();
        const scope = byId('newTemplateScopeSelect').value === 'center' ? 'center' : 'personal';
        const modality = state.modalityFilter || (state.study && state.study.modality) || 'CT';

        const created = await addinFetch(`/api/word-addin/studies/${state.studyId}/templates`, {
          method: 'POST',
          jsonBody: {
            title: customTitle,
            modality,
            template_scope: scope,
            selected_text: selectedText
          }
        });

        byId('newTemplateTitleInput').value = '';
        if (created && created.template) {
          if (scope === 'personal') {
            state.templates.personal.unshift(created.template);
          } else {
            state.templates.center.unshift(created.template);
          }
          state.templateScope = scope;
          renderTemplatesPanel();
        }
        showToast(created.message || 'تم حفظ النص المحدد كقالب جديد ✓', 'success');
      } catch (err) {
        showToast(err.message || 'تعذر حفظ القالب.', 'error');
      }
    });

    byId('templatesListContainer').addEventListener('click', async (ev) => {
      const insertBtn = ev.target.closest('[data-tpl-insert]');
      const replaceBtn = ev.target.closest('[data-tpl-replace]');
      const targetId = insertBtn ? insertBtn.dataset.tplInsert : (replaceBtn ? replaceBtn.dataset.tplReplace : null);
      if (!targetId) return;
      const all = [...(state.templates.personal || []), ...(state.templates.center || [])];
      const tpl = all.find((t) => String(t.id) === String(targetId));
      if (!tpl) return;
      try {
        const ok = await insertHtmlIntoWord(tpl.template_body, tpl.plain_text, Boolean(replaceBtn));
        showToast(ok ? `تم إدراج القالب "${tpl.title}" في الوورد ✓` : 'بيئة Word غير متصلة للإدراج المباشر.', ok ? 'success' : 'warning');
      } catch (err) {
        showToast(err.message || 'تعذر إدراج القالب.', 'error');
      }
    });

    // Snippets / Macros insertion
    async function triggerQuickCodeInsert() {
      const input = byId('snippetCodeQuickInput');
      const code = input.value.trim();
      if (!code) return;
      const snippet = window.ManzoumaSnippets ? window.ManzoumaSnippets.findSnippetByCode(code) : null;
      if (!snippet) {
        showToast(`لم يتم العثور على اختصار بالكود "${code}".`, 'warning');
        return;
      }
      try {
        await insertTextAtWordCursor(snippet.text);
        input.value = '';
        showToast(`تم إدراج اختصار ${snippet.code} في موضع المؤشر ✓`, 'success');
      } catch (err) {
        showToast(err.message || 'تعذر إدراج الاختصار داخل الوورد.', 'error');
      }
    }

    byId('insertCodeQuickBtn').addEventListener('click', () => { void triggerQuickCodeInsert(); });
    byId('snippetCodeQuickInput').addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        void triggerQuickCodeInsert();
      }
    });

    byId('expandDocumentCodesBtn').addEventListener('click', async () => {
      try {
        const count = await expandSnippetsInWordBody();
        showToast(
          count > 0 ? `تم استبدال ${count} اختصار طبي داخل المستند ✓` : 'لا توجد أكواد اختصارات (#nl, #nk...) داخل نص المستند.',
          count > 0 ? 'success' : 'info'
        );
      } catch (err) {
        showToast(err.message || 'تعذر توسيع الأكواد داخل الوورد.', 'error');
      }
    });

    byId('snippetsListContainer').addEventListener('click', async (ev) => {
      const btn = ev.target.closest('[data-snippet-code]');
      if (!btn) return;
      const snippet = window.ManzoumaSnippets
        ? window.ManzoumaSnippets.findSnippetByCode(btn.dataset.snippetCode)
        : null;
      if (!snippet) return;
      try {
        const inserted = await insertTextAtWordCursor(snippet.text);
        showToast(inserted ? `تم إدراج ${snippet.code} في موضع المؤشر ✓` : 'افتح الإضافة أو النافذة المرافقة مع Word للإدراج.', inserted ? 'success' : 'warning');
      } catch (err) {
        showToast(err.message || 'تعذر إدراج الاختصار.', 'error');
      }
    });

    byId('addCustomSnippetBtn').addEventListener('click', () => {
      try {
        const added = window.ManzoumaSnippets.addCustomSnippet({
          code: byId('customSnippetCode').value,
          title: byId('customSnippetTitle').value,
          text: byId('customSnippetText').value
        });
        byId('customSnippetCode').value = '';
        byId('customSnippetTitle').value = '';
        byId('customSnippetText').value = '';
        renderSnippetsPanel();
        showToast(`تمت إضافة الاختصار ${added.code} بنجاح ✓`, 'success');
      } catch (err) {
        showToast(err.message, 'warning');
      }
    });

    // Prior Reports quick copy & comparison insert
    byId('priorsListContainer').addEventListener('click', async (ev) => {
      const copyBtn = ev.target.closest('[data-prior-copy]');
      if (copyBtn) {
        const prior = state.priorStudies.find((p) => String(p.id) === String(copyBtn.dataset.priorCopy));
        if (prior && prior.report_plain_text) {
          await copyTextQuick(prior.report_plain_text);
          showToast('تم نسخ التقرير السابق إلى الحافظة (Clipboard) ✓', 'success');
        }
        return;
      }
      const compBtn = ev.target.closest('[data-prior-compare]');
      if (compBtn) {
        const prior = state.priorStudies.find((p) => String(p.id) === String(compBtn.dataset.priorCompare));
        if (prior) {
          const line = `COMPARISON: Compared with prior ${examNameEn(prior.study_name) || prior.modality} (${prior.modality}) dated ${formatDateShort(prior.created_at)}.\n`;
          try {
            await insertTextAtWordCursor(line);
            showToast('تم إدراج سطر المقارنة في موضع المؤشر ✓', 'success');
          } catch (err) {
            showToast(err.message || 'تعذر إدراج سطر المقارنة.', 'error');
          }
        }
      }
    });
  }

  async function initTaskpane() {
    bindUiEvents();
    renderSnippetsPanel();

    const params = new URLSearchParams(window.location.search || '');
    const rawBridgePort = (params.get('bridgePort') || '').trim();
    if (/^[1-9]\d{0,4}$/.test(rawBridgePort) && Number(rawBridgePort) <= 65535) {
      state.mode = 'companion';
      state.bridgePort = Number(rawBridgePort);
      state.bridgeUrl = `http://127.0.0.1:${state.bridgePort}`;
      // Session-scoped bridge credential minted by the Word Helper for THIS
      // session only. Not a RIS token; useless outside this session.
      const rawBridgeToken = (params.get('bridgeToken') || '').trim();
      state.bridgeToken = /^[A-Za-z0-9_-]{16,128}$/.test(rawBridgeToken) ? rawBridgeToken : '';
    } else {
      state.mode = 'officejs';
      await ensureOfficeJsLoadedIfNeeded();
      if (window.Office && typeof window.Office.onReady === 'function') {
        try {
          await window.Office.onReady();
        } catch { /* fallback to browser mode */ }
      }
    }

    const customProps = await readCustomPropertiesFromWord();
    const rawStudyId = customProps.studyId || params.get('studyId') || params.get('caseId') || '';
    const rawToken = customProps.launchToken || params.get('token') || '';
    const rawServer = customProps.serverUrl || params.get('server') || window.location.origin;

    if (/^[1-9]\d*$/.test(String(rawStudyId).trim())) {
      state.studyId = Number(String(rawStudyId).trim());
    }
    state.launchToken = String(rawToken || '').trim();
    try {
      state.serverUrl = new URL(rawServer).origin;
    } catch {
      state.serverUrl = window.location.origin;
    }

    // License-aware helper: fetch the verified facility configuration in
    // parallel so the first paint is never delayed by it.
    void loadFacilityConfig();
    await loadCaseContext(false);
    subscribeStudyRealtime();

    window.addEventListener('pagehide', () => {
      if (state.sseSource) {
        try { state.sseSource.close(); } catch { /* ignore */ }
      }
      if (state.bridgeSseSource) {
        try { state.bridgeSseSource.close(); } catch { /* ignore */ }
      }
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => { void initTaskpane(); });
  } else {
    void initTaskpane();
  }
})();
