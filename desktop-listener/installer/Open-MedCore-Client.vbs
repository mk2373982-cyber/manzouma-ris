Option Explicit

' ============================================================================
' MK MedCore Client - desktop shortcut launcher
' ----------------------------------------------------------------------------
' Opens a page on the central MedCore server in the default browser using the
' server address saved by the connection wizard. Nothing is installed or
' started here: this is a client workstation and the server runs elsewhere.
'
' Usage (from a shortcut):
'   wscript.exe //B //Nologo Open-MedCore-Client.vbs ""            -> home page
'   wscript.exe //B //Nologo Open-MedCore-Client.vbs "doctor.html" -> valid LAN
'
' ASCII only: wscript reads .vbs files with the system ANSI codepage.
' ============================================================================

Const CONFIG_FOLDER = "MK MedCore Client"
Const CONFIG_FILE   = "server-url.txt"
Const REG_PATH      = "Software\MK\MedCoreClient"

Dim fso, shell, scriptDir, configPath, serverUrl, page, target

Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
configPath = fso.BuildPath(shell.ExpandEnvironmentStrings("%ProgramData%"), CONFIG_FOLDER & "\" & CONFIG_FILE)

serverUrl = ReadServerUrl()

' First run on a fresh workstation: the wizard asks for the server address and
' tests it. It is a GUI dialog (no console window), and its result is saved.
If serverUrl = "" Then
  On Error Resume Next
  shell.Run "wscript.exe //B //Nologo """ & fso.BuildPath(scriptDir, "MedCore-Connection-Wizard.vbs") & """", 0, True
  On Error GoTo 0
  serverUrl = ReadServerUrl()
End If

If serverUrl = "" Then
  MsgBox "The MedCore server address is not configured yet." & vbCrLf & vbCrLf & _
    "Run ""MedCore Connection Wizard"" from the Start Menu (or from the program folder) " & _
    "and enter the server address shown by the administrator, for example:" & vbCrLf & _
    "192.168.1.10:3000", vbExclamation, "MK MedCore Client"
  WScript.Quit 1
End If

page = ""
If WScript.Arguments.Count > 0 Then
  page = Trim(CStr(WScript.Arguments(0)))
End If
Do While Left(page, 1) = "/"
  page = Mid(page, 2)
Loop

target = serverUrl
If page <> "" Then
  target = serverUrl & "/" & page
End If

On Error Resume Next
shell.Run target, 1, False
If Err.Number <> 0 Then
  MsgBox "Could not open the browser for:" & vbCrLf & target & vbCrLf & vbCrLf & _
    "Check that a default web browser is installed.", vbExclamation, "MK MedCore Client"
  WScript.Quit 1
End If
On Error GoTo 0
WScript.Quit 0

' ---------------------------------------------------------------------------
' Configuration
' ---------------------------------------------------------------------------

' Returns the saved server origin (for example http://192.168.1.10:3000) or "".
Function ReadServerUrl()
  Dim value, f
  value = ""
  On Error Resume Next
  If fso.FileExists(configPath) Then
    Set f = fso.OpenTextFile(configPath, 1, False)
    If Err.Number = 0 Then
      value = Trim(f.ReadLine)
      f.Close
    End If
    Err.Clear
  End If
  If value = "" Then
    value = CStr(shell.RegRead("HKCU\" & REG_PATH & "\ServerUrl"))
    If Err.Number <> 0 Then
      Err.Clear
      value = CStr(shell.RegRead("HKLM\" & REG_PATH & "\ServerUrl"))
      If Err.Number <> 0 Then
        Err.Clear
        value = ""
      End If
    End If
  End If
  On Error GoTo 0
  ReadServerUrl = NormalizeServerUrl(value)
End Function

' Accepts "192.168.1.10:3000", "http://192.168.1.10:3000/" or a host name and
' returns a clean http(s) origin, or "" when the value is not usable.
Function NormalizeServerUrl(raw)
  Dim value, lower, i, ch
  NormalizeServerUrl = ""
  value = Trim(CStr(raw))
  If value = "" Then Exit Function
  value = Replace(value, " ", "")
  lower = LCase(value)
  If Left(lower, 7) <> "http://" And Left(lower, 8) <> "https://" Then
    value = "http://" & value
    lower = LCase(value)
  End If
  ' Reject embedded credentials and non-URL characters.
  If InStr(value, "@") > 0 Then Exit Function
  For i = 1 To Len(value)
    ch = Mid(value, i, 1)
    If InStr("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.:/-_[]", ch) = 0 Then Exit Function
  Next
  Do While Right(value, 1) = "/"
    value = Left(value, Len(value) - 1)
  Loop
  If Len(value) <= Len("https://") Then Exit Function
  NormalizeServerUrl = value
End Function
