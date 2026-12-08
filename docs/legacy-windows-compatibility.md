# MedCore RIS — Legacy Windows & Microsoft Word Compatibility

_Last updated: 2026-12-08 · Scope: Word Helper (desktop-listener), MedCore server installers, the Word taskpane add-in, and the RIS web UI._

> **Honesty banner.** This document records *statically verified* contracts (CI-enforced source checks, installer floors, and loopback benchmarks) plus a *manual verification matrix* that must be run on **physical machines** before any cell is claimed as physically verified. **No physical Windows/Word hardware was used for this document.** Rows marked "not yet verified" are not supported claims. Do not delay the PR #66 release over this file — it is the checklist for the release-candidate sign-off, not a release blocker.

## 1. Support matrix (targets)

| Windows OS | x64 (AMD64/Intel64) | x86 (32-bit OS) | Notes |
|---|---|---|---|
| Windows 7 SP1 | **Target — supported floor** (`MinVersion=6.1sp1` in both Inno installers) | **Not supported** (all shipped binaries are x64) | Needs SP1 + latest servicing stack updates; TLS 1.2 enabled for any outbound HTTPS (e.g. licensing server). Offline/LAN `http://` deployments unaffected. |
| Windows 8 | Target | Not supported | Mainstream. |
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
- Protocol handler registration is **HKCU-only** (`HKCU\Software\Classes\manzouma`) — no admin rights, works for standard users and non-AD center PCs.
- No product code depends on Windows 10+-only APIs, no WebView2 SDK is referenced anywhere in the repo.

## 3. The taskpane add-in on legacy stacks (accurate statement)

- The add-in (`public/word-addin/taskpane.js`) uses ES2015+ syntax (arrow functions, template literals, optional chaining). Microsoft hosts Office.js add-ins inside an embedded browser whose engine is chosen by the *Office build*, not by us: Word 2016+ / Microsoft 365 normally provide a Chromium/Edge-WebView2-class host (or Trident IE11 on older Office 2016 perpetual builds in some locales/Skus).
- Therefore: on Word 2010/2013 the add-in **does not load at all** — by design. Essential functions are unaffected (see §1). On Word 2016 perpetual with an IE11-class host the add-in may fail to render; the doctor keeps full functionality via the Smart Helper. **We do not claim ES5 compatibility for the add-in in this release.** If a center runs legacy Word 2016, the documented workflow is the Smart Helper link, exactly like Word 2010/2013.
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

## 5. Word Helper performance & single-instance model (measured)

Architecture guarantees (this release):

- **One daemon per user per machine.** `manzouma://` → HKCU command → `wscript launch-silent.vbs` → helper CLI → authenticated handoff → the existing background daemon. A second Startup launch detects the live daemon via an HMAC challenge-response and exits without spawning a second listener (`alreadyRunning`).
- **Login autostart** registered by `desktop-listener/installer/setup.iss` (Startup folder, silent, hidden console; system-tray host optional).
- **Word reuse.** Consecutive opens reuse Word through the shell document-association path (`start`) instead of cold-booting `winword.exe` per case; sessions are serialized through the single daemon — one click never interleaves COM commands with another case.
- **No user prompt, ever, for the handoff.** The URL (carrying the `wlt_` launch token) is handed over only after the loopback peer proves possession of the **user-scoped** 256-bit secret (`daemon-auth.json`, 0600 on POSIX, per-user LOCALAPPDATA ACL on Windows) via `HMAC-SHA256(secret, nonce)` challenge-response. A ported/squatting process cannot harvest tokens — CI test asserts the token never reaches the log file and never reaches a responder without the secret.
- **Duplicate suppression.** Every handed command carries a `cmdId`; the daemon acknowledges repeats (`202 {duplicate:true}`) without re-executing. Timeouts after the request left the CLI are treated as ambiguous and **never** trigger an inline re-run (no double Word session per click).

Measured on this workspace (Linux loopback, indicative — **not** Windows numbers):

| Metric | Result | Notes |
|---|---|---|
| HMAC handshake round-trip | avg **1.5 ms** · p50 1.1 ms · p95 2.4 ms (n=100) | Loopback, tiny payload |
| Authenticated `/open` → 202 ack | avg **1.7 ms** · p50 1.5 ms · p95 3.3 ms (n=30) | Excludes session run (async) |
| End-to-end CLI handoff (prior round, same build) | 34–47 ms · exit 0 | vs 54–56 ms + exit 1 on the inline failure path |
| `/open` ack ≠ document open/save | — | **The ack is not Word.** Document open (COM + template render), edit time by the clinician, and Save→upload→PDF are orders of magnitude larger and are only measurable on physical Windows hardware. Do not benchmark those from Linux CI. |

The 45 s absolute download deadline and the 25 MB DOCX ceiling guard the **download only**; a clinician's editing session is never bounded by them, and a failed download always releases the single-Word session queue.

## 6. Security notes (this release)

- Tokens and patient data are never logged by the helper; the launch token travels only inside (a) the DOCX custom properties of the file it unlocks, (b) the `Authorization: Bearer` header to the RIS server, (c) the authenticated loopback handoff to the user's own daemon — all three are deliberate, minimal channels.
- The daemon's `/health` endpoint intentionally proves nothing; identity comes from the HMAC proof. `/open` without the secret returns `401 {"error":"unauthorized"}` before the payload is parsed.
- The auth file is deleted when the daemon shuts down; a stale file from a crash only allows the user's *next* daemon to re-handshake — it never grants access to another user's sessions (per-user file, per-user daemon).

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

Also verify, per machine class: second concurrent user cannot see/hijack the first user's helper (separate daemons/auth files); PACS chip appears only on imaging studies; `/api/word-addin/config` with a valid `wlt_` Bearer returns 200 and contains no patient identifiers (DevTools/Fiddler); a tampered `daemon-auth.json` makes handoff fail *closed* (inline fallback, token never forwarded).

## 8. Sign-off (to be completed on physical machines)

| Date | Machine / OS / Word | Tester | Result | Notes |
|---|---|---|---|---|
| — | — | — | — | — |

_Related: `tests/win7-compat.test.js` (CI contracts), `tests/word-helper-critical-fixes.test.js` (IPC auth, download deadline, dedupe, PACS gating, paste filter), PR #66._
