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
| Application tests (this reconstruction) | **206 run, 206 passed, 0 failed, 0 skipped** (Linux only; 193 at the previous commit plus 13 path-containment tests). **Owner-reported Windows run of `01cd5e9`: 141 passed, 45 failed, 0 cancelled, 0 skipped** (all 34 browser tests passed); the fix for those 45 is unverified on Windows until re-run |
| TypeScript check | Passes for all `.ts` code; **`.tsx` and Electron entry files are not type-checked** (see below) |
| Electron app launched | **Yes, by the project owner on Windows (owner-reported, not run by me):** Node v26.13.1, npm 11.20.0, build and all 3 typechecks passed, `npm run test:electron` = 13 tests, **11 passed, 2 failed**, 0 skipped. Both failures were test defects (see below); fixes are written but **unverified on Windows until re-run**. Not available in the development workspace. |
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

## Windows validation results reported by the project owner (2026-11-28)

These come from the project owner's own Windows run. **They were not produced,
seen or reproduced by the assistant**; the raw output has not been shared, so
treat them as reported, not verified here.

| Item | Reported result |
| --- | --- |
| `npm install` | Succeeded, including approval of the esbuild install script |
| `npm run typecheck:electron` | Passed (first real check of `main.ts` and `preload.ts` against Electron's types) |
| `npm run typecheck:react` | Passed (first real check of the `.tsx` files against `@types/react`) |
| `npm run typecheck` | **Failed with one error:** `tests/electron/app.electron.ts(127,31) TS2339: Property 'getLastWebPreferences' does not exist on type 'WebContents'` |

Fixed in the follow-up change: the test used an API that is not in Electron's
typings (my error: it was written from memory and could not be compiled here).
The security properties are now verified through supported means (exact
configuration unit-tested and guarded in `src/main/window-config.ts`; behavioural
checks and the documented `app.getAppMetrics()` sandbox flag in real Electron).

**Still not reported / not done:** `npm run build`, `npm test`,
`npm run test:electron`, the manual checklist, and a committed lockfile. **Real
Electron validation is not complete until `npm run test:electron` and the manual
checks pass on Windows.** After this fix, `npm run typecheck` must be re-run
there to confirm it passes, since the fix itself could not be compiled against
Electron's types in the development workspace.

## Phase 1 validation pass (2026-11-28)

The follow-up validation requested after the Phase 1 checkpoint was attempted in
the development workspace. **The package registry is unreachable here** (checked
again on 2026-11-28: DNS resolution of `registry.npmjs.org` fails), and neither
`electron` nor `@types/react` exists on disk. Therefore:

| Validation item | Outcome |
| --- | --- |
| Generate `package-lock.json` / `npm ci` | **Not done. Blocked.** A lockfile was deliberately not fabricated |
| Install official React types, type-check `.tsx` | **Not done. Blocked.** `npm run typecheck:react` was added and run: it fails only with errors explained by the missing types (`TS7016`, `TS7026`, `TS7006`, `TS2503`, and two `TS2345` that are consequences of `React.DragEvent` being `any`). With React typed as `any` this check is nearly vacuous, so it proves nothing about the `.tsx` files |
| Run in real Electron | **Not done. Blocked.** |
| Electron integration tests | **Written, never executed.** `tests/electron/app.electron.ts` compiles (it is covered by `npm run typecheck`) and, with Electron absent, skips every test with an explicit reason. It is run with `npm run test:electron` and is not part of `npm test` |
| Windows testing | **Not done.** No Windows environment is available. `docs/WINDOWS-VERIFICATION.md` gives the reproducible procedure and a results table |

Work that *was* possible and was done:

- **Dependency audit** (imports in `src`, `tests` and `scripts` compared against
  `package.json`, and installed versions against declared ranges). Defects found
  in my own Phase 1 declarations and fixed:
  - `@napi-rs/canvas` was used (through `pdfjs-dist`) but **not declared**; it is
    now declared as `^1.0.0`, the range `pdfjs-dist` 6.2.108 requires. The
    version documented in `THIRD-PARTY.md` was wrong and has been corrected.
  - `engines.node` said `>=22.2.0` but `pdfjs-dist` requires `>=22.13.0 || >=24`;
    it is now `>=22.13.0`.
  - A dangling script (`docs:matrix`, pointing at a file that never existed) was removed.
  - Open item: `@types/node` is declared as `^26`, but Electron 45 bundles an older
    Node line (reported as Node 24 on Electron's release schedule; not
    independently verified). Types newer than the runtime can let code use APIs
    that do not exist at runtime. This should be reviewed once a real install is
    possible; it was not changed because it cannot be tested here.
  - The Electron version `^45.0.0` was taken from Electron's release-schedule page
    and has never been installed or confirmed.
- **Typing shims:** the only ambient declaration in the code is a four-line
  `declare global { interface Window { paperwright?: PaperwrightApi } }` in
  `App.tsx`. It is necessary (TypeScript cannot otherwise know about a
  preload-exposed global) and reuses the shared `PaperwrightApi` type instead of
  duplicating it, so it was kept. There are no `as any`, `@ts-ignore` or `.d.ts`
  shims in `src` or `scripts`.
- **Static checks of the Electron bundles** (not a substitute for running them):
  the built preload (`dist/preload/preload.cjs`) contains one `require`, of
  `electron`, and no ES-module syntax, which is what a sandboxed preload needs;
  the built main bundle imports only `electron` and Node built-ins.

## Next steps

See [ROADMAP.md](ROADMAP.md). To close the remaining Phase 1 exit criteria, on a
machine with registry access (ideally Windows 10/11 as well as one other OS):

1. Run `npm install`, commit the generated `package-lock.json`, then confirm
   `npm ci` works from a clean clone.
2. Run `npm run typecheck`, `npm run typecheck:react` and
   `npm run typecheck:electron`, and fix whatever they report.
3. Run `npm run build`, `npm test` and `npm run test:electron`.
4. Work through `docs/WINDOWS-VERIFICATION.md` and record the results.

## Windows Electron results and diagnosis (2026-11-29)

Owner-reported (Windows): 11/13 real-Electron tests passed; 2 failed.

1. `opens PDFs chosen in the dialog` — `Expected 2 / Actual 1` at the tab count.
   **Cause: test race.** Files open one after another and the test counted tabs as
   soon as the first appeared. Reproduced in Chromium through the file-input path
   (6/6 runs: tab count always goes 1 then 2; no tab lost). It was not reproduced
   through Electron IPC, and the first file did arrive over IPC, so IPC is not
   implicated by the evidence, but only a Windows re-run confirms it.
2. `navigates and zooms the active document` — 30 s timeout. **Cause: cascade.**
   Test 1 aborted before switching tabs; the last-opened file (one page) was active,
   so "Next page" correctly stayed on page 1. Not a viewer defect.

Fix: harness helpers `waitForTabCount` (waits for the full count; fails immediately
with the app's own message if a file errors) and `activateTab`; test 1 uses the
first; test 2 now selects `multi.pdf` itself instead of relying on test 1. No
assertion was removed or weakened and no timeout was raised. New regression tests:
`tests/browser/tabs.test.ts`. **Phase 1 stays NOT fully verified** until the
Electron tests pass on Windows, the manual checklist is done and a lockfile is
committed and checked with `npm ci`.

## Windows full-suite result for 01cd5e9 and diagnosis (2026-11-29)

Owner-reported: the bounded runner started and completed on Windows (Node v26.13.1) with
no stall; 141 passed, 45 failed. Two causes, both Windows-only defects of mine:

1. **43 engine/worker failures: pdf.js asset directories.** `Invalid factory url:
   "C:\...\pdfjs-dist\cmaps\" must include trailing slash`. pdf.js requires the string
   to end with a **forward** slash and then calls `fs.readFile(string + name)`; the code ended it
   with `path.sep` (a backslash on Windows). Fix: `toPdfJsDirectory` in
   `src/engine/node/node-engine.ts` (forward slashes; a filesystem path, not a `file:` URL,
   because the string goes to `fs.readFile`). The browser build uses real URLs and was not affected
   (all 34 browser tests passed). The five document-store failures in that group were this same error.
2. **2 unit failures in `tests/unit/main-security.test.ts`: test expectations hardcoded POSIX
   paths.** The resolver returned correct Windows paths. Expectations are now platform-aware
   (`path.resolve`/`path.join`/`path.relative`); containment is checked two independent ways and
   Windows-shaped attacks (drive letter, `%5C`) were added. The resolver itself is unchanged.

New `tests/engine/assets.test.ts` (7 tests): the Windows string rules, the real directories'
contract, and that pdf.js decodes text needing a CMap read from the local directory (with a
negative control showing it fails when that directory is wrong). Linux: 193/193.
**Windows remains unverified until the owner re-runs.**

## Windows security finding: `resolveAppAsset` and `C:/...` request paths (2026-11-29)

Owner-reported (Windows, 193 tests: 192 passed, 1 failed): `paperwright://app/C:/Windows/win.ini`
failed the independent containment check in `rejects traversal in every encoding`.

**What the evidence shows, and what it does not:**
- The old resolver returned `<root>\C:\Windows\win.ini` (reproduced with `path.win32`), a path
  that is *lexically inside* the root and passed the old string-prefix check. The text
  `C:\Windows\win.ini` in the failure message is the `path.relative()` value printed by the
  test's own stricter check, not the resolved path. So **it was not shown to return a file
  outside the root.** It was a real containment-logic weakness: a drive-letter segment, and
  also NTFS alternate-data-stream (`index.html:stream`) and device-name (`CON`, `NUL`)
  segments, passed validation and relied on Windows to reject them.
- **Not established:** what Windows `fs.readFile` does with `<root>\C:\Windows\win.ini`, `name:stream`
  or `CON`. That was not run (no Windows here). Whether the old code could actually serve a file
  outside the root is therefore **not proven either way**; the safer assumption was made and fixed.
- Exposure: only pages already running on the `paperwright://app` origin can request these
  URLs (strict CSP, no remote content), so exploiting it would first need script in the renderer.
- The WHATWG URL parser collapses `/../x` and its `%2e` spellings to `/x` (inside the root)
  before the resolver sees it; encoded slashes (`..%2f`) are not collapsed and are refused.
  Symlinks/junctions inside the root are out of scope (the root is produced by the build).

**Fix (`src/main/security.ts`):** the URL path is decoded once, split into segments, and each
must be a plain name (platform-independently rejects `.`/`..`, `:`, backslashes, control
characters, Windows-forbidden characters, trailing dot/space, Windows device names, empty
segments); credentials in the URL are refused; containment is then decided with
`path.relative` (drive- and case-aware), not a string prefix. `resolveAppAsset` takes an optional
`pathApi` so Windows (`path.win32`) and POSIX rules are both tested on any platform.

**Tests:** 13 new in `tests/unit/main-security.test.ts` (existing malicious inputs unchanged):
the exact exploit, ~45 attack inputs under both rule sets, exact expectations for
parser-collapsed forms, double encoding, every real pdf.js asset name and all 205 files of the
built `dist/renderer` still resolve, and a real-file-system check with a secret beside the
root. Against the old resolver 9 of them fail. Linux 206/206. **Windows remains unverified
until the owner re-runs; the real Electron protocol handler was not re-run here.**
