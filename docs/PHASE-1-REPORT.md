# Phase 1 Completion Report

Phase 1 scope (MASTER-VISION §20): application architecture and PDF rendering.
Baseline: commit `e483242` on `sen732/paperwright` `main`. Date: 2026-11-30.

**Verdict: Phase 1 is finalized (owner decision, 2026-11-30).** It is implemented
and automatically verified on Linux and on one Windows PC, and the eight mandatory
manual Windows checks passed. All Windows results are **owner-reported**; the
assistant has no screenshots or raw logs for the manual checks. Finalized does not
mean finished: Paperwright is **not** feature-complete and **not** ready for public
release. It is a viewer. Nearly all of MASTER-VISION (editing, page management,
annotations, redaction, forms, OCR, conversion, security, accessibility, archival,
advanced features, the full UI, packaging) has not been started.

Evidence conventions are in [STATUS-PHASE-1.md](STATUS-PHASE-1.md). "Owner-reported" means the
assistant relies on the owner's report and has not seen the raw output.

## 1. What is genuinely implemented

A working local PDF viewer in Electron + React + TypeScript, designed to run fully
offline (the code makes no network requests, the CSP blocks remote content, and the
browser tests assert that no request leaves the local origin; a manual
Resource Monitor check on Windows is still open):

- Open PDFs from disk (native dialog through a single validated IPC channel;
  drag and drop), several at once, in tabs with per-tab page and zoom state.
- Page rendering with correct handling of `/Rotate`, CropBox, mixed page sizes,
  high-DPI; text layer with selection; thumbnails; page navigation; zoom, fit width,
  fit page; view rotation (view only, not saved); document information panel.
- Honest error handling: corrupted, empty and non-PDF files are classified;
  **password-protected PDFs are detected and reported as unsupported** (no password
  entry yet).
- Architecture: separate main, preload and renderer; PDF engine and rendering
  engine; a worker pool with timeout, cancellation and crash recovery; resource
  release on close.
- Security: context isolation, sandbox, no Node integration in the page, strict CSP,
  custom `paperwright://app` protocol with path containment, navigation and popup
  blocking, a single validated IPC channel.
- Engineering infrastructure: reproducible install (`package-lock.json`), unit, engine,
  browser and real-Electron test layers, and a bounded test runner.

Not implemented in Phase 1 (listed so nothing is implied): saving or modifying any
PDF, password entry, search, bookmarks, recent files, undo/redo, settings,
light/system themes, installer.

## 2. What is tested, and where

| Layer | Count | Linux (assistant) | Windows (owner-reported) |
| --- | --- | --- | --- |
| Unit | 105 | Passed | Passed (inside the 206) |
| Engine (real PDFs, real pdf.js, real worker threads) | 67 | Passed | Passed (inside the 206) |
| Browser (real Chromium, production CSP) | 34 | Passed | Passed (inside the 206) |
| **`npm test` total** | **206** | **206 passed, 0 skipped** | **206 passed, 0 failed, 0 cancelled, 0 skipped** |
| Real Electron (`npm run test:electron`) | 13 | Not runnable (no Electron) | **13 of 13 passed** |
| TypeScript: `typecheck`, `typecheck:electron`, `typecheck:react` | 3 checks | `typecheck` only | All passed |
| Build | 1 | Passed | Passed |

Windows run details: commit `e483242`, Node v26.13.1, npm 11.20.0, `npm ci`,
Electron 45.5.0 (from the lockfile), qpdf 12.4.2; Windows build not reported.

Test integrity: no test is skipped or filtered by the runner; a skip counts as a
failure. Two deliberate fault injections showed the rotation and fit-width tests
react to real regressions (not a mutation score). Test defects found and fixed in
validation: a tab-count race, a cascading Electron test, a helper race in a text
layer test, a runner path bug. No assertion was weakened to pass.

## 3. What the validation found (and fixed)

Eight issues surfaced only on Windows, all diagnosed from evidence and fixed with
regression tests (details in STATUS-PHASE-1.md): an Electron API used from memory, two test
races, a test-runner stall (**root cause never found**; now bounded and reported),
a Windows `--import` path bug in the runner, a pdf.js asset-directory bug that broke
every open in Node on Windows (43 tests), POSIX-only test expectations, and a
**path-containment weakness** in the `paperwright://` resolver (an embedded drive
letter, alternate-data-stream and device-name segments passed validation; not shown
to read outside the app root). Seven of the eight were my defects. The lesson for
later phases: Linux-green is not Windows-green; Windows paths need explicit tests.

## 4. What is verified, partial, or unverified

| Area | State |
| --- | --- |
| Rendering, navigation, zoom, text selection, thumbnails, tabs, errors, info | **Verified** by automated tests (Linux; Windows automated) |
| Electron security configuration and CSP | **Verified** in real Electron on Windows (owner-reported); no penetration or fuzz testing |
| Offline pdf.js assets | **Verified** (a CMap is read from the local directory; control test fails when the directory is wrong) |
| Native Windows file dialog | **Verified manually** (check #2, owner-reported) |
| Real drag and drop from Explorer; dropped non-PDF shows an error | **Verified manually** (checks #7, #8, owner-reported) |
| Native clipboard copy | **Verified manually** (check #6, owner-reported) |
| Paths with spaces and Unicode via the real app | **Verified manually** (owner-reported). **Network-share and unusually long paths: unverified** |
| Display scaling | **125% and 150% verified manually** (owner-reported). **100% and 200% not separately reported**; GPU rendering unverified |
| Clean shutdown (no orphaned processes); offline operation | **Verified manually** (checks #12, #14, owner-reported) plus Electron shutdown tests. The Resource Monitor observation (no unexplained external connections) is an observation on one machine, **not proof that no network functionality exists** |
| Real-world documents, large files, memory leaks, accessibility | **Not tested** |
| Windows 10 vs 11, other builds, Node 22 LTS on Windows | **Not tested** |
| Licence audit, project licence, installer | **Not done** (Phase 10) |

## 5. Gates and remaining items

**Phase 1 gates: satisfied (owner-reported).** Checks #1, #2, #3, #6, #7, #8, #12 and
#14 passed; no critical security, data-integrity or stability failure was reported.

**Open, required before public release (preferably earlier):** manual checks #4, #5,
#9, #10, #11 and #13. #9 and #13 are partly covered (spaces/Unicode paths; 125% and
150% scaling); network-share paths, unusually long paths, 100% and 200% scaling, and
the other four checks are not done.

**There is no remaining Phase 1 blocker to starting Phase 2 planning.** Phase 2
*implementation* still requires the owner's explicit authorization of the plan.

**Not blockers, but recorded risks carried into Phase 2:**

- The Windows run used Node 26; the declared baseline is Node 22.13+. A Node 22 LTS
  run on Windows is wanted. The Linux workspace runs older dependency versions than
  the lockfile, so Linux and Windows are not the same configuration.
- The original Windows `npm test` stall was never explained. If it recurs, the runner
  will name the test in progress.
- `npm test` needs `qpdf` on the PATH (the encrypted-PDF tests would otherwise skip
  and the runner treats skips as failures). qpdf is a test tool only.
- No real-world or large-file corpus exists. Phase 2 writes PDFs, which makes this
  gap matter more.
- `@types/node` is `^26` while Electron 45 bundles an older Node; review as main-process
  code grows.
- Phase 2 needs two things Phase 1 does not have: a PDF **writing** pipeline and
  **independent** validation of its output (MASTER-VISION §17: save-and-reopen and
  independent parser validation). qpdf's checker is already available on the
  development and Windows machines; whether to adopt it is a Phase 2 plan decision.

## 6. Scope preserved

`docs/MASTER-VISION.md` is unchanged and remains the authority. The full scope
(sections 1 to 22) is still the goal: a fully offline, free, professional
Acrobat-class editor with no fake or placeholder features. The feature matrix lists
every section by status.

## 7. Decisions

- Documentation checkpoint `36d7500`: approved by the owner.
- Phase 1: finalized by the owner on 2026-11-30 with the qualifications above.
- Next: the Phase 2 plan ([PHASE-2-PLAN.md](PHASE-2-PLAN.md)) was approved with decisions
  D1 to D7. Only 2.0 (research and isolated spikes) is authorized; production PDF writing
  needs the owner's separate approval of the chosen architecture.
