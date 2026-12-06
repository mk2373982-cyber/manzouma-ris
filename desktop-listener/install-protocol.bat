@echo off
setlocal EnableExtensions

echo ============================================================
echo   Manzouma RIS - Silent Zero-Download Word Protocol Installer
echo   Registers custom URL scheme: manzouma:// (via wscript.exe)
echo ============================================================
echo.

set "LISTENER_DIR=%~dp0"
if "%LISTENER_DIR:~-1%"=="\" set "LISTENER_DIR=%LISTENER_DIR:~0,-1%"
set "LISTENER_JS=%LISTENER_DIR%\listener.js"
set "LAUNCH_VBS=%LISTENER_DIR%\launch-silent.vbs"

if not exist "%LISTENER_JS%" (
  echo [ERROR] listener.js not found in "%LISTENER_DIR%"
  pause
  exit /b 1
)

if not exist "%LAUNCH_VBS%" (
  echo [ERROR] launch-silent.vbs not found in "%LISTENER_DIR%"
  pause
  exit /b 1
)

set "WSCRIPT_EXE=%SystemRoot%\System32\wscript.exe"
if not exist "%WSCRIPT_EXE%" (
  set "WSCRIPT_EXE=wscript.exe"
)

for /f "delims=" %%I in ('where node.exe 2^>nul') do (
  set "NODE_EXE=%%I"
  goto :found_node
)

if exist "%ProgramFiles%\nodejs\node.exe" (
  set "NODE_EXE=%ProgramFiles%\nodejs\node.exe"
  goto :found_node
)

if exist "%LocalAppData%\Programs\nodejs\node.exe" (
  set "NODE_EXE=%LocalAppData%\Programs\nodejs\node.exe"
  goto :found_node
)

echo [ERROR] Node.js (node.exe) was not found. Please install Node.js 20+ first.
pause
exit /b 1

:found_node
echo Using Node.js:   "%NODE_EXE%"
echo Silent Launcher: "%LAUNCH_VBS%"
echo Listener Script: "%LISTENER_JS%"
echo.

> "%LISTENER_DIR%\node-path.txt" echo %NODE_EXE%

reg add "HKCU\Software\Classes\manzouma" /ve /d "URL:Manzouma RIS Word Protocol" /f >nul
if errorlevel 1 goto :reg_error
reg add "HKCU\Software\Classes\manzouma" /v "URL Protocol" /d "" /f >nul
if errorlevel 1 goto :reg_error
reg add "HKCU\Software\Classes\manzouma\DefaultIcon" /ve /d "\"%NODE_EXE%\",0" /f >nul
reg add "HKCU\Software\Classes\manzouma\shell\open\command" /ve /d "\"%WSCRIPT_EXE%\" //B //Nologo \"%LAUNCH_VBS%\" \"%%1\"" /f >nul
if errorlevel 1 goto :reg_error

echo [SUCCESS] Silent protocol manzouma:// registered via wscript.exe!
echo Word reports will now launch directly without any black CMD window.
echo.
if "%1"=="--silent" exit /b 0
pause
exit /b 0

:reg_error
echo [ERROR] Failed to write HKCU\Software\Classes\manzouma registry keys.
pause
exit /b 1
