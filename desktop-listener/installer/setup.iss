; =============================================================================
; MK MedCore Client — Windows x64 installer (Inno Setup 6+)
; Produces: desktop-listener\dist\MK-MedCore-Client-Setup.exe
;
; The CLIENT installer for a workstation that connects to the central server
; installed by MK-MedCore-Server-Setup.exe. Everything is bundled: no Node.js
; installation, no terminal commands, no internet connection are required.
;
; Features:
;   1. Installs the standalone Manzouma-Word-Helper.exe (Smart Helper, the
;      existing Microsoft Word integration) into Program Files. The bundled
;      Node.js runtime means the workstation never needs Node.js installed.
;   2. Automatically registers the manzouma:// URL protocol in Windows Registry
;   3. Launches the helper on demand via manzouma:// (no background services,
;      no startup entries — zero CMD console flash via wscript.exe //B //Nologo)
;   4. Persistent server connection: a wizard asks for the central server
;      address, proves the server identity through /api/ping and saves it in
;      HKLM\Software\MK\MedCoreClient (user-readable, administrator-writable).
;      Re-run it any time from the Start Menu when the server address changes.
;   5. Desktop & Start Menu shortcuts (Reception / Doctors / Administration /
;      LAN connection test) that open the saved server in the default browser.
;   6. Full Control Panel / Settings uninstall; runtime temp files & logs stay
;      in %LOCALAPPDATA%\ManzoumaWordHelper and are never deleted.
; =============================================================================

#define MyAppName "MK MedCore Client"
#define MyAppNameAr "عميل منظومة MedCore — مساعد وورد"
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
; Node 24 package floor: Windows 10 x64 and later. Windows 7/8.1 are no longer supported.
MinVersion=10.0
OutputDir=..\dist
OutputBaseFilename=MK-MedCore-Client-Setup
Compression=lzma2/ultra64
SolidCompression=yes
WizardStyle=modern
CloseApplications=yes
RestartApplications=no
Uninstallable=yes
UninstallDisplayName={#MyAppName} ({#MyAppNameAr})
UninstallDisplayIcon={app}\{#MyAppExeName}
VersionInfoVersion=1.0.0.0
VersionInfoDescription={#MyAppName} - MedCore workstation (Word integration + server connection)

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

; The shared server address lives ONLY in HKLM (below): machine-wide, readable
; by every user and writable by administrators only. No user-writable copy is
; read anywhere, so a standard user cannot redirect this workstation.

[Files]
Source: "..\dist\{#MyAppExeName}"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#MySilentLauncher}"; DestDir: "{app}"; Flags: ignoreversion
Source: "MedCore-Connection-Wizard.vbs"; DestDir: "{app}"; Flags: ignoreversion
Source: "Open-MedCore-Client.vbs"; DestDir: "{app}"; Flags: ignoreversion

[Icons]
; Desktop + Start Menu shortcuts for the central server (client workstation).
; They open the address saved by the connection wizard, so changing the server
; address later only needs the wizard — never a reinstall.
Name: "{commondesktop}\MedCore — الاستقبال"; Filename: "{sys}\wscript.exe"; Parameters: """{app}\Open-MedCore-Client.vbs"""; WorkingDir: "{app}"; Comment: "فتح شاشة الاستقبال على خادم MedCore"
Name: "{commondesktop}\MedCore — الأطباء"; Filename: "{sys}\wscript.exe"; Parameters: """{app}\Open-MedCore-Client.vbs"" doctor.html"; WorkingDir: "{app}"; Comment: "فتح شاشة الطبيب على خادم MedCore"
Name: "{commondesktop}\MedCore — الإدارة"; Filename: "{sys}\wscript.exe"; Parameters: """{app}\Open-MedCore-Client.vbs"" admin.html"; WorkingDir: "{app}"; Comment: "فتح لوحة الإدارة على خادم MedCore"
Name: "{commondesktop}\MedCore — فحص الاتصال"; Filename: "{sys}\wscript.exe"; Parameters: """{app}\Open-MedCore-Client.vbs"" connect.html"; WorkingDir: "{app}"; Comment: "اختبار الاتصال بخادم MedCore عبر الشبكة المحلية"
Name: "{group}\MedCore — الاستقبال"; Filename: "{sys}\wscript.exe"; Parameters: """{app}\Open-MedCore-Client.vbs"""; WorkingDir: "{app}"
Name: "{group}\MedCore — الأطباء"; Filename: "{sys}\wscript.exe"; Parameters: """{app}\Open-MedCore-Client.vbs"" doctor.html"; WorkingDir: "{app}"
Name: "{group}\MedCore — الإدارة"; Filename: "{sys}\wscript.exe"; Parameters: """{app}\Open-MedCore-Client.vbs"" admin.html"; WorkingDir: "{app}"
Name: "{group}\MedCore — فحص الاتصال"; Filename: "{sys}\wscript.exe"; Parameters: """{app}\Open-MedCore-Client.vbs"" connect.html"; WorkingDir: "{app}"
Name: "{group}\معالج اتصال الخادم (Server Connection Wizard)"; Filename: "{sys}\wscript.exe"; Parameters: """{app}\MedCore-Connection-Wizard.vbs"""; WorkingDir: "{app}"; Comment: "إدخال عنوان خادم MedCore واختباره وحفظه"
; Start Menu Uninstall shortcut (alongside standard Windows Control Panel Add/Remove Programs)
Name: "{group}\Uninstall {#MyAppName} (إلغاء التثبيت)"; Filename: "{uninstallexe}"; IconFilename: "{app}\{#MyAppExeName}"

[Registry]
; Register custom URL protocol manzouma:// system-wide (HKLM\Software\Classes\manzouma)
Root: HKA; Subkey: "Software\Classes\manzouma"; ValueType: string; ValueName: ""; ValueData: "URL:Manzouma RIS Word Helper Protocol"; Flags: uninsdeletekey
Root: HKA; Subkey: "Software\Classes\manzouma"; ValueType: string; ValueName: "URL Protocol"; ValueData: ""; Flags: uninsdeletekey
Root: HKA; Subkey: "Software\Classes\manzouma\DefaultIcon"; ValueType: string; ValueName: ""; ValueData: """{app}\{#MyAppExeName}"",0"; Flags: uninsdeletekey
Root: HKA; Subkey: "Software\Classes\manzouma\shell\open\command"; ValueType: string; ValueName: ""; ValueData: """{sys}\wscript.exe"" //B //Nologo ""{app}\{#MySilentLauncher}"" ""%1"""; Flags: uninsdeletekey
; Upgrades only: delete the obsolete 'ManzoumaWordHelper' Windows startup
; (Run) value written by legacy builds. deletevalue removes EXACTLY this one
; value (by name) at install time — never the Run key itself, never any other
; value, never at uninstall time, and never any other Run value.
Root: HKLM; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: none; ValueName: "ManzoumaWordHelper"; Flags: deletevalue
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: none; ValueName: "ManzoumaWordHelper"; Flags: deletevalue
; Central server address for this workstation. Machine-wide and administrator
; writable only: standard users can read it but never redirect the client.
Root: HKLM; Subkey: "Software\MK\MedCoreClient"; ValueType: string; ValueName: "ServerUrl"; ValueData: "{code:GetServerUrl}"; Flags: uninsdeletekey

[InstallDelete]
Type: files; Name: "{app}\node-path.txt"

[Run]
; Stop any prior running helper instance before starting the freshly installed binary
Filename: "{sys}\taskkill.exe"; Parameters: "/F /IM {#MyAppExeName}"; Flags: runhidden; StatusMsg: "Updating running Manzouma Word Helper instance..."
; Offer the server connection wizard once the files are in place (GUI only,
; skipifsilent keeps unattended deployments fully silent).
Filename: "{sys}\wscript.exe"; Parameters: """{app}\MedCore-Connection-Wizard.vbs"""; Description: "فتح معالج اتصال الخادم الآن (اختبار العنوان وحفظه)"; Flags: postinstall nowait skipifsilent; Check: NeedsConnectionWizard

[UninstallRun]
; Stop any running helper before removing Program Files (no background service remains)
Filename: "{sys}\taskkill.exe"; Parameters: "/F /IM {#MyAppExeName} /T"; Flags: runhidden; RunOnceId: "StopManzoumaWordHelperOnUninstall"

[UninstallDelete]
; NEVER delete %LOCALAPPDATA%\ManzoumaWordHelper\sessions — it may hold the only
; copy of an unsynchronized clinical document (the DOCX the clinician was
; editing). Uninstalling/reinstalling/upgrading must leave such work untouched.
; Never delete program-wide runtime state by installer fiat either: a lock
; may belong to a live helper session, and the file holds no patient data.
; Stale-lock recovery is a documented one-time manual step (see docs). Nothing
; is removed here — the helper writes no other global runtime state.
; Inherited uninstall records from legacy builds (which deleted sessions\) are
; mitigated by the timestamped backups written by the [Code] section below —
; and, on uninstall, by ABORTING the uninstall entirely when a required
; backup fails (see InitializeUninstall). Nothing is removed here.

[Code]
// ---------------------------------------------------------------------------
// Unsynchronized patient DOCX protection (inherited legacy uninstall records)
// ---------------------------------------------------------------------------
// Legacy builds of this helper shipped an [UninstallDelete] rule deleting the
// sessions directory recursively. Inno uninstall records written by those
// builds can still run on a machine being upgraded or uninstalled in place,
// and they do not know about this build's (empty) [UninstallDelete] above.
// Any unsynchronized report DOCX there may be the ONLY copy of a patient's
// report, so we defensively COPY the sessions tree into a timestamped sibling
// folder adjacent to sessions\ — inside subfolders that no sessions-scoped
// uninstall rule (current or inherited legacy) can reach.
// No file is ever moved, renamed or deleted by this code: the originals stay
// exactly where they are (Word may hold handles), and the backup is a pure
// addition. Original DOCX files, RIS server settings and the RIS license
// state (server-side SQLite DB) are never touched — the helper stores no
// settings, and nothing licensed lives under sessions\.
// Backups are preserved on disk after uninstall; the center is responsible
// for removing them once it confirms every report is safely synchronized.
//
// EVERY WINDOWS USER PROFILE IS COVERED, NOT ONLY THE ACCOUNT RUNNING THE
// INSTALLER: this installer requires administrator rights, so {localappdata}
// is the elevating account's profile, while each clinician signs in with
// their own account and their unsynchronized reports live in their own
// %LOCALAPPDATA%\ManzoumaWordHelper\sessions. BackupSessionsTree therefore
// also walks the ProfileList registry key (every user profile registered on
// this machine) in addition to the current account's path.
//
// ON BOTH UNINSTALL AND INSTALL/UPGRADE THE BACKUP IS REQUIRED, NOT OPTIONAL:
// if a sessions tree holds any file and its copy does not fully succeed — or
// the profile list cannot be enumerated, so preservation cannot be proven —
// the operation ABORTS before any destructive step runs (the previous
// version's uninstaller with its inherited legacy records, [UninstallRun],
// [InstallDelete], the [Run] taskkill, or file deletion). The machine keeps
// the only copy of every unsynchronized clinical document.
//   * Uninstall: InitializeUninstall runs before any uninstall step.
//   * Install/upgrade: InitializeSetup runs before the wizard touches
//     anything, i.e. before the previous version's uninstaller can run.
// CurInstallStepChanged(ssPostInstall) keeps a final best-effort copy for
// anything created while the installer was running.
// ---------------------------------------------------------------------------
procedure CopyDirectoryTree(const Src, Dst: string; var Copied: Integer; var Failed: Integer);
var
  FindRec: TFindRec;
  SrcPath, DstPath: string;
begin
  if not FindFirst(Src + '\*', FindRec) then
  begin
    // The directory exists but could not be enumerated — we cannot prove it
    // holds no clinical work, so the caller must not treat it as empty.
    Failed := Failed + 1;
    Log('Manzouma Word Helper: could not enumerate ' + Src + ' — backup incomplete.');
    Exit;
  end;
  try
    repeat
      if (FindRec.Name = '.') or (FindRec.Name = '..') then
        Continue;
      SrcPath := Src + '\' + FindRec.Name;
      DstPath := Dst + '\' + FindRec.Name;
      if (FindRec.Attributes and FILE_ATTRIBUTE_DIRECTORY) <> 0 then
        CopyDirectoryTree(SrcPath, DstPath, Copied, Failed)
      else
      begin
        try
          ForceDirectories(ExtractFileDir(DstPath));
          if FileCopy(SrcPath, DstPath, False) then
          begin
            if FileExists(DstPath) then
              Copied := Copied + 1
            else
              Failed := Failed + 1; // silent copy failure — never "succeed" it
          end
          else
            Failed := Failed + 1;
        except
          Failed := Failed + 1;
          Log('Manzouma Word Helper: could not back up ' + SrcPath + ' (skipped; original left untouched).');
        end;
      end;
    until not FindNext(FindRec);
  finally
    FindClose(FindRec);
  end;
end;

// Adds one sessions root to the list, ignoring case-insensitive duplicates.
procedure AddSessionsRoot(var Roots: TArrayOfString; const Root: string);
var
  I, N: Integer;
begin
  if Root = '' then
    Exit;
  for I := 0 to GetArrayLength(Roots) - 1 do
    if CompareText(Roots[I], Root) = 0 then
      Exit;
  N := GetArrayLength(Roots);
  SetArrayLength(Roots, N + 1);
  Roots[N] := Root;
end;

// Resolves a ProfileList ProfileImagePath value (which may start with the
// %SystemDrive% environment variable) to an absolute profile folder.
function ResolveProfilePath(const Raw: string): string;
var
  SysDrive: string;
  Marker: string;
begin
  Result := Raw;
  Marker := '%SystemDrive%';
  if CompareText(Copy(Result, 1, Length(Marker)), Marker) = 0 then
  begin
    SysDrive := GetEnv('SystemDrive');
    if SysDrive = '' then
      SysDrive := 'C:';
    Result := SysDrive + Copy(Result, Length(Marker) + 1, Length(Result));
  end;
  if (Length(Result) > 0) and (Result[Length(Result)] = '\') then
    Result := Copy(Result, 1, Length(Result) - 1);
end;

// Collects every sessions tree that must be preserved: the profile of the
// account running this installer PLUS every user profile registered on this
// machine. Returns False when the profile list cannot be enumerated — we
// then cannot prove that no clinical work is at risk, so the caller must
// abort rather than run any destructive step.
function CollectSessionsRoots(var Roots: TArrayOfString): Boolean;
var
  Names: TArrayOfString;
  I: Integer;
  Key, ProfilePath: string;
begin
  SetArrayLength(Roots, 0);
  AddSessionsRoot(Roots, ExpandConstant('{localappdata}\ManzoumaWordHelper\sessions'));
  if not RegGetSubkeyNames(HKLM, 'SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList', Names) then
  begin
    Log('Manzouma Word Helper: could not enumerate Windows user profiles — cannot guarantee preservation.');
    Result := False;
    Exit;
  end;
  for I := 0 to GetArrayLength(Names) - 1 do
  begin
    Key := 'SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\' + Names[I];
    if RegQueryStringValue(HKLM, Key, 'ProfileImagePath', ProfilePath) then
      AddSessionsRoot(Roots, ResolveProfilePath(ProfilePath) + '\AppData\Local\ManzoumaWordHelper\sessions');
  end;
  Result := True;
end;

// BackupSessionsTree — returns True when the caller may proceed (no backup
// was required, or every required backup fully succeeded) and False when a
// required backup FAILED and destructive work must not begin.
function BackupSessionsTree(const Phase: string): Boolean;
var
  Roots: TArrayOfString;
  I: Integer;
  SessionsRoot, BackupRoot, Stamp: string;
  Copied, Failed, TotalCopied: Integer;
begin
  Result := True;
  TotalCopied := 0;
  if not CollectSessionsRoots(Roots) then
  begin
    Result := False;
    Exit;
  end;
  Stamp := GetDateTimeString('yyyymmdd-hhnnss', #0, #0);
  for I := 0 to GetArrayLength(Roots) - 1 do
  begin
    SessionsRoot := Roots[I];
    if not DirExists(SessionsRoot) then
    begin
      Log('Manzouma Word Helper: no sessions directory at ' + SessionsRoot + ' — nothing to preserve.');
      Continue;
    end;
    BackupRoot := ExtractFileDir(SessionsRoot) + '\preserved-' + Phase + '-' + Stamp;
    Copied := 0;
    Failed := 0;
    try
      if not ForceDirectories(BackupRoot) then
      begin
        Failed := Failed + 1;
        Log('Manzouma Word Helper: could not create backup root ' + BackupRoot + '.');
      end
      else
        CopyDirectoryTree(SessionsRoot, BackupRoot, Copied, Failed);
    except
      Failed := Failed + 1;
      Log('Manzouma Word Helper: sessions backup step failed for ' + SessionsRoot + '.');
    end;
    if Copied = 0 then
    begin
      // Never leave an empty backup folder behind.
      try
        RemoveDir(BackupRoot);
      except
      end;
    end;
    if (Copied = 0) and (Failed = 0) then
    begin
      Log('Manzouma Word Helper: sessions directory at ' + SessionsRoot + ' held no files — nothing to preserve.');
      Continue;
    end;
    if Failed > 0 then
    begin
      // Leave whatever was copied ON DISK (never delete a partial backup — it
      // may hold clinical documents) and ask the caller to stop.
      Log('Manzouma Word Helper: sessions backup INCOMPLETE for ' + SessionsRoot + ' (copied '
        + IntToStr(Copied) + ', failed ' + IntToStr(Failed) + ') — refusing to proceed.');
      Result := False;
    end
    else
    begin
      TotalCopied := TotalCopied + Copied;
      Log('Manzouma Word Helper: preserved ' + IntToStr(Copied) + ' session file(s) from ' + SessionsRoot + ' to ' + BackupRoot);
    end;
  end;
  if Result then
    Log('Manzouma Word Helper: preserved ' + IntToStr(TotalCopied) + ' session file(s) across '
      + IntToStr(GetArrayLength(Roots)) + ' Windows user profile(s) for ' + Phase + '.');
end;

// Runs BEFORE the installer touches anything (before the previous version's
// uninstaller with its inherited legacy records, before [InstallDelete] and
// before the [Run] taskkill). Returning False aborts the install completely.
function InitializeSetup(): Boolean;
var
  SessionsRoot: string;
begin
  Result := BackupSessionsTree('on-upgrade');
  if not Result then
  begin
    SessionsRoot := ExpandConstant('{localappdata}\ManzoumaWordHelper\sessions');
    MsgBox('تم إيقاف التثبيت/التحديث: تعذر نسخ مجلدات مستندات Word العلاجية احتياطياً لكل حسابات المستخدمين على هذا الجهاز.' + #13#10
      + 'هذه الملفات قد تكون النسخة الوحيدة من تقارير لم تُزامن مع الخادم.' + #13#10
      + 'لم يتم حذف أو تعديل أي شيء. أغلق Word على كل الحسابات، وانسخ المجلد' + #13#10
      + '%LOCALAPPDATA%\ManzoumaWordHelper\sessions' + #13#10
      + 'لكل مستخدم (مثال: ' + SessionsRoot + ') يدوياً إلى مكان آمن،' + #13#10
      + 'ثم أعد تشغيل المثبت. راجع سجلات المثبت أو مسؤول النظام للمساعدة.',
      mbError, MB_OK);
  end;
end;

// Runs BEFORE the uninstaller touches anything (before [UninstallRun],
// before inherited legacy uninstall records, before any file deletion).
// Returning False aborts the uninstall completely.
function InitializeUninstall(): Boolean;
var
  SessionsRoot: string;
begin
  Result := BackupSessionsTree('on-uninstall');
  if not Result then
  begin
    SessionsRoot := ExpandConstant('{localappdata}\ManzoumaWordHelper\sessions');
    MsgBox('إلغاء التثبيت توقف: تعذر نسخ مجلدات مستندات Word العلاجية احتياطياً لكل حسابات المستخدمين على هذا الجهاز.' + #13#10
      + 'هذه الملفات قد تكون النسخة الوحيدة من تقارير لم تُزامن مع الخادم.' + #13#10
      + 'لم يتم حذف أو تعديل أي شيء. أغلق Word على كل الحسابات، وانسخ المجلد' + #13#10
      + '%LOCALAPPDATA%\ManzoumaWordHelper\sessions' + #13#10
      + 'لكل مستخدم (مثال: ' + SessionsRoot + ') يدوياً إلى مكان آمن،' + #13#10
      + 'ثم أعد محاولة إلغاء التثبيت. راجع سجلات المثبت أو مسؤول النظام للمساعدة.',
      mbError, MB_OK);
  end;
end;

procedure CurInstallStepChanged(CurInstallStep: TSetupStep);
begin
  if CurInstallStep = ssPostInstall then
    // Final safety net for anything created while the installer was running;
    // the required preservation already ran (and was verified) in
    // InitializeSetup, so this copy is best-effort and never aborts.
    BackupSessionsTree('on-upgrade');
end;

// ===========================================================================
// Central server connection (client workstation)
// ---------------------------------------------------------------------------
// A wizard page asks for the MedCore server address, validates the format, and
// saves it so every desktop shortcut opens the right server. The address is
// stored twice:
//   HKLM\Software\MK\MedCoreClient\ServerUrl
// HKLM is readable by every user and writable only by administrators, so the
// address cannot be forged by a standard user and no elevation is needed to
// READ it (the shortcuts run as the clinician).
// The standalone connection wizard (Start Menu) can change and test it later —
// no reinstall is ever needed when the server address changes.
// An empty address is allowed: the first shortcut then starts the wizard.
// ===========================================================================
// Unattended deployments may preseed a verified HTTPS origin:
//   MK-MedCore-Client-Setup.exe /SERVERURL=https://medcore.example.local
// HTTP exceptions require the interactive wizard's signed-risk confirmation.
function IsValidServerText(Value: String): Boolean;
var
  v, rest, hostPart, portPart: String;
  i, colonPos, closeBracket, portValue: Integer;
begin
  Result := False;
  v := Trim(Value);
  if v = '' then Exit;
  if Pos(' ', v) > 0 then Exit;
  if Pos('@', v) > 0 then Exit;
  if Pos('?', v) > 0 then Exit;
  if Pos('#', v) > 0 then Exit;
  if Pos('\', v) > 0 then Exit;
  if Pos('https://', Lowercase(v)) = 1 then
    rest := Copy(v, 9, Length(v))
  else if Pos('http://', Lowercase(v)) = 1 then
    rest := Copy(v, 8, Length(v))
  else
    rest := v;
  if (rest = '') or (Pos('://', rest) > 0) or (Pos('/', rest) > 0) then Exit;

  hostPart := rest;
  portPart := '';
  if Copy(rest, 1, 1) = '[' then
  begin
    closeBracket := Pos(']', rest);
    if closeBracket < 3 then Exit;
    hostPart := Copy(rest, 1, closeBracket);
    if closeBracket < Length(rest) then
    begin
      if Copy(rest, closeBracket + 1, 1) <> ':' then Exit;
      portPart := Copy(rest, closeBracket + 2, Length(rest));
    end;
    for i := 2 to Length(hostPart) - 1 do
      if Pos(Copy(hostPart, i, 1), '0123456789abcdefABCDEF:.') = 0 then Exit;
  end
  else
  begin
    colonPos := Pos(':', rest);
    if colonPos > 0 then
    begin
      hostPart := Copy(rest, 1, colonPos - 1);
      portPart := Copy(rest, colonPos + 1, Length(rest));
      if Pos(':', portPart) > 0 then Exit;
    end;
    if (hostPart = '') or (Copy(hostPart, 1, 1) = '.') or (Copy(hostPart, 1, 1) = '-') or
       (Copy(hostPart, Length(hostPart), 1) = '.') or (Copy(hostPart, Length(hostPart), 1) = '-') or
       (Pos('..', hostPart) > 0) then Exit;
    for i := 1 to Length(hostPart) do
      if Pos(Copy(hostPart, i, 1), 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.-') = 0 then Exit;
  end;

  if portPart <> '' then
  begin
    if (Length(portPart) > 5) or (portPart = '') then Exit;
    for i := 1 to Length(portPart) do
      if Pos(Copy(portPart, i, 1), '0123456789') = 0 then Exit;
    portValue := StrToIntDef(portPart, 0);
    if (portValue < 1) or (portValue > 65535) then Exit;
  end;
  Result := True;
end;

function NormalizeServerText(Value: String): String;
var
  v: String;
begin
  v := Trim(Value);
  while (Length(v) > 0) and (Copy(v, Length(v), 1) = '/') do
    v := Copy(v, 1, Length(v) - 1);
  if (v <> '') and (Pos('https://', Lowercase(v)) <> 1) and (Pos('http://', Lowercase(v)) <> 1) then
    v := 'https://' + v;
  Result := v;
end;

function GetServerUrl(Param: String): String;
var
  raw: String;
begin
  raw := Trim(ExpandConstant('{param:SERVERURL|}'));
  if raw = '' then
  begin
    Result := '';
    Exit;
  end;
  if not IsValidServerText(raw) or (Pos('http://', Lowercase(raw)) = 1) then
  begin
    Log('MedCore Client: ignoring invalid or unencrypted /SERVERURL; use an HTTPS origin.');
    Result := '';
    Exit;
  end;
  Result := NormalizeServerText(raw);
end;

// The wizard runs after a normal install only when the address is still unknown
// (no /SERVERURL parameter; the wizard itself fills HKLM when it saves).
function NeedsConnectionWizard(): Boolean;
begin
  Result := GetServerUrl('') = '';
end;

