@echo off
setlocal EnableExtensions

set "CATALOG_ID={7B6F9A30-8E2D-4C19-9F42-5D12E8A4C901}"
set "TARGET_MANIFEST=%LOCALAPPDATA%\ManzoumaRIS\word-addin-catalog\manifest.xml"

reg delete "HKCU\Software\Microsoft\Office\16.0\WEF\Developer" /v "%TARGET_MANIFEST%" /f >nul 2>nul
reg delete "HKCU\Software\Microsoft\Office\16.0\WEF\TrustedCatalogs\%CATALOG_ID%" /f >nul 2>nul

echo [SUCCESS] Manzouma RIS Word Add-in unregistered from Windows Registry.
if /I "%~1"=="--silent" exit /b 0
pause
exit /b 0
