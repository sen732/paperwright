# Testing

Requirements: [MASTER-VISION.md](MASTER-VISION.md) §17. The original project's
149 tests are **not** counted, reused or claimed. Every number below was
produced by running the suite in this reconstruction.

## Latest full run

Date: 2026-11-29 (3 consecutive full runs). Platform: **Linux (cloud container) only.** Node v22.23.5,
pdfjs-dist 6.2.108, Playwright 1.63.0 with Chromium build 1243, pdf-lib 1.17.1.

| Suite | Tests | Passed | Failed | Skipped |
| --- | --- | --- | --- | --- |
| Unit (`tests/unit`) | 105 | 105 | 0 | 0 |
| Engine (`tests/engine`) | 67 | 67 | 0 | 0 |
| Browser (`tests/browser`, real Chromium) | 34 | 34 | 0 | 0 |
| **Total** | **206** | **206** | **0** | **0** |

Commands: `npm test` (all), `npm run test:unit`, `npm run test:engine`,
`npm run test:browser`, `npm run typecheck`, `npm run build`.

## What each layer actually does

- **Unit:** pure logic (geometry, zoom, layout, errors, PDF byte checks, date
  parsing, scheduler, security policy, IPC handlers, file reading). No mocks of
  the thing under test; the IPC and file tests inject a fake dialog and file
  system *around* real logic.
- **Engine:** real PDF files generated at test time with pdf-lib (text, image,
  multi-page mixed sizes, per-page `/Rotate`, CropBox) are opened with the real
  pdf.js, rendered with `@napi-rs/canvas`, and checked by pixel and text content.
  Corrupted inputs (truncated, header-only, garbage, plain text, empty) must be
  rejected with the right error code. Cleanup tests check sessions, listeners and
  worker threads are released. Worker tests use real `worker_threads`.
- **Browser:** the production build is served with the **production
  Content-Security-Policy** and driven in real headless Chromium through
  Playwright. Tests assert on pixels, selection text, scroll position, DOM
  counts, console errors, CSP violations and that no request leaves the origin.

## Verification of the tests themselves

Deliberate fault injection (2026-11-27): (1) renderer ignoring view rotation
→ 2 engine tests failed; (2) fit-width ignoring padding → 2 unit tests failed.
Both faults were reverted and the files confirmed byte-identical. Only these two
mutations were tried; this is not a mutation-testing score.

## Test reliability: one intermittent failure found and fixed

During the pre-commit gate, one browser test ("the text layer is aligned with
the rendered glyphs") failed intermittently in the full suite (about 2 of the
first 6 full runs) although it passed 14/14 in isolation.

- **Cause (measured, not assumed):** a race in the shared test helper
  `waitForPageRendered`. After a zoom click the page box is resized at once, but
  the old canvas and text layer stay on screen until the re-render finishes (by
  design). The helper only checked "canvas has pixels and text exists", which was
  already true for that stale render, so the test sometimes measured old content
  against the new layout. In the captured failing states the text layer still had
  `--total-scale-factor: 1.784` while the zoom target was 2.
- **Not a rendering defect:** the viewer keeps the old render visible until the new one is
  ready, and the final state was aligned. An earlier guess (a text-layer timing
  issue) was tested and **not** confirmed, and a first version of the fix broke a
  different test (rotated pages) before being corrected; both are why the helper
  now compares the layout width of the canvas and text layer with the page box.
- **After the fix:** 8 consecutive full-suite runs passed (167/167, 0 skipped), and
  the three affected tests passed 49/49 repeated runs under heavy CPU load.
- **Limit:** intermittent failures can still exist elsewhere. Eight clean runs
  lower, but do not remove, that possibility.

## Windows `npm test` stall (reported 2026-11-29): diagnosis status

Owner-reported: Windows, Node v26.13.1, commit 5b2aee1. `npm ci`, the three typechecks,
the build and the real-Electron tests passed. `npm test` ran the browser tests, stalled,
and after Ctrl+C reported "Promise resolution is still pending but the event loop has
already resolved" across browser, engine and unit files.

- **Established (reproduced on Linux, Node 22):** that message is how Node's test runner
  reports every test that was still pending when the process was interrupted (and for a
  test awaiting a promise when nothing keeps the event loop alive). After Ctrl+C it
  appears for queued files that never ran, including pure unit tests. So the many-file
  message is a symptom of the interrupt, **not** many separate failures. The real fault is
  the single earlier stall, which first appeared during the browser tests.
- **NOT established:** what stalled. It has not been reproduced: the full suite passes on
  Linux/Node 22 (179/179, repeated), and Node 26 and Windows are not available in the
  development workspace. No root cause is claimed.
- **Hazards found by reading the code (fixed, but not proven to be the cause):**
  the browser harness built the app with a *synchronous* child process and no limit, so
  any stall there would freeze the entire test process silently (no watchdog or Ctrl+C
  handling can run); `close()` could leave the HTTP server open if closing the browser
  threw; Windows file-locking could fail temp-dir cleanup; and `test:browser` ran two files
  in parallel, both rebuilding `dist/`.
- **Changes (no test skipped, filtered or weakened; no assertion or timeout changed):**
  `scripts/run-tests.ts` runs each file in its own process, one at a time, with a
  wall-clock bound (300 s browser, 180 s others), kills the whole process tree on expiry,
  prints the in-progress test and live handle kinds first (`tests/support/diagnostics.ts`),
  prints a per-file summary, and exits non-zero on any failure, timeout, cancellation,
  skip or interruption. `buildApp` is now asynchronous with a 120 s bound and its
  own output in the error; Chromium launch is bounded (60 s); `close()` always runs every
  step and retries Windows file removal. `npm test`/`test:unit`/`test:engine`/`test:browser`
  use the runner; the original command remains as `npm run test:raw`.
- **Status:** Linux 179/179 through the new runner. **The Windows full suite is not
  verified** until the owner's run reports `RESULT: ALL FILES COMPLETED AND PASSED`.

### First Windows run of the bounded runner: path defect (owner-reported, fixed, unverified)

All 16 files failed instantly with `ERR_UNSUPPORTED_ESM_URL_SCHEME ... Received protocol 'c:'`.
**Cause (precise boundary):** `scripts/run-tests.ts` passed the absolute path of
`tests/support/diagnostics.ts` to `node --import`. `--import` takes a *module specifier*
(resolved like `import()`), so `C:\...` is parsed as a URL with scheme `c:`. Absolute POSIX
paths are accepted there, which is why Linux never showed it (reproduced here with
`node --import "C:\Users\Test User\pre.mjs"`). It was my defect, introduced in 79ab3ac.
Not every path is converted: `--import tsx` is a package name and the test file given to
`--test` is a filesystem path/glob and must stay one. Fix: `scripts/test-runner-args.ts`
converts only the `--import` path with `pathToFileURL`. Regression tests
(`tests/unit/test-runner-args.test.ts`, 7 tests) cover Windows drive, UNC, space, non-ASCII
and `#`/`%` paths, show Node rejecting the raw form, and run the real runner from a
directory with spaces to check exit codes (pass 0, failure 1, skip 1). Reverting the fix
makes the argument test fail. **The Windows run of the fix has not happened; Windows
remains unverified.**

### Targeted reproduction commands (Windows PowerShell)

```powershell
git pull --ff-only
npm ci
npm test                                   # bounded runner; read the Summary table
node --version                             # record it; Node 22 LTS is the supported baseline
# If a file is TIMED OUT, run just it, and send the full output:
node --import tsx scripts/run-tests.ts tests/browser/tabs.test.ts
node --import tsx scripts/run-tests.ts tests/browser/viewer.test.ts
# Shorter bound, to get the diagnostics sooner:
$env:PAPERWRIGHT_FILE_TIMEOUT_S=90; npm run test:browser; Remove-Item Env:PAPERWRIGHT_FILE_TIMEOUT_S
# Compare with the old unbounded runner (Ctrl+C if it stalls):
npm run test:raw
# Isolate Node 26 from Windows: repeat with Node 22 LTS (nvm-windows / fnm) and compare.
```

## Electron integration tests: first Windows run 11/13 (owner-reported)

First real run (project owner, Windows, Node v26.13.1): 13 tests, 11 passed, 2 failed,
0 skipped. Both failures were test defects, fixed in the next commit and **not yet
re-run on Windows**: a tab count taken after the first of two sequentially opened
files, and a second test depending on state the first left behind. Details in
STATUS.md. The sections below are the original design notes.

## Electron integration tests: written (originally never executed)

`tests/electron/app.electron.ts` (run with `npm run test:electron`) launches the
built app in **real Electron** through Playwright's Electron support, with no
mocked Electron module. It is deliberately **not** part of `npm test`.

- **Status: never executed anywhere.** The `electron` package cannot be installed in
  the development workspace. Every test in it is therefore unproven and may
  itself contain mistakes that only a real run will reveal.
- **What it checks:** startup from the `paperwright://` scheme, secure
  `webPreferences` (context isolation, no Node integration, sandbox), that the
  page sees only `openPdfFiles` and no `require`/`process`/`ipcRenderer`, the CSP
  header, blocked navigation and popups, opening files through the real
  preload and IPC path, rendering, thumbnails, navigation, zoom, tabs, error
  reporting for a non-PDF, dialog cancel, closing documents, and process exit.
- **What it cannot check:** the native file dialog (the test makes the main
  process answer the dialog and verifies everything after it), real OS drag and
  drop, the native clipboard, and Windows behaviour. These are manual checks in
  `docs/WINDOWS-VERIFICATION.md`.
- **Security-assertion design (changed 2026-11-28):** the first version read the live
  window's settings with `webContents.getLastWebPreferences()`. The project owner's
  Windows `npm run typecheck` showed that method is not in Electron's typings. It was
  replaced, keeping the intent, by: (1) the exact values in `src/main/window-config.ts`,
  unit-tested in `tests/unit/window-config.test.ts`, with a source-text guard that
  `main.ts` uses them; (2) a real-Electron behavioural test that the page has the
  preload bridge (which only works with context isolation) and no `require`,
  `module`, `process` or `global`; (3) a real-Electron test that the renderer process
  reports `sandboxed === true` through the documented `app.getAppMetrics()` (Windows
  and macOS only; skipped on Linux). Items (2) and (3) are unexecuted.
- **Observed here:** with Electron absent, the file loads, type-checks, and every
  test group is reported as skipped with the reason "the electron package is not
  installed". Skips are never counted as passes.

## Validation-pass checks that were run (2026-11-28)

| Check | Result |
| --- | --- |
| Registry reachable | No (DNS resolution of `registry.npmjs.org` fails) |
| Imports vs declared dependencies | All imported packages are declared; `@napi-rs/canvas` (indirect) was added; see STATUS.md |
| Installed versions satisfy declared ranges | Yes for everything installed; `electron`, `@types/react`, `@types/react-dom` are not installed here |
| `npm run typecheck:react` | Fails only for reasons explained by the missing React types; not meaningful as verification |
| Preload bundle contents | One `require("electron")`, no ESM syntax |

## Not verified — do not infer otherwise

| Requirement (§17) | Status |
| --- | --- |
| Real Electron testing | **Not done.** Tests are written (`npm run test:electron`) but have never been executed; `electron` is unavailable in the development workspace |
| Windows compatibility testing | **Not done.** All results are Linux-only; a procedure is in `docs/WINDOWS-VERIFICATION.md` |
| Real-world document testing | **Not done.** Fixtures are synthetic |
| Large-file performance testing | **Not done** |
| Memory-leak testing | Only an open/close accumulation test (DOM, canvases, listeners); no heap measurement |
| Security testing | Policy logic and CSP enforcement tested; no penetration or fuzz testing |
| Accessibility testing | **Not done** |
| Independent PDF parser validation | Not applicable yet (the viewer does not write PDFs) |
| Type-checking of `.tsx` and Electron entry files | **Not done** (types unavailable offline) |

## Known test-environment notes

- `node_modules` is a symlink to a pre-installed toolchain directory in this
  workspace; there is no lockfile yet.
- Browser tests run Chromium headless without a GPU. Rendering differences on
  real GPUs or on Windows are not covered.
- The synthetic drag-and-drop test dispatches DOM events; it does not exercise
  an operating-system file drag.
