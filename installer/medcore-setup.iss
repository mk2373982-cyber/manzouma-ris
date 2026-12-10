; ============================================================================
; MedCore Commercial Windows Installer (Inno Setup 6+)
; Powered by MK — Closed-Source Medical Facility Management System
;
; Produces: dist\installer\MK-MedCore-Server-Setup.exe
;
; This is the CENTRAL SERVER installer for a clinic LAN: one machine runs the
; server, every other machine uses MK-MedCore-Client-Setup.exe.
;
; Automates:
;   1. Closed binary deployment to C:\Program Files\MedCore (zero source / vendor-portal,
;      the bundled Node.js runtime means no Node.js installation is required)
;   2. Writable data, SQLite WAL DB, logs & backups in C:\ProgramData\MedCore
;   3. Silent Windows Service registration (MedCoreService) + Auto-Recovery on failure
;      so the server starts with Windows before anybody logs in
;   4. Loopback-only HTTP by default; no direct LAN firewall opening. Remote
;      clients require an administrator-configured local TLS reverse proxy.
;   5. Desktop & Start Menu shortcuts: open MedCore, server/network administration
;      page (admin.html → الخادم والنظام) and the connection tester (connect.html)
;   6. Clean Uninstaller removing service & legacy firewall rule while preserving medical data
; ============================================================================

#define MyAppName "MedCore"
#define MyAppPublisher "MK Medical Software"
#define MyAppVersion "1.0.0"
#define MyAppURL "http://localhost:3000/"
#define MyServiceName "MedCoreService"
#define MyAppPort "3000"

[Setup]
AppId={{8F6C2D41-7C9B-4E91-9A25-4D6564436F72}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppVerName={#MyAppName} {#MyAppVersion} (Powered by MK)
AppPublisher={#MyAppPublisher}
DefaultDirName={autopf}\{#MyAppName}
DefaultGroupName={#MyAppName}
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
PrivilegesRequired=admin
; Node 24 package floor: Windows 10 x64 and later. Windows 7/8.1 are no longer supported.
MinVersion=10.0
OutputDir=..\dist\installer
OutputBaseFilename=MK-MedCore-Server-Setup
Compression=lzma2/ultra64
SolidCompression=yes
WizardStyle=modern
UninstallDisplayName={#MyAppName} — Powered by MK

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Dirs]
; The server is a LocalSystem service and serves files through HTTP. Local
; interactive users must not read or modify protected files directly.
Name: "{commonappdata}\MedCore"; Permissions: admins-full system-full
Name: "{commonappdata}\MedCore\data"; Permissions: admins-full system-full
Name: "{commonappdata}\MedCore\uploads"; Permissions: admins-full system-full
Name: "{commonappdata}\MedCore\branding"; Permissions: admins-full system-full
Name: "{commonappdata}\MedCore\backups"; Permissions: admins-full system-full
Name: "{commonappdata}\MedCore\logs"; Permissions: admins-full system-full

[Files]
Source: "..\dist\medcore-release\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "MedCoreServiceHost.cs"; DestDir: "{app}"; Flags: ignoreversion
Source: "Open-MedCore.vbs"; DestDir: "{app}"; Flags: ignoreversion
Source: "install-autostart.ps1"; DestDir: "{app}"; Flags: ignoreversion
Source: "install-autostart.cmd"; DestDir: "{app}"; Flags: ignoreversion
Source: "uninstall-autostart.ps1"; DestDir: "{app}"; Flags: ignoreversion
Source: "uninstall-autostart.cmd"; DestDir: "{app}"; Flags: ignoreversion
; Also installed beside the portable/autostart scripts so that setup path can
; enforce the same ACL policy. The dontcopy entry is the temporary pre-copy
; copy used above during CurStepChanged(ssInstall).
Source: "secure-data-acls.ps1"; DestDir: "{app}"; Flags: ignoreversion
Source: "secure-data-acls.ps1"; Flags: dontcopy

[Icons]
; Client workstations only need the browser; these shortcuts run on the server
; itself and are health-gated by Open-MedCore.vbs (it starts the service if
; needed, waits for the server to answer, then opens the page).
Name: "{commondesktop}\{#MyAppName}"; Filename: "{sys}\wscript.exe"; Parameters: """{app}\Open-MedCore.vbs"""; WorkingDir: "{app}"; Comment: "فتح منظومة MedCore لإدارة المنشآت الطبية (Powered by MK)"
Name: "{group}\{#MyAppName}"; Filename: "{sys}\wscript.exe"; Parameters: """{app}\Open-MedCore.vbs"""; WorkingDir: "{app}"; Comment: "فتح منظومة MedCore"
Name: "{group}\إعداد الخادم والشبكة"; Filename: "{sys}\wscript.exe"; Parameters: """{app}\Open-MedCore.vbs"" admin.html#system"; WorkingDir: "{app}"; Comment: "إعداد الخادم: العنوان والمنفذ والجلسات ومكان البيانات والنسخ الاحتياطي"
Name: "{group}\فحص اتصال الأجهزة بالشبكة"; Filename: "{sys}\wscript.exe"; Parameters: """{app}\Open-MedCore.vbs"" connect.html"; WorkingDir: "{app}"; Comment: "اختبار وصول محطات العمل إلى هذا الخادم عبر الشبكة المحلية"
Name: "{group}\إلغاء تثبيت {#MyAppName}"; Filename: "{uninstallexe}"

[Run]
; 1. Stop existing service gracefully during upgrades
Filename: "{sys}\sc.exe"; Parameters: "stop {#MyServiceName}"; Flags: runhidden waituntilterminated; StatusMsg: "Preparing MedCore service..."

; 2. Compile lightweight Windows Service host using Windows built-in .NET Framework compiler
Filename: "{win}\Microsoft.NET\Framework64\v4.0.30319\csc.exe"; Parameters: "/nologo /target:exe /out:""{app}\MedCore-ServiceHost.exe"" /r:System.ServiceProcess.dll ""{app}\MedCoreServiceHost.cs"""; Flags: runhidden waituntilterminated; StatusMsg: "Building MedCore Windows Service host..."

; 3. Register MedCore as an automatic silent Windows Service with Auto-Recovery on crash/power loss
Filename: "{sys}\sc.exe"; Parameters: "create {#MyServiceName} binPath= ""\""{app}\MedCore-ServiceHost.exe\"""" DisplayName= ""MedCore Medical System Server"" start= auto obj= LocalSystem"; Flags: runhidden waituntilterminated; StatusMsg: "Registering MedCore Windows Service..."
Filename: "{sys}\sc.exe"; Parameters: "description {#MyServiceName} ""MedCore Local Medical System Server (Powered by MK) — Runs automatically in background"""; Flags: runhidden waituntilterminated
Filename: "{sys}\sc.exe"; Parameters: "failure {#MyServiceName} reset= 86400 actions= restart/5000/restart/10000/restart/30000"; Flags: runhidden waituntilterminated; StatusMsg: "Configuring Auto-Recovery policy..."
Filename: "{sys}\sc.exe"; Parameters: "failureflag {#MyServiceName} 1"; Flags: runhidden waituntilterminated

; 4. Remove the direct-HTTP firewall rule created by older installers. MedCore
;    now binds to loopback; only a separately configured HTTPS proxy may be exposed.
Filename: "{sys}\netsh.exe"; Parameters: "advfirewall firewall delete rule name=""MedCore Medical System (TCP {#MyAppPort})"""; Flags: runhidden waituntilterminated

; 5. Start MedCoreService immediately and offer to launch MedCore in browser
Filename: "{sys}\sc.exe"; Parameters: "start {#MyServiceName}"; Flags: runhidden waituntilterminated; StatusMsg: "Starting MedCore server..."
Filename: "{sys}\wscript.exe"; Parameters: """{app}\Open-MedCore.vbs"""; Description: "تشغيل وفتح منظومة MedCore في المتصفح الآن"; Flags: postinstall nowait skipifsilent

[UninstallRun]
Filename: "{sys}\sc.exe"; Parameters: "stop {#MyServiceName}"; Flags: runhidden waituntilterminated; RunOnceId: "StopMedCoreService"
Filename: "{sys}\sc.exe"; Parameters: "delete {#MyServiceName}"; Flags: runhidden waituntilterminated; RunOnceId: "DeleteMedCoreService"
Filename: "{sys}\netsh.exe"; Parameters: "advfirewall firewall delete rule name=""MedCore Medical System (TCP {#MyAppPort})"""; Flags: runhidden waituntilterminated; RunOnceId: "RemoveMedCoreFirewallRule"

[Code]
procedure HardenMedCoreDataAcls;
var
  PowerShellPath: String;
  ScriptPath: String;
  Parameters: String;
  ResultCode: Integer;
begin
  ExtractTemporaryFile('secure-data-acls.ps1');
  PowerShellPath := ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe');
  ScriptPath := ExpandConstant('{tmp}\secure-data-acls.ps1');
  Parameters := '-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + ScriptPath + '" -Root "' + ExpandConstant('{commonappdata}\MedCore') + '"';
  if not Exec(PowerShellPath, Parameters, ExpandConstant('{tmp}'), SW_HIDE, ewWaitUntilTerminated, ResultCode) then
    RaiseException('Unable to start PowerShell while securing MedCore data ACLs.');
  if ResultCode <> 0 then
    RaiseException('MedCore data ACL hardening failed; refusing to continue installation.');
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  // Run before file copying and all [Run] service start entries. This cleans
  // up ACLs left by older installers before the updated service can start.
  if CurStep = ssInstall then
    HardenMedCoreDataAcls;
end;
