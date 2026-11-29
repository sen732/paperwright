# Windows and Electron Verification Guide

**Status: nothing in this file has been executed on Windows, and the Electron
tests have never been executed anywhere.** Paperwright makes no Windows
compatibility claim. This guide is the reproducible procedure for establishing
one on a Windows 10 or 11 machine. Please send back the filled-in results table
at the end; only then can STATUS.md change.

## 1. Prerequisites

- Windows 10 or 11 (record the exact build: `winver`).
- Node.js **22.13 or newer** (`node --version`). Node 24 is also accepted.
- Git.
- Internet access for the one-time install (Paperwright itself is offline; only
  setup needs the network).

## 2. Get the code and install

```powershell
git clone https://github.com/sen732/paperwright.git
cd paperwright
npm install
```

The repository has **no `package-lock.json` yet**, so the first install is
`npm install`, which creates one. Please keep the generated file and tell us
whether the install reported any warnings, peer-dependency conflicts or errors
(copy the full output). After that file is committed, use `npm ci` for clean
installs.

```powershell
npx playwright install chromium    # browser tests use Playwright's Chromium
```

## 3. Static checks and build

```powershell
npm run typecheck           # .ts code (expected to pass)
npm run typecheck:react     # .tsx code; first real check, outcome unknown
npm run typecheck:electron  # main process + preload; first real check, outcome unknown
npm run build
```

`typecheck:react` and `typecheck:electron` have never completed successfully
anywhere, because their type packages were unavailable. Any errors they report
are genuine findings, not necessarily regressions.

## 4. Automated tests

```powershell
npm test                    # unit, engine, and real-Chromium browser tests
npm run test:electron       # real Electron (skips with a message if Electron is missing)
```

Expected on Linux (already observed): `npm test` = 179 passed, 0 failed.
`npm run test:electron`: first Windows run (owner-reported) was 11 passed, 2 failed; the fixes are unverified until you re-run it. Expected after the fix: 13 passed, 0 failed.

If the Electron window cannot start, note the console output.

## 5. Manual checks (cannot be automated)

Run `npm run build` then `npm start`, and record Pass / Fail / Notes for each.

| # | Check | Result |
| --- | --- | --- |
| 1 | App starts and shows a window titled "Paperwright" | |
| 2 | **Open** button shows the **native Windows file dialog** filtered to PDF | |
| 3 | Select 2 PDFs in the dialog; both open in separate tabs | |
| 4 | Pages render sharply; thumbnails appear; clicking a thumbnail jumps to the page | |
| 5 | Zoom in/out, Fit width, Fit page, rotate view all work | |
| 6 | Select text with the mouse and press **Ctrl+C**; paste into Notepad and confirm the text | |
| 7 | **Drag a PDF from File Explorer** onto the window; it opens | |
| 8 | Drag a non-PDF onto the window; a clear error appears and the app still works | |
| 9 | Open a path with spaces and non-ASCII characters (e.g. `C:\Users\Test User\Документы\файл é.pdf`) | |
| 10 | Open a PDF on a network share or removable drive, if you have one | |
| 11 | Open a password-protected PDF; it reports that this is unsupported (no crash) | |
| 12 | Close all tabs, then close the window; check Task Manager shows **no leftover Paperwright/Electron processes** | |
| 13 | Windows display scaling at 150% and 200%: pages stay sharp, UI usable | |
| 14 | While the app is open, confirm it makes **no network connections** (Resource Monitor, Network tab) | |

## 6. Results to report back

| Item | Value |
| --- | --- |
| Windows version and build | |
| Node version | |
| `npm install` clean? (warnings / conflicts) | |
| `typecheck` / `typecheck:react` / `typecheck:electron` | |
| `build` | |
| `npm test` (passed / failed / skipped) | |
| `npm run test:electron` (passed / failed / skipped) | |
| Manual table above | |
| Anything unexpected | |

## Known reasons a Windows run might differ (hypotheses, not findings)

- Path handling: code uses `node:path` and tests use `os.tmpdir()`, but worker
  thread file paths and `file:` URL conversions have only run on Linux.
- Electron requires a display; on Windows this is normal, on headless Linux use
  `xvfb-run`.
- On Linux as root the Electron test adds `--no-sandbox`; this is test-only and
  is not needed on Windows.
- Antivirus software can slow or block the first Electron launch.
