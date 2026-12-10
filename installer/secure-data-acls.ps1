<#
.SYNOPSIS
    Removes inherited/broad access from MedCore's protected ProgramData tree.

.DESCRIPTION
    This runs from the elevated Windows installer before the service starts.
    The service runs as LocalSystem, so only SYSTEM and Administrators require
    filesystem access. Existing files are hardened as well as new directories;
    this is intentional for upgrades from installers that granted Users Modify.
    The root ACL is restricted first, then each child is checked for reparse
    points and hardened before a directory is traversed. This closes path-based
    access through the legacy Users-writable tree as early as possible.
#>
param(
    [Parameter(Mandatory = $true)]
    [string]$Root
)

$ErrorActionPreference = 'Stop'

function Set-MedCoreObjectAcl([System.IO.FileSystemInfo]$Item) {
    $systemSid = New-Object System.Security.Principal.SecurityIdentifier('S-1-5-18')
    $adminsSid = New-Object System.Security.Principal.SecurityIdentifier('S-1-5-32-544')
    $rights = [System.Security.AccessControl.FileSystemRights]::FullControl
    $allow = [System.Security.AccessControl.AccessControlType]::Allow
    $propagation = [System.Security.AccessControl.PropagationFlags]::None
    $inheritance = [System.Security.AccessControl.InheritanceFlags]::None
    if ($Item.PSIsContainer) {
        $inheritance = [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor `
            [System.Security.AccessControl.InheritanceFlags]::ObjectInherit
    }

    if ($Item.PSIsContainer) {
        $acl = [System.IO.Directory]::GetAccessControl($Item.FullName)
    } else {
        $acl = [System.IO.File]::GetAccessControl($Item.FullName)
    }
    # Break inheritance and discard every existing grant (including the old
    # Users Modify ACE). The two explicit principals below are the complete
    # access list for this object. Use the .NET ACL APIs directly so this
    # security boundary does not depend on autoloading PowerShell's security
    # module during non-interactive installer/service setup.
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($rule in @($acl.Access)) {
        $acl.RemoveAccessRuleSpecific($rule) | Out-Null
    }

    $systemRule = New-Object -TypeName System.Security.AccessControl.FileSystemAccessRule -ArgumentList @(
        $systemSid, $rights, $inheritance, $propagation, $allow
    )
    $adminsRule = New-Object -TypeName System.Security.AccessControl.FileSystemAccessRule -ArgumentList @(
        $adminsSid, $rights, $inheritance, $propagation, $allow
    )
    $acl.AddAccessRule($systemRule)
    $acl.AddAccessRule($adminsRule)
    if ($Item.PSIsContainer) {
        [System.IO.Directory]::SetAccessControl($Item.FullName, $acl)
    } else {
        [System.IO.File]::SetAccessControl($Item.FullName, $acl)
    }
}

try {
    $Root = [System.IO.Path]::GetFullPath($Root)
    if (-not (Test-Path -LiteralPath $Root -PathType Container)) {
        [void][System.IO.Directory]::CreateDirectory($Root)
    }

    # Protect the root before walking descendants. Existing per-user ACEs on
    # nested objects can no longer be reached through the legacy tree while the
    # remainder of the ACL migration is in progress.
    $rootItem = Get-Item -LiteralPath $Root -Force
    if (($rootItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
        throw "The protected MedCore root may not be a reparse point: $Root"
    }
    Set-MedCoreObjectAcl -Item $rootItem

    $pending = New-Object System.Collections.Stack
    $pending.Push($Root)
    while ($pending.Count -gt 0) {
        $current = [string]$pending.Pop()
        foreach ($path in [System.IO.Directory]::GetFileSystemEntries($current)) {
            $child = Get-Item -LiteralPath $path -Force
            if (($child.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
                throw "Reparse points are not permitted in the protected MedCore tree: $path"
            }
            Set-MedCoreObjectAcl -Item $child
            if ($child.PSIsContainer) {
                $pending.Push($child.FullName)
            }
        }
    }

    Write-Output 'MedCore data ACLs are restricted to SYSTEM and Administrators.'
    exit 0
} catch {
    [Console]::Error.WriteLine('[MedCore] ACL hardening failed: ' + $_.Exception.Message)
    exit 1
}
