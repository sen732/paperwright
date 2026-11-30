# Paperwright — Current Status

Authoritative requirements: [MASTER-VISION.md](MASTER-VISION.md). This file records
what is true **now**. Nothing here is carried over from the lost original project.

**Last updated:** 2026-11-30. Code baseline: `e483242` on `sen732/paperwright` `main`.

## Evidence conventions

- **Linux (assistant):** run by the assistant in the cloud development workspace
  (Linux, Node v22.23.5). Its `node_modules` is a pre-installed toolchain, **not** a
  `package-lock.json` install (see "Dependency versions").
- **Windows (owner-reported):** run by the project owner on a real Windows PC
  (Node v26.13.1, npm 11.20.0, `npm ci` from the committed lockfile). The assistant
  cannot run Windows or Electron and has **not seen the raw output of the latest
  run**; it relies on the owner's report. The Windows version/build was not reported.
- A statement is only marked **Verified** if a test exercised it on the stated platform.

## Summary

| Item | State |
| --- | --- |
| Current phase | **Phase 1 (architecture and PDF viewer): automated verification complete on Linux and Windows; manual Windows acceptance not yet done.** Phase 1 is **not finalized**. Phase 2 has not started |
| Original application | Lost. Not recovered. |
| Original history / 11 milestones / 149 tests | Historical reports only. **Not** used, reused or claimed anywhere. |
| Full automated suite (`npm test`) | **Linux:** 206 tests, 206 passed, 0 failed, 0 skipped. **Windows (owner-reported, `e483242`):** 206 run, 206 passed, 0 failed, 0 cancelled, 0 skipped, `RESULT: ALL FILES COMPLETED AND PASSED` |
| Real Electron integration (`npm run test:electron`) | **Windows (owner-reported, `e483242`): 13 of 13 passed.** Never run on Linux (Electron unavailable there) |
| TypeScript checks | **Windows (owner-reported):** `typecheck`, `typecheck:electron` and `typecheck:react` all passed with real Electron and React types. Linux: `typecheck` passes; the other two cannot run there |
| Production build | Windows (owner-reported): passed. Linux: passed |
| Encrypted-PDF and corrupted-document tests (need `qpdf`) | Windows (owner-reported, qpdf 12.4.2): all 11 corrupted-document tests and the password-required / wrong-password / correct-password tests passed |
| Reproducible install | **Yes, Windows-verified:** `package-lock.json` (generated on the owner's PC, committed as `5b2aee1`) and `npm ci` passed there. Reviewed by the assistant (see "Dependency versions") |
| Manual Windows acceptance checklist | **Not done** (14 items; see [WINDOWS-VERIFICATION.md](WINDOWS-VERIFICATION.md)) |
| Windows 10/11 compatibility | **Automated checks pass on one Windows PC; not "verified compatible".** Manual checks, other Windows builds, and Node 22 LTS are not covered |
| Feature-complete / release-ready | **No.** Only the viewer exists; nearly all MASTER-VISION features are not started |
| Backup | For each push made by the assistant this phase, the remote hash was checked against local and a fresh clone was inspected (the owner's lockfile commit `5b2aee1` was pulled and reviewed, not independently re-cloned). Procedure in [BACKUP.md](BACKUP.md) |

## What exists and how well it is verified

Statuses follow MASTER-VISION §17: Verified, Implemented but unverified,
Partially implemented, Unsupported, Blocked. "Windows" means the owner-reported
automated run above, not manual testing.

| Area | Status | Evidence / limitation |
| --- | --- | --- |
| Open PDFs from bytes (engine) | Verified (Linux, Windows) | `tests/engine/loading.test.ts` |
| Text, image, multi-page, rotated, CropBox PDFs | Verified (Linux, Windows) | Real generated PDFs, pixel and text checks |
| Corrupted / empty / non-PDF handling | Verified (Linux, Windows) | `tests/engine/corrupted.test.ts`, `tests/unit/pdf-bytes-date-errors.test.ts` |
| Encrypted PDFs: detected and reported | Verified (Windows with qpdf; Linux) | Password **entry is unsupported**; the app reports it. Tests generate files with `qpdf` |
| Page rendering, rotation, coordinates | Verified (Linux, Windows) | Pixel-level checks in Node and in Chromium |
| pdf.js local assets (CMaps, fonts, WASM, ICC), offline | Verified (Linux, Windows) | `tests/engine/assets.test.ts` reads a CMap from the local directory |
| Zoom, fit width, fit page, limits | Verified (Linux, Windows) | Unit tests plus Chromium UI tests |
| Page navigation, thumbnails | Verified (Chromium; real Electron on Windows) | `tests/browser/viewer.test.ts`, `tests/electron/app.electron.ts` |
| View rotation | Verified (Chromium) | Includes pages with their own `/Rotate`. View only; not saved |
| Text selection | Verified (Chromium) | Selection text matches page text; alignment checked |
| Clipboard copy | Partially verified | Headless Chromium only; native Electron/Windows clipboard is a manual item |
| Document information | Verified (Chromium) | Metadata read from real files |
| Multiple tabs (state kept per tab) | Verified (Chromium; real Electron on Windows) | Opening several files adds tabs one at a time; the last opened is active |
| Drag and drop opening | Partially verified | Synthetic DOM events only; a real drag from File Explorer is a manual item |
| Error handling (bad files) | Verified (Chromium; real Electron on Windows) | Messages shown, app stays usable |
| Native "Open" dialog | **Implemented but unverified** | Electron tests make the main process answer the dialog; the real Windows dialog is a manual item |
| Open through real preload + IPC | Verified (real Electron on Windows) | Single validated channel; file bytes read in the main process |
| Resource cleanup | Verified (Linux) | Open/close leaves no DOM, canvases, listeners; workers terminated. Electron shutdown checks passed on Windows; Task Manager check is manual |
| Worker infrastructure (pool, timeout, cancel, crash recovery) | Verified (Linux, Windows) | `tests/engine/workers.test.ts` |
| Electron security configuration | Verified (real Electron on Windows) | Context isolation, sandbox flag (via `app.getAppMetrics()`), no Node in the page, CSP, blocked navigation and popups. The exact `webPreferences` are unit-tested in `src/main/window-config.ts` |
| `paperwright://` asset resolver containment | Verified (Linux, Windows) | `src/main/security.ts`; see "Validation findings". Symlinks inside the root are out of scope (the build produces the root) |
| IPC handlers and file reading | Verified (Linux, Windows) | Logic with injected dialog/file system, plus real Electron IPC |
| React shell (`src/renderer/**/*.tsx`) | Verified (behaviour in Chromium; type-checked on Windows) | |
| Password-protected PDFs: open them | **Unsupported** | Detected and reported; no password prompt yet |

## Dependency versions (important)

The lockfile resolves different (newer) versions than the Linux development
workspace has installed:

| Package | Locked (Windows-verified) | Linux workspace (assistant) |
| --- | --- | --- |
| pdfjs-dist | 6.5.438 | 6.2.108 |
| @napi-rs/canvas | 1.2.1 | 0.1.100 at top level (pdf.js loads a nested 1.0.x) |
| playwright | 1.65.1 | 1.63.0 |
| react / react-dom | 19.3.1 | 19.2.8 |
| electron | 45.5.0 | not installed |
| typescript | 6.0.3 | 6.0.3 |

Consequences: the **Windows run is the only run of the locked dependency set**;
the Linux numbers come from older versions, so passing on both is a good sign
but they are not the same configuration. `package.json` was not changed. The
lockfile review found: lockfile v3; `engines.node >=22.13.0` matches
`package.json`; all 71 resolved URLs are on `registry.npmjs.org`, all have
integrity hashes; only `esbuild` and `fsevents` have install scripts; the
`@napi-rs/canvas` platform packages (including `win32-x64-msvc`) resolve. Not
done: a license audit of the locked set, and `npm ci` on Linux (no registry
access in the workspace).

## Validation findings (Phase 1 validation, 2026-11-28 to 2026-11-30)

Every item below was found by the owner's Windows runs, not by the assistant's
Linux runs. Each cause was diagnosed from evidence; "owner-confirmed" means the
owner's later Windows run passed.

| # | Finding | Cause | Fix and tests | Status |
| --- | --- | --- | --- | --- |
| 1 | `typecheck` TS2339 `getLastWebPreferences` | Assistant used an Electron API from memory that is not in the typings | Exact `webPreferences` moved to `src/main/window-config.ts`, unit-tested; behavioural and `getAppMetrics` checks in real Electron | Owner-confirmed |
| 2 | Electron test "opens PDFs chosen in the dialog": `Expected 2, Actual 1` | **Test race:** files open one after another; test counted after the first tab. Reproduced in Chromium (tab count always 1 then 2) | `waitForTabCount`/`activateTab` helpers; `tests/browser/tabs.test.ts` (6 tests); no assertion removed, no timeout raised | Owner-confirmed |
| 3 | Electron test "navigates and zooms": 30 s timeout | Cascade from #2 (one-page file stayed active) | Test selects `multi.pdf` itself | Owner-confirmed |
| 4 | `npm test` stalled on Windows; "Promise resolution is still pending…" after Ctrl+C | The message is how Node reports tests cancelled by an interrupt (reproduced on Linux). **The original stall was never reproduced or diagnosed** and did not recur once the bounded runner was in use | `scripts/run-tests.ts` (per-file bounds, process-tree kill, diagnostics, non-zero exit on skip/cancel/timeout); async bounded build in the browser harness | Suite completes on Windows; **root cause of the original stall remains unknown** |
| 5 | Runner failed instantly on Windows: `ERR_UNSUPPORTED_ESM_URL_SCHEME … 'c:'` | Assistant passed an absolute path to `node --import`, which takes a module specifier | `scripts/test-runner-args.ts` converts only that path with `pathToFileURL`; 7 tests | Owner-confirmed |
| 6 | 43 engine/worker failures: `Invalid factory url … must include trailing slash` | pdf.js needs asset directory strings ending in `/`; code used `path.sep` (backslash on Windows) | `toPdfJsDirectory`; `tests/engine/assets.test.ts` (7 tests) | Owner-confirmed |
| 7 | 2 `main-security` unit failures | Test expectations hardcoded POSIX paths; the resolver was correct | Platform-aware expectations; resolver unchanged | Owner-confirmed |
| 8 | **Security:** `paperwright://app/C:/Windows/win.ini` failed an independent containment check | Old resolver returned `<root>\C:\Windows\win.ini`: lexically inside the root (it passed the string-prefix check) but with an embedded drive-letter segment; alternate-data-stream and device-name segments passed the same way. **Not shown to read outside the root**; what Windows `fs.readFile` does with those shapes was not run. Exposure needed script already running on the app origin (strict CSP, no remote content) | Segments must be plain names; credentials refused; containment via `path.relative`; `pathApi` parameter so Windows and POSIX rules are tested anywhere; 13 tests (existing malicious inputs unchanged; 9 of the 27 tests in that file fail against the old resolver) | Owner-confirmed in the full Windows run; **no adversarial testing beyond these tests** |

Commits: `831b87a` (#1), `9b04c40` (#2, #3), `79ab3ac` (#4), `01cd5e9` (#5),
`1d6018f` (#6, #7), `e483242` (#8), `5b2aee1` (lockfile, committed by the owner).

## Known gaps and honest caveats

1. **Manual Windows acceptance has not been done** (native dialog, real drag and
   drop from Explorer, native clipboard, paths with spaces and non-ASCII
   characters, network share, no leftover processes in Task Manager, 150%/200%
   display scaling, no network connections observed). The Electron tests stub the
   native dialog.
2. **One Windows PC, one Node version.** Node 22 (the supported baseline in
   `engines`) has not been run on Windows; Windows 10 vs 11 and the build were
   not reported.
3. **No real-world documents.** All fixtures are generated PDFs (MASTER-VISION §17).
4. **No large-file performance, no heap/memory-leak measurement** (only the
   open/close accumulation test), **no accessibility testing**, **no
   penetration or fuzz testing** of the protocol handler or IPC.
5. **The Windows stall in #4 is unexplained.** The runner bounds and reports it;
   it does not prove it cannot recur.
6. **Tests need `qpdf`.** The encrypted-PDF tests skip without it, and the runner
   treats any skip as a failure, so `npm test` fails on a machine without qpdf
   on the PATH. qpdf is a test-only tool, not a dependency of the app.
7. **No packaging or installer**, no auto-update, no licence audit, no chosen
   project licence (MASTER-VISION §18, Phase 10).
8. Electron integration tests are not part of `npm test`; run `npm run test:electron`.
9. Only the pdf.js legacy build is used in Node tests; browser and Electron use the
   standard build.
10. `@types/node` is `^26` while Electron 45 bundles an older Node line; types newer
    than the runtime can allow APIs that do not exist at runtime. Review when
    main-process code grows.

## Next steps

1. Owner decides the Phase 1 checkpoint (see [PHASE-1-REPORT.md](PHASE-1-REPORT.md)),
   including which manual checks must pass before Phase 2.
2. Owner runs the manual checklist and records results.
3. After Phase 1 is finalized, the Phase 2 plan is prepared for approval. No
   Phase 2 code until then. See [ROADMAP.md](ROADMAP.md).
