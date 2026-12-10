# Release-readiness audit

**Assessment date:** 2026-12-10 (UTC)\
**Audited baseline:** `d962d03ecdeba6324bb4af4451c079d28afce395` — merged `main` through PR #70\
**Follow-up branch:** `arena/35bd2bc8-manzouma-ris`, based on `d962d03`; latest pushed commit before the current ACL/tar follow-up is `5a5c0feda1a44fccd352c1d78257bd7ac6ed1b99`. PR #72 is open: https://github.com/mk2373982-cyber/manzouma-ris/pull/72. The most recent completed CI runs are recorded under RR-07; the ACL/tar remediation in this follow-up awaits validation on Windows.\
**Excluded change:** PR #69 was open and conflicting at review time; its unmerged code is not part of this baseline.\
**Disposition:** **No-go for production release until the follow-up patch passes Windows CI/installer validation and a facility deploys trusted TLS or retains a signed, current LAN-HTTP risk acceptance.** RR-01–RR-04 have committed code fixes on this branch; RR-05–RR-09 and remaining validation are tracked below. The original findings remain accurate for the audited baseline; follow-up implementation does not change that historical evidence.

## Executive summary

Five release-significant issues were confirmed in the merged baseline:

1. A full medical-data backup can be fetched without authentication when a symlink exposes the configured backup destination through the public branding directory.
2. `strict_provider_privacy` is not consistently enforced on patient, case-history, media/archive and SSE reads.
3. Under strict privacy, a doctor can still preview, obtain a Word launch token for, and finalize an otherwise unassigned study, thereby claiming it.
4. When the configured migrated data drive is unavailable, startup falls back to the previous database but continues accepting writes; those acknowledged writes are absent when the configured target returns.
5. The Windows installer grants the built-in Users group `Modify` on the ProgramData data, backup, configuration and log locations while the service runs as `LocalSystem`. The log directory also contains a file-based shutdown signal consumed by the service-mode server.

The table separates the original baseline findings from the follow-up patch and the evidence still needed. A code/test fix is not a release validation result.

| ID | Follow-up status |
|---|---|
| RR-01 | Fix committed as `1f576cc`: canonical destination/served-root checks and symlink regression coverage. |
| RR-02 | Fix committed as `7d06398`: provider scoping across patient/history/media/archive routes and SSE, with regression tests. |
| RR-03 | Fix committed as `67219ba` and `c23bbfc`: shared strict provider authorization on report/Word boundaries; completion no longer claims an unassigned study. |
| RR-04 | Fix committed as `6273c34`: fail closed when the configured storage target is unavailable; do not write to a stale fallback database. |
| RR-05 | Implemented in `219b38c`; the latest Windows run exposed a PowerShell `Get-Acl` module-load failure. A local follow-up replaces cmdlet use with .NET ACL APIs; it still needs Windows CI validation. |
| RR-06 | Implemented in `219b38c`: nested helper dependency updates and explicit desktop audit in CI; local audit gates pass. |
| RR-07 | **Open:** latest pushed commit `5a5c0fe` still has Windows failures (ACL integration and Node 22.12 tar compatibility); details and current local follow-up are below. |
| RR-08 | Decision implemented in `219b38c`: Windows 10 x64 minimum and Node 24 packaged server/helper. Actual Windows builds remain unverified because ACL validation stopped installer jobs. |
| RR-09 | Decision implemented in `219b38c`: loopback by default, HTTPS reverse proxy for workstations, and narrowly gated signed-risk exception for private-LAN HTTP. Each site still needs its own deployment/approval. |

## Scope and method

The audit reviewed the merged baseline only: authentication/session and CSRF spot checks; provider-scoped patient/study routes and SSE; backup destination validation and static-file mounts; storage migration, restart gating, fallback and restore paths; Windows installer/service configuration; CI/release workflows; dependency audit output; and selected PR review-comment leads. Findings were reproduced, where feasible, against disposable local servers and synthetic records. No production patient data was used.

This was a focused release-readiness audit, not a complete penetration test or a comprehensive authentication, cryptography, Windows ACL, or clinical-workflow audit. Windows-specific ACL and service behavior were inspected statically but not executed on a Windows host.

## Verified findings

### RR-01 — High: Full backup can be exposed through the public branding static mount

**Evidence.** `backupDestinationProblem()` checks lexical `path.resolve()` prefixes in `server.js:11714–11724`; it does not canonicalize symlinks. Separately, `server.js:107–109` mounts `express.static(BRANDING_DIR)` at `/uploads/branding` before the later branding guard at `server.js:1324–1334`.

**Reproduction.** In a disposable test installation, a symlink in the served branding tree pointed to a backup destination outside the forbidden lexical roots. After generating a full backup, an unauthenticated `GET /uploads/branding/<backup>.zip` returned HTTP 200 with `application/zip` (14,118 bytes). The archive contained only synthetic test data; the temporary server and files were removed.

**Impact / conditions.** Anyone able to arrange that symlink/destination combination can download the complete backup—including the database and files—over the public static route. The reproduction confirms the exposure once the alias exists; it does not establish that a remote unauthenticated user can create the symlink. The Windows installer’s broad branding-directory ACL makes local Windows access a separate concern (RR-05).

**Recommendation.** Validate canonical real paths for both the destination and every served root; reject symlink/junction traversal or any resolved overlap; and ensure backup files are never reachable through a static mount. Add a regression test that creates a symlink alias and verifies configuration or retrieval is refused.

### RR-02 — High: Strict provider privacy is bypassed by patient/history/media routes and SSE

**Evidence.** The shared strict predicate is applied to the study worklist and study-detail handler (`server.js:3326–3343`, `3345–3458`, `3460–3501`). Several sibling routes do not apply that predicate: patient list/detail/duplicate (`2974–3083`), case dossier and history (`3553–3616`, `3619–3731`), study media (`7421–7449`, `7458–7475`, `7581–7623`, `7909+`), and patient archives (`7842–7877`). `/api/events` requires only authentication (`2462–2476`), while `lib/realtime.js:18–33` broadcasts each event to every connected stream without recipient/provider filtering.

**Reproduction.** With `strict_provider_privacy` enabled and a doctor account that did not own the synthetic case, the worklist was empty and the guarded study-detail request returned 403. The same doctor received HTTP 200 and patient/study information through `/api/patients`, patient detail, duplicate check, history, case lookup, study ZIP/media and patient archive routes. An authenticated outsider’s SSE stream also received another provider’s `study:created` payload, including patient name, accession, modality, study name/ID and visit metadata.

**Impact.** The strict setting does not provide the advertised isolation boundary: authenticated doctors can retrieve another provider’s patient information and related files, and receive patient-identifying real-time events.

**Recommendation.** Enforce one provider-authorization policy on every list, lookup, patient, history, archive, media and download route, including ID-based requests. Filter sensitive SSE payloads per recipient or replace global patient-identifying broadcasts with role/provider-scoped notifications. Add tests for every route family and event type under strict mode.

### RR-03 — High: Report and Word workflows let a doctor claim an unassigned study under strict privacy

**Evidence.** `assertReportAuthor()` only rejects a doctor when `assigned_doctor_id` is set to a different user (`server.js:5683–5686`). Strict read scope instead evaluates `COALESCE(performing_provider_id, assigned_doctor_id)` and denies unassigned cases (`3326–3343`). Report preview, Word launch-token issuance and report mutation invoke the weaker author check (`5910–5926`, `6159–6204`, and `5775–5787` / `5812–5834`). Finalizing an unassigned report also fills `assigned_doctor_id` with the requesting doctor (`5820–5833`).

**Reproduction.** In a disposable licensed test server with strict privacy enabled, an unassigned study did not appear in a doctor’s worklist and direct study detail returned 403. That doctor nevertheless received a 200 PDF report preview, received a 201 Word launch token, and finalized the report with HTTP 200. The finalization stored the doctor as `assigned_doctor_id`, after which the study appeared in that doctor’s strict worklist. All test records were synthetic and removed.

**Impact.** A doctor can access and take ownership of work that strict privacy hides, including completing its report. This is both a disclosure and an authorization/integrity bypass.

**Recommendation.** Apply the same strict provider rule at every report/Word read and write boundary. Under strict mode, require an explicit authorized assignment before preview, token issuance, import/sync or completion; do not let report completion implicitly self-assign an unassigned study.

### RR-04 — High: Offline-storage fallback accepts writes to the stale previous database

**Evidence.** `lib/runtime-paths.js:14–38` selects `previous_data_dir` when the configured target database is absent but the previous database and target marker exist. The fallback logs a warning and returns the previous root, but startup does not make that database read-only or set the pending-activation write gate. The separate migration gate (`server.js:1335–1349`, activated at `11681–11685`) only applies immediately after a migration in the current process.

**Reproduction.** A disposable two-root setup representing a completed migration was started with the target database unavailable. The server fell back to the previous database and accepted a patient creation with HTTP 201. After restoring the configured target database and restarting, the accepted fallback-created patient was absent from the active database; the write remained only in the previous copy. No real patient data was involved.

**Impact.** During a disconnected-drive or missing-target incident, ordinary clinical writes can appear successful and later disappear when the configured target returns.

**Recommendation.** Fail closed for clinical/financial writes whenever the configured root is unavailable. Make fallback explicitly read-only, or require an auditable operator rollback that atomically changes the authoritative pointer and prevents the stale target from silently taking precedence again. Surface the active/fallback mode prominently.

### RR-05 — High (local Windows host): Broad Users ACL exposes clinical files and service-control state

**Evidence.** The installer grants `admins-full system-full users-modify` on `{commonappdata}\MedCore` and its `data`, `uploads`, `branding`, `backups` and `logs` directories (`installer/medcore-setup.iss:54–60`), then creates the service as `LocalSystem` (`:88–91`). Packaged storage configuration and its migration journal live next to the pointer under the ProgramData MedCore root (`lib/storage-config.js:23–41`, `145–166`). Startup calls migration recovery before database initialization (`server.js:12399–12415`); the recovery path trusts journal fields and removes the listed managed child directories under `journal.target` (`lib/storage-manager.js:314–359`). In service mode, the server polls `logs\shutdown.request` every 500 ms and shuts down when it appears (`server.js:12509–12525`). The service host writes that same file when stopping (`installer/MedCoreServiceHost.cs:245–259`) and restarts a child that exits normally after its five-second delay (`:217–238`).

**Impact / validation status.** The installer explicitly assigns Modify to the Users group on directories holding the database, backups and service-control files. A local standard Windows account may therefore read or alter protected data and control files; creating the shutdown request can stop the server child, and repeating it can disrupt service despite the supervisor restart. Startup recovery also consumes a journal from this writable control root. These code/installer paths are confirmed by inspection; effective inherited ACLs and exploitation were not exercised on Windows in this audit.

**Recommendation.** Remove broad Users Modify grants from the data, backup, configuration, branding and log roots; use a dedicated least-privilege service identity and grant only the required service/admin principals. Put pointer/journal/control files in a protected directory, validate journal paths against a server-created staging root, and replace the shared writable shutdown file with an ACL-protected service-control channel. Test effective ACLs on clean installs and upgrades with a standard Windows account.

**Follow-up status.** Commit `219b38c` adds `installer/secure-data-acls.ps1`, which removes inherited/broad grants from the ProgramData MedCore tree, leaves only SYSTEM and Administrators, and fails on reparse points; Inno Setup runs it before service startup/upgrades, and portable auto-start applies it before registering a SYSTEM task. Storage migration hardens a destination before copying, recovery requires a matching protected pointer and server-created staging marker, and recovery failure blocks startup. The service-stop request uses the protected service-log path rather than a configurable data/log directory. `tests/windows-acl.test.js` includes a Windows-only PowerShell integration test and static/failed-command tests. Windows run [48609720201](https://github.com/mk2373982-cyber/manzouma-ris/actions/runs/48609720201) showed the integration test failing because PowerShell could not load `Microsoft.PowerShell.Security` for `Get-Acl`; the current follow-up replaces `Get-Acl`/`Set-Acl` calls with .NET ACL APIs in the migration script, uses a fail-closed .NET ACL check for the portable SYSTEM-task install directory, and uses .NET ACL APIs to inspect test results. This candidate has not yet run on Windows. Linux skips the effective-ACL integration test, and no upgrade or service behavior has yet been exercised on Windows. The service still runs as `LocalSystem`; the follow-up narrows file ACLs but does not introduce a dedicated service identity. Keep Windows validation as a release gate.

## Additional release gates and decisions

### RR-06 — Resolved in committed follow-up: standalone Word Helper build-chain advisories

The audited baseline had high `tar` (7.5.24), moderate `esbuild` (0.24.2), and moderate `@yao-pkg/pkg` (6.13.1) advisories in the nested build tree. Commit `219b38c` updates the standalone helper build dependencies (including `@yao-pkg/pkg` 6.26.3 and the patched `tar` override) and adds `npm run check:desktop-audit` to CI, installer, and release workflows. Both `npm run check:audit` and `npm run check:desktop-audit` pass locally with no unaccepted moderate-or-higher advisories. This resolves the reported gate for the current dependency tree; rerun the CI audits against the exact submitted commit before release.

### RR-07 — Open: Windows CI and installer validation remain red

The last completed CI run targeted pushed commit `5a5c0fe`; PR #72 remains open. In CI run [48609720201](https://github.com/mk2373982-cyber/manzouma-ris/actions/runs/48609720201), the Node 22.12/22/24 lint, CSS, test, and audit jobs passed. Windows Node 24 and 26 install-matrix jobs passed, but Windows Node 22.12 failed `tests/tar-install-compat.test.js`: the SQLite/extract fixtures did not produce the expected `node.h`, the traversal fixture reported `TAR_BAD_ARCHIVE`, and the node-gyp fixture fetched its archive but failed extraction. The details do not yet identify a root cause; the GitHub job-log endpoint returned EOF. The current follow-up marks the synthetic tar fixtures portable to avoid host-specific archive metadata; this has only passed on Linux and is not yet evidence of a Windows fix. The Windows Word Helper job in the same run failed its ACL integration test because PowerShell could not load `Microsoft.PowerShell.Security` for `Get-Acl`; it stopped before building the helper EXE or compiling Inno Setup. Windows Installers run [48609737882](https://github.com/mk2373982-cyber/manzouma-ris/actions/runs/48609737882) failed at that same ACL test before either MedCore installer was built. The macOS Node 22.12 job was not acquired by a hosted runner due to capacity; Node 24/26 macOS install jobs passed. Current Linux tests and static checks do not clear these gates. Require the Node matrix, Windows ACL/tar jobs, Node 24 packaging, and both Inno Setup builds to pass before release; do not infer Windows behavior from Linux verification.

### RR-08 — Decision implemented in commit `219b38c`: Windows 10 x64 minimum; packaged Node 24

The commit sets both Inno installer floors to Windows 10 x64, both packaged targets to `node24-win-x64`, and removes the Node 18 platform-check bypass. `docs/legacy-windows-compatibility.md` records the retirement of Windows 7/8.1 support because Node 18 is end-of-life. Static policy tests and Linux verify-only checks pass. Actual Node 24 Windows executable builds and Inno compilation remain pending a green Windows workflow; the latest Windows job stopped at ACL validation, so no installer build was produced.

### RR-09 — Decision implemented in commit `219b38c`: TLS by default; explicit private-LAN HTTP exception

MedCore now binds to loopback by default and the installer removes the legacy direct-HTTP firewall rule rather than opening TCP 3000. Workstation access is documented through a same-host HTTPS reverse proxy with a trusted certificate and HTTPS-only `RIS_PUBLIC_ORIGIN`. An exception requires explicit process opt-ins, a private IPv4 bind, narrow site firewall rules, and a signed, time-limited approval using `docs/LAN-HTTP-RISK-ACCEPTANCE.md`; public/non-private binds and HTTP origins are rejected. UI, server policy, installer wizard, and documentation checks pass locally. This records the product policy, not a site deployment: production facilities still need a trusted TLS configuration or their own signed approval, and no production network review has been performed.

## Checks and limitations

- Local environment: Node `v22.22.3`, npm `10.9.8`.
- Latest full local `npm test`: **353 passed, 0 failed, 1 skipped** (354 tests reported; 353 completed successfully). The skip is the Windows-only ACL integration test on this Linux host. The three authorization failures from the prior local run were fixture mismatches: provider authorization correctly prioritizes `performing_provider_id`; fixtures now assign/reassign both provider fields where required. The three affected tests pass when run directly.
- `npm run lint`, `npm run check:css`, `npm run check:audit`, and `npm run check:desktop-audit` passed. Both audit gates report no unaccepted moderate-or-higher advisories.
- `npm run build:medcore -- --verify-only` passed (66 staged files); `node desktop-listener/build-word-helper.js --verify-only` and desktop CSS checks passed. `npm run build:word-helper -- --verify-only` could not produce the Windows-targeted helper on Linux (`node24-win-x64`); this is not Windows build evidence. See RR-07 for pending Windows CI.
- `tests/windows-acl.test.js` has a Windows-only PowerShell integration test; it is skipped here. No Windows ACL, service, Inno Setup, or workstation/Office test was physically run in this environment.
- GitHub Actions run [48609720201](https://github.com/mk2373982-cyber/manzouma-ris/actions/runs/48609720201) tests pushed commit `5a5c0fe`: Linux checks and Windows Node 24/26 install jobs passed; Windows Node 22.12 tar compatibility and the Windows ACL integration failed, and the macOS Node 22.12 job was not acquired. Windows Installers run [48609737882](https://github.com/mk2373982-cyber/manzouma-ris/actions/runs/48609737882) failed at ACL validation before building either installer. Current local candidate fixes have not yet run remotely and do not replace the required green Windows validation.
- SQLite’s prebuilt/header downloads initially failed TLS verification in this sandbox; the native module was rebuilt from source using the installed Node headers. LibreOffice was unavailable, so PDF tests used the fallback renderer.
- A stored-backup restore attempted after a pending storage migration returned HTTP 409 `STORAGE_RESTART_REQUIRED` while creating the restore safety snapshot. The archive was not applied and no restore mutation occurred; this is consistent with the migration write barrier, not evidence of a restore bypass. The merged `public/activation.html` also contains an admin-only restore form while the license is inactive, so the older PR #70 “restore unreachable” lead does not apply to this baseline.
- The PR #69 collision/rollback comment describes a different unmerged implementation. The follow-up storage manager rejects populated destinations, copies only to a unique `.medcore-staging-*` directory, validates recovery against its marker, and limits rollback to journaled managed items. This does not remove the separate need for Windows ACL/service validation in RR-05.
- Authentication review was a focused spot check, not a complete authentication audit; no blanket security certification is implied.
