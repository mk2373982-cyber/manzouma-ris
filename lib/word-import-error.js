'use strict';
// Only these fixed, non-clinical messages may be shown for parser failures.
const messages = {
  WORD_INVALID_ARCHIVE: 'تعذر قراءة ملف Word. احفظه من Word بصيغة Word Document (.docx) بدون كلمة مرور، ثم أعد رفعه.',
  WORD_SIZE_LIMIT: 'حجم ملف Word يجب ألا يزيد عن 10 ميجابايت.',
  WORD_UNSAFE_ARCHIVE: 'يحتوي ملف Word على مكونات مضمّنة غير مدعومة أو يتجاوز حدود الأمان. احفظ نسخة DOCX بدون ماكرو أو كائنات مضمّنة، مع الاحتفاظ بالأصل.',
  WORD_BODY_IMAGES: 'يحتوي نص تقرير Word على صور أو أشكال لا يمكن استيرادها بأمان. احتفظ بالملف الأصلي؛ ارفع الصور كمرفقات منفصلة وانقل نص التقرير إلى نسخة DOCX أخرى.',
  WORD_BODY_FIELDS: 'يحتوي نص تقرير Word على حقول آلية غير مدعومة. احتفظ بالأصل وأنشئ نسخة تحوّل الحقول إلى نص ثابت قبل رفعها، ثم راجع النص.',
  WORD_BODY_EQUATIONS: 'يحتوي نص تقرير Word على معادلات أو رموز خاصة لا يدعمها الاستيراد. لم يتم تغيير المسودة؛ احتفظ بالأصل وراجع هذه العناصر قبل الاستيراد.',
  WORD_EXTERNAL_LINKS: 'يحتوي ملف Word على روابط خارجية أو صور مرتبطة بملفات أخرى. احتفظ بالأصل واحفظ نسخة مستقلة بدون روابط خارجية قبل رفعها.',
  WORD_EMPTY_REPORT: 'لم يُعثر على نص تقرير داخل متن ملف Word. النص الموجود في الترويسة أو التذييل أو مربعات النص وحدها لا يُستورد؛ ضع نص التقرير في متن المستند.'
};
class WordImportError extends Error {
  constructor(code) {
    super(messages[code] || messages.WORD_INVALID_ARCHIVE);
    this.name = 'WordImportError';
    this.code = Object.hasOwn(messages, code) ? code : 'WORD_INVALID_ARCHIVE';
    this.status = 400;
  }
}
module.exports = { WordImportError };
