Option Explicit

' ============================================================================
' MedCore Desktop Shortcut Launcher (Powered by MK)
' ----------------------------------------------------------------------------
' Zero-touch, zero black CMD window desktop launcher:
'
'   1. Probes whether the server already answers on port 3000
'      (GET /api/health, falling back to GET /).
'   2. If it is NOT running, starts it silently in the background:
'        a) MedCoreService (installed Windows service, hidden),
'        b) otherwise MedCore-Server.exe (window style 0 = SW_HIDE,
'           non-blocking, RIS_NO_AUTO_BROWSER=1), or node server.js as a
'           last-resort dev fallback -- never a visible console window.
'      Because the existing healthy instance is detected first, a second
'      copy is never launched, so no EADDRINUSE error can occur (the
'      server additionally has its own single-instance lock).
'   3. Waits (health poll loop, hard cap of 10 seconds) until the server
'      really responds BEFORE opening the UI, so the user never sees an
'      error page or a white screen.
'   4. Spawns a silent --watchdog supervisor that keeps the background
'      server alive: minimizing or closing the browser window never stops
'      the server, and if it ever stops the watchdog restarts it.
' ============================================================================

Const HEALTH_URL        = "http://127.0.0.1:3000/api/health?fast=1"
Const ROOT_URL          = "http://127.0.0.1:3000/"
Const APP_URL           = "http://localhost:3000/"
Const READY_TIMEOUT_MS  = 10000  ' Max 10 seconds waiting for the server
Const POLL_INTERVAL_MS  = 400    ' Health poll cadence while waiting
Const WATCHDOG_INTERVAL = 15000  ' Supervisor check every 15 seconds

Dim fso, shell, scriptDir, serverExe, serverJs
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
serverExe = fso.BuildPath(scriptDir, "MedCore-Server.exe")
serverJs  = fso.BuildPath(scriptDir, "server.js")

' --- Silent watchdog mode: keep supervising the background server forever ----
If WScript.Arguments.Count > 0 Then
  If LCase(WScript.Arguments(0)) = "--watchdog" Then
    RunWatchdog
    WScript.Quit 0
  End If
End If

' The server must never pop its own browser when the launcher starts it
' (the launcher itself opens the UI exactly once, after the health check).
' NODE_SKIP_PLATFORM_CHECK keeps the packaged Node runtime startable on
' Windows 7 / 8.1 (Node's unsupported-OS refusal); harmless on Windows 10/11.
On Error Resume Next
shell.Environment("PROCESS")("RIS_NO_AUTO_BROWSER") = "1"
shell.Environment("PROCESS")("NODE_SKIP_PLATFORM_CHECK") = "1"
On Error GoTo 0

Dim ready, answer
Do
  ' 1) Already running in the background? -> open the UI directly, and do
  '    NOT attempt to start a second copy (avoids EADDRINUSE entirely).
  ready = IsServerHealthy()

  ' 2) Not running? -> start it silently (hidden window, background process).
  If Not ready Then
    StartServerSilently
  End If

  ' 3) Wait until the server actually answers (max 10 seconds) before the
  '    interface is opened, so no error page / white screen is shown.
  If Not ready Then
    ready = WaitForServer(READY_TIMEOUT_MS)
  End If

  If ready Then Exit Do

  answer = MsgBox( _
    "The MedCore server did not respond within 10 seconds." & vbCrLf & vbCrLf & _
    "Make sure the MedCoreService is running and port 3000 is not blocked by another program, then click Retry.", _
    vbExclamation + vbRetryCancel, "MedCore")
  If answer <> vbRetry Then WScript.Quit 1
Loop

' 4) Keep the silent supervisor alive so the server is restarted automatically
'    if it ever stops (minimizing/closing windows never kills it).
EnsureWatchdog

' 5) Server is confirmed healthy -> open the interface.
'    An optional first argument opens a specific page on the same server (used
'    by the "server & network settings" and "LAN connection test" shortcuts,
'    for example "admin.html#system" or "connect.html"). Without it the home
'    page opens exactly as before.
Dim pagePath, targetUrl
targetUrl = APP_URL
If WScript.Arguments.Count > 0 Then
  If LCase(WScript.Arguments(0)) <> "--watchdog" Then
    pagePath = Trim(CStr(WScript.Arguments(0)))
    Do While Left(pagePath, 1) = "/"
      pagePath = Mid(pagePath, 2)
    Loop
    If pagePath <> "" Then
      If LCase(Left(pagePath, 7)) = "http://" Or LCase(Left(pagePath, 8)) = "https://" Then
        targetUrl = pagePath
      Else
        targetUrl = APP_URL & pagePath
      End If
    End If
  End If
End If
If targetUrl = APP_URL Then
  shell.Run APP_URL, 1, False
Else
  shell.Run targetUrl, 1, False
End If

' ============================================================================
' Helpers
' ============================================================================

Function ProbeUrl(url)
  ' True when the given URL answers HTTP 200 (short timeouts, no proxy).
  Dim http
  ProbeUrl = False
  On Error Resume Next
  Set http = CreateObject("MSXML2.ServerXMLHTTP.6.0")
  http.setTimeouts 1000, 1000, 2000, 2000
  http.Open "GET", url, False
  http.SetRequestHeader "Cache-Control", "no-cache"
  http.Send
  If Err.Number = 0 Then
    If http.Status = 200 Then ProbeUrl = True
  Else
    Err.Clear
  End If
  On Error GoTo 0
End Function

Function IsServerHealthy()
  ' Primary: /api/health - Fallback: the home page itself.
  IsServerHealthy = ProbeUrl(HEALTH_URL)
  If Not IsServerHealthy Then
    IsServerHealthy = ProbeUrl(ROOT_URL)
  End If
End Function

Function WaitForServer(timeoutMs)
  ' Polls the health check until the server responds or the cap is reached.
  Dim startedAt
  WaitForServer = False
  startedAt = Now
  Do
    If IsServerHealthy() Then
      WaitForServer = True
      Exit Function
    End If
    If DateDiff("s", startedAt, Now) * 1000 >= timeoutMs Then Exit Do
    WScript.Sleep POLL_INTERVAL_MS
  Loop
  WaitForServer = IsServerHealthy()
End Function

Sub StartServerSilently()
  ' 1) Preferred: the installed Windows service (silent + auto-recovery).
  On Error Resume Next
  shell.Run "sc.exe start MedCoreService", 0, True
  On Error GoTo 0
  WScript.Sleep 400
  If IsServerHealthy() Then Exit Sub

  ' 2) Packaged closed binary: hidden (window style 0), non-blocking,
  '    detached from this launcher so minimizing/closing windows can never
  '    stop it, and no black CMD window is ever shown.
  If fso.FileExists(serverExe) Then
    shell.CurrentDirectory = scriptDir
    shell.Run Chr(34) & serverExe & Chr(34), 0, False
    Exit Sub
  End If

  ' 3) Dev fallback: run `node server.js` fully hidden (no console window).
  If fso.FileExists(serverJs) Then
    Dim nodeExe
    nodeExe = LocateNodeExecutable()
    If nodeExe <> "" Then
      shell.CurrentDirectory = scriptDir
      shell.Run Chr(34) & nodeExe & Chr(34) & " " & Chr(34) & serverJs & Chr(34), 0, False
    End If
  End If
End Sub

Function LocateNodeExecutable()
  ' Finds node.exe without requiring it to be on PATH (mirrors launch-silent.vbs).
  Dim candidates, i, candidate
  LocateNodeExecutable = ""
  candidates = Array( _
    shell.ExpandEnvironmentStrings("%ProgramFiles%\nodejs\node.exe"), _
    shell.ExpandEnvironmentStrings("%ProgramFiles(x86)%\nodejs\node.exe"), _
    shell.ExpandEnvironmentStrings("%LocalAppData%\Programs\nodejs\node.exe"))
  For i = 0 To UBound(candidates)
    candidate = candidates(i)
    If candidate <> "" And fso.FileExists(candidate) Then
      LocateNodeExecutable = candidate
      Exit Function
    End If
  Next
  If fso.FileExists("node.exe") Then LocateNodeExecutable = "node.exe"
End Function

Sub EnsureWatchdog()
  ' Starts exactly one hidden --watchdog supervisor for this launcher script.
  Dim wmi, procs, proc, cl, scriptName, found
  scriptName = LCase(fso.GetBaseName(WScript.ScriptFullName))
  found = False
  On Error Resume Next
  Set wmi = GetObject("winmgmts:\\.\root\cimv2")
  Set procs = wmi.ExecQuery("SELECT CommandLine FROM Win32_Process WHERE Name = 'wscript.exe'")
  For Each proc In procs
    cl = ""
    If Not IsNull(proc.CommandLine) Then cl = LCase(CStr(proc.CommandLine))
    If InStr(cl, "--watchdog") > 0 And InStr(cl, scriptName) > 0 Then
      found = True
      Exit For
    End If
  Next
  On Error GoTo 0
  If Not found Then
    shell.Run "wscript.exe //B //Nologo """ & WScript.ScriptFullName & """ --watchdog", 0, False
  End If
End Sub

Sub RunWatchdog()
  ' Silent supervisor loop: if the server ever stops responding, bring it
  ' back up (service first, then the hidden binary). Exits cleanly once the
  ' product files have been removed (e.g. after uninstall).
  Do While fso.FileExists(WScript.ScriptFullName)
    If Not IsServerHealthy() Then
      StartServerSilently
      WaitForServer READY_TIMEOUT_MS
    End If
    WScript.Sleep WATCHDOG_INTERVAL
  Loop
End Sub
