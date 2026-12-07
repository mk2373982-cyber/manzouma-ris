Option Explicit

' MedCore Desktop Shortcut Launcher (Powered by MK)
' Ensures MedCoreService or MedCore-Server.exe is active on port 3000,
' then opens the system directly in the default browser with zero black CMD window.

Dim shell, http, url, appDir, serverExe
Set shell = CreateObject("WScript.Shell")
url = "http://localhost:3000/"

On Error Resume Next
Set http = CreateObject("MSXML2.ServerXMLHTTP.6.0")
http.setTimeouts 1200, 1200, 1200, 1200
http.Open "GET", "http://127.0.0.1:3000/api/health", False
http.Send

If Err.Number <> 0 Or http.Status <> 200 Then
  Err.Clear
  shell.Run "sc.exe start MedCoreService", 0, True
  WScript.Sleep 1500

  http.Open "GET", "http://127.0.0.1:3000/api/health", False
  http.Send
  If Err.Number <> 0 Or http.Status <> 200 Then
    Err.Clear
    appDir = Left(WScript.ScriptFullName, InStrRev(WScript.ScriptFullName, "\") - 1)
    serverExe = Chr(34) & appDir & "\MedCore-Server.exe" & Chr(34)
    shell.Run serverExe, 0, False
    WScript.Sleep 2000
  End If
End If

shell.Run url, 1, False
