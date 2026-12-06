/* global module */
(function () {
  'use strict';

  function normalizeGender(rawGender) {
    const val = String(rawGender || '').trim().toLowerCase();
    if (!val) return 'unknown';
    if (val === 'male' || val === 'm' || val === 'ذكر') return 'male';
    if (val === 'female' || val === 'f' || val === 'أنثى' || val === 'انثى') return 'female';
    return 'unknown';
  }

  const FEMALE_ANATOMY_PATTERNS = [
    { label: 'Uterus', regex: /\buter(?:us|ine)\b/i },
    { label: 'Endometrium', regex: /\bendometri(?:um|al)\b/i },
    { label: 'Myometrium', regex: /\bmyometri(?:um|al)\b/i },
    { label: 'Ovaries', regex: /\bovar(?:y|ies|ian)\b/i },
    { label: 'Fallopian tubes', regex: /\bfallopian\b/i },
    { label: 'Uterine Cervix', regex: /\b(?:uterine\s+cervix|cervix\s+uteri|nabothian)\b/i },
    { label: 'Adnexa', regex: /\badnex(?:a|al)\b/i },
    { label: 'Vagina', regex: /\bvagin(?:a|al)\b/i },
    { label: 'Pouch of Douglas', regex: /\bpouch\s+of\s+douglas\b/i },
    { label: 'Intrauterine gestation', regex: /\bintrauterine\s+(?:gestation|pregnancy)\b/i },
    { label: 'الرحم', regex: /(?:^|[^\u0621-\u064A])(?:الرحم|بطانة\s+الرحم|عنق\s+الرحم)(?=$|[^\u0621-\u064A])/ },
    { label: 'المبيضين', regex: /(?:^|[^\u0621-\u064A])(?:المبيض|المبيضين|مبيض)(?=$|[^\u0621-\u064A])/ },
    { label: 'قناة فالوب / المهبل', regex: /(?:^|[^\u0621-\u064A])(?:قناة\s+فالوب|المهبل)(?=$|[^\u0621-\u064A])/ }
  ];

  const MALE_ANATOMY_PATTERNS = [
    { label: 'Prostate', regex: /\bprostat(?:e|ic)\b/i },
    { label: 'Seminal vesicles', regex: /\bseminal\s+vesicles?\b/i },
    { label: 'Testes', regex: /\btest(?:is|es|icular|icle|icles)\b/i },
    { label: 'Epididymis', regex: /\bepididym(?:is|al)\b/i },
    { label: 'Scrotum', regex: /\bscrot(?:um|al)\b/i },
    { label: 'Spermatic cord', regex: /\bspermatic\s+cord\b/i },
    { label: 'Penile structures', regex: /\b(?:penis|penile|corpora\s+cavernosa|tunica\s+vaginalis)\b/i },
    { label: 'البروستاتا', regex: /(?:^|[^\u0621-\u064A])(?:البروستاتا|بروستاتا|الحويصلات\s+المنوية)(?=$|[^\u0621-\u064A])/ },
    { label: 'الخصيتين / كيس الصفن', regex: /(?:^|[^\u0621-\u064A])(?:الخصية|الخصيتين|البربخ|كيس\s+الصفن|الحبل\s+المنوي)(?=$|[^\u0621-\u064A])/ }
  ];

  const CONCLUSION_HEADING_RE = /(?:^|\n)\s*(?:IMPRESSION|CONCLUSIONS?|OPINION|SUMMARY|DIAGNOSIS|الخلاصة|الاستنتاج|الرأي\s+الطبي|التشخيص)\s*[:\-–—]?\s*([\s\S]*)$/i;

  function evaluateReport(options) {
    const opts = options || {};
    const rawText = String(opts.reportText || '')
      .replace(/\r\n/g, '\n')
      .replace(/Signed\s+by\s*:.*$/im, '')
      .trim();
    const gender = normalizeGender(opts.patientGender);
    const issues = [];

    if (rawText.replace(/\s+/g, '').length < 5) {
      issues.push({
        code: 'EMPTY_REPORT',
        severity: 'blocking',
        blocking: true,
        title: 'التقرير فارغ',
        message: 'لا يوجد محتوى سريري كافٍ داخل مستند الوورد لاعتماد التقرير النهائي (Final).'
      });
      return {
        passed: false,
        canOverride: false,
        gender,
        issues
      };
    }

    if (gender === 'male') {
      const matchedFemale = FEMALE_ANATOMY_PATTERNS
        .filter((item) => item.regex.test(rawText))
        .map((item) => item.label);
      if (matchedFemale.length > 0) {
        issues.push({
          code: 'GENDER_MISMATCH_MALE',
          severity: 'critical',
          blocking: false,
          matchedTerms: matchedFemale,
          title: 'تناقض جنس المريض (Male)',
          message: `المريض مسجل كـ (ذكر / Male) بينما يحتوي التقرير على مصطلحات تشريحية أنثوية: (${matchedFemale.join('، ')}). يرجى مراجعة القالب أو بيانات التقرير.`
        });
      }
    } else if (gender === 'female') {
      const matchedMale = MALE_ANATOMY_PATTERNS
        .filter((item) => item.regex.test(rawText))
        .map((item) => item.label);
      if (matchedMale.length > 0) {
        issues.push({
          code: 'GENDER_MISMATCH_FEMALE',
          severity: 'critical',
          blocking: false,
          matchedTerms: matchedMale,
          title: 'تناقض جنس المريضة (Female)',
          message: `المريضة مسجلة كـ (أنثى / Female) بينما يحتوي التقرير على مصطلحات تشريحية ذكورية: (${matchedMale.join('، ')}). يرجى مراجعة القالب أو بيانات التقرير.`
        });
      }
    }

    const conclusionMatch = CONCLUSION_HEADING_RE.exec(rawText);
    if (!conclusionMatch) {
      issues.push({
        code: 'MISSING_CONCLUSION',
        severity: 'warning',
        blocking: false,
        title: 'غياب خانة الـ Conclusion / Impression',
        message: 'لم يتم العثور على قسم الخلاصة (Conclusion / Impression / Opinion / الخلاصة) في التقرير.'
      });
    } else {
      const conclusionBody = String(conclusionMatch[1] || '')
        .replace(/^[\s:\-–—.•*]+/, '')
        .trim();
      if (conclusionBody.length < 3) {
        issues.push({
          code: 'EMPTY_CONCLUSION',
          severity: 'warning',
          blocking: false,
          title: 'خانة الـ Conclusion / Impression فارغة',
          message: 'عنوان الاستنتاج (Conclusion / Impression) موجود ولكن لا يتبعه تشخيص أو رأي ختامي.'
        });
      }
    }

    const hasBlocking = issues.some((i) => i.blocking);
    return {
      passed: issues.length === 0,
      canOverride: !hasBlocking,
      gender,
      issues
    };
  }

  const api = {
    normalizeGender,
    evaluateReport
  };

  globalThis.ManzoumaClinicalGuard = api;
  if (typeof module === 'object' && module && module.exports) {
    module.exports = api;
  }
})();
