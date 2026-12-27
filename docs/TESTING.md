# Testing

Requirements: [MASTER-VISION.md](MASTER-VISION.md) §17. The original project's
149 tests are **not** counted, reused or claimed. Every number below was
produced by running the suite in this reconstruction.

## Latest full runs (2026-12-27)

| Run | Version | Suite | Result |
| --- | --- | --- | --- |
| Windows 10, Node 26.13.1, lockfile versions | `502617a` | `npm test`, in 17 parts | **1,685 tests in 199 files: 1,682 passed, 1 failed, 2 skipped.** The failure (a cancelled Office conversion reported as a file error) and one skip were fixed in `3625431`; the affected files pass. The other skip does not apply on Windows |
| Linux | `cb7d5c5` | `npm test` | 1,683 of 1,684 passed; the failure was a mistake in a test, fixed in `502617a` |
| Windows 10, from source | `98bca9c` | `npm run test:electron` | 64 of 64 |
| Windows 10, installed program | `de049e4` | `npm run test:electron` with `PAPERWRIGHT_APP_EXE` | 68 of 68 |

The whole suite has not been run again on `3625431`. Details, test tools and open intermittent tests: [RESUME.md](RESUME.md),
[WINDOWS-VERIFICATION.md](WINDOWS-VERIFICATION.md) section 1a and [STATUS.md](STATUS.md). Some tests need more tools than the two that are checked
first: Tesseract, LibreOffice, TeX Live, Python packages and others, listed in the same places.

Everything below this line was written in Phase 1 (November 2026) and is kept because the runner and the layers still work this way.

## Full runs in Phase 1

| Run | Platform and versions | Suite | Result |
| --- | --- | --- | --- |
| Assistant, 2026-11-30, commit `e483242` | Linux, Node v22.23.5; **older dependency versions than the lockfile** (pdfjs-dist 6.2.108, Playwright 1.63.0; see STATUS-PHASE-1.md) | `npm test` (unit 105, engine 67, browser 34) | **206 run, 206 passed, 0 failed, 0 cancelled, 0 skipped** |
| **Owner-reported**, 2026-11-30, commit `e483242` | Windows (build not reported), Node v26.13.1, npm 11.20.0, `npm ci` from the committed lockfile (pdfjs-dist 6.5.438), qpdf 12.4.2 | `npm test` | **206 run, 206 passed, 0 failed, 0 cancelled, 0 skipped**, `RESULT: ALL FILES COMPLETED AND PASSED` |
| **Owner-reported**, same | same | `npm run test:electron` (real Electron 45.5.0) | **13 of 13 passed** |
| **Owner-reported**, same | same | `npm run typecheck`, `typecheck:electron`, `typecheck:react`, `npm run build` | All passed |

The assistant did not see the raw output of the latest Windows run; it is recorded
as reported. Earlier Windows runs that failed (and what was found) are in
STATUS-PHASE-1.md under "Validation findings".

Commands: `npm test` (bounded runner, all files), `npm run test:unit`,
`npm run test:engine`, `npm run test:browser`, `npm run test:electron` (real
Electron, separate), `npm run test:raw` (plain `node --test`, no bounds),
`npm run typecheck`, `npm run typecheck:electron`, `npm run typecheck:react`,
`npm run build`.

## What the runner guarantees

`scripts/run-tests.ts` runs each test file in its own process with a wall-clock
bound, kills the whole process tree on expiry, prints the in-progress test and
live handle kinds before killing, prints a per-file summary, and exits non-zero on
any failure, timeout, cancellation, **skip**, zero-test file or interruption. A
skipped test is never a pass. Consequently **`npm test` requires `qpdf` and poppler's
`pdfinfo`** (found on PATH, or via `PAPERWRIGHT_QPDF`, `PAPERWRIGHT_PDFINFO` or
`PAPERWRIGHT_TEST_TOOLS_DIR`), and on Windows the built `dist\native\pw-replace.exe`.
`npm run check:test-tools` (run automatically first by `npm test`) lists what is missing and
how to install it; a missing tool fails the tests instead of skipping them. Both are test-only
tools (see THIRD-PARTY.md; Windows setup in WINDOWS-BUILD.md).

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
- **Update 2026-11-30:** that possibility materialized once. A Linux `npm test` run reported
  205/206 with only documentation changed; its output was not captured, so the test is
  unidentified, and 14 later runs (7 under CPU load) were all 206/206. Recorded as an open
  item in STATUS-PHASE-1.md; capture full output of every run.

## Windows `npm test` stall (reported 2026-11-29): history and diagnosis status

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
  Linux/Node 22 (179/179 at that time, repeated), and Node 26 and Windows are not available in the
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
- **Outcome:** with the runner in place the Windows full suite later completed
  (see the table at the top). **The original stall was never reproduced or
  diagnosed**, so it is not known whether it can recur.

### First Windows run of the bounded runner: path defect (owner-reported, fixed)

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
makes the argument test fail. The owner's later Windows runs passed.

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

## Electron integration tests

`tests/electron/app.electron.ts` (`npm run test:electron`) launches the built
app in **real Electron** through Playwright, with no mocked Electron module. It
is deliberately not part of `npm test`. In Phase 1 it had only run on Windows
(owner-reported: 13 of 13 passed on `e483242`; an earlier run was 11 of 13, both
failures being test defects, see STATUS-PHASE-1.md). The folder now holds 25 files that drive editing, dialogs, recovery, OCR and more.

- **What it checks:** startup from the `paperwright://` scheme; the page sees the
  preload bridge but no `require`, `module`, `process` or `global`; the renderer
  process reports `sandboxed` via the documented `app.getAppMetrics()` (Windows and
  macOS only); the CSP header; blocked navigation and popups; opening files
  through the real preload and IPC path; rendering, thumbnails, navigation, zoom,
  tabs; error reporting for a non-PDF; dialog cancel; closing documents; process exit.
- **What it cannot check:** the **native file dialog** (the test makes the main
  process answer the dialog and verifies everything after it), real OS drag and
  drop, the native clipboard, display scaling, network-share paths, and Windows
  versions other than the one used. These are manual checks in
  `docs/WINDOWS-VERIFICATION.md`.
- **Security-assertion design:** the exact `webPreferences` live in
  `src/main/window-config.ts` and are unit-tested in
  `tests/unit/window-config.test.ts`, with a source-text guard that `main.ts` uses
  them; the real-Electron tests check behaviour (the first version used
  `getLastWebPreferences()`, which is not in Electron's typings).
- Without Electron installed, the file loads and every group reports as skipped
  with the reason; skips are never counted as passes.

## Not verified at the end of Phase 1 (current list: STATUS.md)

| Requirement (§17) | Status |
| --- | --- |
| Unit, engine, UI, Electron integration tests | Done for the Phase 1 viewer (counts above) |
| Windows compatibility testing | **Partial.** One Windows PC, Node 26: automated tests plus the 8 mandatory manual gates (owner-reported). Six manual checks open; network-share/long paths, 100%/200% scaling, Node 22 and other Windows builds not tested |
| Real-world document testing | **Not done.** Fixtures are synthetic |
| Large-file performance testing | **Not done** |
| Memory-leak testing | Only an open/close accumulation test (DOM, canvases, listeners); no heap measurement |
| Security testing | Policy logic, CSP enforcement and path containment tested (including Windows-shaped inputs); no penetration or fuzz testing |
| Accessibility testing | **Not done** |
| Independent PDF parser validation, save-and-reopen | Not applicable yet (the viewer does not write PDFs); **required from Phase 2 on** |
| Native dialog, real drag and drop, native clipboard | Manually verified on one Windows PC (owner-reported); not automated |

## Test-environment notes of Phase 1

- The Linux workspace's `node_modules` is a symlink to a pre-installed toolchain
  with older versions than the lockfile; there, Electron and the React types are
  absent. The lockfile configuration has been run only on Windows.
- Browser tests run Chromium headless without a GPU. Rendering differences on real
  GPUs or at other display scalings are not covered.
- The synthetic drag-and-drop test dispatches DOM events; it does not exercise an
  operating-system file drag.
