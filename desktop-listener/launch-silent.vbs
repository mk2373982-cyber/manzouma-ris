Option Explicit

' ============================================================================
' Manzouma RIS - Silent Background Launcher for manzouma:// Word Protocol
' Runs node.exe listener.js completely hidden (window style 0, non-blocking)
' so no black CMD console window ever flashes for the radiologist.
' ============================================================================

If WScript.Arguments.Count < 1 Then
  WScript.Quit 1
End If

Dim fso, shell, scriptDir, listenerJs, nodePathFile, nodeExe, rawUrl, cleanUrl, cmd
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
listenerJs = fso.BuildPath(scriptDir, "listener.js")

If Not fso.FileExists(listenerJs) Then
  WScript.Quit 1
End If

rawUrl = Trim(WScript.Arguments(0))
' Strip surrounding or embedded double quotes for safe argument passing
cleanUrl = Replace(rawUrl, """", "")

If LCase(Left(cleanUrl, 11)) <> "manzouma://" Then
  WScript.Quit 1
End If

nodeExe = ""
nodePathFile = fso.BuildPath(scriptDir, "node-path.txt")
If fso.FileExists(nodePathFile) Then
  On Error Resume Next
  Dim ts
  Set ts = fso.OpenTextFile(nodePathFile, 1, False)
  If Err.Number = 0 Then
    nodeExe = Trim(Replace(Replace(ts.ReadAll(), vbCr, ""), vbLf, ""))
    ts.Close
  End If
  On Error GoTo 0
  If nodeExe <> "" And Not fso.FileExists(nodeExe) Then
    nodeExe = ""
  End If
End If

If nodeExe = "" Then
  Dim candidates(2), i, candidate
  candidates(0) = shell.ExpandEnvironmentStrings("%ProgramFiles%\nodejs\node.exe")
  candidates(1) = shell.ExpandEnvironmentStrings("%ProgramFiles(x86)%\nodejs\node.exe")
  candidates(2) = shell.ExpandEnvironmentStrings("%LocalAppData%\Programs\nodejs\node.exe")
  For i = 0 To UBound(candidates)
    candidate = candidates(i)
    If fso.FileExists(candidate) Then
      nodeExe = candidate
      Exit For
    End If
  Next
End If

If nodeExe = "" Then
  nodeExe = "node.exe"
End If

' Windows 7 / 8.1: skip Node's unsupported-OS refusal (NODE_SKIP_PLATFORM_CHECK)
' before spawning any Node runtime. Harmless on Windows 10/11.
On Error Resume Next
shell.Environment("PROCESS")("NODE_SKIP_PLATFORM_CHECK") = "1"
On Error GoTo 0

cmd = """" & nodeExe & """ """ & listenerJs & """ """ & cleanUrl & """"
shell.CurrentDirectory = scriptDir
shell.Run cmd, 0, False
WScript.Quit 0
