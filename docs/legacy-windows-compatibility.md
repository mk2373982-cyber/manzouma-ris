# MedCore RIS — Legacy Windows & Microsoft Word Compatibility

_Last updated: 2026-12-09 · Scope: Word Helper (desktop-listener), MedCore server installers, the Word taskpane add-in, and the RIS web UI._

> **Honesty banner.** This document records *statically verified* contracts (CI-enforced source checks, installer floors, and loopback benchmarks) plus a *manual verification matrix* that must be run on **physical machines** before any cell is claimed as physically verified. **No physical Windows/Word hardware was used for this document.** Rows marked "not yet verified" are not supported claims. Do not delay the PR #66 release over this file — it is the checklist for the release-candidate sign-off, not a release blocker.

## 1. Support matrix (targets)

| Windows OS | x64 (AMD64/Intel64) | x86 (32-bit OS) | Notes |
|---|---|---|---|
| Windows 7 SP1 | **Target — supported floor** (`MinVersion=6.1sp1` in both Inno installers) | **Not supported** (all shipped binaries are x64) | Needs SP1 + latest servicing stack updates; TLS 1.2 enabled for any outbound HTTPS (e.g. licensing server). Offline/LAN `http://` deployments unaffected. |
| Windows 8 | Target — not yet physically verified | Not supported | See honesty banner; nothing here is SKU-verified. |
| Windows 8.1 | Target | Not supported | Supported floor for some Server SKUs; same Node-18 story. |
| Windows 10 (all supported builds) | Target | Not supported | Fully supported. |
| Windows 11 | Target | Not supported | Fully supported. |
| Vista / XP / Server 2003 | **Assessment only — unsupported** | — | No Node 18 binaries exist for these kernels; installers refuse at `MinVersion`. Not a release consideration. |

| Word version | Bitness | RIS Server (browser) | Smart Helper (Word COM automation) | Smart Sidebar taskpane add-in (Office.js) |
|---|---|---|---|---|
| Word 2010 | 32-bit & 64-bit | Works (any browser) | **Supported path** — open/edit/save/sync | **Not available** (no Office.js host) |
| Word 2013 | 32/64 | Works | **Supported path** | Not available |
| Word 2016 | 32/64 | Works | Supported | Requires a modern add-in host (see §3) |
| Word 2019 | 32/64 | Works | Supported | Requires a modern add-in host |
| Word 2021 | 32/64 | Works | Supported | Supported host |
| Word 2024 | 32/64 | Works | Supported | Supported host |
| Microsoft 365 Apps (Word) | 32/64 | Works | Supported | Supported host |
| Word Online / Mac Word | n/a | Works | n/a (no COM) | Works where Office.js is served (out of scope here) |

**Bitness independence.** The Word Helper is 64-bit and automates Word out-of-process through COM, so 32-bit Word on 64-bit Windows is fully supported — process bitness never has to match. The MedCore RIS server and the Word Helper have **no 32-bit build**; 32-bit Windows is unsupported and that is a deliberate, documented limitation (see §4).

**Essential vs. convenience.** The *essential* clinical loop — open the study in Word, write, save, watch the RIS sync, get the final PDF — runs entirely on (a) any modern browser talking to the RIS server and (b) the Smart Helper driving Word through COM. Neither requires the taskpane add-in, WebView2, or any Windows 10+ API. The taskpane is a productivity layer on top of the same token/context APIs.

## 2. What is statically enforced today (CI / source contracts)

Enforced by `tests/win7-compat.test.js` and the Inno installers — verified on every CI run:

- Release pipeline builds on **Node 18** with the **`node18-win-x64`** pkg target; no Node 20/22 Windows binaries may be shipped. (Node ≥20 statically imports `GetSystemTimePreciseAsFileTime` — a Windows 8+ kernel32 symbol — and crashes on Windows 7 *before `main()` runs*.)
- `@yao-pkg/pkg` pinned to `6.13.x` (Node-18-capable); `engines.node >= 18`.
- Every silent launcher sets **`NODE_SKIP_PLATFORM_CHECK=1`** so the packaged runtime does not refuse to start on Windows 7 / 8.1.
- Documents open through the universal **`start`** shell command (Windows 7-compatible, no Office install-path probing).
- `os.hostname()` has a safe fallback; both installers carry `MinVersion=6.1sp1`.
- Protocol handler registration is performed by the installer (system-wide `HKLM\Software\Classes\manzouma`, admin required at install time, standard-user launch thereafter); the helper itself never rewrites the registration at launch time.
- No product code depends on Windows 10+-only APIs, no WebView2 SDK is referenced anywhere in the repo.

## 3. The taskpane add-in on legacy stacks (accurate statement)

- The add-in (`public/word-addin/taskpane.js`) uses ES2015+ syntax. Microsoft hosts Office.js add-ins inside an embedded browser whose engine is chosen by the *Office build*, not by us; the historical picture ranges from Trident (IE11-class, old perpetual Word 2016 builds) to Chromium/WebView2-class hosts (recent perpetual and Microsoft 365 builds). **We do not assert any specific host engine for any specific SKU — it is not verifiable from CI and varies by build/locale.**
- Therefore: on Word 2010/2013 the add-in **does not load at all** — by design. Essential functions are unaffected (see §1). On older perpetual Word the add-in may fail to render entirely; the doctor keeps full functionality via the Smart Helper. **We do not claim ES5 compatibility for the add-in in this release.** If a center runs legacy Word, the documented workflow is the Smart Helper link, exactly like Word 2010/2013.
- `WebView2` is **not required** for any essential function and is not installed or probed by the RIS server, the installer, or the helper. (One server-side CORS comment mentions Office.js WebView2 hosts — that is a header allowance, not a dependency.)

## 4. Known unsupported / limited combinations (documented, not silently broken)

| Combination | Status | Notes |
|---|---|---|
| 32-bit (x86) Windows, any version | Unsupported | No x86 binaries are built today. Feasible: `pkg --targets node18-win-x86` + Inno `x86compatible` — not scheduled, not claimed. |
| Windows Vista / XP | Assessment only | No Node 18 runtime; `MinVersion=6.1sp1` blocks install. Not delaying release. |
| Word 2007 or older | Unsupported | COM automation path untested; `start` shell-open still works for the file, but the listener's Word session logic is only contracted for Word 2010+. |
| Word 2010/2013 + Smart Sidebar add-in | Add-in unavailable | Use the Smart Helper workflow (identical data: same DOCX, same `wlt_` token, same sync). |
| Windows 7 SP1 without TLS 1.2 enabled | Licensing over HTTPS may fail | RIS LAN over `http://` unaffected. Enable TLS 1.2 (KB3140245-era updates) on any Win7 box that must reach an HTTPS licensing/update endpoint. |
| Windows Server SKUs (2008 R2+ via x64) | Best effort | Helper installs per-user (no admin for the helper itself); MedCore *server* service needs admin on that machine as before. |
| LibreOffice-only shops (no Microsoft Word) | RIS works in browser; Word workflow N/A | DOCX opens in LibreOffice Writer with reduced fidelity — not an officially supported writing path for signed reports. |
| Word Starter / Click-to-Run stripped builds without COM | Unsupported | Helper logs the COM failure and falls back to downloading the DOCX + standalone open; sync back is manual import. |

## 5. Word Helper single-session model (current design)

Architecture guarantees (this release):

- **One helper session per user per machine, launched strictly on demand — no background service.** `manzouma://` → HKLM protocol command → `wscript launch-helper-silent.vbs` → helper CLI → **one inline Word session**. There is no daemon, no startup/Run entry, no tray host, no loopback IPC and nothing to hand the launch token to — the token never leaves the CLI process and the RIS server. The previous background-daemon handoff was removed as an unnecessary performance optimization: each click now pays one Word launch, and in exchange the failure modes and the security model are trivially auditable (no ports, no handshake, no auth file, no dedupe window).
- **Mutual exclusion is absolute — the helper never reclaims, renames or deletes an existing lock.** `%LOCALAPPDATA%\ManzoumaWordHelper\word-helper.lock` is created with exclusive `wx` semantics (mode 0600 on creation) carrying only `{ pid, lockId, mode, startedAt }`. If the file exists, the helper *refuses to start a second session* in every case: a recorded **live** pid → clear Arabic “session already running” message; an unreadable lock younger than 15 s → “starting up” refusal; a dead-pid or unverifiable lock → refusal with a dedicated Arabic message naming the exact lock-file path (the file holds **no patient data**). Because no code path ever modifies a pre-existing lock, two concurrently launched helpers can never both proceed — there is no reclamation path to race, on any filesystem (FAT/exFAT/NTFS/network shares), and two concurrent inline sessions are impossible.
- **Crash recovery is one explicit, documented step — never automatic, never racy.** If a helper died and left its lock behind, no new session starts until the clinician (or support) deletes `word-helper.lock` once — safe precisely because the recorded owner is gone — or restarts the PC. Automatic pid-liveness-based reclamation (including rename-to-quarantine schemes) was evaluated and **removed**: an inspect-then-rename race let a contender move a newly acquired live lock to quarantine and let two sessions run concurrently. The trade-off is deliberate: a worst-case crash costs one manual file deletion, never two overlapping Word sessions nor a lost or overwritten clinical document. Uninstall/upgrade likewise never deletes the lock or the sessions directory.
- **All network operations are absolutely bounded.** DOCX download (45 s), every DOCX upload (`word-sync`, 45 s — including autosaves and final saves), the post-close minimal study-status check (8 s), error-body reads (64 KB) — a stalled server can delay at most one network call, never the clinician's editing session. The companion taskpane's server and bridge fetches likewise carry absolute deadlines (default 30 s, save/print 60–90 s) with Arabic failure toasts. **Editing time is never limited.**
- **User-visible failure.** The helper is silent by design, so a failed Word launch also shows a Windows MessageBox (PowerShell `System.Windows.Forms`, Windows 7-compatible, token/patient-safe Arabic message) in addition to the log — the click can never die silently. The notification script is a **fixed constant**; title and message travel strictly as data through the `MANZOUMA_NOTIFY_TITLE` / `MANZOUMA_NOTIFY_MESSAGE` environment variables and are never interpolated into executable code. The finalize prompt passes the case number the same way (`MANZOUMA_CASE_ID`).
- **Unsynchronized work is never silently deleted.** If the session fails after the clinician edited the document — or any unexpected exception ends it, or the final/draft server sync fails — the live session directory (the DOCX Word currently has open) is left exactly where it is and a MessageBox points the clinician at that exact path; no stale copy is presented as the work to save and the authoritative document is never moved underneath Word's open handle. If another client already **completed** (approved) the study on the server while this Word held unsynchronized local edits, the local DOCX is preserved in place and a dedicated Arabic notice says so — the approved report is never re-uploaded or overwritten.
- **Approved-report protection.** The approved report on the server is never overwritten by the helper; server-side checks remain as defence in depth. The completion check uses a minimal, token-authenticated status endpoint (`GET /api/word-addin/studies/:id/status`) that returns only `{ id, status, report_stage }` — never patient rows, prior reports or templates.
- **Word reuse across consecutive opens** still goes through the shell document-association path (`start`); what is gone is only the daemon that kept a hidden Word process warm.

The 45 s absolute download/upload deadlines and the 25 MB DOCX ceiling guard the network legs only; a clinician's editing session is never bounded by them.

## 6. Security notes (this release)

- Tokens and patient data are never logged by the helper. The launch token travels only inside (a) the DOCX custom properties of the file it unlocks, (b) the `Authorization: Bearer` header to the RIS server. There is no loopback IPC anymore — no daemon port to squat, no handshake, no auth file, and no way for a local process to harvest the token from the helper.
- The `manzouma://` protocol command is registered by the installer (HKLM, system-wide, per-machine) and points at `wscript.exe //B //Nologo launch-helper-silent.vbs "<url>"`; the VBS strips quotes and refuses anything that is not a `manzouma://` URL.
- The lock file carries only `{ pid, lockId, mode, startedAt }` — no patient data, no credentials, no secret.
- `/api/word-addin/config` accepts the taskpane Bearer launch token for facility configuration (no patient data in the response); study-scoped routes keep hard study isolation (including the minimal `/status` route).

## 7. Manual verification matrix — must be run on physical hardware

For each cell: install as a **standard user** → reboot → confirm autostart (no console window) → register a study → «الفتح في Word» → DOCX opens with correct demographics/letterhead → edit → save → RIS shows sync → approve → PDF archive correct → sign out/in → repeat quickly.

| OS | Word 2010 | Word 2013 | Word 2016 | Word 2019 | Word 2021 | Word 2024 | M365 |
|---|---|---|---|---|---|---|---|
| Windows 7 SP1 x64 | ☐ | ☐ | ☐ | n/a (unsupported SKU) | n/a | n/a | n/a (M365 needs Win10+) |
| Windows 8 x64 | ☐ | ☐ | ☐ | ☐ | ☐ | n/a | ☐ |
| Windows 8.1 x64 | ☐ | ☐ | ☐ | ☐ | ☐ | n/a | ☐ |
| Windows 10 x64 | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ |
| Windows 11 x64 | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ |
| 32-bit Word on x64 Windows | ☐ (COM bitness-independent) | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ |
| x86 Windows | ✗ unsupported — do not test | | | | | | |

Also verify, per machine class: a second Windows user launching the helper cannot see or affect the first user's session (per-user profile, per-user lock, one Word instance at a time); a visibly-dead helper's stale lock blocks launch with a clear Arabic dialog naming the lock file — **no** second session starts and the clinician is told exactly how to recover (delete the file once the dead helper is gone, or restart the PC); PACS chip appears only on imaging studies; `/api/word-addin/config` with a valid `wlt_` Bearer returns 200 and contains no patient identifiers (DevTools/Fiddler); the helper never deletes or renames `%LOCALAPPDATA%\ManzoumaWordHelper\sessions` (contents survive uninstall/upgrade). If rolling back to a **legacy** installer build whose rules remove `sessions\` recursively, copy any preserved clinical DOCX to approved storage *before* running that uninstaller — the preserved copy is only protected by the current installer.

## 8. Sign-off (to be completed on physical machines)

| Date | Machine / OS / Word | Tester | Result | Notes |
|---|---|---|---|---|
| — | — | — | — | — |

_Related: `tests/win7-compat.test.js` (CI contracts), `tests/word-helper-critical-fixes.test.js` (config/token isolation, all-five-modes launch token, download deadline, PACS gating, paste filter), `tests/word-helper-stability-fixes.test.js` (upload deadline, exclusive lock, recovery preservation, bounded post-close status check), `tests/word-helper-release-defects.test.js` (uninstaller safety, remote-completion preservation, minimal status endpoint, Save/Print determinism, three-contender lock race), PR #66._
