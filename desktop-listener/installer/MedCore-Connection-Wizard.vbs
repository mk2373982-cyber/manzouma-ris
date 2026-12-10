Option Explicit

' ============================================================================
' MK MedCore Client - server connection wizard
' ----------------------------------------------------------------------------
' A GUI dialog (no console window, no Node.js, no terminal) that asks for the
' central server address, tests it against /api/ping and saves it for every
' desktop shortcut on this workstation.
'
' Saved in %PROGRAMDATA%\MK MedCore Client\server-url.txt (readable by all users,
' writable by standard users so any clinician can re-run the wizard) and in
' HKCU\Software\MK\MedCoreClient\ServerUrl.
'
' ASCII only: wscript reads .vbs files with the system ANSI codepage.
' ============================================================================

Const CONFIG_FOLDER = "MK MedCore Client"
Const CONFIG_FILE   = "server-url.txt"
Const REG_PATH      = "Software\MK\MedCoreClient"
Const DEFAULT_HINT  = "192.168.1.10:3000"

Dim fso, shell, configPath, current, entered, serverUrl, answer

Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
configPath = fso.BuildPath(shell.ExpandEnvironmentStrings("%ProgramData%"), CONFIG_FOLDER & "\" & CONFIG_FILE)

current = ReadSavedUrl()
entered = InputBox( _
  "Enter the address of the MedCore server as given by the administrator." & vbCrLf & vbCrLf & _
  "Examples:" & vbCrLf & _
  "    192.168.1.10:3000" & vbCrLf & _
  "    http://medcore-server:3000" & vbCrLf & vbCrLf & _
  "Leave it empty and press Cancel to keep the current address.", _
  "MK MedCore Client - Server Connection", _
  IIf(current = "", DEFAULT_HINT, current))

If IsEmpty(entered) Then WScript.Quit 0
If Trim(CStr(entered)) = "" Then WScript.Quit 0

serverUrl = NormalizeServerUrl(entered)
If serverUrl = "" Then
  MsgBox "This address is not valid:" & vbCrLf & "    " & entered & vbCrLf & vbCrLf & _
    "Use the server IP address and port only, for example: 192.168.1.10:3000", _
    vbExclamation, "MK MedCore Client"
  WScript.Quit 1
End If

If Not ServerIsReachable(serverUrl) Then
  answer = MsgBox("The MedCore server did not answer at:" & vbCrLf & "    " & serverUrl & "/api/ping" & vbCrLf & vbCrLf & _
    "Check that:" & vbCrLf & _
    "    1. The server computer is switched on and MedCoreService is running." & vbCrLf & _
    "    2. This workstation is connected to the same clinic network." & vbCrLf & _
    "    3. The address and port are exactly as the administrator provided." & vbCrLf & _
    "    4. The Windows firewall on the server allows the MedCore port on the local network." & vbCrLf & vbCrLf & _
    "Save this address anyway?", _
    vbQuestion + vbYesNo, "MK MedCore Client")
  If answer <> vbYes Then WScript.Quit 1
End If

If SaveServerUrl(serverUrl) Then
  MsgBox "Saved. MedCore will open from:" & vbCrLf & "    " & serverUrl, _
    vbInformation, "MK MedCore Client"
  WScript.Quit 0
End If

MsgBox "The address could not be saved." & vbCrLf & vbCrLf & _
  "Run this wizard as an administrator, or copy the address manually to:" & vbCrLf & configPath, _
  vbExclamation, "MK MedCore Client"
WScript.Quit 1

' ---------------------------------------------------------------------------
' Helpers
' ---------------------------------------------------------------------------

Function IIf(condition, whenTrue, whenFalse)
  If condition Then
    IIf = whenTrue
  Else
    IIf = whenFalse
  End If
End Function

Function ReadSavedUrl()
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
  ReadSavedUrl = NormalizeServerUrl(value)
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

' True when GET <server>/api/ping answers 200 with the MedCore identity.
' WinHttp ships with Windows 7+ and supports explicit timeouts, so an
' unreachable server fails in seconds instead of hanging the wizard.
Function ServerIsReachable(serverUrl)
  Dim http, body
  ServerIsReachable = False
  On Error Resume Next
  Set http = CreateObject("MSXML2.ServerXMLHTTP.6.0")
  If Err.Number <> 0 Or http Is Nothing Then
    Err.Clear
    Exit Function
  End If
  http.setTimeouts 4000, 4000, 6000, 6000
  http.Open "GET", serverUrl & "/api/ping", False
  http.SetRequestHeader "Cache-Control", "no-cache"
  http.Send
  If Err.Number = 0 Then
    If http.Status = 200 Then
      body = LCase(CStr(http.responseText))
      If InStr(body, Chr(34) & "ok" & Chr(34) & ":true") > 0 Then
        ServerIsReachable = True
      End If
    End If
  Else
    Err.Clear
  End If
  On Error GoTo 0
End Function

' Saves the address to ProgramData (preferred) and HKCU (fallback / tooling).
Function SaveServerUrl(serverUrl)
  Dim folder, f
  SaveServerUrl = False
  On Error Resume Next
  folder = fso.GetParentFolderName(configPath)
  If Not fso.FolderExists(folder) Then fso.CreateFolder folder
  Set f = fso.CreateTextFile(configPath, True)
  If Err.Number = 0 Then
    f.WriteLine serverUrl
    f.Close
    SaveServerUrl = True
  Else
    Err.Clear
  End If
  shell.RegWrite "HKCU\" & REG_PATH & "\ServerUrl", serverUrl, "REG_SZ"
  If Err.Number <> 0 Then Err.Clear
  On Error GoTo 0
  ' A registry write alone is still usable by the shortcuts.
  If Not SaveServerUrl Then
    On Error Resume Next
    SaveServerUrl = (LCase(CStr(shell.RegRead("HKCU\" & REG_PATH & "\ServerUrl"))) = LCase(serverUrl))
    If Err.Number <> 0 Then
      Err.Clear
      SaveServerUrl = False
    End If
    On Error GoTo 0
  End If
End Function
