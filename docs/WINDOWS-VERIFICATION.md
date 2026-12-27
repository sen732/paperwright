# Windows and Electron Verification Guide

This file separates **automated verification** (run by the test suites) from
**manual verification** (a person using the app). Both have now been done for the Phase 1 gates, as owner-reported results; the assistant has no screenshots or logs.

## 1. Result summary

| Layer | State |
| --- | --- |
| Automated, Windows | **Latest: 2026-12-27, section 1a.** Phase 1: passed (owner-reported), commit `e483242`, section 2 |
| Manual acceptance on Windows | **The 8 mandatory gate checks passed (owner-reported, 2026-11-30).** Six checks stay open (section 5) |
| Windows compatibility claim | **Not made.** One Windows PC and Node v26.13.1 passed the automated checks and the 8 gate checks; that is evidence, not a compatibility certificate |

## 1a. Assistant-run results on the owner's Windows PC (latest; details in RESUME.md)

| Layer (2026-12-27) | Commit | Result |
| --- | --- | --- |
| Headless suite | `502617a` | 1,682 of 1,685 passed, 1 failed, 2 skipped. The failure and one skip are fixed in `3625431`; the affected files pass |
| Real program, installed copy | `de049e4` | 68 of 68 |
| Real program, from source | `98bca9c` | 64 of 64 |
| Installer: install, upgrade, uninstall, "Open with", printing to PDF, bundled text recognition, portable copy | `f3b586b` | Works |

Not tested: Windows 11 and a physical printer. The runs before these:

These runs were made by the Windows Claude Code session on the owner's PC: Windows 10 Home 19045, Node 26.13.1, Electron 45.5.0.
It saw the raw output.

| Layer | Commit | Result |
| --- | --- | --- |
| Headless suite (`scripts/run-tests.ts`: unit, engine, browser in Chromium) | `bf5fbcf` | 1536 of 1540 passed. The 3 failures are fixed in `f25ae7e`, see below. The skip is POSIX file permissions, which don't apply on Windows |
| Real Electron (`tests/electron/*.electron.ts`) | see RESUME.md | last complete run 60 of 60 (`6f07729`). New since then: toolbar, offline, OCR German/French (2 of 2) |
| Manual | | no new manual checks by the owner since the Phase 1 gates |

Of the 3 failures at `bf5fbcf`:
- public-key-encryption failed intermittently: a test bug, OpenSSL's text-mode output on Windows. Fixed, and passed 60 of 60.
- batch-ui's Cancel step: a test race. Fixed, and passed 3 of 3.
- optimize-ui timed out 3 times in about 15 runs. The cause is **not found yet**. It passed 12 runs in a row alone afterwards.

Test tools used. All are in `%USERPROFILE%\pw-test-tools` unless a path is given, and none ships with Paperwright:
- poppler 26.09 (Windows build, no pdfsig)
- MSYS2 2026-12-16, with poppler's pdfsig (NSS), TeX Live (pdflatex, xelatex, kpsewhich, colorprofiles, pdfx), ImageMagick 7
  (`magick`), xmllint and wkhtmltopdf. Its `ucrt64\bin` goes **last** on PATH.
- pandoc 3.15
- Inter 4.1, found through `PAPERWRIGHT_TEST_FONT_DIRS` and an MSYS2 fontconfig entry
- Temurin JRE 21.0.13.1 with pdftk-java 3.3.3, started through a small `pdftk.exe` launcher
- Tesseract 5.4 in Program Files. deu and fra from tessdata_fast 4.1.0 are in `tessdata-fast-4.1.0`, set through TESSDATA_PREFIX.
- qpdf 12.4.2 and LibreOffice in Program Files
- Python with pikepdf, pypdf 7, reportlab, Pillow and fontTools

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

History of earlier failing Windows runs and their causes: STATUS-PHASE-1.md, "Validation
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

## 5. Manual acceptance checklist

**Owner decision (2026-11-30): #1, #2, #3, #6, #7, #8, #12 and #14 are mandatory gates before Phase 2.**
Any critical security, data-integrity or stability failure found while testing also
blocks Phase 2. #4, #5, #9, #10, #11 and #13 stay open and must be done before public
release, preferably earlier.

Run `npm run build` then `npm start`. "Auto" shows what the automated suite already
covers *in part*; it does not replace the manual check. "Result" is the owner's report.

| # | Check | Auto coverage | Result |
| --- | --- | --- | --- |
| 1 | App starts and shows a window titled "Paperwright" | Startup tested in Electron | **PASS** (owner-reported): starts, stays responsive, title "Paperwright" |
| 2 | **Open** button shows the **native Windows file dialog** filtered to PDF | None (dialog stubbed) | **PASS** (owner-reported): native Windows dialog |
| 3 | Select 2 PDFs in the dialog; both open in separate tabs | Opening via IPC tested with a stubbed dialog | **PASS** (owner-reported; confirmed on request, since the owner's first list did not name it) |
| 4 | Pages render sharply; thumbnails appear; clicking a thumbnail jumps to the page | Render and thumbnails tested; sharpness is visual | Open (not reported) |
| 5 | Zoom in/out, Fit width, Fit page, rotate view all work | Tested in Chromium and Electron | Open (not reported) |
| 6 | Select text with the mouse and press **Ctrl+C**; paste into Notepad and confirm the text | Selection tested; native clipboard not | **PASS** (owner-reported): native clipboard |
| 7 | **Drag a PDF from File Explorer** onto the window; it opens | Synthetic DOM events only | **PASS** (owner-reported): real drag from File Explorer |
| 8 | Drag a non-PDF onto the window; a clear error appears and the app still works | Synthetic events only | **PASS** (owner-reported; confirmed on request) |
| 9 | Open a path with spaces and non-ASCII characters (e.g. `C:\Users\Test User\Документы\файл é.pdf`) | Temp-dir paths only | **Partly covered:** the owner reported paths with spaces and Unicode characters passing. **Unusually long paths are unverified.** Open |
| 10 | Open a PDF on a network share or removable drive, if you have one | None | Open (network-share and removable-drive paths **unverified**) |
| 11 | Open a password-protected PDF; it reports that this is unsupported (no crash) | Engine tests with qpdf files; UI message not checked by eye | Open (not reported) |
| 12 | Close all tabs, then close the window; Task Manager shows **no leftover Paperwright/Electron processes** | Electron shutdown checks passed | **PASS** (owner-reported): clean shutdown, no orphaned processes |
| 13 | Windows display scaling at 150% and 200%: pages stay sharp, UI usable | None | **Partly covered:** 125% and 150% reported passing. **100% and 200% were not separately reported.** Open |
| 14 | While the app is open, confirm it makes **no network connections** (Resource Monitor, Network tab) | Chromium tests assert no non-local requests; CSP enforced | **PASS** (owner-reported): no unexplained external connections seen. **This is an observation, not proof that no network functionality exists.** |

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
- Path handling: four of the eight issues found in Phase 1 validation were Windows path
  handling (backslash separators, drive letters, `--import` file URLs, containment of
  drive-letter segments); network-share and long-path checks target more of the same class.
- On Linux as root the Electron test adds `--no-sandbox`; this is test-only and
  not needed on Windows.
