Option Explicit

' ============================================================================
' MK MedCore Client - desktop shortcut launcher
' ----------------------------------------------------------------------------
' Opens a page on the central MedCore server in the default browser using the
' administrator-managed server address. Nothing is installed or started here:
' this is a client workstation and the server runs elsewhere.
'
' Usage (from a shortcut):
'   wscript.exe //B //Nologo Open-MedCore-Client.vbs ""            -> home page
'   wscript.exe //B //Nologo Open-MedCore-Client.vbs "doctor.html" -> valid LAN
'
' Configuration precedence (identical to MedCore-Connection-Wizard.vbs):
'   1. HKLM\Software\MK\MedCoreClient\ServerUrl   (administrators only)
'   2. %PROGRAMDATA%\MK MedCore Client\server-url.txt
' HKCU is deliberately ignored: a per-user value could redirect every clinician
' on this workstation to an unknown server without administrator approval.
'
' ASCII only: wscript reads .vbs files with the system ANSI codepage.
' ============================================================================

Const CONFIG_FOLDER = "MK MedCore Client"
Const CONFIG_FILE   = "server-url.txt"
Const REG_PATH      = "Software\MK\MedCoreClient"
Const REG_VALUE     = "ServerUrl"

Dim fso, shell, scriptDir, configPath, serverUrl, page, target

Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
configPath = fso.BuildPath(fso.BuildPath(shell.ExpandEnvironmentStrings("%ProgramData%"), CONFIG_FOLDER), CONFIG_FILE)

serverUrl = ReadServerUrl()

' First run on a fresh workstation: the wizard asks for the server address and
' proves the identity of the server. It is a GUI dialog (no console window) and
' requests administrator approval itself, because only administrators may change
' the shared address.
If serverUrl = "" Then
  On Error Resume Next
  shell.Run "wscript.exe //B //Nologo """ & fso.BuildPath(scriptDir, "MedCore-Connection-Wizard.vbs") & """", 0, True
  On Error GoTo 0
  serverUrl = ReadServerUrl()
End If

If serverUrl = "" Then
  MsgBox "The MedCore server address is not configured on this workstation yet." & vbCrLf & vbCrLf & _
    "Ask the clinic administrator to run ""MedCore Connection Wizard"" from the Start Menu " & _
    "(Windows will ask for administrator approval) and enter the address, for example:" & vbCrLf & _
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
' Only a plain relative page inside the MedCore application is accepted, so a
' shortcut can never be turned into a redirect to another host or scheme.
If page <> "" Then
  If Not Matches(page, "^[0-9A-Za-z._~/-]+$") Then page = ""
End If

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
' Configuration (single precedence shared with the connection wizard)
' ---------------------------------------------------------------------------

Function ReadServerUrl()
  Dim value
  value = ReadRegistry()
  If NormalizeServerUrl(value) = "" Then value = ReadConfigFile()
  ReadServerUrl = NormalizeServerUrl(value)
End Function

Function ReadRegistry()
  Dim value
  value = ""
  On Error Resume Next
  value = CStr(shell.RegRead("HKLM\" & REG_PATH & "\" & REG_VALUE))
  If Err.Number <> 0 Then
    Err.Clear
    value = ""
  End If
  On Error GoTo 0
  ReadRegistry = value
End Function

Function ReadConfigFile()
  Dim value, stream
  value = ""
  On Error Resume Next
  If fso.FileExists(configPath) Then
    Set stream = fso.OpenTextFile(configPath, 1, False)
    If Err.Number = 0 Then
      value = Trim(stream.ReadLine)
      stream.Close
    End If
    Err.Clear
  End If
  On Error GoTo 0
  ReadConfigFile = value
End Function

' Accepts "192.168.1.10:3000", "http://192.168.1.10:3000/" or a host name and
' returns a clean http(s) origin, or "" when the value is not a usable origin.
' Kept byte-for-byte compatible with the wizard's rules.
Function NormalizeServerUrl(raw)
  Dim value, scheme, rest, hostPart, portPart, closeBracket, colonPos
  NormalizeServerUrl = ""
  value = Trim(CStr(raw))
  If value = "" Then Exit Function
  If InStr(value, " ") > 0 Or InStr(value, vbTab) > 0 Then Exit Function

  scheme = "http://"
  rest = value
  If LCase(Left(value, 7)) = "http://" Then
    rest = Mid(value, 8)
  ElseIf LCase(Left(value, 8)) = "https://" Then
    scheme = "https://"
    rest = Mid(value, 9)
  ElseIf InStr(value, "://") > 0 Then
    Exit Function
  End If

  Do While Right(rest, 1) = "/"
    rest = Left(rest, Len(rest) - 1)
  Loop
  If rest = "" Then Exit Function
  If InStr(rest, "/") > 0 Then Exit Function
  If InStr(rest, "?") > 0 Then Exit Function
  If InStr(rest, "#") > 0 Then Exit Function
  If InStr(rest, "@") > 0 Then Exit Function
  If InStr(rest, "\") > 0 Then Exit Function

  hostPart = rest
  portPart = ""
  If Left(rest, 1) = "[" Then
    closeBracket = InStr(rest, "]")
    If closeBracket = 0 Then Exit Function
    hostPart = Left(rest, closeBracket)
    If closeBracket < Len(rest) Then
      If Mid(rest, closeBracket + 1, 1) <> ":" Then Exit Function
      portPart = Mid(rest, closeBracket + 2)
      If portPart = "" Then Exit Function
    End If
    If Not Matches(Mid(hostPart, 2, Len(hostPart) - 2), "^[0-9A-Fa-f:.]+$") Then Exit Function
  Else
    colonPos = InStr(rest, ":")
    If colonPos > 0 Then
      hostPart = Left(rest, colonPos - 1)
      portPart = Mid(rest, colonPos + 1)
      If portPart = "" Then Exit Function
      If InStr(portPart, ":") > 0 Then Exit Function
    End If
    If Len(hostPart) = 0 Or Len(hostPart) > 253 Then Exit Function
    If Not Matches(hostPart, "^[0-9A-Za-z]([0-9A-Za-z-]{0,61}[0-9A-Za-z])?(\.[0-9A-Za-z]([0-9A-Za-z-]{0,61}[0-9A-Za-z])?)*$") Then Exit Function
  End If

  If portPart <> "" Then
    If Not Matches(portPart, "^[0-9]{1,5}$") Then Exit Function
    If CLng(portPart) < 1 Or CLng(portPart) > 65535 Then Exit Function
    NormalizeServerUrl = scheme & hostPart & ":" & portPart
  Else
    NormalizeServerUrl = scheme & hostPart
  End If
End Function

Function Matches(text, pattern)
  Dim re
  Matches = False
  On Error Resume Next
  Set re = New RegExp
  re.Pattern = pattern
  re.IgnoreCase = True
  re.Global = False
  Matches = re.Test(text)
  If Err.Number <> 0 Then
    Err.Clear
    Matches = False
  End If
  On Error GoTo 0
End Function
