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

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File install-autostart.ps1 -Port 3000
#>
param(
    [string]$InstallDir = $PSScriptRoot,
    [int]$Port = 3000,
    [string]$TaskName = "MedCoreServer"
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

if (Test-Path $serverExe) {
    $action = New-ScheduledTaskAction -Execute $serverExe -WorkingDirectory $InstallDir
} elseif (Test-Path $serverJs) {
    $node = (Get-Command node.exe -ErrorAction SilentlyContinue)
    if ($null -eq $node) {
        Write-Error "Neither MedCore-Server.exe nor a node.exe on PATH was found in $InstallDir."
        exit 1
    }
    $action = New-ScheduledTaskAction -Execute $node.Source -Argument "`"$serverJs`"" -WorkingDirectory $InstallDir
} else {
    Write-Error "MedCore-Server.exe (or server.js) was not found in $InstallDir."
    exit 1
}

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
    -Description "MedCore Medical Server - automatic start with Windows (LAN only, port $Port)" | Out-Null

# Local-network-only firewall rule. Never expose the medical server to the internet.
$ruleName = "MedCore Medical System (TCP $Port)"
Remove-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue
New-NetFirewallRule -DisplayName $ruleName -Direction Inbound -Action Allow -Protocol TCP `
    -LocalPort $Port -Profile Private,Domain -RemoteAddress LocalSubnet | Out-Null

Start-ScheduledTask -TaskName $TaskName
Write-Step "Task '$TaskName' installed and started. MedCore will start automatically with Windows."
Write-Step "Logs: %PROGRAMDATA%\MedCore\logs (service-host/ system logs)"
Write-Step "Open http://localhost:$Port/ to verify the server responds."
