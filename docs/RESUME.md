# Paperwright: project resume (read this first in a new session)

Goal: fully offline, free, no-AI, professional Acrobat-class PDF editor (Electron + React + TypeScript, Windows 10/11 first).
`docs/MASTER-VISION.md` is authoritative and must not be modified or reduced. Repo: https://github.com/sen732/paperwright.
Historical resume text (2026-12-02 and before) is in git history. The short current state is in `docs/STATUS.md`; the Phase 1 tables are in `docs/STATUS-PHASE-1.md`.

**State 2026-12-27:** everything below is merged into `main` (program code at `3625431`), including the Windows work, the missing features and the installer. The headless suite has run on Windows (last checkpoint in this file). Still untested: Windows 11 and a physical printer. No public release.

## Missing features of the vision (2026-12-27, built on `claude/project-thread-0xyf40`, now in `main`)
Started from `dev/windows-acceptance` de9b9b5 (which holds all of `dev/phase2-editing-continuation`). Everyday functions first, rarely used ones last. The headless tests of all of it pass on Windows. In the real program on Windows only the typefaces, the folder index, the print preview and printing to PDF were driven. No physical printer has been tried.

| Done | Where | Limits |
| --- | --- | --- |
| Underline, align, move, resize, delete **existing** text | `text-place.ts`, `underline.ts`, `text-mixed.ts`; `text-place-underline.test.ts`, `text-place-ui.test.ts` | Locked text stays locked; moving warns when it covers other text |
| Printing with preview (Ctrl+P): pages, odd/even, last first, paper, direction, size, 2-16 pages on a sheet, copies, grey, comments on/off, print permissions | `engine/print/layout.ts`, `renderer/print/print-sheets.ts`, `PrintDialog.tsx`, `main/print.ts`; `print-layout`, `print-ipc`, `print-ui` tests | Pages are printed as 300 dpi pictures (150 dpi when the document only allows low quality); the system dialog of a real printer is untested |
| Replace pages; drag pages onto another tab | `replace-pages.ts`, `ReplacePagesDialog`, `thumbnails.ts`, `TabBar.tsx`; `replace-pages.test.ts`, `replace-pages-ui.test.ts` | Tags of replaced pages are dropped; dragging copies, it never removes from the first document |
| Smaller files with photos and scans: JPEG, Flate and uncompressed 8-bit pictures are reduced to the preset's resolution, photos stored as JPEG (quality 80 / 60 / your choice) | `image/jpeg-encode.ts` (own encoder), `optimize.ts`; `jpeg-encode`, `optimize-photos`, `optimize` tests | JPEG 2000, JBIG2, CCITT, indexed and YCCK pictures are kept; about 1 second for each 12-megapixel photo |
| Keyboard shortcuts (F1 or Preferences): list of every command, change, remove, reset; Tools panel at the right with search | `shared/shortcuts.ts`, `commands.tsx` (reads the toolbar's own buttons, so new tools appear by themselves), `ShortcutsDialog.tsx`, `ToolsPanel.tsx`; `shortcuts`, `shortcuts-tools-ui` tests | Drop-down tools (stamp, field kind, colour) are only in the toolbar |
| Export to a web page (.html, one file), CSV, multi-page TIFF; JPEG quality; TIFF files (fax, LZW, Deflate, JPEG, tiles, CMYK) to PDF | `convert/html.ts`, `convert/csv.ts`, `image/tiff.ts`, `image/ccitt.ts`; `tiff`, `convert-web`, `convert-ui` tests | HTML keeps links as plain text; BigTIFF and old-style JPEG/LZW TIFF are refused with a reason |
| Shapes drawn into the page (Shapes button) and links from selected text (Add link button) | ops `add-shapes` (made like the comment, then flattened, so it is one object for Edit objects) and `add-link`; `ShapesPanel.tsx`, `viewer/selected-areas.ts`; `shapes-links`, `shapes-links-ui` tests | |
| Typefaces installed on the computer: in the text format bar, headers, footers and watermarks; bold and italic of a typeface the document holds only in part; added text with letters the built-in typefaces lack (₱, Greek, Cyrillic, Chinese) falls back to one that has them | `edit/font-file.ts` (own reader; TrueType is reduced to the common letters plus the alphabets used, CFF goes in whole; `PWLetters` in the font dictionary marks them), `shared/font-names.ts`, `main/fonts.ts` (list and file by id), `components/installed-fonts.tsx`; `font-files`, `font-library`, `typefaces-ui` tests | Arabic, Hebrew, Thai and Indic scripts are refused (letters would need joining or reordering), as are CID-keyed CFF fonts and fonts whose maker forbids embedding; a missing letter typed into existing text needs another typeface chosen first; of a `.ttc` only the first font; variable fonts in their default weight |
| Batch: redact words, replace text, remove watermarks (by their words, or only certain ones), add a watermark, page numbers; workflows of several steps, saved by name; a queue of jobs run one after another | `edit/batch.ts` (`stepsBatch`), `BatchDialog.tsx`, `SavedWorkflow.steps`; `batch-steps`, `batch-ui`, `saved-workflows` tests | A redacted file is searched again and refused when a phrase is still found; words in pictures are not searched; the queue lives as long as the Batch window |
| Portfolios: make one from a document and its attachments (columns, order, details or tiles), change it, end it | op `portfolio` in `edit/portfolio.ts`, Attachments dialog; `portfolio*` tests |
| Text recognition: "Let me check the words before they are added" shows the words on the page picture, to correct or leave out | `OcrPreview.tsx`, `OcrDialog.tsx`; `ocr-ui` |
| Folder search index (opt-in): keeps the text of the PDFs in chosen folders under the user's Paperwright data, reads only new or changed files again, removed with the folder | `main/userdata/search-index.ts`, `components/search-index.tsx`, channel `searchIndex`; `search-index`, `search-index-ui` |
| Comparison also lists differences in comments, form fields, bookmarks, attached files and properties, apart from the pages, in the window and all reports | `compare/extras.ts`; `compare-extras`, `compare-ui` | Fields go by name; password values are never shown |
| XFA forms: ordinary fields beside an XFA copy work and the outdated copy is removed on change; forms that exist only as XFA are named at opening and left alone | `edit/xfa.ts`; `xfa`, `xfa-ui` tests; level in `MASTER-VISION-AUDIT.md` |
| Preparing for PDF/X in one step (title, trapped flag, trim boxes, file identifier, metadata; removes scripts and attachments); preflight names the tool for what is left. The PDF/X identification is never written | op `prepare-pdfx` in `edit/pdfx.ts`, Preflight dialog; `print-production`, `preflight-ui` |

Bugs found on the way and fixed: a search result in a file that was not open yet opened the file but could stay on page 1 (`document-viewer.ts` now remembers a page asked for before the pages are known); areas dragged for redaction after an earlier edit never showed (`App.tsx`); JPEG 2000 pictures were not converted to CMYK since `pdfjs-dist` 6.5 changed its decoder file (`colour/jpx.ts`, which now uses the public decoder); a perfectly level drag marked no text (`markupRects`); the Links and Add picture dialogs measured the wrong page.

Licence papers: `THIRD-PARTY-LICENSES.txt` (`npm run licenses`), `docs/LEGAL-COMPLIANCE.md` with the checks left for the finished package.

Full suite on Linux at 86fe7ef: 1,681 of 1,681 pass; later commits add only tests, licence papers and notes. Real Electron on Linux: app, offline, editing, opening from Windows and the new functions (`tests/electron/new-functions.electron.ts`) pass; the tests that drive Windows dialogs cannot run there.

Memory: `tests/browser/memory.test.ts` opens, edits and closes two 40-page files 11 times; the window's heap grows by about 50 KB a round and no page elements or listeners stay. The memory of the worker processes is not measured.

Still to do: a destructive picture crop; a physical printer; real-program tests on Windows for the rest of the table.

Tools the full suite needs on Linux: qpdf, poppler, tesseract (deu, fra), pdftk-java, TeX Live (latex-extra, xetex, fonts-recommended), fonts-inter, LibreOffice, Python with pikepdf, pypdf, Pillow, fontTools, numpy; set `PAPERWRIGHT_CMYK_PROFILE` to TeX Live's `FOGRA39L_coated.icc` and `TESSDATA_PREFIX` to the folder of the language files.

## Git policy (owner, 2026-12-09)
- The owner authorised automatic commits and pushes of completed, tested work to **development branches**. Do not merge into `main`, force-push, rewrite history, publish releases or distribute binaries without explicit approval.
- Run the full suite (`npm test`) and both typechecks (`npx tsc -p tsconfig.web.json --noEmit`, `npx tsc -p tsconfig.node.json --noEmit`) before every push of code. Never push secrets, temporary files or generated binaries.
- Report the branch and commit hash after each push; after a push verify the remote hash (`git ls-remote`).
- State 2026-12-27: `main` contains every development branch. Start new work from `main`; the list of branches is in `DEVELOPMENT-HANDOFF.md`.

## Verified state at `afc1f60` (Linux, assistant)
- Full suite 629/629, 0 skipped; both typechecks clean. Windows Electron has **not** been run on anything after the owner's earlier reports: Merged2.pdf small-capitals editing, the selection/highlighting report and the editor geometry are **unverified on Windows**.
- Text editing: paragraph detection and reflow (left/centre/right/justify), implied spaces, small capitals set glyph by glyph (20/15 pt, tab-mapped space), ActualText-tagged text locked, editing through the inline editor with Undo/Redo and Save. Details, limits and test names: `docs/PHASE-2-EDITING.md`.
- Text selection: `TextSelectionGuard` (`src/renderer/viewer/text-selection.ts`); diagonal watermark spans (`pw-oblique`) are excluded from hit-testing and from its nearest-text search.
- Page editing, crop/resize, headers/footers/Bates/watermarks, bookmarks, picture/shape editing: implemented on Linux, see PHASE-2-EDITING.md.
- Test infrastructure: each browser test process builds into its own temp dir (`PAPERWRIGHT_DIST`), so test files can run at the same time. `visual-stability.test.ts` waits for the view to reach the edit's page count (see PHASE-2-EDITING.md).

## Known defects / open items (as of `afc1f60`; most are done since, see STATUS.md)
- Bookmarks UI test intermittent timeout: cause found and fixed 2026-12-15 (panel did not re-read after rename+undo returned the document key to an earlier value); see MASTER-VISION-AUDIT.md. Windows still reports it as open until a Windows run passes it.
- Real Merged2.pdf and the owner's Ctrl+Alt+D diagnostic (`window.__pwTextGeometry`) were never seen by the assistant.
- Not implemented (MASTER-VISION scope remains): style controls and mixed sizes in a paragraph, form-XObject text, conversions, OCR, forms, signatures, encryption editing, redaction, annotations, accessibility, etc.

## Next exact task (as of 2026-12-13; done since)
Formatting controls and remaining text-editing scope: (1) size control and words of another size inside a paragraph (`mixable` currently requires one size); (2) paragraph split/merge inside mixed paragraphs; (3) text inside form XObjects. Then continue with MASTER-VISION areas not yet started (rest of annotations: XFDF import/export, stamps, callouts, move/select, comparison; forms; OCR; conversions; signatures/encryption; accessibility; optimization; ...) in that order of editing value.
Done on the dev branch: paragraph split (Shift+Enter) and merge (Backspace/Delete); mixed typefaces/colours inside a paragraph; Add text (new text boxes); Replace text across the document; format bar (colour/bold/italic, `format-block`); annotations engine + comment tools + Comments panel; permanent redaction (area and search marks, hidden-data removal); forms filling/flattening/creation/properties/tab order/data import-export (formatting, validation, calculation, signature fields still to do); password protection that preserves the original encryption (file key and /Encrypt entries), user/owner authorisation, per-operation permission enforcement, protected extract/split/merge outputs; redaction security hardening (see PHASE-2-EDITING.md; redaction still NOT considered secure until independent real-document tests and Windows verification) (see PHASE-2-EDITING.md).

## Checkpoint: signatures (Linux only)
Verification, signing, trusted-certificate list and UI (Sign…, Sign invisibly…, Signatures…) are in; see the "Digital signatures" section of PHASE-2-EDITING.md for limits. Signed files remain read-only. Still open: timestamp tokens with real TSA data, DocMDP policy, LTV, signature-field creation, certificate encryption, redaction corpus tests, form calculation/formatting. All Windows behaviour remains unverified.

## Checkpoint: forms logic and redaction verification (Linux only)
Signature fields, number/percent/date/time formats, range checks and calculations (stored as standard Acrobat calls, never run as JavaScript) are in. Redaction got an adversarial suite (23 cases), a six-producer real-document corpus (LibreOffice, wkhtmltopdf, XeLaTeX, pdfLaTeX, cairo, ReportLab) and a protected-document test; the leak check and refusals were extended. Redaction is still not declared secure: see "Known residual risks" in PHASE-2-EDITING.md. The signature dialog shows integrity, chain trust, revocation (never checked), timestamp, later changes and DocMDP separately and never says plain "valid".

## Checkpoint: signature property distinctions (Linux only)
Each signature report keeps apart: cryptographic validity, certificate-chain trust, revocation (always "not checked", offline), timestamp validity vs timestamp-authority trust, changes after signing, and DocMDP permissions (levels 1-3, respected/violated/not evaluated). No screen calls a signature simply "verified"; the best verdict reads "intact and signer trusted (revocation not checked)". New tests: signature-timestamp (8, OpenSSL-made tokens, checked by `openssl ts -verify`) and signature-docmdp (7). DocMDP evaluation is Paperwright's own (no independent tool); no LTV/DSS; revocation never checked; Windows unverified.

## Checkpoint: redaction adversarial set 2 (Linux only)
20 new cases (nested forms, shared resources, hidden content, revision history) and a raw-stream carving attack in the recovery helper. Fixed a real leak: zero-size text under a marked area was kept. Redaction remains NOT claimed secure; see PHASE-2-EDITING.md.

## Checkpoint: XFDF comments (Linux only)
Comments export/import as XFDF (Comments panel buttons, op `import-comments`, new `xml-lite.ts` reader that refuses entities). 24 tests. No independent XFDF reader available: interoperability NOT claimed. Next: professional stamps and callouts, certificate-based encryption, LTV/DSS, more redaction attacks.

## Checkpoint: stamps and callouts (Linux only)
Standard, custom-wording and picture stamps (upright on turned pages) and FreeText callouts, with toolbar select, custom-stamp dialog and callout tool; 24 tests, pixels checked with poppler. Not verified in other readers or on Windows. Next: certificate-based encryption, LTV/DSS, more redaction attacks.

## Checkpoint: certificate-based encryption, engine only (Linux only)
Adobe.PubSec (s5, AES-128/256, RSA recipients) create and open in the engine, with OpenSSL-checked CMS and an independently re-derived file key; 21 tests. Experimental: not verified with Acrobat or any other reader, no UI yet. Next: UI for it, then LTV/DSS.

## Checkpoint: LTV/DSS (Linux only)
Reads and writes /DSS and /VRI, parses and cryptographically checks OCSP responses and CRLs (OpenSSL as oracle), and reports embedded / data-checked / trust / revocation / independently-verified separately; Signatures dialog gets the line and "Add validation data". Revocation is `good` only from verified, fresh data; never from embedded data alone. Not done: DocTimeStamp/LTA, Acrobat interoperability. Next: certificate-encryption UI, more redaction tests.

## Checkpoint: certificate protection UI (Linux only)
Protect… can protect for recipient certificates; opening asks for a .pfx/.p12 and password; refusals (ECC, no encryption usage, expired, outsiders); saved again for the same recipients. Experimental; still no third-party reader check, so NOT complete. 2 browser tests, 14 engine tests.

## Checkpoint: redaction adversarial set 3 (Linux only)
32 new cases with OCR (tesseract), pdfimages, raw-pixel carving through all filters; four leaks fixed (script/XFA/untyped streams, unused resource pictures, content-stream comments, names containing the words). Redaction still NOT claimed secure; see PHASE-2-EDITING.md for limits.

## Checkpoint: unused resources in Hidden data; embedded-font warning (Linux only)

Hidden data can now list and remove unused pictures/fonts/other resources across the whole document (`unused-resources.ts`, option
`unusedResources`, 6 tests). Redaction on a page with embedded fonts warns `redact-font-outlines`: font programs and ToUnicode maps
are not rewritten, so characters used only by removed text stay recoverable from the font (recorded in `redact-fonts.test.ts`).
Redaction is still NOT claimed secure. Windows still unverified (Merged2.pdf editing, selection highlighting).

## Checkpoint: watermark removal, font-residue refusal, adversarial set 4 (Linux only)

New: `watermark.ts` (find/remove; toolbar "Remove watermark…" with explicit selection and before/after preview; 18 engine tests + browser
test), redaction refuses when an embedded font would keep shapes of characters only the removed text used (override: "Redact anyway"),
unused-resource browser test, adversarial set 4, stamps UI race fixed in the app. Still true: redaction is NOT claimed secure; Windows,
Merged2.pdf paragraph editing and unusual text-selection highlighting are unverified/unresolved; certificate-encryption interoperability
is open. Observed once in a full-suite run (not reproducible in 18 isolated and loaded runs): `page-setup.test.ts` crop test, 'no page flashed blank' (1 blank frame); still open, not weakened. `bookmarks-ui` 'adds a bookmark' also failed once (known). The stamps test passed 8/8 under 6 CPU hogs after the layer-key fix. Lesson: check a path exists before `cat >` (I overwrote tests/support/render.ts once; restored from git).

## Checkpoint: nested-form watermarks, TrueType font scrubbing (Linux only)

Watermarks inside (shared, reused, nested) form XObjects are found and removed with the rest of the page preserved (`watermark-forms.test.ts`,
11 tests, plus a browser test). Redaction now scrubs supported embedded TrueType fonts (`font-scrub.ts`) instead of refusing; unsupported
fonts still refuse (override "Redact anyway"). Intermittent `bookmarks-ui` 'adds a bookmark' and `page-setup` crop 'no page flashed blank'
could not be reproduced outside full-suite runs; only failure diagnostics were added, assertions untouched, both still OPEN. Still true:
redaction NOT claimed secure; watermark removal NOT claimed fully compatible; Windows, Merged2.pdf paragraph editing and unusual text
highlighting unverified; certificate-encryption interoperability open. Next ideas: CFF font scrubbing, DocTimeStamp/LTA, more fixtures.

## Checkpoint: CFF/OpenType/Type 1 font scrubbing, text-elsewhere protection (Linux only)

Redaction now scrubs TrueType, CFF (Type1C, CIDFontType0C, OpenType) and Type 1 font programs (see PHASE-2-EDITING). Glyphs still drawn by
forms, nested forms, patterns or annotation appearances are kept; AcroForm /DR fonts and shared programs refuse. Redaction is still NOT
claimed secure. Bookmarks/crop flakes: not seen again yet; diagnostics are in place (priority 5 of the 12-12 directive). Windows,
Merged2.pdf paragraph editing and unusual text highlighting remain unverified; certificate-encryption interoperability remains open.

## Checkpoint: picture watermarks (Linux only)

Soft-mask/blend-mode/stencil picture marks, shared-resource sweep so a removed picture does not stay in the file, baked-in-scan note
(nothing is ever reconstructed). Tests: `watermark-images.test.ts` (9) plus a browser test. Bookmarks 'adds a bookmark' and page-setup
crop 'no page flashed blank' still did not reproduce in 4 loaded runs; open, diagnostics in place. Redaction scrubbing protections are
unchanged. Windows, Merged2.pdf paragraph editing, text highlighting and certificate-encryption interoperability remain open.

## After an environment restart
The workspace can restart mid-session (background shells end; files stay). Resume with: `cd /home/claude/paperwright && git status && git log -1 && git ls-remote origin refs/heads/dev/phase2-editing-continuation`. If the local branch is behind or the clone is missing, re-add the repo and check out `dev/phase2-editing-continuation`. Bash has no network or installs; run scratch scripts as `.mts` inside the repo and delete them; run the full suite in the background (`(nohup npm test > /tmp/full-suite.log 2>&1 &)`, ~20 min) and never edit `src` or tests while it runs. Unchanged rules: never touch main, no releases, no Windows claims.

## Build and verify
`npm ci`, `npm test` (bounded runner `scripts/run-tests.ts`, fails on skips), typechecks as above, `npm run build`. Browser tests need Chromium (Playwright); fixtures validate with qpdf, poppler and pdf.js. Bash in the assistant workspace has no network.

Flaky test note (2026-12-10, LTV run): `tests/browser/stamps-ui.test.ts` failed once in a full run (callout drag did not open the text box) and reproduced 1 in ~10 under 4 busy-loop processes; the test now retries the drag once if no text box opens. Full run otherwise 993/994 with all else green; that file alone passes. Possible real cause: the page layer is rebuilt right after the previous placement commits.

Flaky test note (2026-12-10): the full run for the XFDF checkpoint (928/929) failed the same bookmarks test once more ("timed out waiting for the name to revert"; rows showed the renamed bookmark with the add already undone, which fits an Undo that ran before the rename was applied); it then passed 3/3 alone and 6/6 under CPU load. Cause still not proven; not hidden.

Flaky test note (2026-12-09): `tests/browser/bookmarks-ui.test.ts` "adds a bookmark…" failed once in a full run (the first Undo did not revert the rename in time), then passed 7/7 alone, 4/4 under CPU stress and in the next full run. Root cause still unknown; do not treat as fixed.

## Optimize file size (section 10)
Implemented and Linux-tested (engine tests `tests/engine/optimize.test.ts`, browser `tests/browser/optimize-ui.test.ts`). Limits and next steps (batch mode, JPEG recompression only if an encoder exists) in PHASE-2-EDITING.md. Windows: unverified.

## Accessibility (section 12)
Implemented and Linux-tested: inspection report (tags, language, title, figures, headings, tables, lists, links, fields, tab order, fonts, reading-order heuristic), remediation (metadata, alt text, retag/scope, reorder, ParentTree/MarkInfo/tab-order repair, field labels), dialog, tests `tests/engine/accessibility.test.ts` (32) and `tests/browser/accessibility-ui.test.ts`. No PDF/UA validator offline: no compliance claim. Open: tag creation for untagged files, artifact marking, language of parts, table header association, OCR, screen-reader and keyboard testing, Windows verification. Still open as before: Merged2.pdf paragraph editing and text highlighting (Windows), certificate-encryption interoperability, intermittent bookmark/crop test failures, redaction limits.

## Checkpoint: preflight and print production (Linux only)
Section 13 implemented: `preflight.ts`, `print.ts`, Preflight dialog, tests `tests/engine/print-production.test.ts` and `tests/browser/preflight-ui.test.ts`. See docs/PHASE-2-EDITING.md. No PDF/X/PDF/A conformance is claimed (no independent validator offline). Windows verification pending (separate Windows Claude Code session; coordinate via GitHub). Still open: Merged2.pdf paragraph editing, text highlighting, certificate-encryption interoperability, intermittent bookmark/crop tests, redaction limits, section 12 follow-ups, optimize batch/JPEG, PDF/A, RGB→CMYK, transparency flattening.
Intermittent tests: visual-stability blank frame and crop blank frame were test races (measurement began before the scrolled-to page was drawn); fixed in the tests, assertions unchanged, repeated runs pass. `bookmarks-ui` 'adds a bookmark' timeout: still not reproducible (0 of 20 runs), stays open.

## Checkpoint: accessibility follow-ups (Linux only)
Tag creation for untagged PDFs, Link/Form tags, table header associations, passage language (+ script detection), mark-decorative, colour contrast; tests `tests/engine/accessibility-tagging.test.ts`, `tests/browser/accessibility-tag-ui.test.ts`. See docs/PHASE-2-EDITING.md. No PDF/UA claim (no validator offline). Windows pending.

## Checkpoint: Windows Electron acceptance harness, Merged2.pdf text editing (Windows, assistant, 2026-12-13)

First run by the assistant ON WINDOWS (Windows 10 19045, Node 26.13.1, Electron 45.5.0), driving the real Electron window with
Playwright's `_electron` (mouse and keyboard; only the native open/save dialogs are answered by the test).
- Reproduced on the owner's Merged2.pdf (temporary copy; the original's SHA-256 is checked unchanged): page 2 has /Rotate 180 with
  upright calibre content. (1) Its small-capitals paragraphs were cut into 2/4/2-line pieces: HTML small capitals change the line
  step with each line's box (17.28 / 13.68 / 12.96 pt). (2) On that turned page the editor's baseline/left edges were measured in the
  turned page, so the editor opened as an 8 px wide, 3085 px tall strip.
- Fixed: `planBlocks` accepts varying steps in [1.05 x small, 1.3 x full size] for two-size small capitals; block `leading` is the
  mean line distance; the listing now has `textRotation`, `frameWidth/Height` and `frameRect` per line/block, with `baseline`,
  `firstLeft`, `bodyLeft` in the page's upright frame; the renderer puts the editor in a `.pw-editframe` turned onto the page.
- New tests: `tests/engine/edit-text-html-smallcaps.test.ts` (fixture `tests/support/html-small-caps-fixture.ts`, original wording)
  and `tests/electron/text-edit-windows.electron.ts` (editor overlap/size/line count/turn at device scale 1, 1.25, 1.5 and zoomed,
  type, apply, save over the file through pw-replace.exe, restart, reopen; checked with qpdf and poppler pdftotext; Merged2 tests
  run only when `PAPERWRIGHT_MERGED2` names the file). Windows automated: 7/7 pass with the fix, 6/7 fail without it. Page 3 drag
  selection stays on its line and off the watermark (passed before and after).
- Windows test tools (user profile, no admin): poppler 26.09.0 `%USERPROFILE%\pw-test-tools\poppler` (SHA-256 7A6F256A... matched the
  GitHub release digest and the winget manifest); Python 3.12.10 (already installed) used through the venv
  `%USERPROFILE%\pw-test-tools\pyenv` with fonttools, pillow, pypdf, reportlab and a `python3.exe` copy of the venv launcher; qpdf
  12.4.2 in Program Files. Put `poppler...\Library\bin`, `pyenv\Scripts` and the qpdf bin on PATH for a run.
- Windows results with those tools: engine+unit 924 tests, 809 pass, 54 fail, 60 cancelled, 1 skipped; identical failures with and
  without this change (still open: openssl/tesseract/pdflatex-dependent tests, signatures, redaction corpus, xfdf, optimize...).
  Existing Electron suite 21/21.
- Fixed next (Windows-only): Chrome/Edge (Skia) print PDFs with a POSITIVE font /Descent; read signed, text boxes were 8.1 pt for
  12 pt text (undersized edit boxes; `text-edit-ui` failed 15/31 on Windows). Descent is now always below the baseline
  (`fonts.ts`); `tests/engine/font-descent-sign.test.ts`; `text-edit-ui` 31/31 on Windows; Electron 24/24; engine failures unchanged.
- Fixed next: delete/extract/split kept the source's object numbers (5 pages of a 977-page book: ids up to 8985 in 4.9 KB);
  qpdf 12.4.2 calls that file damaged. `renumberIfSparse` (structure.ts) renumbers 1..n before saving (skipped when encrypted);
  `tests/engine/renumber-objects.test.ts` (qpdf-independent). Test helper `edit-inspect.ts`: pdf.js 6.5 (the lockfile version)
  returns `getFieldObjects()` as a Map, so field checks saw no fields on Windows. pikepdf added to the test venv.
  Windows engine+unit after these: 927 tests, 839 pass, 36 fail, 51 cancelled, 1 skipped; no new failures. `npm run typecheck:react` fails before and after (`EditSession.revision`, App.tsx:342).
- Fixed next: saving a file protected by qpdf 12 with AES-128 threw (`hex` of undefined): qpdf 12 writes empty /OE and /UE and no
  /Perms for revision 4, and `encryptDictionary` wrote all three whenever /OE existed. Each is now written only when the original
  had it (`security/document.ts`); regression test in `encryption-preserve.test.ts` builds that shape itself (qpdf-version
  independent). Windows engine+unit: 928 tests, 843 pass, 33 fail, 51 cancelled, 1 skipped; the only change is this file 17/17.
- More real-Electron Windows tests (shared helpers now in `tests/electron/windows-support.ts`):
  `workflows-windows.electron.ts`: form filling with real clicks and key presses (values read back by pypdf and after a restart);
  picture drag and corner resize at device scale 1 and 1.5 with Ctrl+Z/Ctrl+Y (poppler `pdftoppm` draws the saved picture where
  the screen showed it); watermark removal on a fixture (saved pages render pixel-identical to a never-watermarked file, pdftotext
  identical) and on Merged2.pdf (the "Probably a watermark" CONFIDENTIAL text is ticked by mouse, preview checked, removed on all
  5 pages, body text unchanged, page 3 drag selection still one line). `native-dialogs-windows.electron.ts`: the real "Unsaved
  changes" message box answered through Windows UI Automation (`win-dialog.ps1`, built into Windows; task-dialog buttons have
  no Invoke pattern, so it sends the dialog the button's own WM_COMMAND): Cancel keeps the window and changes, Discard closes and
  the file is untouched. `closeApp` ends the process if a native prompt would block closing. Electron suite 30/30, twice.
- `sign-windows.electron.ts`: Sign invisibly in the real app (wrong password refused), the copy saved through the REAL Windows
  "Save new PDF" dialog (win-dialog.ps1 -FileName: the dialog's lower pane is missing from UI Automation on this Windows 10, so
  the name is typed into Edit id 1001 with WM_CHAR, since WM_SETTEXT is ignored, and Save id 1 gets BM_CLICK); OpenSSL `cms -verify`
  over the /ByteRange (whole file) and qpdf check it; a restarted app lists it as intact. Electron suite 31/31, twice.
- `features-windows.electron.ts`: redaction (the word gone from pdftotext and from the qpdf-decompressed bytes), bookmarks (typed
  name with a non-ASCII letter, undo/redo, pypdf outline, shown after a restart), comments at device scale 1 and 1.5 (rectangle
  and typed note where drawn, read by pypdf), crop by margins and resize to A5 (pdfinfo boxes), Protect with a password (qpdf needs
  it; a restarted app refuses a wrong one and opens with the right one), 600 pages (open 0.9 s, last page 0.1 s, save 0.3 s) and a
  58 MB file of 150 picture pages (open 0.9 s, save 0.5 s), crash safety (renderer crash and a killed app leave the file as it
  was; no temporary files left). Electron suite 40/40, twice.
- Browser tests fixed for slower Windows timing (test races, not product defects): `resetProbe` now waits until the pages on
  screen have been drawn before counting blank frames (as its comment always said); `optimize-ui` waits for the new preset's
  result instead of reading the previous one. Windows browser suite 190/196; the 6 left need pdfsig (4) or DejaVu fonts at Linux
  paths (2). Engine+unit 928: 843 pass; every failure/cancellation needs a tool Windows lacks (pdfsig, xmllint, ImageMagick
  `convert`, pdftk, tesseract, pdflatex, Linux font paths) or is pypdf 7 raising a deprecation in a test's helper script.
- Checkpoint (owner asked to stop here, 2026-12-13). Next: re-run `watermark-removal-ui` with pikepdf; real-Electron tests for
  bookmarks, crop/resize, annotations, redaction, encryption, undo, large files, crash recovery; remaining engine failures
  (pdfsig absent, tesseract/pdflatex absent, xfdf-comments, stamps-callouts, watermark, ltv-dss, optimize).
- Windows limitation: the poppler Windows build has no `pdfsig` (built without NSS), so pdfsig checks in signature, forms-logic and
  ltv-dss tests fail on Windows for lack of the tool, not of a product defect. OpenSSL 3.5 ships with Git for Windows.
- Branch: `dev/windows-acceptance` (from `dev/phase2-editing-continuation` 575a7c5), so the Linux development branch is not touched.
- Not verified: other readers, real Windows display-scale settings (only Chromium's device scale factor), 90/270-degree pages in the UI.

## Checkpoint: PDF/A inspection and preparation (Linux only)
Engine `pdfa.ts` / `pdfa-fix.ts` / `icc-srgb.ts`, `PdfaDialog`, runner task `pdfa-inspect`, op `{kind:'pdfa'}`. Tests: `tests/engine/pdfa.test.ts` (11), `tests/browser/pdfa-ui.test.ts`. No pdfaid is ever written; no conformance claim (no veraPDF). Saves preserve old PDF versions and keep XMP ModifyDate in step. Details in PHASE-2-EDITING.md. In progress next: `src/engine/colour/icc.ts` (CMM, verified against lcms ≈0.6 mean ΔE on FOGRA39L) and the RGB→CMYK operation.

## Checkpoint: integration of Windows main dea984f (Linux only)
`origin/main` (dea984f, fast-forwarded from dev/windows-acceptance) merged into dev/phase2-editing-continuation with a normal merge; it carried tests and docs only (Electron feature tests, two browser test race fixes). One conflict in tests/browser/optimize-ui.test.ts (both sides fixed the same race): kept both waits, no assertion weakened. Linux after merge: full suite 1207/1207, both typechecks clean. Windows reported: Electron 40/40 twice, browser 190/196, engine 843/928 (85 tests blocked by missing external tools). Those 6 browser non-passes and 85 tool-blocked engine tests stay documented as open until individually understood or rerun with the tools. bookmarks-ui timeout remains open (cause not established).

## Checkpoint: RGB to CMYK with ICC colour management (Linux only)
`src/engine/colour/icc.ts` (CMM), `src/engine/edit/colour-convert.ts` (document conversion + dry-run report), op `{kind:'colour'}`, runner task `colour-inspect`, `ColourDialog` ("Colour to CMYK…"). Matches LittleCMS exact evaluation to 1 ink level (outlier cause: tetrahedral vs multilinear interpolation, fixed). JPEG/JPX images, shadings, uncoloured patterns, inline images, CalRGB, annotation colour entries, soft-mask groups are reported and left RGB; the result says NOT COMPLETE then. Tests: `tests/engine/colour-convert.test.ts` (17), `tests/browser/colour-ui.test.ts`. Next: transparency flattening (which also unblocks PDF/A-1b / PDF/X-1a), then remaining MASTER-VISION items.

## Checkpoint: watermark removal by direct selection (Linux only, 2026-12-13)
Owner request: Remove watermark must be manual click-to-select by default, no automatic scan first. Done: `watermark-pick.ts`
(list per page, op `remove-objects` with selected/page/document reach and one-place/every-place for shared forms), selection
layer + panel with live preview, overlap chooser, Shift+click multi-select; automatic search kept as "Find watermarks
automatically…". Tests: engine `watermark-pick` (11), browser `watermark-pick-ui` (4, real pointer events), existing watermark
browser and Electron tests switched to reach the automatic search through the panel. Details and limits: PHASE-2-EDITING.md
"Watermark removal by direct selection". **Windows Electron not verified yet**: the Windows acceptance thread should add a real
Electron test (click the watermark in Merged2.pdf copy, preview, remove, save, reopen) and report.
- Fix (found by the Windows Electron test 6b732a8 on Merged2.pdf): "matching" compared angles in page space, so the same mark on a
  /Rotate 180 page, drawn turned back so it shows at 45° like the others, did not match and survived "Remove matching in document".
  Angles are now compared as shown (minus the page's /Rotate). Regression: engine watermark-pick "regression (Windows, Merged2)".

## Checkpoint: Remove watermark by clicking — adopted from the parallel session; transparency flattening (Linux only)
While I built a pointing mode, another Claude session pushed the same feature to this branch (`8361b33`…`24a47c3`, `watermark-pick.ts`). I verified it (engine 12, browser 4+3 pass) and discarded my duplicate (kept only as local branch `mine/pick-wip`, never pushed). Windows Electron verification of the click workflow is still open.
Transparency flattening: `src/engine/edit/transparency.ts`, `TransparencyDialog`, `controller.rasterize` (pdf.js). Tests: `tests/engine/transparency.test.ts` (9), `tests/browser/transparency-ui.test.ts`. Not a PDF/A or PDF/X step; PDF/A and preflight messages now point to it. Next: PDF/A / PDF/X workflows where independently verifiable (no veraPDF here), remaining CMYK coverage, MASTER-VISION section 14+.
- Fix (owner report, Windows, 24a47c3): the selected object seemed to disappear because the live preview was on by default and
  laid over the page. The preview is now off by default, reset on each selection and drawn in the panel; opaque upright unmarked
  objects get a "does not look like a watermark" hint. Browser regression at device scales 1 and 1.5.

## Checkpoint: CMYK coverage extension and concealed-content report (Linux only, 2026-12-13)
Converted now: CalRGB, annotation /C /IC /MK and /DA strings, unfiltered inline RGB pictures, axial/radial shadings (sampled ramp), baseline JPEG (own decoder `colour/jpeg.ts`, lossless CMYK output). Still reported and left: progressive/JPX images, mesh/function shadings, uncoloured patterns, compressed inline pictures, soft-mask groups. Flatten report now states what remains underneath (covered, not removed; not redaction). Tests: `colour-coverage.test.ts`, `transparency.test.ts` (11). Windows: nothing verified.

## Verified: 678a33d (Linux, 2026-12-13)
Full suite on the exact committed state: 1264/1264 (0 failed, 0 skipped); `tsc -p tsconfig.web.json` and `tsc -p tsconfig.node.json` clean. This includes the browser colour test edited after the previous suite run. Windows: not verified.

## Checkpoint: CMYK coverage, second extension (Linux only, 2026-12-13/14)
Progressive JPEG (own decoder, vs libjpeg), JPEG 2000 (bundled OpenJPEG from pdfjs-dist, also in the app worker; browser test), uncoloured patterns, PostScript-function and mesh (4-7) shadings, PNG row prediction for converted pictures (13× → was 22× on a photo), size-growth line in the report, clean graphics state for flattened pictures (no overprint through). Soft-mask group content stays RGB on purpose (documented). Function-based shadings, JPX with alpha/index, ColorTransform JPEGs remain NOT COMPLETE. Measurements in PHASE-2-EDITING.md; `scripts/measure-colour.mts`. Windows: nothing verified; the in-app JPX/progressive path ran in Chromium on Linux only.
Verified on the committed state before this note: full suite 1290/1290, both typechecks clean (Linux).

## Checkpoint: attachments and batch workflows with Bates numbering (Linux only, 2026-12-14)
Implemented and Linux-tested (engine, unit, real-UI browser tests; **nothing verified on Windows**):
- **Embedded-file attachments**: `src/engine/edit/attachments.ts` (list, inspect, extract, add, remove), "Attachments…" dialog. Document-level files, file-attachment annotations and catalog /AF are listed; declared vs actual size and MD5 checksum are compared and mismatches reported; external (non-embedded) file specs are listed but never fetched; names that look like programs get a warning before saving. Attachments are only ever data: never opened or run. Extraction is independently checked with pypdf; files from pikepdf and qpdf --check. Add is one undoable edit; removal asks for confirmation and says earlier saved versions keep their copies.
- **Generic file channels** (IPC, sender-validated): `pickPdfFiles` (≤200), `pickDataFile` (≤100 MB, never returns a path), `exportFile`, `exportFiles` (folder, never overwrites, safe names incl. Windows device names/reserved characters, 1000 files / 2 GB limit). **Windows to verify**: folder dialogs, device-name and path handling, long paths.
- **Batch** (`src/engine/edit/batch.ts`, `BatchDialog`, toolbar "Batch…"): the same workflow over many PDFs, in the order listed; per-file result (done / failed / skipped / cancelled with reason), error isolation (damaged, encrypted, refused files do not stop the rest), cancellation between files and inside a file (work runs in the background worker), originals never changed, results saved as new files in a chosen folder without overwriting. Workflows: Bates numbering, rotate, remove hidden data, flatten forms, flatten comments, reduce size.
- **Bates numbering**: prefix, suffix, zero padding (1–12 digits), first number, optional page range per file (`StampSpec.batesPages` numbers only the chosen pages one after another), continuous across files or restarting in each file. A failed or skipped file does not use numbers (no gaps among produced pages). Every output is read back and each numbered page must carry exactly its expected label; otherwise the file is reported failed. A production index (`bates-index.csv`: file, output, pages, first/last number, verified) is saved with the results; cell text starting with = + - @ is neutralised. The Bates stamp itself is ordinary page text added over the page (not a redaction or a secure marking).
- Tests: `tests/engine/attachments.test.ts`, `tests/unit/export-files.test.ts`, `tests/engine/batch.test.ts` (series checked with pdftotext; qpdf --check; 24 files × 40 pages numbered and read back in <1 s), browser `attachments-ui`, `batch-ui`.
- Limits: files picked for a batch are held in memory in the window (≤200 per pick); read-back verification parses each output in the window (not the worker); results stay in memory until saved. Batch output from encrypted files is refused (open and unlock in the editor first). Not yet: measuring tools, multi-PDF search (next).

Verified on the committed state before this note: full suite 1317/1318 — the one failure was the known intermittent `bookmarks-ui` timeout under full-suite load (4/4 pass in two isolated reruns; not related to this checkpoint; still open for the Windows/Linux follow-up); both typechecks clean (Linux).

## Checkpoint: search across documents and measurement tools (Linux only, 2026-12-14)
Implemented and Linux-tested (engine, real-UI browser tests; **nothing verified on Windows**):
- **Search across documents** (`src/engine/search/text-match.ts`, `multi-search.ts`, `SearchPanel`, sidebar tab "Search", Ctrl+F): searches every open document (as it is now, including unsaved edits) and PDFs added from disk (not opened; opened as a tab when a result is clicked). Case and whole-word options; ligatures, white space, soft hyphens folded; hits grouped by document and page with a one-line snippet; click goes to the tab/page and marks the match in the text layer (kept while pages redraw). OCR text layers are searched (pdf.js reads the invisible text); pages with **no text at all are counted and shown ("N of M pages have no text to search")**, so an empty result never hides an unsearchable scan. Documents that do not allow copying text show no snippet text (hits and page numbers only). Encrypted files that were only added (not opened) are reported as not searched (open them first: the password prompt and permissions apply). A failing document is reported alone; Cancel stops between pages. Measured: 12 documents × 60 pages in 2.3 s. Limits: plain text only (no regular expressions), no accent folding, words hyphenated across a line end are not joined, annotation and form-field text is not searched, results are in memory (≤500 hits per document).
- **Measurement** (`src/engine/edit/measure.ts`, `MeasureLayer`, `MeasurePanel`, toolbar "Measure"): distance, perimeter, area (self-crossing shapes refused with the reason), calibration against a known length, units pt/in/ft/yd/mi/mm/cm/m/km, 0–4 digits, printed-size scale that honours /UserUnit. Stored as Line / PolyLine / Polygon annotations with /Measure (RL) dictionaries and a drawn appearance whose value reads upright on turned pages (checked by OCR). The written number is computed by the engine, not the interface; the list recomputes every measurement from its own points and its own /Measure dictionary and flags any whose text no longer agrees (for example after another program scaled the page). Foreign files with the same layout are read. Undo/redo, delete, "Use scale" (take over an existing measurement's scale), CSV export (formula-safe). Checked independently with pikepdf arithmetic, qpdf --check, pdftoppm and tesseract. **Not verified in Adobe Acrobat or other readers**; the dictionaries follow ISO 32000 but interoperability of the scale display is untested. The scale is kept per measurement (no page /VP viewports); no angles, arcs or holes; the view must be unrotated while measuring.
Tests: `tests/engine/search.test.ts` (7), `tests/browser/search-ui.test.ts`, `tests/engine/measure.test.ts` (10), `tests/browser/measure-ui.test.ts`. Windows to verify: search tab and Ctrl+F in the Electron app, add-files dialog, measuring with real pointer/high-DPI scaling, CSV save.

Verified on the committed state before this note: full suite 1337/1337 (0 failed), both typechecks clean (Linux). Windows: not verified.

## Checkpoint: regular-expression search (Linux only, 2026-12-14)
The Search tab has a "Regular expression" option (JavaScript syntax, Unicode mode, honours Match case and Whole words; empty matches are not hits). Patterns that can run away are refused before any search with the reason shown (a repeated group that repeats inside itself such as `(a+)+`, back-references, invalid syntax, over 200 characters), because a match on one page cannot be interrupted. This is a heuristic filter, not a proof of safety; Cancel acts between pages. In regex mode text is matched as extracted (no ligature or white-space folding). Tests: `tests/engine/search.test.ts` (regex block), `tests/browser/search-ui.test.ts`. Still open from MASTER-VISION section 14: filtered search (by document set/page range), local document indexing, PDF portfolio support, repair/recovery review, saved processing workflows/queues.

Verified before this note: full suite 1338/1338, both typechecks clean (Linux).


## Checkpoint: offline OCR, section 8 (Linux only, 2026-12-14)
Audit first: the product had **no OCR or conversion code** (FEATURE-MATRIX §8 "Not started"; tesseract existed only as a workspace tool). Nothing was duplicated; everything below is new.
Implemented and Linux-tested (engine, unit, real-UI browser tests with the real engine; **nothing verified on Windows**):
- **Engine process** (`src/main/ocr/tesseract.ts`, `port.ts`; IPC `ocrStatus`/`ocrRecognize`/`ocrCancel`, validated, trusted-sender only, ≤6 languages from a safe pattern, picture ≤200 MB, one request per page, cancel kills the child): runs a locally installed Tesseract; reports honestly when none is found. No cloud, no AI service, no network.
- **Pictures** (`src/engine/ocr/image.ts`, `recognize.ts`, `pipeline.ts`): preprocessing on a copy only, with affine bookkeeping so every word box maps back to the page exactly (deskew by projection-profile search, quarter-turns, contrast, background normalisation, edge clearing, median denoise, despeckle, optional binarisation); orientation from OSD; blank/unreliable/photograph pages get no text.
- **Text layer** (`src/engine/edit/ocr-layer.ts`, ops `ocr-apply`/`ocr-remove`, permission `modify`): invisible text (Tr 3), Type0 Identity-H font (not embedded) with ToUnicode, any script including characters beyond the first plane; one word per text object, scaled to the word box, a trailing space glyph keeps words separate for extractors; the layer is its own marked stream (`/PWOCR`) bracketed by q/Q so the page content is untouched; a re-run replaces, remove deletes it; tagged documents get `/Artifact` marking plus a warning; pages with non-multiple-of-90 /Rotate are refused. Tilts under 4° are written level (poppler keeps tilted words whole and in order this way); larger tilts and turned pages are written at their angle.
- **UI**: toolbar "Recognize text…" → dialog (installed languages, page scope, resolution 100–600 dpi, confidence limit, orientation, preprocessing toggles, per-page report with confidence, remove layer, several-file batch with progress/stop and "Save searchable copies…" into a folder, never overwriting, originals untouched). Protected files show the permission reason; encrypted files in a batch are refused until opened.
- **Independent verification**: pdftotext (text + word boxes within a few points of the original text page for upright, 90°/180°/270°, tilted and CropBox+/Rotate pages), pypdf, qpdf --check, pdffonts, rendered pixel comparison (page looks identical byte-for-byte), real recognition of English, German and French. **Redaction**: redacting a recognized word removes the hidden text and leaves no encoded copy; recognizing a redacted scan never returns the word.
- Tests: `tests/engine/ocr.test.ts` (18), `tests/unit/ocr-ipc.test.ts` (3), `tests/unit/main-security.test.ts` (channel list), `tests/browser/ocr-ui.test.ts` (2). Engine tests skip where Tesseract/poppler are missing.
**Windows packaging for OCR (to do by the Windows session):** put `tesseract.exe`, its DLLs, `tessdata/` (eng, osd and chosen languages) into `resources/ocr` via electron-builder `extraResources`, add Apache-2.0/BSD licence texts to the installer notices; or rely on the user's `Program Files\Tesseract-OCR` install. Verify: spawn without a console window, long paths, antivirus interference, OMP thread limit, dpi/memory on large pages, high-DPI dialogs.
Limits: no word-level correction UI, no handwriting, no layout reconstruction; the invisible font is not embedded so no PDF/A claim; recognized text is not in the tag tree (stated in the dialog); quality depends on the installed language data.
Next: section 9 conversion, then section 14 comparison.

## Checkpoint: conversion, section 9, first part (Linux only, 2026-12-14)
Audit first: no conversion code existed. New, Linux-tested (engine, unit, real-UI browser tests; **nothing verified on Windows or in Microsoft Office**):
- **PDF → Word / Excel / PowerPoint / text** (`src/engine/convert/*`, built on `listPageText`/`listPageObjects`, the page reader of the text editor, not a second parser): Word keeps paragraphs with typeface, size, bold/italic (also mixed styles inside a paragraph when the pieces spell the paragraph), colour, alignment, indents and gaps; clear headings use Heading 1–3; a section per page at the page's size; tables found by text alignment become real Word tables; pictures are cut from a drawing of the page. Excel: one sheet per page; detected tables become cells (plain numbers become numbers, everything else stays text, leading-zero values stay text), every other line is a text cell, so nothing is dropped; no formulas ever. PowerPoint: one slide per page at the page size, a text box per paragraph where it stood, pictures placed (pages over 4000 pt are scaled and the report says so). Text: UTF-8, form feed between pages. Reports: characters that could not be placed, pictures not carried over (a picture with text drawn over it is left out rather than duplicating the text), pages with no text ("recognize first", i.e. OCR). Own ZIP writer (deflate when the platform has CompressionStream, stored otherwise; names validated).
- **PDF → pictures**: PNG/JPEG per page, 36–600 dpi, annotations drawn, very large pages lowered in resolution and said so.
- **Pictures/text/Office → PDF**: PNG and JPEG are embedded unchanged (JPEG bytes verified identical with pdfimages; EXIF turn flags 3/6/8 honoured by page rotation, verified by corner colours; mirrored flags reported); GIF/BMP/WebP re-encoded as PNG through the browser decoder; plain text set in Helvetica/Courier, wrapped and paginated, characters outside Western European letters counted and shown as "?" (or sent to LibreOffice when it is installed); Word, Excel, PowerPoint, OpenDocument, RTF, HTML through LibreOffice (checked by pdftotext/qpdf; macros off; a test with a local server shows linked pictures/pages are never requested; Cancel leaves no converter process; temp folder removed).
- IPC (validated, trusted sender only): `pickConvertFiles` (≤50 files, 100 MB each, 400 MB together), `convertStatus`, `convertOffice`, `convertCancel`. UI: toolbar "Convert…" (format, page range, dpi, per-file report, warnings, open results as tabs or save to a folder without overwriting).
- Independent checks: python-docx/openpyxl/python-pptx read every output; LibreOffice turns each back into PDF and **every word of the original is found** (also accented text); table cells/values compared with the original; PowerPoint text-box position within a few points of poppler's box; zip validated by Python zipfile.
- Tests: `tests/engine/convert-export.test.ts` (7), `convert-import.test.ts` (8), `tests/unit/convert-ipc.test.ts` (4), `tests/browser/convert-ui.test.ts` (3; includes the copy-permission refusal). Skipped where LibreOffice/python libraries are missing.
**Limits, plainly:** Office outputs are reflowable approximations: fonts are substituted by whatever the reader has, line breaks differ, vector drawings, shading, form fields, annotations, bookmarks, links and page backgrounds are not carried over, rotated/protected text is reported not converted, multi-column pages come out as paragraphs in vertical order, tables without text alignment are not found, spanning header cells can merge columns. No PDF → HTML/Markdown/CSV/RTF/ODF, no TIFF input, no Microsoft Office check (only LibreOffice and python libraries). Encrypted files are converted only after they are opened (their permissions apply as for copying text). Windows: LibreOffice detection paths, process-tree kill (`taskkill /T`), long temp paths and the dialog are untested.
Next: section 14 document comparison.

## Checkpoint: document comparison, section 14 (Linux only, 2026-12-14)
Audit first: no comparison code existed. New (`src/engine/compare/*`, `src/renderer/compare/run-compare.ts`, `src/renderer/components/CompareDialog.tsx`, toolbar "Compare…"):
- **Reading**: `extract.ts` uses the editors' page readers (`listPageText`, `listPageObjects`; `TextRunInfo.charEnds` added so word positions use the font's real widths) to get words (position, typeface, size, style, recognized-text flag), pictures (hash of stored data) and shapes. Reading order follows the text reader's paragraphs, then lines.
- **Pairing** (`match.ts`): word-triple/picture-hash sets, an order-preserving best matching (dynamic programming) then leftovers matched as moved pages, then pages sitting between the same two paired pages are paired in order; blank pages by a 16 × 16 picture. By-number pairing is an option.
- **Comparing** (`compare.ts`, `diff.ts`): Myers diff per page pair (capped; very different pages shown as replaced with a warning), hunks → added/removed/changed, moved passages, typeface/size/style/position runs, whole-page shifts, pictures, shapes, page size. Edits' knock-on movement of following text is not reported.
- **Visual** (`visual.ts`): colour-distance plus a ±1 px envelope test in both directions, regions by gap clustering, specks (< 12 px) listed but not counted, red/green overlay, signatures. Not claimed to be reliable for structure; the UI and reports say so.
- **Reports** (`report.ts`): PDF, HTML (no script), JSON.
- **Security**: `compareDenial` (copy permission) → pictures only, no report.
- **Tests**: `tests/engine/compare.test.ts` (14: identical files; edited revision checked against difflib on poppler's text, poppler word boxes and pdffonts; reordered/inserted/removed pages; page shifts; case/punctuation options; moved paragraph; 300-page compare against `pdftotext` page diff; pixel diff against poppler word boxes, sub-pixel shifts ignored, a changed digit not hidden; saved PDF/HTML/JSON read by qpdf, pdftotext, pdfimages and Python's HTML parser; real-Tesseract scan comparison), `tests/browser/compare-ui.test.ts` (3: real UI flow with navigation, scroll sync, overlay, report saving; copy-restricted pictures-only mode; missing second document), `tests/support/compare-fixtures.py`.
- **Findings during testing**: pdftoppm with anti-aliasing switched off is not a "harmless" difference (glyph shapes change); not claimed. Short pages with little in common needed in-order pairing between anchors.
**Limits:** see FEATURE-MATRIX §14. Windows: not run; the dialog is renderer-only (no new IPC, no new dependency).

**Gate for this checkpoint:** both typechecks clean; full suite 1399/1400, the one failure being the known intermittent `bookmarks-ui` test (passes on isolated reruns; hypothesis in `docs/MASTER-VISION-AUDIT.md`). Also added: `docs/MASTER-VISION-AUDIT.md` (audit of every MASTER-VISION bullet against code and tests, with priorities), `docs/LICENSE-INVENTORY.md` + `scripts/license-inventory.ts` (all 71 lockfile packages; undeclared test dependency `sharp` found), `scripts/check-test-tools.ts` now reports sharp, tesseract, soffice, poppler and the Python libraries that the OCR/conversion/comparison tests use.
Next (see audit priorities): §15 UI foundations (settings: theme/accent/scale/high contrast, recent documents, autosave/recovery), then links/named destinations/page labels/backgrounds, then §14 gaps.

## Checkpoint: Section 15 desktop experience, dependency fix, bookmarks race (Linux only, 2026-12-15)
- **Dependencies:** `sharp` (`^0.35.6`) declared in `devDependencies`; `package-lock.json` changed by additions only; `npm ci --ignore-scripts` verified in an empty folder. Test-only; never ships (Windows libvips binary is LGPL-3.0-or-later).
- **Bookmarks race:** root cause and fix in MASTER-VISION-AUDIT.md (re-read the document after every commit).
- **Main process** (`src/main/userdata/`): `atomic.ts` (temp file + fsync + rename), `preferences-store.ts`, `recent-store.ts` (recent list + session list, paths never leave the main process), `recovery-store.ts`, `handlers.ts` (13 new IPC channels, all with `isTrustedSender` and strict argument validation; the contract test lists them). `src/main/main.ts` creates the stores in `app.getPath('userData')` and has the new close prompt: **Electron-only, never compiled or run here**.
- **Recovery design:** copies in `<userData>/recovery`; each version is a new data file, the small description file (names data file, SHA-256, original's path and signature) is replaced by one atomic rename = the commit point; superseded data removed after. `list()` offers only copies from earlier processes. A copy of the original's state decides Save (plain Save only if the original is unchanged, else Save As only: `registry.markSaveAsOnly`, `saveFile` refuses). Policy for encrypted documents: `src/shared/recovery-policy.ts` (never copied).
- **Window:** `src/renderer/state/{appearance,preferences-client,autosave}.ts`, `components/{DesktopDialogs,Splitter}.tsx`, App wiring (Recent…, Preferences…, recovery dialog, status line). Interface scale is a CSS `zoom` on `#root`; dialogs use `--vh/--vw` because viewport units ignore the zoom; toolbars are height-limited and scroll.
- **Behaviour change:** saving an open file that has been moved/renamed/deleted raises the conflict dialog instead of recreating it (`file-committer.ts`).
- **Tests added:** `tests/unit/{recovery-store,recovery-kill,userdata-ipc,appearance-autosave}.test.ts`, `tests/browser/desktop-experience.test.ts` (11), moved-file case in `save-pipeline.test.ts`. The kill test found a real consistency bug in the first recovery design (data and description files disagreeing after a kill); fixed by the single-commit-point design above. Harness: `openEditorApp({ startup: true, userDataDir, instance })` installs the bridge before the page's startup code runs so recovery, restore and preferences can be tested.
- **Not verified:** anything in Electron or on Windows (main.ts wiring, real process termination of the app, Windows High Contrast, the Chromium zoom behaviour of Electron 45, real file dialogs for Locate/Save As of recovered work).
- **Next:** hyperlink editing, custom page labels, image insertion, page backgrounds, PDF portfolios, filtered search, repair on open, saved workflows (see the audit's priority list).

## Checkpoint: links, page labels, pictures, backgrounds, portfolios, repair, filtered search, saved workflows (Linux only, 2026-12-18)
Audit gaps from `docs/MASTER-VISION-AUDIT.md` closed on Linux (each has an engine module, an edit/worker route, a dialog and tests; none is Windows-tested):
- **Hyperlinks** (`src/engine/edit/links.ts`, `LinksDialog.tsx`, toolbar `Links…`): read/create/change/remove web (http, https, mailto, tel, ftp, sftp — others refused, never `javascript:`/`file:`) and page links on one page. Existing links keep their own dictionary; links with other actions are listed and never touched. Placement by typed rectangle. Tests: `edit-links.test.ts` (read back with pdf.js, qpdf), `links-ui.test.ts`.
- **Page labels** (`page-labels.ts`, `PageLabelsDialog.tsx`): ranges (decimal, roman, letters, prefix, restart); tests check every label against pdf.js and that labels follow pages through deletes. The toolbar shows the current page label and the thumbnails show every label.
- **Pictures and backgrounds** (`images.ts`, `ImageDialogs.tsx`): `add-image` (PNG/JPEG, rotation, opacity, over/under) and `background` (colour and/or picture, cover/contain/stretch). Tests draw the pages with poppler and read pixels, on pages rotated 0/90/180/270. PNG header size is checked before decoding (120 MP cap).
- **Portfolios** (`portfolio.ts`, Attachments dialog): recognise `/Collection`, show columns/values, select all and save. Reading only.
- **Repair on open** (`salvage.ts`, `open-files.ts`): when pdf.js or the editor cannot read a file, rebuild it from its objects (object streams expanded, latest copy wins, stream lengths corrected, page tree rebuilt from page objects if needed). The repaired copy opens unsaved and `saveAsOnly`; the original is never written. Encrypted files are refused. `salvage.test.ts` (qpdf, poppler text equal to the original), `repair-ui.test.ts`. Finding: pdf-lib itself already loads many files with a broken xref; salvage matters when the catalog/ObjStm is damaged or the tail is cut.
- **Filtered search** (`search/filters.ts`, `SearchPanel.tsx`): name, pages, document information, last-changed dates, annotation kinds; left-out documents say why.
- **Saved batch workflows**: stored in the preferences (`Preferences.workflows`, sanitised, max 30), kept across restarts. Only existing workflows; no queue.
- Fixed while here: two page-editing tests and one compare-ui test (see commit db28150).
Open: named destinations, links from selected text, local index (opt-in), creating portfolios, batch queue, crop/rotate an existing image, text typeface/size/underline/spacing, right contextual sidebar, shortcut map, §9 remaining formats. Licensing audit stays open.
## Checkpoint: Windows acceptance of the new features at a44560e (Windows, assistant, 2026-12-14/15)
Branch `dev/windows-acceptance` (fast-forwarded to `dev/phase2-editing-continuation` a44560e). Windows 10 19045, Node 26.13.1,
Electron 45.5.0. Test tools added with the owner's approval: Tesseract 5.4.0 (UB-Mannheim, eng + osd only) and LibreOffice 26.8.3
(winget); python-docx, openpyxl, python-pptx and numpy in the test venv.
- a6484a9: `sharp` declared; tests that called `which`, printed CRLF from Python or put Windows paths in Python literals now run on Windows.
- fb86a01: **defect** Bates index CSV named the planned file, not the file really saved after a name collision (fixed with a one-use
  folder token, `exportMoreFiles`). New real-Electron tests with native Windows dialogs: attachments (hostile names, exact bytes,
  undo/redo, save/reopen) and Bates batch (non-ASCII prefix, damaged file isolated, originals unchanged).
- This checkpoint:
  - **Defect (viewer)**: every edit snapped the view to the top of its page, and an edit made just before going to another page put
    the reader back (measuring on page 1, then clicking page 2: page 2 ignored the clicks). Edits on the page being read no longer pass
    a page captured when the edit started; the viewer keeps the reader's live place (`document-viewer.ts`, `App.tsx`,
    `document-controller.ts`); the measure layer re-syncs with its latest parameters (`measure-layer.ts`). Regression:
    `tests/electron/measure-windows.electron.ts` (real mouse, device scale 1 maximized and 1.5 in 1100x800; distance, zoom, area,
    /Rotate 90 page, CSV through the real Save dialog, points checked with pikepdf, reopen) fails without the fix, passes with it.
  - **Defect (Windows only)**: an installed LibreOffice was reported as "could not be started": `soffice.exe --version` opens a console
    that waits for Enter. The version is now asked of `soffice.com` (`versionProgram`, test in `convert-import.test.ts`).
  - **Defect (privacy, seen on Windows)**: converting an HTML file made LibreOffice fetch its linked style sheet from any host
    (loopback and this PC's LAN address both seen). The proxy dead end was written to `Office.Common/Internet`, which LibreOffice
    does not read; it is now also in `org.openoffice.Inet/Settings` with no exempt hosts. Verified: no request for loopback, localhost
    or the LAN address; `convert-import` network test passes on Windows (failed before).
  - Test fixes (test bugs, not product): bookmark Electron test clicked Undo while the rename was still being applied (Undo is off
    while busy, the click was dropped); it now waits for the edit (`edited()` in `windows-support.ts`) and checks each undo/redo step
    (8/8 runs). `convert-export` built a `file://C:\...` profile URL (LibreOffice hung); `convert-import` used `pgrep` (Windows: CIM query).
- Windows results: Electron suite 47/48 before the bookmark test fix (the 48th fixed above, 8/8 since); conversion engine/browser
  15/16 + 7/7; typechecks clean; viewer/bookmark/measure browser tests 45/45.
- **Open on Windows (not fixed):**
  - The toolbar wraps to 8 rows at 1280x800 (about 310 px; worse at 150% in small windows), so the page starts below the fold.
    `annotations` (3), `batch-ui` (Cancel race) and `compare-ui` (scroll sync) browser tests fail the same with and without these
    changes; the annotations failure is the toolbar pushing the drag target out of the viewport. Needs a UI decision (dev session).
  - `convert-import` docx case: LibreOffice with the real Cambria font places "ü" with a kerning jump, poppler reads "Zü rich"; the page
    renders correctly. Third-party output difference, test left strict.
  - `ocr-ui` expects at least two installed Tesseract languages; this PC has eng only (downloading more tessdata needs approval).
  - Still tool gaps: pdfsig (signature-ui), DejaVu at Linux paths (redact-font-ui), TeX FOGRA39L/pdflatex (colour, preflight).
- Not yet done on Windows: real-Electron OCR, conversion, multi-PDF search and comparison flows; accessibility/PDF/A/preflight/CMYK;
  recheck of the 12 earlier Windows defects at 100%/150% on this commit.

## Checkpoint: Section 15 merged into the Windows branch (Windows, assistant, 2026-12-16)
Merged `dev/phase2-editing-continuation` db28150 (preferences, themes, recent documents, session restore, autosave and crash
recovery) into `dev/windows-acceptance`. Conflicts: `ipc-handlers.ts` (kept `writeInto`/`exportMoreFiles` and the user-data
handlers), `editor-app.ts` bridge (both export channels and `out ?? null`), `package-lock.json` (dev side, sharp with win32 binary;
`npm ci` and `require('sharp')` checked on Windows), this file (both sides).
- Windows results on the merge: typechecks clean; unit 259 (one POSIX-only skip) after a test fix; real-Electron suite 47/48 before
  the API-list fix, `app.electron.ts` 13/13 after it.
- Test fixes (not product defects): `userdata-ipc.test.ts` saved through `{ platform }` only, so on Windows the save had no native
  replace helper and was refused; it now uses `hostCommitDeps()` like the other save tests. `app.electron.ts` exposed-API list now
  includes the Section 15 functions.
- Section 15 itself is **not yet verified on Windows in the real app** (preferences/recent paths under %APPDATA%, autosave and
  recovery after a real kill, themes and interface scale at 150%). Next, then: OCR, conversion, search and comparison Electron
  tests (see the previous Windows checkpoint for open items).

## Checkpoint: named destinations, Windows branch merged, handoff (Linux only, 2026-12-20)
- `dev/windows-acceptance` (`f5be56d`) merged into the feature branch; conflicts only in `BatchDialog.tsx` (Bates index save + saved workflows both kept) and this file. Suite 1498/1498 after the merge.
- **Named destinations** (`src/engine/edit/destinations.ts`, op `destinations`, task `destination-list`, permission `modify`, `DestinationsDialog.tsx`, toolbar `Destinations…`): reads the old /Dests dictionary and the name tree; writes one sorted name tree and drops the dictionary; unchanged entries keep their stored value. Independent checks: pdf.js `getDestination`, pikepdf `NameTree`, qpdf `--check`; pdf.js `getDestinations()` lists only the old dictionary, so the test looks names up one by one. Tests: `edit-destinations.test.ts` (4), `destinations-ui.test.ts` (1).
- `DEVELOPMENT-HANDOFF.md` added at the repository root.

## Checkpoint: existing-picture crop and rotate (Linux only, 2026-12-20)
- Engine (`src/engine/edit/object-edit.ts`, `src/engine/content/objects.ts`): object actions `rotate` (any angle -360..360, clockwise as shown, about the centre of what is shown; works for pictures, shapes and groups) and `crop` (pictures stored as images; margins in points of the whole picture as shown). A crop is written as `q x y w h re W n /Im Do Q` in the picture's own unit square; the object reader treats exactly that pattern as part of the picture (so moving, resizing, rotating and deleting carry the clip along, and the listed box is the visible part). Margins are mapped to the picture's own edges, so flipped or quarter-turned pictures and rotated pages crop the side the reader sees; any angle that is not a multiple of 90 is refused for cropping. The stored picture data is never touched (test compares bytes) and the result carries the warning `crop-keeps-data`.
- UI: Edit objects selection bar gets Rotate ⟲, Rotate ⟳ (all objects) and Crop… (pictures) → `CropPictureDialog.tsx` (points per side, shows the visible size, "Show the whole picture").
- Tests: `tests/engine/edit-picture-crop.test.ts` (19; poppler pixel checks on pages rotated 0/90/180/270, stored bytes, move-with-crop, refusals), `tests/browser/picture-crop-ui.test.ts` (undo/redo/save/reopen).
- Not done: destructive crop (re-encoding pixels), free-hand crop handles on the page, crop of inline images/forms.
- **Next unfinished operation:** text size/typeface/underline/character and line spacing controls (see `src/engine/edit/text-edit.ts`, `text-block.ts`; `tests/browser/text-edit-ui*`), then links from selected text, then the contextual sidebar.

## Checkpoint: paragraph size, typeface, line and character spacing (Linux only, 2026-12-20)
- Engine (`src/engine/edit/text-mixed.ts`, `text-block.ts`; op `format-block` gains `size`, `family`, `lineSpacing`, `charSpacing`): size (1–400 pt), line spacing (0.5–4× the present spacing) and character spacing (Tc, -5…50 pt) apply to the **whole paragraph** only, because a paragraph that mixes sizes or spacings is refused for further editing (`mixable`). Size scales the leading with it and keeps the first line fixed; every line is rewritten, and the change is refused (file untouched) when lines would run into other content or off the page. Typeface (`helvetica|times|courier`) works for the whole paragraph or any characters: a standard font already on the page or the standard font added; characters missing from WinAnsi are refused. Style identity now includes the size (read-back check). Justified lines compute the space spread per piece size. Tc is written per line and put back after the paragraph.
- UI: the format bar of the paragraph editor gets a size box, a typeface list, a line-spacing list and a character-spacing box; moving into them keeps the edit open (`blur`/`focusout` handling in `text-edit-layer.ts`).
- Tests: `tests/engine/format-size-family.test.ts` (9; poppler word boxes and pdffonts), `tests/browser/text-format.test.ts` (+1 flow with undo/redo/save).
- **Not done: underline** (needs drawn lines that follow later text edits; design idea: tagged marked content `/PWUnderline BMC … EMC` found and moved/removed with the paragraph), typefaces beyond the three standard families, per-word sizes.
- **Next unfinished operation:** links from selected text / drawn on the page (reuse `links.ts` `writeLinks`; add a link-drawing mode to the page layer and a "Link…" button in the text format bar that uses the selection's rectangle), then the contextual sidebar.

## Checkpoint: real-Electron Windows tests for Section 15, OCR, conversion, search and comparison (Windows, assistant, 2026-12-21)
`dev/windows-acceptance` fast-forwarded to `dev/phase2-editing-continuation` 165c2f2 (which had merged the Windows fixes). On
165c2f2: typechecks clean, unit 260/261 (one POSIX-only skip), real-Electron suite 48/48. New real-Electron tests on Windows:
- `desktop-windows.electron.ts`: recovery copy kept every 5 s (set in Preferences), the app killed with `taskkill /F /T`, restarted on
  the same profile, the copy offered and recovered as an unsaved edit, saved over the original (pypdf reads the rotation), no PDF
  bytes left in the profile; recent documents after a restart; the file moved away is listed as not found and found again through
  the REAL "Locate the PDF" dialog. Paths with spaces and non-ASCII letters. (`launch(scale, { profile })` keeps a profile.)
- `ocr-windows.electron.ts`: Tesseract 5.4 found by the main process; Stop adds nothing; 2 scanned pages (one sideways) recognized;
  undo/redo; Ctrl+F; saved file read by pdftotext/pypdf/qpdf; word box within 6 pt of the source text; page 1 draws pixel-identical;
  a restarted app finds the words.
- `convert-windows.electron.ts`: PDF→Word through the real "Save file" dialog (python-docx: paragraphs, table, picture, sections);
  PDF→PNG through the folder dialog (an existing file is kept); a picture, a text file and a Word file chosen together in the real
  open dialog (quoted names) → PDF (LibreOffice), saved through the folder dialog, checked by pdftotext/pdfinfo/qpdf, opened as tabs;
  no converter process left.
- `search-windows.electron.ts`: two tabs plus four files added through the real "Choose PDFs" dialog (OCR scan found, text-less scan
  reported, encrypted file "Not searched … Open it"), Ctrl+F focus, case, regex refusal, going to a match in the other tab.
  **Defect fixed (all platforms):** a match was marked by colouring the whole text-layer piece, so "Contoso" marked a 320 pt line.
  `search-highlight.ts` now wraps only the matched characters; the Electron test compares the mark with poppler's word box, and
  `search-ui` checks the mark holds exactly the word (both fail without the fix). `search-ui` now runs on Windows (pdf-lib scan
  instead of ImageMagick; waits for focus after Ctrl+F).
- `compare-windows.electron.ts` at device scale 1 and 1.5 (maximized): 7 differences, the changed word marked on both panes where
  poppler has it, the panes scroll together with the real mouse wheel (so the browser `compare-ui` scroll failure on Windows is the
  harness setting scrollTop, not the product), overlay, PDF/HTML/JSON reports through the real "Save file" dialog (qpdf, pdftotext,
  Python HTML parser: no script, JSON total).
- Full real-Electron suite on Windows after these changes: 54/54.
- Windows dialog limit found by the tests: the file name box holds 260 characters, so several long paths are chosen by going to the
  folder first and then typing the names.
- Test-harness lessons: Electron pages have no default wait limit (a wrong expectation hung for 10 minutes; every wait now has one);
  `openFile` returns when any page is drawn, so a second document must be waited for by its tab.
Still open on Windows: toolbar wrapping (annotations browser test), Tesseract has English only (ocr-ui wants two languages),
pdfsig/DejaVu/TeX tool gaps, Section 15 appearance (themes, interface scale at 150%), accessibility/PDF/A/preflight/CMYK in the real
app, recheck of the 12 earlier Windows defects on this version.

### Parked at the checkpoint (2026-12-21, sen asked to stop)
- Next step: `tests/electron/print-colour-windows.electron.ts` is written but **not committed** (still on this PC as an untracked file).
  It runs Colour to CMYK and the Preflight output intent with Windows' own CMYK profile
  (`%SystemRoot%\System32\spool\drivers\color\RSWOP.icm`), chosen in the real Windows open dialog. The first run timed out in the test
  itself: the profile `<input type=file>` is hidden, so the test must click the visible button that opens it, not the input. No
  product defect is known from this run. Fix the click, run the test twice, then commit.
- Browser `colour-ui`/`preflight-ui` fail on Windows only because they need the TeX Live FOGRA39L profile (`kpsewhich`). This is a
  tool gap, not a product result.
- After that: accessibility, PDF/A and preflight in the real app; Section 15 appearance at 150%; recheck the 12 earlier Windows defects;
  toolbar wrapping (needs a UI decision). The question to sen about German and French Tesseract data is still open.

## Checkpoint: CMYK black point matches LittleCMS with Windows' own profile (Windows, assistant, 2026-12-23)
- The parked `tests/electron/print-colour-windows.electron.ts` now clicks the visible profile buttons and is committed. It chooses
  `RSWOP.icm` (Windows colour store) in the REAL Windows open dialog for Colour to CMYK and for the Preflight output intent.
- **Defect fixed (all platforms):** with relative colorimetric + black point compensation, the destination black point was only
  LittleCMS's first guess. LittleCMS (cmsDetectDestinationBlackPoint) fits a curve to the shadows when the profile's L* round trip
  is not straight. With RSWOP.icm the blue heading came out K 0.159 instead of 0.110, and the darkest colours were up to 12 ink levels
  off. `src/engine/colour/icc.ts` now ports that method (`destinationBlackPoint`). The four-input A2B table is now read as LittleCMS
  reads it (linear in the first ink, tetrahedral in the others), and the round trip uses A2B1 first. All samples are now within
  1 level of LittleCMS (Pillow ImageCms) in all three intents.
  Regression: `tests/engine/colour-black-point.test.ts` (fails without the fix; uses RSWOP.icm on Windows or
  `PAPERWRIGHT_CMYK_PROFILE` elsewhere, and fails rather than skips without a profile). The Electron test checks the saved file's
  CMYK against LittleCMS within 1.5/255.
- **Linux verification needed:** the FOGRA39L comparisons (`colour-convert`, `colour-coverage`, `print-production`, `colour-ui`,
  `preflight-ui`) cannot run on this PC (no TeX Live). They compare against LittleCMS, so a faithful port should still pass. Please
  re-run them on Linux.
- On Windows, the engine/unit failures are the same with and without the fix. They come from Linux-only tools: TeX, pdfsig,
  DejaVu, ImageMagick and the redaction corpus. convert-import varies between 1 and 2 failures because of LibreOffice.
- Note for the dev side: the profile pickers are hidden file inputs inside a `<label>`. Pointer users can choose a profile, but a
  keyboard user cannot reach them with Tab. This is an accessibility gap, not fixed here.
- Next: accessibility, PDF/A and preflight in the real app; Section 15 appearance at 150%; recheck the 12 earlier Windows defects.

## Checkpoint: keyboard access to file choosers and dialog focus (Windows, assistant, 2026-12-23)
- **Defect fixed (b5120aa):** the "Choose a file…" controls (CMYK profile, Preflight output intent profile, Add picture / Background
  picture, Import comments) were hidden file inputs inside a plain label. A mouse could use them, but Tab skipped them, so a
  keyboard user could not choose those files. The dialog Tab loop also wrapped onto the hidden input, so focus stuck on Close or
  left the dialog. `file-button.ts` makes the label a focusable button (Enter/Space open the chooser); `Dialog.tsx` loops over shown
  controls only.
- **Defect fixed (843ee4f):** a dialog whose marked button starts disabled (Add picture) left focus on the toolbar behind the modal.
  Focus now starts on the marked control if it can take focus, else the first control that can, else the dialog.
- Tests: `tests/browser/keyboard-file-buttons.test.ts` (headless, fails without either fix) and
  `tests/electron/keyboard-files-windows.electron.ts`. The Electron test runs keyboard only, and the REAL Windows open dialog chooses
  RSWOP.icm and a picture; it passed 2 of 2 on Windows. Harness lesson: keep one `filechooser` listener for the whole browser test,
  because Playwright turns interception on asynchronously and a press right after adding a listener can be missed.
- Browser tests touching dialogs: results are the same with and without the fix. The remaining failures on this PC are tool gaps:
  colour/preflight need FOGRA39L (TeX), signature-ui/forms-logic-ui need pdfsig, and ocr-ui needs a second Tesseract language.
  watermark-pick-ui failed once under a 44-file run and passed alone and in a 5-file run; watch it.
- Next: accessibility/PDF/A in the real app; Section 15 appearance at 150%; recheck the 12 earlier Windows defects.

## Checkpoint: Accessibility dialog by keyboard (Windows, assistant, 2026-12-24)
- **Defect fixed:** when the focused control went away (a fixed problem's row is removed, or a button is disabled while the edit
  runs), focus fell to the page itself. Escape then no longer closed the dialog, and Tab walked the toolbar behind the modal.
  `Dialog.tsx` now takes a key pressed with nothing focused back into the topmost dialog: Escape cancels, Tab goes to the
  first/last control. Regression: `tests/browser/dialog-focus-recovery.test.ts` (fails without the fix).
- `tests/electron/accessibility-windows.electron.ts`: runs at 150% scale in a 1100x800 window, keyboard only. Alternative text and a
  field label typed in German and Japanese, the heading level, the language `de-DE`, Ctrl+S. pikepdf reads /Alt, /TU, /H2 and /Lang
  back exactly; pdfinfo says Tagged; text and page 1 pixels are unchanged; a restarted app no longer reports the fixed problems.
  It passed 2 of 2, together with the keyboard file-chooser test.
- Browser tests touching dialogs: results are the same with and without the fix. batch-ui (the Cancel race) and compare-ui (scroll
  sync) fail on Windows both ways; the real-app comparison test shows scrolling works with the real mouse wheel.
- Next: PDF/A in the real app; Section 15 appearance at 150%; recheck the 12 earlier Windows defects.
- `tests/electron/pdfa-windows.electron.ts` (2026-12-24): PDF/A preparation in undoable steps; Ctrl+Z/Ctrl+Y; Save As through the REAL
  Windows "Save PDF as" dialog into a non-ASCII folder; the original is byte-identical; qpdf, pikepdf, pdfinfo and pdftoppm check the copy
  (file ID, sRGB output intent, no Launch/JavaScript, no PDF/A identification, same text and pixels). It passed 2 of 2; no defect found.

## Checkpoint: appearance at 150% display scale (Windows, assistant, 2026-12-24)
- `tests/electron/appearance-windows.electron.ts`: runs at 150% display scale in a 1100x800 window. Three things are checked:
  - "Same as the system" follows Electron's nativeTheme dark/light live. Playwright's default light emulation is switched off.
  - Forced colours (an emulated Windows contrast theme; the user's real theme is not changed) turn on the high-contrast look.
  - At interface size 150%: nothing is wider than the window; no button's label is cut off or drawn over; the page area is on
    screen; Preferences fits the window; the size is kept after a restart.
  The test also records the layout: the toolbars are 118 and 165 px tall, and the page area starts at y=330 of 748 (the toolbar
  height is still an open UI question, so it is not asserted). It passed 2 of 2.
- **Defect fixed:** the sidebar view tabs ran past the narrow Pages panel and under the page view. "Comments" was cut off and
  "Search" could not be seen or clicked. This happened at 100% too. `.pw-sidebar-tabs` now wraps. Regressions:
  `tests/browser/sidebar-tabs.test.ts` (headless, fails without the fix) and the Electron test above (failed without the fix with
  Comments and Search reported).
- Full real-Electron suite on Windows after these fixes (2026-12-24): 60/60.
- Full headless suite on Windows at 6f07729 (2026-12-24): 1395 pass, 71 fail, 51 cancelled of 1522. Engine failures are the same files
  and counts as the 2026-12-23 baseline without the colour fix (tool gaps: TeX FOGRA39L, pdfsig, DejaVu, redaction corpus;
  convert-import 1 instead of 2). Browser failures are the known ones: colour-ui, preflight-ui (FOGRA), forms-logic-ui and
  signature-ui (pdfsig), redact-font-ui (DejaVu), ocr-ui (one Tesseract language), batch-ui and compare-ui (flaky both ways
  before these changes). No new failure; the earlier Windows fixes keep passing (their regressions are in this run and in
  the 60/60 real-Electron run).

## Checkpoint: German and French OCR on Windows (Windows, assistant, 2026-12-24)
- Owner approved downloading German and French language data. `deu` and `fra` come from `tesseract-ocr/tessdata_fast` tag 4.1.0,
  the same set as the installed `eng`, whose blob id matches. Checksums are in THIRD-PARTY.md. The files are in
  `%USERPROFILE%\pw-test-tools\tessdata-fast-4.1.0` (with `eng`, `osd` and the LICENSE) and are used through TESSDATA_PREFIX,
  because `C:\Program Files\Tesseract-OCR\tessdata` needs administrator rights.
- **Defect fixed:** with TESSDATA_PREFIX naming a folder of language files without a `configs` subfolder, Tesseract printed plain
  text instead of the word table, and every page read as "0 words" with no error. `recognizePicture` now asks for the table with
  `-c tessedit_create_tsv=1` (output byte-identical to the `tsv` config here). It also refuses output that is not a word table, with
  a message. Regression: `tests/engine/ocr.test.ts` "a language folder that has no configs folder" fails without the fix.
- Test fix (not a product defect): `pdftotext` from poppler's Windows build writes Latin-1 unless `-enc UTF-8` is given. The OCR
  helpers turned "ü" into U+FFFD, so "reads other installed languages" failed. Helpers in `tests/support` now pass `-enc UTF-8`.
- Results:
  - With the new data, the OCR engine, UI and IPC tests pass 24/24 (ocr-ui needs two languages).
  - New real-app test in `tests/electron/ocr-windows.electron.ts` at 150%: recognizes German and French (ä ö ü ß Ä Ö Ü, é è à ç
    ë ù, ’). Ctrl+F finds "Müllerin" and "Besançon". After saving, pdftotext and pypdf read the words. It passed 2 of 2, along with
    the existing OCR test.

## Checkpoint: one-row toolbar with "More…" (Windows, assistant, 2026-12-24)
- Owner approved: one toolbar row at 1280x800, with a labelled "More…" menu for the rest. `OverflowBar` measures the row and moves
  the items that do not fit, in order, into the "More…" panel. Nothing is removed. Every control keeps its name, title, state and
  shortcut. "More…" is a disclosure button: Enter opens it, Tab goes into it, Escape closes it and refocuses the button, and choosing
  a command closes it. The page bar and the comment bar both use it. Shared files are listed in DEVELOPMENT-HANDOFF.md section 13.
- At 1280x800 and 100% (browser test, Chromium): the bar is 43 px, 14 commands are in the row and 21 are in More. The page area now
  starts at 117 px instead of about 310 px. Save, Undo, Redo, Edit text, Comment, Edit objects, Rotate and Delete stay in the row.
- Windows automated (browser tests in Chromium on Windows): `tests/browser/toolbar-overflow.test.ts` passes at 1280x800 (100% and 150%),
  1024x700 high contrast, 800x600 150% high contrast and 640x480 200%. It checks one row, no cut labels, every command exactly once
  and in order, keyboard use, and that choosing a command closes the panel.
- Full browser suite with the new bar: 85 failures at first, all from tests clicking buttons that had moved into More.
  `tests/support/toolbar.ts` now opens More first, the way a person would. Four tests that found toolbar controls without `button()`
  now go through it too. After that, only the failures known before the change remain (colour-ui, preflight-ui, redact-font-ui;
  pdfsig in signature-ui and forms-logic-ui; batch-ui and compare-ui intermittent). ocr-ui and search-ui now pass, because
  TESSDATA_PREFIX names a folder with eng, deu, fra and the Tesseract `configs`.
- Test fix: in watermark-pick-ui "a page shown turned", both click points were found before the first click. Finding the second could
  scroll the page and move the first. Each point is now found just before its click; the test passed 2 of 2.
- Windows real-app test `tests/electron/toolbar-windows.electron.ts` (100% and 150%, three window sizes, forced colours on and off,
  mouse, keyboard, Ctrl+Z on a command in More): written. It has NOT run yet, because the desktop was in use for over 100 minutes
  and GUI tests wait for it to be idle.

## Checkpoint: Windows installer (cloud, assistant, 2026-12-27)
- Branch `claude/project-thread-hp7ux2`: contains `dev/windows-acceptance` (69767a7) and `claude/project-thread-0xyf40` (eb5c80d).
- `npm run installer:win` makes the installer, a portable zip and the source archive (docs/WINDOWS-BUILD.md, "Make the installer").
- **Opening from Windows:** a PDF given as an argument (double-click, "Open with") opens, also while Paperwright is running
  (`src/main/launch-files.ts`, channel `take-launch-files`). A file that is already open shows its tab. Tests: `launch-files.test.ts`,
  `desktop-experience.test.ts`, `tests/electron/open-from-windows.electron.ts`.
- **Defect fixed: the program contacted a Google server.** On a first start Electron asked `redirector.gvt1.com` for a spelling dictionary,
  although `spellcheck` is off for the window. The session's spelling checker is now off. Regression: `tests/electron/offline.electron.ts`
  records every request through a proxy of its own; it fails without the fix.
- **Packaging fixed:** `electron_wer.dll` is renamed with the program, source maps are left out, icon and version are set, licence texts are
  collected (packaging fails when a shipped npm package has none).
- `npm run typecheck:react` now passes and must be run: `App.tsx` is not covered by `npm run typecheck`. A merge had removed both of two duplicate
  imports without a conflict, and only this check (and starting the app) shows it.
- Verified on **Linux/Wine only** so far: the script compiles with Inno Setup 7.1.0; silent install, upgrade (old files removed, settings kept),
  refusal while the program file is in use, uninstall (registry and shortcuts gone, settings kept). Real Electron 45.5.0 on Linux: opening
  and offline tests. **Not yet run on Windows.**
- Full suite on Linux at the merged code: every unit, engine and browser file passes except `colour-black-point.test.ts` (one test needs a
  LUT-based CMYK profile that only Windows ships) and one OCR test that is skipped. Files that failed only because a checking tool was missing
  were re-run after installing it, not the whole suite. `pdfa-ui.test.ts` was unreliable: it clicked Undo six times for five edits. It now
  clicks five times and passed 5 of 5.
- 2026-12-27, later: merged `dev/windows-acceptance` bf5fbcf and `claude/project-thread-0xyf40` 6acb490. Full suite on Linux: 1,634 of 1,637 pass; the
  rest are `colour-black-point` (Windows-only profile), one skipped OCR test, and one shapes-links-ui test that passes when run again. Real Electron on
  Linux: 16 of 16 (one Windows-only test skipped). Printing has not been tried with a real print dialog.
- **Installed app tested on Windows 10 (build of f3b586b):** install, upgrade, uninstall, opening from Windows, printing to "Microsoft Print to
  PDF", bundled OCR and the portable copy work. Real-app suite on the installed copy: 65 of 68 on the first run. The three: the toolbar
  defect below; a search test whose set-up was wrong (passes once corrected); the crash test in features-windows, which timed out in 2 of 8
  runs while starting the app again. **That timeout is unexplained**: 87 other starts did not reproduce it.
- **Defect fixed: a toolbar button was cut off** when a contrast theme was switched on while the app was open. `OverflowBar.tsx` now also
  measures again when the items in the row change width. The new test in `toolbar-overflow.test.ts` fails without the fix.
- **Current installer: built from de049e4**, which has both fixes (the one above and ec79722, Compare scrolling). On the owner's PC in
  `C:\pw-experiment\work\paperwright-installer\release\0.1.0`; setup SHA-256
  1b26b15a63371b5c407fc5dc3c1cb3588abd860d4f07c9507baee70c71994116. Installed there; real-app suite on the installed copy: 68 of 68.
- The crash-test timeout comes from the test tool: with other work loading the processor, 4 of 12 runs timed out, and each time the app's
  window was open and responding while Playwright had not finished connecting. Where in Playwright is not known. Not changed.
- Not tested: Windows 11, a physical printer. Not repeated on the de049e4 build: printing to PDF, uninstall, starting the portable copy
  (all passed on f3b586b).

## Checkpoint: full headless suite on the finished version, Linux only (assistant, 2026-12-27)
- cb7d5c5 (main ec79722, the features at dc572b0 and the installer work): all four typechecks clean; 1,683 of 1,684 headless tests pass.
  **This suite ran on Linux only.** The run on Windows stopped when the owner's PC went offline and did not finish. The last full
  headless run on Windows is the one at 98bca9c (below), which is before the features and the installer were merged in.
- The one failure was a mistake in `tests/engine/signature-sign.test.ts`, not in the program: the helper that hands a signature to
  OpenSSL cut every zero byte at its end, and about one signature in 256 ends in a zero byte. It now uses the signature's own DER length.
  A new test signs until a signature ends in zero; it fails with the old helper. No program code changed, so the rest was not run again.
- Next: `npm test` on Windows at this version.

## Checkpoint: every headless test runs on Windows; two product defects; offline fix (Windows, assistant, 2026-12-27)
- The owner approved installing test tools ("allow all"). They are listed in WINDOWS-VERIFICATION.md section 1a: MSYS2 (pdfsig,
  TeX Live, ImageMagick, xmllint, wkhtmltopdf), pandoc, Inter, and a Java runtime with pdftk-java. All are in a user folder, with
  checksums checked against the publishers' (Inter 4.1 has no published digest; its SHA-256 is
  9883fdd4a49d4fb66bd8177ba6625ef9a64aa45899767dde3d36aa425756b11e).
- **Defect fixed (69767a7):** JPEG 2000 pictures were never converted to CMYK on a build from the lockfile (pdfjs-dist 6.5). The
  engine imported `openjpeg_nowasm_fallback.js` as a complete module, which it no longer is. It now uses pdf.js's public `JpxImage`
  decoder. Regressions that failed before: colour-coverage "JPEG 2000 pictures" (Node) and colour-ui (in the app's worker).
- **Defect fixed (69767a7):** search marks were never cleared after an edit, because the code read `edit.revision`, which does not
  exist. Found by `typecheck:react`. Its three other errors were fixed too, so all four typechecks are clean.
- **Offline (f25ae7e):** Electron downloaded a spelling dictionary from a Google server at first start. The fix
  (`setSpellCheckerEnabled(false)`) and `tests/electron/offline.electron.ts` come from the installer thread (3c3569b). The test is
  adapted to open its document with the Open command.
- Test fixes, none of them product changes:
  - Windows portability: `/dev/null`; backslash paths inside Python string literals; UTF-8 output from Python and pdftotext.
  - ImageMagick's `convert` is a disk tool on Windows. Because of that, the inverted-picture OCR check in `recovery.ts` never ran
    there.
  - pypdf 7 API; Linux-only font and profile paths; the LibreOffice profile URL.
  - OpenSSL's text-mode standard output turned 0x0A into 0D 0A. public-key-encryption failed 2 of 40 runs before the fix and 0 of
    60 after.
  - batch-ui pressed Cancel after the batch had already finished.
- Full headless suite at bf5fbcf: 1536 of 1540 (it was 1395 of 1522 at 6f07729). The 3 failures are listed in
  WINDOWS-VERIFICATION.md 1a. optimize-ui is still an open intermittent with no cause found.
- **Real-app suite 64 of 64 (98bca9c, Windows, automated).** The earlier failures were all in the tests:
  - Two files used the shared default Electron profile, so a recovery copy left by a stopped run covered every later window with
    the recovery dialog. Each launch now gets its own profile.
  - Commands that had moved into More… were clicked directly.
  - The toolbar test asked for a window smaller than the app's minimum.
  - The offline test passes on Windows with and without the spelling fix: no request was seen at first start without it either.
    The dictionary download was observed on Linux.
- **Defect fixed:** Compare's two panes could stop scrolling together. After the dialog placed them (going to a difference, and
  after a zoom change), a time-based guard ignored scroll events for 50 ms, including the user's own. Now only the scroll event
  caused by that placement is ignored. compare-ui failed 4 of 5 runs before the fix and 0 of 8 after.
  - The real-app compare-windows test has not been rerun since this fix, because the desktop was handed to the installer work.
- Full headless suite at 98bca9c: 1538 of 1540. The one failure was the Compare defect above; the skip is POSIX-only.

## Checkpoint: Windows headless suite on main 502617a (Windows, assistant, 2026-12-27)
- 1685 tests in 199 files, run in 17 parts: 1682 passed, 1 failed, 2 skipped. After the two fixes below, every affected file passes.
  - **Defect fixed:** cancelling an Office-to-PDF conversion was sometimes reported as "EBUSY: resource busy or locked, unlink …"
    instead of as cancelled. The LibreOffice that had just been stopped still held a file in the temporary folder, and the cleanup
    error replaced the real outcome. The cleanup now retries and never replaces the outcome. OCR had the same pattern and is fixed
    the same way. The failure is rare: it showed once and did not show again in 30 repeat runs.
  - The new CFF font test skipped on Windows because it knew only Linux paths. It now also finds Inter through
    PAPERWRIGHT_TEST_FONT_DIRS, and it passes.
  - The other skip is the POSIX-permissions test, which doesn't apply on Windows.
- At cb7d5c5, the same code as 502617a apart from one signature test, the checks were:
  - all typechecks clean
  - real app: startup and opening 13 of 13, offline 1 of 1, Compare 2 of 2

## Checkpoint: first public release prepared (Linux, assistant, 2026-12-27)
- The five licence checks in LEGAL-COMPLIANCE.md are done. No program code changed: only notices and documents.
- The exact versions of the 22 library packages in `resources\ocr` were identified, and their sources collected in
  `Paperwright-0.1.0-third-party-sources.zip` with those of the Liberation fonts and of Electron's FFmpeg.
- Nothing is published until the owner says so. Release text: RELEASE-NOTES-0.1.0.md.
