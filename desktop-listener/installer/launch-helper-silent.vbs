Option Explicit

' ============================================================================
' Manzouma Word Helper - Zero-Console Silent Launcher
' Installed to: C:\Program Files\Manzouma Word Helper\launch-helper-silent.vbs
' Runs Manzouma-Word-Helper.exe with Window Style 0 (SW_HIDE, non-blocking)
' so NO black CMD console window ever appears at Windows Startup or when the
' doctor clicks "الفتح في الوورد" (manzouma://) in the browser.
' ============================================================================

Dim fso, shell, appDir, helperExe, arg, cleanUrl, cmd
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

appDir = fso.GetParentFolderName(WScript.ScriptFullName)
helperExe = fso.BuildPath(appDir, "Manzouma-Word-Helper.exe")

If Not fso.FileExists(helperExe) Then
  WScript.Quit 1
End If

' Windows 7 / 8.1: skip Node's unsupported-OS refusal (NODE_SKIP_PLATFORM_CHECK)
' before running the packaged Node executable. Harmless on Windows 10/11.
On Error Resume Next
shell.Environment("PROCESS")("NODE_SKIP_PLATFORM_CHECK") = "1"
On Error GoTo 0

If WScript.Arguments.Count = 0 Then
  cmd = """" & helperExe & """ --daemon"
  shell.CurrentDirectory = appDir
  shell.Run cmd, 0, False
  WScript.Quit 0
End If

arg = Trim(WScript.Arguments(0))
If LCase(arg) = "--daemon" Or LCase(arg) = "--startup" Or LCase(arg) = "--tray" Then
  cmd = """" & helperExe & """ --daemon"
  shell.CurrentDirectory = appDir
  shell.Run cmd, 0, False
  WScript.Quit 0
End If

cleanUrl = Replace(arg, """", "")
If LCase(Left(cleanUrl, 11)) <> "manzouma://" Then
  WScript.Quit 1
End If

cmd = """" & helperExe & """ """ & cleanUrl & """"
shell.CurrentDirectory = appDir
shell.Run cmd, 0, False
WScript.Quit 0
