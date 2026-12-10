; ============================================================================
; MK MedCore Client — Workstation Installer (Inno Setup 6+)
; Powered by MK — Standaneous client bundle for reception/doctor PCs.
;
; Produces: dist\installer\MK-MedCore-Client-Setup.exe
;
; Features:
;   1. Standalone Manzouma-Word-Helper.exe (Smart Helper) — no Node.js needed
;   2. Microsoft Word integration (manzouma:// protocol + Office.js add-in)
;   3. First-run connection wizard (MedCore-Connect.vbs) that saves the
;      central server IP + port to %APPDATA%\MedCore\client-config.json
;   4. Desktop + Start Menu shortcut opening the central MedCore server
;   5. Optional server address page during install (saved for the wizard)
;   6. Zero terminal commands for staff — everything is double-click driven
;
; Both installers (server + client) may be installed on the same computer.
; Upgrades preserve the saved connection settings and Word sessions.
; ============================================================================

#define MyAppName "MK MedCore Client"
#define MyAppNameAr "عميل منظومة MedCore"
#define MyAppVersion "1.0.0"
#define MyAppPublisher "MK Medical Software"
#define MyHelperExe "Manzouma-Word-Helper.exe"
#define MySilentLauncher "launch-helper-silent.vbs"
#define MyConnectVbs "MedCore-Connect.vbs"
#define MyAddinBat "install-addin.bat"

[Setup]
AppId={{B7E2C4D8-4A61-4E7B-9C2D-5F3A1E8B7C46}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppVerName={#MyAppName} {#MyAppVersion} (Powered by MK)
AppPublisher={#MyAppPublisher}
DefaultDirName={autopf}\{#MyAppName}
DefaultGroupName={#MyAppName}
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
PrivilegesRequired=admin
; Same Windows 7 SP1 x64 floor as the server installer and the helper.
MinVersion=6.1sp1
OutputDir=..\dist\installer
OutputBaseFilename=MK-MedCore-Client-Setup
Compression=lzma2/ultra64
SolidCompression=yes
WizardStyle=modern
CloseApplications=yes
UninstallDisplayName={#MyAppName} ({#MyAppNameAr})
UninstallDisplayIcon={app}\{#MyHelperExe}
VersionInfoVersion=1.0.0.0
VersionInfoDescription={#MyAppName} - Smart Helper + Word Integration + Server Connection

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Files]
; Smart Helper (packaged Node runtime bundled inside — no Node.js install).
Source: "..\desktop-listener\dist\{#MyHelperExe}"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\desktop-listener\installer\{#MySilentLauncher}"; DestDir: "{app}"; Flags: ignoreversion
; First-run connection wizard + Word add-in registration.
Source: "{#MyConnectVbs}"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\desktop-listener\{#MyAddinBat}"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\public\word-addin\manifest.xml"; DestDir: "{app}"; Flags: ignoreversion

[Icons]
; Main desktop/start-menu entry: health-checks the saved server and opens it
; (first run launches the Arabic connection wizard automatically).
Name: "{commondesktop}\MK MedCore"; Filename: "{sys}\wscript.exe"; Parameters: """{app}\{#MyConnectVbs}"""; WorkingDir: "{app}"; Comment: "فتح منظومة MedCore من الخادم المركزي (Powered by MK)"
Name: "{group}\MK MedCore"; Filename: "{sys}\wscript.exe"; Parameters: """{app}\{#MyConnectVbs}"""; WorkingDir: "{app}"; Comment: "فتح منظومة MedCore"
Name: "{group}\إعداد الاتصال بالخادم (Connection Wizard)"; Filename: "{sys}\wscript.exe"; Parameters: """{app}\{#MyConnectVbs}"" --configure"; WorkingDir: "{app}"; Comment: "تعديل عنوان IP والمنفذ للخادم المركزي"
Name: "{group}\إلغاء تثبيت {#MyAppName}"; Filename: "{uninstallexe}"

[Registry]
; Register custom URL protocol manzouma:// system-wide (Smart Helper launch).
Root: HKA; Subkey: "Software\Classes\manzouma"; ValueType: string; ValueName: ""; ValueData: "URL:Manzouma RIS Word Helper Protocol"; Flags: uninsdeletekey
Root: HKA; Subkey: "Software\Classes\manzouma"; ValueType: string; ValueName: "URL Protocol"; ValueData: ""; Flags: uninsdeletekey
Root: HKA; Subkey: "Software\Classes\manzouma\DefaultIcon"; ValueType: string; ValueName: ""; ValueData: """{app}\{#MyHelperExe}""",0"; Flags: uninsdeletekey
Root: HKA; Subkey: "Software\Classes\manzouma\shell\open\command"; ValueType: string; ValueName: ""; ValueData: """{sys}\wscript.exe"" //B //Nologo ""{app}\{#MySilentLauncher}"" ""%1"""; Flags: uninsdeletekey
; Upgrades only: delete the obsolete startup value written by legacy builds.
Root: HKLM; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: none; ValueName: "ManzoumaWordHelper"; Flags: deletevalue
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: none; ValueName: "ManzoumaWordHelper"; Flags: deletevalue

[Run]
; Register the Word add-in for the current user when a server URL is already
; known (previous install or entered below). Best effort — the connection
; wizard re-runs it after every address change.
Filename: "{cmd}"; Parameters: "/c """"{app}\{#MyAddinBat}"" ""{code:ResolvedServerUrl}"" --silent"""; Flags: runhidden waituntilterminated; StatusMsg: "Registering Microsoft Word add-in..."; Check: WizardNoPageSkipped

[UninstallRun]
Filename: "{sys}\taskkill.exe"; Parameters: "/F /IM {#MyHelperExe} /T"; Flags: runhidden; RunOnceId: "StopSmartHelperOnUninstall"

[UninstallDelete]
; NEVER delete %LOCALAPPDATA%\ManzoumaWordHelper\sessions — it may hold the
; only copy of an unsynchronized clinical DOCX. Nothing runtime is removed.

[Code]
// ---------------------------------------------------------------------------
// Optional first-run server address page: saves IP + port so the desktop
// shortcut and the connection wizard start pre-configured. No terminal.
// ---------------------------------------------------------------------------
var ServerInputPage: TInputQueryWizardPage;
var ExistingServerIp: string;
var ExistingServerPort: string;

function ReadExistingConfig(): Boolean;
var
  Content: AnsiString;
  Path: String;
  P, Q: Integer;
  Slice: String;
begin
  Result := False;
  ExistingServerIp := '';
  ExistingServerPort := '3000';
  Path := ExpandConstant('{userappdata}\MedCore\client-config.json');
  if LoadStringFromFile(Path, Content) then
  begin
    Slice := String(Content);
    P := Pos('"server_ip"', Slice);
    if P > 0 then
    begin
      Delete(Slice, 1, P + Length('"server_ip"'));
      P := Pos('"', Slice);
      if P > 0 then
      begin
        Delete(Slice, 1, P);
        Q := Pos('"', Slice);
        if Q > 0 then
        begin
          ExistingServerIp := Copy(Slice, 1, Q - 1);
          Result := True;
        end;
      end;
    end;
    Slice := String(Content);
    P := Pos('"server_port"', Slice);
    if P > 0 then
    begin
      Delete(Slice, 1, P + Length('"server_port"'));
      P := Pos('"', Slice);
      if P > 0 then
      begin
        Delete(Slice, 1, P);
        Q := Pos('"', Slice);
        if Q > 0 then
        begin
          Slice := Copy(Slice, 1, Q - 1);
          if (StrToIntDef(Slice, -1) >= 1) and (StrToIntDef(Slice, -1) <= 65535) then
            ExistingServerPort := Slice;
        end;
      end;
    end;
  end;
end;

function ResolvedServerUrl(Param: String): String;
var
  Ip: String;
  Port: String;
begin
  Ip := ServerInputPage.Values[0];
  Port := ServerInputPage.Values[1];
  if Ip = '' then Ip := ExistingServerIp;
  if Port = '' then Port := ExistingServerPort;
  if Ip = '' then
    Result := 'http://localhost:3000/'
  else
    Result := 'http://' + Ip + ':' + Port + '/';
end;

function WizardNoPageSkipped(): Boolean;
begin
  // Only attempt the add-in registration when we know a concrete server.
  Result := (ServerInputPage.Values[0] <> '') or (ExistingServerIp <> '');
end;

procedure SaveClientConfig();
var
  Path, Dir, Body: String;
begin
  if ServerInputPage.Values[0] = '' then
    Exit; // Keep any previous configuration untouched.
  Dir := ExpandConstant('{userappdata}\MedCore');
  if not DirExists(Dir) then
    ForceDirectories(Dir);
  Path := Dir + '\client-config.json';
  Body := '{' + #13#10 +
    '  "product": "MK-MedCore-Client",' + #13#10 +
    '  "server_ip": "' + ServerInputPage.Values[0] + '",' + #13#10 +
    '  "server_port": "' + ServerInputPage.Values[1] + '",' + #13#10 +
    '  "server_url": "' + ResolvedServerUrl('') + '",' + #13#10 +
    '  "saved_at": "' + GetDateTimeString('yyyy-mm-dd', '-', ':') + '"' + #13#10 +
    '}' + #13#10;
  SaveStringToFile(Path, Body, False);
end;

function InitializeWizard: Boolean;
begin
  ReadExistingConfig();
  ServerInputPage := CreateInputQueryPage(wpWelcome,
    'اتصال الخادم المركزي (Server Connection)',
    'أدخل عنوان الخادم على الشبكة المحلية. يمكنك تخطي هذه الصفحة وتعديله لاحقاً من اختصار "إعداد الاتصال بالخادم" أو معالج الاتصال الأول.',
    '');
  ServerInputPage.Add('عنوان IP أو اسم الخادم (مثال 192.168.1.100):');
  ServerInputPage.Add('المنفذ (افتراضي 3000):');
  if ExistingServerIp <> '' then
  begin
    ServerInputPage.Values[0] := ExistingServerIp;
    ServerInputPage.Values[1] := ExistingServerPort;
  end
  else
    ServerInputPage.Values[1] := '3000';
  Result := True;
end;

function NextButtonClick(CurPageID: Integer): Boolean;
var
  PortValue: Integer;
begin
  Result := True;
  if CurPageID = ServerInputPage.ID then
  begin
    if ServerInputPage.Values[0] <> '' then
    begin
      PortValue := StrToIntDef(Trim(ServerInputPage.Values[1]), -1);
      if (PortValue < 1) or (PortValue > 65535) then
      begin
        MsgBox('رقم المنفذ غير صالح. أدخل قيمة بين 1 و 65535 (أو اترك الافتراضي 3000).', mbError, MB_OK);
        Result := False;
        exit;
      end;
      ServerInputPage.Values[1] := IntToStr(PortValue);
    end
    else if Trim(ServerInputPage.Values[1]) <> '' then
    begin
      // Port without a host is meaningless; default it silently.
      ServerInputPage.Values[1] := '3000';
    end;
  end;
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssPostInstall then
    SaveClientConfig();
end;
