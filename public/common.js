/* Shared Client Utilities for Radiology Center RIS */

(function (global) {
  'use strict';

  const ALLOWED_TAGS = new Set([
    'B', 'STRONG', 'I', 'EM', 'U', 'S', 'STRIKE', 'DEL', 'SUB', 'SUP',
    'H1', 'H2', 'H3', 'H4', 'P', 'BR', 'UL', 'OL', 'LI', 'DIV', 'SPAN', 'FONT',
    'TABLE', 'THEAD', 'TBODY', 'TFOOT', 'TR', 'TD', 'TH', 'COLGROUP', 'COL'
  ]);

  const ALLOWED_ALIGN = new Set(['left', 'right', 'center', 'justify']);
  const ALLOWED_DIR = new Set(['ltr', 'rtl']);
  const SAFE_CSS_COLOR_RE = /^(?:#[0-9a-fA-F]{3,8}|rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)|transparent|inherit|black|white|red|blue|navy|green|gray|grey|yellow|orange|teal)$/i;

  function sanitizeInlineStyle(rawStyle) {
    if (!rawStyle || typeof rawStyle !== 'string') return '';
    const safeParts = [];
    for (const decl of rawStyle.split(';')) {
      const idx = decl.indexOf(':');
      if (idx === -1) continue;
      const prop = decl.slice(0, idx).trim().toLowerCase();
      const val = decl.slice(idx + 1).trim();
      if (!val || /url\s*\(|expression\s*\(|javascript:|behavior:/i.test(val)) continue;

      if (prop === 'text-align' && ALLOWED_ALIGN.has(val.toLowerCase())) {
        safeParts.push(`text-align:${val.toLowerCase()}`);
      } else if (prop === 'font-size' && /^(?:[8-9]|[1-4][0-9])(?:\.\d+)?(?:px|pt|em|rem|%)$/i.test(val)) {
        safeParts.push(`font-size:${val}`);
      } else if (prop === 'font-family' && /^[a-zA-Z0-9\s,'"-]{1,90}$/.test(val)) {
        safeParts.push(`font-family:${val}`);
      } else if (prop === 'font-weight' && /^(?:normal|bold|[1-9]00)$/i.test(val)) {
        safeParts.push(`font-weight:${val}`);
      } else if (prop === 'font-style' && /^(?:normal|italic|oblique)$/i.test(val)) {
        safeParts.push(`font-style:${val.toLowerCase()}`);
      } else if (prop === 'text-decoration' && /^(?:none|underline|line-through|underline\s+line-through|line-through\s+underline)$/i.test(val)) {
        safeParts.push(`text-decoration:${val.toLowerCase()}`);
      } else if ((prop === 'color' || prop === 'background-color') && SAFE_CSS_COLOR_RE.test(val)) {
        safeParts.push(`${prop}:${val}`);
      } else if (prop === 'line-height' && /^(?:normal|[0-3](?:\.\d+)?(?:px|pt|em|rem|%)?)$/i.test(val)) {
        safeParts.push(`line-height:${val}`);
      } else if (prop === 'direction' && ALLOWED_DIR.has(val.toLowerCase())) {
        safeParts.push(`direction:${val.toLowerCase()}`);
      } else if (prop === 'border-collapse' && /^(?:collapse|separate)$/i.test(val)) {
        safeParts.push(`border-collapse:${val.toLowerCase()}`);
      } else if (prop === 'table-layout' && /^(?:fixed|auto)$/i.test(val)) {
        safeParts.push(`table-layout:${val.toLowerCase()}`);
      } else if (prop === 'vertical-align' && /^(?:top|middle|bottom|baseline)$/i.test(val)) {
        safeParts.push(`vertical-align:${val.toLowerCase()}`);
      } else if (prop === 'overflow-wrap' && /^(?:anywhere|break-word|normal)$/i.test(val)) {
        safeParts.push(`overflow-wrap:${val.toLowerCase()}`);
      } else if (prop === 'white-space' && /^(?:normal|nowrap|pre-wrap)$/i.test(val)) {
        safeParts.push(`white-space:${val.toLowerCase()}`);
      } else if (prop === 'width' || prop === 'height' || prop === 'max-width' || prop === 'max-height') {
        if (/^(?:auto|\d{1,4}(?:\.\d+)?(?:px|pt|em|rem|%|mm)?)$/i.test(val)) safeParts.push(`${prop}:${val}`);
      } else if (prop === 'padding' || prop === 'padding-top' || prop === 'padding-right' || prop === 'padding-bottom' || prop === 'padding-left'
        || prop === 'margin' || prop === 'margin-top' || prop === 'margin-right' || prop === 'margin-bottom' || prop === 'margin-left') {
        if (/^(?:auto|\d{1,3}(?:\.\d+)?(?:px|pt|em|rem|%|mm)(?:\s+\d{1,3}(?:\.\d+)?(?:px|pt|em|rem|%|mm)){0,3})$/i.test(val)) safeParts.push(`${prop}:${val}`);
      } else if (prop === 'border' || prop === 'border-top' || prop === 'border-right' || prop === 'border-bottom' || prop === 'border-left') {
        if (/^(?:\d{1,2}(?:\.\d+)?(?:px|pt)\s+)?(?:solid|dashed|dotted|double|none|hidden)(?:\s+(?:#[0-9a-fA-F]{3,8}|[a-z]{3,12}))?$/i.test(val)) safeParts.push(`${prop}:${val}`);
      }
    }
    return safeParts.join(';');
  }

  function escapeHtml(value) {
    if (value === null || value === undefined) return '';
    return String(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function sanitizeReportHtml(rawHtml) {
    if (!rawHtml || typeof rawHtml !== 'string') return '';
    const parser = new DOMParser();
    const doc = parser.parseFromString(rawHtml, 'text/html');

    function cleanNode(node) {
      if (node.nodeType === Node.TEXT_NODE) {
        return escapeHtml(node.textContent || '');
      }
      if (node.nodeType !== Node.ELEMENT_NODE) {
        return '';
      }
      const tag = node.tagName.toUpperCase();
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'IFRAME' || tag === 'OBJECT' || tag === 'SVG') {
        return '';
      }
      let childrenHtml = '';
      for (const child of node.childNodes) {
        childrenHtml += cleanNode(child);
      }
      if (!ALLOWED_TAGS.has(tag)) {
        return childrenHtml;
      }
      const lower = tag.toLowerCase();
      if (lower === 'br') return '<br>';

      let attrs = '';
      const rawStyle = node.getAttribute('style');
      if (rawStyle) {
        const safeStyle = sanitizeInlineStyle(rawStyle);
        if (safeStyle) attrs += ` style="${escapeHtml(safeStyle)}"`;
      }
      const rawAlign = (node.getAttribute('align') || '').trim().toLowerCase();
      if (rawAlign && ALLOWED_ALIGN.has(rawAlign)) {
        attrs += ` align="${rawAlign}"`;
      }
      const rawDir = (node.getAttribute('dir') || '').trim().toLowerCase();
      if (rawDir && ALLOWED_DIR.has(rawDir)) {
        attrs += ` dir="${rawDir}"`;
      }
      if (node.getAttribute('data-single-page') === '1') {
        attrs += ' data-single-page="1"';
      }
      if (lower === 'font') {
        const face = (node.getAttribute('face') || '').trim();
        if (face && /^[a-zA-Z0-9\s,'"-]{1,60}$/.test(face)) {
          attrs += ` face="${escapeHtml(face)}"`;
        }
        const size = (node.getAttribute('size') || '').trim();
        if (/^[1-7]$/.test(size)) {
          attrs += ` size="${size}"`;
        }
        const color = (node.getAttribute('color') || '').trim();
        if (color && SAFE_CSS_COLOR_RE.test(color)) {
          attrs += ` color="${escapeHtml(color)}"`;
        }
      }

      return `<${lower}${attrs}>${childrenHtml}</${lower}>`;
    }

    let output = '';
    for (const child of doc.body.childNodes) {
      output += cleanNode(child);
    }
    return output;
  }

  let isPageUnloading = false;
  if (typeof window !== 'undefined') {
    window.addEventListener('beforeunload', () => { isPageUnloading = true; });
    window.addEventListener('pagehide', () => { isPageUnloading = true; });
    window.addEventListener('pageshow', () => { isPageUnloading = false; });
  }

  // Keep the synchronizer token in memory; it is bound to the HttpOnly session.
  let csrfToken = '';
  let csrfLoading = null;
  async function ensureCsrfToken() {
    if (csrfToken) return csrfToken;
    if (!csrfLoading) {
      csrfLoading = fetch('/api/me', { credentials: 'same-origin', cache: 'no-store' })
        .then(response => response.ok ? response.json() : null)
        .then(data => { csrfToken = data?.csrf_token || ''; return csrfToken; })
        .finally(() => { csrfLoading = null; });
    }
    return csrfLoading;
  }

  // Arabic connectivity banner with recovery instructions. Shown when a request
  // fails at the network layer (server down, wrong server IP/port, LAN cable),
  // hidden automatically on the next successful response. No timers — the
  // banner only appears as a consequence of real failures.
  let serverOfflineBanner = null;
  function showServerOfflineBanner() {
    if (typeof document === 'undefined' || !document.body) return;
    if (serverOfflineBanner && serverOfflineBanner.isConnected) {
      serverOfflineBanner.classList.remove('hidden');
      return;
    }
    const banner = document.createElement('div');
    banner.id = 'risServerOfflineBanner';
    banner.setAttribute('dir', 'rtl');
    banner.className = 'fixed bottom-0 inset-x-0 z-[70] bg-rose-800 text-white px-4 py-3 shadow-2xl border-t-4 border-rose-400';
    banner.innerHTML = `
      <div class="max-w-4xl mx-auto flex flex-wrap items-start gap-3 justify-between">
        <div class="text-xs leading-relaxed font-bold min-w-0">
          تعذّر الوصول إلى خادم منظومة MedCore. تأكد من:
          <span class="font-normal">١) تشغيل الخادم المركزي، ٢) صحة عنوان IP والمنفذ المحفوظ في هذا الجهاز، ٣) توصيل كابل/واي فاي الشبكة، ٤) إعادة تشغيل خدمة MedCoreService من لوحة الإدارة على الخادم.</span>
        </div>
        <button type="button" id="risServerOfflineRetry" class="shrink-0 px-3.5 py-2 text-xs font-bold bg-white text-rose-800 rounded-lg hover:bg-rose-50">إعادة المحاولة</button>
      </div>`;
    document.body.appendChild(banner);
    serverOfflineBanner = banner;
    banner.querySelector('#risServerOfflineRetry')?.addEventListener('click', async () => {
      try {
        const probe = await fetch('/api/health?fast=1', { cache: 'no-store' });
        if (probe.ok) {
          hideServerOfflineBanner();
          showToast('عاد الاتصال بالخادم بنجاح.', 'success');
          return;
        }
      } catch (_) { /* still offline */ }
      showToast('ما زال الخادم غير متاح؛ تحقق من العنوان والشبكة ثم أعد المحاولة.', 'error');
    });
  }
  function hideServerOfflineBanner() {
    if (serverOfflineBanner && serverOfflineBanner.isConnected) serverOfflineBanner.classList.add('hidden');
  }

  async function apiFetch(url, options = {}) {
    const { skipAuthRedirect = false, csrfRetried = false, responseType = '', ...restOptions } = options || {};
    const config = {
      credentials: 'same-origin',
      ...restOptions,
      headers: {
        'X-Requested-With': 'XMLHttpRequest',
        ...(restOptions.headers || {})
      }
    };
    const method = (config.method || 'GET').toUpperCase();
    const sameOrigin = new URL(url, window.location.href).origin === window.location.origin;
    if (sameOrigin && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
      const token = await ensureCsrfToken();
      if (token) config.headers['X-CSRF-Token'] = token;
      config.redirect = 'error'; // Never forward a session-bound token across redirects.
    }
    if (config.body && !(config.body instanceof FormData) && !(config.body instanceof Blob) && typeof config.body === 'object') {
      config.headers = {
        'Content-Type': 'application/json',
        ...config.headers
      };
      config.body = JSON.stringify(config.body);
    }

    const maxAttempts = method === 'GET' ? 2 : 1;
    let response;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        response = await fetch(url, config);
        break;
      } catch (networkErr) {
        if (isPageUnloading || (networkErr && networkErr.name === 'AbortError')) {
          const abortError = new Error('تم إلغاء الطلب أثناء الانتقال بين الصفحات.');
          abortError.isNavigationAbort = true;
          throw abortError;
        }
        if (attempt < maxAttempts) {
          await new Promise((resolve) => setTimeout(resolve, 350));
          continue;
        }
        showServerOfflineBanner();
        throw new Error('تعذر الاتصال بالخادم المحلي. تحقق من عنوان الخادم والمنفذ (IP:Port) وسُلامة كابل الشبكة، ثم أعد المحاولة؛ وإن استمرت المشكلة أعد تشغيل خدمة MedCoreService على الخادم.');
      }
    }
    hideServerOfflineBanner();

    const contentType = response.headers.get('content-type') || '';
    const isJson = contentType.includes('application/json');
    const data = isJson ? await response.json().catch(() => ({})) : responseType === 'blob' && response.ok ? await response.blob() : await response.text();

    if (sameOrigin && isJson && data && data.csrf_token) csrfToken = data.csrf_token;
    if (sameOrigin && response.status === 403 && data?.code === 'CSRF_TOKEN' && !csrfRetried) {
      const previous = csrfToken;
      csrfToken = '';
      const refreshed = await ensureCsrfToken();
      // The guard rejected the request before any route handler ran. A new
      // session in another tab can safely be retried once with its new token.
      if (refreshed && refreshed !== previous) return apiFetch(url, { ...options, csrfRetried: true });
    }
    if (response.status === 401) csrfToken = '';
    if (!response.ok) {
      if (
        response.status === 401 &&
        !skipAuthRedirect &&
        typeof window !== 'undefined' &&
        !window.location.pathname.endsWith('/login.html') &&
        !String(url).startsWith('/api/login')
      ) {
        const nextUrl = `${window.location.pathname}${window.location.search}`;
        window.location.replace(`/login.html?next=${encodeURIComponent(nextUrl)}`);
      }
      const msg = (isJson && data && data.error) ? data.error : `خطأ من الخادم (${response.status})`;
      const err = new Error(msg);
      err.status = response.status;
      if (isJson && data?.code) err.code = data.code;
      throw err;
    }
    return data;
  }

  // ─── Dynamic Center Branding & Stationery Settings ─────────────────────────

  const DEFAULT_CENTER_SETTINGS = {
    id: 1,
    center_name_ar: '',
    center_name_en: '',
    tagline: '',
    address: '',
    phones: '',
    logo_path: '',
    social_qr_mode: 'disabled',
    social_qr_url: '',
    social_qr_path: '',
    social_qr_label: '',
    letterhead_path: '',
    use_custom_letterhead: 0,
    top_margin_mm: 42,
    bottom_margin_mm: 28,
    default_doctor_name: '',
    default_doctor_title: '',
    receipt_footer_note: '',
    facility_type: 'radiology',
    print_mode: 'digital_letterhead',
    auto_prune_images: 0,
    min_free_disk_gb: 15,
    prune_min_age_days: 180
  };

  function normalizeCenterSettings(raw) {
    const merged = { ...DEFAULT_CENTER_SETTINGS, ...(raw || {}) };
    merged.use_custom_letterhead = Number(merged.use_custom_letterhead) === 1 && Boolean(merged.letterhead_path) ? 1 : 0;
    const topM = Number(merged.top_margin_mm);
    const botM = Number(merged.bottom_margin_mm);
    merged.top_margin_mm = Number.isFinite(topM) ? Math.max(0, Math.min(120, topM)) : DEFAULT_CENTER_SETTINGS.top_margin_mm;
    merged.bottom_margin_mm = Number.isFinite(botM) ? Math.max(0, Math.min(120, botM)) : DEFAULT_CENTER_SETTINGS.bottom_margin_mm;
    const rawPrintMode = String(merged.print_mode || 'digital_letterhead').trim().toLowerCase();
    merged.print_mode = ['digital_letterhead', 'preprinted_paper'].includes(rawPrintMode) ? rawPrintMode : 'digital_letterhead';
    merged.auto_prune_images = Number(merged.auto_prune_images) ? 1 : 0;
    merged.min_free_disk_gb = Number.isFinite(Number(merged.min_free_disk_gb)) && Number(merged.min_free_disk_gb) > 0
      ? Number(merged.min_free_disk_gb)
      : 15;
    merged.prune_min_age_days = Number.isFinite(Number(merged.prune_min_age_days)) && Number(merged.prune_min_age_days) > 0
      ? Math.round(Number(merged.prune_min_age_days))
      : 180;
    const rawMode = String(merged.facility_mode || merged.facility_type || 'radiology').trim().toLowerCase();
    const validMode = ['radiology', 'clinic', 'lab', 'physio', 'polyclinic'].includes(rawMode) ? rawMode : 'radiology';
    merged.facility_type = validMode;
    merged.facility_mode = validMode;
    return merged;
  }

  function getFacilityVocabulary(settingsOverride) {
    const s = getCenterSettings(settingsOverride);
    if (s.facility_type === 'polyclinic') {
      return {
        facilityType: 'polyclinic',
        facilityLabel: 'مجمع طبي شامل',
        sendButtonLabel: 'إرسال للقسم المختص',
        resendButtonLabel: 'إعادة إرسال للقسم المختص',
        specialistTitle: 'الطبيب / الأخصائي',
        specialistPickerTitle: 'تحديد الطبيب أو أخصائي القسم المستلم',
        serviceNoun: 'الخدمة الطبية',
        servicePlural: 'الفحوصات والتحاليل والكشوفات والجلسات',
        documentNoun: 'التقرير الطبي المعتمد',
        documentEnTitle: 'COMPREHENSIVE MEDICAL REPORT',
        centerEnSubtitle: 'Comprehensive Medical Polyclinic',
        doctorPortalTitle: 'بوابة المجمع الطبي — الأشعة · المعمل · العيادات · العلاج الطبيعي'
      };
    }
    if (s.facility_type === 'physio') {
      return {
        facilityType: 'physio',
        facilityLabel: 'علاج طبيعي وتأهيل',
        sendButtonLabel: 'إرسال لأخصائي العلاج الطبيعي',
        resendButtonLabel: 'إعادة إرسال للأخصائي',
        specialistTitle: 'أخصائي العلاج الطبيعي',
        specialistPickerTitle: 'تحديد أخصائي العلاج الطبيعي المستلم',
        serviceNoun: 'الجلسة / التقييم',
        servicePlural: 'الجلسات وبرامج التأهيل',
        documentNoun: 'تقرير تطور الحالة والتأهيل',
        documentEnTitle: 'PHYSIOTHERAPY & REHABILITATION REPORT',
        centerEnSubtitle: 'Physiotherapy & Rehabilitation Center',
        doctorPortalTitle: 'بوابة أخصائي العلاج الطبيعي — التقييم الإكلينيكي ومتابعة الجلسات'
      };
    }
    if (s.facility_type === 'clinic') {
      return {
        facilityType: 'clinic',
        facilityLabel: 'عيادة طبية',
        sendButtonLabel: 'إرسال للطبيب',
        resendButtonLabel: 'إعادة إرسال للطبيب',
        specialistTitle: 'الطبيب',
        specialistPickerTitle: 'تحديد الطبيب المعالج المستلم',
        serviceNoun: 'الكشف',
        servicePlural: 'الكشوفات والزيارات',
        documentNoun: 'الروشتة والتقرير الطبي',
        documentEnTitle: 'MEDICAL REPORT & PRESCRIPTION',
        centerEnSubtitle: 'Specialized Medical Clinic',
        doctorPortalTitle: 'بوابة الطبيب — محرر الروشتة والتقارير A4'
      };
    }
    if (s.facility_type === 'lab') {
      return {
        facilityType: 'lab',
        facilityLabel: 'معمل تحاليل',
        sendButtonLabel: 'إرسال للأخصائي / المعمل',
        resendButtonLabel: 'إعادة إرسال للأخصائي',
        specialistTitle: 'الأخصائي / المعمل',
        specialistPickerTitle: 'تحديد أخصائي المعمل المستلم',
        serviceNoun: 'التحليل',
        servicePlural: 'التحاليل',
        documentNoun: 'نتيجة التحليل الطبي',
        documentEnTitle: 'LABORATORY REPORT',
        centerEnSubtitle: 'Medical Analysis Laboratory',
        doctorPortalTitle: 'بوابة الأخصائي — محرر نتائج التحاليل A4'
      };
    }
    return {
      facilityType: 'radiology',
      facilityLabel: 'مركز أشعة',
      sendButtonLabel: 'إرسال للطبيب',
      resendButtonLabel: 'إعادة إرسال للطبيب',
      specialistTitle: 'الطبيب',
      specialistPickerTitle: 'تحديد طبيب الأشعة المستلم',
      serviceNoun: 'الفحص',
      servicePlural: 'الفحوصات',
      documentNoun: 'تقرير الفحص الطبي',
      documentEnTitle: 'RADIOLOGY REPORT',
      centerEnSubtitle: 'Diagnostic Radiology Center',
      doctorPortalTitle: 'بوابة الطبيب — محرر تقارير A4 الرسمي'
    };
  }

  function readCachedCenterSettings() {
    try {
      const raw = sessionStorage.getItem('ris_center_settings_v1');
      if (!raw) return { ...DEFAULT_CENTER_SETTINGS };
      return normalizeCenterSettings(JSON.parse(raw));
    } catch (_) {
      return { ...DEFAULT_CENTER_SETTINGS };
    }
  }

  let currentCenterSettings = readCachedCenterSettings();
  let settingsLoadPromise = null;

  function getCenterSettings(override) {
    if (override && typeof override === 'object') {
      return normalizeCenterSettings({ ...currentCenterSettings, ...override });
    }
    return { ...currentCenterSettings };
  }

  // Paid add-on features baked into the active signed license payload.
  // The server includes `licensed_features` in /api/settings; anything not in
  // that array (trial / basic / legacy license) is treated as locked.
  const LICENSED_FEATURE_META = {
    prior_studies_archive: {
      key: 'prior_studies_archive',
      title: 'أرشيف الفحوصات السابقة والتصوير بالموبايل',
      badge: 'Pro Add-on',
      description: 'اربط تحاليل وأشعة وأوراق المريض السابقة (ملفات PDF أو صور) بملفه مباشرة، وصوّر مستنداته الجديدة بكاميرا هاتفك عبر رمز QR على الشبكة المحلية — تظهر جميعها للطبيب بجانب محرر التقرير مع عارض مكبّر.'
    }
  };

  function isFeatureLicensed(featureKey, settingsOverride) {
    const s = getCenterSettings(settingsOverride);
    return Array.isArray(s.licensed_features) && s.licensed_features.includes(featureKey);
  }

  // Informative upsell modal for locked Pro add-ons — never an error, just a
  // clear path for the center owner to request activation from the vendor.
  function openProFeatureModal(featureKey) {
    const meta = LICENSED_FEATURE_META[featureKey] || { title: featureKey, badge: 'Pro Add-on', description: 'ميزة إضافية مدفوعة غير مفعّلة في الترخيص الحالي.' };
    const existing = document.getElementById('risProFeatureModal');
    if (existing) existing.remove();
    const overlay = document.createElement('div');
    overlay.id = 'risProFeatureModal';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', meta.title);
    overlay.style.cssText = 'position:fixed;inset:0;z-index:9998;display:flex;align-items:center;justify-content:center;background:rgba(4,12,26,0.62);backdrop-filter:blur(3px);padding:1rem;';
    overlay.innerHTML = `
      <div dir="rtl" style="background:#fff;border-radius:1.25rem;max-width:29rem;width:100%;overflow:hidden;box-shadow:0 30px 70px -20px rgba(15,23,42,0.55);border:1px solid rgba(15,23,42,0.1);">
        <div style="background:linear-gradient(135deg,#0b1f3a,#115e59);color:#fff;padding:1.15rem 1.4rem;display:flex;align-items:center;gap:.75rem;">
          <span style="width:2.4rem;height:2.4rem;border-radius:.8rem;background:rgba(255,255,255,.14);display:inline-flex;align-items:center;justify-content:center;font-size:1.15rem;flex-shrink:0;">🔒</span>
          <div style="min-width:0;">
            <div style="font-size:.95rem;font-weight:800;">${meta.title}</div>
            <span style="display:inline-block;margin-top:.3rem;padding:.1rem .6rem;border-radius:999px;background:#fbbf24;color:#3f2d00;font-size:.68rem;font-weight:800;">${meta.badge} — إضافة مدفوعة</span>
          </div>
        </div>
        <div style="padding:1.15rem 1.4rem 1.35rem;">
          <p style="font-size:.82rem;line-height:1.9;color:#334155;margin:0 0 1rem;">${meta.description}</p>
          <div style="background:#f0fdfa;border:1px solid #99f6e4;border-radius:.9rem;padding:.7rem .9rem;font-size:.74rem;line-height:1.8;color:#115e59;margin-bottom:1rem;">
            لتفعيل الميزة: تواصل مع مزوّد المنظومة وأرسل بصمة الجهاز (Hardware ID) لإصدار مفتاح تفعيل يتضمن الإضافة، ثم فعّل المفتاح من شاشة الإدارة — تعمل الميزة فوراً دون إعادة تثبيت.
          </div>
          <button type="button" data-pro-modal-close style="width:100%;padding:.6rem;border-radius:.8rem;background:#0b1f3a;color:#fff;font-weight:800;font-size:.8rem;border:none;cursor:pointer;">فهمت — إغلاق</button>
        </div>
      </div>`;
    const close = () => overlay.remove();
    overlay.addEventListener('click', (ev) => {
      if (ev.target === overlay || ev.target.closest('[data-pro-modal-close]')) close();
    });
    document.addEventListener('keydown', function onEsc(ev) {
      if (ev.key === 'Escape') { close(); document.removeEventListener('keydown', onEsc); }
    });
    document.body.appendChild(overlay);
    overlay.querySelector('[data-pro-modal-close]')?.focus();
    return overlay;
  }

  function applyNavbarBranding(settingsInput) {
    if (typeof document === 'undefined') return;
    const s = getCenterSettings(settingsInput);
    const brandLinks = document.querySelectorAll('[data-brand-link], header a[href="index.html"]');
    brandLinks.forEach((link) => {
      if (link.closest('nav')) return;
      link.classList.add('inline-flex', 'items-center', 'gap-2.5', 'whitespace-nowrap', 'shrink-0');
      link.textContent = '';

      if (s.logo_path) {
        const img = document.createElement('img');
        img.src = s.logo_path;
        img.alt = s.center_name_ar || 'شعار المركز';
        img.referrerPolicy = 'no-referrer';
        img.className = 'w-8 h-8 object-contain shrink-0 rounded-md';
        img.onerror = function () {
          this.style.display = 'none';
        };
        link.appendChild(img);
      }

      const span = document.createElement('span');
      span.className = 'truncate max-w-[240px] sm:max-w-[320px]';
      span.textContent = s.center_name_ar || 'MedCore';
      link.appendChild(span);
    });

    if (document.title && document.title.includes('—')) {
      const pagePrefix = document.title.split('—')[0].trim();
      const brandLabel = s.center_name_ar
        ? (s.center_name_en ? `${s.center_name_ar} (${s.center_name_en})` : s.center_name_ar)
        : 'MedCore';
      if (pagePrefix && brandLabel) {
        document.title = `${pagePrefix} — ${brandLabel}`;
      }
    }

    if (document.body && !document.getElementById('medcorePoweredFooter')) {
      const footer = document.createElement('div');
      footer.id = 'medcorePoweredFooter';
      footer.className = 'no-print text-center py-2 px-4 text-[11px] font-medium text-slate-400 select-none';
      footer.setAttribute('dir', 'ltr');
      footer.textContent = 'MedCore · Powered by MK';
      document.body.appendChild(footer);
    }
  }

  function setCenterSettings(nextSettings, emitEvent = true) {
    currentCenterSettings = normalizeCenterSettings(nextSettings);
    try {
      sessionStorage.setItem('ris_center_settings_v1', JSON.stringify(currentCenterSettings));
    } catch (_) {}
    applyNavbarBranding(currentCenterSettings);
    if (emitEvent && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('ris:settings-updated', { detail: { ...currentCenterSettings } }));
    }
    return { ...currentCenterSettings };
  }

  async function loadCenterSettings(force = false) {
    if (!force && settingsLoadPromise) return settingsLoadPromise;
    settingsLoadPromise = apiFetch('/api/settings')
      .then((data) => setCenterSettings(data, true))
      .catch(() => {
        applyNavbarBranding(currentCenterSettings);
        return { ...currentCenterSettings };
      });
    return settingsLoadPromise;
  }

  if (typeof document !== 'undefined') {
    const bootBranding = () => {
      applyNavbarBranding(currentCenterSettings);
      loadCenterSettings(false);
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', bootBranding);
    } else {
      bootBranding();
    }
  }

  function formatCurrency(amount) {
    const num = Number(amount) || 0;
    return `${num.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 })} ج.م`;
  }

  function formatDateTime(isoString) {
    if (isoString == null || isoString === '') return '—';
    const normalized = typeof isoString === 'string' && !isoString.includes('T')
      ? isoString.replace(' ', 'T') + 'Z'
      : isoString;
    const dt = new Date(normalized);
    if (Number.isNaN(dt.getTime())) return String(isoString);
    return dt.toLocaleString('ar-EG', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit'
    });
  }

  function formatDateEn(isoString) {
    if (!isoString) return new Date().toLocaleDateString('en-GB');
    const normalized = isoString.includes('T') ? isoString : isoString.replace(' ', 'T') + 'Z';
    const dt = new Date(normalized);
    if (Number.isNaN(dt.getTime())) return isoString;
    return dt.toLocaleDateString('en-GB', {
      day: '2-digit',
      month: 'short',
      year: 'numeric'
    });
  }

  function statusMeta(status) {
    const vocab = getFacilityVocabulary();
    switch (status) {
      case 'completed':
        return { label: 'مكتمل (معتمد وجاهز)', shortLabel: 'مكتمل', textClass: 'text-emerald-700 font-bold' };
      case 'in_review':
        return { label: `تم الإرسال إلى ${vocab.specialistTitle} (قيد المراجعة)`, shortLabel: 'تم الإرسال ✓', textClass: 'text-indigo-700 font-bold' };
      case 'ready_for_review':
        return { label: `جاهز لمراجعة ${vocab.specialistTitle}`, shortLabel: 'جاهز للمراجعة', textClass: 'text-indigo-700 font-bold' };
      case 'in_progress':
        return { label: 'قيد الفحص / الكتابة', shortLabel: 'قيد الفحص', textClass: 'text-sky-700 font-semibold' };
      case 'cancelled':
        return { label: 'ملغى / مسحوب', shortLabel: 'ملغى', textClass: 'text-rose-700 font-bold' };
      case 'rescheduled':
        return { label: 'مؤجل إلى يوم آخر', shortLabel: 'مؤجل', textClass: 'text-amber-800 font-bold' };
      case 'waiting':
      default:
        return { label: 'في الانتظار', shortLabel: 'في الانتظار', textClass: 'text-amber-700 font-semibold' };
    }
  }

  function paymentMethodLabel(method) {
    const map = {
      Cash: 'نقدي (Cash)',
      InstaPay: 'إنستاباي (InstaPay)',
      Card: 'بطاقة بنكية / فيزا (Card)',
      Wallet: 'محفظة إلكترونية (Wallet)',
      'Vodafone Cash': 'فودافون كاش',
      Insurance: 'تأمين طبي'
    };
    return map[method] || method || 'نقدي';
  }

  function modalityTitle(modality) {
    const map = {
      'X-Ray': 'أشعة عادية (X-Ray)',
      CT: 'أشعة مقطعية (CT)',
      MRI: 'رنين مغناطيسي (MRI)',
      US: 'سونار (Ultrasound)',
      LAB: 'تحاليل طبية (LAB)',
      CLINIC: 'عيادة وكشف طبي (CLINIC)',
      PHYSIO: 'علاج طبيعي وتأهيل (PHYSIO)'
    };
    return map[modality] || modality;
  }

  // ─── Toast Notification Stack ──────────────────────────────────────────────

  function ensureToastContainer() {
    if (typeof document === 'undefined' || !document || !document.body) return null;
    let container = document.getElementById('risToastContainer');
    if (!container) {
      container = document.createElement('div');
      container.id = 'risToastContainer';
      container.setAttribute('aria-live', 'polite');
      container.className = 'fixed bottom-5 left-5 z-50 flex flex-col gap-2 max-w-sm w-full pointer-events-none px-4 sm:px-0';
      document.body.appendChild(container);
    }
    return container;
  }

  function showToast(message, type = 'success', durationMs = 3600) {
    const container = ensureToastContainer();
    if (!container) return;
    const styles = {
      success: 'bg-slate-900 text-white border-emerald-500/40',
      error: 'bg-red-700 text-white border-red-400/40',
      warning: 'bg-amber-700 text-white border-amber-400/40',
      info: 'bg-slate-800 text-white border-slate-600'
    };
    const prefixes = {
      success: 'تم بنجاح',
      error: 'تنبيه خطأ',
      warning: 'ملاحظة',
      info: 'معلومة'
    };

    const toast = document.createElement('div');
    toast.className = `ris-toast pointer-events-auto rounded-lg border px-4 py-3 shadow-lg flex items-start justify-between gap-3 text-sm ${styles[type] || styles.info}`;
    toast.innerHTML = `
      <div class="leading-relaxed">
        <div class="font-semibold text-xs opacity-80 mb-0.5">${escapeHtml(prefixes[type] || prefixes.info)}</div>
        <div>${escapeHtml(message)}</div>
      </div>
      <button type="button" aria-label="إغلاق" class="text-white/70 hover:text-white text-base leading-none px-1">&times;</button>
    `;

    const closeBtn = toast.querySelector('button');
    const dismiss = () => {
      toast.classList.remove('ris-toast-visible');
      setTimeout(() => toast.remove(), 200);
    };
    closeBtn.addEventListener('click', dismiss);

    container.appendChild(toast);
    requestAnimationFrame(() => toast.classList.add('ris-toast-visible'));
    if (durationMs > 0) {
      setTimeout(dismiss, durationMs);
    }
  }

  // ─── Accessible Confirmation Modal (Replaces window.confirm) ──────────────

  function showConfirmModal({ title = 'تأكيد الإجراء', message = '', confirmLabel = 'تأكيد', cancelLabel = 'إلغاء', dangerous = false }) {
    return new Promise((resolve) => {
      const overlay = document.createElement('div');
      overlay.className = 'fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4';
      overlay.setAttribute('role', 'dialog');
      overlay.setAttribute('aria-modal', 'true');

      const confirmClass = dangerous
        ? 'bg-red-600 hover:bg-red-700 text-white'
        : 'bg-teal-700 hover:bg-teal-800 text-white';

      overlay.innerHTML = `
        <div class="bg-white border border-slate-200 rounded-lg max-w-md w-full p-6 shadow-xl">
          <h3 class="text-base font-bold text-slate-900 mb-2">${escapeHtml(title)}</h3>
          <p class="text-sm text-slate-600 leading-relaxed mb-6">${escapeHtml(message)}</p>
          <div class="flex items-center justify-end gap-3">
            <button type="button" data-action="cancel" class="px-4 py-2 text-sm font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md transition-colors">
              ${escapeHtml(cancelLabel)}
            </button>
            <button type="button" data-action="confirm" class="px-4 py-2 text-sm font-semibold rounded-md transition-colors ${confirmClass}">
              ${escapeHtml(confirmLabel)}
            </button>
          </div>
        </div>
      `;

      const cleanup = (result) => {
        overlay.remove();
        resolve(result);
      };

      overlay.querySelector('[data-action="cancel"]')?.addEventListener('click', () => cleanup(false));
      overlay.querySelector('[data-action="confirm"]')?.addEventListener('click', () => cleanup(true));
      overlay.addEventListener('click', (e) => {
        if (e.target === overlay) cleanup(false);
      });

      document.body.appendChild(overlay);
      overlay.querySelector('[data-action="confirm"]').focus();
    });
  }

  function promptManagerPin() {
    return new Promise(resolve => {
      const overlay = document.createElement('div');
      overlay.className = 'fixed inset-0 z-[70] bg-slate-900/60 flex items-center justify-center p-4';
      overlay.setAttribute('role', 'dialog'); overlay.setAttribute('aria-modal', 'true');
      overlay.innerHTML = `<form class="bg-white rounded-xl p-5 w-full max-w-md space-y-3" dir="rtl">
        <label class="block text-sm font-bold">حذف المرفق يتطلب رمز المدير
          <input data-pin type="password" required autocomplete="off" class="atelier-input mt-2" dir="ltr"></label>
        <div class="flex gap-2"><button type="submit" class="btn-atelier-primary px-4 py-2">متابعة</button>
        <button type="button" data-cancel class="px-4 py-2 border rounded-lg">إلغاء</button></div></form>`;
      const close = value => { overlay.remove(); resolve(value); };
      overlay.querySelector('form').addEventListener('submit', event => { event.preventDefault(); close(overlay.querySelector('[data-pin]').value.trim() || null); });
      overlay.querySelector('[data-cancel]').addEventListener('click', () => close(null));
      overlay.addEventListener('click', event => { if (event.target === overlay) close(null); });
      overlay.addEventListener('keydown', event => { if (event.key === 'Escape') close(null); });
      document.body.appendChild(overlay); overlay.querySelector('[data-pin]').focus();
    });
  }

  // ─── Print Engine (Thermal 80mm Receipt & A4 Medical Report) ──────────────

  function ensurePrintHost() {
    let host = document.getElementById('printHost');
    if (!host) {
      host = document.createElement('div');
      host.id = 'printHost';
      document.body.appendChild(host);
    }
    return host;
  }

  function injectPageSizeStyle(cssRule) {
    let styleEl = document.getElementById('dynamicPrintPageStyle');
    if (!styleEl) {
      styleEl = document.createElement('style');
      styleEl.id = 'dynamicPrintPageStyle';
      document.head.appendChild(styleEl);
    }
    styleEl.textContent = cssRule;
  }

  function splitBrandTwoTone(nameStr, fallbackFirst, fallbackSecond) {
    const clean = String(nameStr || '').trim();
    if (!clean) return [fallbackFirst, fallbackSecond];
    const words = clean.split(/\s+/);
    if (words.length === 1) return [words[0], ''];
    const splitAt = Math.ceil(words.length / 2);
    return [words.slice(0, splitAt).join(' '), words.slice(splitAt).join(' ')];
  }

  function buildThermalReceiptHtml(study, queueNumber, settingsOverride) {
    const s = getCenterSettings(settingsOverride);
    const qNum = queueNumber || study.queue_number || study.id;
    const price = Number(study.price) || 0;
    const paid = Number(study.paid_amount) || 0;
    const remaining = Number(study.remaining_amount) || Math.max(0, price - paid);
    const logoBlock = s.logo_path
      ? `<img src="${escapeHtml(s.logo_path)}" alt="${escapeHtml(s.center_name_ar)}" crossorigin="anonymous" onerror="this.style.display='none'" style="width:44px; height:44px; object-fit:contain; display:block; margin:0 auto 5px auto;">`
      : '';

    return `
      <div class="thermal-receipt-sheet">
        <div style="text-align:center; margin-bottom:8px;">
          ${logoBlock}
          <div style="font-size:15px; font-weight:700; color:#0f3b68;">${escapeHtml(s.center_name_ar)}</div>
          <div style="font-size:11px; color:#334155;">${escapeHtml(s.center_name_en)} · إيصال سداد وحجز فحص</div>
          <div style="font-size:10px; color:#475569; margin-top:2px;">${escapeHtml(formatDateTime(study.created_at))}</div>
        </div>

        <div class="receipt-divider"></div>

        <div style="display:flex; align-items:stretch; justify-content:space-between; gap:8px; margin:8px 0; text-align:center;">
          <div style="flex:1; border:1.5px solid #0f3b68; border-radius:6px; padding:5px 4px; background:#f8fbff;">
            <div style="font-size:10px; font-weight:700; color:#0f3b68;">رقم الملف (Case ID)</div>
            <div style="font-size:24px; font-weight:800; line-height:1.15; color:#0f3b68; letter-spacing:0.03em;" class="font-mono">${escapeHtml(study.patient_code || study.patient_id || '—')}</div>
          </div>
          <div style="min-width:74px; border:1px dashed #94a3b8; border-radius:6px; padding:5px 6px;">
            <div style="font-size:10px; color:#475569;">الدور</div>
            <div style="font-size:22px; font-weight:700; line-height:1.15; color:#0f172a;" class="font-mono">#${escapeHtml(qNum)}</div>
          </div>
        </div>
        <div style="text-align:center; font-size:10.5px; color:#475569; margin-bottom:4px;" class="font-mono">${escapeHtml(study.accession_number)}</div>

        <div class="receipt-divider"></div>

        <table style="width:100%; border-collapse:collapse; font-size:11.5px;">
          <tr>
            <td style="padding:2px 0; color:#475569;">اسم المريض:</td>
            <td style="padding:2px 0; text-align:left; font-weight:700;">${escapeHtml(study.full_name)}</td>
          </tr>
          <tr>
            <td style="padding:2px 0; color:#475569;">السن / النوع:</td>
            <td style="padding:2px 0; text-align:left;">${escapeHtml(study.age || '—')} سنة · ${escapeHtml(study.gender || '—')}</td>
          </tr>
          ${study.referring_doctor ? `
          <tr>
            <td style="padding:2px 0; color:#475569;">الطبيب المحوّل:</td>
            <td style="padding:2px 0; text-align:left;">${escapeHtml(study.referring_doctor)}</td>
          </tr>` : ''}
        </table>

        <div class="receipt-divider"></div>

        <div style="margin:6px 0;">
          <div style="font-size:11px; color:#475569;">الجهاز: <strong style="color:#000;">${escapeHtml(study.modality)}</strong></div>
          <div style="font-size:12.5px; font-weight:700; margin-top:2px;">${escapeHtml(study.study_name)}</div>
        </div>

        <div class="receipt-divider"></div>

        <table style="width:100%; border-collapse:collapse; font-size:12px;">
          ${Number(study.discount_amount) > 0
            ? `<tr>
            <td style="padding:2px 0;">السعر الأصلي:</td>
            <td style="padding:2px 0; text-align:left; font-weight:600; color:#475569;" class="font-mono">${escapeHtml(formatCurrency(Number(study.original_price ?? price) || 0))}</td>
          </tr>
          <tr>
            <td style="padding:2px 0; color:#b45309;">الخصم:</td>
            <td style="padding:2px 0; text-align:left; font-weight:700; color:#b45309;" class="font-mono">−${escapeHtml(formatCurrency(Number(study.discount_amount) || 0))}</td>
          </tr>`
            : ''}
          <tr>
            <td style="padding:2px 0;">إجمالي التكلفة:</td>
            <td style="padding:2px 0; text-align:left; font-weight:600;" class="font-mono">${escapeHtml(formatCurrency(price))}</td>
          </tr>
          <tr>
            <td style="padding:2px 0;">المبلغ المدفوع:</td>
            <td style="padding:2px 0; text-align:left; font-weight:700;" class="font-mono">${escapeHtml(formatCurrency(paid))}</td>
          </tr>
          <tr>
            <td style="padding:2px 0;">المتبقي:</td>
            <td style="padding:2px 0; text-align:left; font-weight:700;" class="font-mono">${escapeHtml(formatCurrency(remaining))}</td>
          </tr>
          <tr>
            <td style="padding:2px 0; font-size:11px; color:#475569;">طريقة السداد:</td>
            <td style="padding:2px 0; text-align:left; font-size:11px;">${escapeHtml(paymentMethodLabel(study.payment_method))}</td>
          </tr>
        </table>

        <div class="receipt-divider"></div>

        <div style="text-align:center; font-size:10.5px; color:#334155; margin-top:6px; line-height:1.5;">
          ${s.receipt_footer_note ? `<div>${escapeHtml(s.receipt_footer_note)}</div>` : ''}
          ${s.address ? `<div style="margin-top:4px; font-size:10px; color:#475569;">${escapeHtml(s.address)}</div>` : ''}
          ${s.phones ? `<div dir="ltr" class="font-mono" style="margin-top:2px; font-size:10px; font-weight:700; color:#0f3b68;">${escapeHtml(s.phones)}</div>` : ''}
        </div>
      </div>
    `;
  }

  function buildAlamalLogoSvg(size = 52) {
    return `
      <svg width="${size}" height="${size}" viewBox="0 0 64 64" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
        <circle cx="32" cy="32" r="30" fill="#0f3b68"/>
        <circle cx="32" cy="32" r="24" stroke="#00a8e8" stroke-width="2.4" stroke-dasharray="110 20" stroke-linecap="round"/>
        <circle cx="32" cy="32" r="15" stroke="#ffffff" stroke-opacity="0.35" stroke-width="1.6"/>
        <path d="M20 32H44M32 20V44" stroke="#00a8e8" stroke-width="2.6" stroke-linecap="round"/>
        <circle cx="32" cy="32" r="5" fill="#ffffff"/>
        <circle cx="32" cy="32" r="2.3" fill="#00a8e8"/>
      </svg>
    `;
  }

  function buildAlamalPulseDividerSvg() {
    return `
      <svg viewBox="0 0 720 22" width="100%" height="20" preserveAspectRatio="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" style="display:block; margin: 6px 0 13px 0;">
        <defs>
          <linearGradient id="alamalPulseGradL" x1="0%" y1="0%" x2="100%" y2="0%">
            <stop offset="0%" stop-color="#142c57" stop-opacity="0"/>
            <stop offset="28%" stop-color="#142c57" stop-opacity="0.72"/>
            <stop offset="100%" stop-color="#142c57" stop-opacity="1"/>
          </linearGradient>
          <linearGradient id="alamalPulseGradR" x1="0%" y1="0%" x2="100%" y2="0%">
            <stop offset="0%" stop-color="#006794" stop-opacity="1"/>
            <stop offset="72%" stop-color="#006794" stop-opacity="0.72"/>
            <stop offset="100%" stop-color="#006794" stop-opacity="0"/>
          </linearGradient>
        </defs>
        <line x1="0" y1="11" x2="322" y2="11" stroke="url(#alamalPulseGradL)" stroke-width="2.1" stroke-linecap="round"/>
        <polyline points="322,11 334,11 339,7 344,15 352,2 362,20 370,6 376,12 384,11" fill="none" stroke="#142c57" stroke-width="2.1" stroke-linejoin="round" stroke-linecap="round"/>
        <polyline points="352,2 362,20 370,6 376,12 384,11" fill="none" stroke="#006794" stroke-width="2.1" stroke-linejoin="round" stroke-linecap="round"/>
        <line x1="384" y1="11" x2="720" y2="11" stroke="url(#alamalPulseGradR)" stroke-width="2.1" stroke-linecap="round"/>
      </svg>
    `;
  }

  // ─── Official Digital Letterhead (Header · Patient Grid · Signature · Footer) ─
  // A single source of truth for the live doctor editor, print, preview and PDF.

  function formatDateTimeEn(isoString) {
    if (!isoString) return '';
    const normalized = String(isoString).includes('T') ? String(isoString) : String(isoString).replace(' ', 'T') + 'Z';
    const dt = new Date(normalized);
    if (Number.isNaN(dt.getTime())) return String(isoString);
    return dt.toLocaleString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  }

  function buildAlamalWatermarkHtml(settingsOverride) {
    const s = getCenterSettings(settingsOverride);
    if (s.use_custom_letterhead && s.letterhead_path) return '';
    const mark = s.logo_path
      ? `<img src="${escapeHtml(s.logo_path)}" alt="" crossorigin="anonymous" onerror="this.style.display='none'" class="lh-watermark-img">`
      : buildAlamalLogoSvg(240);
    return `<div class="alamal-watermark" aria-hidden="true">${mark}</div>`;
  }

  function buildAlamalHeaderHtml(settingsOverride) {
    const s = getCenterSettings(settingsOverride);
    if (s.use_custom_letterhead && s.letterhead_path) return '';
    const vocab = getFacilityVocabulary(s);
    const logo = s.logo_path
      ? `<img src="${escapeHtml(s.logo_path)}" alt="${escapeHtml(s.center_name_en || s.center_name_ar)}" crossorigin="anonymous" onerror="this.style.display='none'" class="lh-logo">`
      : `<span class="lh-logo">${buildAlamalLogoSvg(58)}</span>`;
    return `
      <div class="lh-header">
        <div class="lh-header-row">
          <div class="lh-brand-en">
            ${logo}
            <div class="lh-brand-en-text">
              <div class="lh-name-en">${escapeHtml(s.center_name_en || '')}</div>
              <div class="lh-sub-en">${escapeHtml(vocab.centerEnSubtitle)}</div>
            </div>
          </div>
          <div class="lh-brand-ar arabic-text">
            <div class="lh-name-ar">${escapeHtml(s.center_name_ar || '')}</div>
            ${s.tagline ? `<div class="lh-tagline">${escapeHtml(s.tagline)}</div>` : ''}
          </div>
        </div>
        <div class="lh-rule" aria-hidden="true"><span class="lh-rule-a"></span><span class="lh-rule-b"></span></div>
      </div>
    `;
  }

  // The footer QR is center-wide contact information, never a verification token.
  function getReportQrSource(_study, settingsOverride) {
    const s = getCenterSettings(settingsOverride);
    if (!['url', 'image'].includes(s.social_qr_mode) || !s.social_qr_path) return null;
    return { src: s.social_qr_path, label: s.social_qr_label || 'تواصل مع المركز' };
  }

  function buildContactQrHtml(settingsOverride) {
    const qr = getReportQrSource(null, settingsOverride);
    if (!qr) return '';
    return `<div class="lh-footer-qr">
      <img src="${escapeHtml(qr.src)}" alt="رمز التواصل مع المركز" crossorigin="anonymous" onerror="this.closest('.lh-footer-qr').style.visibility='hidden'">
      <div class="lh-footer-qr-label arabic-text" dir="auto">${escapeHtml(qr.label)}</div>
    </div>`;
  }

  function buildContactQrOverlayHtml(settingsOverride) {
    const qr = buildContactQrHtml(settingsOverride);
    return qr ? `<div class="contact-qr-overlay">${qr}</div>` : '';
  }

  function buildAlamalFooterHtml(settingsOverride, _study = null) {
    const s = getCenterSettings(settingsOverride);
    if (s.use_custom_letterhead && s.letterhead_path) return '';
    const pinIcon = '<svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7zm0 9.5a2.5 2.5 0 110-5 2.5 2.5 0 010 5z"/></svg>';
    const phoneIcon = '<svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M6.62 10.79a15.053 15.053 0 006.59 6.59l2.2-2.2a1 1 0 011.01-.24c1.12.37 2.33.57 3.58.57a1 1 0 011 1V20a1 1 0 01-1 1C10.61 21 3 13.39 3 4a1 1 0 011-1h3.5a1 1 0 011 1c0 1.25.2 2.46.57 3.58a1 1 0 01-.25 1.01l-2.2 2.2z"/></svg>';
    return `
      <div class="alamal-dual-footer lh-footer">
        ${buildContactQrHtml(s)}
        <div class="lh-footer-contact arabic-text">
          <div class="lh-footer-center">${escapeHtml(s.center_name_ar || '')}${s.center_name_en ? ` <span>· ${escapeHtml(s.center_name_en)}</span>` : ''}</div>
          ${s.address ? `<div class="lh-footer-line">${pinIcon}<span>${escapeHtml(s.address)}</span></div>` : ''}
          ${s.phones ? `<div class="lh-footer-line">${phoneIcon}<span dir="ltr" class="lh-footer-phones">${escapeHtml(s.phones)}</span></div>` : ''}
        </div>
      </div>
    `;
  }

  function buildReportMetaTableHtml(study = {}) {
    const has = Boolean(study && (study.id || study.full_name));
    const genderEn = study.gender === 'أنثى' ? 'Female' : study.gender === 'ذكر' ? 'Male' : (study.gender || '—');
    const ageDisplay = study.age ? `${study.age} Y` : '—';
    const refDoctor = study.referring_doctor || (has ? 'Self / Not specified' : '—');
    const cell = (labelEn, labelAr, valueHtml, extraClass = '') => `
      <td class="lh-meta-cell ${extraClass}">
        <div class="lh-meta-label"><span>${labelEn}</span><span class="arabic-text">${labelAr}</span></div>
        <div class="lh-meta-value">${valueHtml}</div>
      </td>`;
    const examHtml = has
      ? `${escapeHtml(study.study_name || '—')}${study.modality ? ` <span class="lh-meta-muted">(${escapeHtml(study.modality)})</span>` : ''}`
      : '—';
    const codeHtml = has
      ? `<span class="lh-mono">${escapeHtml(study.patient_code || study.patient_id || '—')}</span>${study.accession_number ? ` <span class="lh-meta-muted lh-mono">· ${escapeHtml(study.accession_number)}</span>` : ''}`
      : '—';
    return `
      <table class="lh-meta">
        <colgroup><col style="width:40%"><col style="width:30%"><col style="width:30%"></colgroup>
        <tbody>
          <tr>
            ${cell('Patient Name', 'اسم المريض', `<span dir="auto" class="lh-meta-name">${escapeHtml(study.full_name || '—')}</span>`)}
            ${cell('Age / Sex', 'السن / النوع', has ? `${escapeHtml(ageDisplay)} / ${escapeHtml(genderEn)}` : '—')}
            ${cell('Date', 'التاريخ', has ? `<span class="lh-mono">${escapeHtml(formatDateEn(study.created_at))}</span>` : '—')}
          </tr>
          <tr>
            ${cell('Case Code', 'كود الحالة', codeHtml)}
            ${cell('Examination', 'الفحص', examHtml, 'lh-meta-exam')}
            ${cell('Referring Physician', 'الطبيب المعالج', `<span dir="auto">${escapeHtml(refDoctor)}</span>`)}
          </tr>
        </tbody>
      </table>
    `;
  }

  function buildReportTitleHtml(settingsOverride) {
    const s = getCenterSettings(settingsOverride);
    return `<div class="lh-report-title"><span>${escapeHtml(getFacilityVocabulary(s).documentEnTitle)}</span></div>`;
  }

  // Doctor signature + digital stamp. Rendered only when signed (approved report or
  // explicit "insert signature"); otherwise an empty, zero-height placeholder is kept so
  // pagination code can always find the block.
  function buildDoctorSignatureHtml({ signed = false, name = '', title = '', signedAt = '', settings = null } = {}) {
    const s = getCenterSettings(settings);
    if (!signed) return '<div class="report-signature-block is-unsigned" aria-hidden="true"></div>';
    const when = signedAt ? formatDateTimeEn(signedAt) : formatDateTimeEn(new Date().toISOString());
    const stampDate = signedAt ? formatDateEn(signedAt) : formatDateEn(new Date().toISOString());
    const stampName = s.center_name_en || s.center_name_ar || '';
    return `
      <div class="report-signature-block is-signed">
        <div class="lh-sign-meta">
          <div class="lh-sign-meta-title">Report signature</div>
          <div>Signed: <span class="lh-mono">${escapeHtml(when)}</span></div>
        </div>
        <div class="lh-sign-main">
          <div class="lh-stamp" aria-hidden="true">
            <span class="lh-stamp-top">${escapeHtml(stampName)}</span>
            <span class="lh-stamp-mid">APPROVED</span>
            <span class="lh-stamp-date">${escapeHtml(stampDate)}</span>
          </div>
          <div class="lh-sign-text">
            <div class="lh-sign-script" dir="auto">${escapeHtml(name)}</div>
            <div class="lh-sign-line"></div>
            <div class="lh-sign-name" dir="auto">${escapeHtml(name)}</div>
            <div class="lh-sign-title" dir="auto">${escapeHtml(title)}</div>
          </div>
        </div>
      </div>
    `;
  }

  function resolveSignatureForStudy(study, doctorName, settingsOverride) {
    const s = getCenterSettings(settingsOverride);
    let localName = '';
    try { localName = localStorage.getItem('ris_doctor_name') || ''; } catch (_) {}
    const signed = study && study.include_signature !== undefined
      ? Boolean(study.include_signature)
      : Boolean(study && study.status === 'completed');
    // An approved report keeps the name it was signed with, wherever it is reprinted.
    const storedSigner = study && study.status === 'completed' && study.include_signature === undefined
      ? (study.signed_by_name || '')
      : '';
    return {
      signed,
      name: storedSigner || doctorName || (study && study.signed_by_name) || (study && study.assigned_doctor_name) || localName || s.default_doctor_name || 'Dr. Consultant Radiologist',
      title: s.default_doctor_title || 'Consultant Radiologist',
      signedAt: (study && study.signed_at) || '',
      settings: s
    };
  }

  function buildA4ReportHtml(study, doctorName = '', settingsOverride = null, previewOptions = {}) {
    const s = getCenterSettings(settingsOverride);
    const safeReport = sanitizeReportHtml(study.report_text || '<p>No report findings recorded.</p>');
    const isPreprinted = s.print_mode === 'preprinted_paper';
    const isCustom = !isPreprinted && Boolean(s.use_custom_letterhead && s.letterhead_path);
    const usesMargins = isPreprinted || isCustom;
    const topMm = Number(s.top_margin_mm) || 0;
    const bottomMm = Math.max(Number(s.bottom_margin_mm) || 0, usesMargins && getReportQrSource(null, s) ? 27 : 0);
    const innerPaddingStyle = usesMargins ? `padding: ${topMm}mm 15mm ${bottomMm}mm 15mm;` : '';
    const sig = resolveSignatureForStudy(study, doctorName, s);
    if (previewOptions && previewOptions.includeSignature !== undefined) sig.signed = Boolean(previewOptions.includeSignature);

    const marginGuidesHtml = usesMargins && previewOptions.showMarginGuides
      ? `
        <div class="letterhead-margin-guide letterhead-margin-guide-top" style="height:${topMm}mm;">
          <span>الهامش العلوي: ${topMm} mm</span>
        </div>
        <div class="letterhead-margin-guide letterhead-margin-guide-bottom" style="height:${bottomMm}mm;">
          <span>الهامش السفلي: ${bottomMm} mm</span>
        </div>
      `
      : '';

    // NOTE: page-local print adapters rely on this structure: header elements first,
    // then the metadata TABLE, and the signature block as the LAST child of .alamal-a4-inner.
    return `
      <div class="alamal-a4-sheet${usesMargins ? ' is-custom-letterhead' : ''}${isPreprinted ? ' is-preprinted-paper' : ''}">
        ${isCustom ? `<img src="${escapeHtml(s.letterhead_path)}" alt="" crossorigin="anonymous" class="alamal-custom-letterhead-bg">` : ''}
        ${marginGuidesHtml}
        ${usesMargins ? '' : buildAlamalWatermarkHtml(s)}

        <div class="alamal-a4-inner" style="${innerPaddingStyle}">
          ${usesMargins ? '' : buildAlamalHeaderHtml(s)}
          ${buildReportMetaTableHtml(study)}
          ${buildReportTitleHtml(s)}
          <div class="report-rendered" style="flex:1; min-height:320px;">
            ${safeReport}
          </div>
          ${buildDoctorSignatureHtml(sig)}
        </div>

        ${usesMargins ? buildContactQrOverlayHtml(s) : buildAlamalFooterHtml(s, study)}
      </div>
    `;
  }

  function openPrintPreviewModal({ title, htmlContent, mode, onPrint }) {
    const existing = document.getElementById('risPrintModal');
    if (existing) existing.remove();

    const overlay = document.createElement('div');
    overlay.id = 'risPrintModal';
    overlay.className = 'fixed inset-0 z-50 bg-slate-900/60 flex items-center justify-center p-4 overflow-y-auto';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');

    const maxW = mode === 'receipt' ? 'max-w-md' : 'max-w-4xl';

    overlay.innerHTML = `
      <div class="bg-white border border-slate-200 rounded-lg ${maxW} w-full max-h-[92vh] flex flex-col shadow-2xl">
        <div class="flex items-center justify-between gap-4 px-5 py-3.5 border-b border-slate-200 bg-slate-50 rounded-t-lg">
          <h3 class="text-sm font-bold text-slate-900">${escapeHtml(title)}</h3>
          <div class="flex items-center gap-2">
            <button type="button" data-action="print" class="px-4 py-1.5 text-xs font-semibold bg-teal-700 hover:bg-teal-800 text-white rounded-md transition-colors whitespace-nowrap">
              طباعة الآن
            </button>
            <button type="button" data-action="close" class="px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-100 rounded-md transition-colors whitespace-nowrap">
              إغلاق
            </button>
          </div>
        </div>
        <div class="p-6 overflow-y-auto bg-slate-100/80 flex-1 ris-scroll">
          <div class="bg-white border border-slate-200 shadow-sm mx-auto ${mode === 'receipt' ? 'w-fit' : 'w-full'}">
            ${htmlContent}
          </div>
        </div>
      </div>
    `;

    const close = () => overlay.remove();
    overlay.querySelector('[data-action="close"]')?.addEventListener('click', close);
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) close();
    });

    overlay.querySelector('[data-action="print"]')?.addEventListener('click', () => {
      if (typeof onPrint === 'function') {
        try { onPrint(); } catch (_) { /* ignore */ }
      }
      executePrint(htmlContent, mode);
    });

    document.body.appendChild(overlay);
  }

  function executePrint(htmlContent, mode) {
    const host = ensurePrintHost();
    host.innerHTML = htmlContent;
    document.body.classList.remove('print-mode-receipt', 'print-mode-report');
    if (mode === 'receipt') {
      document.body.classList.add('print-mode-receipt');
      injectPageSizeStyle('@page { size: 80mm auto; margin: 3mm; }');
    } else {
      document.body.classList.add('print-mode-report');
      injectPageSizeStyle('@page { size: A4 portrait; margin: 0mm; }');
    }
    window.print();
  }

  function previewThermalReceipt(study, queueNumber) {
    const html = buildThermalReceiptHtml(study, queueNumber);
    openPrintPreviewModal({
      title: `معاينة إيصال حراري (80mm) — ${study.accession_number || ''}`,
      htmlContent: html,
      mode: 'receipt',
      onPrint: () => {
        if (study && study.id) {
          apiFetch(`/api/studies/${encodeURIComponent(study.id)}/receipt-printed`, {
            method: 'POST',
            body: JSON.stringify({})
          })
            .then((resp) => {
              if (resp && resp.study) {
                study.receipt_printed_count = resp.study.receipt_printed_count;
                study.receipt_locked = resp.study.receipt_locked;
              } else {
                study.receipt_printed_count = (Number(study.receipt_printed_count) || 0) + 1;
                study.receipt_locked = true;
              }
              window.dispatchEvent(new CustomEvent('ris:receipt-printed', { detail: { study_id: study.id, study } }));
            })
            .catch(() => {});
        }
      }
    });
  }

  function buildShiftHandoverReceiptHtml(zReport) {
    const s = getCenterSettings();
    const z = zReport || {};
    const sh = z.shift || {};
    const cb = z.cash_breakdown || {};
    const pm = z.by_payment_method || {};
    const dt = formatDateTime(sh.closed_at || new Date().toISOString());
    const pmRows = Object.entries(pm)
      .filter(([, v]) => Number(v && v.count) > 0 || Number(v && v.amount) !== 0)
      .map(([k, v]) => `
        <tr>
          <td style="padding:2px 0;">${escapeHtml(paymentMethodLabel(k))} (${Number(v.count || 0)})</td>
          <td style="padding:2px 0; text-align:left; font-weight:700;" class="font-mono">${escapeHtml(formatCurrency(v.amount || 0))}</td>
        </tr>`)
      .join('') || `<tr><td colspan="2" style="padding:2px 0; color:#64748b;">لا توجد حركات مسجلة</td></tr>`;
    return `
      <div class="thermal-receipt-sheet" dir="rtl" style="font-family:'Cairo','Tajawal',sans-serif;max-width:76mm;margin:0 auto;padding:4mm;color:#0f172a;background:#fff;border:1px dashed #94a3b8;border-radius:6px;">
        <div style="text-align:center;margin-bottom:6px;">
          <div style="font-size:13px;font-weight:800;color:#0f3b68;">${escapeHtml(s.center_name_ar || 'المنشأة الطبية')}</div>
          <div style="font-size:11px;font-weight:800;color:#0f766e;margin-top:2px;">تقرير تقفيل الوردية وتسليم العهدة (Z-Report)</div>
          <div style="font-size:10px;color:#475569;margin-top:2px;">وردية رقم #${escapeHtml(String(sh.id || 'الحالية'))} — ${escapeHtml(dt)}</div>
          <div style="font-size:10.5px;font-weight:700;color:#1e293b;margin-top:2px;">الموظف: ${escapeHtml(sh.employee_name || '—')}</div>
        </div>
        <div class="receipt-divider"></div>
        <div style="font-size:10.5px;font-weight:800;color:#0f3b68;margin-bottom:3px;">تفصيل التحصيل حسب طريقة الدفع:</div>
        <table style="width:100%;font-size:11px;border-collapse:collapse;">
          ${pmRows}
        </table>
        <div class="receipt-divider"></div>
        <table style="width:100%;font-size:11px;border-collapse:collapse;">
          <tr>
            <td style="padding:2px 0;">نقدي كشوفات/خدمات جديدة:</td>
            <td style="padding:2px 0;text-align:left;" class="font-mono">${escapeHtml(formatCurrency(cb.cash_initial || 0))}</td>
          </tr>
          <tr>
            <td style="padding:2px 0;">نقدي تحصيل مديونيات سابقة:</td>
            <td style="padding:2px 0;text-align:left;" class="font-mono">${escapeHtml(formatCurrency(cb.cash_debt_installments || 0))}</td>
          </tr>
          ${Number(cb.cash_refunds || 0) !== 0 ? `<tr><td style="padding:2px 0;color:#be123c;">مرتجعات نقدية:</td><td style="padding:2px 0;text-align:left;color:#be123c;" class="font-mono">${escapeHtml(formatCurrency(cb.cash_refunds || 0))}</td></tr>` : ''}
          <tr>
            <td style="padding:2px 0;color:#b45309;">(-) مصروفات نثرية بالوردية:</td>
            <td style="padding:2px 0;text-align:left;color:#b45309;font-weight:700;" class="font-mono">${escapeHtml(formatCurrency(z.petty_cash_total || 0))}</td>
          </tr>
          <tr style="border-top:1px solid #cbd5e1;">
            <td style="padding:4px 0;font-weight:800;color:#0f766e;">صافي النقدية الفعلية بالدرج:</td>
            <td style="padding:4px 0;text-align:left;font-weight:900;font-size:12.5px;color:#0f766e;" class="font-mono">${escapeHtml(formatCurrency(z.net_drawer_cash || 0))}</td>
          </tr>
          ${sh.handed_amount != null ? `
          <tr>
            <td style="padding:2px 0;font-weight:700;">المُسلّم الفعلي للإدارة:</td>
            <td style="padding:2px 0;text-align:left;font-weight:800;" class="font-mono">${escapeHtml(formatCurrency(sh.handed_amount))}</td>
          </tr>` : ''}
        </table>
        <div class="receipt-divider"></div>
        <div style="display:flex;justify-content:space-between;font-size:10px;color:#475569;margin-top:10px;padding-top:6px;">
          <div>توقيع المسلّم: ....................</div>
          <div>توقيع المستلم: ....................</div>
        </div>
      </div>
    `;
  }

  function previewShiftHandoverReceipt(zReport) {
    const html = buildShiftHandoverReceiptHtml(zReport);
    openPrintPreviewModal({
      title: `إيصال تسليم عهدة وتقفيل وردية (Z-Report)`,
      htmlContent: html,
      mode: 'receipt'
    });
  }

  function buildInstallmentReceiptHtml(receipt) {
    const s = getCenterSettings();
    const r = receipt || {};
    const dt = formatDateTime(r.created_at || new Date().toISOString());
    const remAfter = Math.max(0, Number(r.remaining_amount_after) || 0);
    return `
      <div class="thermal-receipt-sheet" dir="rtl" style="font-family:'Cairo','Tajawal',sans-serif;max-width:76mm;margin:0 auto;padding:4mm;color:#0f172a;background:#fff;border:1px dashed #94a3b8;border-radius:6px;">
        <div style="text-align:center;border-bottom:1.5px solid #0f172a;padding-bottom:6px;margin-bottom:8px;">
          <div style="font-size:15px;font-weight:800;">${escapeHtml(s.center_name_ar || 'المركز الطبي')}</div>
          ${s.tagline ? `<div style="font-size:11px;color:#475569;margin-top:2px;">${escapeHtml(s.tagline)}</div>` : ''}
          <div style="display:inline-block;margin-top:6px;padding:2px 10px;background:#0f172a;color:#fff;border-radius:4px;font-size:12px;font-weight:700;">إيصال تحصيل دفعة / سداد مديونية</div>
        </div>
        <div style="font-size:11.5px;line-height:1.65;">
          <div><strong>رقم الإيصال:</strong> <span style="font-family:monospace;">${escapeHtml(r.receipt_number || '—')}</span></div>
          <div><strong>التاريخ والوقت:</strong> ${escapeHtml(dt)}</div>
          <div><strong>اسم المريض:</strong> ${escapeHtml(r.patient_name || '—')} (${escapeHtml(r.patient_code || '—')})</div>
          <div><strong>الخدمة / الباقة:</strong> ${escapeHtml(r.service_name || '—')}</div>
          <div><strong>المرجع:</strong> <span style="font-family:monospace;">${escapeHtml(r.ref_code || '—')}</span></div>
          ${r.contracted_entity_name ? `<div><strong>الجهة المتعاقدة:</strong> ${escapeHtml(r.contracted_entity_name)}</div>` : ''}
          <div><strong>وسيلة السداد:</strong> ${escapeHtml(paymentMethodLabel(r.payment_method))}</div>
          <div><strong>الموظف المحصّل:</strong> ${escapeHtml(r.collected_by_name || '—')}</div>
        </div>
        <div style="margin-top:8px;padding-top:6px;border-top:1px dashed #64748b;font-size:12px;line-height:1.75;">
          <div style="display:flex;justify-content:space-between;"><span>إجمالي المطلوب:</span><strong>${escapeHtml(formatCurrency(r.total_amount || 0))}</strong></div>
          <div style="display:flex;justify-content:space-between;background:#ecfdf5;padding:3px 6px;border-radius:4px;color:#047857;font-size:13px;"><span>الدفعة المحصّلة الآن:</span><strong>${escapeHtml(formatCurrency(r.amount || 0))}</strong></div>
          <div style="display:flex;justify-content:space-between;"><span>إجمالي المدفوع حتى الآن:</span><strong>${escapeHtml(formatCurrency(r.paid_amount_after || 0))}</strong></div>
          <div style="display:flex;justify-content:space-between;color:${remAfter > 0 ? '#b91c1c' : '#0f766e'};font-weight:800;"><span>المتبقي بعد السداد:</span><span>${remAfter > 0 ? escapeHtml(formatCurrency(remAfter)) : '0 ج.م (خالص السداد)'}</span></div>
        </div>
        ${r.notes ? `<div style="margin-top:6px;font-size:11px;color:#334155;"><strong>ملاحظات:</strong> ${escapeHtml(r.notes)}</div>` : ''}
        <div style="margin-top:8px;padding-top:6px;border-top:1px solid #cbd5e1;text-align:center;font-size:10.5px;color:#475569;">
          ${escapeHtml(s.phones || '')} ${s.receipt_footer_note ? `· ${escapeHtml(s.receipt_footer_note)}` : ''}
        </div>
      </div>
    `;
  }

  function previewInstallmentReceipt(receipt) {
    const html = buildInstallmentReceiptHtml(receipt);
    openPrintPreviewModal({
      title: `معاينة وطباعة إيصال سداد دفعة — ${(receipt && receipt.receipt_number) || ''}`,
      htmlContent: html,
      mode: 'receipt'
    });
  }

  function previewA4Report(study, doctorName = '') {
    const html = buildA4ReportHtml(study, doctorName);
    openPrintPreviewModal({
      title: `معاينة التقرير الطبي (A4) — ${study.full_name || ''}`,
      htmlContent: html,
      mode: 'report'
    });
  }

  function formatFileSize(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  }

  // ─── Real-Time Server-Sent Events (SSE) Client ─────────────────────────────

  function subscribeRealtime(handlers = {}) {
    if (typeof EventSource === 'undefined') return null;
    const source = new EventSource('/api/events');

    const bind = (eventName, fn) => {
      if (typeof fn !== 'function') return;
      source.addEventListener(eventName, (ev) => {
        try {
          const data = JSON.parse(ev.data || '{}');
          fn(data);
        } catch (_err) {
          fn({});
        }
      });
    };

    // A restore can reuse study IDs; discard every open screen's stale state.
    source.addEventListener('system:restored', () => window.location.reload());
    // The server ends the stream when this session is logged out, expired or revoked.
    source.addEventListener('session:ended', () => {
      try { source.close(); } catch (_) {}
      window.location.href = '/login.html';
    });
    bind('connected', handlers.onConnected);
    bind('study:created', handlers.onStudyCreated);
    bind('study:updated', handlers.onStudyUpdated);
    bind('study:deleted', handlers.onStudyDeleted);
    bind('study:images_updated', handlers.onImagesUpdated);
    bind('study:sent_to_doctor', handlers.onSentToDoctor);
    bind('study:ready_for_review', handlers.onReadyForReview);
    bind('study:report_completed', handlers.onReportCompleted);
    bind('study:approved_pdf_ready', handlers.onApprovedPdfReady);
    bind('pacs:images_ready', handlers.onPacsImagesReady);
    bind('whatsapp:outbox_updated', (data) => {
      void refreshWhatsAppOutbox().catch(() => {});
      if (typeof handlers.onWhatsAppOutboxUpdated === 'function') {
        handlers.onWhatsAppOutboxUpdated(data);
      }
    });
    bind('patient:archive_updated', handlers.onPatientArchiveUpdated);
    bind('presets:updated', handlers.onPresetsUpdated);
    bind('approval:new', handlers.onApprovalNew);
    bind('approval:resolved', handlers.onApprovalResolved);
    bind('expense:created', handlers.onExpenseCreated);
    bind('expense:deleted', handlers.onExpenseDeleted);
    bind('physio:updated', handlers.onPhysioUpdated);
    bind('finance:updated', handlers.onFinanceUpdated);
    bind('settings:updated', (data) => {
      if (data && typeof data === 'object') {
        setCenterSettings(data, true);
      }
      if (typeof handlers.onSettingsUpdated === 'function') {
        handlers.onSettingsUpdated(data);
      }
    });
    bind('license:updated', (data) => {
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('ris:license-updated', { detail: data || {} }));
      }
      if (typeof handlers.onLicenseUpdated === 'function') {
        handlers.onLicenseUpdated(data);
      }
    });

    source.onerror = () => {
      if (isPageUnloading) return;
      if (typeof handlers.onError === 'function') handlers.onError();
    };

    const closeSource = () => {
      try { source.close(); } catch (_) {}
    };
    window.addEventListener('beforeunload', closeSource);
    window.addEventListener('pagehide', closeSource);

    return source;
  }

  // ─── Clinical Audio Alert Chime (Web Audio API, no external audio files) ────

  let _alertAudioCtx = null;
  let _audioUnlockBound = false;

  function unlockAudio() {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      if (!_alertAudioCtx) _alertAudioCtx = new AudioCtx();
      if (_alertAudioCtx.state === 'suspended') {
        _alertAudioCtx.resume().catch(() => {});
      }
    } catch (_err) {
      // ignore
    }
  }

  // Unlock the shared AudioContext on the first user gesture so the chime can
  // actually play (browsers block audio before any user interaction).
  if (typeof window !== 'undefined' && !_audioUnlockBound) {
    _audioUnlockBound = true;
    const _unlockOnce = () => { unlockAudio(); };
    window.addEventListener('pointerdown', _unlockOnce, { once: true });
    window.addEventListener('keydown', _unlockOnce, { once: true });
    window.addEventListener('touchstart', _unlockOnce, { once: true });
  }

  function playNotificationChime() {
    try {
      unlockAudio();
      const ctx = _alertAudioCtx;
      if (!ctx) return;
      const now = ctx.currentTime;

      const playTone = (freq, startOffset, duration) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, now + startOffset);
        gain.gain.setValueAtTime(0.0001, now + startOffset);
        gain.gain.exponentialRampToValueAtTime(0.18, now + startOffset + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + startOffset + duration);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now + startOffset);
        osc.stop(now + startOffset + duration + 0.02);
      };

      playTone(880, 0, 0.22);
      playTone(1174.66, 0.16, 0.34);
    } catch (_err) {
      // Browser autoplay restriction — ignore silently
    }
  }

  // ─── Browser Desktop Notifications ─────────────────────────────────────────

  function requestNotificationPermission() {
    try {
      if (!('Notification' in window)) return Promise.resolve('unsupported');
      if (Notification.permission === 'granted') return Promise.resolve('granted');
      if (Notification.permission === 'denied') return Promise.resolve('denied');
      return Notification.requestPermission();
    } catch (_err) {
      return Promise.resolve('unsupported');
    }
  }

  function notifyBrowser(title, body) {
    try {
      if (!('Notification' in window)) return;
      if (Notification.permission !== 'granted') return;
      const n = new Notification(title, { body, tag: 'ris-alert', silent: true });
      setTimeout(() => { try { n.close(); } catch (_) {} }, 9000);
    } catch (_err) {
      // ignore
    }
  }

  // ─── Save a client-generated compiled PDF into the patient archive folder ──

  function approvedPrintUrl(study, options = {}) {
    if (!study || study.status !== 'completed' || !study.approved_pdf_revision) return '';
    const autoParam = options.auto === false ? '' : '&auto=1';
    return `/approved-print.html?study=${encodeURIComponent(study.id)}&revision=${encodeURIComponent(study.approved_pdf_revision)}${autoParam}`;
  }
  function openApprovedPrint(study, options = {}) {
    const url = approvedPrintUrl(study, options);
    if (!url) {
      if (study && (study.final_pdf_url || study.comprehensive_pdf_url)) {
        window.open(study.final_pdf_url || study.comprehensive_pdf_url, '_blank', 'noopener');
        return;
      }
      return showToast('النسخة المعتمدة غير متاحة للطباعة.', 'warning');
    }
    const opened = window.open(url, '_blank', 'noopener');
    // A noopener tab may legitimately return null; keep a visible fallback link.
    if (!opened) showToast('إذا لم تظهر نافذة الطباعة، افتح رابط النسخة المعتمدة من ملف الحالة.', 'info');
  }

  function openPdfBlob(blob, filename) {
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    const tab = window.open('about:blank', '_blank');
    if (tab) {
      tab.opener = null;
      tab.location.replace(url);
      setTimeout(() => URL.revokeObjectURL(url), 120000);
      return;
    }
    const dialog = document.createElement('dialog');
    dialog.className = 'w-[min(34rem,92vw)] rounded-2xl p-5 shadow-xl backdrop:bg-slate-950/50';
    dialog.setAttribute('aria-label', 'ملف PDF جاهز');
    dialog.innerHTML = `
      <p class="font-bold">ملف PDF جاهز</p>
      <div class="mt-3 flex flex-wrap gap-4">
        <a class="font-bold underline" target="_blank" rel="noopener noreferrer" href="${url}">فتح للطباعة</a>
        <a class="font-bold underline" href="${url}" download="${escapeHtml(filename)}">تنزيل PDF</a>
      </div>
      <form method="dialog" class="mt-3"><button type="submit">إغلاق</button></form>`;
    dialog.addEventListener('close', () => {
      dialog.remove();
      setTimeout(() => URL.revokeObjectURL(url), 120000);
    }, { once: true });
    document.body.appendChild(dialog);
    dialog.showModal();
  }

  function saveCompiledPdf(studyId, blob, filename) {
    const safeName = String(filename || 'case_archive.pdf')
      .replace(/[^a-zA-Z0-9_.-]/g, '_')
      .slice(0, 120) || 'case_archive.pdf';
    const url = `/api/studies/${encodeURIComponent(studyId)}/save-compiled?filename=${encodeURIComponent(safeName)}`;
    return apiFetch(url, { method: 'POST', headers: { 'Content-Type': 'application/pdf' }, body: blob });
  }

  function saveApprovedCasePdf(study, blob) {
    return apiFetch(`/api/studies/${study.id}/approved-pdf?v=${encodeURIComponent(study.approved_pdf_revision)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/pdf' },
      body: blob
    });
  }

  // Saves the unified (report + images + attachments) PDF into the patient archive on the server.
  async function saveComprehensivePdf(study, blob) {
    if (!study || !study.id) throw new Error('معرّف الفحص مفقود.');
    if (!blob) throw new Error('لا يوجد ملف موحّد للحفظ.');
    const res = await apiFetch(`/api/studies/${encodeURIComponent(study.id)}/comprehensive-pdf`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/pdf' },
      body: blob
    });
    const text = await res.text().catch(() => '');
    let data = {};
    try { data = JSON.parse(text || '{}'); } catch (_) {}
    if (!res.ok) throw new Error(data.error || 'تعذر حفظ الملف الموحّد في أرشيف المريض.');
    if (data && data.comprehensive_pdf_url && typeof study === 'object') {
      try { study.comprehensive_pdf_url = data.comprehensive_pdf_url; } catch (_) {}
    }
    return data;
  }

  function selectPriorStudies(studies) {
    return new Promise(resolve => {
      const dialog = document.createElement('dialog');
      dialog.className = 'w-[min(34rem,92vw)] rounded-2xl p-5 text-slate-800 shadow-xl backdrop:bg-slate-950/50';
      dialog.setAttribute('aria-labelledby', 'risMergeTitle');
      dialog.innerHTML = `
        <form method="dialog">
          <h2 id="risMergeTitle" class="text-lg font-bold">دمج الفحوصات السابقة مع الفحص الحالي</h2>
          <p class="mt-2 text-sm">الفحص الحالي مضاف للملف. اختر الفحوصات السابقة المطلوبة.</p>
          <div class="mt-3 max-h-[55vh] space-y-2 overflow-auto">
            ${studies.map((study, index) => `<label class="flex items-center gap-2 rounded-xl border border-slate-200 p-3">
              <input type="checkbox" name="prior" value="${index}">
              <span>${escapeHtml(study.study_name || study.modality || 'فحص')}
                · ${escapeHtml(formatDateTime(study.created_at))} · ${escapeHtml(study.accession_number)}</span>
            </label>`).join('')}
          </div>
          <div class="mt-4 flex justify-end gap-3">
            <button type="submit" value="cancel" class="px-3 py-2">إلغاء</button>
            <button type="submit" value="merge" disabled class="rounded-lg bg-teal-700 px-3 py-2 text-white disabled:opacity-50">تجهيز ملف الدمج</button>
          </div>
        </form>`;
      const selection = () => [...dialog.querySelectorAll('input:checked')].map(input => studies[Number(input.value)]);
      const confirm = dialog.querySelector('button[value="merge"]');
      dialog.addEventListener('change', () => { confirm.disabled = selection().length === 0; });
      dialog.addEventListener('close', () => {
        resolve(dialog.returnValue === 'merge' ? selection() : []);
        dialog.remove();
      }, { once: true });
      document.body.appendChild(dialog);
      dialog.showModal();
    });
  }

  async function loadStudiesForMerge(currentStudy, priorStudies) {
    const byDate = (first, second) => Date.parse(first.created_at) - Date.parse(second.created_at) || first.id - second.id;
    const candidates = priorStudies.filter(study => byDate(study, currentStudy) < 0
      && String(study.patient_id) === String(currentStudy.patient_id));
    if (!candidates.length) {
      showToast('لا توجد فحوصات سابقة متاحة للدمج لهذا المريض.', 'info');
      return [];
    }
    const selected = await selectPriorStudies(candidates);
    if (!selected.length) return [];
    const details = await Promise.all([currentStudy, ...selected]
      .map(study => apiFetch(`/api/studies/${encodeURIComponent(study.id)}`)));
    if (details.some(study => String(study.patient_id) !== String(currentStudy.patient_id))) {
      throw new Error('تغيرت بيانات أحد الفحوص. أعد فتح ملف المريض لتحديث القائمة.');
    }
    return details.sort(byDate);
  }

  // ─── Print & Export Options Modal (shared by doctor & reception) ───────────

  // Fetch the count (and list) of saved archive PDFs for a patient.
  async function getPatientArchiveCount(patientId) {
    if (!patientId) return { archiveCount: 0, archives: [] };
    const res = await fetch(`/api/patients/${encodeURIComponent(patientId)}/archives`, {
      credentials: 'same-origin',
      headers: { 'X-Requested-With': 'XMLHttpRequest' }
    });
    if (!res.ok) throw new Error('تعذر جلب أرشيف المريض.');
    const data = await res.json().catch(() => ({}));
    return { archiveCount: (data.archives || []).length, archives: data.archives || [] };
  }

  const PRINT_CONTENT_OPTIONS = [
    { value: 'report', label: 'التقرير الطبي فقط', desc: 'صفحات تقرير الفحص فقط' },
    { value: 'documents', label: 'مرفقات PDF فقط', desc: 'صفحات ملفات PDF المرفقة فقط' },
    { value: 'images', label: 'الصور المرفوعة فقط', desc: 'صفحات صور الفحص فقط' },
    { value: 'report_images', label: 'التقرير + الصور', desc: 'التقرير وصور الفحص' },
    { value: 'report_documents', label: 'التقرير + مرفقات PDF', desc: 'التقرير مع ملفات PDF المرفقة' },
    { value: 'all', label: 'الملف الشامل', desc: 'التقرير + الصور + مرفقات PDF معاً' }
  ];

  function openPrintExportModal({ title = 'خيارات الطباعة والتصدير', studies = [], defaultContent = 'all', onConfirm } = {}) {
    const existing = document.getElementById('risPrintExportModal');
    if (existing) existing.remove();

    const contentRadios = PRINT_CONTENT_OPTIONS.map((opt, idx) => `
      <label class="flex items-start gap-3 p-3 rounded-xl border border-slate-200 hover:border-teal-400 hover:bg-teal-50/40 cursor-pointer transition-colors">
        <input type="radio" name="risPrintContent" value="${opt.value}" ${idx === PRINT_CONTENT_OPTIONS.findIndex((o) => o.value === defaultContent) ? 'checked' : ''} class="mt-0.5 accent-teal-700">
        <div class="min-w-0">
          <div class="text-sm font-bold text-slate-800">${escapeHtml(opt.label)}</div>
          <div class="text-[11px] text-slate-500 mt-0.5">${escapeHtml(opt.desc)}</div>
        </div>
      </label>
    `).join('');

    const overlay = document.createElement('div');
    overlay.id = 'risPrintExportModal';
    overlay.className = 'hidden fixed inset-0 z-[60] bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', title);
    overlay.innerHTML = `
      <div class="bg-white border border-slate-200 rounded-2xl shadow-2xl w-full max-w-lg max-h-[92vh] flex flex-col overflow-hidden">
        <div class="flex items-center justify-between gap-3 px-5 py-4 border-b border-slate-200 bg-slate-50">
          <h3 class="font-display text-base font-extrabold text-slate-900">${escapeHtml(title)}</h3>
          <button type="button" data-action="close" class="text-slate-400 hover:text-slate-700 text-xl leading-none px-1" aria-label="إغلاق">&times;</button>
        </div>
        <div class="p-5 space-y-4 overflow-y-auto">
          <div>
            <div class="text-xs font-bold text-slate-600 mb-2">حدد المحتوى المطلوب</div>
            <div class="space-y-2">${contentRadios}</div>
          </div>
          <div>
            <div class="text-xs font-bold text-slate-600 mb-2">حدد الإجراء المطلوب</div>
            <div class="space-y-2">
              <label class="flex items-start gap-3 p-3 rounded-xl border border-slate-200 hover:border-teal-400 hover:bg-teal-50/40 cursor-pointer transition-colors">
                <input type="radio" name="risPrintAction" value="print" checked class="mt-0.5 accent-teal-700">
                <div>
                  <div class="text-sm font-bold text-slate-800">طباعة مباشرة</div>
                  <div class="text-[11px] text-slate-500 mt-0.5">فتح الملف المحدد للطباعة فوراً</div>
                </div>
              </label>
              <label class="flex items-start gap-3 p-3 rounded-xl border border-slate-200 hover:border-teal-400 hover:bg-teal-50/40 cursor-pointer transition-colors">
                <input type="radio" name="risPrintAction" value="save" class="mt-0.5 accent-teal-700">
                <div>
                  <div class="text-sm font-bold text-slate-800">حفظ في مجلد المريض</div>
                  <div class="text-[11px] text-slate-500 mt-0.5">حفظ النسخة المولدة (PDF) دون فتح نافذة الطباعة</div>
                </div>
              </label>
            </div>
          </div>
        </div>
        <div class="flex items-center justify-end gap-2 px-5 py-4 border-t border-slate-200 bg-slate-50">
          <button type="button" data-action="close" class="px-4 py-2 text-sm font-bold text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-100 transition-colors">إلغاء</button>
          <button type="button" data-action="confirm" class="px-5 py-2 text-sm font-bold text-white bg-teal-700 rounded-lg hover:bg-teal-800 transition-colors">تطبيق</button>
        </div>
      </div>
    `;

    const close = () => overlay.remove();
    overlay.querySelectorAll('[data-action="close"]').forEach((btn) => btn.addEventListener('click', close));
    overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
    const onKey = (e) => { if (e.key === 'Escape') close(); };
    document.addEventListener('keydown', onKey);

    overlay.querySelector('[data-action="confirm"]')?.addEventListener('click', () => {
      const contentEl = overlay.querySelector('input[name="risPrintContent"]:checked');
      const actionEl = overlay.querySelector('input[name="risPrintAction"]:checked');
      if (!contentEl || !actionEl) return;
      document.removeEventListener('keydown', onKey);
      close();
      if (typeof onConfirm === 'function') {
        onConfirm({ content: contentEl.value, action: actionEl.value });
      }
    });

    document.body.appendChild(overlay);
    // Animate in
    requestAnimationFrame(() => overlay.classList.remove('hidden'));
  }

  // ─── Multi-Image Upload with Real Progress Bar (XHR) ───────────────────────

  async function uploadStudyImagesWithProgress(studyId, fileList, onProgress) {
    const token = await ensureCsrfToken();
    return new Promise((resolve, reject) => {
      const files = Array.from(fileList || []).filter((f) => f && f.size > 0);
      if (!files.length) {
        return reject(new Error('لم يتم اختيار أي صور للرفع.'));
      }

      const formData = new FormData();
      for (const file of files) {
        formData.append('images', file);
      }

      const xhr = new XMLHttpRequest();
      xhr.open('POST', `/api/studies/${encodeURIComponent(studyId)}/images`, true);
      xhr.setRequestHeader('X-Requested-With', 'XMLHttpRequest');
      if (token) xhr.setRequestHeader('X-CSRF-Token', token);

      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable && typeof onProgress === 'function') {
          const pct = Math.min(100, Math.round((ev.loaded / ev.total) * 100));
          onProgress(pct, ev.loaded, ev.total);
        }
      };

      xhr.onload = () => {
        let data = {};
        try {
          data = JSON.parse(xhr.responseText || '{}');
        } catch (_) {}
        if (xhr.status >= 200 && xhr.status < 300) {
          if (typeof onProgress === 'function') onProgress(100, 1, 1);
          resolve(data);
        } else {
          reject(new Error(data.error || `فشل رفع الصور (${xhr.status})`));
        }
      };

      xhr.onerror = () => {
        reject(new Error('تعذر رفع الصور. تأكد من الاتصال بالخادم المحلي.'));
      };

      xhr.send(formData);
    });
  }

  // ─── Unified Single-Case PDF Generator (Report Page 1 + Study Images Pages) ─

  function sanitizePdfFilename(rawName) {
    return String(rawName || 'Alamal_Scan_Case')
      .replace(/[\\/:*?"<>|]+/g, ' ')
      .replace(/\s+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 120) || 'Alamal_Scan_Case';
  }

  function waitForImageLoad(imgEl, timeoutMs = 8000) {
    return new Promise((resolve) => {
      if (!imgEl) return resolve(false);
      let settled = false;
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        imgEl.onload = null;
        imgEl.onerror = null;
        if (ok && typeof imgEl.decode === 'function') {
          imgEl.decode().catch(() => {}).finally(() => resolve(true));
        } else {
          resolve(ok);
        }
      };
      const timer = setTimeout(() => finish(imgEl.complete && imgEl.naturalWidth > 0), timeoutMs);
      if (imgEl.complete && imgEl.naturalWidth > 0) return finish(true);
      imgEl.onload = () => finish(true);
      imgEl.onerror = () => finish(false);
    });
  }

  function buildImageAppendixPageHtml(study, img, index, total, settingsOverride) {
    const s = getCenterSettings(settingsOverride);
    const [enTop, enBottom] = splitBrandTwoTone(s.center_name_en, 'Alamal', 'Scan');
    const miniLogo = s.logo_path
      ? `<img src="${escapeHtml(s.logo_path)}" alt="${escapeHtml(s.center_name_en)}" crossorigin="anonymous" onerror="this.style.display='none'" style="width:42px; height:42px; object-fit:contain; display:block;">`
      : buildAlamalLogoSvg(40);
    const footerSettings = { ...s, use_custom_letterhead: 0 };

    return `
      <div class="alamal-a4-sheet" style="width:794px; height:1123px; min-height:1123px; box-shadow:none; border:none;">
        <!-- Compact Harmonized Mini-Header -->
        <div style="display:flex; justify-content:space-between; align-items:center; gap:14px; padding:14px 28px 10px 28px; background:#f8fbff; border-bottom:2px solid #142c57;">
          <div style="display:flex; align-items:center; gap:10px; flex-shrink:0;">
            ${miniLogo}
            <div>
              <div style="font-family:Georgia, 'Times New Roman', serif; font-size:16px; font-weight:700; color:#142c57; line-height:1.1;">${escapeHtml(enTop)}${enBottom ? ` <span style="color:#006794;">${escapeHtml(enBottom)}</span>` : ''}</div>
              <div style="font-size:10.5px; font-weight:700; color:#64748b; margin-top:2px;" class="font-mono">Image ${index + 1} / ${total} · ${escapeHtml(study.accession_number || '')}</div>
            </div>
          </div>

          <div class="arabic-text" style="text-align:right; min-width:0;">
            <div style="font-size:15px; font-weight:800; color:#142c57; line-height:1.25;">${escapeHtml(study.full_name || '—')}</div>
            <div style="font-size:12px; font-weight:600; color:#006794; margin-top:2px;">${escapeHtml(study.study_name || '—')} (${escapeHtml(study.modality || '')})</div>
          </div>
        </div>
        <div style="height:2.5px; background:#006794;"></div>

        <!-- Centered High-Clarity Study Image -->
        <div style="flex:1; min-height:0; display:flex; flex-direction:column; align-items:center; justify-content:center; padding:18px 28px 14px 28px; background:#ffffff; overflow:hidden;">
          <div style="width:100%; height:100%; border:1px solid #bfd3e4; border-radius:10px; background:#09111f; display:flex; align-items:center; justify-content:center; padding:14px; box-sizing:border-box; overflow:hidden;">
            <img
              data-pdf-study-img="1"
              src="${escapeHtml(img.url)}"
              alt="${escapeHtml(img.filename || `Image ${index + 1}`)}"
              crossorigin="anonymous"
              style="max-width:100%; max-height:100%; object-fit:contain; display:block;"
            >
          </div>
          <div style="margin-top:8px; font-size:10.5px; color:#64748b; width:100%; display:flex; justify-content:space-between; align-items:center;" class="font-mono">
            <span>${escapeHtml(img.filename || `image_${index + 1}`)}</span>
            <span>Date: ${escapeHtml(formatDateEn(study.created_at))}</span>
          </div>
        </div>

        ${buildAlamalFooterHtml(footerSettings)}
      </div>
    `;
  }

  async function generateMultiStudyCasePdf(studiesArray, options = {}) {
    const studies = Array.isArray(studiesArray) ? studiesArray.filter((item) => item && item.id) : [];
    if (!studies.length) {
      throw new Error('لم يتم اختيار أي خدمة أو فحص لتوليد ملف PDF.');
    }
    if (typeof window.html2canvas !== 'function' || !window.jspdf || typeof window.jspdf.jsPDF !== 'function') {
      throw new Error('تعذر تحميل مكتبات إنشاء PDF من خادم المركز. حدّث الصفحة ثم أعد المحاولة.');
    }

    const onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {};
    onProgress('جاري تجهيز الهوية الرسمية والملف الطبي...');

    const activeSettings = await loadCenterSettings(false).catch(() => getCenterSettings());

    // Fetch missing images per study (when not already attached)
    const preparedItems = [];
    for (let idx = 0; idx < studies.length; idx++) {
      const st = studies[idx];
      let imgs = Array.isArray(st.images)
        ? st.images
        : (studies.length === 1 && Array.isArray(options.images) ? options.images : null);
      if (!imgs) {
        try {
          const res = await apiFetch(`/api/studies/${st.id}/images`);
          imgs = res.images || [];
        } catch (_) {
          imgs = [];
        }
      }
      preparedItems.push({ study: st, images: imgs });
    }

    if (document.fonts && document.fonts.ready) {
      try { await document.fonts.ready; } catch (_) {}
    }

    const brandingPreloads = Array.from(new Set([
      activeSettings.logo_path,
      activeSettings.use_custom_letterhead ? activeSettings.letterhead_path : '',
      activeSettings.social_qr_path
    ].filter(Boolean)));
    await Promise.all(brandingPreloads.map((src) => {
      const preload = new Image();
      preload.crossOrigin = 'anonymous';
      preload.src = src;
      return waitForImageLoad(preload);
    }));

    const stage = document.createElement('div');
    stage.setAttribute('aria-hidden', 'true');
    stage.style.cssText = 'position:fixed; left:-12000px; top:0; width:794px; background:#ffffff; z-index:-1; pointer-events:none;';
    document.body.appendChild(stage);

    try {
      const { jsPDF } = window.jspdf;
      const pdf = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4', compress: true });
      const pageWidthMm = 210;
      const pageHeightMm = 297;
      let isFirstPdfPage = true;
      let totalImageCount = 0;

      for (let sIdx = 0; sIdx < preparedItems.length; sIdx++) {
        const { study, images } = preparedItems[sIdx];
        totalImageCount += images.length;

        const stepPrefix = preparedItems.length > 1 ? `(${sIdx + 1}/${preparedItems.length}) ` : '';
        onProgress(`${stepPrefix}جاري تصوير التقرير الطبي (A4)...`);

        const docSig = options.doctorName || study.assigned_doctor_name || '';
        stage.innerHTML = buildA4ReportHtml(study, docSig, activeSettings);
        const reportEl = stage.querySelector('.alamal-a4-sheet');
        if (reportEl) {
          reportEl.style.width = '794px';
          reportEl.style.minHeight = '1123px';
          reportEl.style.height = 'auto';
          reportEl.style.maxHeight = 'none';
          reportEl.style.overflow = 'visible';
          reportEl.style.boxShadow = 'none';
          reportEl.style.border = 'none';
        }

        await Promise.all(Array.from(stage.querySelectorAll('img')).map((el) => waitForImageLoad(el)));
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

        const reportCanvas = await window.html2canvas(reportEl || stage, {
          scale: 2,
          useCORS: true,
          backgroundColor: '#ffffff',
          logging: false,
          windowWidth: 794
        });

        const pageCanvasHeight = Math.round(reportCanvas.width * (pageHeightMm / pageWidthMm));
        if (reportCanvas.height <= pageCanvasHeight * 1.03) {
          if (!isFirstPdfPage) pdf.addPage();
          isFirstPdfPage = false;
          const imgData = reportCanvas.toDataURL('image/jpeg', 0.94);
          pdf.addImage(imgData, 'JPEG', 0, 0, pageWidthMm, pageHeightMm, undefined, 'FAST');
        } else {
          let renderedY = 0;
          while (renderedY < reportCanvas.height) {
            const sliceH = Math.min(pageCanvasHeight, reportCanvas.height - renderedY);
            const sliceCanvas = document.createElement('canvas');
            sliceCanvas.width = reportCanvas.width;
            sliceCanvas.height = pageCanvasHeight;
            const ctx = sliceCanvas.getContext('2d');
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, sliceCanvas.width, sliceCanvas.height);
            ctx.drawImage(reportCanvas, 0, renderedY, reportCanvas.width, sliceH, 0, 0, reportCanvas.width, sliceH);
            if (!isFirstPdfPage) pdf.addPage();
            isFirstPdfPage = false;
            pdf.addImage(sliceCanvas.toDataURL('image/jpeg', 0.94), 'JPEG', 0, 0, pageWidthMm, pageHeightMm, undefined, 'FAST');
            renderedY += pageCanvasHeight;
          }
        }

        for (let i = 0; i < images.length; i++) {
          onProgress(`${stepPrefix}جاري إضافة صورة ${i + 1} من ${images.length}...`);
          stage.innerHTML = buildImageAppendixPageHtml(study, images[i], i, images.length, activeSettings);
          const pageEl = stage.querySelector('.alamal-a4-sheet');
          const imgEl = stage.querySelector('img[data-pdf-study-img]');
          const allImgs = Array.from(stage.querySelectorAll('img'));
          const results = await Promise.all(allImgs.map((el) => waitForImageLoad(el)));
          const studyImgIdx = allImgs.indexOf(imgEl);
          if (studyImgIdx === -1 || !results[studyImgIdx]) continue;

          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

          const imgCanvas = await window.html2canvas(pageEl, {
            scale: 2,
            useCORS: true,
            backgroundColor: '#ffffff',
            logging: false,
            windowWidth: 794
          });

          if (!isFirstPdfPage) pdf.addPage();
          isFirstPdfPage = false;
          pdf.addImage(imgCanvas.toDataURL('image/jpeg', 0.92), 'JPEG', 0, 0, pageWidthMm, pageHeightMm, undefined, 'FAST');
        }
      }

      onProgress('جاري حفظ ملف PDF الموحّد...');
      const firstStudy = preparedItems[0].study;
      const customFilename = options.filename ? sanitizePdfFilename(options.filename) : '';
      const baseTitle = customFilename || (
        preparedItems.length === 1
          ? `${firstStudy.full_name || 'Patient'}_${firstStudy.study_name || firstStudy.modality || 'Study'}`
          : `${firstStudy.full_name || 'Patient'}_ملف_طبي_${preparedItems.length}`
      );
      const filename = baseTitle.toLowerCase().endsWith('.pdf') ? baseTitle : `${sanitizePdfFilename(baseTitle)}.pdf`;
      if (options.download !== false) pdf.save(filename);

      return {
        filename,
        pageCount: pdf.getNumberOfPages(),
        blob: pdf.output('blob'),
        imageCount: totalImageCount,
        studyCount: preparedItems.length
      };
    } finally {
      stage.remove();
    }
  }

  async function generateUnifiedCasePdf(study, options = {}) {
    if (!study || !study.id) {
      throw new Error('بيانات الحالة غير مكتملة لتوليد ملف PDF.');
    }
    return generateMultiStudyCasePdf([study], options);
  }

  // Renders a server PDF page-by-page into LTR canvases. Accepts two trusted,
  // same-origin document kinds: study attachment PDFs and the frozen report
  // review/approval PDF (/api/studies/:id/report-review/:review.pdf) — the very
  // bytes that approval archives and every printer prints, so a preview built
  // from this function is guaranteed to match the printed output.
  // options.onPage(canvas, number, total) fires after each page for progressive UIs.
  async function renderPdfPages(rawUrl, options = {}) {
    const url = new URL(rawUrl, location.origin);
    const attachment = /^\/api\/(studies|patients)\/(\d+)\/(images|archives)\/([^/]+)$/.exec(url.pathname);
    const review = /^\/api\/studies\/(\d+)\/report-review\/([a-f0-9-]{36})\.pdf$/.exec(url.pathname);
    if (url.origin !== location.origin || (!attachment && !review)) throw new Error('رابط مرفق PDF غير صالح.');
    let endpoint;
    if (attachment) {
      const [, resource, id, kind, filename] = attachment;
      const content = kind === 'images' ? 'document-content' : 'archive-content';
      endpoint = `/api/${resource}/${id}/${content}?file=${filename}`;
    } else {
      endpoint = url.pathname + url.search;
    }
    const response = await fetch(endpoint, { redirect: 'error' });
    if (response.status !== 200) throw new Error('تعذر تحميل ملف PDF المرفق من خادم المركز.');
    const pdfjs = await import('/vendor/pdfjs/pdf.min.mjs');
    pdfjs.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/pdf.worker.min.mjs';
    const task = pdfjs.getDocument({
      data: await response.arrayBuffer(),
      isEvalSupported: false,
      cMapUrl: '/vendor/pdfjs/cmaps/',
      cMapPacked: true,
      standardFontDataUrl: '/vendor/pdfjs/standard_fonts/'
    });
    try {
      const pdf = await task.promise;
      const canvases = [];
      // Same resolution bound as approved-print: very large medical files render
      // slightly coarser so a huge study cannot exhaust browser memory.
      const scale = pdf.numPages > 30 ? 1.5 : 2;
      for (let number = 1; number <= pdf.numPages; number++) {
        const page = await pdf.getPage(number);
        const viewport = page.getViewport({ scale });
        const canvas = document.createElement('canvas');
        // PDF.js consumes positioned glyphs, not an RTL paragraph. Isolate the
        // canvas from the Arabic UI to avoid a second browser bidi pass.
        canvas.dir = 'ltr';
        canvas.width = Math.ceil(viewport.width);
        canvas.height = Math.ceil(viewport.height);
        const context = canvas.getContext('2d');
        context.direction = 'ltr';
        await page.render({ canvasContext: context, viewport, background: '#ffffff' }).promise;
        // Physical page width in mm (viewport at scale 1: points → mm) so the
        // caller can lay out true-size print/preview pages for any paper size.
        const baseViewport = page.getViewport({ scale: 1 });
        canvas.dataset.pageWidthMm = String(Math.round((baseViewport.width / 72) * 25.4 * 100) / 100);
        page.cleanup();
        canvases.push(canvas);
        if (typeof options.onPage === 'function') {
          try { options.onPage(canvas, number, pdf.numPages); } catch (_) {}
        }
      }
      return canvases;
    } finally {
      await task.destroy();
    }
  }

  // ─── WhatsApp Phone Formatting, Message Builder & Selective Delivery Modal ─

  function formatWhatsAppPhone(rawPhone) {
    const rawDigits = String(rawPhone || '').replace(/\D/g, '');
    if (!rawDigits || rawDigits.length < 8) return '';
    if (rawDigits.startsWith('00')) {
      return rawDigits.slice(2);
    }
    if (rawDigits.startsWith('0')) {
      return `2${rawDigits}`;
    }
    if (rawDigits.length === 10 && rawDigits.startsWith('1')) {
      return `20${rawDigits}`;
    }
    return rawDigits;
  }

  function buildSelectiveWhatsAppMessage(patient, selectedStudies, settingsOverride) {
    const s = getCenterSettings(settingsOverride);
    const vocab = getFacilityVocabulary(s);
    const patientName = (patient && patient.full_name) || (selectedStudies[0] && selectedStudies[0].full_name) || 'المريض';
    const centerTitle = s.center_name_ar || s.center_name_en || 'المركز الطبي';

    if (!selectedStudies.length) {
      return `أهلاً أ/ ${patientName}،\nتحية طيبة من ${centerTitle}.`;
    }

    const lines = [
      `أهلاً أ/ ${patientName}،`,
      `تحية طيبة من ${centerTitle}${s.center_name_en ? ` (${s.center_name_en})` : ''}.`
    ];

    if (selectedStudies.length === 1) {
      const st = selectedStudies[0];
      const dateStr = formatDateEn(st.created_at);
      const pdfName = `${sanitizePdfFilename(`${patientName}_${st.study_name || st.modality || 'Study'}`)}.pdf`;
      lines.push(`مرفق لحضرتك ${vocab.documentNoun} الخاص بـ (${st.study_name}) بتاريخ ${dateStr}.`);
      lines.push(`اسم الملف المرفق (PDF): ${pdfName}`);
    } else {
      const pdfName = `${sanitizePdfFilename(`${patientName}_ملف_طبي_${selectedStudies.length}`)}.pdf`;
      lines.push(`مرفق لحضرتك ملف موحّد يحتوي على (${selectedStudies.length}) من ${vocab.servicePlural}:`);
      selectedStudies.forEach((st, idx) => {
        lines.push(`${idx + 1}. ${st.study_name} (${formatDateEn(st.created_at)})`);
      });
      lines.push(`اسم الملف المرفق (PDF): ${pdfName}`);
    }

    if (s.address) lines.push(`العنوان: ${s.address}`);
    if (s.phones) lines.push(`للاستفسار: ${s.phones}`);
    lines.push('مع تمنياتنا لكم بدوام الصحة والعافية.');
    return lines.join('\n');
  }

  function buildWhatsAppUrl(study, _baseOrigin) {
    const waPhone = formatWhatsAppPhone(study && study.phone);
    if (!waPhone) return null;
    const message = buildSelectiveWhatsAppMessage(study, [study]);
    return buildWhatsAppWebUrl(waPhone, message);
  }

  // ─── Smart WhatsApp Message Templates (auto-filled with patient/study/center) ─
  const WHATSAPP_TEMPLATES = [
    {
      id: 'confirm_booking',
      label: 'تأكيد حجز / تحضير',
      icon: '📅',
      build: (ctx) => {
        const lines = [
          `أهلاً أ/ ${ctx.patientName}،`,
          `تحية طيبة من ${ctx.centerName}.`,
          '',
          `تم تأكيد حجز ${ctx.studyLabel} بتاريخ ${ctx.dateStr}.`,
          `يرجى الحضور في الموعد المحدد مع مراعاة تعليمات التحضير للفحص.`
        ];
        if (ctx.address) lines.push(`العنوان: ${ctx.address}`);
        if (ctx.phones) lines.push(`للاستفسار: ${ctx.phones}`);
        return lines.join('\n');
      }
    },
    {
      id: 'deliver_result',
      label: 'تسليم النتيجة للمريض',
      icon: '📋',
      build: (ctx) => {
        const lines = [
          `أهلاً أ/ ${ctx.patientName}،`,
          `تحية طيبة من ${ctx.centerName}.`,
          '',
          `تم إتمام ${ctx.studyLabel} بتاريخ ${ctx.dateStr}، والتقرير الطبي جاهز لحضرتك.`,
          `اسم الملف المرفق (PDF): ${ctx.pdfName}`
        ];
        if (ctx.address) lines.push(`العنوان: ${ctx.address}`);
        if (ctx.phones) lines.push(`للاستفسار: ${ctx.phones}`);
        lines.push('مع تمنياتنا لكم بدوام الصحة والعافية.');
        return lines.join('\n');
      }
    },
    {
      id: 'to_referring_doctor',
      label: 'إرسال للطبيب المعالج',
      icon: '🧑‍⚕️',
      build: (ctx) => {
        const lines = [
          `السلام عليكم ${ctx.doctorGreeting}`,
          `تحية طيبة من ${ctx.centerName}.`,
          '',
          `• اسم المريض: ${ctx.patientName}`,
          `• نوع الفحص: ${ctx.studyLabel}`,
          `• كود الحالة: ${ctx.caseId}${ctx.accession ? ` · رقم الفحص: ${ctx.accession}` : ''}`,
          `• حالة التقرير: ${ctx.statusLabel}`
        ];
        if (ctx.statusLabel === 'مكتمل (تم التقرير)') {
          lines.push('', 'التقرير معتمد وجاهز، ويمكن إرسال نسخة PDF عند الطلب.');
        }
        if (ctx.phones) lines.push('', `للتواصل: ${ctx.phones}`);
        return lines.join('\n');
      }
    }
  ];

  function getWhatsAppTemplates() {
    return WHATSAPP_TEMPLATES.map((t) => ({ id: t.id, label: t.label, icon: t.icon }));
  }

  function buildWhatsAppTemplateMessage(templateId, ctx) {
    const tpl = WHATSAPP_TEMPLATES.find((t) => t.id === templateId);
    if (!tpl) return '';
    return tpl.build(ctx);
  }

  // Build the WhatsApp send URL (opens the chat pre-filled with a message).
  // Uses wa.me short links which work on mobile, tablet and desktop alike.
  function buildWaMeUrl(waPhone, message) {
    const phone = formatWhatsAppPhone(waPhone);
    if (!phone) return null;
    return `https://wa.me/${phone}?text=${encodeURIComponent(message || '')}`;
  }

  function buildWhatsAppWebUrl(waPhone, message) {
    return buildWaMeUrl(waPhone, message);
  }

  const outboxUrl = '/api/whatsapp-outbox';
  let outboxDialog;
  let outboxCount = 0;
  let outboxDrafts = [];
  let whatsAppReachable;
  let checkingWhatsApp = false;

  async function checkWhatsAppConnection() {
    if (!outboxCount || checkingWhatsApp) return;
    checkingWhatsApp = true;
    const wasWaiting = whatsAppReachable === false;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3500);
    try {
      if (navigator.onLine === false) throw new Error('offline');
      const response = await fetch('https://web.whatsapp.com/favicon.ico', {
        mode: 'no-cors', credentials: 'omit', referrerPolicy: 'no-referrer',
        cache: 'no-store', signal: controller.signal
      });
      whatsAppReachable = response.type === 'opaque' || response.ok;
    } catch {
      whatsAppReachable = false;
    } finally {
      clearTimeout(timeout);
      checkingWhatsApp = false;
    }

    if (outboxDialog && outboxCount) {
      outboxDialog.querySelector('[role="status"]').textContent = whatsAppReachable
        ? 'واتساب متاح. اضغط «إرسال عبر واتساب» لمشاركة الملف مباشرة.'
        : 'في انتظار الاتصال بواتساب. المسودات محفوظة على خادم المركز.';
      for (const link of outboxDialog.querySelectorAll('[data-whatsapp-link]')) {
        link.hidden = !whatsAppReachable;
      }
      for (const btn of outboxDialog.querySelectorAll('[data-outbox-action="send-smart"]')) {
        btn.hidden = !whatsAppReachable;
      }
    }
    if (whatsAppReachable && wasWaiting && outboxCount && !outboxDialog?.open) {
      showToast('واتساب متاح الآن. افتح الرسائل المؤجلة لاستكمال الإرسال.', 'info');
    }
  }

  async function refreshWhatsAppOutbox() {
    const { drafts } = await apiFetch(outboxUrl);
    outboxDrafts = Array.isArray(drafts) ? drafts : [];
    outboxCount = outboxDrafts.length;
    const button = document.getElementById('risWhatsAppOutboxBtn');
    if (button) button.textContent = outboxCount ? `واتساب مؤجل (${outboxCount})` : 'واتساب مؤجل';
    if (outboxDialog?.open) {
      outboxDialog.querySelector('[data-drafts]').innerHTML = outboxDrafts.length ? outboxDrafts.map(draft => {
        const endpoint = `${outboxUrl}/${encodeURIComponent(draft.id)}`;
        return `<li class="rounded-xl border border-slate-200 p-3" data-draft="${endpoint}" data-draft-id="${escapeHtml(draft.id)}">
          <p class="font-bold" dir="ltr">${escapeHtml(draft.phone)}</p>
          <p class="mt-1 max-h-32 overflow-auto whitespace-pre-wrap break-words text-sm">${escapeHtml(draft.message)}</p>
          ${draft.pdf_name ? `<p class="mt-1 text-xs font-mono text-slate-500" dir="ltr">${escapeHtml(draft.pdf_name)}</p>` : ''}
          <div class="mt-3 flex flex-wrap gap-3 text-sm">
            ${draft.pdf_name ? `<a class="font-bold text-blue-800 underline" href="${endpoint}/attachment"
              download="${escapeHtml(draft.pdf_name)}">تنزيل PDF</a>` : ''}
            <button type="button" data-outbox-action="send-smart" hidden class="font-bold text-green-800 underline">إرسال عبر واتساب</button>
            <a data-whatsapp-link hidden class="font-bold text-green-800 underline"
              href="${escapeHtml(buildWhatsAppWebUrl(draft.phone, draft.message))}" target="ris_whatsapp" rel="noopener noreferrer">فتح المحادثة</a>
            <button type="button" data-outbox-action="sent" hidden class="font-bold text-green-800 underline">تأكيد الإرسال</button>
            <button type="button" data-outbox-action="discard" class="text-rose-800 underline">حذف المسودة</button>
          </div>
        </li>`;
      }).join('') : '<li>مفيش رسائل مؤجلة.</li>';
      outboxDialog.querySelector('[role="status"]').textContent = outboxCount ? 'جاري التحقق من الاتصال بواتساب…' : '';
    }
    void checkWhatsAppConnection();
  }

  function openWhatsAppOutbox() {
    if (!outboxDialog) {
      outboxDialog = document.createElement('dialog');
      outboxDialog.className = 'w-[min(34rem,92vw)] rounded-2xl p-5 text-slate-800 shadow-xl backdrop:bg-slate-950/50';
      outboxDialog.setAttribute('aria-labelledby', 'risWhatsAppOutboxTitle');
      outboxDialog.innerHTML = `
        <div class="flex flex-wrap items-center justify-between gap-3">
          <h2 id="risWhatsAppOutboxTitle" class="text-lg font-bold">رسائل واتساب المؤجلة</h2>
          <form method="dialog"><button type="submit" class="font-bold underline">إغلاق</button></form>
        </div>
        <p role="status" class="mt-2 text-sm">جاري تحميل المسودات…</p>
        <ul data-drafts class="mt-3 max-h-[65vh] space-y-2 overflow-auto"></ul>`;
      outboxDialog.addEventListener('click', async event => {
        const row = event.target.closest('[data-draft]');
        if (!row) return;
        if (event.target.closest('[data-whatsapp-link]')) {
          row.querySelector('[data-outbox-action="sent"]').hidden = false;
          return;
        }
        const button = event.target.closest('[data-outbox-action]');
        if (!button || button.disabled) return;
        const statusEl = outboxDialog.querySelector('[role="status"]');
        if (button.dataset.outboxAction === 'send-smart') {
          button.disabled = true;
          try {
            const draftId = row.dataset.draftId || decodeURIComponent(String(row.dataset.draft || '').split('/').pop() || '');
            const draft = outboxDrafts.find((d) => String(d.id) === String(draftId));
            if (!draft) throw new Error('تعذر العثور على المسودة.');
            const result = await sendOutboxDraftViaWhatsApp(draft);
            if (result.mode === 'cancelled') {
              if (statusEl) statusEl.textContent = 'تم إلغاء المشاركة.';
            } else if (result.mode === 'shared') {
              if (statusEl) statusEl.textContent = 'تم إرسال الملف عبر واتساب بنجاح.';
            } else if (result.mode === 'desktop') {
              if (statusEl) statusEl.textContent = `تم تحميل ${result.filename || 'الملف'} — اسحبه وأفلته داخل محادثة واتساب ثم اضغط «تأكيد الإرسال».`;
              const confirmBtn = row.querySelector('[data-outbox-action="sent"]');
              if (confirmBtn) confirmBtn.hidden = false;
            }
          } catch (error) {
            if (statusEl) statusEl.textContent = error.message;
          } finally {
            button.disabled = false;
          }
          return;
        }
        button.disabled = true;
        try {
          if (button.dataset.outboxAction === 'sent') {
            await apiFetch(`${row.dataset.draft}/sent`, { method: 'POST' });
          } else {
            await apiFetch(row.dataset.draft, { method: 'DELETE' });
          }
          await refreshWhatsAppOutbox();
        } catch (error) {
          outboxDialog.querySelector('[role="status"]').textContent = error.message;
        } finally {
          button.disabled = false;
        }
      });
      document.body.appendChild(outboxDialog);
    }
    if (!outboxDialog.open) outboxDialog.showModal();
    refreshWhatsAppOutbox().catch(error => {
      outboxDialog.querySelector('[role="status"]').textContent = error.message;
    });
  }

  async function queueWhatsAppDraft(phone, message, studies, pdf = null, options = {}) {
    const body = new FormData();
    body.set('phone', formatWhatsAppPhone(phone));
    body.set('message', message);
    body.set('study_ids', JSON.stringify((studies || []).map(study => Number(study.id))));
    if (pdf?.blob) body.set('pdf', pdf.blob, pdf.filename);
    await apiFetch(outboxUrl, { method: 'POST', body });
    if (options && options.openOutbox === false) {
      try {
        const { drafts } = await apiFetch(outboxUrl);
        outboxDrafts = Array.isArray(drafts) ? drafts : [];
        outboxCount = outboxDrafts.length;
        const btn = document.getElementById('risWhatsAppOutboxBtn');
        if (btn) btn.textContent = outboxCount ? `واتساب مؤجل (${outboxCount})` : 'واتساب مؤجل';
      } catch (_) {}
      return;
    }
    openWhatsAppOutbox();
  }

  async function queueApprovedPdfToWhatsAppOutbox(study, options = {}) {
    if (!study || !study.id) {
      showToast('اختر الحالة أولاً.', 'warning');
      return null;
    }
    if (study.status !== 'completed') {
      showToast('اعتمد التقرير النهائي أولاً قبل إرسال ملف PDF.', 'warning');
      return null;
    }
    const payload = {
      study_id: Number(study.id),
      recipient: options.recipient || 'patient'
    };
    if (options.phone) payload.phone = options.phone;
    if (options.message) payload.message = options.message;
    const result = await apiFetch(`${outboxUrl}/from-study`, {
      method: 'POST',
      body: JSON.stringify(payload)
    });
    await refreshWhatsAppOutbox().catch(() => {});
    if (options.openDrawer) openWhatsAppOutbox();
    return result;
  }

  // Open WhatsApp Web in a fixed named window so repeated sends reuse the same
  // tab instead of spawning dozens of new tabs. Uses the user gesture context.
  function openWhatsAppWeb(phone, message, { webOnly = false } = {}) {
    const normalized = formatWhatsAppPhone(phone);
    const url = webOnly
      ? (/^[1-9]\d{7,14}$/.test(normalized) ? `https://web.whatsapp.com/send?phone=${normalized}&text=${encodeURIComponent(message || '')}` : null)
      : buildWhatsAppWebUrl(phone, message);
    if (!url) return false;
    const openViaAnchor = () => {
      try {
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.target = 'ris_whatsapp';
        anchor.rel = 'noopener noreferrer';
        anchor.style.display = 'none';
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        return true;
      } catch (_) {
        return false;
      }
    };
    try {
      // NOTE: passing 'noopener' in the features string makes window.open return
      // null even when the tab opens, which used to trigger the anchor fallback
      // and navigate the same tab twice. Open normally, then sever the opener.
      const win = window.open(url, 'ris_whatsapp');
      if (win) {
        try { win.opener = null; } catch (_) {}
        return true;
      }
      // Pop-up blocked — fall back to a hidden anchor with the same named target.
      return openViaAnchor();
    } catch (_) {
      return openViaAnchor();
    }
  }

  // ─── Smart WhatsApp PDF Delivery (Mobile Share / Desktop Download+Open) ───
  // Unified entry point used by reception, doctor and patient-archive screens:
  //   • Mobile/tablet → navigator.share({ files: [pdfFile], ... }) in one step.
  //   • Desktop       → auto-download + wa.me chat + drag-and-drop hint.
  //   • Offline       → keep the deferred queue (واتساب مؤجل) on the server.

  function buildReportPdfFilename(study, patient) {
    const patientName = (patient && patient.full_name) || (study && study.full_name) || 'Patient';
    const accession = (study && study.accession_number) || (study && study.id ? String(study.id) : 'Report');
    const safePatient = sanitizePdfFilename(patientName);
    const safeAccession = sanitizePdfFilename(accession);
    return `Report_${safePatient}_${safeAccession}.pdf`;
  }

  function blobToPdfFile(blob, filename) {
    const rawName = String(filename || 'Report.pdf');
    const safeName = rawName.toLowerCase().endsWith('.pdf') ? rawName : `${rawName}.pdf`;
    if (typeof File !== 'undefined') {
      try {
        return new File([blob], safeName, { type: 'application/pdf', lastModified: Date.now() });
      } catch (_) {}
    }
    const fallback = new Blob([blob], { type: 'application/pdf' });
    try { Object.defineProperty(fallback, 'name', { value: safeName }); } catch (_) {}
    return fallback;
  }

  function canSharePdfFile(pdfFile) {
    try {
      if (typeof navigator === 'undefined') return false;
      if (typeof navigator.canShare !== 'function') return false;
      return navigator.canShare({ files: [pdfFile] });
    } catch (_) {
      return false;
    }
  }

  function downloadPdfBlob(blob, filename) {
    if (!blob) return false;
    try {
      if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return false;
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = filename || 'Report.pdf';
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => { try { URL.revokeObjectURL(url); } catch (_) {} }, 60000);
      return true;
    } catch (_) {
      return false;
    }
  }

  async function tryCopyPdfToClipboard(blob) {
    try {
      if (typeof navigator === 'undefined' || !navigator.clipboard || typeof navigator.clipboard.write !== 'function') return false;
      if (typeof ClipboardItem === 'undefined') return false;
      await navigator.clipboard.write([new ClipboardItem({ 'application/pdf': blob })]);
      return true;
    } catch (_) {
      return false;
    }
  }

  function showWhatsAppDragHint({ filename, blob } = {}) {
    const name = filename || 'Report.pdf';
    const message = `تم تحميل ملف التقرير باسم ${name} — اسحبه وأفلته داخل محادثة واتساب المفتوحة`;
    showToast(message, 'success', 9000);
    try {
      if (typeof document === 'undefined') return;
      const existing = document.getElementById('risWhatsAppDragHint');
      if (existing) existing.remove();
      const overlay = document.createElement('div');
      overlay.id = 'risWhatsAppDragHint';
      overlay.className = 'fixed inset-0 z-[70] bg-slate-900/50 flex items-center justify-center p-4';
      overlay.setAttribute('role', 'dialog');
      overlay.setAttribute('aria-modal', 'true');
      overlay.setAttribute('aria-label', 'تنبيه إرفاق ملف التقرير');
      overlay.innerHTML = `
        <div class="bg-white border border-slate-200 rounded-2xl max-w-md w-full p-5 shadow-2xl" dir="rtl">
          <h3 class="text-sm font-extrabold text-slate-900">تم تحميل ملف التقرير</h3>
          <p class="mt-2 text-sm text-slate-700 leading-relaxed">${escapeHtml(message)}</p>
          <p class="mt-2 text-xs font-mono text-slate-500 break-all" dir="ltr">${escapeHtml(name)}</p>
          <div class="mt-4 flex items-center justify-end gap-2">
            <button type="button" data-drag-action="close" class="px-4 py-2 text-xs font-bold text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-xl transition-colors">إغلاق</button>
            <button type="button" data-drag-action="redownload" class="px-4 py-2 text-xs font-bold text-white bg-emerald-600 hover:bg-emerald-700 rounded-xl transition-colors">إعادة تنزيل الملف</button>
          </div>
        </div>
      `;
      const close = () => overlay.remove();
      overlay.querySelector('[data-drag-action="close"]')?.addEventListener('click', close);
      overlay.querySelector('[data-drag-action="redownload"]')?.addEventListener('click', () => {
        if (blob) downloadPdfBlob(blob, name);
      });
      overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
      document.body.appendChild(overlay);
    } catch (_) {}
  }

  async function fetchPdfBlobAt(url) {
    if (!url) return null;
    try {
      const res = await fetch(url, {
        credentials: 'same-origin',
        headers: { 'X-Requested-With': 'XMLHttpRequest' }
      });
      if (!res.ok) return null;
      const blob = await res.blob();
      if (!blob || !blob.size) return null;
      return blob;
    } catch (_) {
      return null;
    }
  }

  async function fetchApprovedPdfBlob(study) {
    if (!study) return null;
    return fetchPdfBlobAt(study.approved_pdf_url);
  }

  async function fetchOutboxAttachmentBlob(draftId) {
    if (!draftId) return null;
    try {
      const res = await fetch(`${outboxUrl}/${encodeURIComponent(draftId)}/attachment`, {
        credentials: 'same-origin',
        headers: { 'X-Requested-With': 'XMLHttpRequest' }
      });
      if (!res.ok) return null;
      const blob = await res.blob();
      return blob && blob.size ? blob : null;
    } catch (_) {
      return null;
    }
  }

  async function resolvePdfForWhatsApp({ studies = [], patient = null, pdfBlob = null, pdfFilename = null, onProgress = null } = {}) {
    const progress = typeof onProgress === 'function' ? onProgress : () => {};
    const studyList = Array.isArray(studies) ? studies : [];
    const firstStudy = studyList.length ? studyList[0] : null;
    let blob = pdfBlob || null;
    let filename = pdfFilename || null;
    if (!filename && firstStudy) filename = buildReportPdfFilename(firstStudy, patient);
    if (!filename) filename = 'Report.pdf';
    if (!blob && firstStudy && firstStudy.comprehensive_pdf_url) {
      progress('جاري جلب الملف الموحّد...');
      blob = await fetchPdfBlobAt(firstStudy.comprehensive_pdf_url);
    }
    if (!blob && firstStudy && firstStudy.approved_pdf_url) {
      progress('جاري جلب ملف PDF المعتمد...');
      blob = await fetchPdfBlobAt(firstStudy.approved_pdf_url);
    }
    if (!blob && studyList.length) {
      progress('جاري تجهيز ملف PDF...');
      const generator = (global.RIS && typeof global.RIS.generateMultiStudyCasePdf === 'function')
        ? global.RIS.generateMultiStudyCasePdf
        : generateMultiStudyCasePdf;
      const generated = await generator(studyList, { download: false, onProgress: progress });
      blob = (generated && generated.blob) ? generated.blob : (generated instanceof Blob ? generated : null);
      if (firstStudy) filename = buildReportPdfFilename(firstStudy, patient);
      else if (generated && generated.filename) filename = generated.filename;
    }
    if (!blob) throw new Error('تعذر تجهيز ملف PDF للإرسال.');
    const file = blobToPdfFile(blob, filename);
    return { blob, filename, file };
  }

  async function markStudiesWhatsAppSent(studies) {
    if (!Array.isArray(studies) || !studies.length) return;
    await Promise.all(studies.map(async (study) => {
      try {
        await apiFetch(`/api/studies/${encodeURIComponent(study.id)}/whatsapp-sent`, { method: 'POST' });
      } catch (_) {}
    }));
  }

  // ─── Receipt (الإيصال) WhatsApp sharing ──────────────────────────────────────
  // Rasterizes the configured receipt sheet into a real PDF File (offline, via
  // html2canvas + jsPDF served locally) and delivers it through the unified
  // smart sender: native share on mobile, download + wa.me chat on desktop.

  function buildReceiptWhatsAppMessage(study, queue) {
    const s = getCenterSettings();
    const patientName = (study && study.full_name) || 'المريض';
    const centerTitle = s.center_name_ar || s.center_name_en || 'المركز الطبي';
    const queueNo = String(queue || (study && study.queue_number) || (study && study.id) || '—');
    const lines = [
      `أهلاً أ/ ${patientName}،`,
      `تحية طيبة من ${centerTitle}.`,
      '',
      `كود الدور الخاص بحضرتك: #${queueNo}`,
      `الفحص: ${(study && study.study_name) || '—'}`
    ];
    if (s.address) lines.push(`العنوان: ${s.address}`);
    if (s.phones) lines.push(`للاستفسار: ${s.phones}`);
    lines.push('الإيصال مرفق بصيغة PDF.');
    return lines.join('\n');
  }

  async function renderReceiptPdfBlob({ html, paperWidthMm, onProgress } = {}) {
    if (typeof window === 'undefined' || typeof window.html2canvas !== 'function' || !(window.jspdf && window.jspdf.jsPDF)) {
      throw new Error('تعذر تحميل مكتبات PDF من خادم المركز. حدّث الصفحة ثم أعد المحاولة.');
    }
    const mm = 96 / 25.4;
    const widthMm = Number(paperWidthMm) || 210;
    const host = document.createElement('div');
    host.setAttribute('aria-hidden', 'true');
    host.style.cssText = 'position:absolute;left:-15000px;top:0;width:max-content;pointer-events:none;background:white;';
    document.body.appendChild(host);
    try {
      host.innerHTML = String(html || '');
      const sheet = host.firstElementChild;
      if (!sheet) throw new Error('تعذر تجهيز الإيصال للتصدير.');
      if (document.fonts && document.fonts.ready) await document.fonts.ready;
      await Promise.all(Array.from(host.querySelectorAll('img')).map((img) => new Promise((resolve) => {
        if (img.complete) return resolve();
        img.addEventListener('load', resolve, { once: true });
        img.addEventListener('error', resolve, { once: true });
      })));
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const heightMm = Math.ceil(sheet.scrollHeight / mm) + 2;
      const canvas = await window.html2canvas(sheet, {
        scale: 2, useCORS: true, backgroundColor: '#ffffff', logging: false,
        windowWidth: Math.ceil(widthMm * mm)
      });
      const pdf = new window.jspdf.jsPDF({ unit: 'mm', format: [widthMm, heightMm], orientation: 'portrait', compress: true });
      pdf.addImage(canvas.toDataURL('image/jpeg', 0.95), 'JPEG', 0, 0, widthMm, heightMm, undefined, 'FAST');
      canvas.width = 1; canvas.height = 1;
      return pdf.output('blob');
    } finally {
      host.remove();
    }
  }

  async function shareReceiptPdfViaWhatsApp({ study, queue, html, paperWidthMm, onProgress } = {}) {
    if (!study || !study.id) throw new Error('بيانات الحالة غير مكتملة.');
    const progress = typeof onProgress === 'function' ? onProgress : (() => {});
    progress('جاري تجهيز ملف الإيصال (PDF)…');
    const blob = await renderReceiptPdfBlob({ html, paperWidthMm, onProgress: progress });
    const baseName = `Receipt_${sanitizePdfFilename((study && study.full_name) || 'Patient')}_${sanitizePdfFilename(String(queue || (study && study.queue_number) || (study && study.id) || 'Receipt'))}`;
    const filename = baseName.toLowerCase().endsWith('.pdf') ? baseName : `${baseName}.pdf`;
    const message = buildReceiptWhatsAppMessage(study, queue);
    return deliverReportViaWhatsApp({
      phone: (study && study.phone) || '',
      message,
      studies: [study],
      pdfBlob: blob,
      pdfFilename: filename,
      title: 'إيصال الدور',
      onProgress: progress
    });
  }

  async function deliverReportViaWhatsApp({ phone, message, studies = [], patient = null, pdfBlob = null, pdfFilename = null, pdf = null, title = 'تقرير طبي', onProgress = null, queueIfOffline = true } = {}) {
    if (pdf && pdf.blob && !pdfBlob) {
      pdfBlob = pdf.blob;
      pdfFilename = pdfFilename || pdf.filename;
    }
    const waPhone = formatWhatsAppPhone(phone);
    if (!waPhone) throw new Error('يرجى إدخال رقم هاتف مريض صالح لإرسال واتساب');
    const finalMessage = String(message || '').trim();
    const studyList = Array.isArray(studies) ? studies : [];
    const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;

    // Offline → preserve the deferred queue (واتساب مؤجل) on the server.
    if (isOffline && queueIfOffline) {
      let queuePdf = null;
      if (pdfBlob) {
        queuePdf = { blob: pdfBlob, filename: pdfFilename || buildReportPdfFilename(studyList[0], patient) };
      } else if (studyList.length) {
        try {
          const resolved = await resolvePdfForWhatsApp({ studies: studyList, patient, onProgress });
          queuePdf = { blob: resolved.blob, filename: resolved.filename };
        } catch (_) {
          // Keep the message queued even if the PDF cannot be generated offline.
          queuePdf = null;
        }
      }
      await queueWhatsAppDraft(waPhone, finalMessage, studyList, queuePdf);
      return { mode: 'queued', filename: queuePdf ? queuePdf.filename : null };
    }

    // Online → prepare the real PDF File (approved file first, else local generation).
    // On any delivery failure ("فشل الوصول"), preserve the واتساب مؤجل queue
    // instead of showing a red error and losing the message.
    let resolved = null;
    const hasPdf = Boolean(pdfBlob) || studyList.length > 0;
    if (hasPdf) {
      try {
        resolved = await resolvePdfForWhatsApp({ studies: studyList, patient, pdfBlob, pdfFilename, onProgress });
      } catch (resolveError) {
        if (queueIfOffline && studyList.length) {
          try {
            await queueWhatsAppDraft(waPhone, finalMessage, studyList, pdfBlob ? { blob: pdfBlob, filename: pdfFilename || buildReportPdfFilename(studyList[0], patient) } : null);
            return { mode: 'queued', filename: pdfFilename || null };
          } catch (_) {}
        }
        throw resolveError;
      }
    }

    // Mobile / tablet → Native Web Share API with the actual file.
    if (resolved && canSharePdfFile(resolved.file)) {
      try {
        await navigator.share({ files: [resolved.file], title, text: finalMessage });
        await markStudiesWhatsAppSent(studyList);
        return { mode: 'shared', filename: resolved.filename };
      } catch (err) {
        if (err && err.name === 'AbortError') {
          return { mode: 'cancelled', filename: resolved.filename };
        }
        // Any other share failure falls through to the desktop fallback.
      }
    } else if (!resolved && typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
      try {
        await navigator.share({ title, text: finalMessage });
        await markStudiesWhatsAppSent(studyList);
        return { mode: 'shared', filename: null };
      } catch (err) {
        if (err && err.name === 'AbortError') return { mode: 'cancelled', filename: null };
      }
    }

    // Desktop → auto-download + open wa.me chat + drag-and-drop hint.
    try {
      if (resolved) {
        downloadPdfBlob(resolved.blob, resolved.filename);
        void tryCopyPdfToClipboard(resolved.blob);
      }
      openWhatsAppWeb(waPhone, finalMessage);
      if (resolved) {
        showWhatsAppDragHint({ filename: resolved.filename, blob: resolved.blob });
        if (queueIfOffline && studyList.length) {
          try {
            await queueWhatsAppDraft(waPhone, finalMessage, studyList, { blob: resolved.blob, filename: resolved.filename }, { openOutbox: false });
          } catch (_) {}
        }
        return { mode: 'desktop', filename: resolved.filename };
      }
      showToast('تم فتح محادثة واتساب.', 'success');
      return { mode: 'desktop', filename: null };
    } catch (desktopError) {
      // Last-resort safety net: never lose the report — park it in the deferred queue.
      if (queueIfOffline && studyList.length) {
        try {
          await queueWhatsAppDraft(waPhone, finalMessage, studyList, resolved ? { blob: resolved.blob, filename: resolved.filename } : null, { openOutbox: false });
          return { mode: 'queued', filename: resolved ? resolved.filename : null };
        } catch (_) {}
      }
      throw desktopError;
    }
  }

  async function sendOutboxDraftViaWhatsApp(draft) {
    if (!draft || !draft.id) throw new Error('مسودة واتساب غير صالحة.');
    const waPhone = formatWhatsAppPhone(draft.phone);
    if (!waPhone) throw new Error('رقم هاتف المسودة غير صالح.');
    const message = String(draft.message || '');
    const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
    if (isOffline) throw new Error('لا يوجد اتصال بالإنترنت — المسودة محفوظة في واتساب مؤجل.');
    let blob = null;
    let filename = draft.pdf_name || null;
    if (draft.pdf_name) {
      blob = await fetchOutboxAttachmentBlob(draft.id);
      if (!blob) throw new Error('تعذر تحميل ملف PDF المرفق بالمسودة.');
    }
    if (!blob) {
      openWhatsAppWeb(waPhone, message);
      return { mode: 'desktop', filename: null };
    }
    if (!filename) filename = 'Report.pdf';
    const file = blobToPdfFile(blob, filename);
    if (canSharePdfFile(file)) {
      try {
        await navigator.share({ files: [file], title: 'تقرير طبي', text: message });
        await apiFetch(`${outboxUrl}/${encodeURIComponent(draft.id)}/sent`, { method: 'POST' });
        await refreshWhatsAppOutbox();
        return { mode: 'shared', filename };
      } catch (err) {
        if (err && err.name === 'AbortError') return { mode: 'cancelled', filename };
        throw err;
      }
    }
    downloadPdfBlob(blob, filename);
    void tryCopyPdfToClipboard(blob);
    openWhatsAppWeb(waPhone, message);
    showWhatsAppDragHint({ filename, blob });
    return { mode: 'desktop', filename };
  }

  // Manual WhatsApp Web sharing: select an archived exam, preview/download the
  // exact approved PDF, then open the recipient chat. No API account is needed.
  async function openApprovedRecipientModal(initialStudy, { onRecorded = null, initialRecipient = 'patient' } = {}) {
    if (!initialStudy?.id) return showToast('اختر ملف المريض أولاً.', 'warning');
    const previous = document.getElementById('risApprovedRecipient');
    previous?.dispatchEvent(new Event('ris:close'));
    previous?.remove();
    const lastFocus = document.activeElement;
    const overlay = document.createElement('div');
    overlay.id = 'risApprovedRecipient';
    overlay.className = 'wa-share-overlay';
    const unpaidRem = Number(initialStudy.effective_remaining_amount ?? initialStudy.remaining_amount) || 0;
    const unpaidBannerHtml = unpaidRem > 0 && initialStudy.debtor_type !== 'entity'
      ? `<div style="background:#fef2f2;border:1px solid #fecaca;color:#991b1b;padding:8px 12px;border-radius:8px;margin-bottom:8px;font-size:12px;font-weight:700">⚠️ تنبيه مالي: يوجد رصيد متبقٍ غير مسدد على هذه الحالة بقيمة ${escapeHtml(formatCurrency(unpaidRem))} — يُنصح بتحصيل المديونية قبل التسليم.</div>`
      : '';
    overlay.innerHTML = `<section class="wa-share-dialog" role="dialog" aria-modal="true" aria-labelledby="waShareTitle" dir="rtl">
      <header class="wa-share-header"><div><small>من أرشيف المركز إلى واتساب ويب</small><h2 id="waShareTitle">مشاركة عبر واتساب</h2><p>${escapeHtml(initialStudy.full_name || '')} · ملف ${escapeHtml(initialStudy.patient_code || initialStudy.patient_id || '')}</p></div><button type="button" data-close aria-label="إغلاق">×</button></header>
      <div class="wa-share-body"><div class="wa-share-controls">
        ${unpaidBannerHtml}
        <label>١. الفحص الذي تريد مشاركته<select data-study disabled><option>جاري تحميل الفحوصات المعتمدة…</option></select></label>
        <p data-list-hint class="wa-share-muted" role="status"></p>
        <label>٢. المستلم<select data-recipient><option value="patient">المريض</option><option value="doctor">الطبيب المحوّل</option><option value="custom">رقم آخر</option></select></label>
        <p data-recipient-name class="wa-share-muted"></p>
        <label>رقم واتساب<input data-phone type="tel" dir="ltr" autocomplete="off" placeholder="01xxxxxxxxx"></label>
        <label>٣. الرسالة المصاحبة<textarea data-message rows="5"></textarea></label>
        <div class="wa-share-account"><strong>حساب المكان المفتوح في المتصفح</strong><p>تأكد أن واتساب ويب مسجل برقم المكان الصحيح، خصوصاً لو المتصفح عليه أكثر من حساب.</p><a href="https://web.whatsapp.com/" target="ris_whatsapp" rel="noopener noreferrer">فتح واتساب ويب / ربطه أول مرة بمسح QR</a></div>
        <ol class="wa-share-instructions"><li>نزّل نسخة الملف المختار على جهازك.</li><li>افتح المحادثة بالرسالة الجاهزة.</li><li>اسحب الملف من التنزيلات للمحادثة، وأضف الرسالة كتعليق على الملف أو أرسلها معه، ثم اضغط إرسال في واتساب.</li></ol>
        <p class="wa-share-muted">لا توجد رسوم API لهذا المسار. الإرفاق والإرسال يتمان يدوياً داخل واتساب ويب، والبرنامج لا يؤكد التسليم.</p>
        <details><summary>سجل فتح المحادثات لهذا الفحص</summary><ul data-history class="wa-share-history"></ul></details>
      </div><div class="wa-share-file"><div class="wa-share-file-head"><strong>معاينة النسخة المعتمدة</strong><span data-file-name></span><span data-file-info></span><a data-preview-link target="_blank" rel="noopener" hidden>فتح المعاينة في نافذة مستقلة</a></div><p data-preview-placeholder>اختر فحصاً معتمداً لعرض ملفه.</p><iframe data-preview title="معاينة الملف المعتمد المختار" hidden></iframe></div></div>
      <footer class="wa-share-footer"><p data-hint role="status">جاري تجهيز الملف من أرشيف السيرفر…</p><div><button data-download type="button" disabled class="doc-action-btn">تنزيل الملف المختار</button><button data-send type="button" disabled class="btn-atelier-primary">تنزيل الملف وفتح واتساب ويب</button><button data-close type="button" class="doc-action-btn">إغلاق</button></div></footer>
    </section>`;
    document.body.append(overlay);
    const el = selector => overlay.querySelector(selector);
    const studySelect = el('[data-study]'), recipient = el('[data-recipient]');
    const phone = el('[data-phone]'), message = el('[data-message]'), hint = el('[data-hint]');
    const download = el('[data-download]'), send = el('[data-send]'), frame = el('[data-preview]');
    const center = getCenterSettings().center_name_ar || 'المركز الطبي';
    let choices = [], selected = null, referringPhone = '', blob = null, blobUrl = '', generation = 0, downloaded = false, busy = false;
    recipient.value = ['patient', 'doctor', 'custom'].includes(initialRecipient) ? initialRecipient : 'patient';
    function releasePreview() {
      frame.hidden = true; frame.removeAttribute('src');
      el('[data-preview-link]').hidden = true;
      if (blobUrl) URL.revokeObjectURL(blobUrl);
      blobUrl = '';
    }
    function close() {
      generation++; releasePreview(); overlay.remove();
      document.removeEventListener('keydown', keyboard);
      lastFocus?.focus();
    }
    function keyboard(event) {
      if (event.key === 'Escape') close();
      if (event.key !== 'Tab') return;
      const items = [...overlay.querySelectorAll('button:not(:disabled),select:not(:disabled),input,textarea,a[href]:not([hidden]),summary')];
      if (event.shiftKey && document.activeElement === items[0]) { event.preventDefault(); items.at(-1)?.focus(); }
      else if (!event.shiftKey && document.activeElement === items.at(-1)) { event.preventDefault(); items[0]?.focus(); }
    }
    overlay.addEventListener('ris:close', close);
    overlay.querySelectorAll('[data-close]').forEach(button => button.addEventListener('click', close));
    overlay.addEventListener('click', event => { if (event.target === overlay) close(); });
    document.addEventListener('keydown', keyboard);
    el('[data-close]').focus();
    function updateRecipient() {
      if (!selected) return;
      phone.value = recipient.value === 'patient' ? (selected.phone || '') : recipient.value === 'doctor' ? referringPhone : '';
      el('[data-recipient-name]').textContent = recipient.value === 'doctor' ? (selected.referring_doctor || 'لم يسجل اسم الطبيب المحوّل؛ راجع المستلم والرقم يدوياً.') : recipient.value === 'patient' ? selected.full_name : 'تحقق من هوية صاحب الرقم قبل مشاركة البيانات الطبية.';
      message.value = recipient.value === 'doctor'
        ? `السيد الدكتور ${selected.referring_doctor || 'المحترم'}، تحية طيبة من ${center}. نرفق لحضرتكم تقرير ومرفقات فحص ${selected.study_name} للمريض ${selected.full_name}. مع خالص التقدير.`
        : `أهلاً أ/ ${selected.full_name}، تحية طيبة من ${center}. نرفق لحضرتك تقرير ومرفقات فحص ${selected.study_name}. مع تمنياتنا لكم بدوام الصحة.`;
    }
    recipient.addEventListener('change', updateRecipient);
    function filename() {
      return `${sanitizePdfFilename(`${selected?.full_name || 'Patient'}-${selected?.study_name || 'Exam'}-${selected?.accession_number || selected?.id || ''}`)}.pdf`;
    }
    function downloadSelected() {
      if (!blob || busy) return false;
      if (!downloadPdfBlob(blob, filename())) { hint.textContent = 'تعذر تنزيل الملف؛ تحقق من سماح المتصفح بالتنزيلات.'; return false; }
      downloaded = true;
      send.textContent = 'فتح المحادثة بالرسالة';
      hint.textContent = `تم طلب تنزيل ${filename()}. ستجده في التنزيلات أو المكان الذي اخترته؛ أرفقه في واتساب ويب قبل الإرسال.`;
      return true;
    }
    download.addEventListener('click', downloadSelected);
    send.addEventListener('click', async () => {
      if (!selected || !blob || busy) return;
      const normalized = formatWhatsAppPhone(phone.value);
      if (!/^[1-9]\d{7,14}$/.test(normalized)) { hint.textContent = 'أدخل رقم واتساب صحيحاً مع رمز الدولة قبل فتح المحادثة.'; phone.focus(); return; }
      if (!message.value.trim()) { hint.textContent = 'اكتب الرسالة المصاحبة أولاً.'; message.focus(); return; }
      if (!downloaded && !downloadSelected()) return;
      if (!openWhatsAppWeb(normalized, message.value.trim(), { webOnly:true })) { hint.textContent = 'تعذر فتح واتساب ويب؛ اسمح بالنوافذ المنبثقة ثم أعد المحاولة. الملف متاح في التنزيلات.'; return; }
      const snapshot = selected;
      const kind = recipient.value;
      busy = true;
      [studySelect, recipient, phone, message, download, send].forEach(node => { node.disabled = true; });
      hint.textContent = 'تم طلب فتح المحادثة بالرسالة. اسحب الملف من التنزيلات إلى واتساب ويب وأكمل الإرسال هناك؛ لم يتم تأكيد الإرسال أو التسليم.';
      try {
        await apiFetch(`/api/studies/${encodeURIComponent(snapshot.id)}/deliveries`, { method:'POST', body:{sent_to:kind,phone:normalized,revision:snapshot.approved_pdf_revision} });
        if (onRecorded) await onRecorded();
      } catch (error) {
        if (overlay.isConnected) hint.textContent = `الملف متاح في التنزيلات وتم طلب فتح واتساب، لكن تعذر تسجيل محاولة المشاركة: ${error.message}. لم يتم تأكيد الإرسال.`;
      } finally {
        busy = false;
        if (overlay.isConnected) [studySelect, recipient, phone, message, download, send].forEach(node => { node.disabled = false; });
      }
    });
    async function loadSelected() {
      const serial = ++generation;
      releasePreview(); blob = null; downloaded = false; referringPhone = '';
      selected = choices.find(item => String(item.id) === studySelect.value) || null;
      download.disabled = true; send.disabled = true;
      send.textContent = 'تنزيل الملف وفتح واتساب ويب';
      el('[data-file-name]').textContent = ''; el('[data-file-info]').textContent = '';
      el('[data-history]').textContent = '';
      el('[data-preview-placeholder]').hidden = false;
      if (!selected) { hint.textContent = 'لا توجد فحوصات معتمدة جاهزة للمشاركة. اعتمد التقرير من شاشة الطبيب أولاً.'; return; }
      updateRecipient(); hint.textContent = 'جاري تحميل النسخة المعتمدة من السيرفر…';
      const current = selected;
      // Contacts and history are independent: their failure must never hide the PDF.
      const contactTask = current.referring_doctor ? apiFetch(`/api/referring-doctor-contacts?name=${encodeURIComponent(current.referring_doctor)}`).then(contact => {
        if (serial !== generation || !overlay.isConnected) return;
        referringPhone = contact.whatsapp_phone || '';
        if (recipient.value === 'doctor' && !phone.value) phone.value = referringPhone;
      }).catch(() => {}) : Promise.resolve();
      void apiFetch(`/api/studies/${current.id}/deliveries`).then(rows => {
        if (serial !== generation || !overlay.isConnected) return;
        el('[data-history]').innerHTML = Array.isArray(rows) ? rows.map(row => `<li>محاولة فتح محادثة · ${escapeHtml(({patient:'المريض',doctor:'الطبيب',custom:'رقم آخر'})[row.sent_to] || row.sent_to)} · ${escapeHtml(row.phone)} · ${escapeHtml(formatDateTime(row.created_at))}</li>`).join('') : '';
      }).catch(() => { if (serial === generation && overlay.isConnected) el('[data-history]').textContent = 'تعذر تحميل سجل فتح المحادثات.'; });
      try {
        const pdf = await fetchPdfBlobAt(current.approved_pdf_url || current.comprehensive_pdf_url);
        if (serial !== generation || !overlay.isConnected) return;
        if (!pdf) throw new Error('تعذر تحميل الملف المعتمد. أعد اختيار الفحص أو افتح الحالة من جديد.');
        const bytes = await pdf.arrayBuffer();
        if (serial !== generation || !overlay.isConnected) return;
        if (String.fromCharCode(...new Uint8Array(bytes).slice(0,5)) !== '%PDF-') throw new Error('الملف المحفوظ ليس PDF صالحاً للمعاينة؛ أعد فتح الحالة.');
        blob = new Blob([bytes], {type:'application/pdf'});
        el('[data-file-name]').textContent = filename();
        el('[data-file-info]').textContent = `${formatFileSize(blob.size)} · تقرير + صور + مرفقات · النسخة المعتمدة`;
        try {
          blobUrl = URL.createObjectURL(blob);
          frame.src = blobUrl; frame.hidden = false;
          el('[data-preview-link]').href = blobUrl; el('[data-preview-link]').hidden = false;
          el('[data-preview-placeholder]').hidden = true;
        } catch (_) { el('[data-preview-placeholder]').textContent = 'متصفحك لا يدعم المعاينة هنا؛ نزّل الملف لمراجعته قبل المشاركة.'; }
        download.disabled = false; send.disabled = false;
        hint.textContent = 'الملف المختار جاهز. راجع المعاينة والمستلم، ثم نزّله وافتح المحادثة لإكمال الإرفاق والإرسال من واتساب ويب.';
      } catch (error) { hint.textContent = error.message; }
      await contactTask;
    }
    studySelect.addEventListener('change', () => { void loadSelected(); });
    let rows = [initialStudy];
    if (initialStudy.patient_id) {
      try {
        const dossier = await getPatientHistory(initialStudy.patient_id);
        if (Array.isArray(dossier.studies)) rows = dossier.studies;
      } catch (_) { el('[data-list-hint]').textContent = 'تعذر تحميل الزيارات السابقة؛ المعروض هو الفحص المفتوح فقط.'; }
    }
    if (!overlay.isConnected) return;
    choices = rows.filter(item => item.status === 'completed' && item.approved_pdf_revision && (item.approved_pdf_url || item.comprehensive_pdf_url)
      && (!initialStudy.patient_id || Number(item.patient_id) === Number(initialStudy.patient_id)));
    studySelect.innerHTML = choices.length ? choices.map(item => `<option value="${escapeHtml(item.id)}">${escapeHtml(item.study_name || item.modality || 'فحص')} · ${escapeHtml(formatDateEn(item.created_at))} · ${escapeHtml(item.accession_number || item.id)}</option>`).join('') : '<option value="">لا توجد فحوصات معتمدة</option>';
    studySelect.disabled = choices.length === 0;
    if (choices.some(item => String(item.id) === String(initialStudy.id))) studySelect.value = String(initialStudy.id);
    await loadSelected();
  }

  // A wa.me link cannot attach a file or report actual delivery. Prefetch the
  // locked PDF, then keep the final download and chat opening in the click gesture.
  async function openOfficialRecipientModal(study, { onRecorded = null, initialRecipient = 'patient' } = {}) {
    if (!study || study.status !== 'completed' || !study.comprehensive_pdf_url || !study.approved_pdf_revision) {
      showToast('الملف المعتمد غير جاهز للإرسال.', 'warning'); return;
    }
    document.getElementById('risApprovedRecipient')?.dispatchEvent(new Event('ris:close'));
    document.getElementById('risApprovedRecipient')?.remove();
    const overlay = document.createElement('div');
    overlay.id = 'risApprovedRecipient';
    overlay.className = 'fixed inset-0 z-[70] bg-slate-900/60 flex items-center justify-center p-4';
    overlay.setAttribute('role', 'dialog'); overlay.setAttribute('aria-modal', 'true');
    overlay.innerHTML = `<div class="wa-recipient-dialog bg-white rounded-2xl p-5 w-full max-w-lg shadow-xl" dir="rtl">
      <h2 class="font-bold text-lg">إرسال الملف المعتمد عبر واتساب</h2>
      <p class="text-xs text-slate-600 mt-2">اختر المستلم، وتحقق من الرقم قبل إرسال معلومات المريض.</p>
      <label class="block mt-3 text-sm font-bold">المستلم
        <select data-recipient class="block w-full border rounded-lg p-2 mt-1">
          <option value="patient">المريض</option><option value="doctor">الطبيب المعالج / المحوّل</option><option value="custom">رقم آخر</option>
        </select></label>
      <label class="block mt-3 text-sm font-bold">رقم واتساب
        <input data-phone type="tel" dir="ltr" class="block w-full border rounded-lg p-2 mt-1" autocomplete="off"></label>
      <label class="block mt-3 text-sm font-bold">الرسالة
        <textarea data-message rows="4" class="block w-full border rounded-lg p-2 mt-1"></textarea></label>
      <section class="wa-cloud-panel">
        <strong>الملف والرسالة معاً · إرسال رسمي</strong>
        <p data-cloud-info role="status">جاري التحقق من جاهزية WhatsApp Business…</p>
        <label><input type="checkbox" data-consent> تحققت من هوية صاحب الرقم وموافقته على استلام هذا الملف الطبي عبر واتساب.</label>
        <label data-window-label hidden><input type="checkbox" data-window> المستلم بدأ محادثة مع رقم المركز خلال آخر 24 ساعة.</label>
        <button type="button" data-cloud-send disabled class="btn-atelier-primary">إرسال الملف والرسالة معاً</button>
        <ul data-cloud-history></ul>
      </section>
      <p data-hint class="text-xs text-slate-600 mt-2">جاري تجهيز الملف المعتمد…</p>
      <p class="text-xs text-slate-500 mt-1">البديل اليدوي أدناه يسجل محاولة فتح المحادثة فقط؛ سجل الإرسال الرسمي وحالات التسليم يظهر بالأعلى.</p>
      <ul data-history class="text-xs text-slate-600 mt-2 max-h-24 overflow-auto"></ul>
      <div class="flex gap-2 mt-4"><button data-send type="button" disabled class="btn-atelier-primary px-4 py-2">تنزيل الملف وفتح واتساب</button>
      <button data-close type="button" class="px-4 py-2 border rounded-lg">إلغاء</button></div></div>`;
    document.body.appendChild(overlay);
    const select = overlay.querySelector('[data-recipient]'), phone = overlay.querySelector('[data-phone]');
    const message = overlay.querySelector('[data-message]'), hint = overlay.querySelector('[data-hint]'), send = overlay.querySelector('[data-send]');
    select.value = ['patient', 'doctor', 'custom'].includes(initialRecipient) ? initialRecipient : 'patient';
    let referringPhone = '', blob = null;
    const cloudSend = overlay.querySelector('[data-cloud-send]');
    const cloudInfo = overlay.querySelector('[data-cloud-info]');
    const consent = overlay.querySelector('[data-consent]');
    const windowCheck = overlay.querySelector('[data-window]');
    let cloud = null, cloudBusy = false;
    // Stable across timeouts: clicking again checks the same dispatch, never blindly resends.
    const random = crypto.getRandomValues(new Uint8Array(16));
    random[6] = (random[6] & 15) | 64; random[8] = (random[8] & 63) | 128;
    const hex = [...random].map(v => v.toString(16).padStart(2, '0')).join('');
    const requestId = `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`;
    const statuses = { sending:'قيد المعالجة — لا تكرر الإرسال', accepted:'قبله واتساب — بانتظار إيصال التسليم', sent:'أرسله مزود واتساب', delivered:'تم التسليم حسب واتساب', read:'تمت القراءة حسب واتساب', failed:'تعذر الإرسال', rejected:'رفضه واتساب', unknown:'نتيجة غير مؤكدة — تحقق قبل إعادة الإرسال' };
    let cloudFrozen = false;
    const cloudReady = () => { cloudSend.disabled = cloudFrozen || cloudBusy || !blob || !cloud?.configured || !consent.checked || (cloud.mode === 'session' && !windowCheck.checked); };
    consent.addEventListener('change', cloudReady); windowCheck.addEventListener('change', cloudReady);
    const loadCloudHistory = async () => {
      const rows = await apiFetch(`/api/studies/${study.id}/whatsapp-dispatches`);
      overlay.querySelector('[data-cloud-history]').innerHTML = rows.map(row => `<li>${escapeHtml(row.phone)} · ${escapeHtml(statuses[row.status] || row.status)} · ${escapeHtml(formatDateTime(row.created_at))}</li>`).join('');
    };
    apiFetch('/api/whatsapp-cloud/status').then(result => {
      cloud = result;
      cloudInfo.textContent = result.configured
        ? (result.mode === 'template' ? 'جاهز: ملف خاص ورسالة داخل قالب واتساب المعتمد، من غير تنزيل أو إرفاق يدوي.' : 'جاهز داخل نافذة 24 ساعة فقط. للإرسال خارجها يلزم قالب معتمد.')
        : 'الإرسال بضغطة واحدة غير مفعّل. مسؤول السيرفر يحتاج إعداد WhatsApp Business؛ البديل اليدوي بالأسفل لا يرسل المرفق تلقائياً.';
      overlay.querySelector('[data-window-label]').hidden = !result.configured || result.mode !== 'session';
      cloudReady();
    }).catch(() => { cloudInfo.textContent = 'تعذر التحقق من إعداد الإرسال الرسمي؛ استخدم البديل اليدوي أو أعد المحاولة.'; });
    const refreshCloudHistory = () => {
      if (!overlay.isConnected) return;
      void loadCloudHistory().catch(() => {}).finally(() => { if (overlay.isConnected) setTimeout(refreshCloudHistory, 8000); });
    };
    refreshCloudHistory();
    cloudSend.addEventListener('click', async () => {
      if (cloudSend.disabled) return;
      const normalized = formatWhatsAppPhone(phone.value);
      if (!/^[1-9]\d{7,14}$/.test(normalized) || !message.value.trim() || message.value.length > 1024) { cloudInfo.textContent = 'تحقق من الرقم الدولي ورسالة لا تتجاوز 1024 حرفاً.'; return; }
      cloudBusy = true; cloudFrozen = true; cloudReady(); send.disabled = true;
      [select, phone, message, consent, windowCheck].forEach(el => { el.disabled = true; });
      cloudInfo.textContent = 'جاري إرسال النسخة المعتمدة والرسالة معاً… لا تغلق النافذة.';
      try {
        const result = await apiFetch(`/api/studies/${study.id}/whatsapp-dispatches`, { method:'POST', body:{
          request_id:requestId, recipient:select.value, phone:normalized, message:message.value.trim(), consent:true,
          window_confirmed:windowCheck.checked, revision:study.approved_pdf_revision
        } });
        cloudInfo.textContent = statuses[result.status] || 'تم تسجيل الطلب.';
        // A new deliberate send requires reopening after checking history.
        cloudSend.textContent = 'تم تسجيل طلب الإرسال';
        if (onRecorded) await onRecorded();
      } catch (error) { cloudInfo.textContent = error.message + ' راجع السجل قبل أي إعادة إرسال.'; }
      finally {
        cloudBusy = false;
        // Keep this operation frozen; no accidental second send or edited retry.
        cloudSend.disabled = true;
        void loadCloudHistory().catch(() => {});
      }
    });
    const center = getCenterSettings().center_name_ar || 'المركز الطبي';
    const update = () => {
      const kind = select.value;
      consent.checked = false; windowCheck.checked = false; cloudReady();
      phone.value = kind === 'patient' ? (study.phone || '') : kind === 'doctor' ? referringPhone : '';
      message.value = kind === 'doctor'
        ? `السيد الدكتور ${study.referring_doctor || 'المعالج'}، تحية طيبة من ${center}. يرجى الاطلاع على تقرير وصور فحص ${study.full_name} (${study.study_name}). مع خالص التقدير.`
        : `أهلاً أ/ ${study.full_name}، تحية طيبة من ${center}. نرفق لحضرتك تقرير وصور فحص ${study.study_name}. مع تمنياتنا لكم بدوام الصحة.`;
    };
    update(); select.addEventListener('change', update);
    phone.addEventListener('input', () => { consent.checked = false; cloudReady(); });
    overlay.querySelector('[data-close]').addEventListener('click', () => overlay.remove());
    overlay.addEventListener('click', event => { if (event.target === overlay) overlay.remove(); });
    send.addEventListener('click', async () => {
      const normalized = formatWhatsAppPhone(phone.value);
      if (!/^[1-9]\d{7,14}$/.test(normalized)) { hint.textContent = 'أدخل رقم واتساب صحيحاً مع رمز الدولة.'; phone.focus(); return; }
      if (!blob) return;
      send.disabled = true;
      const name = `${sanitizePdfFilename(`${study.full_name || 'Patient'}-${study.study_name || 'Exam'}`)}.pdf`;
      const opened = openWhatsAppWeb(normalized, message.value.trim());
      const downloaded = downloadPdfBlob(blob, name);
      void tryCopyPdfToClipboard(blob);
      if (!opened || !downloaded) { hint.textContent = 'تعذر فتح واتساب أو تنزيل الملف؛ تحقق من إعدادات المتصفح.'; send.disabled = false; return; }
      try {
        await apiFetch(`/api/studies/${encodeURIComponent(study.id)}/deliveries`, { method:'POST', body:{sent_to:select.value, phone:normalized, revision:study.approved_pdf_revision} });
        overlay.remove();
        showToast('تم تنزيل الملف وفتح المحادثة. أرفق الملف أو الصقه ثم اضغط إرسال في واتساب؛ لم يتم التحقق من التسليم.', 'success', 9000);
        if (onRecorded) await onRecorded();
      } catch (error) { hint.textContent = `فُتحت المحادثة لكن تعذر تسجيل المحاولة: ${error.message}`; send.disabled = false; }
    });
    try {
      const [pdf, contact, history] = await Promise.all([
        fetchPdfBlobAt(study.comprehensive_pdf_url),
        study.referring_doctor ? apiFetch(`/api/referring-doctor-contacts?name=${encodeURIComponent(study.referring_doctor)}`) : Promise.resolve(null),
        apiFetch(`/api/studies/${study.id}/deliveries`)
      ]);
      if (!pdf) throw new Error('تعذر تحميل الملف المعتمد.');
      blob = pdf; referringPhone = contact?.whatsapp_phone || '';
      if (select.value === 'doctor' && !phone.value) phone.value = referringPhone;
      hint.textContent = `الملف جاهز. ${history.length ? `عدد محاولات فتح المحادثة السابقة: ${history.length}.` : 'لا توجد محاولات سابقة.'}`;
      overlay.querySelector('[data-history]').innerHTML = history.map(row => `<li>${escapeHtml(({patient:'المريض',doctor:'الطبيب',custom:'رقم آخر'})[row.sent_to] || row.sent_to)} · ${escapeHtml(row.phone)} · ${escapeHtml(row.user_name || '')} · ${escapeHtml(formatDateTime(row.created_at))}</li>`).join('');
      send.disabled = false;
      cloudReady();
    } catch (error) { hint.textContent = error.message; }
  }

  async function openSelectiveWhatsAppModal({ patientId, focusStudyId = null, fallbackStudy = null, onPhoneUpdated = null } = {}) {
    const existing = document.getElementById('risSelectiveWaModal');
    if (existing) existing.remove();

    const activeSettings = getCenterSettings();
    const vocab = getFacilityVocabulary(activeSettings);

    const overlay = document.createElement('div');
    overlay.id = 'risSelectiveWaModal';
    overlay.className = 'fixed inset-0 z-[55] bg-[#071426]/70 backdrop-blur-sm flex items-center justify-center p-3 sm:p-5 overflow-y-auto';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'risWaModalTitle');

    overlay.innerHTML = `
      <div class="bg-white border border-slate-200 rounded-2xl max-w-2xl w-full max-h-[92vh] flex flex-col shadow-2xl overflow-hidden" dir="rtl">
        <div class="bg-gradient-to-l from-[#0B1F3A] to-[#114232] text-white px-5 py-4 flex items-center justify-between gap-3 shrink-0">
          <div class="min-w-0">
            <div class="text-[11px] text-emerald-300 font-semibold">${escapeHtml(activeSettings.center_name_ar)} · إرسال انتقائي عبر واتساب</div>
            <h3 id="risWaModalTitle" class="font-display text-base sm:text-lg font-extrabold text-white mt-0.5 truncate">
              تحديد ${escapeHtml(vocab.serviceNoun)} للإرسال للمريض
            </h3>
          </div>
          <button type="button" data-wa-close class="px-3 py-1.5 text-xs font-bold bg-white/10 hover:bg-white/20 text-white border border-white/15 rounded-xl transition-colors whitespace-nowrap shrink-0">
            إغلاق
          </button>
        </div>

        <div id="risWaModalBody" class="flex-1 overflow-y-auto p-5 bg-[#f7f9fc] space-y-4 ris-scroll">
          <div class="py-10 text-center text-xs text-slate-500">جاري تحميل سجل ${escapeHtml(vocab.servicePlural)} في ملف المريض...</div>
        </div>

        <div id="risWaModalFooter" class="px-5 py-3.5 border-t border-slate-200 bg-white flex flex-wrap items-center justify-between gap-3 shrink-0">
          <div id="risWaStatusText" class="text-xs text-slate-500 min-w-0 truncate">اختر ${escapeHtml(vocab.serviceNoun)} واحد أو أكثر لتضمينه في ملف PDF</div>
          <div class="flex items-center gap-2 shrink-0">
            <button type="button" data-wa-close class="px-3.5 py-2 text-xs font-bold text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-xl transition-colors whitespace-nowrap">
              إلغاء
            </button>
            <button type="button" id="risWaSendBtn" disabled class="px-4 py-2 text-xs font-bold bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 disabled:cursor-not-allowed text-white rounded-xl shadow-sm transition-colors whitespace-nowrap flex items-center gap-1.5">
              <span>حفظ الرسالة والمرفق</span>
            </button>
          </div>
        </div>
      </div>
    `;

    const closeModal = () => {
      document.removeEventListener('keydown', onKeyDown);
      overlay.remove();
    };
    const onKeyDown = (ev) => {
      if (ev.key === 'Escape') closeModal();
    };
    document.addEventListener('keydown', onKeyDown);
    overlay.querySelectorAll('[data-wa-close]').forEach((btn) => btn.addEventListener('click', closeModal));
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) closeModal();
    });

    document.body.appendChild(overlay);

    const bodyEl = overlay.querySelector('#risWaModalBody');
    const statusTextEl = overlay.querySelector('#risWaStatusText');
    const sendBtn = overlay.querySelector('#risWaSendBtn');
    const titleEl = overlay.querySelector('#risWaModalTitle');

    let patient = fallbackStudy ? {
      id: fallbackStudy.patient_id,
      patient_code: fallbackStudy.patient_code,
      full_name: fallbackStudy.full_name,
      age: fallbackStudy.age,
      gender: fallbackStudy.gender,
      phone: fallbackStudy.phone || '',
      referring_doctor: fallbackStudy.referring_doctor || ''
    } : null;
    let studies = fallbackStudy ? [fallbackStudy] : [];

    try {
      const targetPatientId = patientId || (fallbackStudy && fallbackStudy.patient_id);
      if (targetPatientId) {
        const dossier = await getPatientHistory(targetPatientId);
        if (dossier && dossier.patient) patient = dossier.patient;
        if (dossier && Array.isArray(dossier.studies) && dossier.studies.length) {
          studies = dossier.studies;
        }
      }
    } catch (_err) {
      if (!studies.length) {
        bodyEl.innerHTML = `<div class="py-10 text-center text-xs text-rose-600 font-semibold">تعذر تحميل سجل ملف المريض. حاول مرة أخرى.</div>`;
        return;
      }
    }

    if (!studies.length) {
      bodyEl.innerHTML = `<div class="py-10 text-center text-xs text-slate-500">لا توجد ${escapeHtml(vocab.servicePlural)} مسجلة لهذا المريض بعد.</div>`;
      return;
    }

    if (patient && patient.full_name) {
      titleEl.textContent = `إرسال للمريض: ${patient.full_name}`;
    }

    const selectedIds = new Set();
    const initialFocus = focusStudyId && studies.some((s) => String(s.id) === String(focusStudyId))
      ? String(focusStudyId)
      : String(studies[0].id);
    selectedIds.add(initialFocus);

    let messageManuallyEdited = false;

    const checklistHtml = studies.map((item) => {
      const idStr = String(item.id);
      const isChecked = selectedIds.has(idStr);
      const hasReport = Boolean(item.report_text && item.report_text.trim());
      const isReady = item.status === 'completed' || hasReport;
      const imgCount = Array.isArray(item.images) ? item.images.length : (Number(item.image_count) || 0);
      const readinessHtml = isReady
        ? `<span class="text-emerald-700 font-bold">جاهز ✓</span>`
        : `<span class="text-amber-700 font-semibold">قيد الإعداد</span>`;

      return `
        <label class="flex items-start gap-3 p-3 rounded-xl border transition-colors cursor-pointer ${isChecked ? 'border-emerald-500 bg-emerald-50/45' : 'border-slate-200 bg-white hover:border-slate-300'}" data-wa-row="${idStr}">
          <input type="checkbox" value="${idStr}" ${isChecked ? 'checked' : ''} class="ris-wa-study-cb mt-1 w-4 h-4 accent-emerald-600 rounded shrink-0">
          <div class="flex-1 min-w-0">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <span class="text-xs sm:text-sm font-bold text-[#0B1F3A] truncate">${escapeHtml(item.study_name || '—')}</span>
              <span class="text-[11px] shrink-0">${readinessHtml}</span>
            </div>
            <div class="text-[11px] text-slate-500 mt-1 flex flex-wrap items-center gap-1.5 tabular-nums">
              <span class="font-mono font-bold text-teal-700">${escapeHtml(item.modality || '')}</span>
              <span class="text-slate-300">·</span>
              <span class="font-mono">${escapeHtml(item.accession_number || '')}</span>
              <span class="text-slate-300">·</span>
              <span>${escapeHtml(formatDateTime(item.created_at))}</span>
              <span class="text-slate-300">·</span>
              <span class="font-mono">${imgCount} صور</span>
            </div>
          </div>
        </label>
      `;
    }).join('');

    bodyEl.innerHTML = `
      <!-- 1. Selective Checklist of Visits/Studies -->
      <div class="bg-white border border-slate-200/90 rounded-xl p-4 space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div class="text-xs font-bold text-[#0B1F3A]">1. اختر ${escapeHtml(vocab.servicePlural)} المطلوب إرسالها في ملف PDF (${studies.length})</div>
            <div class="text-[11px] text-slate-500 mt-0.5">يمكنك تحديد ${escapeHtml(vocab.serviceNoun)} واحد فقط أو دمج عدة ${escapeHtml(vocab.servicePlural)} في ملف واحد</div>
          </div>
          ${studies.length > 1 ? `
            <div class="flex items-center gap-2 text-[11px] shrink-0">
              <button type="button" id="risWaSelectAllBtn" class="font-bold text-teal-700 hover:underline whitespace-nowrap">تحديد الكل</button>
              <span class="text-slate-300">·</span>
              <button type="button" id="risWaSelectCurrentBtn" class="font-semibold text-slate-500 hover:text-slate-800 hover:underline whitespace-nowrap">الحالي فقط</button>
            </div>
          ` : ''}
        </div>
        <div class="space-y-2 max-h-56 overflow-y-auto ris-scroll pl-1">
          ${checklistHtml}
        </div>
      </div>

      <!-- 2. Editable Patient Phone Number -->
      <div class="bg-white border border-slate-200/90 rounded-xl p-4 space-y-2">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <label for="risWaPhoneInput" class="text-xs font-bold text-[#0B1F3A]">2. رقم هاتف واتساب المريض (قابل للتعديل)</label>
          <span id="risWaFormattedPhoneHint" class="text-[11px] font-mono text-slate-500" dir="ltr"></span>
        </div>
        <input
          type="tel"
          id="risWaPhoneInput"
          dir="ltr"
          value="${escapeHtml((patient && patient.phone) || '')}"
          placeholder="مثال: 01012345678"
          class="w-full border border-slate-300 rounded-xl px-3.5 py-2 text-sm font-mono bg-slate-50 focus:bg-white focus:border-emerald-600 focus:outline-none text-left"
        >
        <div class="text-[11px] text-slate-500">يتم إضافة كود الدولة تلقائياً (20 للأرقام المصرية) وحفظ أي تعديل في ملف المريض</div>
      </div>

      <!-- 3. Smart Quick Message Templates -->
      <div class="bg-white border border-slate-200/90 rounded-xl p-4 space-y-2">
        <div class="text-xs font-bold text-[#0B1F3A]">3. قوالب رسائل سريعة (تعبأ تلقائياً)</div>
        <div id="risWaTemplatesRow" class="flex flex-wrap gap-2"></div>
      </div>

      <!-- 4. Dynamic Live Message Preview -->
      <div class="bg-white border border-slate-200/90 rounded-xl p-4 space-y-2">
        <div class="flex items-center justify-between gap-2">
          <label for="risWaMessageInput" class="text-xs font-bold text-[#0B1F3A]">4. نص رسالة واتساب (معاينة حية قابلة للتعديل)</label>
          <button type="button" id="risWaResetMsgBtn" class="text-[11px] font-bold text-teal-700 hover:underline whitespace-nowrap">إعادة توليد الرسالة</button>
        </div>
        <textarea
          id="risWaMessageInput"
          rows="5"
          class="w-full border border-slate-300 rounded-xl p-3 text-xs leading-relaxed bg-slate-50 focus:bg-white focus:border-emerald-600 focus:outline-none"
        ></textarea>
      </div>

      <!-- Fallback Direct Open Banner (shown after PDF download) -->
      <div id="risWaDoneBanner" class="hidden bg-emerald-50 border border-emerald-200 rounded-xl p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div class="text-xs text-emerald-950 leading-relaxed">
          <div class="font-bold">تم تنزيل ملف PDF بنجاح!</div>
          <div id="risWaDoneDetail" class="text-[11px] text-emerald-800 mt-0.5"></div>
        </div>
        <a id="risWaDirectAnchor" href="#" target="ris_whatsapp" rel="noopener noreferrer" class="px-4 py-2 text-xs font-bold bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl transition-colors whitespace-nowrap text-center shrink-0">
          فتح الرسائل المؤجلة
        </a>
      </div>
    `;

    const phoneInput = bodyEl.querySelector('#risWaPhoneInput');
    const phoneHint = bodyEl.querySelector('#risWaFormattedPhoneHint');
    const msgInput = bodyEl.querySelector('#risWaMessageInput');
    const resetMsgBtn = bodyEl.querySelector('#risWaResetMsgBtn');
    const selectAllBtn = bodyEl.querySelector('#risWaSelectAllBtn');
    const selectCurrentBtn = bodyEl.querySelector('#risWaSelectCurrentBtn');
    const doneBanner = bodyEl.querySelector('#risWaDoneBanner');
    const doneDetail = bodyEl.querySelector('#risWaDoneDetail');
    const directAnchor = bodyEl.querySelector('#risWaDirectAnchor');
    directAnchor.addEventListener('click', event => {
      event.preventDefault();
      openWhatsAppOutbox();
    });
    const checkboxes = Array.from(bodyEl.querySelectorAll('.ris-wa-study-cb'));
    const templatesRow = bodyEl.querySelector('#risWaTemplatesRow');

    function buildTemplateContext(chosen) {
      const s = getCenterSettings();
      const st = chosen[0] || {};
      const patientName = (patient && patient.full_name) || st.full_name || 'المريض';
      const studyName = st.study_name || 'الفحص';
      const modality = st.modality || '';
      const studyLabel = modality ? `${studyName} (${modality})` : studyName;
      const pdfName = sanitizePdfFilename(`${patientName}_${studyName || 'فحص'}`) + '.pdf';
      const statusLabel = st.status === 'completed' ? 'مكتمل (تم التقرير)' : (st.status || 'قيد الإعداد');
      const doctor = String((patient && patient.referring_doctor) || st.referring_doctor || 'الطبيب المعالج').trim();
      const doctorGreeting = /^(د\.|د |dr)/i.test(doctor) ? doctor : `د. ${doctor}`;
      return {
        patientName,
        studyName,
        modality,
        studyLabel,
        pdfName,
        statusLabel,
        centerName: s.center_name_ar || s.center_name_en || 'المركز الطبي',
        address: s.address || '',
        phones: s.phones || '',
        dateStr: st.created_at ? formatDateEn(st.created_at) : '',
        caseId: st.patient_code || st.patient_id || '—',
        accession: st.accession_number || '',
        doctorGreeting
      };
    }

    // Render quick-template buttons that fill the message textarea automatically.
    if (templatesRow) {
      templatesRow.innerHTML = getWhatsAppTemplates().map((tpl) => `
        <button type="button" data-wa-template="${escapeHtml(tpl.id)}" class="px-3 py-1.5 text-[11px] font-bold bg-teal-50 hover:bg-teal-100 text-teal-800 border border-teal-200 rounded-lg transition-colors whitespace-nowrap">
          <span class="mr-1">${escapeHtml(tpl.icon || '')}</span>${escapeHtml(tpl.label)}
        </button>
      `).join('');
      templatesRow.querySelectorAll('button[data-wa-template]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const chosen = getSelectedStudies();
          if (!chosen.length) {
            showToast('اختر خدمة واحداً على الأقل لاستخدام القالب', 'warning');
            return;
          }
          const ctx = buildTemplateContext(chosen);
          const msg = buildWhatsAppTemplateMessage(btn.dataset.waTemplate, ctx);
          if (msg) {
            msgInput.value = msg;
            messageManuallyEdited = true;
            syncUi(false);
            showToast(`تم تطبيق قالب الرسالة: ${tpl_label_for(btn.dataset.waTemplate)}`, 'info', 2600);
          }
        });
      });
    }

    function tpl_label_for(id) {
      const t = WHATSAPP_TEMPLATES.find((x) => x.id === id);
      return t ? t.label : id;
    }

    function getSelectedStudies() {
      return studies.filter((item) => selectedIds.has(String(item.id)));
    }

    function syncUi(forceMessageRefresh = false) {
      const chosen = getSelectedStudies();
      const waPhone = formatWhatsAppPhone(phoneInput.value);

      checkboxes.forEach((cb) => {
        const row = bodyEl.querySelector(`[data-wa-row="${cb.value}"]`);
        if (row) {
          row.classList.toggle('border-emerald-500', cb.checked);
          row.classList.toggle('bg-emerald-50/45', cb.checked);
          row.classList.toggle('border-slate-200', !cb.checked);
          row.classList.toggle('bg-white', !cb.checked);
        }
      });

      if (waPhone) {
        phoneHint.textContent = `wa.me/${waPhone}`;
        phoneHint.className = 'text-[11px] font-mono font-bold text-emerald-700';
      } else {
        phoneHint.textContent = phoneInput.value.trim() ? 'رقم غير مكتمل' : 'أدخل رقم المريض';
        phoneHint.className = 'text-[11px] font-semibold text-amber-700';
      }

      if (!messageManuallyEdited || forceMessageRefresh) {
        msgInput.value = buildSelectiveWhatsAppMessage(patient, chosen, activeSettings);
      }

      sendBtn.disabled = chosen.length === 0 || !waPhone;
      if (!chosen.length) {
        statusTextEl.textContent = `حدد ${vocab.serviceNoun} واحداً على الأقل للمتابعة`;
      } else if (!waPhone) {
        statusTextEl.textContent = 'أدخل رقم هاتف صحيح لفتح واتساب';
      } else {
        statusTextEl.textContent = `تم تحديد ${chosen.length} ${chosen.length === 1 ? vocab.serviceNoun : vocab.servicePlural} للتضمين في PDF واحد`;
      }
    }

    checkboxes.forEach((cb) => {
      cb.addEventListener('change', () => {
        if (cb.checked) selectedIds.add(cb.value);
        else selectedIds.delete(cb.value);
        syncUi(false);
      });
    });

    if (selectAllBtn) {
      selectAllBtn.addEventListener('click', () => {
        checkboxes.forEach((cb) => {
          cb.checked = true;
          selectedIds.add(cb.value);
        });
        syncUi(false);
      });
    }

    if (selectCurrentBtn) {
      selectCurrentBtn.addEventListener('click', () => {
        selectedIds.clear();
        selectedIds.add(initialFocus);
        checkboxes.forEach((cb) => {
          cb.checked = cb.value === initialFocus;
        });
        syncUi(false);
      });
    }

    phoneInput.addEventListener('input', () => {
      // Live-format to the international Egyptian form 201xxxxxxxxx once complete.
      const digits = String(phoneInput.value || '').replace(/\D/g, '');
      if (digits) {
        const full = formatWhatsAppPhone(digits);
        if (full && /^\d{13}$/.test(full) && full.startsWith('201')) {
          phoneInput.value = full;
        } else {
          phoneInput.value = digits;
        }
      }
      syncUi(false);
    });
    msgInput.addEventListener('input', () => {
      messageManuallyEdited = true;
    });
    resetMsgBtn.addEventListener('click', () => {
      messageManuallyEdited = false;
      syncUi(true);
    });

    sendBtn.addEventListener('click', async () => {
      const chosen = getSelectedStudies();
      const rawPhone = phoneInput.value.trim();
      const waPhone = formatWhatsAppPhone(rawPhone);
      if (!chosen.length) {
        showToast(`اختر ${vocab.serviceNoun} واحداً على الأقل`, 'warning');
        return;
      }
      if (!waPhone) {
        showToast('يرجى إدخال رقم هاتف مريض صالح لإرسال واتساب', 'warning');
        phoneInput.focus();
        return;
      }

      sendBtn.disabled = true;
      const sendBtnSpan = sendBtn.querySelector('span');
      const originalBtnLabel = sendBtnSpan.textContent;
      sendBtnSpan.textContent = 'جاري تجهيز PDF...';

      try {
        // Persist phone change to patient record if modified
        if (patient && patient.id && rawPhone !== String(patient.phone || '').trim()) {
          try {
            await apiFetch(`/api/patients/${patient.id}`, {
              method: 'PUT',
              body: {
                full_name: patient.full_name,
                age: patient.age,
                gender: patient.gender,
                phone: rawPhone,
                referring_doctor: patient.referring_doctor || ''
              }
            });
            patient.phone = rawPhone;
            if (typeof onPhoneUpdated === 'function') onPhoneUpdated(rawPhone);
          } catch (_) {}
        }

        const finalMessage = msgInput.value.trim() || buildSelectiveWhatsAppMessage(patient, chosen, activeSettings);
        const result = await deliverReportViaWhatsApp({
          phone: waPhone,
          message: finalMessage,
          studies: chosen,
          patient,
          onProgress: (msg) => { statusTextEl.textContent = msg; }
        });
        if (result.mode === 'queued') {
          doneDetail.textContent = `تم حفظ الملف "${result.filename || ''}" مع رسالة واتساب المؤجلة.`;
          doneBanner.classList.remove('hidden');
          statusTextEl.textContent = 'تم حفظ الرسالة والمرفق على خادم المركز (واتساب مؤجل).';
        } else if (result.mode === 'shared') {
          doneDetail.textContent = `تم إرسال الملف "${result.filename || ''}" عبر واتساب.`;
          doneBanner.classList.remove('hidden');
          statusTextEl.textContent = 'تم إرسال الملف عبر واتساب بنجاح.';
        } else if (result.mode === 'desktop') {
          doneDetail.textContent = `تم تحميل الملف "${result.filename || ''}" — اسحبه وأفلته داخل محادثة واتساب المفتوحة.`;
          doneBanner.classList.remove('hidden');
          statusTextEl.textContent = 'تم تحميل الملف وفتح محادثة واتساب.';
        } else if (result.mode === 'cancelled') {
          statusTextEl.textContent = 'تم إلغاء المشاركة.';
        }
      } catch (err) {
        showToast(err.message || 'تعذر تجهيز ملف PDF للإرسال', 'error');
        statusTextEl.textContent = err.message || 'حدث خطأ أثناء تجهيز الملف';
      } finally {
        sendBtn.disabled = false;
        sendBtnSpan.textContent = originalBtnLabel;
      }
    });

    syncUi(true);
  }

  // ─── Full-Screen Clinical Image Lightbox Viewer ────────────────────────────

  function openImageLightbox(images, startIndex = 0) {
    if (!Array.isArray(images) || !images.length) return;
    const existing = document.getElementById('risLightboxModal');
    if (existing) existing.remove();

    let currentIdx = Math.max(0, Math.min(startIndex, images.length - 1));

    const overlay = document.createElement('div');
    overlay.id = 'risLightboxModal';
    overlay.className = 'fixed inset-0 z-[60] bg-[#040912]/92 backdrop-blur-md flex flex-col';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');

    overlay.innerHTML = `
      <div class="flex items-center justify-between gap-4 px-5 py-3.5 border-b border-white/10 text-white">
        <div class="min-w-0">
          <div id="lbFilename" class="text-xs font-mono text-slate-200 truncate"></div>
          <div id="lbMeta" class="text-[11px] text-slate-400 tabular-nums mt-0.5"></div>
        </div>
        <div class="flex items-center gap-2 shrink-0">
          <a id="lbOriginal" download class="px-3 py-1.5 text-xs font-semibold bg-teal-700 hover:bg-teal-600 rounded-lg text-white transition-colors">تحميل الأصل الكامل</a>
          <a id="lbDownload" download class="px-3 py-1.5 text-xs font-semibold bg-white/10 hover:bg-white/20 rounded-lg text-white transition-colors">تحميل المعاينة</a>
          <button type="button" data-lb="close" class="px-3 py-1.5 text-xs font-bold bg-white text-slate-900 hover:bg-slate-200 rounded-lg transition-colors">إغلاق</button>
        </div>
      </div>

      <div class="flex-1 relative flex items-center justify-center p-4 sm:p-8 overflow-hidden select-none">
        <button type="button" data-lb="prev" aria-label="السابق" class="absolute right-4 top-1/2 -translate-y-1/2 z-10 w-10 h-10 rounded-full bg-white/10 hover:bg-white/25 text-white flex items-center justify-center text-lg transition-colors">&#8250;</button>
        <img id="lbImage" src="" alt="" class="max-h-full max-w-full object-contain rounded-lg shadow-2xl">
        <button type="button" data-lb="next" aria-label="التالي" class="absolute left-4 top-1/2 -translate-y-1/2 z-10 w-10 h-10 rounded-full bg-white/10 hover:bg-white/25 text-white flex items-center justify-center text-lg transition-colors">&#8249;</button>
      </div>
    `;

    const imgEl = overlay.querySelector('#lbImage');
    const nameEl = overlay.querySelector('#lbFilename');
    const metaEl = overlay.querySelector('#lbMeta');
    const dlEl = overlay.querySelector('#lbDownload');
    const originalEl = overlay.querySelector('#lbOriginal');
    const prevBtn = overlay.querySelector('[data-lb="prev"]');
    const nextBtn = overlay.querySelector('[data-lb="next"]');

    function render() {
      const item = images[currentIdx];
      imgEl.src = item.url;
      imgEl.alt = item.filename;
      nameEl.textContent = item.filename;
      metaEl.textContent = `صورة ${currentIdx + 1} من ${images.length} · معاينة مضغوطة غير تشخيصية · ${formatFileSize(item.size)}${item.original_available ? '' : ' · الأصل غير متوفر'}`;
      originalEl.hidden = !item.original_available || !item.original_url;
      if (item.original_available && item.original_url) {
        originalEl.href = item.original_url;
        originalEl.setAttribute('download', item.original_name || 'original');
      } else originalEl.removeAttribute('href');
      dlEl.href = item.url;
      dlEl.setAttribute('download', item.filename);
      prevBtn.style.display = images.length > 1 ? 'flex' : 'none';
      nextBtn.style.display = images.length > 1 ? 'flex' : 'none';
    }

    const close = () => {
      document.removeEventListener('keydown', onKey);
      overlay.remove();
    };

    const onKey = (e) => {
      if (e.key === 'Escape') close();
      if (e.key === 'ArrowLeft') {
        currentIdx = (currentIdx + 1) % images.length;
        render();
      }
      if (e.key === 'ArrowRight') {
        currentIdx = (currentIdx - 1 + images.length) % images.length;
        render();
      }
    };

    prevBtn.addEventListener('click', () => {
      currentIdx = (currentIdx - 1 + images.length) % images.length;
      render();
    });
    nextBtn.addEventListener('click', () => {
      currentIdx = (currentIdx + 1) % images.length;
      render();
    });
    overlay.querySelector('[data-lb="close"]')?.addEventListener('click', close);
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) close();
    });

    document.addEventListener('keydown', onKey);
    document.body.appendChild(overlay);
    render();
  }

  // ─── Unified Case ID Lookup & Prior Exam Comparison Viewer ────────────────

  async function lookupCaseById(query) {
    const clean = String(query || '').trim();
    if (!clean) {
      throw new Error('أدخل رقم الحالة (ID) أو كود المريض أو رقم الفحص أولاً');
    }
    return apiFetch(`/api/cases/lookup?q=${encodeURIComponent(clean)}`);
  }

  async function getPatientHistory(patientId) {
    if (!patientId) throw new Error('معرّف الحالة غير صالح');
    return apiFetch(`/api/patients/${encodeURIComponent(patientId)}/history`);
  }

  async function checkDuplicatePatient({ phone = '', name = '' } = {}) {
    const params = new URLSearchParams();
    if (phone) params.set('phone', String(phone).trim());
    if (name) params.set('name', String(name).trim());
    if (!params.toString()) return { matches: [] };
    return apiFetch(`/api/patients/check-duplicate?${params.toString()}`);
  }

  function openPriorReportModal(study, options = {}) {
    if (!study) return;
    const existing = document.getElementById('risPriorReportModal');
    if (existing) existing.remove();

    const images = Array.isArray(study.images) ? study.images : [];
    const safeReport = sanitizeReportHtml(study.report_text || '');
    const st = statusMeta(study.status);
    const canInsert = typeof options.onInsertComparison === 'function';

    const overlay = document.createElement('div');
    overlay.id = 'risPriorReportModal';
    overlay.className = 'fixed inset-0 z-50 bg-[#071426]/70 backdrop-blur-sm flex items-center justify-center p-3 sm:p-5 overflow-y-auto';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');

    const imagesHtml = images.length > 0
      ? `
        <div class="bg-white border border-slate-200 rounded-xl p-4 space-y-3">
          <div class="flex items-center justify-between">
            <h4 class="font-display text-xs font-bold text-[#0B1F3A]">صور هذا الفحص السابق (${images.length} صورة مضغوطة)</h4>
            <span class="text-[11px] text-slate-500">اضغط على أي صورة للتكبير</span>
          </div>
          <div class="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
            ${images.map((img, idx) => `
              <button type="button" data-prior-img="${idx}" class="group border border-slate-200 rounded-lg overflow-hidden bg-slate-950 text-right hover:border-teal-500 transition-colors">
                <div class="aspect-square bg-slate-950 overflow-hidden">
                  <img src="${escapeHtml(img.url)}" alt="${escapeHtml(img.filename)}" loading="lazy" referrerPolicy="no-referrer" class="w-full h-full object-cover group-hover:scale-105 transition-transform duration-200">
                </div>
                <div class="px-2 py-1 bg-white text-[10px] font-mono text-slate-500 truncate" dir="ltr">${escapeHtml(formatFileSize(img.size))}</div>
              </button>
            `).join('')}
          </div>
        </div>
      `
      : '';

    overlay.innerHTML = `
      <div class="bg-white border border-slate-200 rounded-2xl max-w-4xl w-full max-h-[92vh] flex flex-col shadow-2xl overflow-hidden" dir="rtl">
        <div class="bg-[#0B1F3A] text-white px-5 py-4 flex flex-wrap items-center justify-between gap-3 shrink-0">
          <div class="min-w-0">
            <div class="flex flex-wrap items-center gap-2 text-xs text-teal-300 font-mono">
              <span>${escapeHtml(study.accession_number || '')}</span>
              <span class="text-white/40">·</span>
              <span>${escapeHtml(study.modality || '')}</span>
              <span class="text-white/40">·</span>
              <span>${escapeHtml(formatDateTime(study.created_at))}</span>
            </div>
            <h3 class="font-display text-base sm:text-lg font-extrabold text-white mt-0.5 truncate">
              فحص سابق: ${escapeHtml(study.study_name || '')} — ${escapeHtml(study.full_name || '')}
            </h3>
          </div>
          <div class="flex flex-wrap items-center gap-2 shrink-0">
            ${canInsert && safeReport ? `
              <button type="button" data-prior-action="insert" class="px-3.5 py-2 text-xs font-bold bg-teal-600 hover:bg-teal-500 text-white rounded-xl transition-colors whitespace-nowrap">
                إدراج مرجع للمقارنة بالتقرير
              </button>
            ` : ''}
            <button type="button" data-prior-action="print" class="px-3.5 py-2 text-xs font-bold bg-white/15 hover:bg-white/25 text-white rounded-xl transition-colors whitespace-nowrap">
              طباعة A4
            </button>
            <button type="button" data-prior-action="close" class="px-3 py-2 text-xs font-bold bg-white text-[#0B1F3A] hover:bg-slate-100 rounded-xl transition-colors whitespace-nowrap">
              إغلاق
            </button>
          </div>
        </div>

        <div class="flex-1 overflow-y-auto p-5 bg-[#f7f9fc] space-y-4 ris-scroll">
          <div class="bg-white border border-slate-200 rounded-xl p-4 flex flex-wrap items-center justify-between gap-3 text-xs">
            <div class="flex flex-wrap items-center gap-2 text-slate-600">
              <span>رقم الملف (Case ID): <strong class="font-mono text-[#0B1F3A]">${escapeHtml(study.patient_code || study.patient_id || '—')}</strong></span>
              <span class="text-slate-300">·</span>
              <span>الحالة: <strong class="${st.textClass}">${escapeHtml(st.label)}</strong></span>
              ${study.referring_doctor ? `<span class="text-slate-300">·</span><span>الطبيب المحوّل: <strong class="text-slate-800">${escapeHtml(study.referring_doctor)}</strong></span>` : ''}
            </div>
          </div>

          <div class="bg-white border border-slate-200 rounded-xl p-5">
            <div class="text-xs font-bold text-slate-500 mb-3 pb-2 border-b border-slate-100">نص التقرير الطبي المحفوظ</div>
            ${safeReport
              ? `<div class="report-rendered">${safeReport}</div>`
              : `<div class="py-8 text-center text-xs text-slate-400">لم يتم كتابة تقرير طبي لهذا الفحص بعد.</div>`
            }
          </div>

          ${imagesHtml}
        </div>
      </div>
    `;

    const close = () => overlay.remove();
    overlay.querySelector('[data-prior-action="close"]')?.addEventListener('click', close);
    overlay.querySelector('[data-prior-action="print"]')?.addEventListener('click', () => {
      executePrint(buildA4ReportHtml(study), 'report');
    });

    const insertBtn = overlay.querySelector('[data-prior-action="insert"]');
    if (insertBtn && canInsert) {
      insertBtn.addEventListener('click', () => {
        options.onInsertComparison(study);
        close();
      });
    }

    overlay.querySelectorAll('button[data-prior-img]').forEach((btn) => {
      btn.addEventListener('click', () => {
        openImageLightbox(images, Number(btn.dataset.priorImg) || 0);
      });
    });

    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) close();
    });

    document.body.appendChild(overlay);
  }

  // ─── Authentication, RBAC Navigation & Top-Bar Session Controls ───────────

  let cachedAuthUser = null;

  function roleLabel(role) {
    if (role === 'admin') return 'مدير النظام';
    if (role === 'doctor') return 'طبيب الأشعة';
    if (role === 'reception') return 'الريسبشن';
    return role || 'مستخدم';
  }

  function getHomeRouteForRole(role) {
    if (role === 'admin') return '/admin.html';
    if (role === 'doctor') return '/doctor.html';
    return '/index.html';
  }

  async function getCurrentUser(force = false) {
    if (!force && cachedAuthUser) return cachedAuthUser;
    try {
      const data = await apiFetch('/api/me', { skipAuthRedirect: true });
      cachedAuthUser = data && data.user ? data.user : null;
      return cachedAuthUser;
    } catch (_err) {
      cachedAuthUser = null;
      return null;
    }
  }

  async function logout() {
    try {
      await apiFetch('/api/logout', { method: 'POST', skipAuthRedirect: true });
    } catch (_) {}
    cachedAuthUser = null;
    csrfToken = '';
    try {
      sessionStorage.removeItem('ris_auth_user_v1');
    } catch (_) {}
    window.location.replace('/login.html');
  }

  function applyRoleNavAndAuthBar(user) {
    if (typeof document === 'undefined' || !user) return;

    const homeUrl = getHomeRouteForRole(user.role);

    // Point navbar brand logo to user's permitted home page
    document.querySelectorAll('header a[data-brand-link]').forEach((brandEl) => {
      brandEl.setAttribute('href', homeUrl);
    });

    // Enforce role-based visibility on top navigation links
    document.querySelectorAll('header nav a').forEach((link) => {
      const href = (link.getAttribute('href') || '').trim();
      if (href === 'admin.html' && user.role !== 'admin') {
        link.classList.add('hidden');
      } else if (href === 'doctor.html' && !['doctor', 'admin'].includes(user.role)) {
        link.classList.add('hidden');
      } else if (href === 'index.html' && !['reception', 'admin'].includes(user.role)) {
        link.classList.add('hidden');
      } else {
        link.classList.remove('hidden');
      }
    });

    // Render logged-in user name + Logout button in header auth bar
    const authMount = document.getElementById('risAuthBar');
    if (authMount) {
      authMount.innerHTML = `
        <div class="hidden sm:flex items-center gap-1.5 text-xs text-slate-600 doc-auth-meta whitespace-nowrap">
          <span class="font-bold text-[#0B1F3A] doc-auth-name max-w-[140px] truncate">${escapeHtml(user.full_name)}</span>
          <span class="text-slate-300" aria-hidden="true">·</span>
          <span class="text-slate-500 doc-auth-role">${escapeHtml(roleLabel(user.role))}</span>
        </div>
        <button type="button" id="risWhatsAppOutboxBtn"
          class="shrink-0 whitespace-nowrap rounded-lg border border-green-200 bg-green-50 px-2 py-1.5 text-xs font-bold text-green-800">
          واتساب مؤجل
        </button>
        <button
          type="button"
          id="risLogoutBtn"
          class="px-3 py-1.5 text-xs font-bold text-rose-700 bg-rose-50 hover:bg-rose-100 border border-rose-200/80 rounded-lg transition-colors whitespace-nowrap shrink-0"
          title="تسجيل الخروج من الحساب"
        >
          تسجيل الخروج
        </button>
      `;
      authMount.querySelector('#risWhatsAppOutboxBtn').addEventListener('click', openWhatsAppOutbox);
      refreshWhatsAppOutbox().catch(() => {});
      const logoutBtn = authMount.querySelector('#risLogoutBtn');
      if (logoutBtn) {
        logoutBtn.addEventListener('click', async () => {
          const ok = await showConfirmModal({
            title: 'تسجيل الخروج',
            message: `هل تريد تسجيل الخروج من حساب "${user.full_name}"؟`,
            confirmLabel: 'تسجيل الخروج',
            cancelLabel: 'إلغاء',
            dangerous: true
          });
          if (ok) {
            await logout();
          }
        });
      }
    }
  }

  async function initAuthGuard(options = {}) {
    const allowedRoles = Array.isArray(options.allowedRoles) ? options.allowedRoles : [];
    const user = await getCurrentUser(true);

    if (!user) {
      const nextUrl = `${window.location.pathname}${window.location.search}`;
      window.location.replace(`/login.html?next=${encodeURIComponent(nextUrl)}`);
      return null;
    }

    if (allowedRoles.length > 0 && !allowedRoles.includes(user.role)) {
      window.location.replace(`${getHomeRouteForRole(user.role)}?denied=1`);
      return null;
    }

    applyRoleNavAndAuthBar(user);

    // Notify cleanly if redirected from a restricted page
    try {
      const params = new URLSearchParams(window.location.search);
      if (params.has('denied')) {
        showToast('ليس لديك صلاحية الوصول لتلك الشاشة — تم توجيهك لشاشتك المخصصة.', 'warning', 4500);
        params.delete('denied');
        const cleanQuery = params.toString();
        const cleanUrl = `${window.location.pathname}${cleanQuery ? `?${cleanQuery}` : ''}${window.location.hash}`;
        window.history.replaceState(null, '', cleanUrl);
      }
    } catch (_) {}

    return user;
  }

  window.addEventListener('online', checkWhatsAppConnection);
  window.addEventListener('offline', checkWhatsAppConnection);
  window.setInterval(checkWhatsAppConnection, 15000);

  global.RIS = {
    DEFAULT_CENTER_SETTINGS,
    escapeHtml,
    sanitizeReportHtml,
    apiFetch,
    getCenterSettings,
    setCenterSettings,
    loadCenterSettings,
    getFacilityVocabulary,
    applyNavbarBranding,
    formatCurrency,
    formatDateTime,
    formatDateEn,
    formatFileSize,
    statusMeta,
    paymentMethodLabel,
    modalityTitle,
    roleLabel,
    getHomeRouteForRole,
    getCurrentUser,
    logout,
    initAuthGuard,
    showToast,
    showConfirmModal,
    promptManagerPin,
    buildAlamalLogoSvg,
    buildAlamalPulseDividerSvg,
    buildAlamalHeaderHtml,
    buildAlamalWatermarkHtml,
    buildAlamalFooterHtml,
    buildContactQrOverlayHtml,
    buildReportMetaTableHtml,
    buildReportTitleHtml,
    buildDoctorSignatureHtml,
    resolveSignatureForStudy,
    getReportQrSource,
    buildThermalReceiptHtml,
    buildInstallmentReceiptHtml,
    buildA4ReportHtml,
    previewThermalReceipt,
    previewInstallmentReceipt,
    previewShiftHandoverReceipt,
    buildShiftHandoverReceiptHtml,
    previewA4Report,
    executePrint,
    generateUnifiedCasePdf,
    generateMultiStudyCasePdf,
    renderPdfPages,
    subscribeRealtime,
    unlockAudio,
    playNotificationChime,
    requestNotificationPermission,
    notifyBrowser,
    openPdfBlob,
    approvedPrintUrl,
    openApprovedPrint,
    saveCompiledPdf,
    saveApprovedCasePdf,
    saveComprehensivePdf,
    loadStudiesForMerge,
    getPatientArchiveCount,
    openPrintExportModal,
    uploadStudyImagesWithProgress,
    formatWhatsAppPhone,
    buildWhatsAppUrl,
    buildWhatsAppWebUrl,
    buildWaMeUrl,
    buildReportPdfFilename,
    blobToPdfFile,
    canSharePdfFile,
    downloadPdfBlob,
    showWhatsAppDragHint,
    fetchApprovedPdfBlob,
    fetchOutboxAttachmentBlob,
    resolvePdfForWhatsApp,
    markStudiesWhatsAppSent,
    deliverReportViaWhatsApp,
    sendOutboxDraftViaWhatsApp,
    openWhatsAppWeb,
    queueWhatsAppDraft,
    queueApprovedPdfToWhatsAppOutbox,
    getWhatsAppTemplates,
    buildWhatsAppTemplateMessage,
    buildReceiptWhatsAppMessage,
    renderReceiptPdfBlob,
    shareReceiptPdfViaWhatsApp,
    openSelectiveWhatsAppModal,
    openApprovedRecipientModal,
    openOfficialRecipientModal,
    openImageLightbox,
    isFeatureLicensed,
    openProFeatureModal,
    LICENSED_FEATURE_META,
    lookupCaseById,
    getPatientHistory,
    checkDuplicatePatient,
    openPriorReportModal
  };
})(window);
