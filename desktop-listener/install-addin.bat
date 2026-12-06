@echo off
setlocal EnableExtensions

echo ============================================================
echo   Manzouma RIS - Smart Word Add-in Installer (Office.js)
echo   Registers Manzouma RIS Taskpane in Windows Registry (WEF)
echo ============================================================
echo.

set "SCRIPT_DIR=%~dp0"
if "%SCRIPT_DIR:~-1%"=="\" set "SCRIPT_DIR=%SCRIPT_DIR:~0,-1%"

set "SERVER_URL=http://localhost:3000"
if not "%~1"=="" (
  if /I not "%~1"=="--silent" (
    set "SERVER_URL=%~1"
  )
)

set "CATALOG_ID={7B6F9A30-8E2D-4C19-9F42-5D12E8A4C901}"
set "CATALOG_DIR=%LOCALAPPDATA%\ManzoumaRIS\word-addin-catalog"
set "TARGET_MANIFEST=%CATALOG_DIR%\manifest.xml"

if not exist "%CATALOG_DIR%" (
  mkdir "%CATALOG_DIR%" 2>nul
)

set "SOURCE_MANIFEST=%SCRIPT_DIR%\..\public\word-addin\manifest.xml"
if not exist "%SOURCE_MANIFEST%" (
  set "SOURCE_MANIFEST=%SCRIPT_DIR%\manifest.xml"
)

if exist "%SOURCE_MANIFEST%" (
  powershell.exe -NoProfile -NonInteractive -Command "$src = Get-Content -Raw -Encoding UTF8 '%SOURCE_MANIFEST%'; $out = $src.Replace('http://localhost:3000', '%SERVER_URL%'); Set-Content -Path '%TARGET_MANIFEST%' -Value $out -Encoding UTF8"
) else (
  powershell.exe -NoProfile -NonInteractive -Command "Invoke-WebRequest -UseBasicParsing -Uri '%SERVER_URL%/api/word-addin/manifest.xml?server_url=%SERVER_URL%' -OutFile '%TARGET_MANIFEST%'"
)

if not exist "%TARGET_MANIFEST%" (
  echo [ERROR] Could not prepare manifest.xml at "%TARGET_MANIFEST%".
  echo Make sure Manzouma RIS server is reachable at %SERVER_URL% or public\word-addin\manifest.xml exists.
  if /I not "%~1"=="--silent" if /I not "%~2"=="--silent" pause
  exit /b 1
)

echo Server Origin:   %SERVER_URL%
echo Manifest Saved:  "%TARGET_MANIFEST%"
echo.

REM 1. Register Office 16.0 / 2019 / 2021 / 365 Developer Sideloading Entry
reg add "HKCU\Software\Microsoft\Office\16.0\WEF\Developer" /v "%TARGET_MANIFEST%" /t REG_SZ /d "%TARGET_MANIFEST%" /f >nul
if errorlevel 1 goto :reg_error

REM 2. Register Trusted Catalog Folder Entry (Shared Folder / My Add-ins Menu)
reg add "HKCU\Software\Microsoft\Office\16.0\WEF\TrustedCatalogs\%CATALOG_ID%" /v "Id" /t REG_SZ /d "%CATALOG_ID%" /f >nul
if errorlevel 1 goto :reg_error
reg add "HKCU\Software\Microsoft\Office\16.0\WEF\TrustedCatalogs\%CATALOG_ID%" /v "Url" /t REG_SZ /d "%CATALOG_DIR%" /f >nul
if errorlevel 1 goto :reg_error
reg add "HKCU\Software\Microsoft\Office\16.0\WEF\TrustedCatalogs\%CATALOG_ID%" /v "Flags" /t REG_DWORD /d 1 /f >nul
if errorlevel 1 goto :reg_error

echo [SUCCESS] Manzouma RIS Word Add-in registered in Windows Registry!
echo Open Microsoft Word -> Home Tab -> click "مساعد الأشعة الذكي" (Manzouma RIS).
echo.
if /I "%~1"=="--silent" exit /b 0
if /I "%~2"=="--silent" exit /b 0
pause
exit /b 0

:reg_error
echo [ERROR] Failed to write Office WEF registry keys under HKCU\Software\Microsoft\Office\16.0\WEF.
if /I not "%~1"=="--silent" if /I not "%~2"=="--silent" pause
exit /b 1
