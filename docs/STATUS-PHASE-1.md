# Historical status: Phase 1 and the start of Phase 2 (2026-12-06)

> **Kept as a record, not current.** This is `STATUS.md` as it stood on 2026-12-06, including the Phase 1 "Validation findings". Where it says that
> something does not exist, is not tested on Windows or is not packaged, that may have changed since: see [STATUS.md](STATUS.md).

Authoritative requirements: [MASTER-VISION.md](MASTER-VISION.md). This file records
what is true **now**. Nothing here is carried over from the lost original project.

**Last updated:** 2026-12-06. Code baseline `8d7b93c` on `sen732/paperwright` `main` (Windows-verified by the owner for page editing and the flicker fix). Uncommitted since then (Linux only): text-selection fix and tab-position fix; Linux full suite 430/430. See docs/perf/text-selection.md and docs/PHASE-2-EDITING.md.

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
| Current phase | **Phase 1 (architecture and PDF viewer): finalized by the owner on 2026-11-30** on the strength of the automated results below and the eight mandatory manual Windows checks (owner-reported). **Qualifications apply** (next rows and "Known gaps"): it is a viewer, not a release candidate. **Phase 2 — PDF Editing and Page Management:** plan approved with decisions D1 to D7; **implementation batch 1 (page editing, Save/Save As, native-helper packaging and hardened saves) written and tested on Linux (308 of 308 automated tests, `npm run typecheck` clean), local and not yet committed**: see [PHASE-2-EDITING.md](PHASE-2-EDITING.md) and [WINDOWS-BUILD.md](WINDOWS-BUILD.md); the helper has never been compiled by the assistant, and real Electron and Windows verification, `typecheck:react`/`typecheck:electron`, and a verified lockfile are all outstanding ([PHASE-2-PLAN.md](PHASE-2-PLAN.md), [PHASE-2-1-ADR-DRAFT.md](PHASE-2-1-ADR-DRAFT.md), [RESUME.md](RESUME.md)) |
| Original application | Lost. Not recovered. |
| Original history / 11 milestones / 149 tests | Historical reports only. **Not** used, reused or claimed anywhere. |
| Full automated suite (`npm test`) | **Linux:** 206 tests, 206 passed, 0 failed, 0 skipped. **Windows (owner-reported, `e483242`):** 206 run, 206 passed, 0 failed, 0 cancelled, 0 skipped, `RESULT: ALL FILES COMPLETED AND PASSED` |
| Real Electron integration (`npm run test:electron`) | **Windows (owner-reported, `e483242`): 13 of 13 passed.** Never run on Linux (Electron unavailable there) |
| TypeScript checks | **Windows (owner-reported):** `typecheck`, `typecheck:electron` and `typecheck:react` all passed with real Electron and React types. Linux: `typecheck` passes; the other two cannot run there |
| Production build | Windows (owner-reported): passed. Linux: passed |
| Encrypted-PDF and corrupted-document tests (need `qpdf`) | Windows (owner-reported, qpdf 12.4.2): all 11 corrupted-document tests and the password-required / wrong-password / correct-password tests passed |
| Reproducible install | **Yes, Windows-verified:** `package-lock.json` (generated on the owner's PC, committed as `5b2aee1`) and `npm ci` passed there. Reviewed by the assistant (see "Dependency versions") |
| Manual Windows acceptance | **The 8 mandatory gate checks (#1, #2, #3, #6, #7, #8, #12, #14) passed (owner-reported).** Six checks remain open and are required before public release: #4, #5, #9, #10, #11, #13 (two of them are partly covered, see [WINDOWS-VERIFICATION.md](WINDOWS-VERIFICATION.md) section 5). No screenshots or logs were supplied to the assistant |
| Windows 10/11 compatibility | **Automated checks and 8 manual gate checks pass on one Windows PC (owner-reported); not "verified compatible".** Not covered: network-share paths, unusually long paths, 100% and 200% display scaling, Windows builds other than the owner's, Node 22 LTS |
| Phase 2 research evidence | `spikes/phase-2.0/` (isolated; outside build, typecheck, tests): write-engine matrix, text-edit prototype, malformed-input and incremental-append experiments are **Linux, assistant-run, synthetic corpus**. Windows atomic-save probe (10 tests: 8 OK, 2 expected EPERM rejections, 0 unexpected failures) and metadata experiment are **owner-reported, one machine, one local filesystem**: Node rename lost creation time, an explicit ACL entry and the Zone.Identifier stream; .NET `File.Replace` kept every measured property except content and last-write time; the backup kept all measured properties. No network-share, USB, OneDrive, antivirus or power-loss testing; no crash-safety or durability claim |
| Phase 2 architecture direction | Approved 2026-12-01 as a **direction only**: native helper executable for file replacement (subject to a feasibility experiment, language undecided), Zone.Identifier preserved by default, page rotation first. A native-helper feasibility experiment now exists (`spikes/phase-2.0/native-helper/`, built from commit `cd170af`). **Owner-reported Windows 10 (build 19045) results, one machine, local volume:** builds with w64devkit GCC 16.2.0 to 26,624 bytes, two builds byte-identical, imports only ADVAPI32/KERNEL32/msvcrt (no network DLLs); 86 portable checks pass natively; 68 harness entries = 65 PASS, 0 FAIL, 2 SKIPPED (symlink file S10c, race stress S15), 1 INFO (S12: the helper waits on an unclosed stdin, so the caller must impose a timeout). Metadata (creation time, one explicit ACE, Zone.Identifier) was preserved in one scenario; exact Win32 codes were reported (5 read-only/deny ACE, 32 sharing violation). **Identified harness defect:** the junction scenario (S10b) passed for the wrong reason (it was rejected on the backup path, so the junction defence was not exercised); the revised harness is pending review and has not been run. **Not verified:** junction/reparse-point rejection, real `ReplaceFileW` partial-failure states (1175-1177) and their classification, mid-replace interruption (the 40 kills never observed an intermediate state), recovery actually executed, race stress, other volumes. **This is a feasibility experiment, not production readiness**; the custom incremental writer still needs a separately approved design; no production editing code exists |
| Phase 2 page editing, batch 1 (uncommitted) | Implemented and tested on **Linux only**: rotate, delete, reorder, duplicate, insert, extract, merge, split, undo/redo, Save/Save As, close prompts. Full suite on Linux: 288 tests, 287 pass; the one failure is a pre-existing intermittent viewer test (observed 7/100 on the committed baseline). Typecheck passes. **Not run on Windows or in real Electron; the Windows overwrite path needs the native helper, which is not packaged.** Existing-text editing is not implemented |
| Phase 2 crop/resize, headers/footers/numbers/watermarks, bookmarks (uncommitted, after `f618997`) | Implemented and tested on **Linux only** (assistant): crop and resize (with content scaling), header/footer/page numbers/Bates/watermark as real text, bookmark panel with add/rename/move/indent/delete/re-point. Details, limits and test names in [PHASE-2-EDITING.md](PHASE-2-EDITING.md). **Not run on Windows or in real Electron.** Existing-text editing and image/object editing are not implemented |
| Phase 2 existing-text editing and image/object editing (uncommitted, after `0d14cf2`) | Implemented and tested on **Linux only** (assistant): inline editing of existing text in simple and Identity-H Type 0 fonts with read-back verification; select/move/resize/delete/replace of pictures and shapes with exact, byte-preserving content edits. Full suite 547/547 on Linux. **Not run on Windows or in real Electron.** Limits (no reflow, no form-XObject contents, no multi-select) in [PHASE-2-EDITING.md](PHASE-2-EDITING.md) |
| Phase 2 paragraph editing and watermark hit-testing (uncommitted, after `2d1be79`) | Linux only: paragraph detection, real-font-metrics re-wrapping with added lines below, caret-based editor, body text under watermarks editable and selectable. Not Word-level: see limits in [PHASE-2-EDITING.md](PHASE-2-EDITING.md). **Not run on Windows or in real Electron.** Full suite 571/571 on Linux |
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
| Clipboard copy | Verified (Chromium; Windows manual, owner-reported) | The owner confirmed selecting text and copying with the native clipboard (check #6) |
| Document information | Verified (Chromium) | Metadata read from real files |
| Multiple tabs (state kept per tab) | Verified (Chromium; real Electron on Windows) | Opening several files adds tabs one at a time; the last opened is active |
| Drag and drop opening | Verified (Chromium synthetic; Windows manual, owner-reported) | The owner confirmed a real drag from File Explorer (check #7) and a dropped non-PDF showing a clear error (check #8) |
| Error handling (bad files) | Verified (Chromium; real Electron on Windows) | Messages shown, app stays usable |
| Native "Open" dialog | Verified (Windows manual, owner-reported) | Electron tests stub the dialog; the owner confirmed the real Windows dialog (check #2) |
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

1. **Six manual checks remain open** (#4, #5, #9, #10, #11, #13; required before
   public release, preferably earlier). Specifically unverified: **network-share paths and
   unusually long paths**, **100% and 200% display scaling** (125% and 150% were
   reported), removable-drive paths, the password-protected-PDF message seen by eye,
   and visual sharpness. The 8 gate checks are owner-reported without screenshots or logs.
   The check-#14 observation (Resource Monitor, no unexplained external connections)
   **does not prove the complete absence of network functionality**; it is one
   observation on one machine.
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

11. **Native helper experiment: known gaps (Windows results are owner-reported, one machine).**
    - Harness defect found in review: S10b (junction) passed for the wrong reason; the helper branches `directory-is-reparse`, `path-resolves-elsewhere`, `reparse-point` (file), `not-regular-file`, `same-file` and `volume-mismatch` have **no Windows evidence** (the last two are defensive and unreachable from the harness). A revised harness asserting exact reasons exists locally but has **not been run**.
    - `ReplaceFileW` partial-failure outcomes (1175, 1176, 1177) were never observed, so the helper's `original-at-backup-new-at-temp` and `unknown-reread-required` classifications have never been exercised against a real failure. The 40 process-kill runs ended only in "untouched" (19) or "replaced" (21): they never landed inside the replace call and are **not** evidence of mid-replace safety.
    - A viewer-like handle (FileShare ReadWrite|Delete) does **not** block replacement (S05c): file locks are no protection, and the application must re-open the file after a save. Nothing prevents two saves of the same file racing.
    - Predicted, untested (from code reading): on FAT/exFAT the stream and ACL snapshots likely fail and every replace would report a false `replaced-metadata-partial`; owner, SACL, attributes, EFS and compression are not compared.
    - Check-to-replace race window narrowed (parent directory held open; identity re-checked after the call) but not eliminated. No atomicity, power-loss or complete race-protection claim. Network shares, USB, OneDrive, antivirus, ReFS, second machine untested.
    - `msvcrt.dll` is a dynamic import of the "static" build (a Windows-supplied legacy runtime); review for packaging. Licensing audit (including w64devkit's own licence text) still open.
    - Elevated tests, Developer Mode and `-Stress` have not been run.

12. **Unexplained intermittent Linux failures (cause unknown; not fixed; not shown harmless).**
    Two separate full-suite `npm test` runs on Linux reported **205 of 206 passed, 1 failed**: the first on 2026-11-30 (only documentation had changed), the second on 2026-12-01
    (before a docs and PowerShell-script commit). **In neither case was the output captured, so neither failing test is identified** (the same test may or may not have failed both times).
    Afterwards, all runs passed 206/206 with 0 skipped: 14 runs after the first failure (7 under heavy CPU load), and 11 runs after the second, of which 8 have saved logs.
    **Those clean runs are useful evidence but do not establish the cause, and do not show the failures are fixed or harmless.** Flakiness cannot be ruled out.
    Future runs must save full output (`npm test 2>&1 | Tee-Object run.txt` on Windows; `> run.log 2>&1` on Linux) so a recurrence names the test.

## Next steps

1. Phase 2 plan approved with decisions D1 to D7 ([PHASE-2-PLAN.md](PHASE-2-PLAN.md)). Research is in `spikes/phase-2.0/` and the draft decision record
   [PHASE-2-1-ADR-DRAFT.md](PHASE-2-1-ADR-DRAFT.md). **No production PDF-writing or editing code until the owner explicitly approves the architecture.**
   Owner-approved direction (2026-12-01; see [PHASE-2-ARCHITECTURE-RECOMMENDATION.md](PHASE-2-ARCHITECTURE-RECOMMENDATION.md)): a native Windows helper executable for metadata-preserving file replacement, **subject to an isolated Windows feasibility experiment** (language not chosen; PowerShell/.NET only an experimental fallback; never a silent Node-rename downgrade); Zone.Identifier preserved by default; permanent page rotation as the first editing target (unsigned, unencrypted, structurally clean PDFs; signed and encrypted refused initially). **None of this is implemented.** Remaining research: real-world redistributable corpus, certified (DocMDP/FieldMDP) samples, tested incremental prototype, measurement of the unevaluated libraries, and the
   file-replacement mechanism for Windows (see ADR section 11.7).
2. Open items carried forward are listed in the Phase 1 report and the roadmap.
3. The comprehensive software licensing audit remains mandatory before the final
   release checkpoint (Phase 10). Not done.
