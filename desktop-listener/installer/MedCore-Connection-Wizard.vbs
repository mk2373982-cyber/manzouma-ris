Option Explicit

' ============================================================================
' MK MedCore Client - server connection wizard
' ----------------------------------------------------------------------------
' Asks for the central server address, proves that the machine at that address
' really is a MedCore server (/api/ping identity), and saves it for every
' desktop shortcut on this workstation.
'
' SECURITY: the server address decides where clinicians type their passwords,
' so only administrators may change it. It is stored in exactly one place:
'
'   HKLM\Software\MK\MedCoreClient\ServerUrl
'
' HKLM is readable by every user and writable only by administrators, so the
' desktop shortcuts work for clinicians without elevation while no standard user
' can redirect the workstation. The wizard therefore requests elevation (UAC)
' when it is started by a standard user, and HKCU is never read or written.
'
' ASCII only: wscript reads .vbs files with the system ANSI codepage.
' ============================================================================

Const REG_PATH      = "Software\MK\MedCoreClient"
Const REG_VALUE     = "ServerUrl"
Const DEFAULT_HINT  = "https://medcore.example.local"

Dim shell, current, entered, serverUrl, answer, ping

Set shell = CreateObject("WScript.Shell")

' Only an administrator may change the shared server address. Re-launch this
' script elevated (the user sees the standard UAC prompt) and exit quietly.
If Not IsElevated() Then
  RelaunchElevated
  WScript.Quit 0
End If

current = ReadSavedUrl()
entered = InputBox( _
  "Enter the address of the MedCore server as given by the administrator." & vbCrLf & vbCrLf & _
  "HTTPS example:" & vbCrLf & _
  "    https://medcore.example.local" & vbCrLf & vbCrLf & _
  "Unencrypted HTTP is allowed only for a private IPv4 address after signed site risk acceptance." & vbCrLf & vbCrLf & _
  "Leave it empty and choose OK/Cancel to keep the current address.", _
  "MK MedCore Client - Server Connection", _
  IIf(current = "", DEFAULT_HINT, current))

If IsEmpty(entered) Then WScript.Quit 0
If Trim(CStr(entered)) = "" Then WScript.Quit 0

serverUrl = NormalizeServerUrl(entered)
If serverUrl = "" Then
  MsgBox "This address is not valid:" & vbCrLf & "    " & entered & vbCrLf & vbCrLf & _
    "Use an HTTPS origin such as https://medcore.example.local." & vbCrLf & _
    "For an approved LAN HTTP exception, enter an explicit private IPv4 URL such as http://192.168.1.10:3000." & vbCrLf & _
    "No folders, no spaces, no user name and password.", _
    vbExclamation, "MK MedCore Client"
  WScript.Quit 1
End If

ping = PingServer(serverUrl)
If ping = 2 Then
  ' Something answered but it is not MedCore: saving it would send clinician
  ' credentials to an unknown machine, so this is refused outright.
  MsgBox "A server answered at:" & vbCrLf & "    " & serverUrl & vbCrLf & vbCrLf & _
    "but it is not a MedCore server, so the address was NOT saved." & vbCrLf & vbCrLf & _
    "Check the address with your administrator (a MedCore server answers " & _
    serverUrl & "/api/ping with its MedCore identity).", _
    vbCritical, "MK MedCore Client"
  WScript.Quit 1
End If

If ping = 0 Then
  MsgBox "The MedCore server did not prove its identity at:" & vbCrLf & "    " & serverUrl & "/api/ping" & vbCrLf & vbCrLf & _
    "The address was NOT saved. Check that MedCore is running, the DNS name and port are correct, and the HTTPS certificate is trusted." & vbCrLf & _
    "Do not bypass this check. Ask the network administrator to configure the local TLS proxy and retry.", _
    vbExclamation, "MK MedCore Client"
  WScript.Quit 1
End If

If LCase(Left(serverUrl, 7)) = "http://" Then
  If Not IsPrivateHttpOrigin(serverUrl) Then
    MsgBox "Direct HTTP is allowed only to a private IPv4 address. This public or unrecognized address was NOT saved." & vbCrLf & vbCrLf & _
      "Use a trusted HTTPS origin instead.", vbCritical, "MK MedCore Client"
    WScript.Quit 1
  End If
  answer = MsgBox("SECURITY WARNING: this is an unencrypted HTTP connection." & vbCrLf & vbCrLf & _
    "Anyone able to observe or alter traffic on this clinic network could read patient data, capture session cookies, or modify requests." & vbCrLf & vbCrLf & _
    "Continue only if the facility has completed and signed docs/LAN-HTTP-RISK-ACCEPTANCE.md and approved this exact private network." & vbCrLf & _
    "Have you verified the signed site approval and do you accept this risk?", _
    vbExclamation + vbYesNo, "MK MedCore Client - Unencrypted HTTP")
  If answer <> vbYes Then WScript.Quit 1
End If

If SaveServerUrl(serverUrl) Then
  MsgBox "Saved for every user of this workstation. MedCore will open from:" & vbCrLf & "    " & serverUrl, _
    vbInformation, "MK MedCore Client"
  WScript.Quit 0
End If

MsgBox "The address could not be saved." & vbCrLf & vbCrLf & _
  "Run the wizard as an administrator (approve the Windows prompt) and try again." & vbCrLf & _
  "Location: HKLM\" & REG_PATH & "\" & REG_VALUE, _
  vbExclamation, "MK MedCore Client"
WScript.Quit 1

' ---------------------------------------------------------------------------
' Elevation
' ---------------------------------------------------------------------------

' True when the account may write the machine-wide configuration (HKLM).
' Writing a throw-away value is the only reliable check that does not depend on
' the locale, on "net session" output or on the ProgramData ACL layout.
Function IsElevated()
  IsElevated = False
  On Error Resume Next
  shell.RegWrite "HKLM\" & REG_PATH & "\ElevationProbe", "1", "REG_SZ"
  If Err.Number = 0 Then
    IsElevated = True
    shell.RegDelete "HKLM\" & REG_PATH & "\ElevationProbe"
  End If
  Err.Clear
  On Error GoTo 0
End Function

Sub RelaunchElevated()
  Dim app, args
  On Error Resume Next
  Set app = CreateObject("Shell.Application")
  args = "//B //Nologo """ & WScript.ScriptFullName & """ /elevated"
  app.ShellExecute "wscript.exe", args, "", "runas", 1
  If Err.Number <> 0 Then
    Err.Clear
    MsgBox "Changing the MedCore server address requires administrator approval." & vbCrLf & vbCrLf & _
      "Ask the clinic administrator to open ""MedCore Connection Wizard"" " & _
      "and approve the Windows prompt.", vbExclamation, "MK MedCore Client"
  End If
  On Error GoTo 0
End Sub

' ---------------------------------------------------------------------------
' Configuration (single precedence shared with Open-MedCore-Client.vbs)
' ---------------------------------------------------------------------------

' The machine-wide value is the single source of truth.
Function ReadSavedUrl()
  ReadSavedUrl = NormalizeServerUrl(ReadRegistry())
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

' Saved, then read back: a write that silently did nothing must be reported as a
' failure instead of a success dialog.
Function SaveServerUrl(origin)
  Dim verification
  SaveServerUrl = False
  verification = ""
  On Error Resume Next
  shell.RegWrite "HKLM\" & REG_PATH & "\" & REG_VALUE, origin, "REG_SZ"
  If Err.Number = 0 Then verification = ReadRegistry()
  If Err.Number <> 0 Then Err.Clear
  On Error GoTo 0
  SaveServerUrl = (LCase(verification) = LCase(origin))
End Function

' ---------------------------------------------------------------------------
' URL validation: a strict http(s) origin, never a path, query or credentials
' ---------------------------------------------------------------------------

' Accepts an HTTPS origin, or explicit private HTTP for a signed risk exception.
' A bare host defaults to HTTPS; returns a clean scheme://host[:port] origin.
Function NormalizeServerUrl(raw)
  Dim value, scheme, rest, hostPart, portPart, closeBracket, colonPos
  NormalizeServerUrl = ""
  value = Trim(CStr(raw))
  If value = "" Then Exit Function
  If InStr(value, " ") > 0 Or InStr(value, vbTab) > 0 Then Exit Function

  scheme = "https://"
  rest = value
  If LCase(Left(value, 7)) = "http://" Then
    scheme = "http://"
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
  ' An origin has no path, query, fragment or embedded credentials.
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

' Direct HTTP is never accepted for a DNS/public host. Require an explicit
' RFC1918 or loopback IPv4 literal, then require an administrator risk prompt.
Function IsPrivateHttpOrigin(origin)
  Dim rest, host, colonPos, octets, first, second, i
  IsPrivateHttpOrigin = False
  If LCase(Left(origin, 7)) <> "http://" Then Exit Function
  rest = Mid(origin, 8)
  If Left(rest, 1) = "[" Then Exit Function
  colonPos = InStr(rest, ":")
  If colonPos > 0 Then host = Left(rest, colonPos - 1) Else host = rest
  If Not Matches(host, "^[0-9]{1,3}(\.[0-9]{1,3}){3}$") Then Exit Function
  octets = Split(host, ".")
  If UBound(octets) <> 3 Then Exit Function
  For i = 0 To 3
    If CLng(octets(i)) < 0 Or CLng(octets(i)) > 255 Then Exit Function
  Next
  first = CLng(octets(0))
  second = CLng(octets(1))
  IsPrivateHttpOrigin = (first = 10) Or (first = 127) Or _
    (first = 192 And second = 168) Or (first = 172 And second >= 16 And second <= 31)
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

' ---------------------------------------------------------------------------
' Reachability + identity
' ---------------------------------------------------------------------------

' 0 = no answer, 1 = MedCore confirmed, 2 = something else answered.
' MSXML2.ServerXMLHTTP supports explicit timeouts, so an unreachable server
' fails in seconds instead of hanging the wizard.
Function PingServer(origin)
  Dim http, body
  PingServer = 0
  On Error Resume Next
  Set http = CreateObject("MSXML2.ServerXMLHTTP.6.0")
  If Err.Number <> 0 Or http Is Nothing Then
    Err.Clear
    Exit Function
  End If
  http.setTimeouts 4000, 4000, 6000, 6000
  http.Open "GET", origin & "/api/ping", False
  http.SetRequestHeader "Cache-Control", "no-cache"
  http.Send
  If Err.Number = 0 Then
    If http.Status = 200 Then
      body = CStr(http.responseText)
      If Matches(body, """app""\s*:\s*""medcore""") And Matches(body, """ok""\s*:\s*true") Then
        PingServer = 1
      Else
        PingServer = 2
      End If
    Else
      ' Any other status (server still starting, proxy error page) carries no
      ' identity proof. The caller fails closed and never saves this address.
      PingServer = 0
    End If
  Else
    Err.Clear
    PingServer = 0
  End If
  On Error GoTo 0
End Function
