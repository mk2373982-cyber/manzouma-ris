@echo off
setlocal EnableExtensions

echo ============================================================
echo   Manzouma RIS - Zero-Download Word Protocol Installer
echo   Registers custom URL scheme: manzouma://
echo ============================================================
echo.

set "LISTENER_DIR=%~dp0"
if "%LISTENER_DIR:~-1%"=="\" set "LISTENER_DIR=%LISTENER_DIR:~0,-1%"
set "LISTENER_JS=%LISTENER_DIR%\listener.js"

if not exist "%LISTENER_JS%" (
  echo [ERROR] listener.js not found in "%LISTENER_DIR%"
  pause
  exit /b 1
)

for /f "delims=" %%I in ('where node.exe 2^>nul') do (
  set "NODE_EXE=%%I"
  goto :found_node
)

if exist "%ProgramFiles%\nodejs\node.exe" (
  set "NODE_EXE=%ProgramFiles%\nodejs\node.exe"
  goto :found_node
)

echo [ERROR] Node.js (node.exe) was not found. Please install Node.js 20+ first.
pause
exit /b 1

:found_node
echo Using Node.js: "%NODE_EXE%"
echo Listener Path: "%LISTENER_JS%"
echo.

reg add "HKCU\Software\Classes\manzouma" /ve /d "URL:Manzouma RIS Word Protocol" /f >nul
if errorlevel 1 goto :reg_error
reg add "HKCU\Software\Classes\manzouma" /v "URL Protocol" /d "" /f >nul
if errorlevel 1 goto :reg_error
reg add "HKCU\Software\Classes\manzouma\DefaultIcon" /ve /d "\"%NODE_EXE%\",0" /f >nul
reg add "HKCU\Software\Classes\manzouma\shell\open\command" /ve /d "\"%NODE_EXE%\" \"%LISTENER_JS%\" \"%%1\"" /f >nul
if errorlevel 1 goto :reg_error

echo [SUCCESS] Protocol manzouma:// registered successfully for current Windows user!
echo You can now click "Write Report (Word)" directly inside Manzouma RIS.
echo.
if "%1"=="--silent" exit /b 0
pause
exit /b 0

:reg_error
echo [ERROR] Failed to write HKCU\Software\Classes\manzouma registry keys.
pause
exit /b 1
