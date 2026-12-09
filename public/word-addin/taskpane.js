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

    byId('studyModalityNameChip').textContent = `${s.modality || ''} · ${s.study_name || ''}`;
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
          <span class="item-title">${escapeHtml(p.modality)} · ${escapeHtml(p.study_name)}</span>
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
      { key: 'pacs', icon: '🩻', label: 'صور الفحص', run: () => byId('openPacsBtn')?.click(), capability: 'pacs' },
      { key: 'guard', icon: '🛡', label: 'فحص الجودة', run: () => byId('runClinicalGuardBtn')?.click() }
    ],
    lab: [
      { key: 'templates', icon: '📂', label: 'قوالب التقارير المعملية', run: () => switchActiveTab('templates') },
      { key: 'snippets', icon: '⚡', label: 'المقتطفات السريعة', run: () => switchActiveTab('snippets'), toggle: 'enable_smart_macros' },
      { key: 'priors', icon: '🗂', label: 'التقارير السابقة', run: () => switchActiveTab('priors') },
      { key: 'lab_results', icon: '🧪', label: 'إدراج نتائج التحاليل', soon: true },
      { key: 'guard', icon: '🛡', label: 'فحص الجودة', run: () => byId('runClinicalGuardBtn')?.click() }
    ],
    clinic: [
      { key: 'templates', icon: '💊', label: 'الروشتات والتقارير', run: () => switchActiveTab('templates') },
      { key: 'snippets', icon: '⚡', label: 'المقتطفات السريعة', run: () => switchActiveTab('snippets'), toggle: 'enable_smart_macros' },
      { key: 'priors', icon: '🗂', label: 'المستندات السابقة', run: () => switchActiveTab('priors') },
      { key: 'certificate', icon: '📜', label: 'شهادة طبية', soon: true },
      { key: 'guard', icon: '🛡', label: 'فحص الجودة', run: () => byId('runClinicalGuardBtn')?.click() }
    ],
    physio: [
      { key: 'templates', icon: '📋', label: 'التقييمات وخطط العلاج', run: () => switchActiveTab('templates') },
      { key: 'snippets', icon: '⚡', label: 'المقتطفات السريعة', run: () => switchActiveTab('snippets'), toggle: 'enable_smart_macros' },
      { key: 'priors', icon: '🗂', label: 'مستندات المتابعة السابقة', run: () => switchActiveTab('priors') },
      { key: 'session_report', icon: '🗓', label: 'تقرير جلسة', soon: true },
      { key: 'guard', icon: '🛡', label: 'فحص الجودة', run: () => byId('runClinicalGuardBtn')?.click() }
    ],
    polyclinic: [
      { key: 'templates', icon: '📂', label: 'قوالب أقسام المجمع', run: () => switchActiveTab('templates') },
      { key: 'snippets', icon: '⚡', label: 'المقتطفات السريعة', run: () => switchActiveTab('snippets'), toggle: 'enable_smart_macros' },
      { key: 'priors', icon: '🗂', label: 'التقارير السابقة', run: () => switchActiveTab('priors') },
      { key: 'pacs', icon: '🩻', label: 'صور الفحص', run: () => byId('openPacsBtn')?.click(), capability: 'pacs' },
      { key: 'lab_results', icon: '🧪', label: 'إدراج نتائج التحاليل', soon: true },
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
          const line = `COMPARISON: Compared with prior ${prior.study_name || prior.modality} (${prior.modality}) dated ${formatDateShort(prior.created_at)}.\n`;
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
