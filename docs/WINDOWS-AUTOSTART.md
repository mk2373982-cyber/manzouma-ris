# MedCore — التشغيل التلقائي مع Windows (خدمة / مهمة مجدولة)

_آخر تحديث: 2026-12-10_

الهدف: يبدأ خادم MedCore مع Windows **بدون نافذة طرفية وبدون أن يسجّل أي موظف دخوله**، ولا يعمل منه أكثر من نسخة واحدة، ويستعيد نفسه بعد انهيار أو انقطاع كهرباء.

> **حالة التحقق:** كل ما هنا مُراجَع في الشيفرة ومُختبر آلياً من حيث المنطق المشترك (منع التشغيل المزدوج، القفل، إعادة المحاولة، السجلات، مسارات البيانات). **لم يُنفَّذ على جهاز Windows فعلي في هذه الجولة**: تسجيل الخدمة، سياسة إعادة التشغيل في SCM، التشغيل قبل تسجيل الدخول، وقواعد جدار الحماية. راجع §6 قبل الإصدار.

---

## 1. المساران المدعومان

| المسار | متى يُستخدم | ما يُنشأ |
|---|---|---|
| **خدمة Windows** (المثبّت) | النسخة المثبَّتة بـ `MK-MedCore-Server-Setup.exe` (`installer/medcore-setup.iss`) | خدمة `MedCoreService` — تشغيل تلقائي، `LocalSystem`، سياسة إعادة تشغيل 5/10/30 ثانية، وصف عربي/إنجليزي |
| **مهمة مجدولة** | النسخة المحمولة (مجلد بدون مثبّت) | مهمة `MedCoreServer` تعمل كـ SYSTEM عند بدء التشغيل مع إعادة محاولة تلقائية |

كلاهما يشغّل الخادم في الخلفية. لا تُثبّت الاثنين معاً على نفس الجهاز — يكفي مسار واحد.

---

## 2. مسار الخدمة (المثبّت)

المثبّت يقوم بالتالي بالترتيب:

1. `sc stop MedCoreService` إن كانت الخدمة موجودة (ترقية آمنة).
2. تجميع مضيف الخدمة بمُجمِّع .NET Framework الموجود في Windows:
   `csc.exe /target:exe /out:"{app}\MedCore-ServiceHost.exe" /r:System.ServiceProcess.dll MedCoreServiceHost.cs`
3. `sc create MedCoreService binPath= "{app}\MedCore-ServiceHost.exe" start= auto obj= LocalSystem`
4. `sc failure MedCoreService reset= 86400 actions= restart/5000/restart/10000/restart/30000` + `failureflag 1`
5. `sc start MedCoreService`
6. إضافة قاعدة جدار حماية **محلية فقط**:
   `profile=private,domain remoteip=LocalSubnet` (لا يوجد `public`).
7. عند إلغاء التثبيت: إيقاف الخدمة وحذفها وحذف قاعدة الجدار الناري، **مع الاحتفاظ ببيانات المرضى**.

### ماذا يفعل المضيف (`installer/MedCoreServiceHost.cs`)

* **Mutex عام** باسم `Global\MedCoreServiceHost`: لا يعمل مضيفان معاً، حتى لو حاول شخص تشغيل الخدمة مرتين.
* **خيط مشرف (supervisor)** يشغّل `MedCore-Server.exe` (أو `node server.js` للنسخ المصدرية) في مجلد التطبيق، ويستمع لخروجه.
* **إعادة تشغيل تلقائية** بتباعد تصاعدي: 5 ثوانٍ ← 10 ← 20 ← 40 ← 60 ثانية كحد أقصى، بلا حد للمحاولات، ويتوقف فقط عند إيقاف الخدمة.
* **بيئة التشغيل**: يضبط `MEDCORE_SERVICE_MODE=1` و`MEDCORE_RESTART_SUPERVISED=1` و`RIS_NO_AUTO_BROWSER=1` و`NODE_SKIP_PLATFORM_CHECK=1`، ويحترم `MEDCORE_PORT` إن ضُبط كمتغير نظام (وإلا فالافتراضي 3000). **لا يفرض** `MEDCORE_DATA_DIR` — مكان البيانات يُحدد من لوحة الإدارة أو من إعدادات التثبيت، حتى لا يُفقد مسار البيانات عند الترقية.
* **سجل تشخيصي**: `%PROGRAMDATA%\MedCore\logs\service-host.log` بصيغة `[YYYY-MM-DD HH:MM:SS] رسالة`، مع تدوير عند 5 ميجابايت (`service-host.log.1`). إذا تعذر الكتابة في ProgramData يعود إلى مجلد التطبيق.
* **C# 5 فقط**، بلا أي مكتبة خارجية، ليعمل على Windows 7 SP1 فأحدث بنفس ملف المصدر.

### التحكم

* من لوحة الإدارة ← «خدمة Windows»: بدء / إيقاف / إعادة تشغيل + الحالة ونوع التشغيل.
* من Windows: `services.msc` ← `MedCoreService`، أو `sc query MedCoreService`، أو `Get-Service MedCoreService`.
* إذا كان الخادم مشرفاً عليه من مضيف الخدمة (`MEDCORE_RESTART_SUPERVISED=1`)، فإن أمر «إعادة التشغيل» من اللوحة يخرج بالرمز 75 ليُعيد المشرف تشغيل الخادم فوراً؛ وأمر «الإيقاف» يوقف الخادم ويعيده المشرف أيضاً — لإيقاف دائم استخدم `sc stop MedCoreService` أو `services.msc`. على غير Windows تعيد هذه الأوامر 501.

---

## 3. مسار المهمة المجدولة (النسخة المحمولة)

يجب التشغيل **كمسؤول**:

```bat
installer\install-autostart.cmd
:: أو مع منفذ/مجلد مختلف
installer\install-autostart.cmd -Port 3000 -InstallDir "D:\MedCore"
```

أو مباشرة:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File installer\install-autostart.ps1 -Port 3000
```

ما تفعله:

* تبحث عن `MedCore-Server.exe` داخل المجلد، وإلا عن `node.exe` في PATH مع `server.js` (نسخة مصدرية).
* ترفض المجلد القابل للكتابة من المستخدمين العاديين (المهمة تعمل كـ SYSTEM): إما انقل البرنامج إلى مجلد للمسؤولين فقط، أو مرّر `-AllowNonAdminWritable` لقبول المخاطرة بعد فهمها.
* تكتب `medcore-autostart.cmd` في مجلد التثبيت يحمل `PORT` و`MEDCORE_SERVICE_MODE=1` و`RIS_NO_AUTO_BROWSER=1` و`NODE_SKIP_PLATFORM_CHECK=1`، وتشغّل المهمة هذا الملف — لذلك المنفذ المطلوب هو نفسه الذي يستمع عليه الخادم ويُفتح في الجدار الناري.
* تنشئ مهمة `MedCoreServer` بمشغّل `AtStartup`، وحساب `SYSTEM`، وأعلى الصلاحيات، وإعدادات:
  `AllowStartIfOnBatteries`, `DontStopIfGoingOnBatteries`, `StartWhenAvailable`, `RestartCount 999`, `RestartInterval 1 minute`, `ExecutionTimeLimit 0` (بلا حد), `MultipleInstances IgnoreNew`.
* تستبدل المهمة السابقة إن وُجدت (آمنة التكرار).
* تضيف قاعدة جدار حماية بالاسم `MedCore Medical System (TCP <port>)` بنطاقات `Private,Domain` وعنوان `LocalSubnet` فقط.
* تبدأ المهمة فوراً وتطبع مسار السجلات.

الإلغاء:

```bat
installer\uninstall-autostart.cmd
```

يحذف المهمة وقاعدة الجدار الناري التي أنشأها **وملف التشغيل `medcore-autostart.cmd`**، ولا يمس أي بيانات أو إعدادات.

---

## 4. منع التشغيل المزدوج (ثلاث طبقات)

1. **ملف قفل**: `logs/medcore-server.lock` بصيغة `{pid, port, host, started_at}`، يُكتب بصلاحية 0600 وبإعادة تسمية ذرّية. إذا كان PID حيّاً: تُطبع رسالة عربية، يُفتح المتصفح على النسخة القائمة، ويخرج الخادم الجديد بالرمز 0 (لا خطأ في خدمة Windows). إذا كان الملف قديماً/تالفاً يُستولى عليه ويُسجَّل `stale_takeover`.
2. **فحص المنفذ**: قبل الاستماع، يجرّب الخادم الاتصال بالمنفذ؛ إن كان مشغولاً بخادم MedCore حقيقي (يستجيب `/api/ping` بهوية MedCore) يتوقف برسالة واضحة بدل خطأ `EADDRINUSE` غامض.
3. **Mutex الخدمة** (مسار الخدمة) يمنع تشغيل مضيفي خدمة معاً.

---

## 5. السجلات والتحقق السريع

| الملف | المحتوى |
|---|---|
| `%PROGRAMDATA%\MedCore\logs\service-host.log` | بدء/إيقاف الخدمة، PID الخادم، أسباب إعادة التشغيل، أعطال التشغيل |
| `<مجلد البيانات>\logs\system.log` | أحداث الخادم التشغيلية (بدء، قفل، نقل بيانات، نسخ احتياطي) |
| `<مجلد البيانات>\logs\errors.log` | أخطاء التشغيل (بدون بيانات مرضى) |

فحص سريع على الخادم:

```powershell
Get-Service MedCoreService | Format-List Name,Status,StartType
Get-Content "$env:PROGRAMDATA\MedCore\logs\service-host.log" -Tail 20
Invoke-WebRequest http://localhost:3000/api/ping | Select-Object -Expand Content
sc.exe qc MedCoreService
```

`/api/ping` يجب أن يعيد `{"ok":true,"app":"MedCore",...}` بلا مصادقة (فحص اتصال فقط، ولا يقرأ قاعدة البيانات).

---

## 6. قائمة التحقق على جهاز Windows فعلي (مطلوبة قبل الإصدار)

هذه الخطوات **لم تُنفَّذ** في هذه الجولة ويجب تنفيذها على Windows 10 وWindows 11 (x64)، ويُفضّل Windows Server 2019:

1. تثبيت نظيف باستخدام `MK-MedCore-Server-Setup.exe` → الخدمة موجودة، `StartType=Automatic`، والحالة `Running`.
2. إعادة تشغيل Windows **بدون تسجيل دخول** → `/api/ping` يستجيب بعد دقيقة.
3. قتل عملية الخادم من Task Manager → تعود الخدمة خلال ≤ 60 ثانية، وسطر في `service-host.log`.
4. فصل الكهرباء أثناء العمل → بعد الإقلاع: الخادم يعمل، قاعدة البيانات تُفتح، ولا نسخة مكررة.
5. تشغيل `MedCore-ServiceHost.exe` يدوياً أثناء عمل الخدمة → يرفض بفضل الـ Mutex.
6. من جهاز آخر على نفس الشبكة: `http://<ip>:3000/` يفتح، و`connect.html` ينجح.
7. من خارج الشبكة (بيانات موبايل): المنفذ **غير قابل للوصول**.
8. `netsh advfirewall firewall show rule name=all | findstr MedCore` → النطاقات `Private, Domain` فقط و`RemoteIP: LocalSubnet`.
9. ترقية فوق تثبيت موجود → الخدمة تعمل، البيانات القديمة سليمة، والمسار لم يتغيّر.
10. إلغاء التثبيت → الخدمة وقاعدة الجدار تُحذف، وبيانات المرضى باقية.
11. إيقاف الخدمة أثناء نسخة احتياطية → لا تلف في قاعدة البيانات؛ النسخة التالية سليمة.
12. مسار البيانات على قرص ثانٍ (`D:\MK-MedCore-Data`) → يبقى بعد الترقية وبعد إعادة التشغيل.

---

## 7. قيود معروفة (موثّقة، غير مخفية)

* **إيقاف غير لطيف**: عند إيقاف الخدمة يُنهى الخادم بـ `Process.Kill()` بدون مصافحة إغلاق داخلية. قاعدة البيانات في وضع WAL فتبقى سليمة، لكن الطلبات الجارية تُقطع. مهمة لازمة قبل الإصدار: إشارة إيقاف لطيفة (ملف/مقبس تحكم محلي) ثم مهلة قبل الإنهاء.
* **Windows 7 SP1 / 8.1**: الكود مكتوب ليعمل (C# 5، Node 18، بلا APIs حديثة)، لكنه غير مُتحقَّق منه فعلياً. راجع [مصفوفة التوافق](legacy-windows-compatibility.md).
* **`ExecutionTimeLimit=0`** في المهمة المجدولة يحتاج PowerShell 5 (Windows 10+). على Windows 7 قد تحتاج `-ExecutionTimeLimit` بقيمة كبيرة بدلاً من الصفر.
* **جدار الحماية**: إذا كان المركز يستخدم برنامج جدار حماية من طرف ثالث (Kaspersky/ESET)، فقد يحتاج فتح المنفذ يدوياً له ومنحه نطاق الشبكة المحلية.
* **الوصول العام**: لا تضف قاعدة تسمح بمنفذ MedCore من `Any`، ولا تستخدم Port Forwarding. لا يوجد في MedCore أي دعم لـ TLS؛ الاتصال داخل الشبكة المحلية عبر HTTP كما كان، وأي وصول من خارج المركز عبر VPN فقط.

### إيقاف الخدمة بأمان (بدون قتل العملية)

عند إيقاف/إعادة تشغيل الخدمة أو إغلاق Windows:

1. يكتب مضيف الخدمة الملف `%PROGRAMDATA%\MedCore\logs\shutdown.request`.
2. يقرأه الخادم خلال أقل من ثانية، فيغلق HTTP وينهي جلسات SSE ويغلق SQLite (WAL checkpoint) ويحرّر ملف القفل ثم يخرج بالرمز 0.
3. إذا لم يخرج الخادم خلال المهلة (12 ثانية) يُنهيه المضيف forcibly، ثم ينتظر انتهاء خيط المراقبة قبل الخروج حتى لا يبدأ نسخة جديدة بعد توقف الخدمة.

سابقاً كان `Process.Kill()` يقتل العملية فوراً، وهو ما قد يفقد آخر عملية مكتوبة أثناء الـcheckpoint. هذا السلوك لم يُختبر مادياً على Windows بعد.
