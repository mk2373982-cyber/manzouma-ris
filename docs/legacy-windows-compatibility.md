# Windows support policy

**Policy date:** 2026-12-10
**Applies to:** MedCore Server and Word Helper Windows installers

## Supported platform and runtime

| Component | Supported floor | Packaged runtime | Verification status |
|---|---|---|---|
| MedCore Server installer | Windows 10 x64 or later | Node 24 x64 | Build/installer checks run in GitHub Actions; physical clinic deployment still requires the checklist in `WINDOWS-AUTOSTART.md`. |
| Word Helper installer | Windows 10 x64 or later | Node 24 x64 | Build/installer checks run in GitHub Actions; physical workstation/Office integration remains a site acceptance test. |
| 32-bit Windows | Unsupported | No x86 package | Not scheduled. |
| Windows 7, Windows 8, Windows 8.1 | Unsupported | No Node 18 package | Retired from the supported floor. |

Both Inno Setup scripts use `MinVersion=10.0`; CI and release workflows package `node24-win-x64`. The nested helper build dependency is pinned to `@yao-pkg/pkg` 6.26.3 and audits its independent dependency tree before packaging.

## Why Windows 7/8.1 support was retired

Earlier releases selected Node 18 to load on Windows 7/8.1. Node 18 is end-of-life, so keeping those older operating systems would ship an unsupported runtime in software that handles clinical records. The release policy chooses a maintained runtime over unverified legacy-OS compatibility. The build no longer sets `NODE_SKIP_PLATFORM_CHECK`; no support claim is made for Windows 7, Windows 8, or Windows 8.1.

Customers must migrate those machines to a currently supported Windows release before installing or upgrading MedCore. Do not bypass Inno's OS floor or copy packaged executables onto unsupported systems.

## Evidence and remaining limits

- Static policy tests verify both installer floors, both packaged Node targets, and workflow versions.
- The Windows installer workflow compiles both installers with the real Inno Setup compiler.
- The Windows ACL migration test exercises the secure-data PowerShell script against a nested synthetic tree on a Windows runner.
- These CI checks do not substitute for an on-site test of device drivers, printers, scanners, Word/Office versions, endpoint protection, firewall policy, TLS certificates, backup media, or Windows service recovery. Complete the deployment checklist on the actual supported hardware before clinical use.
