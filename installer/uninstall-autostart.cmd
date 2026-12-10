@echo off
REM MedCore — remove the automatic start registration (medical data is kept).
setlocal
set "SCRIPT_DIR=%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT_DIR%uninstall-autostart.ps1" %*
echo.
pause
