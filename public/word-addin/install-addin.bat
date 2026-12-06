@echo off
setlocal EnableExtensions

set "SCRIPT_DIR=%~dp0"
if exist "%SCRIPT_DIR%..\..\desktop-listener\install-addin.bat" (
  call "%SCRIPT_DIR%..\..\desktop-listener\install-addin.bat" %*
  exit /b %ERRORLEVEL%
)

set "SERVER_URL=http://localhost:3000"
if not "%~1"=="" (
  if /I not "%~1"=="--silent" (
    set "SERVER_URL=%~1"
  )
)

set "CATALOG_ID={7B6F9A30-8E2D-4C19-9F42-5D12E8A4C901}"
set "CATALOG_DIR=%LOCALAPPDATA%\ManzoumaRIS\word-addin-catalog"
set "TARGET_MANIFEST=%CATALOG_DIR%\manifest.xml"

if not exist "%CATALOG_DIR%" mkdir "%CATALOG_DIR%" 2>nul
powershell.exe -NoProfile -NonInteractive -Command "$src = Get-Content -Raw -Encoding UTF8 '%SCRIPT_DIR%manifest.xml'; $out = $src.Replace('http://localhost:3000', '%SERVER_URL%'); Set-Content -Path '%TARGET_MANIFEST%' -Value $out -Encoding UTF8"

reg add "HKCU\Software\Microsoft\Office\16.0\WEF\Developer" /v "%TARGET_MANIFEST%" /t REG_SZ /d "%TARGET_MANIFEST%" /f >nul
reg add "HKCU\Software\Microsoft\Office\16.0\WEF\TrustedCatalogs\%CATALOG_ID%" /v "Id" /t REG_SZ /d "%CATALOG_ID%" /f >nul
reg add "HKCU\Software\Microsoft\Office\16.0\WEF\TrustedCatalogs\%CATALOG_ID%" /v "Url" /t REG_SZ /d "%CATALOG_DIR%" /f >nul
reg add "HKCU\Software\Microsoft\Office\16.0\WEF\TrustedCatalogs\%CATALOG_ID%" /v "Flags" /t REG_DWORD /d 1 /f >nul

echo [SUCCESS] Manzouma RIS Word Add-in registered in Windows Registry (%SERVER_URL%)!
if /I "%~1"=="--silent" exit /b 0
if /I "%~2"=="--silent" exit /b 0
pause
exit /b 0
