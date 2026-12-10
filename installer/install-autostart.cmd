@echo off
REM MedCore — automatic start with Windows (portable deployments).
REM Right-click this file and choose "Run as administrator".
setlocal
set "SCRIPT_DIR=%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT_DIR%install-autostart.ps1" %*
set "EXIT_CODE=%ERRORLEVEL%"
echo.
if not "%EXIT_CODE%"=="0" (
  echo [MedCore] Automatic start setup failed with code %EXIT_CODE%.
) else (
  echo [MedCore] Automatic start is configured.
)
pause
exit /b %EXIT_CODE%
