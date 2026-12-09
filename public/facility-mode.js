/* ============================================================================
 * Manzouma RIS — Dynamic Facility Mode Engine (public/facility-mode.js)
 * Adapts Reception, Doctor Workstation, and Admin UI seamlessly based on the
 * cryptographically verified server `facility_mode`:
 *   - radiology   : Diagnostic Radiology + Orthanc PACS + Word Companion
 *   - lab         : Medical Laboratory + Sample Labels + Numeric Lab Table
 *   - clinic      : Specialized Clinic + Consultation + Rx Prescription PDF
 *   - physio      : Physiotherapy & Rehabilitation + Session Packages + ROM/Pain Progress
 *   - polyclinic  : Unified Polyclinic enabling all 4 departments together
 * ============================================================================ */
(function () {
  'use strict';

  const MODE_DEFINITIONS = {
    radiology: {
      mode: 'radiology',
      labelAr: 'مركز أشعة تشخيصية',
      badgeAr: 'مركز أشعة',
      labelEn: 'Diagnostic Radiology Center',
      modalities: ['X-Ray', 'CT', 'MRI', 'US'],
      defaultModality: 'X-Ray',
      capabilities: {
        radiologyEditor: true,
        pacs: true,
        wordCompanion: true,
        labEditor: false,
        clinicPrescription: false,
        physioRehab: false
      },
      // Job Order receipt column labels (specialty-aware printing).
      receipt: { typeColumnLabel: 'النوع', itemColumnLabel: 'الفحص', treatingDoctorLabel: 'الطبيب المعالج' },
      reception: {
        modalityPickerLabel: 'اختر جهاز الأشعة (Modality) *',
        studyNameLabel: 'اسم الفحص المطلوب *',
        studyNamePlaceholder: 'مثال: أشعة مقطعية على المخ بدون صبغة',
        notesLabel: 'ملاحظات فني الأشعة / التاريخ المرضي',
        notesPlaceholder: 'ملاحظات للفني أو سبب الفحص...',
        presetsLabel: 'الفحوصات الجاهزة السريعة'
      }
    },
    lab: {
      mode: 'lab',
      labelAr: 'معمل تحاليل طبية',
      badgeAr: 'معمل تحاليل',
      labelEn: 'Medical Analysis Laboratory',
      modalities: ['LAB'],
      defaultModality: 'LAB',
      capabilities: {
        radiologyEditor: false,
        pacs: false,
        wordCompanion: true,
        labEditor: true,
        clinicPrescription: false,
        physioRehab: false
      },
      // Job Order receipt column labels (specialty-aware printing).
      receipt: { typeColumnLabel: 'القسم', itemColumnLabel: 'التحليل', treatingDoctorLabel: 'الطبيب المعالج' },
      reception: {
        modalityPickerLabel: 'القسم المعملي وعينات التحاليل *',
        studyNameLabel: 'اسم التحليل / الباقة المطلوبة *',
        studyNamePlaceholder: 'مثال: صورة دم كاملة CBC + وظائف كبد وكلى',
        notesLabel: 'نوع العينة / شروط الصيام والسحب',
        notesPlaceholder: 'مثال: عينة دم وريدي EDTA — صيام 8 ساعات...',
        presetsLabel: 'باقات التحاليل السريعة'
      }
    },
    clinic: {
      mode: 'clinic',
      labelAr: 'عيادة طبية متخصصة',
      badgeAr: 'عيادة طبية',
      labelEn: 'Specialized Medical Clinic',
      modalities: ['CLINIC'],
      defaultModality: 'CLINIC',
      capabilities: {
        radiologyEditor: false,
        pacs: false,
        wordCompanion: true,
        labEditor: false,
        clinicPrescription: true,
        physioRehab: false
      },
      // Job Order receipt column labels (specialty-aware printing).
      receipt: { typeColumnLabel: 'العيادة', itemColumnLabel: 'الكشف / الإجراء', treatingDoctorLabel: 'الطبيب المعالج' },
      reception: {
        modalityPickerLabel: 'قسم الكشف والاستشارة الطبية *',
        studyNameLabel: 'نوع الكشف / التخصص المطلوب *',
        studyNamePlaceholder: 'مثال: كشف باطنة عامة / استشارة متابعة',
        notesLabel: 'الشكوى المبدئية / التخصص والطبيب',
        notesPlaceholder: 'مثال: كشف جديد — قياس ضغط وسكر مبدئي...',
        presetsLabel: 'أنواع الكشوفات والاستشارات السريعة'
      }
    },
    physio: {
      mode: 'physio',
      labelAr: 'مركز علاج طبيعي وتأهيل',
      badgeAr: 'علاج طبيعي وتأهيل',
      labelEn: 'Physiotherapy & Rehabilitation Center',
      modalities: ['PHYSIO'],
      defaultModality: 'PHYSIO',
      capabilities: {
        radiologyEditor: false,
        pacs: false,
        wordCompanion: true,
        labEditor: false,
        clinicPrescription: false,
        physioRehab: true
      },
      // Job Order receipt column labels (specialty-aware printing).
      receipt: { typeColumnLabel: 'القسم', itemColumnLabel: 'الجلسة', treatingDoctorLabel: 'الطبيب المعالج' },
      reception: {
        modalityPickerLabel: 'قسم العلاج الطبيعي والتأهيل الحركي *',
        studyNameLabel: 'اسم الجلسة / التقييم التأهيلي المطلوب *',
        studyNamePlaceholder: 'مثال: جلسة تأهيل فقرات قطنية / تقييم علاج طبيعي مبدئي',
        notesLabel: 'التشخيص المبدئي / ملاحظات أخصائي العلاج الطبيعي',
        notesPlaceholder: 'مثال: انزلاق غضروفي قطني L4-L5 — ألم أسفل الظهر...',
        presetsLabel: 'برامج وجلسات التأهيل السريعة'
      }
    },
    polyclinic: {
      mode: 'polyclinic',
      labelAr: 'مجمع طبي شامل (أشعة + معمل + عيادات + علاج طبيعي)',
      badgeAr: 'مجمع طبي شامل',
      labelEn: 'Comprehensive Medical Polyclinic',
      modalities: ['X-Ray', 'CT', 'MRI', 'US', 'LAB', 'CLINIC', 'PHYSIO'],
      defaultModality: 'X-Ray',
      capabilities: {
        radiologyEditor: true,
        pacs: true,
        wordCompanion: true,
        labEditor: true,
        clinicPrescription: true,
        physioRehab: true
      },
      // Job Order receipt column labels (specialty-aware printing).
      receipt: { typeColumnLabel: 'النوع', itemColumnLabel: 'الفحص / الخدمة', treatingDoctorLabel: 'الطبيب المعالج' },
      reception: {
        modalityPickerLabel: 'اختر القسم / الجهاز (أشعة · معمل · عيادة · علاج طبيعي) *',
        studyNameLabel: 'اسم الفحص أو التحليل أو الكشف أو الجلسة المطلوبة *',
        studyNamePlaceholder: 'مثال: أشعة مقطعية / صورة دم CBC / كشف عيادة / جلسة علاج طبيعي',
        notesLabel: 'ملاحظات القسم / نوع العينة / الشكوى',
        notesPlaceholder: 'ملاحظات للفني أو المعمل أو الطبيب أو أخصائي العلاج الطبيعي...',
        presetsLabel: 'الخدمات السريعة (أشعة · تحاليل · عيادات · علاج طبيعي)'
      }
    }
  };

  const MODALITY_META = {
    'X-Ray': { code: 'X-Ray', labelAr: 'أشعة عادية', dept: 'radiology' },
    CT: { code: 'CT', labelAr: 'مقطعية', dept: 'radiology' },
    MRI: { code: 'MRI', labelAr: 'رنين', dept: 'radiology' },
    US: { code: 'US', labelAr: 'سونار', dept: 'radiology' },
    LAB: { code: 'LAB', labelAr: 'تحاليل وعينات', dept: 'lab' },
    CLINIC: { code: 'CLINIC', labelAr: 'كشف عيادة', dept: 'clinic' },
    PHYSIO: { code: 'PHYSIO', labelAr: 'علاج طبيعي', dept: 'physio' }
  };

  const LAB_PRESET_PANELS = {
    cbc: {
      label: 'صورة دم كاملة (CBC)',
      sample_type: 'Whole Blood (EDTA)',
      rows: [
        { test_name: 'Hemoglobin (Hb)', result: '', unit: 'g/dL', normal_range: '12.0 - 16.0' },
        { test_name: 'RBCs Count', result: '', unit: '10^6/uL', normal_range: '4.2 - 5.8' },
        { test_name: 'WBCs (Total Leucocytic Count)', result: '', unit: '10^3/uL', normal_range: '4.0 - 11.0' },
        { test_name: 'Platelets Count', result: '', unit: '10^3/uL', normal_range: '150 - 450' },
        { test_name: 'Hematocrit (HCT)', result: '', unit: '%', normal_range: '36 - 48' }
      ]
    },
    liver: {
      label: 'وظائف كبد (Liver Profile)',
      sample_type: 'Venous Serum',
      rows: [
        { test_name: 'ALT (SGPT)', result: '', unit: 'U/L', normal_range: '7 - 45' },
        { test_name: 'AST (SGOT)', result: '', unit: 'U/L', normal_range: '8 - 40' },
        { test_name: 'Total Bilirubin', result: '', unit: 'mg/dL', normal_range: '0.2 - 1.2' },
        { test_name: 'Serum Albumin', result: '', unit: 'g/dL', normal_range: '3.5 - 5.2' }
      ]
    },
    kidney: {
      label: 'وظائف كلى (Renal Profile)',
      sample_type: 'Venous Serum',
      rows: [
        { test_name: 'Serum Creatinine', result: '', unit: 'mg/dL', normal_range: '0.6 - 1.3' },
        { test_name: 'Blood Urea', result: '', unit: 'mg/dL', normal_range: '15 - 45' },
        { test_name: 'Serum Uric Acid', result: '', unit: 'mg/dL', normal_range: '3.4 - 7.0' }
      ]
    },
    glucose_lipid: {
      label: 'سكر ودهون الدم (Glucose & Lipids)',
      sample_type: 'Fasting Serum (8-12h)',
      rows: [
        { test_name: 'Fasting Blood Glucose (FBS)', result: '', unit: 'mg/dL', normal_range: '70 - 100' },
        { test_name: 'HbA1c (السكر التراكمي)', result: '', unit: '%', normal_range: '4.0 - 5.6' },
        { test_name: 'Total Cholesterol', result: '', unit: 'mg/dL', normal_range: '< 200' },
        { test_name: 'Triglycerides', result: '', unit: 'mg/dL', normal_range: '< 150' }
      ]
    }
  };

  function escapeHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  const PERFORMING_PROVIDER_LABELS = {
    radiology: 'طبيب / أخصائي الأشعة',
    lab: 'أخصائي السحب / التحليل',
    clinic: 'الطبيب المعالج',
    physio: 'أخصائي العلاج الطبيعي',
    polyclinic: 'الطبيب / الأخصائي المنفذ'
  };

  const MODE_OPERATIONAL_PROFILES = {
    radiology: {
      performingProviderLabel: 'طبيب / أخصائي الأشعة',
      templatesTitle: 'قوالب تقارير الأشعة التشخيصية (Smart Macros)',
      commissionsSummaryAr: 'عمولات كتابة التقارير والأطباء المحولين',
      defaultToggles: {
        enable_provider_commissions: true,
        enable_referring_commissions: true,
        require_performing_provider: false,
        strict_provider_privacy: false,
        block_unpaid_delivery: false,
        enable_petty_cash_shifts: true,
        lock_after_receipt_print: true,
        enable_word_helper: true,
        enable_smart_macros: true,
        enable_daily_auto_backup: true
      }
    },
    lab: {
      performingProviderLabel: 'أخصائي السحب / التحليل',
      templatesTitle: 'قوالب وتفسيرات التحاليل والباقات المعملية',
      commissionsSummaryAr: 'عمولات التعاقدات والأطباء المحولين',
      defaultToggles: {
        enable_provider_commissions: true,
        enable_referring_commissions: true,
        require_performing_provider: false,
        strict_provider_privacy: false,
        block_unpaid_delivery: false,
        enable_petty_cash_shifts: true,
        lock_after_receipt_print: true,
        enable_word_helper: true,
        enable_smart_macros: true,
        enable_daily_auto_backup: true
      }
    },
    clinic: {
      performingProviderLabel: 'الطبيب المعالج',
      templatesTitle: 'قوالب الروشتات الطبية الجاهزة (Rx Macros)',
      commissionsSummaryAr: 'نسب الأطباء المعالجين ومتابعة حسابات المرضى',
      defaultToggles: {
        enable_provider_commissions: true,
        enable_referring_commissions: false,
        require_performing_provider: false,
        strict_provider_privacy: true,
        block_unpaid_delivery: false,
        enable_petty_cash_shifts: true,
        lock_after_receipt_print: true,
        enable_word_helper: true,
        enable_smart_macros: true,
        enable_daily_auto_backup: true
      }
    },
    physio: {
      performingProviderLabel: 'أخصائي العلاج الطبيعي',
      templatesTitle: 'خطط وبروتوكولات التأهيل الجاهزة (Rehab Macros)',
      commissionsSummaryAr: 'عمولات الأخصائيين عن الجلسات وأقساط الباقات',
      defaultToggles: {
        enable_provider_commissions: true,
        enable_referring_commissions: true,
        require_performing_provider: false,
        strict_provider_privacy: false,
        block_unpaid_delivery: false,
        enable_petty_cash_shifts: true,
        lock_after_receipt_print: true,
        enable_word_helper: true,
        enable_smart_macros: true,
        enable_daily_auto_backup: true
      }
    },
    polyclinic: {
      performingProviderLabel: 'الطبيب / الأخصائي المنفذ',
      templatesTitle: 'القوالب الذكية الموحدة (أشعة · تحاليل · روشتات · تأهيل)',
      commissionsSummaryAr: 'عمولات الأطباء والأخصائيين والأطباء المحولين لكافة الأقسام',
      defaultToggles: {
        enable_provider_commissions: true,
        enable_referring_commissions: true,
        require_performing_provider: false,
        strict_provider_privacy: true,
        block_unpaid_delivery: false,
        enable_petty_cash_shifts: true,
        lock_after_receipt_print: true,
        enable_word_helper: true,
        enable_smart_macros: true,
        enable_daily_auto_backup: true
      }
    }
  };

  function getPerformingProviderLabel(settingsOrMode, selectedModality) {
    const cfg = getModeConfig(settingsOrMode);
    if (cfg.mode === 'polyclinic' && selectedModality) {
      const modMeta = MODALITY_META[selectedModality];
      if (modMeta && PERFORMING_PROVIDER_LABELS[modMeta.dept]) {
        return PERFORMING_PROVIDER_LABELS[modMeta.dept];
      }
    }
    return PERFORMING_PROVIDER_LABELS[cfg.mode] || PERFORMING_PROVIDER_LABELS.radiology;
  }

  function getEffectiveFeatureToggles(settingsInput) {
    const s = settingsInput || (window.RIS && window.RIS.getCenterSettings ? window.RIS.getCenterSettings() : {});
    const cfg = getModeConfig(s);
    const profile = MODE_OPERATIONAL_PROFILES[cfg.mode] || MODE_OPERATIONAL_PROFILES.radiology;
    const base = Object.assign({}, profile.defaultToggles);
    if (s && s.feature_toggles && typeof s.feature_toggles === 'object') {
      Object.keys(s.feature_toggles).forEach((k) => {
        if (typeof s.feature_toggles[k] === 'boolean') base[k] = s.feature_toggles[k];
      });
    }
    return base;
  }

  function updatePerformingProviderFieldUI(doc, settingsInput, selectedModality) {
    if (!doc) return;
    const s = settingsInput || (window.RIS && window.RIS.getCenterSettings ? window.RIS.getCenterSettings() : {});
    const toggles = getEffectiveFeatureToggles(s);
    const labelEl = doc.getElementById('performingProviderLabel');
    const selectEl = doc.getElementById('performing_provider_id');
    const mod = selectedModality || (doc.querySelector('input[name="modality"]:checked') || {}).value || '';
    const baseLabel = getPerformingProviderLabel(s, mod);
    if (labelEl) {
      labelEl.textContent = toggles.require_performing_provider ? `${baseLabel} *` : `${baseLabel} (اختياري)`;
    }
    if (selectEl) {
      selectEl.required = Boolean(toggles.require_performing_provider);
      const emptyOpt = selectEl.querySelector('option[value=""]');
      if (emptyOpt) {
        emptyOpt.textContent = toggles.require_performing_provider
          ? `— اختر ${baseLabel} (إلزامي) —`
          : `— قائمة الانتظار العامة / تحديد ${baseLabel} لاحقاً —`;
      }
    }
  }

  function normalizeMode(raw) {
    const key = String(raw || '').trim().toLowerCase();
    return MODE_DEFINITIONS[key] ? key : 'radiology';
  }

  function getModeConfig(settingsOrMode) {
    if (typeof settingsOrMode === 'string') {
      return MODE_DEFINITIONS[normalizeMode(settingsOrMode)];
    }
    const s = settingsOrMode || (window.RIS && window.RIS.getCenterSettings ? window.RIS.getCenterSettings() : {});
    return MODE_DEFINITIONS[normalizeMode(s.facility_mode || s.facility_type)];
  }

  // Job Order receipt labels for the ACTIVE specialty (defaults to radiology).
  function getReceiptLabels(settingsOrMode) {
    const cfg = getModeConfig(settingsOrMode);
    return (cfg && cfg.receipt) || MODE_DEFINITIONS.radiology.receipt;
  }

  function resolveStudyDepartment(study, settingsOrMode) {
    const cfg = getModeConfig(settingsOrMode);
    if (cfg.mode === 'lab') return 'lab';
    if (cfg.mode === 'clinic') return 'clinic';
    if (cfg.mode === 'physio') return 'physio';
    if (cfg.mode === 'radiology') return 'radiology';
    const mod = String((study && study.modality) || '').toUpperCase();
    if (mod === 'LAB') return 'lab';
    if (mod === 'CLINIC') return 'clinic';
    if (mod === 'PHYSIO') return 'physio';
    const explicitDept = study && study.clinical_data && study.clinical_data.department;
    if (['radiology', 'lab', 'clinic', 'physio'].includes(explicitDept)) return explicitDept;
    return 'radiology';
  }

  function evaluateLabFlag(resultRaw, rangeRaw) {
    const resMatch = /-?\d+(?:\.\d+)?/.exec(String(resultRaw || '').replace(/,/g, '.'));
    if (!resMatch) return '';
    const val = Number(resMatch[0]);
    if (!Number.isFinite(val)) return '';
    const rangeStr = String(rangeRaw || '').replace(/,/g, '.').trim();
    if (!rangeStr) return '';

    const betweenMatch = /(-?\d+(?:\.\d+)?)\s*(?:[-–—~]|to|إلى)\s*(-?\d+(?:\.\d+)?)/i.exec(rangeStr);
    if (betweenMatch) {
      const low = Number(betweenMatch[1]);
      const high = Number(betweenMatch[2]);
      if (Number.isFinite(low) && Number.isFinite(high)) {
        const min = Math.min(low, high);
        const max = Math.max(low, high);
        if (val > max) return 'high';
        if (val < min) return 'low';
        return 'normal';
      }
    }
    const ltMatch = /^(?:<=?|<)\s*(-?\d+(?:\.\d+)?)/.exec(rangeStr);
    if (ltMatch) {
      const max = Number(ltMatch[1]);
      if (Number.isFinite(max)) return val > max ? 'high' : 'normal';
    }
    const gtMatch = /^(?:>=?|>)\s*(-?\d+(?:\.\d+)?)/.exec(rangeStr);
    if (gtMatch) {
      const min = Number(gtMatch[1]);
      if (Number.isFinite(min)) return val < min ? 'low' : 'normal';
    }
    return '';
  }

  function buildLabReportHtml(clinicalData) {
    const data = clinicalData || {};
    const rows = Array.isArray(data.lab_rows) ? data.lab_rows.filter(r => r && (r.test_name || r.result)) : [];
    const sample = String(data.sample_type || '').trim();
    const comment = String(data.lab_comment || '').trim();

    if (!rows.length && !comment && !sample) return '';

    const parts = ['<div dir="rtl" style="font-size:10.5pt;line-height:1.45">'];
    if (sample) {
      parts.push(
        `<p style="background-color:#f0fdfa;color:#0f766e;font-weight:bold">نوع العينة (Sample Type): ${escapeHtml(sample)}</p>`
      );
    }
    if (rows.length) {
      parts.push('<table dir="ltr" style="border-collapse:collapse"><thead><tr style="background-color:#0b1f3a;color:#ffffff">');
      parts.push('<th align="left">Test / التحليل</th>');
      parts.push('<th align="center">Result / النتيجة</th>');
      parts.push('<th align="center">Flag</th>');
      parts.push('<th align="center">Unit / الوحدة</th>');
      parts.push('<th align="center">Normal Range / المعدل الطبيعي</th>');
      parts.push('</tr></thead><tbody>');

      rows.forEach((row, idx) => {
        const flag = evaluateLabFlag(row.result, row.normal_range) || row.flag || '';
        const bg = flag === 'high' ? '#fef2f2' : flag === 'low' ? '#fffbeb' : (idx % 2 === 0 ? '#ffffff' : '#f8fafc');
        const valColor = flag === 'high' ? '#b91c1c' : flag === 'low' ? '#b45309' : '#1e293b';
        const flagText = flag === 'high' ? 'HIGH ↑' : flag === 'low' ? 'LOW ↓' : (row.result ? 'Normal' : '—');
        const flagColor = flag === 'high' ? '#b91c1c' : flag === 'low' ? '#b45309' : '#0f766e';
        const weight = flag === 'high' || flag === 'low' ? 'bold' : 'normal';
        parts.push(`<tr style="background-color:${bg}">`);
        parts.push(`<td align="left" style="font-weight:600;color:#0f172a">${escapeHtml(row.test_name || '—')}</td>`);
        parts.push(`<td align="center" style="color:${valColor};font-weight:${weight}">${escapeHtml(row.result || '—')}</td>`);
        parts.push(`<td align="center" style="color:${flagColor};font-weight:bold">${escapeHtml(flagText)}</td>`);
        parts.push(`<td align="center" style="color:#475569">${escapeHtml(row.unit || '—')}</td>`);
        parts.push(`<td align="center" style="color:#334155">${escapeHtml(row.normal_range || '—')}</td>`);
        parts.push('</tr>');
      });
      parts.push('</tbody></table>');
    }

    if (comment) {
      parts.push(`<p style="font-weight:bold;color:#0f766e">التعليق الطبي والتوصيات (Lab Interpretation):</p>`);
      parts.push(`<p>${escapeHtml(comment).replace(/\n/g, '<br>')}</p>`);
    }
    parts.push('</div>');
    return parts.join('');
  }

  function buildClinicPrescriptionHtml(clinicalData) {
    const data = clinicalData || {};
    const vitals = data.vitals || {};
    const meds = Array.isArray(data.medications) ? data.medications.filter(m => m && (m.drug_name || m.dosage || m.frequency)) : [];
    const complaint = String(data.chief_complaint || '').trim();
    const diagnosis = String(data.diagnosis || '').trim();
    const notes = String(data.clinical_notes || '').trim();
    const followUp = String(data.follow_up || '').trim();

    const vitalItems = [
      vitals.bp ? `BP: ${vitals.bp}` : '',
      vitals.pulse ? `Pulse: ${vitals.pulse} bpm` : '',
      vitals.temp ? `Temp: ${vitals.temp} °C` : '',
      vitals.weight ? `Weight: ${vitals.weight} kg` : '',
      vitals.spo2 ? `SpO2: ${vitals.spo2}%` : ''
    ].filter(Boolean);

    if (!meds.length && !complaint && !diagnosis && !notes && !followUp && !vitalItems.length) {
      return '';
    }

    const parts = ['<div dir="rtl" style="font-size:11pt;line-height:1.5">'];
    if (vitalItems.length) {
      parts.push(`<p dir="ltr" style="background-color:#f8fafc;color:#334155;font-size:9.5pt"><strong>Vitals:</strong> ${escapeHtml(vitalItems.join('  |  '))}</p>`);
    }
    if (complaint) {
      parts.push(`<p><strong>الشكوى الرئيسية (Chief Complaint):</strong> ${escapeHtml(complaint)}</p>`);
    }
    if (diagnosis) {
      parts.push(`<p style="color:#0f766e"><strong>التشخيص الطبي (Clinical Diagnosis):</strong> ${escapeHtml(diagnosis)}</p>`);
    }
    if (meds.length) {
      parts.push('<h3 style="color:#0b1f3a;background-color:#f0fdfa">Rx — الروشتة الطبية والعلاج الموصوف</h3>');
      parts.push('<table style="border-collapse:collapse"><thead><tr style="background-color:#0b1f3a;color:#ffffff">');
      parts.push('<th align="right">#</th>');
      parts.push('<th align="left">Medication / اسم الدواء والتركيز</th>');
      parts.push('<th align="right">الجرعة وطريقة الاستعمال</th>');
      parts.push('<th align="center">المدة</th>');
      parts.push('</tr></thead><tbody>');
      meds.forEach((med, idx) => {
        const bg = idx % 2 === 0 ? '#ffffff' : '#f8fafc';
        const drugLabel = `${med.drug_name || '—'}${med.dosage ? ' (' + med.dosage + ')' : ''}`;
        const freqLabel = [med.frequency, med.notes].filter(Boolean).join(' — ') || '—';
        parts.push(`<tr style="background-color:${bg}">`);
        parts.push(`<td align="right" style="font-weight:bold">${idx + 1}</td>`);
        parts.push(`<td align="left" dir="ltr" style="font-weight:bold;color:#0b1f3a">${escapeHtml(drugLabel)}</td>`);
        parts.push(`<td align="right">${escapeHtml(freqLabel)}</td>`);
        parts.push(`<td align="center">${escapeHtml(med.duration || '—')}</td>`);
        parts.push('</tr>');
      });
      parts.push('</tbody></table>');
    }
    if (notes) {
      parts.push(`<p><strong>تعليمات ونصائح للمريض:</strong> ${escapeHtml(notes).replace(/\n/g, '<br>')}</p>`);
    }
    if (followUp) {
      parts.push(`<p style="color:#b45309"><strong>موعد الاستشارة / المتابعة القادمة:</strong> ${escapeHtml(followUp)}</p>`);
    }
    parts.push('</div>');
    return parts.join('');
  }

  function buildPhysioReportHtml(clinicalData) {
    const data = clinicalData || {};
    const diagnosis = String(data.physio_diagnosis || data.diagnosis || '').trim();
    const sessionLabel = String(data.session_label || data.physio_session_label || '').trim();
    const painRaw = Number(data.pain_scale !== undefined ? data.pain_scale : data.physio_pain_scale);
    const hasPain = Number.isFinite(painRaw) && painRaw >= 1 && painRaw <= 10;
    const rom = String(data.rom || data.physio_rom || '').trim();
    const strength = String(data.muscle_strength || data.physio_muscle_strength || '').trim();
    const rawDevices = data.devices_used !== undefined ? data.devices_used : data.physio_devices;
    const devices = Array.isArray(rawDevices)
      ? rawDevices.filter(Boolean).join(' · ')
      : String(rawDevices || '').trim();
    const exercises = String(data.exercises || data.physio_exercises || '').trim();
    const plan = String(data.progress_plan || data.physio_plan || '').trim();

    if (!diagnosis && !sessionLabel && !hasPain && !rom && !strength && !devices && !exercises && !plan) {
      return '';
    }

    const parts = ['<div dir="rtl" style="font-size:11pt;line-height:1.5">'];
    const heading = sessionLabel
      ? `تقرير التقييم ومتابعة العلاج الطبيعي والتأهيل — ${sessionLabel}`
      : 'تقرير التقييم ومتابعة العلاج الطبيعي والتأهيل';
    parts.push(`<h3 style="background-color:#0b1f3a;color:#ffffff;padding:5px 10px">${escapeHtml(heading)}</h3>`);

    if (hasPain) {
      const pain = Math.round(painRaw);
      const painColor = pain <= 3 ? '#059669' : pain <= 6 ? '#d97706' : '#dc2626';
      const painBg = pain <= 3 ? '#ecfdf5' : pain <= 6 ? '#fffbeb' : '#fef2f2';
      const painAr = pain <= 3 ? 'ألم خفيف (Mild)' : pain <= 6 ? 'ألم متوسط (Moderate)' : 'ألم شديد (Severe)';
      parts.push(
        `<p style="background-color:${painBg};color:${painColor};padding:5px 10px;font-weight:bold">مقياس الألم (Pain Scale VAS): ${pain} / 10 — ${painAr}</p>`
      );
    }

    if (diagnosis) {
      parts.push(`<p style="color:#0f766e"><strong>التشخيص الطبي والوظيفي (Diagnosis):</strong> ${escapeHtml(diagnosis)}</p>`);
    }
    if (rom || strength) {
      const bioLines = [
        rom ? `مدى الحركة المفصلية (ROM): ${escapeHtml(rom)}` : '',
        strength ? `القوة العضلية والتقييم الوظيفي: ${escapeHtml(strength)}` : ''
      ].filter(Boolean).join('<br>');
      parts.push(`<p style="background-color:#f8fafc;padding:5px 8px"><strong>القياسات الحركية (ROM &amp; Strength):</strong><br>${bioLines}</p>`);
    }
    if (devices) {
      parts.push(`<p><strong>الأجهزة والوسائل العلاجية في الجلسة:</strong> ${escapeHtml(devices)}</p>`);
    }
    if (exercises) {
      parts.push(`<p><strong>التمارين العلاجية والبرنامج التأهيلي:</strong><br>${escapeHtml(exercises).replace(/\n/g, '<br>')}</p>`);
    }
    if (plan) {
      parts.push(`<p style="background-color:#fffbeb;color:#b45309;padding:5px 8px"><strong>تطور الحالة وخطة الجلسات القادمة:</strong><br>${escapeHtml(plan).replace(/\n/g, '<br>')}</p>`);
    }
    parts.push('</div>');
    return parts.join('');
  }

  function renderLicenseAlertBanner(doc, settings) {
    if (!doc) return;
    let banner = doc.getElementById('risLicenseAlertBanner');
    const isLocked = settings && settings.license_active === false;
    if (!isLocked) {
      if (banner) banner.classList.add('hidden');
      return;
    }
    if (!banner) {
      banner = doc.createElement('div');
      banner.id = 'risLicenseAlertBanner';
      banner.className = 'bg-rose-950 text-white px-4 py-2.5 text-xs font-semibold border-b border-rose-800 flex flex-wrap items-center justify-between gap-2';
      const header = doc.querySelector('header');
      if (header && header.parentNode) {
        header.parentNode.insertBefore(banner, header.nextSibling);
      } else if (doc.body) {
        doc.body.insertBefore(banner, doc.body.firstChild);
      }
    }
    banner.classList.remove('hidden');
    const hwid = escapeHtml(settings.hardware_id || 'MK-XXXX-XXXX-XXXX');
    const msg = escapeHtml(settings.license_message || 'يلزم تفعيل ترخيص المنظومة على هذا الجهاز للمتابعة.');
    banner.innerHTML =
      `<div class="flex items-center gap-2">` +
      `<span class="inline-block w-2 h-2 rounded-full bg-rose-400"></span>` +
      `<span>${msg}</span>` +
      `<code dir="ltr" class="bg-rose-900/90 px-2 py-0.5 rounded font-mono text-[11px] border border-rose-700">${hwid}</code>` +
      `</div>` +
      `<a href="admin.html#licenseSystemCard" class="bg-white text-rose-950 px-3 py-1 rounded-lg font-bold hover:bg-rose-100 transition-colors">فتح شاشة التفعيل</a>`;
  }

  function isWordHelperAllowed(settingsInput, study = null) {
    const s = settingsInput || (window.RIS && window.RIS.getCenterSettings ? window.RIS.getCenterSettings() : {});
    const cfg = getModeConfig(s);
    if (!cfg.capabilities || !cfg.capabilities.wordCompanion) return false;
    const toggles = getEffectiveFeatureToggles(s);
    if (toggles.enable_word_helper === false) return false;
    // Word documents apply to every specialty (radiology reports, lab
    // reports, clinic prescriptions, physio plans): the helper adapts its
    // commands to the verified facility mode instead of hiding per-dept.
    return true;
  }

  function isPacsAllowed(settingsInput, study = null) {
    const s = settingsInput || (window.RIS && window.RIS.getCenterSettings ? window.RIS.getCenterSettings() : {});
    const cfg = getModeConfig(s);
    if (!cfg.capabilities || !cfg.capabilities.pacs) return false;
    if (study) {
      const dept = resolveStudyDepartment(study, s);
      if (dept !== 'radiology') return false;
    }
    return true;
  }

  function applyDoctorModeUI(doc, settingsInput, activeStudy = null) {
    if (!doc) return;
    const settings = settingsInput || (window.RIS && window.RIS.getCenterSettings ? window.RIS.getCenterSettings() : {});
    renderLicenseAlertBanner(doc, settings);

    const locked = Boolean(activeStudy && (activeStudy.status === 'completed' || activeStudy.status === 'cancelled'));
    const wordAllowed = isWordHelperAllowed(settings, activeStudy);
    const pacsAllowed = isPacsAllowed(settings, activeStudy);

    const wordBtn = doc.getElementById('writeReportWordBtn');
    if (wordBtn) {
      wordBtn.classList.toggle('hidden', !wordAllowed || locked);
      wordBtn.disabled = !wordAllowed || locked || !activeStudy;
    }

    const sysBtn = doc.getElementById('openSystemEditorBtn');
    if (sysBtn) {
      sysBtn.classList.toggle('hidden', !wordAllowed || locked);
      sysBtn.disabled = locked || !activeStudy;
    }

    const pacsBtn = doc.getElementById('viewPacsImagesBtn');
    if (pacsBtn) {
      pacsBtn.classList.toggle('hidden', !pacsAllowed);
      if (!pacsAllowed) pacsBtn.disabled = true;
    }
  }

  function applyReceptionModeUI(doc, settingsInput) {
    if (!doc) return;
    const settings = settingsInput || (window.RIS && window.RIS.getCenterSettings ? window.RIS.getCenterSettings() : {});
    const cfg = getModeConfig(settings);
    renderLicenseAlertBanner(doc, settings);

    const allowedSet = new Set(cfg.modalities);
    const modalityInput = doc.getElementById('modality');

    // Update modality tiles visibility
    const tiles = Array.from(doc.querySelectorAll('[data-modality-pick]'));
    if (tiles.length) {
      tiles.forEach((btn) => {
        const mod = btn.getAttribute('data-modality-pick');
        const visible = allowedSet.has(mod);
        btn.classList.toggle('hidden', !visible);
      });
      const tileGrid = tiles[0].parentElement;
      if (tileGrid) {
        tileGrid.classList.remove('grid-cols-1', 'grid-cols-2', 'grid-cols-3', 'grid-cols-4', 'grid-cols-6');
        const count = cfg.modalities.length;
        tileGrid.classList.add(count === 1 ? 'grid-cols-1' : count <= 4 ? 'grid-cols-4' : 'grid-cols-3');
      }
      if (modalityInput && !allowedSet.has(modalityInput.value)) {
        const fallbackBtn = doc.querySelector(`[data-modality-pick="${cfg.defaultModality}"]`);
        if (fallbackBtn) fallbackBtn.click();
        else modalityInput.value = cfg.defaultModality;
      }
    }

    // Update worklist filter buttons visibility
    const filterBtns = Array.from(doc.querySelectorAll('[data-modality-filter]'));
    filterBtns.forEach((btn) => {
      const mod = btn.getAttribute('data-modality-filter');
      if (!mod) return; // Keep "الكل" visible unless single-modality
      btn.classList.toggle('hidden', !allowedSet.has(mod));
    });
    const filterGroup = filterBtns[0] && filterBtns[0].parentElement;
    if (filterGroup) {
      filterGroup.classList.toggle('hidden', cfg.modalities.length <= 1);
    }

    // Update reception field labels & placeholders
    const modPickerHeading = doc.getElementById('receptionModalityHeading');
    if (modPickerHeading) modPickerHeading.textContent = cfg.reception.modalityPickerLabel;

    const studyNameLabel = doc.querySelector('label[for="study_name"]');
    if (studyNameLabel) studyNameLabel.textContent = cfg.reception.studyNameLabel;
    const studyNameInput = doc.getElementById('study_name');
    if (studyNameInput) studyNameInput.placeholder = cfg.reception.studyNamePlaceholder;

    const notesLabel = doc.querySelector('label[for="technician_notes"]');
    if (notesLabel) notesLabel.textContent = cfg.reception.notesLabel;
    const notesInput = doc.getElementById('technician_notes');
    if (notesInput) notesInput.placeholder = cfg.reception.notesPlaceholder;

    // Mode badge in reception header if present
    const modeBadge = doc.getElementById('activeFacilityModeBadge');
    if (modeBadge) {
      modeBadge.textContent = cfg.badgeAr;
      modeBadge.classList.remove('hidden');
    }

    // Show/hide Physiotherapy Packages tab in Reception
    const physioTabBtn = doc.getElementById('receptionPhysioPackagesTabBtn');
    if (physioTabBtn) {
      const hasPhysio = Boolean(cfg.capabilities && cfg.capabilities.physioRehab);
      physioTabBtn.classList.toggle('hidden', !hasPhysio);
      if (!hasPhysio && physioTabBtn.getAttribute('aria-selected') === 'true') {
        const casesTabBtn = doc.getElementById('receptionCasesTabBtn');
        if (casesTabBtn) casesTabBtn.click();
      }
    }

    // Update Performing Provider field label & petty-cash/shift button visibility
    updatePerformingProviderFieldUI(doc, settings);
    const toggles = getEffectiveFeatureToggles(settings);
    const shiftBtn = doc.getElementById('openShiftZReportModalBtn');
    if (shiftBtn) {
      shiftBtn.classList.toggle('hidden', toggles.enable_petty_cash_shifts === false);
    }

    // Hide DICOM Worklist export links in modes without PACS (lab, clinic, physio)
    const pacsAllowed = isPacsAllowed(settings);
    Array.from(doc.querySelectorAll('a[href*="/api/dicom/worklist-export"]')).forEach((link) => {
      link.classList.toggle('hidden', !pacsAllowed);
    });
  }

  function renderAdminRenewalReminderBanner(doc, settings) {
    if (!doc || !doc.body) return;
    let banner = doc.getElementById('adminRenewalNoticeBanner');
    const isGrace = Boolean(settings && settings.license_in_grace_period);
    const isWarning = Boolean(settings && settings.license_renewal_warning);
    const isActive = settings && settings.license_active !== false;

    if (!isActive || (!isGrace && !isWarning)) {
      if (banner) banner.classList.add('hidden');
      return;
    }

    if (!banner) {
      banner = doc.createElement('div');
      banner.id = 'adminRenewalNoticeBanner';
      const header = doc.querySelector('header');
      if (header && header.parentNode) {
        header.parentNode.insertBefore(banner, header.nextSibling);
      } else {
        doc.body.insertBefore(banner, doc.body.firstChild);
      }
    }

    if (isGrace) {
      const graceLeft = Number(settings.license_grace_days_remaining) || 1;
      banner.className = 'no-print bg-amber-50 border-b border-amber-300 text-amber-950 px-4 py-2.5 text-xs font-semibold flex flex-wrap items-center justify-between gap-2';
      banner.innerHTML = `
        <span>تنبيه للإدارة فقط (فترة سماح للتجديد): انتهى اشتراك الترخيص ويعمل النظام الآن ضمن فترة السماح لمدة ${graceLeft} يوم متبقٍ. سيبقى أرشيف المرضى القدامى والتقارير متاحاً دائماً للقراءة حتى بعد انتهاء المهلة.</span>
        <a href="#licenseSystemCard" class="px-3 py-1 rounded-lg bg-amber-600 hover:bg-amber-700 text-white font-bold transition-colors shrink-0">إدخال مفتاح التجديد</a>
      `;
    } else {
      const daysLeft = Number(settings.license_days_remaining) || 0;
      const expLabel = escapeHtml(String(settings.license_expires_at || '').slice(0, 10));
      banner.className = 'no-print bg-sky-50 border-b border-sky-200 text-sky-900 px-4 py-2 text-xs font-medium flex flex-wrap items-center justify-between gap-2';
      banner.innerHTML = `
        <span>تذكير هادئ للإدارة: يتبقى ${daysLeft} يوم على موعد تجديد اشتراك MedCore${expLabel ? ` (${expLabel})` : ''}.</span>
        <a href="#licenseSystemCard" class="px-2.5 py-1 rounded-lg bg-sky-700 hover:bg-sky-800 text-white font-bold transition-colors shrink-0">مراجعة الترخيص</a>
      `;
    }
  }

  function applyAdminModeUI(doc, settingsInput) {
    if (!doc) return;
    const settings = settingsInput || (window.RIS && window.RIS.getCenterSettings ? window.RIS.getCenterSettings() : {});
    const cfg = getModeConfig(settings);
    const profile = MODE_OPERATIONAL_PROFILES[cfg.mode] || MODE_OPERATIONAL_PROFILES.radiology;
    renderLicenseAlertBanner(doc, settings);
    renderAdminRenewalReminderBanner(doc, settings);

    // Show/hide Orthanc PACS & DICOM Worklist card based on license capabilities
    const pacsSection = doc.getElementById('pacsAdminIntegrationSection');
    if (pacsSection) {
      pacsSection.classList.toggle('hidden', !cfg.capabilities.pacs);
    }

    const modeProfileSummaryEl = doc.getElementById('adminModeOperationalSummary');
    if (modeProfileSummaryEl) {
      modeProfileSummaryEl.textContent = `${cfg.labelAr} — ${profile.commissionsSummaryAr}`;
    }

    // Filter preset modality select options to match licensed modalities
    const presetModSelect = doc.getElementById('preset_modality');
    if (presetModSelect) {
      const allowedSet = new Set(cfg.modalities);
      Array.from(presetModSelect.options).forEach((opt) => {
        const show = allowedSet.has(opt.value);
        opt.hidden = !show;
        opt.disabled = !show;
      });
      if (!allowedSet.has(presetModSelect.value)) {
        presetModSelect.value = cfg.defaultModality;
      }
    }
  }

  const api = {
    MODE_DEFINITIONS,
    MODALITY_META,
    LAB_PRESET_PANELS,
    PERFORMING_PROVIDER_LABELS,
    MODE_OPERATIONAL_PROFILES,
    normalizeMode,
    getModeConfig,
    getReceiptLabels,
    getPerformingProviderLabel,
    getEffectiveFeatureToggles,
    isWordHelperAllowed,
    isPacsAllowed,
    updatePerformingProviderFieldUI,
    resolveStudyDepartment,
    evaluateLabFlag,
    buildLabReportHtml,
    buildClinicPrescriptionHtml,
    buildPhysioReportHtml,
    renderLicenseAlertBanner,
    applyDoctorModeUI,
    applyReceptionModeUI,
    applyAdminModeUI
  };

  window.RISFacilityMode = api;
  if (window.RIS && typeof window.RIS === 'object') {
    window.RIS.facilityMode = api;
  }
})();
