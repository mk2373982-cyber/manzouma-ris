/* global module */
'use strict';

// Shared Arabic → English clinical vocabulary.
//
// Reception writes examination names in Arabic, while radiology reports and
// DICOM worklists must be in English. This module is intentionally dependency
// free and UMD-wrapped so the exact same dictionary is used by:
//   - Node: server PDF / Word letterheads and the DICOM worklist exporter
//   - Browser: doctor worklist, report preview and print layouts
//
// The translation is best-effort: unknown Arabic text is returned unchanged,
// and text that is already English passes through untouched.

(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.RISClinicalTerms = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const ARABIC_RE = /[\u0600-\u06ff]/;

  // Normalisation collapses spelling variants so "أشعة"/"اشعه" and
  // "مقطعية"/"مقطعيه" all match the same dictionary entry.
  function normalize(value) {
    return String(value ?? '')
      .replace(/[\u064b-\u065f\u0670\u0640]/g, '')
      .replace(/[أإآٱ]/g, 'ا')
      .replace(/ى/g, 'ي')
      .replace(/ؤ/g, 'و')
      .replace(/ئ/g, 'ي')
      .replace(/ة/g, 'ه')
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  }

  const PHRASES = new Map();
  const TERMS = new Map();
  const NOISE = new Set([
    'علي', 'في', 'من', 'عن', 'الي', 'طلب', 'فحص', 'صوره', 'صور'
  ]);
  const MAX_TERM_WORDS = 4;

  function addPhrase(arabic, english) {
    const key = normalize(arabic);
    if (!key) return;
    PHRASES.set(key, english);
    // Also accept the same phrase without the definite article (الـ).
    const stripped = key.split(' ')
      .map((word) => (word.startsWith('ال') && word.length > 3 ? word.slice(2) : word))
      .join(' ');
    if (stripped !== key) PHRASES.set(stripped, english);
  }

  function addTerm(arabic, english) {
    const key = normalize(arabic);
    if (!key) return;
    TERMS.set(key, english);
    if (key.startsWith('ال') && key.length > 3) TERMS.set(key.slice(2), english);
    if (!key.startsWith('و')) TERMS.set(`و${key}`, `& ${english}`);
  }

  // ── Whole-examination phrases (checked before word-by-word translation) ──
  [
    ['أشعة سينية على الصدر', 'Chest X-Ray'],
    ['أشعة سينية للصدر', 'Chest X-Ray'],
    ['أشعة على الصدر', 'Chest X-Ray'],
    ['إكس راي على الصدر', 'Chest X-Ray'],
    ['أشعة سينية على الصدر جانبي', 'Chest X-Ray Lateral'],
    ['أشعة سينية على الصدر بصورة جانبية', 'Chest X-Ray Lateral'],
    ['أشعة مقطعية على المخ', 'CT Brain'],
    ['أشعة مقطعية على الدماغ', 'CT Brain'],
    ['مقطعية على المخ', 'CT Brain'],
    ['أشعة مقطعية على المخ بدون صبغة', 'CT Brain Non-Contrast'],
    ['أشعة مقطعية على المخ بالصبغة', 'CT Brain with Contrast'],
    ['أشعة مقطعية على الصدر', 'CT Chest'],
    ['أشعة مقطعية على البطن والحوض', 'CT Abdomen & Pelvis'],
    ['أشعة مقطعية على البطن', 'CT Abdomen'],
    ['أشعة مقطعية على الحوض', 'CT Pelvis'],
    ['أشعة مقطعية على الجيوب الأنفية', 'CT Paranasal Sinuses'],
    ['أشعة مقطعية على الفقرات القطنية', 'CT Lumbar Spine'],
    ['أشعة مقطعية على الفقرات العنقية', 'CT Cervical Spine'],
    ['أشعة مقطعية على الكلى', 'CT Kidneys'],
    ['أشعة مقطعية على المسالك البولية', 'CT Urinary Tract'],
    ['مقطعية على المسالك البولية', 'CT Urinary Tract'],
    ['أشعة مقطعية على الرقبة', 'CT Neck'],
    ['أشعة مقطعية على الأذن', 'CT Temporal Bone'],
    ['أشعة مقطعية على الوجه', 'CT Facial Bones'],
    ['أشعة مقطعية على الفك', 'CT Mandible'],
    ['أشعة مقطعية على الكتف', 'CT Shoulder'],
    ['أشعة مقطعية على الركبة', 'CT Knee'],
    ['أشعة مقطعية على الأطراف', 'CT Extremities'],
    ['رنين مغناطيسي على المخ', 'MRI Brain'],
    ['رنين مغناطيسي على الدماغ', 'MRI Brain'],
    ['رنين على المخ', 'MRI Brain'],
    ['رنين مغناطيسي على المخ بالصبغة', 'MRI Brain with Contrast'],
    ['رنين مغناطيسي على الفقرات القطنية', 'MRI Lumbar Spine'],
    ['رنين مغناطيسي على الفقرات العنقية', 'MRI Cervical Spine'],
    ['رنين مغناطيسي على الفقرات الصدرية', 'MRI Thoracic Spine'],
    ['رنين مغناطيسي على الركبة', 'MRI Knee'],
    ['رنين مغناطيسي على الكتف', 'MRI Shoulder'],
    ['رنين مغناطيسي على الحوض', 'MRI Pelvis'],
    ['رنين مغناطيسي على البطن', 'MRI Abdomen'],
    ['رنين مغناطيسي على المفاصل', 'MRI Joints'],
    ['رنين مغناطيسي على الثدي', 'MRI Breast'],
    ['رنين مغناطيسي على البروستاتا', 'MRI Prostate'],
    ['رنين مغناطيسي على الشرايين', 'MR Angiography'],
    ['سونار على البطن والحوض', 'Abdominopelvic Ultrasound'],
    ['سونار على البطن', 'Abdominal Ultrasound'],
    ['أشعة تلفزيونية على البطن', 'Abdominal Ultrasound'],
    ['موجات فوق صوتية على البطن', 'Abdominal Ultrasound'],
    ['سونار على الحوض', 'Pelvic Ultrasound'],
    ['سونار على الكلى', 'Renal Ultrasound'],
    ['سونار على المسالك البولية', 'Urinary Tract Ultrasound'],
    ['سونار على الغدة الدرقية', 'Thyroid Ultrasound'],
    ['سونار على الثدي', 'Breast Ultrasound'],
    ['سونار على الخصية', 'Scrotal Ultrasound'],
    ['سونار على البروستاتا', 'Prostate Ultrasound'],
    ['سونار على المفاصل', 'Joint Ultrasound'],
    ['سونار على الرحم', 'Uterine Ultrasound'],
    ['دوبلر على الشرايين السباتية', 'Carotid Doppler'],
    ['دوبلر على أوردة الساقين', 'Venous Doppler Lower Limbs'],
    ['دوبلر على الشرايين', 'Arterial Doppler'],
    ['دوبلر على الأوردة', 'Venous Doppler'],
    ['دوبلر على القلب', 'Echocardiography'],
    ['أشعة سينية على الركبة', 'Knee X-Ray'],
    ['أشعة سينية على الكتف', 'Shoulder X-Ray'],
    ['أشعة سينية على الحوض', 'Pelvis X-Ray'],
    ['أشعة سينية على الفقرات القطنية', 'Lumbar Spine X-Ray'],
    ['أشعة سينية على الفقرات العنقية', 'Cervical Spine X-Ray'],
    ['أشعة سينية على اليد', 'Hand X-Ray'],
    ['أشعة سينية على الرسغ', 'Wrist X-Ray'],
    ['أشعة سينية على الكوع', 'Elbow X-Ray'],
    ['أشعة سينية على القدم', 'Foot X-Ray'],
    ['أشعة سينية على الكاحل', 'Ankle X-Ray'],
    ['أشعة سينية على الفك', 'Mandible X-Ray'],
    ['أشعة سينية على الجمجمة', 'Skull X-Ray'],
    ['أشعة سينية على الأنف', 'Nasal Bones X-Ray'],
    ['أشعة سينية على الجيوب الأنفية', 'Paranasal Sinuses X-Ray'],
    ['أشعة سينية على العمود الفقري', 'Spine X-Ray'],
    ['أشعة بانوراما على الأسنان', 'Panoramic Dental X-Ray'],
    ['بانوراما على الأسنان', 'Panoramic Dental X-Ray'],
    ['أشعة على الثدي', 'Mammography'],
    ['قياس كثافة العظام', 'DEXA Scan'],
    ['أشعة ملونة على الكلى', 'IVU'],
    ['حقنة وريدية', 'IVU'],
    ['بلع باريوم', 'Barium Swallow'],
    ['حقنة شرجية باريوم', 'Barium Enema'],
    ['أشعة مقطعية', 'CT Scan'],
    ['رنين مغناطيسي', 'MRI'],
    ['أشعة سينية', 'X-Ray']
  ].forEach(([arabic, english]) => addPhrase(arabic, english));

  // ── Building blocks used by the word-by-word fallback ────────────────────
  [
    ['أشعة مقطعية', 'CT'],
    ['مقطعية', 'CT'],
    ['سي تي', 'CT'],
    ['أشعة رنين مغناطيسي', 'MRI'],
    ['رنين مغناطيسي', 'MRI'],
    ['رنين', 'MRI'],
    ['إم آر آي', 'MRI'],
    ['أشعة سينية', 'X-Ray'],
    ['إكس راي', 'X-Ray'],
    ['أشعة', 'X-Ray'],
    ['سونار', 'Ultrasound'],
    ['موجات فوق صوتية', 'Ultrasound'],
    ['تلفزيونية', 'Ultrasound'],
    ['دوبلر', 'Doppler'],
    ['ماموجرام', 'Mammography'],
    ['بانوراما', 'Panoramic'],
    ['المخ', 'Brain'],
    ['مخ', 'Brain'],
    ['الدماغ', 'Brain'],
    ['دماغ', 'Brain'],
    ['الرأس', 'Head'],
    ['رأس', 'Head'],
    ['الرقبة', 'Neck'],
    ['رقبة', 'Neck'],
    ['الصدر', 'Chest'],
    ['صدر', 'Chest'],
    ['البطن', 'Abdomen'],
    ['بطن', 'Abdomen'],
    ['الحوض', 'Pelvis'],
    ['حوض', 'Pelvis'],
    ['الفقرات القطنية', 'Lumbar Spine'],
    ['فقرات قطنية', 'Lumbar Spine'],
    ['الفقرات العنقية', 'Cervical Spine'],
    ['الفقرات الصدرية', 'Thoracic Spine'],
    ['العمود الفقري', 'Spine'],
    ['الفقري', 'Spine'],
    ['الكتف', 'Shoulder'],
    ['الركبة', 'Knee'],
    ['الكاحل', 'Ankle'],
    ['القدم', 'Foot'],
    ['اليد', 'Hand'],
    ['الرسغ', 'Wrist'],
    ['الكوع', 'Elbow'],
    ['الفخذ', 'Femur'],
    ['الساق', 'Leg'],
    ['الذراع', 'Arm'],
    ['الأطراف', 'Extremities'],
    ['الجمجمة', 'Skull'],
    ['الوجه', 'Facial Bones'],
    ['الفك', 'Mandible'],
    ['الأنف', 'Nose'],
    ['الأذن', 'Ear'],
    ['العين', 'Orbit'],
    ['الجيوب الأنفية', 'Paranasal Sinuses'],
    ['الأسنان', 'Dental'],
    ['الكلى', 'Kidneys'],
    ['الكلية', 'Kidney'],
    ['المسالك البولية', 'Urinary Tract'],
    ['المثانة', 'Bladder'],
    ['البروستاتا', 'Prostate'],
    ['الرحم', 'Uterus'],
    ['المبايض', 'Ovaries'],
    ['الثدي', 'Breast'],
    ['الغدة الدرقية', 'Thyroid'],
    ['الغدة', 'Gland'],
    ['الكبد', 'Liver'],
    ['المرارة', 'Gallbladder'],
    ['البنكرياس', 'Pancreas'],
    ['الطحال', 'Spleen'],
    ['الأمعاء', 'Bowel'],
    ['القولون', 'Colon'],
    ['المعدة', 'Stomach'],
    ['المريء', 'Esophagus'],
    ['القلب', 'Heart'],
    ['الشرايين', 'Arteries'],
    ['الأوردة', 'Veins'],
    ['الأوعية الدموية', 'Blood Vessels'],
    ['الشرايين السباتية', 'Carotid Arteries'],
    ['الطرف السفلي', 'Lower Limb'],
    ['الطرف العلوي', 'Upper Limb'],
    ['بدون صبغة', 'Non-Contrast'],
    ['بالصبغة', 'with Contrast'],
    ['صبغة', 'Contrast'],
    ['جانبي', 'Lateral'],
    ['جانبية', 'Lateral'],
    ['أمامية خلفية', 'AP'],
    ['كامل', 'Whole'],
    ['العظام', 'Bones'],
    ['عظام', 'Bones'],
    ['الكسور', 'Fractures'],
    ['كسور', 'Fractures'],
    ['مع', 'with'],
    ['و', '&']
  ].forEach(([arabic, english]) => addTerm(arabic, english));

  const PHRASE_LIST = [...PHRASES.entries()].sort((a, b) => b[0].length - a[0].length);

  function isNoiseOnly(text) {
    const tokens = String(text || '').split(' ').filter(Boolean);
    return tokens.every((token) => NOISE.has(token));
  }

  function dedupe(values) {
    return values.filter((value, index) => value && value !== values[index - 1]);
  }

  function toEnglishExamName(value) {
    const original = String(value ?? '').trim();
    if (!original) return '';
    if (!ARABIC_RE.test(original)) return original;

    // "CT Brain / أشعة مقطعية على المخ" → keep the English half.
    if (original.includes('/')) {
      const englishPart = original.split('/')
        .map((part) => part.trim())
        .find((part) => part && !ARABIC_RE.test(part) && /[A-Za-z]/.test(part));
      if (englishPart) return englishPart;
    }

    const normalized = normalize(original);
    if (!normalized) return original;

    const exact = PHRASES.get(normalized);
    if (exact) return exact;

    for (const [phrase, english] of PHRASE_LIST) {
      const index = normalized.indexOf(phrase);
      if (index === -1) continue;
      const remainder = `${normalized.slice(0, index)} ${normalized.slice(index + phrase.length)}`.trim();
      if (isNoiseOnly(remainder)) return english;
    }

    const tokens = normalized.split(' ');
    const output = [];
    let covered = 0;

    for (let index = 0; index < tokens.length;) {
      let matched = false;
      const maxSize = Math.min(MAX_TERM_WORDS, tokens.length - index);
      for (let size = maxSize; size >= 1; size -= 1) {
        const phrase = tokens.slice(index, index + size).join(' ');
        if (!TERMS.has(phrase)) continue;
        const english = TERMS.get(phrase);
        if (english) output.push(english);
        covered += phrase.length;
        index += size;
        matched = true;
        break;
      }
      if (!matched) index += 1;
    }

    if (!output.length || covered / normalized.length < 0.5) return original;
    return dedupe(output).join(' ');
  }

  function genderToEnglish(value) {
    const original = String(value ?? '').trim();
    if (!original) return '';
    const key = normalize(original);
    if (['ذكر', 'رجل', 'male', 'm'].includes(key)) return 'Male';
    if (['انثي', 'انثه', 'امراه', 'female', 'f'].includes(key)) return 'Female';
    return original;
  }

  function studyNameToEnglish(study) {
    if (!study) return '';
    const manual = String(study.study_name_en || '').trim();
    if (manual) return manual;
    return toEnglishExamName(study.study_name || '');
  }

  return {
    containsArabic: (value) => ARABIC_RE.test(String(value ?? '')),
    genderToEnglish,
    normalizeArabic: normalize,
    studyNameToEnglish,
    toEnglishExamName
  };
});
