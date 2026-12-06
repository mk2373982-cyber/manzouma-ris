# Manzouma RIS — Zero-Download Microsoft Word Listener (`manzouma://`)

يتيح هذا المكوّن للطبيب كتابة التقرير الطبي مباشرة داخل **Microsoft Word** بضغطة زر واحدة (**Write Report / كتابة التقرير Word المباشر**) من شاشة الطبيب (`doctor.html`) سواء داخل الشبكة المحلية للمركز (`LAN 192.168.x.x`) أو عن بُعد (`Remote Teleradiology` عبر الإنترنت) دون الحاجة لتنزيل ملفات يدوياً أو إعادة رفعها.

## خطوات التثبيت على جهاز الطبيب (Windows — مرة واحدة فقط)

1. تأكد من تثبيت **Node.js 20+** و **Microsoft Word** على جهاز الطبيب.
2. انسخ مجلد `desktop-listener` إلى جهاز الطبيب في مسار ثابت (مثلاً `C:\ManzoumaRIS\desktop-listener`).
3. شغّل الملف **`install-protocol.bat`** (لا يتطلب صلاحيات مسؤول النظام Administrator لأنه يسجل البروتوكول تحت `HKCU\Software\Classes\manzouma`).
4. عند الضغط على زر **«كتابة التقرير (Word المباشر)»** في المتصفح أول مرة، وافق على رسالة المتصفح لفتح تطبيق `Node.js / Manzouma RIS Word Protocol`.

## آلية العمل (RadPlus-Style Zero-Download Workflow)

1. يقوم المتصفح بإصدار رمز مصادقة مؤقت ومقيّد بالحالة فقط (`wlt_...`) ويفتح الرابط الديناميكي:
   ```text
   manzouma://open?caseId=<ID>&server=<BASE_URL>&token=<AUTH_TOKEN>&templateId=<TPL_ID>
   ```
   حيث يتم أخذ `<BASE_URL>` تلقائياً من `window.location.origin`.
2. يقوم `listener.js` بتحميل ملف `.docx` المجهّز ببيانات المريض وهيدر المركز (`lib/word-letterhead.js`) والقالب الطبي المختار إلى مجلد مؤقت آمن في `Temp`، ثم يفتحه مباشرة في **Microsoft Word**.
3. أثناء الكتابة:
   - عند كل ضغطة حفظ **`Ctrl+S`** داخل Word: يلتقط `fs.watch` التعديل ويرفع الملف تلقائياً إلى السيرفر كمسودة (`Draft / in_progress`) ويحدّث شاشة الطبيب والاستقبال لحظياً عبر `SSE`.
   - عند **إغلاق ملف Word**: يسأل الطبيب ما إذا كان يريد **الاعتماد النهائي (`Final`)**؛ وعند الموافقة يُطبَّق التوقيع الإلكتروني ويُحوَّل التقرير على السيرفر إلى **PDF نهائي معتمد** (عبر LibreOffice أو المحرك الاحتياطي) ويُحذف الملف المؤقت من `Temp`.

## إلغاء التثبيت

شغّل الملف **`uninstall-protocol.bat`** لحذف تسجيل البروتوكول `manzouma://` من سجل Windows.
