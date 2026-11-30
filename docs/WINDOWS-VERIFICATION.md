# Windows and Electron Verification Guide

This file separates **automated verification** (run by the test suites) from
**manual verification** (a person using the app). Only the first has been done.

## 1. Result summary

| Layer | State |
| --- | --- |
| Automated, Windows | **Passed (owner-reported)**, commit `e483242`, see section 2 |
| Manual acceptance on Windows | **Not done.** 14 checks in section 5, all open |
| Windows compatibility claim | **Not made.** One Windows PC and Node v26.13.1 passed the automated checks; that is evidence, not a compatibility certificate |

## 2. Automated verification results (owner-reported)

The assistant could not run Windows and did **not see the raw output** of this
run; these are the owner's reported results.

| Item | Result |
| --- | --- |
| Commit | `e483242` (GitHub `main`) |
| Windows version and build | Not reported |
| Node / npm | v26.13.1 / 11.20.0 (the supported baseline in `engines` is Node 22.13+; Node 22 LTS has **not** been run on Windows) |
| `npm ci` (from the committed `package-lock.json`) | Passed |
| `npm run typecheck`, `typecheck:electron`, `typecheck:react` | All passed |
| `npm run build` | Passed |
| `npm test` | **206 run, 206 passed, 0 failed, 0 cancelled, 0 skipped.** `RESULT: ALL FILES COMPLETED AND PASSED` |
| `npm run test:electron` (real Electron 45.5.0) | **13 of 13 passed:** startup and security checks, context isolation and sandbox, CSP and navigation restrictions, real PDF opening / rendering / thumbnails / navigation, zoom, invalid-file handling, IPC, shutdown |
| qpdf 12.4.2 (test tool, installed locally) | All 11 corrupted-document tests and the password-required / wrong-password / correct-password tests passed |

**What the Electron tests do not cover:** they make the main process answer the
file dialog, so the **native Windows dialog** is untested; real drag and drop
from File Explorer, the native clipboard, display scaling, paths on network
shares and non-ASCII user paths, and Task Manager process cleanup are only
partly or not at all covered. Those are the manual checks below.

History of earlier failing Windows runs and their causes: STATUS.md, "Validation
findings".

## 3. Retest procedure (any machine, Windows PowerShell)

```powershell
git clone https://github.com/sen732/paperwright.git   # or: git pull --ff-only
cd paperwright
git log -1 --oneline
npm ci                          # uses the committed lockfile
npx playwright install chromium # browser tests use Playwright's Chromium
# qpdf must be on PATH: npm test treats skipped tests as failures
npm run typecheck; npm run typecheck:electron; npm run typecheck:react
npm run build
npm test                        # read the Summary table and the RESULT line
npm run test:electron
```

If a file is reported `TIMED OUT`, the output names the test in progress and what
was keeping the event loop alive; send the full output. To run one file:
`node --import tsx scripts/run-tests.ts tests/engine/assets.test.ts`. Record
`node --version` and `winver`. A run on Node 22 LTS (nvm-windows or fnm) is
still wanted.

## 4. Prerequisites

- Windows 10 or 11 (record the build with `winver`).
- Node.js **22.13 or newer**; Git; qpdf (for `npm test`).
- Internet for the one-time install (Paperwright itself is offline).

## 5. Manual acceptance checklist (NOT YET DONE)

**Owner decision (2026-11-30): #1, #2, #3, #6, #7, #8, #12 and #14 are mandatory gates before Phase 2.**
Any critical security, data-integrity or stability failure found while testing also
blocks Phase 2. #4, #5, #9, #10, #11 and #13 stay open and must be done before public
release, preferably earlier.

Run `npm run build` then `npm start`. Record Pass / Fail / Notes for each. "Auto"
shows what the automated suite already covers *in part*; it does not replace the
manual check.

| # | Check | Auto coverage | Result |
| --- | --- | --- | --- |
| 1 | App starts and shows a window titled "Paperwright" | Startup tested in Electron | |
| 2 | **Open** button shows the **native Windows file dialog** filtered to PDF | None (dialog stubbed) | |
| 3 | Select 2 PDFs in the dialog; both open in separate tabs | Opening via IPC tested with a stubbed dialog | |
| 4 | Pages render sharply; thumbnails appear; clicking a thumbnail jumps to the page | Render and thumbnails tested; sharpness is visual | |
| 5 | Zoom in/out, Fit width, Fit page, rotate view all work | Tested in Chromium and Electron | |
| 6 | Select text with the mouse and press **Ctrl+C**; paste into Notepad and confirm the text | Selection tested; native clipboard not | |
| 7 | **Drag a PDF from File Explorer** onto the window; it opens | Synthetic DOM events only | |
| 8 | Drag a non-PDF onto the window; a clear error appears and the app still works | Synthetic events only | |
| 9 | Open a path with spaces and non-ASCII characters (e.g. `C:\Users\Test User\Документы\файл é.pdf`) | Temp-dir paths only | |
| 10 | Open a PDF on a network share or removable drive, if you have one | None | |
| 11 | Open a password-protected PDF; it reports that this is unsupported (no crash) | Engine tests with qpdf files; UI message not checked by eye | |
| 12 | Close all tabs, then close the window; Task Manager shows **no leftover Paperwright/Electron processes** | Electron shutdown checks passed | |
| 13 | Windows display scaling at 150% and 200%: pages stay sharp, UI usable | None | |
| 14 | While the app is open, confirm it makes **no network connections** (Resource Monitor, Network tab) | Chromium tests assert no non-local requests; CSP enforced | |

## 6. Manual results to report back

| Item | Value |
| --- | --- |
| Windows version and build | |
| Node version used for the manual run | |
| Checklist table above | |
| Anything unexpected | |

## Known reasons a Windows run might differ (hypotheses, not findings)

- Antivirus software can slow or block the first Electron launch and may hold
  files in `dist/` (the build and test harness retry or fail with output).
- Path handling: all Windows-only defects found so far were path-related
  (backslash separators, drive letters, `--import` file URLs); manual check 9 and
  10 target more of the same class.
- On Linux as root the Electron test adds `--no-sandbox`; this is test-only and
  not needed on Windows.
