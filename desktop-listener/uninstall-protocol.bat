@echo off
setlocal EnableExtensions

echo Removing manzouma:// URL protocol registration for current user...
reg delete "HKCU\Software\Classes\manzouma" /f >nul 2>&1
echo [DONE] manzouma:// protocol registration removed.
if "%1"=="--silent" exit /b 0
pause
exit /b 0
