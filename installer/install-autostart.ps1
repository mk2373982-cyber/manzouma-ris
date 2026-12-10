<#
.SYNOPSIS
    Registers MedCore as a Windows scheduled task that starts with Windows,
    before any user logs in, and restarts automatically after a crash.

.DESCRIPTION
    Use this script when MedCore is deployed as a portable copy (no Inno Setup
    installer / no Windows service). The task runs as SYSTEM at system startup
    with highest privileges, so staff never need to open a terminal or log in.

    The script is idempotent: running it again replaces the previous task.

.PARAMETER InstallDir
    Folder containing MedCore-Server.exe (or server.js for a source install).
    Defaults to the folder this script is placed in.

.PARAMETER Port
    TCP port MedCore listens on. Default 3000.

.PARAMETER TaskName
    Scheduled task name. Default MedCoreServer.

.PARAMETER AllowNonAdminWritable
    The task runs as SYSTEM, so its executable must not be writable by standard
    users (otherwise any user could replace server.js and gain SYSTEM at boot).
    The script refuses user-writable install folders unless this switch is used.

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File install-autostart.ps1 -Port 3000
#>
param(
    [string]$InstallDir = $PSScriptRoot,
    [int]$Port = 3000,
    [string]$TaskName = "MedCoreServer",
    [switch]$AllowNonAdminWritable
)

$ErrorActionPreference = "Stop"

function Write-Step([string]$Message) {
    Write-Host "[MedCore] $Message"
}

if (-not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Error "This script must run as Administrator (right-click -> Run as administrator)."
    exit 1
}

$InstallDir = (Resolve-Path $InstallDir).Path
$serverExe = Join-Path $InstallDir "MedCore-Server.exe"
$serverJs = Join-Path $InstallDir "server.js"

# SYSTEM runs whatever sits in this folder: refuse a user-writable location
# unless the administrator explicitly accepts the risk.
function Test-NonAdminWritable([string]$Path) {
    try {
        $acl = [System.IO.Directory]::GetAccessControl($Path)
        # Well-known SIDs, so localized Windows names still match:
        # Everyone, Users, Authenticated Users.
        $weakSids = @('S-1-1-0', 'S-1-5-32-545', 'S-1-5-11')
        foreach ($rule in $acl.Access) {
            if ($rule.AccessControlType -ne 'Allow') { continue }
            $sid = ''
            try { $sid = $rule.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value } catch { $sid = '' }
            if ($weakSids -notcontains $sid) { continue }
            $rights = [string]$rule.FileSystemRights
            if ($rights -match 'Write|Modify|FullControl') { return $true }
        }
        return $false
    } catch {
        # An unreadable/unsupported ACL is not evidence that the directory is
        # safe for a SYSTEM startup task. Refuse by default rather than fail open.
        return $true
    }
}

if ((Test-NonAdminWritable $InstallDir) -and (-not $AllowNonAdminWritable)) {
    Write-Error ("The install folder '$InstallDir' is writable by standard users. A SYSTEM task must never run code from such a folder. " +
        "Move MedCore to a folder only administrators can write (for example C:\MedCore), or grant Administrators/SYSTEM write access and remove Users, " +
        "or re-run with -AllowNonAdminWritable after accepting the risk.")
    exit 1
}
if (Test-NonAdminWritable $InstallDir) {
    Write-Warning "Install folder is writable by standard users; SYSTEM startup was configured anyway (-AllowNonAdminWritable)."
}

$hasExe = Test-Path $serverExe
$hasJs = Test-Path $serverJs
if (-not $hasExe -and -not $hasJs) {
    Write-Error "MedCore-Server.exe (or server.js) was not found in $InstallDir."
    exit 1
}

# Portable/scheduled-task deployments do not run through Inno Setup, so apply
# the same SYSTEM/Administrators-only ACL policy before creating or starting a
# SYSTEM task. This protects the storage pointer, migration journal, logs and
# default data root even when the server was installed without the MSI-style
# installer. Fail closed if the shared ACL migration script is missing/fails.
$aclScript = Join-Path $PSScriptRoot "secure-data-acls.ps1"
if (-not (Test-Path -LiteralPath $aclScript -PathType Leaf)) {
    throw "Required MedCore data ACL script was not found: $aclScript"
}
$programData = [System.Environment]::GetFolderPath([System.Environment+SpecialFolder]::CommonApplicationData)
$medCoreDataRoot = Join-Path $programData "MedCore"
$windowsPowerShell = Join-Path $PSHOME "powershell.exe"
Write-Step "Restricting MedCore data, configuration and service-control files to SYSTEM and Administrators."
& $windowsPowerShell -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass `
    -File $aclScript -Root $medCoreDataRoot
if ($LASTEXITCODE -ne 0) {
    throw "MedCore data ACL hardening failed (exit code $LASTEXITCODE); no SYSTEM task was registered."
}

$launcher = Join-Path $InstallDir "medcore-autostart.cmd"
if ($hasExe) {
    $launchLine = '"%~dp0MedCore-Server.exe"'
} else {
    $node = (Get-Command node.exe -ErrorAction SilentlyContinue)
    if ($null -eq $node) {
        Write-Error "server.js was found in $InstallDir but node.exe is not on PATH."
        exit 1
    }
    $launchLine = '"' + $node.Source + '" "%~dp0server.js"'
}

# The scheduled task must receive PORT (plus service-mode flags) exactly like the
# Windows service host does; New-ScheduledTaskAction cannot set environment
# variables, so a tiny launcher carries them.
$launcherText = @"
@echo off
rem Generated by install-autostart.ps1 - do not edit.
setlocal
set "PORT=$Port"
set "MEDCORE_SERVICE_MODE=1"
set "RIS_NO_AUTO_BROWSER=1"
cd /d "%~dp0"
$launchLine
"@
Set-Content -Path $launcher -Value $launcherText -Encoding ASCII

$action = New-ScheduledTaskAction -Execute $launcher -WorkingDirectory $InstallDir

$trigger = New-ScheduledTaskTrigger -AtStartup
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -StartWhenAvailable -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
$principal = New-ScheduledTaskPrincipal -UserId "SYSTEM" -LogonType ServiceAccount -RunLevel Highest

if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
    Write-Step "Removing the previous task '$TaskName'."
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
}

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger `
    -Settings $settings -Principal $principal `
    -Description "MedCore Medical Server - automatic start with Windows (loopback backend, port $Port)" | Out-Null

# Remove the direct-HTTP firewall rule created by older versions. MedCore now
# binds to loopback by default; remote stations need a separately configured
# same-host HTTPS reverse proxy and its own narrow firewall rule.
$ruleName = "MedCore Medical System (TCP $Port)"
Remove-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue

Start-ScheduledTask -TaskName $TaskName
Write-Step "Task '$TaskName' installed and started. MedCore will start automatically with Windows."
Write-Step "Logs: %PROGRAMDATA%\MedCore\logs (service-host/ system logs)"
Write-Step "Launcher: $launcher (PORT=$Port)"
Write-Step "MedCore listens on loopback. Open http://localhost:$Port/; configure a local TLS reverse proxy before connecting other workstations."
