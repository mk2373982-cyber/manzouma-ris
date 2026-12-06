# Manzouma RIS — Silent Zero-Download Word Listener & Hybrid Docked Companion

يتيح هذا المكوّن للطبيب كتابة واعتماد التقرير الطبي مباشرة داخل **Microsoft Word 2016 / 2019 / 2021 / 365** بضغطة زر واحدة (**الفتح في الوورد**) من شاشة الطبيب (`doctor.html`) سواء داخل الشبكة المحلية للمركز (`LAN 192.168.x.x`) أو عن بُعد، مع تشغيل صامت بدون نافذة CMD سوداء، وبوضع **هجين (Hybrid Mode)** يعمل فوراً على نسخ **Word 2016** التقليدية دون أي شهادات SSL أو تعقيدات تثبيت إضافات Office.

## 0. حزمة التثبيت المستقلة للعملاء بدون Node.js (`Zero-Code Windows Installer`)

لشحن برنامج تثبيت جاهز بنقرة مزدوجة (`Next -> Install -> Finish`) لأجهزة الأطباء دون الحاجة لتثبيت Node.js أو كتابة أي أوامر:

1. **بناء الملف التنفيذي المجمّع (`Manzouma-Word-Helper.exe`):**
   ```bash
   cd desktop-listener
   npm install
   npm run build:word-helper
   ```
   ينتج في `desktop-listener/dist/Manzouma-Word-Helper.exe` (Windows x64 شامل محرك التشغيل و`listener.js` و`com-bridge.js`) مع حفظ كافة الملفات المؤقتة والسجلات تلقائياً داخل `%LOCALAPPDATA%\ManzoumaWordHelper` (`sessions/` و`logs/word-helper.log`) ليعمل بصلاحيات المستخدم العادي دون تعارض مع `C:\Program Files\`.

2. **بناء مثبّت الويندوز القياسي (`Manzouma-Word-Setup.exe`) عبر Inno Setup 6 المجاني:**
   ```bash
   iscc desktop-listener/installer/setup.iss
   ```
   ينتج الملف `desktop-listener/dist/Manzouma-Word-Setup.exe` الذي يقوم تلقائياً بـ:
   - تثبيت البرنامج في `C:\Program Files\Manzouma Word Helper\`.
   - تسجيل بروتوكول الويندوز `manzouma://` في الـ Registry تلقائياً.
   - إضافة البرنامج إلى بدء التشغيل التلقائي (`Windows Startup`) ليعمل في صمت تام (Hidden / System Tray) بدون أي نافذة موجه أوامر (`CMD`).
   - توفير إلغاء تثبيت رسمي (`Uninstall`) من لوحة تحكم الويندوز وقائمة ابدأ.

## 1. وضع التطوير (تشغيل مباشر عبر Node.js)

1. تأكد من تثبيت **Node.js 20+** و **Microsoft Word (2016 أو أحدث)** على جهاز الطبيب.
2. انسخ مجلد `desktop-listener` إلى جهاز الطبيب في مسار ثابت (مثلاً `C:\ManzoumaRIS\desktop-listener`).
3. شغّل **`install-protocol.bat`** فقط:
   - يربط البروتوكول `manzouma://` عبر `wscript.exe //B //Nologo` مع **`launch-silent.vbs`** لتشغيل `node.exe listener.js` في الخلفية بصمت تام.
   - بمجرد ضغط الطبيب على زر كتابة التقرير في المتصفح يقوم `listener.js` تلقائياً بـ:
     1. تشغيل جسر اتصال محلي خفيف (**Local COM Bridge**) على `http://127.0.0.1:54321` يتخاطب مباشرة مع كائن Word النشط (`Word.Application` COM Object).
     2. فتح ملف التقرير `.docx` في Microsoft Word وتحجيم نافذة الوورد تلقائياً عبر Win32 API (`MoveWindow`) لملء يمين الشاشة.
     3. فتح **النافذة المرافقة الذكية (Docked Companion Window)** بدون إطار (`--app`) بعرض ثابت `350px` وارتفاع الشاشة الكامل على اليسار ملاصقة للوورد.
     4. إغلاق النافذة المرافقة وإيقاف الجسر المحلي تلقائياً فور إغلاق الطبيب لملف الوورد يدوياً أو ضغط زر الاعتماد النهائي **`Final`**.

## 2. إمكانيات الشريط الذكي في الوضع الهجين (`Companion COM Bridge` + `Office.js`)

تعمل الواجهة الجانبية (`public/word-addin/`) تلقائياً عبر الجسر المحلي `127.0.0.1:54321` عند فتحها كنافذة مرافقة (`bridgePort`)، أو عبر `Word.run` عند تشغيلها داخل `Office.js`:
- **`POST /insert-text`:** إدراج القوالب، الاختصارات السريعة (`#nl`, `#nk`, `#nbrain`)، الإملاء الصوتي الطبي (Voice-to-Text)، ومقارنة التقارير السابقة مباشرة عند موضع المؤشر داخل الوورد (`$word.Selection.TypeText(...)`).
- **`GET /document-text`:** قراءة نص المستند المفتوح والنص المظلل لحظياً لتشغيل **مدقق الجودة الذكي (Smart Clinical Guard)** وحفظ النص المحدد كقالب جديد بضغطة واحدة.
- **`POST /save-and-close`:** حفظ المستند برمجياً (`$doc.Save()`) لمرحلتي **`Draft`** و **`Partial`** مع إبقاء الوورد مفتوحاً، أو حفظ وإغلاق المستند (`$doc.Close()`) ورفعه واعتماده في مرحلة **`Final`** متبوعاً بإغلاق النافذة المرافقة تلقائياً.

## 3. (اختياري لنسخ Microsoft 365 الحديثة) تثبيت إضافة `Office.js` داخل الوورد

إذا رغب المركز باستخدام الشريط داخل تبويب إضافات Office 365 بدلاً من النافذة المرافقة، يمكن تشغيل **`install-addin.bat`**.

## إلغاء التثبيت

- شغّل **`uninstall-protocol.bat`** لإزالة البروتوكول `manzouma://`.
- شغّل **`uninstall-addin.bat`** لإزالة تسجيل إضافة Word الاختيارية من سجل Windows.
