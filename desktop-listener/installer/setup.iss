; =============================================================================
; Manzouma Word Helper — Zero-Code Windows x64 Installer (Inno Setup 6+)
; Produces: desktop-listener\dist\Manzouma-Word-Setup.exe
;
; Features:
;   1. Installs standalone Manzouma-Word-Helper.exe (no Node.js needed on PC)
;      into C:\Program Files\Manzouma Word Helper\
;   2. Automatically registers the manzouma:// URL protocol in Windows Registry
;   3. Registers silent background launch in Windows Startup (Hidden / Tray,
;      zero CMD console flash via wscript.exe //B //Nologo)
;   4. Provides full Windows Control Panel / Settings Uninstall + Start Menu entry
;   5. Stores runtime temp files & logs in %LOCALAPPDATA%\ManzoumaWordHelper
; =============================================================================

#define MyAppName "Manzouma Word Helper"
#define MyAppNameAr "مساعد وورد منظومة الأشعة"
#define MyAppVersion "1.0.0"
#define MyAppPublisher "Manzouma Medical Systems"
#define MyAppExeName "Manzouma-Word-Helper.exe"
#define MySilentLauncher "launch-helper-silent.vbs"

[Setup]
AppId={{8F4C2E91-5A3D-4B7E-9C12-7D6E1F0A4B55}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppVerName={#MyAppName} {#MyAppVersion}
AppPublisher={#MyAppPublisher}
DefaultDirName={autopf}\Manzouma Word Helper
DefaultGroupName={#MyAppName}
DisableProgramGroupPage=yes
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
PrivilegesRequired=admin
; Explicit Windows 7 SP1 x64 (6.1sp1) baseline: the helper targets Windows 7
; through Windows 11, and this guards the floor against future Inno defaults.
MinVersion=6.1sp1
OutputDir=..\dist
OutputBaseFilename=Manzouma-Word-Setup
Compression=lzma2/ultra64
SolidCompression=yes
WizardStyle=modern
CloseApplications=yes
RestartApplications=no
Uninstallable=yes
UninstallDisplayName={#MyAppName} ({#MyAppNameAr})
UninstallDisplayIcon={app}\{#MyAppExeName}
VersionInfoVersion=1.0.0.0
VersionInfoDescription={#MyAppName} - Zero-Download Microsoft Word Integration

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Files]
Source: "..\dist\{#MyAppExeName}"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#MySilentLauncher}"; DestDir: "{app}"; Flags: ignoreversion

[Icons]
; Start Menu shortcut (launches silent background tray helper without CMD window)
Name: "{group}\{#MyAppName}"; Filename: "{sys}\wscript.exe"; Parameters: "//B //Nologo ""{app}\{#MySilentLauncher}"" --daemon"; WorkingDir: "{app}"; IconFilename: "{app}\{#MyAppExeName}"; Comment: "تشغيل مساعد وورد منظومة الأشعة في الخلفية"
; Start Menu Uninstall shortcut (alongside standard Windows Control Panel Add/Remove Programs)
Name: "{group}\Uninstall {#MyAppName} (إلغاء التثبيت)"; Filename: "{uninstallexe}"; IconFilename: "{app}\{#MyAppExeName}"

[Registry]
; 1. Register custom URL protocol manzouma:// system-wide (HKLM\Software\Classes\manzouma)
Root: HKA; Subkey: "Software\Classes\manzouma"; ValueType: string; ValueName: ""; ValueData: "URL:Manzouma RIS Word Helper Protocol"; Flags: uninsdeletekey
Root: HKA; Subkey: "Software\Classes\manzouma"; ValueType: string; ValueName: "URL Protocol"; ValueData: ""; Flags: uninsdeletekey
Root: HKA; Subkey: "Software\Classes\manzouma\DefaultIcon"; ValueType: string; ValueName: ""; ValueData: """{app}\{#MyAppExeName}"",0"; Flags: uninsdeletekey
Root: HKA; Subkey: "Software\Classes\manzouma\shell\open\command"; ValueType: string; ValueName: ""; ValueData: """{sys}\wscript.exe"" //B //Nologo ""{app}\{#MySilentLauncher}"" ""%1"""; Flags: uninsdeletekey

; 2. Register automatic silent Windows Startup (Hidden / System Tray, zero CMD window)
Root: HKA; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: string; ValueName: "ManzoumaWordHelper"; ValueData: """{sys}\wscript.exe"" //B //Nologo ""{app}\{#MySilentLauncher}"" --daemon"; Flags: uninsdeletevalue

[InstallDelete]
Type: files; Name: "{app}\node-path.txt"

[Run]
; Stop any prior running helper instance before starting the freshly installed binary
Filename: "{sys}\taskkill.exe"; Parameters: "/F /IM {#MyAppExeName}"; Flags: runhidden; StatusMsg: "Updating running Manzouma Word Helper instance..."
; Immediately start the silent background/tray helper right after installation finishes (no reboot needed)
Filename: "{sys}\wscript.exe"; Parameters: "//B //Nologo ""{app}\{#MySilentLauncher}"" --daemon"; WorkingDir: "{app}"; Flags: nowait runhidden; Description: "تشغيل {#MyAppName} في الخلفية تلقائياً الآن"

[UninstallRun]
; Cleanly stop the background helper and its tray icon before removing Program Files
Filename: "{sys}\taskkill.exe"; Parameters: "/F /IM {#MyAppExeName} /T"; Flags: runhidden; RunOnceId: "StopManzoumaWordHelperOnUninstall"

[UninstallDelete]
; NEVER delete %LOCALAPPDATA%\ManzoumaWordHelper\sessions — it may hold the only
; copy of an unsynchronized clinical document (the DOCX the clinician was
; editing). Uninstalling/reinstalling/upgrading must leave such work untouched.
; Only strictly-runtime state (no clinical data) is removed here.
Type: files; Name: "{localappdata}\ManzoumaWordHelper\daemon-state.json"
