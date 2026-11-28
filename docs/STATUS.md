# Paperwright — Current Status

Authoritative requirements: [MASTER-VISION.md](MASTER-VISION.md). This file records
what is true **now**. Nothing here is carried over from the lost original project.

**Last updated:** 2026-11-28 (Phase 1 checkpoint committed and pushed as `37c2bc8`)

## Summary

| Item | State |
| --- | --- |
| Current phase | Phase 1 — architecture and PDF rendering. Code and Linux tests are committed and backed up; **Phase 1 is not fully verified** because Electron, Windows and `.tsx` type-checking are still open (see ROADMAP exit criteria) |
| Original application | Lost. Not recovered. |
| Original history / 11 milestones / 149 tests | Historical reports only. **Not** used, reused or claimed anywhere. |
| Application tests (this reconstruction) | **167 run, 167 passed, 0 failed, 0 skipped** (Linux only) |
| TypeScript check | Passes for all `.ts` code; **`.tsx` and Electron entry files are not type-checked** (see below) |
| Electron app launched | **No.** Electron is not installed in the development workspace. |
| Windows verified | **No.** Nothing has run on Windows. |
| Backup | Phase 1 checkpoint `37c2bc829a776df2d6c92d53e366a3445574d576` is on `sen732/paperwright` `main` (fast-forward from `775d9a4`, no force). Verified: remote hash equals local; a fresh clone builds, type-checks, and passes 167/167 tests. See `docs/BACKUP.md`. |

## What exists and how well it is verified

Statuses follow MASTER-VISION §17: Verified, Implemented but unverified,
Partially implemented, Unsupported, Blocked.

| Area | Status | Evidence / limitation |
| --- | --- | --- |
| Open PDFs from bytes (engine) | Verified (Linux) | `tests/engine/loading.test.ts` |
| Text, image, multi-page, rotated, CropBox PDFs | Verified (Linux) | Real generated PDFs, pixel and text checks |
| Corrupted / empty / non-PDF handling | Verified (Linux) | `tests/engine/corrupted.test.ts`, `tests/unit/pdf-bytes-date-errors.test.ts` |
| Page rendering, rotation, coordinates | Verified (Linux) | Pixel-level checks in Node and in Chromium |
| Zoom, fit width, fit page, limits | Verified (Linux) | Unit tests plus Chromium UI tests |
| Page navigation, thumbnails | Verified (Chromium on Linux) | `tests/browser/viewer.test.ts` |
| View rotation | Verified (Chromium on Linux) | Includes pages with their own `/Rotate` |
| Text selection | Verified (Chromium on Linux) | Selection text matches page text; alignment checked |
| Clipboard copy | Partially verified | The test checks selection and clipboard behaviour in headless Chromium; native Electron clipboard is not tested |
| Document information | Verified (Chromium on Linux) | Metadata read from real files |
| Multiple tabs (state kept per tab) | Verified (Chromium on Linux) | Page position and zoom preserved on switching |
| Drag and drop opening | Verified (Chromium on Linux) | Synthetic drop events in Chromium; **not** a real OS drag from Explorer |
| Error handling (bad files) | Verified (Chromium on Linux) | Messages shown, app stays usable |
| Resource cleanup | Verified (Linux) | Repeated open/close leaves no DOM, canvases or listeners; worker threads terminated |
| Worker infrastructure (pool, timeout, cancel, crash recovery) | Verified (Linux) | `tests/engine/workers.test.ts` |
| Main-process security policy (CSP, navigation, path containment) | Verified as pure logic | `tests/unit/main-security.test.ts`. The policy is also enforced in the Chromium tests, which serve pages with the production CSP |
| IPC handlers and file reading | Verified as logic | `tests/unit/main-files-ipc.test.ts`, with an injected dialog and file system |
| Electron main process (`src/main/main.ts`) | **Implemented but unverified** | Needs the `electron` package, which is unavailable here. Never compiled against Electron types or run |
| Preload bridge (`src/preload/preload.ts`) | **Implemented but unverified** | Same reason |
| React shell (`src/renderer/**/*.tsx`) | Works in Chromium (the browser tests drive it); **not type-checked** | `@types/react` is not installed in the workspace |
| Native "Open" dialog | **Implemented but unverified** | Depends on Electron |
| Password-protected PDFs | **Unsupported** | Detected and reported; no password prompt yet |
| Windows 10/11 | **Unverified** | No Windows testing has been done |

## Known gaps and honest caveats

1. **Electron has never been run.** The security configuration in `main.ts`
   (context isolation, sandbox, no Node integration, restricted IPC, custom
   protocol) is written but unproven. The same policy is tested separately, but
   the wiring is not.
2. **The React layer is not type-checked.** `@types/react` and `@types/react-dom`
   could not be installed offline. They are declared in `package.json`; the first
   `npm install` on a normal machine will provide them and `tsc` must then be
   run over the `.tsx` files. Until then, treat that code as tested by behaviour
   only.
3. **Dependencies are linked, not installed.** In this workspace `node_modules`
   points at a pre-installed toolchain directory. `package.json` lists the
   intended versions, but no `package-lock.json` has been generated, so installs
   are not yet reproducible.
4. **Windows is untested.** Path handling uses `node:path`, but no claim of
   Windows compatibility is made.
5. **Only the pdf.js legacy build is used in Node tests.** The browser tests use
   the standard build in Chromium. Electron ships its own Chromium, so behaviour
   there is expected to match but is not proven.
6. **Test fixtures are generated PDFs.** No collection of real-world, large or
   unusual PDFs has been tested yet (required by MASTER-VISION §17).
7. **No large-file performance or memory-leak measurement** beyond the
   open/close accumulation test.

## Recently verified by deliberate fault injection

Two bugs were injected on purpose (viewer rotation ignored; fit-width padding
dropped) and the suite failed as expected in both cases, then the files were
restored. This shows those tests are sensitive to real regressions; it is not a
claim that every test is.

## Next steps

See [ROADMAP.md](ROADMAP.md). Immediately after the Phase 1 commit:

1. Install real dependencies on a normal machine, generate `package-lock.json`,
   and type-check the `.tsx` files.
2. Run the Electron app and add real Electron integration tests.
3. Begin Windows verification.
