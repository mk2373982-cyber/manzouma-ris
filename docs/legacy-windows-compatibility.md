# MedCore RIS — Legacy Windows & Microsoft Word Compatibility

_Last updated: 2026-12-09 (stabilization round) · Scope: Word Helper (desktop-listener), MedCore server installers, the Word taskpane add-in, and the RIS web UI._

> **Honesty banner.** This document records *statically verified* contracts (CI-enforced source checks, installer floors, and loopback benchmarks) plus a *manual verification matrix* that must be run on **physical machines** before any cell is claimed as physically verified. **No physical Windows/Word hardware was used for this document.** Rows marked "not yet verified" are not supported claims. Do not delay the PR #66 release over this file — it is the checklist for the release-candidate sign-off, not a release blocker. The closure-confirmation wait, the companion-failure path and the install/uninstall session backups added in the latest stabilization round have likewise **not** been exercised on physical Windows/Word hardware — they are source-verified and unit-tested only.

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
| Windows Server SKUs (2008 R2+ via x64) | Best effort | Helper **installer requires elevation (administrator)** — it registers the machine-wide `HKLM\Software\Classes\manzouma` protocol handler. Afterwards the helper itself launches as a standard user; no admin rights are needed at launch time. MedCore *server* service likewise needs admin on that machine. |
| LibreOffice-only shops (no Microsoft Word) | RIS works in browser; Word workflow N/A | DOCX opens in LibreOffice Writer with reduced fidelity — not an officially supported writing path for signed reports. |
| Word Starter / Click-to-Run stripped builds without COM | Unsupported | Helper logs the COM failure and falls back to downloading the DOCX + standalone open; sync back is manual import. |
| Word opens slower than ~3 s after an instant hand-off (existing Word instance under heavy add-ins) | Documented limitation | The helper child exits before the document opens; after a ~3 s grace with no ~$ lock file, closure is treated as confirmed and the session ends. The DOCX is left on disk (never force-deleted when Word holds it open — deletion fails on Windows); Word then opens it read-only or asks to re-open it. Closing Word and reopening «الفتح في Word» always yields a clean session. A `start /WAIT` child that lives for the whole Word session (new Word instance) never hits this path — closure is confirmed only via ~$ disappearance. |

## 5. Word Helper single-session model (current design)

Architecture guarantees (this release):

- **One helper session per user per machine, launched strictly on demand — no background service.** `manzouma://` → HKLM protocol command (registered by the installer, which **requires elevation**) → `wscript launch-helper-silent.vbs` → helper CLI → **one inline Word session**. There is no daemon, no startup/Run entry, no tray host and no hand-off of the launch token anywhere — the token is minted by the RIS server, travels inside the protocol URL to the helper, and is used in-process only. The previous background-daemon handoff was removed as an unnecessary performance optimization: each click now pays one Word launch, and in exchange the failure modes are trivially auditable. **What remains is the local COM bridge** (see §5.1) — it is a deliberate, documented loopback endpoint, not a hidden channel.
- **Mutual exclusion is absolute — the helper never reclaims, renames or deletes an existing lock.** `%LOCALAPPDATA%\ManzoumaWordHelper\word-helper.lock` is created with exclusive `wx` semantics (mode 0600 on creation) carrying only `{ pid, lockId, mode, startedAt }`. If the file exists, the helper *refuses to start a second session* in every case: a recorded **live** pid → clear Arabic “session already running” message; an unreadable lock younger than 15 s → “starting up” refusal; a dead-pid or unverifiable lock → refusal with a dedicated Arabic message naming the exact lock-file path (the file holds **no patient data**). Because no code path ever modifies a pre-existing lock, two concurrently launched helpers can never both proceed — there is no reclamation path to race, on any filesystem (FAT/exFAT/NTFS/network shares), and two concurrent inline sessions are impossible.
- **The session ends only when THIS document is confirmed closed.** The close signal is the DOCX's own `~$` lock file disappearing (a bounded ~1 s grace lets the editor child process exit first; opening the document is likewise detected via the `~$` file). There is deliberately no other release path: not the companion window closing, not the COM bridge's "close requested" acknowledgement, and never the helper child exiting while Word was already running (the `start /WAIT` child can return long before Word is done). **If closure cannot be confirmed, the helper waits, holding the exclusive lock — a fail-safe state that blocks any second session and never discards or force-closes an unsaved document.** The docked Companion Window failing to initialize (missing Edge/Chrome, crashed renderer) no longer aborts the session: it is logged, and the Word session continues exactly as normal, holding the lock until the document is closed.
- **Crash recovery is one explicit, documented step — never automatic, never racy.** If a helper died and left its lock behind, no new session starts until the clinician (or support) deletes the lock file once — **`%LOCALAPPDATA%\ManzoumaWordHelper\word-helper.lock`**, shown **in full** in the Arabic refusal dialog (never truncated) — or restarts the PC. Deleting is safe precisely because the recorded owner is gone. Automatic pid-liveness-based reclamation (including rename-to-quarantine schemes) was evaluated and **removed**: an inspect-then-rename race let a contender move a newly acquired live lock to quarantine and let two sessions run concurrently. The trade-off is deliberate: a worst-case crash costs one manual file deletion, never two overlapping Word sessions nor a lost or overwritten clinical document. Uninstall/upgrade likewise never deletes the lock or the sessions directory, and the install/uninstall steps make timestamped safety copies of the sessions tree (`preserved-on-upgrade-*` / `preserved-on-uninstall-*` next to `sessions\`) so inherited legacy uninstall records cannot destroy the only copy of an unsynchronized report.
- **All network operations are absolutely bounded.** DOCX download (45 s), every DOCX upload (`word-sync`, 45 s — including autosaves and final saves), the post-close minimal study-status check (8 s), error-body reads (64 KB) — a stalled server can delay at most one network call, never the clinician's editing session. The companion taskpane's server and bridge fetches likewise carry absolute deadlines (default 30 s, save/print 60–90 s) with Arabic failure toasts. **Editing time is never limited.**
- **User-visible failure.** The helper is silent by design, so a failed Word launch also shows a Windows MessageBox (PowerShell `System.Windows.Forms`, Windows 7-compatible, token/patient-safe Arabic message) in addition to the log — the click can never die silently. The notification script is a **fixed constant**; title and message travel strictly as data through the `MANZOUMA_NOTIFY_TITLE` / `MANZOUMA_NOTIFY_MESSAGE` environment variables and are never interpolated into executable code. The finalize prompt passes the case number the same way (`MANZOUMA_CASE_ID`).
- **Unsynchronized work is never silently deleted.** If the session fails after the clinician edited the document — or any unexpected exception ends it, or the final/draft server sync fails — the live session directory (the DOCX Word currently has open) is left exactly where it is and a MessageBox points the clinician at that exact path; no stale copy is presented as the work to save and the authoritative document is never moved underneath Word's open handle. If another client already **completed** (approved) the study on the server while this Word held unsynchronized local edits, the local DOCX is preserved in place and a dedicated Arabic notice says so — the approved report is never re-uploaded or overwritten.
- **Approved-report protection.** The approved report on the server is never overwritten by the helper; server-side checks remain as defence in depth. The completion check uses a minimal, token-authenticated status endpoint (`GET /api/word-addin/studies/:id/status`) that returns only `{ id, status, report_stage }` — never patient rows, prior reports or templates.
- **Word reuse across consecutive opens** still goes through the shell document-association path (`start`); what is gone is only the daemon that kept a hidden Word process warm.

### 5.1 The remaining COM bridge — what it is, what listens on it, and its limits

The Word Helper still automates Word through COM, and the companion taskpane talks to Word through a **local bridge HTTP server** (`desktop-listener/com-bridge.js`) that exists for exactly one session:

- **Bind:** `127.0.0.1` only (default port **54321**, `DEFAULT_BRIDGE_PORT`; the helper may pick an ephemeral port). Never reachable from other machines — but **fully reachable by any process running as the same user on this machine**.
- **CORS policy:** requests carrying an `Origin` header are accepted only when it exactly matches the RIS `serverOrigin` (plus a `Private-Network-Access` allowance for Edge/Chrome on LAN deployments). **Requests with no `Origin` header (curl, scripts, other local apps) are not origin-checked at all** — CORS never executes an action, it only gates browser reads.
- **Authentication: none.** The bridge does not require the `wlt_` launch token, any handshake or any shared secret. Any local process that can open a socket to 127.0.0.1:54321 can POST to `/insert-text`, `/save-and-close`, `/print-document`, the before-print hook, `/health` or `/events` (SSE) and drive the session: insert text into the open report, trigger save/close + server sync, or trigger the print→WhatsApp finalization. The bridge process lives exactly as long as the editing session.
- **What the bridge never does:** it cannot read files by itself (no file APIs), it does not run shell commands, it cannot reach the network beyond what the enclosed COM/PowerShell steps do, and it is bound to loopback — an outside network cannot talk to it. The Word side is driven through fixed PowerShell scripts with values passed via environment variables, never interpolated shell input.
- **Honest exposure window:** while a session is open, an untrusted local process (same user) could tamper with the report being edited. The mitigation is operational — do not run untrusted software on clinical workstations — not cryptographic. A per-session bridge token is the obvious hardening and is deliberately **out of scope for this release** (it would touch every taskpane call site).
- **Explicit clinician action only.** The bridge's save-and-close endpoint first saves the document (`$doc.Save()`), then closes it without prompting (`Close(0)` after a successful save); if it was the last open document, Word is quit (`$word.Quit()`). This only happens when the clinician explicitly clicks «حفظ وإغلاق» in the companion add-in. No other path closes Word, and nothing ever discards unsaved edits silently.

The 45 s absolute download/upload deadlines and the 25 MB DOCX ceiling guard the network legs only; a clinician's editing session is never bounded by them.

## 6. Security notes (this release)

- Tokens and patient data are never logged by the helper or the bridge. The launch token (`wlt_…`) travels: (a) inside the `manzouma://` protocol URL on the process command line **while the helper is starting** (visible to same-user process enumeration — closes as soon as the helper exits); (b) as a query parameter (`?studyId=&token=&server=&bridgePort=`) in the **Companion Window URL** — i.e. on the `msedge.exe`/`chrome.exe` command line for the whole editing session, enumerable by any same-user process; (c) inside the DOCX custom properties of the file it unlocks; (d) in the `Authorization: Bearer` header to the RIS server and the companion's own server fetches. It is **not** written to disk, logs, the lock file, or the registry, and it is single-purpose and short-lived (study-scoped, one user, minutes-scale TTL). There is **no daemon** anymore: no background port to squat, no handshake, no auth file, no token hand-off between processes. However, note (b) honestly — **the Companion Window command line carries the live token while the window is open**, so the operational rule stands: no untrusted software on clinical workstations. Closing the companion (which happens when Word closes) removes that exposure.
- The local COM bridge is **unauthenticated loopback** (see §5.1): it does not check the token at all. Any same-user local process can drive it during a session. It cannot read files, cannot reach off-host, and is not a privilege escalation — it automates the clinician's own Word instance on the clinician's own document, exactly what a same-user attacker could already do via Word's own COM surface.
- Installation **requires elevation** (administrator; `PrivilegesRequired=admin`) because it registers the machine-wide protocol handler and the uninstaller. It creates an elevated uninstall entry and removes on uninstall: the program files, the protocol registration, the Start Menu uninstall shortcut, the VBS silent launcher — plus **only** the obsolete `ManzoumaWordHelper` Windows startup (Run) value on upgrade (HKLM and HKCU, value-only `deletevalue`). It **never** removes the sessions directory, the `word-helper.lock`, any Run value other than that one obsolete entry, RIS settings or the license state (those live in the RIS server's SQLite DB and `%ProgramData%\MedCore`, untouched by the helper installer).
- **Upgrade and uninstall make timestamped safety copies** of the sessions tree into `%LOCALAPPDATA%\ManzoumaWordHelper\preserved-on-upgrade-<yyyymmdd-hhnnss>\` / `preserved-on-uninstall-<yyyymmdd-hhnnss>\` (pure copies — originals are never moved or deleted; best effort, logged, never fails the install). These sibling folders are unreachable by any sessions-scoped uninstall rule, including **inherited legacy uninstall records** from builds that deleted `sessions\` recursively. The center is responsible for deleting the backups once every report is confirmed synchronized. Settings and licensing are not involved in any of this — nothing licensed lives under the helper's directory.
- The `manzouma://` protocol command is registered by the installer (HKLM, system-wide, per-machine; **requires administrator installation**) and points at `wscript.exe //B //Nologo launch-helper-silent.vbs "<url>"`; the VBS strips quotes and refuses anything that is not a `manzouma://` URL. Launching afterwards as a standard user needs no admin rights.
- The lock file (`%LOCALAPPDATA%\ManzoumaWordHelper\word-helper.lock`) carries only `{ pid, lockId, mode, startedAt }` — no patient data, no credentials, no secret. The Arabic refusal dialog prints the full path verbatim (never truncated).
- `/api/word-addin/config` accepts the taskpane Bearer launch token for facility configuration (no patient data in the response); study-scoped routes keep hard study isolation (including the minimal `/status` route).

## 7. Manual verification matrix — must be run on physical hardware

For each cell: install **elevated as an administrator** (UAC prompt; a reboot is NOT required — the helper registers no startup entries) → log on as the **standard clinical user** → register a study → «الفتح في Word» (on demand — there is no tray icon, no autostart, no background service) → DOCX opens with correct demographics/letterhead → edit → save → RIS shows sync → approve → PDF archive correct → sign out/in → repeat quickly.

| OS | Word 2010 | Word 2013 | Word 2016 | Word 2019 | Word 2021 | Word 2024 | M365 |
|---|---|---|---|---|---|---|---|
| Windows 7 SP1 x64 | ☐ | ☐ | ☐ | n/a (unsupported SKU) | n/a | n/a | n/a (M365 needs Win10+) |
| Windows 8 x64 | ☐ | ☐ | ☐ | ☐ | ☐ | n/a | ☐ |
| Windows 8.1 x64 | ☐ | ☐ | ☐ | ☐ | ☐ | n/a | ☐ |
| Windows 10 x64 | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ |
| Windows 11 x64 | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ |
| 32-bit Word on x64 Windows | ☐ (COM bitness-independent) | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ |
| x86 Windows | ✗ unsupported — do not test | | | | | | |

Also verify, per machine class: a second Windows user launching the helper cannot see or affect the first user's session (per-user profile, per-user lock, one Word instance at a time); a visibly-dead helper's stale lock blocks launch with a clear Arabic dialog naming the **full** lock-file path — **no** second session starts and the clinician is told exactly how to recover (delete `word-helper.lock` once the dead helper is gone, or restart the PC); PACS chip appears only on imaging studies; `/api/word-addin/config` with a valid `wlt_` Bearer returns 200 and contains no patient identifiers (DevTools/Fiddler); the helper never deletes or renames `%LOCALAPPDATA%\ManzoumaWordHelper\sessions` (contents survive uninstall/upgrade); and the timestamped backups (`preserved-on-upgrade-*` / `preserved-on-uninstall-*`) appear next to `sessions\` after install/uninstall whenever sessions hold files — verify them, then decide whether to keep or purge them per center policy. **Inherited legacy uninstall records** from builds whose rules removed `sessions\` recursively cannot be intercepted by the current uninstaller; the upgrade/uninstall backups above are the mitigation. If rolling back to a **legacy** installer build, copy any preserved clinical DOCX to approved storage *before* running that uninstaller.

## 8. Sign-off (to be completed on physical machines)

| Date | Machine / OS / Word | Tester | Result | Notes |
|---|---|---|---|---|
| — | — | — | — | — |

_Related: `tests/win7-compat.test.js` (CI contracts), `tests/word-helper-critical-fixes.test.js` (config/token isolation, all-five-modes launch token, download deadline, PACS gating, paste filter), `tests/word-helper-stability-fixes.test.js` (upload deadline, exclusive lock, recovery preservation, bounded post-close status check), `tests/word-helper-release-defects.test.js` (uninstaller safety, remote-completion preservation, minimal status endpoint, Save/Print determinism, three-contender lock race), PR #66._
