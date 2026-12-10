' ============================================================================
' MK MedCore — First-run Connection Wizard (Powered by MK)
' ----------------------------------------------------------------------------
'   1. First run (or --configure): Arabic InputBox wizard asks for the central
'      server IP/hostname and port, PROBES the server health endpoint, shows
'      clear Arabic error + recovery instructions on failure, and saves
'      %APPDATA%\MedCore\client-config.json (server_ip, server_port, server_url).
'   2. Later runs: read the saved address, verify health, then open the UI.
'   3. If the saved server is unreachable, offer to re-enter the address.
'   4. After a successful save, register the Microsoft Word add-in for this
'      user when install-addin.bat ships next to this script.
' No Node.js, no terminal, no manual commands are ever required.
' ============================================================================

Option Explicit

Const HEALTH_PATH = "/api/health?fast=1"
Const DEFAULT_PORT = "3000"

Dim fso, shell, scriptDir, configDir, configPath, serverIp, serverPort, serverUrl
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
configDir = shell.ExpandEnvironmentStrings("%APPDATA%") & "\MedCore"
configPath = configDir & "\client-config.json"

Dim forceConfigure
forceConfigure = False
If WScript.Arguments.Count > 0 Then
  If LCase(WScript.Arguments(0)) = "--configure" Then forceConfigure = True
End If

serverIp = ""
serverPort = DEFAULT_PORT
LoadConfig
serverUrl = BuildUrl(serverIp, serverPort)

' --- Already configured? Verify the saved server before opening the UI. -----
If (Not forceConfigure) And (serverIp <> "") Then
  If ProbeServer(serverIp, serverPort) Then
    OpenUi serverUrl
    WScript.Quit 0
  End If
  Dim offlineAnswer
  offlineAnswer = MsgBox( _
    "لا يمكن الوصول إلى خادم MedCore المحفوظ:" & vbCrLf & serverUrl & vbCrLf & vbCrLf & "خطوات الاسترداد:" & vbCrLf & _
    "1) تأكد من تشغيل الخادم المركزي (MK MedCore Server)." & vbCrLf & _
    "2) تحقق من سلامة كابل الشبكة أو الواي فاي." & vbCrLf & _
    "3) تأكد من صحة عنوان IP والمنفذ المحفوظين." & vbCrLf & _
    "4) أعد تشغيل خدمة MedCoreService على الخادم." & vbCrLf & vbCrLf & _
    "هل تريد إدخال عنوان خادم صحيح الآن؟", _
    vbExclamation + vbYesNo, "MedCore — خطأ في الاتصال بالخادم")
  If offlineAnswer = vbNo Then WScript.Quit 1
End If

' --------------------------- Wizard loop ------------------------------------
Do
  Dim ipInput, portInput
  ipInput = InputBox( _
    "معالج الاتصال الأول — أدخل عنوان الخادم المركزي على الشبكة المحلية." & vbCrLf & vbCrLf & _
    "مثال: 192.168.1.100 أو اسم الجهاز Server-PC" & vbCrLf & vbCrLf & _
    "تجده في: الإدارة ← الخادم والنظام ← عناوين الاتصال.", _
    "MedCore — إعداد الاتصال بالخادم", serverIp)
  ipInput = Trim(ipInput)
  If ipInput = "" Then
    If MsgBox("لم يتم إدخال عنوان الخادم. هل تريد المحاولة مرة أخرى؟", vbQuestion + vbYesNo, "MedCore") = vbNo Then WScript.Quit 1
  Else
    portInput = InputBox( _
      "أدخل رقم منفذ الخادم (الافتراضي " & DEFAULT_PORT & "):", _
      "MedCore — إعداد الاتصال بالخادم", serverPort)
    portInput = Trim(portInput)
    If portInput = "" Then portInput = DEFAULT_PORT
    If (Not IsNumeric(portInput)) Or (CLng(portInput) < 1) Or (CLng(portInput) > 65535) Then
      MsgBox "رقم منفذ غير صالح: """ & portInput & """. أعد المحاولة بقيمة بين 1 و 65535.", vbExclamation, "MedCore"
    ElseIf ProbeServer(ipInput, portInput) Then
      serverIp = ipInput
      serverPort = portInput
      serverUrl = BuildUrl(serverIp, serverPort)
      If SaveConfig() Then
        RegisterWordAddin serverUrl
        OpenUi serverUrl
        WScript.Quit 0
      Else
        MsgBox "تعذر حفظ عنوان الخادم في:" & vbCrLf & configPath & vbCrLf & vbCrLf & _
          "تأكد من صلاحيات الكتابة في مجلد بياناتك ثم أعد المحاولة.", vbCritical, "MedCore"
      End If
    Else
      Dim retryAnswer
      retryAnswer = MsgBox( _
        "تعذر الوصول إلى الخادم على:" & vbCrLf & serverUrl & vbCrLf & vbCrLf & "خطوات الاسترداد:" & vbCrLf & _
        "1) تأكد من تشغيل الخادم المركزي وأن المنفذ " & portInput & " مفتوح." & vbCrLf & _
        "2) تحقق من عنوان IP وأن الجهاز على نفس الشبكة." & vbCrLf & _
        "3) جرّب فتح العنوان من متصفح على نفس الجهاز." & vbCrLf & vbCrLf & _
        "هل تريد إعادة المحاولة بعنوان آخر؟", _
        vbExclamation + vbYesNo, "MedCore — تعذر الاتصال بالخادم")
      If retryAnswer = vbNo Then WScript.Quit 1
    End If
  End If
Loop

' ------------------------------- Helpers ------------------------------------

Function BuildUrl(ip, port)
  BuildUrl = "http://" & ip & ":" & port & "/"
End Function

Function ProbeServer(ip, port)
  ' True only when the real health endpoint answers HTTP 200 (short timeouts).
  Dim http, target
  ProbeServer = False
  target = "http://" & ip & ":" & port & HEALTH_PATH
  On Error Resume Next
  Set http = CreateObject("MSXML2.ServerXMLHTTP.6.0")
  http.setTimeouts 1000, 1000, 2500, 2500
  http.Open "GET", target, False
  http.SetRequestHeader "Cache-Control", "no-cache"
  http.Send
  If Err.Number = 0 Then
    If http.Status = 200 Then ProbeServer = True
  Else
    Err.Clear
  End If
  On Error GoTo 0
End Function

Sub LoadConfig()
  Dim content, re, matches, stream
  If Not fso.FileExists(configPath) Then Exit Sub
  On Error Resume Next
  Set stream = fso.OpenTextFile(configPath, 1)
  content = stream.ReadAll
  stream.Close
  If Err.Number <> 0 Then Err.Clear : Exit Sub
  On Error GoTo 0
  Set re = New RegExp
  re.Global = False
  re.IgnoreCase = True
  re.Pattern = """server_ip""\s*:\s*""([^""]*)"""
  Set matches = re.Execute(content)
  If matches.Count > 0 Then serverIp = matches(0).SubMatches(0)
  re.Pattern = """server_port""\s*:\s*""([^""]*)"""
  Set matches = re.Execute(content)
  If matches.Count > 0 Then
    If IsNumeric(matches(0).SubMatches(0)) Then serverPort = matches(0).SubMatches(0)
  End If
End Sub

Function SaveConfig()
  ' Simple ASCII-only JSON (IP/host and port are always ASCII).
  Dim content
  SaveConfig = False
  On Error Resume Next
  If Not fso.FolderExists(configDir) Then fso.CreateFolder(configDir)
  content = "{" & vbCrLf & _
    "  ""product"": ""MK-MedCore-Client""," & vbCrLf & _
    "  ""server_ip"": """ & serverIp & """," & vbCrLf & _
    "  ""server_port"": """ & serverPort & """," & vbCrLf & _
    "  ""server_url"": """ & serverUrl & """," & vbCrLf & _
    "  ""saved_at"": """ & Year(Now) & "-" & Right("0" & Month(Now), 2) & "-" & Right("0" & Day(Now), 2) & """" & vbCrLf & _
    "}" & vbCrLf
  Set stream = fso.CreateTextFile(configPath, True)
  stream.Write content
  stream.Close
  If Err.Number = 0 Then SaveConfig = True
  Err.Clear
  On Error GoTo 0
End Function

Sub RegisterWordAddin(url)
  ' Best effort: register the Office.js add-in manifest for this user.
  Dim bat
  bat = scriptDir & "\install-addin.bat"
  If fso.FileExists(bat) Then
    On Error Resume Next
    shell.Run "cmd.exe /c " & Chr(34) & bat & Chr(34) & " " & url & " --silent", 0, True
    On Error GoTo 0
  End If
End Sub

Sub OpenUi(url)
  shell.Run url, 1, False
End Sub
