# Paperwright — Development Handoff

Written 2026-12-20 for the next developer or AI coding assistant. Read this first, then `docs/MASTER-VISION.md` (authoritative, never reduce it), `docs/MASTER-VISION-AUDIT.md` (gap checklist), `docs/FEATURE-MATRIX.md`, `docs/RESUME.md` (dated checkpoints, newest at the end).

> **State 2026-12-27:** all work is merged into `main`: the vision features, the Windows fixes and the installer. Sections 5, 7 to 10 and 12 below are of
> 2026-12-20 and partly out of date; `docs/STATUS.md`, the first table of `docs/RESUME.md` and "Update 2026-12-27" in `docs/MASTER-VISION-AUDIT.md` are right
> where they differ. After a dependency change run `npm run licenses`. Run all four typechecks: `npm run typecheck` does not cover `App.tsx`.

**Product:** free, fully offline, AI-free, independently branded desktop PDF editor aiming at Acrobat-Pro-class function. Electron + React + TypeScript, Windows first. No release date exists and none may be invented; do not publish a release or merge to `main` without the owner's explicit approval.

## 1. Repository and branches

Repo `github.com/sen732/paperwright`.

| Branch | Role | Rule |
| --- | --- | --- |
| `main` | Protected, last owner-accepted state | Never touch without explicit approval |
| `dev/phase2-editing-continuation` | Earlier feature work; fully contained in `main` | Start new work from `main`; never force-push |
| `dev/windows-acceptance` | Windows test session; contained in `main` as of `3625431` | Do not modify from elsewhere |
| `claude/project-thread-0xyf40`, `claude/project-thread-hp7ux2` | Missing features and installer; contained in `main` as of `3625431` | |

Verified commits are listed in section 12 (kept current by the last commit of each session).

## 2. Architecture

- `src/engine/` — pure TypeScript, no DOM: `pdf` (open/analyze), `edit` (operation engine, one module per feature), `render`, `content` (content-stream reading), `search`, `compare`, `convert`, `ocr`, `colour`, `signature`, `security` (permissions table, encryption), `node` (Node-only helpers).
- `src/main/` — Electron main process: IPC handlers (every channel validates sender and arguments), file service, atomic save pipeline, `userdata/` (preferences, recents, session, recovery stores), conversion/OCR process wrappers. `src/preload/` exposes the minimal bridge.
- `src/renderer/` — React UI (`components/`), viewer (`viewer/`, pdf.js rendering, thumbnails, text layers), `state/` (document registry, open-files, appearance, autosave), `workers/` (edit runner in a worker).
- `src/shared/` — types shared by both sides (IPC contract, preferences, units).
- Edit model: `EditOperation` union (`src/engine/edit/types.ts`) → `applyOperation` (`operations.ts`) → new bytes; undo/redo keeps byte snapshots. Every new operation kind needs: a type, an `operations.ts` case, a **permissions entry** (`src/engine/security/permissions.ts`), a runner task if it reads, a dialog, a test. Saves never write over a file in place without the commit pipeline (temp file → verify → atomic replace; Windows uses the native helper `native/pw-replace`).
- Key invariants: redaction never claims secure when residual data could remain; no PDF/A, PDF/X or PDF/UA conformance claims without independent validation (none available); repaired/recovered documents open as Save-As-only; encrypted documents are never copied to the recovery store.

## 3. Setup, build, run

```
node -v            # >= 22.13
npm ci
npm run typecheck  # node + web configs (tests are typechecked by the node config; TSX components only by tsconfig.react.json / the browser tests)
npm run typecheck:electron && npm run typecheck:react
npm run build
npm start          # needs the electron package (not installed in the Linux sandbox used so far)
```
Windows build/packaging: `docs/WINDOWS-BUILD.md` (needs PowerShell + a C toolchain for `native/pw-replace`; `npm run build:helper`, `npm run package:win`). Packaging and the installer were tested on Windows 10 (2026-12-27).

## 4. Tests

- `npm test` = tool check + `scripts/run-tests.ts` (one file at a time, per-file time bound). About 20 minutes on 2 cores; run in the background and poll the log. Single file: `node --import tsx scripts/run-tests.ts tests/<dir>/<name>.test.ts`.
- Required external tools: `qpdf`, `pdfinfo`/poppler (`pdftoppm`, `pdftotext`). Used when present (tests skip otherwise): Tesseract, LibreOffice (`soffice`), Python with pikepdf/pypdf/reportlab/PIL/python-docx/openpyxl/python-pptx, pdftk. Not available so far: Ghostscript, mutool, veraPDF. `npm run check:test-tools` reports all of it. `sharp` is a declared devDependency (test only).
- Browser tests (`tests/browser`) drive the real UI with Playwright Chromium against a bridge that stands in for Electron; they are the only coverage of TSX. Electron/Windows tests: `tests/electron/*.electron.ts` (`npm run test:electron`, Windows only, owner/Windows session).
- Never weaken a test to pass; investigate. Known intermittent: `tests/browser/bookmarks-ui.test.ts` (passes on rerun; hypothesis in the audit). Last Linux result: 1533/1533 at the commits in section 12.

## 5. Implemented features (status words: Linux-tested = automated tests on Linux with independent tools; nothing below is Windows-verified unless `WINDOWS-VERIFICATION.md` says so)

Full table: `docs/FEATURE-MATRIX.md`. Summary: viewer, thumbnails, page editing (rotate, delete, duplicate, move, crop, resize, extract, split, merge), text editing and replace, objects, annotations and stamps, forms (fill, create, data), bookmarks, links, page labels, pictures, backgrounds, headers/footers, Bates, watermark, hidden data and redaction tools, optimize, accessibility checks, preflight, colour convert, security/encryption, signatures, attachments, portfolios (read), OCR, conversion (Office/image export and import), comparison, measurement, multi-PDF and filtered search, batch with saved workflows, repair on open, recents, preferences, autosave and crash recovery, appearance settings.

Limits worth knowing: viewer text selection/highlighting on unusual files, paragraph editing on `Merged2.pdf`, certificate-encryption interop, and every feature added after Phase 1 are unverified on Windows. Conversion outputs are approximations (see FEATURE-MATRIX §9/14 limits). Portfolios are read-only. Batch has no queue/scheduling.

## 6. Unresolved defects and open verification (reproduce from the docs named)

- Windows (owner/Windows session): `Merged2.pdf` paragraph editing; unusual text highlighting; certificate-encryption interoperability; 6 Windows browser-test nonpasses and 85 tool-blocked engine tests (see `WINDOWS-VERIFICATION.md`, `RESUME.md`); `pw-replace.exe` never compiled on Windows by the Linux session; Electron wiring in `src/main/main.ts` for userdata/close prompt never run.
- `bookmarks-ui` and `pdfa-ui` intermittent timeouts (Linux): a click on Undo while the previous undo is still busy; both pass alone. Fix idea: make those tests wait for the Undo button to be enabled after each step, or have the app expose a settled state.
- Thumbnail labels can lag after edits that change page count.

## 7. Remaining MASTER-VISION work (priority order; exact list in the audit)

1. Links from selected text or drawn on the page (named destinations are now editable).
2. Underline (size, standard-family typeface, line and character spacing of a whole paragraph are done, Linux-tested; crop/rotate of pictures too).
3. Right contextual sidebar; shortcut map; screen-reader audit.
4. Creating portfolios; batch queue; opt-in, deletable local search index.
5. §9 formats: HTML/CSV/ODF, TIFF, legacy Office.
6. Independent validators (veraPDF, PDF/UA checker) before any conformance claim.
7. Windows verification of everything above.

## 8. Security and licensing blockers

- Paperwright is GPL-3.0-only (`LICENSE`). Tesseract and LibreOffice are run as external programs; the Windows package includes Tesseract, not LibreOffice. What is left to check before a release: `docs/LEGAL-COMPLIANCE.md`. Electron's bundled licences, pdf.js (Apache-2.0), pdf-lib (MIT), React must ship with notices; see `docs/LICENSE-INVENTORY.md` and `docs/THIRD-PARTY.md` (`scripts/license-inventory.ts` regenerates the inventory). `sharp`/libvips (LGPL) is test-only and must never ship.
- No security claim for redaction/encryption beyond what tests prove; no PDF/A/X/UA conformance claim.

## 9. Windows packaging requirements

Electron 45.x, `native/pw-replace` helper compiled on Windows and placed under `dist\native`, code signing not set up, auto-update intentionally absent (offline). The installer is made by `npm run installer:win`. See `docs/WINDOWS-BUILD.md`.

## 10. Next tasks (in order)

Section 7 items 1–4, each: engine module + runner task + permission entry + dialog + engine test (independent tool) + browser test + docs row; then full suite + both typechecks; commit; `git fetch`, merge upstream normally; push; verify with `git ls-remote`.

## 11. How to resume safely in a fresh AI session

1. `git clone` the repo, `git checkout dev/phase2-editing-continuation`, `git log -5`, read this file, `docs/RESUME.md` (last checkpoint), the audit.
2. `npm ci`, both typechecks, `npm run check:test-tools`, then run the full suite in the background before changing anything to learn the baseline.
3. `git fetch origin`; if `dev/windows-acceptance` is ahead, merge it into the feature branch (keep both sides of `docs/RESUME.md` conflicts); never rewrite or push to that branch.
4. Work in small verified steps; commit trailers used so far: `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>` and a `Claude-Session:` URL.
5. Never claim Windows verification from Linux runs. Never remove or shrink `docs/MASTER-VISION.md`. Never force-push, merge to `main`, or publish.

## 12. Verified commit hashes

Status words: **Linux-tested** = the full suite and both typechecks passed on Linux at that commit; **Windows-tested** = run by the separate Windows session in real Electron (only what `docs/WINDOWS-VERIFICATION.md` and the `dev/windows-acceptance` log say); **unverified** = nothing run. Nothing built after Phase 1 by the Linux session is Windows-tested unless the Windows branch's own tests cover it (`tests/electron/*-windows.electron.ts`, owner-run).

| Commit | Meaning | Suite (Linux) | Windows |
| --- | --- | --- | --- |
| `db28150` | Section 15 checkpoint (settings, recents, autosave/recovery, UI foundations) | 1439/1439 | unverified (the Windows branch merged it as `f5be56d` and ran its own tests, results with that session) |
| `ea5f5a1` | Links, page labels, pictures, backgrounds, portfolios (read), repair on open, filtered search, saved workflows | 1496/1496 | unverified |
| `28e341c` | Page label in the toolbar | 1495/1496 (known bookmarks flake, passes alone) | unverified |
| `2f662ca` | Page labels under thumbnails | 1496/1496 | unverified |
| `9b87042` | Merge of `dev/windows-acceptance` `f5be56d` (Windows fixes, Electron tests for attachments/batch/measurement) | 1498/1498 | the merged Windows tests are the Windows session's; not re-run here |
| `6c136de` / `816cb74` | Named destinations; handoff | 1503/1503 | unverified |
| `276a60b` (docs `481188c`) | Existing-picture rotate and crop | 1522/1523 (`pdfa-ui` Undo-disabled race under load; passes alone 4/4) | unverified |
| `1e1877d` | Paragraph size, standard-family typeface, line and character spacing | 1533/1533 | unverified |

**Branch heads when this was written:** `dev/phase2-editing-continuation` `1e1877d` (plus any later docs-only commit), `dev/windows-acceptance` `f5be56d` (fully merged into the feature branch), `main` `dea984f` (untouched).

**Next unfinished operation (update at every checkpoint):** see section 10 and the last checkpoint in `docs/RESUME.md`.

## 13. Shared files changed on `dev/windows-acceptance` (Windows session; merge note for the feature branch)

The owner approved a single-row toolbar with a "More…" menu (2026-12-24). It touches files the feature branch also edits, so merge
`dev/windows-acceptance` before changing these, and keep both sides of any conflict:

- `src/renderer/components/OverflowBar.tsx` (new): the one-row toolbar. Items keep their order; those that do not fit move, in order,
  into a "More…" panel. Put new commands in the right group and priority instead of adding a second row.
- `src/renderer/components/PageToolbar.tsx`: the page bar and the comment bar are now lists of groups (`pageGroups`,
  `commentGroups`) passed to `OverflowBar`. Every button keeps its name, title, state and handler; a new command is one `it(key, node)`
  entry in the right group.
- `src/renderer/styles.css`: rules after `.pw-selection-label` (`.pw-onerow`, `.pw-more*`).
- Tests: `tests/support/toolbar.ts` (new) opens "More…" before a test uses a control that is in it. `button()` in
  `tests/browser/editor-app.ts` and `tests/electron/windows-support.ts` uses it; a test that finds a toolbar control another way should wrap
  it in `toolbarControl(page, locator)`. New tests: `tests/browser/toolbar-overflow.test.ts`, `tests/electron/toolbar-windows.electron.ts`.
