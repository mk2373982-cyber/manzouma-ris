; =============================================================================
; Manzouma Word Helper — Zero-Code Windows x64 Installer (Inno Setup 6+)
; Produces: desktop-listener\dist\Manzouma-Word-Setup.exe
;
; Features:
;   1. Installs standalone Manzouma-Word-Helper.exe (no Node.js needed on PC)
;      into C:\Program Files\Manzouma Word Helper\
;   2. Automatically registers the manzouma:// URL protocol in Windows Registry
;   3. Launches the helper on demand via manzouma:// (no background services,
;      no startup entries — zero CMD console flash via wscript.exe //B //Nologo)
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

[InstallDelete]
Type: files; Name: "{app}\node-path.txt"

[Run]
; Stop any prior running helper instance before starting the freshly installed binary
Filename: "{sys}\taskkill.exe"; Parameters: "/F /IM {#MyAppExeName}"; Flags: runhidden; StatusMsg: "Updating running Manzouma Word Helper instance..."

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
// ON UNINSTALL THIS BACKUP IS REQUIRED, NOT OPTIONAL: if the sessions tree
// holds any file and the copy does not fully succeed, InitializeUninstall
// returns False and the uninstaller ABORTS before any destructive step runs
// ([UninstallRun], inherited legacy uninstall records, or file deletion) —
// the machine keeps the only copy of every unsynchronized clinical document.
// On upgrade (ssPostInstall) the backup stays best-effort because the
// install itself deletes nothing under sessions\.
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

// BackupSessionsTree — returns True when the caller may proceed (no backup
// was required, or the required backup fully succeeded) and False when a
// required backup FAILED and destructive work must not begin.
function BackupSessionsTree(const Phase: string): Boolean;
var
  SessionsRoot, BackupRoot: string;
  Copied: Integer;
  Failed: Integer;
begin
  Result := True;
  SessionsRoot := ExpandConstant('{localappdata}\ManzoumaWordHelper\sessions');
  if not DirExists(SessionsRoot) then
  begin
    Log('Manzouma Word Helper: no sessions directory at ' + SessionsRoot + ' — nothing to preserve.');
    Exit;
  end;
  BackupRoot := ExpandConstant('{localappdata}\ManzoumaWordHelper')
    + '\preserved-' + Phase + '-' + GetDateTimeString('yyyymmdd-hhnnss', #0, #0);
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
    Log('Manzouma Word Helper: sessions directory held no files — nothing to preserve.');
    Exit;
  end;
  if Failed > 0 then
  begin
    // Leave whatever was copied ON DISK (never delete a partial backup — it
    // may hold clinical documents) and ask the caller to stop.
    Log('Manzouma Word Helper: sessions backup INCOMPLETE (copied ' + IntToStr(Copied)
      + ', failed ' + IntToStr(Failed) + ') — refusing to proceed.');
    Result := False;
    Exit;
  end;
  Log('Manzouma Word Helper: preserved ' + IntToStr(Copied) + ' session file(s) to ' + BackupRoot);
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
    MsgBox('إلغاء التثبيت توقف: تعذر نسخ مجلد مستندات Word العلاجية احتياطياً إلى مجلد آمن.' + #13#10
      + 'هذه الملفات قد تكون النسخة الوحيدة من تقارير لم تُزامن مع الخادم.' + #13#10
      + 'لم يتم حذف أو تعديل أي شيء. انسخ المجلد التالي يدوياً إلى مكان آمن' + #13#10
      + SessionsRoot + #13#10
      + 'ثم أعد محاولة إلغاء التثبيت. راجع سجلات المثبت أو مسؤول النظام للمساعدة.',
      mbError, MB_OK);
  end;
end;

procedure CurInstallStepChanged(CurInstallStep: TSetupStep);
begin
  if CurInstallStep = ssPostInstall then
    // Install-time backup stays best-effort: the install itself deletes
    // nothing under sessions\, and aborting a half-finished upgrade would be
    // worse than preserving with a loud log line.
    BackupSessionsTree('on-upgrade');
end;
