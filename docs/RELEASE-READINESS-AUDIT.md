# Release-readiness audit

**Assessment date:** 2026-12-10 (UTC)\
**Audited baseline:** `d962d03ecdeba6324bb4af4451c079d28afce395` — merged `main` through PR #70\
**Excluded change:** PR #69 was open and conflicting at review time; its unmerged code is not part of this baseline.\
**Disposition:** **No-go for a production release on the audited baseline** until the verified PHI/privacy, backup-exposure, data-divergence and Windows-installation findings below are remediated or explicitly resolved. The Windows CI failure also needs a green rerun. This audit PR documents findings only; it does not change application or installer behavior.

## Executive summary

Five release-significant issues were confirmed in the merged baseline:

1. A full medical-data backup can be fetched without authentication when a symlink exposes the configured backup destination through the public branding directory.
2. `strict_provider_privacy` is not consistently enforced on patient, case-history, media/archive and SSE reads.
3. Under strict privacy, a doctor can still preview, obtain a Word launch token for, and finalize an otherwise unassigned study, thereby claiming it.
4. When the configured migrated data drive is unavailable, startup falls back to the previous database but continues accepting writes; those acknowledged writes are absent when the configured target returns.
5. The Windows installer grants the built-in Users group `Modify` on the ProgramData data, backup, configuration and log locations while the service runs as `LocalSystem`. The log directory also contains a file-based shutdown signal consumed by the service-mode server.

These are distinct from the outstanding CI and product-policy gates: one Windows install-compatibility job is red; the standalone Word Helper build dependency tree has unresolved advisories; the packaged Windows executables intentionally use EOL Node 18 for legacy Windows compatibility; and LAN traffic is HTTP without TLS.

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

## Additional release gates and decisions

### RR-06 — Build-chain advisories in the standalone Word Helper tree

`npm audit --prefix desktop-listener --json` reported three advisories: high `tar` (lockfile `tar` 7.5.24; affected range `<=8.0.1`), moderate `esbuild` 0.24.2, and moderate `@yao-pkg/pkg` 6.13.1 through esbuild. These entries are marked development dependencies in `desktop-listener/package-lock.json`; this is a build-toolchain risk, not an identified runtime dependency exposure in the shipped helper. npm reported a compatible fix path, including `@yao-pkg/pkg` 6.26.3. The root audit gate (`scripts/check-audit.js`) audits the root package tree only, and the Windows helper-installer workflow installs the nested tree without a corresponding nested audit (`.github/workflows/ci.yml:50–60`). Update the nested lockfile, run its audit, and gate it in CI before building release artifacts.

### RR-07 — Windows install-compatibility CI is red; cause remains unknown

GitHub Actions run [48574299108](https://github.com/mk2373982-cyber/manzouma-ris/actions/runs/48574299108), for the audited baseline, failed in `install (windows-latest, Node 22.12.0)` at `node --test tests/tar-install-compat.test.js`. The same test file passed locally 7/7; the failed-job log could not be retrieved, so this audit does not attribute a cause. Keep the release blocked on reproducing the Windows failure and obtaining a passing Windows run.

### RR-08 — Product decision: packaged Windows executables use EOL Node 18

`scripts/build-medcore.js:28–31` and `desktop-listener/build-word-helper.js:19–22` target `node18-win-x64`, citing Windows 7 compatibility. Node 18 reached end of life on 2025-04-30; that predates this audit. The ordinary root package requires Node `>=22.12.0`, but the packaged server and helper still embed Node 18. Decide explicitly whether Windows 7/8.1 support is worth shipping an unsupported runtime. Either retire that OS support and move the packaged target to a maintained Node line, or record a bounded exception with compensating controls and an end-of-support date. Source: [Node.js release schedule](https://api.github.com/repos/nodejs/Release/contents/schedule.json).

### RR-09 — Product/security decision: clinical traffic on the LAN is unencrypted

The documented direct deployment uses HTTP on the LAN (`README.md:23–38`); the Windows firewall rule is restricted to `LocalSubnet` (`installer/medcore-setup.iss:94–98`). The README recommends a TLS reverse proxy for off-LAN access (`README.md:64`), while the Windows deployment guide states that MedCore itself has no TLS support (`docs/WINDOWS-AUTOSTART.md:144`). The implementation report explicitly calls for a documented TLS decision or site risk acceptance (`docs/CENTRAL-SERVER-IMPLEMENTATION-REPORT.md:176`). This is an acknowledged architecture/deployment risk, not a defect in a separately supplied reverse proxy. Before release, decide whether internal TLS, a mandatory VPN/reverse proxy, or signed risk acceptance is required; do not expose the service directly to the internet.

## Checks and limitations

- Local environment: Node `v22.22.3`, npm `10.9.8`.
- `npm run lint`, `npm run check:css` and root `npm run check:audit` passed; the root production-only audit reported zero vulnerabilities across 524 dependencies. The nested desktop-listener audit is reported separately in RR-06.
- Full local `npm test`: 337 passed, one failure from a child-server port collision in `tests/auth-permissions.test.js` (port 36170). The cause was not established; the auth test passed 2/2 when rerun alone. `tests/tar-install-compat.test.js` passed 7/7 alone.
- SQLite’s prebuilt/header downloads initially failed TLS verification in this sandbox; the native module was rebuilt from source using the installed Node headers. LibreOffice was unavailable, so PDF tests used the fallback renderer.
- A stored-backup restore attempted after a pending storage migration returned HTTP 409 `STORAGE_RESTART_REQUIRED` while creating the restore safety snapshot. The archive was not applied and no restore mutation occurred; this is consistent with the migration write barrier, not evidence of a restore bypass. The merged `public/activation.html` also contains an admin-only restore form while the license is inactive, so the older PR #70 “restore unreachable” lead does not apply to this baseline.
- The PR #69 collision/rollback comment describes a different unmerged implementation. In this baseline, `storage-manager.inspect()` rejects populated destinations (`lib/storage-manager.js:213–240`), migration copies to a unique `.medcore-staging-*` directory, and rollback is limited to journaled managed items (`:375–436`). This does not remove the separate Windows control-file ACL concern in RR-05.
- Authentication review was a focused spot check, not a complete authentication audit; no blanket security certification is implied.
