<#
.SYNOPSIS
    Removes the MedCore automatic-start scheduled task and any legacy direct-HTTP firewall rule.

.DESCRIPTION
    Medical data, configuration, backups and the database are never deleted by
    this script. It only removes the automatic startup registration.

.PARAMETER Port
    TCP port used by older direct-HTTP firewall rules to remove. Default 3000.

.PARAMETER TaskName
    Scheduled task name. Default MedCoreServer.
#>
param(
    [int]$Port = 3000,
    [string]$TaskName = "MedCoreServer"
)

$ErrorActionPreference = "Stop"

if (-not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Error "This script must run as Administrator."
    exit 1
}

if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Host "[MedCore] Scheduled task '$TaskName' removed."
} else {
    Write-Host "[MedCore] Scheduled task '$TaskName' was not registered."
}

$launcher = Join-Path $PSScriptRoot "medcore-autostart.cmd"
if (Test-Path $launcher) {
    Remove-Item $launcher -Force
    Write-Host "[MedCore] Autostart launcher removed."
}

$ruleName = "MedCore Medical System (TCP $Port)"
Remove-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue
Write-Host "[MedCore] Legacy firewall rule for TCP $Port removed, if present."
Write-Host "[MedCore] Medical data and backups were NOT deleted."
