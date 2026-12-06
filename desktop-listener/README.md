# Manzouma RIS — Silent Zero-Download Word Listener & Smart Office.js Add-in

يتيح هذا المكوّن للطبيب كتابة واعتماد التقرير الطبي مباشرة داخل **Microsoft Word** بضغطة زر واحدة (**Write Report / كتابة التقرير Word المباشر**) من شاشة الطبيب (`doctor.html`) سواء داخل الشبكة المحلية للمركز (`LAN 192.168.x.x`) أو عن بُعد (`Remote Teleradiology`)، مع تشغيل صامت بالكامل بدون نافذة CMD سوداء وشريط جانبي ذكي داخل الوورد (**Smart Word Add-in**).

## 1. تثبيت التشغيل الصامت لبروتوكول `manzouma://` (Windows — مرة واحدة)

1. تأكد من تثبيت **Node.js 20+** و **Microsoft Word** على جهاز الطبيب.
2. انسخ مجلد `desktop-listener` إلى جهاز الطبيب في مسار ثابت (مثلاً `C:\ManzoumaRIS\desktop-listener`).
3. شغّل **`install-protocol.bat`**:
   - يقوم بربط البروتوكول `manzouma://` عبر `wscript.exe //B //Nologo` مع الملف **`launch-silent.vbs`** لتشغيل `node.exe listener.js` في الخلفية بصمت تام (`WshShell.Run ..., 0, False`) دون ظهور أي نافذة CMD سوداء.

## 2. تثبيت الشريط الجانبي الذكي داخل Word (`install-addin.bat`)

شغّل **`install-addin.bat`** (أو مرر عنوان السيرفر على الشبكة المحلية مثل `install-addin.bat http://192.168.1.50:3000`):
- يقوم بتجهيز ملف `manifest.xml` وتسجيل الإضافة في Windows Registry (`HKCU\Software\Microsoft\Office\16.0\WEF`).
- عند فتح أي ملف تقرير `.docx` مُولّد من السيرفر، يقرأ الشريط الجانبي تلقائياً خصائص المستند المدمجة (`studyId`, `launchToken`, `serverUrl`) ويعرض:
  - **بطاقة الحالة وأزرار التحكم:** بيانات المريض والفحص + أزرار **`Draft`**، **`Partial`**، **`Final`** وزر **`Print`** مع تحديث لحظي لحالة التقرير عبر SSE.
  - **القوالب المقسمة:** **قوالبي الخاصة** و **قوالب المركز** حسب الجهاز (`CT`, `MRI`, `US`, `X-Ray`) + حفظ النص المحدد في الوورد كقالب جديد بضغطة واحدة.
  - **الاختصارات الطبية السريعة (`#nl`, `#nk`, `#nbrain`, ...):** إدراج فوري في موضع المؤشر عبر `Word.run`.
  - **الإملاء الصوتي المدمج (Voice-to-Text):** باللغتين الإنجليزية الطبية والعربية عبر Web Speech API.
  - **مدقق الجودة الذكي قبل الاعتماد (Smart Clinical Guard):** ينبه الطبيب قبل `Final` عند تناقض جنس المريض مع المصطلحات التشريحية أو خلو خانة `Conclusion / Impression`.
  - **التقارير السابقة (Prior Reports):** عرض ملخص وتقارير المريض السابقة مع زر نسخ سريع وإدراج المقارنة.

## إلغاء التثبيت

- شغّل **`uninstall-protocol.bat`** لإزالة البروتوكول `manzouma://`.
- شغّل **`uninstall-addin.bat`** لإزالة تسجيل إضافة Word من سجل Windows.
