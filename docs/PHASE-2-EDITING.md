# Phase 2 — PDF Editing and Page Management: what exists

Status of the implementation batch 1 (local, **not yet committed or pushed**). Evidence is **Linux, assistant-run**
unless stated. Nothing here has been run on Windows or in real Electron.

## Implemented

| Capability | Where | Automated evidence |
| --- | --- | --- |
| Rotate pages permanently (90/180/270, inherited `/Rotate`) | `src/engine/edit/operations.ts` | `tests/engine/edit-operations.test.ts`, pixel check of the rotated page, `tests/browser/page-editing.test.ts` |
| Delete, reorder, move, duplicate pages | same | same; links, bookmarks, named destinations, form fields and page labels stay attached to the right pages |
| Insert blank pages; insert pages from another PDF | same, `copy-pages.ts` | same |
| Extract selected pages to a new PDF | same + `exportPdf` IPC | same |
| Merge PDFs; split by count or by ranges | same + export IPC | same |
| Undo / redo, unsaved-change tracking | `src/engine/edit/session.ts` | `tests/engine/edit-session.test.ts` and UI tests |
| Save, Save As (native dialog), close prompt for unsaved changes, quit warning | `src/main/save/*`, `src/main/ipc-handlers.ts`, `src/renderer/*` | `tests/unit/save-pipeline.test.ts`, `tests/browser/page-editing.test.ts` |
| Page panel: multi-select (click, Ctrl, Shift), drag-and-drop reordering, toolbar, shortcuts (Ctrl+S, Ctrl+Shift+S, Ctrl+Z, Ctrl+Y, Delete) | `src/renderer/*` | `tests/browser/page-editing.test.ts` |

Every operation takes PDF bytes and returns new PDF bytes; the result is re-parsed strictly before it is accepted, and every
saved or exported file is validated again in the main process before it is written. Tests check outputs with `qpdf --check`,
poppler `pdfinfo` and pdf.js (independent of the pdf-lib code that wrote them).

## Refusals (the app never silently damages a document)

- **Digitally signed** documents (any `/ByteRange`, signature field, DocMDP/UR3): open read-only, with the reason shown. A full rewrite would invalidate the signature.
- **Encrypted** documents: read-only with the reason shown (editing encrypted files is not implemented).
- Documents without a usable page tree, or damaged beyond parsing: read-only / error.
- An edit whose result fails validation, or cannot be displayed afterwards, is undone and reported.
- Saving: bytes that are not a valid PDF are refused before any file is touched; the original is only replaced after the new file is
  completely written, flushed and size-checked.

## File replacement policy

- New file name: link/rename, never overwrites a file that appeared meanwhile.
- Existing file, non-Windows: atomic rename over it (permissions kept).
- Existing file, **Windows: only through the native replace helper (`pw-replace.exe`, `ReplaceFileW`)**, found in `<resources>\native\` or at the
  absolute path in `PAPERWRIGHT_REPLACE_HELPER`. **If the helper is missing, overwriting is refused** ("use Save As"); there is no silent
  downgrade to a Node rename. An unknown helper outcome keeps the new version next to the original (`<name>.pw-<hex>.tmp`) and tells the user; such files are never auto-deleted.
- The helper source, build script, packaging script, discovery and checksum verification are in the working tree (see "Native helper integration"). The helper has **never been compiled or run by the assistant**; the owner's earlier Windows results were for the spike build.

## Known limitations (documented, tested where stated)

- Bookmarks of inserted or merged documents are **not** carried over (warning `bookmarks-not-copied`; the first document's bookmarks are kept).
- Form fields are not duplicated by "Duplicate" (warning); fields travel with copied pages and are renamed on a name clash.
- Deleting pages removes the tag tree (accessibility structure) with a warning; rotation, move and duplicate keep it.
- A duplicated page continues the previous page's numbering run for page labels.
- Edits run on the renderer's main thread (pdf-lib), so very large files will block the interface during an edit; moving the engine to a worker is planned.
- Whole-document snapshot undo (default 100 steps / 768 MiB, reported when trimmed); a full-rewrite save, not an incremental one.
- No crash-recovery of unsaved work (autosave) yet.
- Real existing-text editing is **not implemented** and is not approximated with overlays or annotations.

## Not done in this batch

Crop/resize, page labels UI, headers/footers/numbering/backgrounds, bookmark editing, replace-page, native-helper packaging and a signed
build, an installer, real Electron and Windows verification of this batch, autosave/recovery, existing-text editing (the long-term goal),
and the mandatory copyright / open-source redistribution audit before release.

## Native helper integration (written on Linux; unverified on Windows)

- Source `native/pw-replace/src` (byte-identical to the spike the owner ran), contract `native/pw-replace/CONTRACT.md`, build `npm run build:helper`
  (`build.ps1`: two builds with identical hashes, host tests, no network DLL imports, SHA-256 sidecar), packaging `npm run package:win`.
  Steps: [WINDOWS-BUILD.md](WINDOWS-BUILD.md). Licensing: `native/pw-replace/LICENSING.md`.
- Discovery (`src/main/save/helper-locator.ts`): env override, `resources\native`, `dist\native`; verifies size, `MZ` header and the SHA-256 sidecar.
  A missing or invalid helper means **overwrite is refused with an explanation; Save As to a new name still works**. There is no fallback to rename or direct write.
- Failure handling (`file-committer.ts`): 30 s timeout, unexpected exit, unreadable or mismatching replies. After any uncertain outcome the disk is inspected and the
  result is reported as saved (hash verified), not saved (original unchanged, temp removed), completed from a verified temp, or "files left in place" naming each one.
- Conflict detection: the file's size and modified time are recorded when it is opened or last saved; if they changed, the save is refused (`save-conflict`) and the
  user can cancel, Save As, or explicitly Overwrite. Optional "Keep backup" writes `<name>.bak` (never overwriting an earlier backup).
- Main-process wiring fixed in this pass: `main.ts` now forwards the save options (backup, force, expected signature) to the committer.
- Tests: `tests/unit/save-pipeline.test.ts` (simulated helper), `tests/unit/package-win.test.ts`, `tests/browser/page-editing.test.ts`; real-Electron tests
  `tests/electron/editing.electron.ts` are written but **never run** (no Electron here).

## Toolchain limits recorded

- `npm run typecheck:react` and `typecheck:electron` could not run: the type packages (React, Electron) are not installed and the sandbox has no network.
  TSX and `src/main/main.ts` are therefore checked only by the bundler. Run both after `npm ci` on Windows.
- `package-lock.json` was edited by hand (pdf-lib moved to production dependencies). It is **not independently verified**; regenerate with `npm install` online and review.

## Windows test run at `bb1923f` (owner-reported): 311 run, 256 passed, 50 failed, 5 skipped

Classification (the Windows output itself was summarised by the owner, not seen in full by the assistant):

| Failures | Cause | Kind |
| --- | --- | --- |
| Browser editing 13/16, and the save-pipeline tests that save real files | Tests passed `platform: 'linux'` to the committer, so a Windows path (`C:\...`) was judged by POSIX rules: "The save location is not a full file path". In the app `platform` always equals `process.platform`, so the shipped behaviour was not affected | **Test defect**; the investigation also exposed two real gaps, fixed below |
| Edit operations 21, edit session 1 (`spawnSync pdfinfo ENOENT`) | poppler's `pdfinfo` not installed | **Missing test dependency** |
| 5 skipped | `qpdf` not installed (the checks were skipped silently) | **Missing test dependency**; silent skipping removed |
| Save pipeline: EPERM creating a symlink | Windows only lets a user create file symlinks with Developer Mode or elevation | **Test assumption**; fixed without requiring administrator rights |
| Save pipeline: POSIX permission bits (`0o640`) | Windows has no such bits | **Test assumption**; the check now runs on POSIX only |
| Save pipeline: other "assertion mismatches" | Not individually identified from the summary. Most likely the same path/strategy mismatch; **must be confirmed from the next Windows run** | Unconfirmed |

Application changes made because of this:

- `checkTargetPath` now judges a path by the file system it will be written on and applies strict Windows rules there (`windowsPathProblem`):
  local drive paths with backslashes only (`C:\Folder\a.pdf`), with exactly the helper's rules (see "Path policy" in `native/pw-replace/CONTRACT.md`): no device paths, alternate data streams, wildcards, `.`/`..`, empty segments, reserved names (`CON`, `NUL`, `COM1`...), names ending in a dot or space, over-long names. Previously `path.win32.isAbsolute` also accepted `\foo` and `/tmp/x`.
- **Network shares are not supported for saving, and this is stated, not implied.** The native helper refuses UNC paths (`\\server\share\...`) and its contract lists network shares, USB, OneDrive and cloud placeholders as untested. The app now refuses such a save up front with a clear message instead of writing a temporary file and letting the helper reject it. A mapped drive letter that points at a share passes the text check but the helper's own checks (final-path comparison, link count, reparse points) may still refuse it; that is untested. Opening a file from a share still works for reading; use Save As to a local drive.
- Save As on Windows compared the chosen path with the opened path **case-sensitively**, so choosing the same file as `c:\docs\A.PDF` skipped conflict detection before an overwrite. It now compares normalised, case-insensitively (the same normalisation is used to detect a file open in another tab). A regression test fails if this is reverted.
- `safeBaseName` no longer suggests Windows device names (`con` becomes `_con`).

Test infrastructure changes:

- `tests/support/host-commit.ts`: tests that save real files use the machine's real strategy; on Windows that is the real `pw-replace.exe` from `dist\native`, located and verified by the app's own locator. A missing helper fails the tests with the fix; there is no silent simulation.
- `tests/support/tools.ts`: qpdf and pdfinfo are explicit prerequisites (PATH, `PAPERWRIGHT_QPDF`, `PAPERWRIGHT_PDFINFO`, or `PAPERWRIGHT_TEST_TOOLS_DIR`). Missing means failure with instructions; the only escape is the explicit `PAPERWRIGHT_ALLOW_MISSING_TEST_TOOLS=1`. `npm test` runs `npm run check:test-tools` first. `assertValidPdf` no longer runs the qpdf check conditionally.
- The file-symlink test is defined only where the OS permits it; a junction test (no privilege) always runs.
- The same host-strategy approach means the Windows save path is now exercised against the real helper by the browser tests: a **new, unverified** source of possible Windows failures.

## Viewer tab-switch test: root cause found and fixed (Linux)

`tests/browser/viewer.test.ts` "opens several documents, switches between them…" failed intermittently (about 7 in 100 on the committed baseline). Instrumenting the
page showed the cause: a document rendered while its host was hidden at one width; on tab switch the width changed (612 to 1092 px) and the re-render **cleared the
text layer first and rebuilt it in place**, leaving it empty for roughly 15 to 30 ms. The test read it in that window. This was a real defect (text selection or search
would see an empty page during any re-render), not only a test race. `PageView.renderText` now builds the layer detached and swaps it in when complete, the same way
the canvas already worked. The test and its assertions are unchanged. Instrumented loop: 4 in 150 failures before, 0 in 150 after; full suite 308/308. Residual
risk: a failure rate under about 1 in 150 would not have been detected.
