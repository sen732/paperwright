# MASTER-VISION audit against the code and tests (2026-12-15, after Section 15; sections other than §15 and the bookmarks note are as of Section 14)

Scope: every bullet of MASTER-VISION §2–§17 compared with what is in `src/` and what the tests in `tests/` actually exercise. `docs/FEATURE-MATRIX.md` was rewritten from this audit on 2026-12-15 and must be kept in step with it. `docs/MASTER-VISION.md` is unchanged.

Status words follow MASTER-VISION §17. **Linux-tested** means: engine and/or UI tests passed in the Linux development environment (poppler, qpdf, pikepdf, pypdf, LibreOffice, Tesseract as independent checks). **When this was written, no item below was Windows-verified** except where the separate Windows session reported it (see "Unverified Windows behaviour"). Nothing here is claimed production-ready.

How this audit was made: bullets were matched to operation kinds (`src/engine/edit/types.ts`, `operations.ts`), engine modules, React components, and test files; a bullet is called **Not found** only when a search of `src/` found no implementation. Where a bullet is implemented, the status says what kind of test covers it, not that it is perfect.

## Update 2026-12-27: gaps closed since this audit

The rows below replace what the older text says about the same items. Built on Linux with tests. Since then the whole headless suite has also passed on Windows (`502617a`, with the fixes of `3625431`), and the installed program passed 68 of 68 real-program tests on Windows 10; what those drive is in FEATURE-MATRIX.md. The sections further down are the text of 2026-12-15 to 2026-12-20 and say "unverified on Windows" for things that have run there since. Files, tests and limits are in the first table of `docs/RESUME.md`.

| § | Closed | Still open |
| --- | --- | --- |
| 2 | Move, resize, align, underline and delete existing text; typefaces installed on the computer; shapes in the page; links from selected text; crop and rotate existing pictures | A destructive picture crop; size and spacing apply to a whole paragraph |
| 3 | Replace pages; drag pages to another tab; named destinations | |
| 4, 14 | Comparison of comments, form fields, bookmarks, attached files and properties | |
| 5, 6 | Watermark removal, redaction of words and text replacement in Batch | Marks that are part of a scanned picture are refused |
| 7 | XFA investigated; level below | Form appearance stays limited to the property dialog |
| 8 | Checking and correcting recognized words before they are added | |
| 9 | HTML, CSV, multi-page TIFF, JPEG quality; TIFF import | ODF and old Office export; not checked in Microsoft Office |
| 10 | Photos and scans are made smaller (own JPEG encoder) | |
| 13 | Printing with preview; one-step preparation for PDF/X | No PDF/A, PDF/X or PDF/UA conformance claim: there is no independent validator |
| 14 | Portfolios (make, change, end); folder search index; workflows of several steps; queue | Scheduling |
| 15 | Tools sidebar; shortcut list and changes | Screen-reader test with a real reader |
| 17 | Memory test of the window (`memory.test.ts`) | Memory of the workers; a real printer; Windows 11 |

**XFA compatibility level (§7).** Paperwright never draws or runs XFA (`enableXfa: false`): the format was removed in PDF 2.0 and can carry scripts and server connections.
- *Form with ordinary fields and an XFA copy* (static, hybrid): works fully on the ordinary fields. The first change that the copy would contradict removes the copy and says so; otherwise Acrobat would go on showing the old values and pages.
- *Form that exists only as XFA* (dynamic; the page says "Please wait"): not supported. The person is told when the file is opened, form changes are refused with the reason, and the XFA is kept.
- Code: `src/engine/edit/xfa.ts`; tests `xfa.test.ts`, `xfa-ui.test.ts`. The fixtures are made by the tests; no form from a real LiveCycle author has been tried.

## §2 Full PDF content editing
| Bullet | Status | Evidence / gap |
| --- | --- | --- |
| Select, edit, replace, delete existing text; rotated text; Unicode text; mixed styles; paragraph split/merge | Linux-tested | `edit-text*.test.ts`, `text-edit-*.test.ts`, `text-selection.test.ts`; limits and refusals in `PHASE-2-EDITING.md` (complex encodings, small capitals, tagged text). **Merged2.pdf paragraph editing and unusual highlighting are unverified on Windows.** |
| Colour, bold, italic | Linux-tested | `format-block`, `text-format.test.ts` |
| Font family and font size changes, underline, character spacing, line spacing, alignment control | **Partially / Not found** | Alignment is detected and kept when reflowing; there is no control to change typeface, size, underline, character or line spacing of existing text (`format-block` has colour/bold/italic only) |
| Search and replace | Linux-tested | `replace-text`, `replace-text.test.ts`, regex search |
| Adding new text; moving/resizing text objects | Linux-tested (add), **Not found** (moving/resizing an existing text object) | `add-text.test.ts` |
| Selecting, replacing, moving, resizing, deleting images; moving/resizing/deleting vector paths | Linux-tested | `object` op, `edit-objects.test.ts`, `object-edit-ui.test.ts` |
| Inserting a **new** image | **Linux-tested (2026-12-18)** | `add-image` op and `Add picture…` dialog: PNG (with transparency) or JPEG, position/size as displayed, rotation, opacity, over/under the page content; placement verified by drawing pages with poppler on 0/90/180/270° pages (`edit-images.test.ts`, `pictures-ui.test.ts`). Pictures are added as page content, not annotations. |
| Cropping or rotating an **existing** image | **Not found** | `object` actions are place/delete/replace-image only (a new picture can be rotated when it is added) |
| Adding and editing vector shapes in page content | Partial | Shapes exist as annotations (rectangle, ellipse, line, arrow, callout); not as page content |
| Editing hyperlinks | **Linux-tested (2026-12-18)** | `links` op and `Links…` dialog: web/mail/phone addresses (http, https, mailto, tel, ftp, sftp only — never `javascript:` or `file:`) and page links; create, change, remove per page; links that do something else (other file, launch, script) are listed and never touched (`edit-links.test.ts`, `links-ui.test.ts`, read back with pdf.js). Links are placed by typing a rectangle, not by drawing on the page; **links are not yet created from selected text**. Named destinations are not editable. |
| Preserve surrounding content, undo/redo, save into real content | Linux-tested | session tests, `visual-stability.test.ts` |
| No white-rectangle "editing" | Respected | edits rewrite content streams; redaction removes content |

## §3 Page management
Linux-tested: insert, delete, duplicate, replace, extract, reorder (drag), merge, split, rotate, crop, resize, orientation, insert blank, copy between documents, headers/footers, page numbers, Bates, watermarks (`page-editing.test.ts`, `page-setup.test.ts`, `batch.test.ts`, `stamps-ui.test.ts`), bookmarks (`edit-bookmarks.test.ts`, `bookmarks-ui.test.ts`; intermittent timeout under load, hypothesis in "Known intermittent test" below).
New (2026-12-18, Linux-tested): **custom page labels** (decimal, roman, letters, prefix, restart; `Page labels…`; checked against pdf.js; `edit-page-labels.test.ts`, `page-labels-ui.test.ts`), **backgrounds** (colour and/or picture under the content, cover/contain/stretch, any page rotation; `Background…`; a page that paints its whole area hides it, and the dialog says so), **internal and external links** (see §2). Gaps: **named destinations** (preserved and repaired, not editable); the viewer's page box and thumbnails do not yet show page labels.

## §4 Annotations and review
Linux-tested: highlight, underline, strikeout, squiggly, notes, text boxes, callouts, ink, lines, arrows, rectangles, ellipses, custom stamps, colour/opacity, edit, delete, flatten, comment list, XFDF import/export (`annotations.test.ts`, `stamps-callouts.test.ts`, `xfdf-comments.test.ts`, `comments-xfdf-ui.test.ts`, `stamp-ui.test.ts`). **PDF comparison and text/visual difference detection: new, Linux-tested** (`compare.test.ts`, `compare-ui.test.ts`). Gap: comparison does not yet compare annotations, form fields, bookmarks, metadata or attachments.

## §5 Watermarks — Linux-tested
Text, image, transparent, rotated; detection, bounding boxes, manual (click) selection, single page and document-wide removal, nested form watermarks, font-residue refusal, flattened (baked-in) watermarks refused explicitly (`watermark*.test.ts`, `watermark-pick-ui.test.ts`, `watermark-removal-ui.test.ts`). Gaps: batch watermark removal through the Batch dialog is not wired (searched `BatchDialog`/`batch.ts`); a before/after preview exists only as the page view with undo, not as a side-by-side preview (the new Compare view could serve; not connected).

## §6 Redaction — Linux-tested (four adversarial sets, corpus, font-program scrubbing, OCR re-check)
Text, image, area, search-based redaction, hidden-data inspection, metadata sanitization, secure export (`redact*.test.ts`, `redaction*.test.ts`, `redact-font-ui.test.ts`, `sanitize-find.test.ts`). Recovery by text extraction, copy, search, image extraction, hidden objects and subsequent OCR is tested (`ocr.test.ts` covers "a redacted scan cannot give the word back"). Limits stay documented (font residue refusal, signed documents, flattened content). Gap: batch redaction through Batch is not found.

## §7 Forms — Linux-tested
Fill, create, properties, text/multiline/checkbox/radio/dropdown/list/signature fields, required/read-only/default, formatting, validation, calculation, tab order, import/export (FDF/XFDF-style data), flatten (`forms*.test.ts`, `forms-*-ui.test.ts`). **XFA:** detected and reported (`hasXfa`), never rendered or executed; compatibility is "not supported", documented in PHASE-2-EDITING.md. **Scripts:** never executed (pdf.js `enableXfa:false`; JavaScript actions can be removed by sanitize); no isolation layer exists because there is no execution. "Form appearance customization" is limited to the property dialog.

## §8 OCR — Linux-tested (checkpoint c25c844)
All listed bullets are implemented except those listed here. Not found: image-to-text for a *picture file* outside a PDF (the Convert dialog turns pictures into PDF, and then Recognize text can be run); OCR "preview" is the per-page result report and confidence, not an image preview. Windows: Tesseract detection paths and process-tree kill untested; Tesseract/tessdata packaging undecided (see LICENSE-INVENTORY.md).

## §9 Conversion — Linux-tested first part (checkpoint c330744)
Export: DOCX, XLSX, PPTX, TXT, PNG, JPEG implemented. **Not found:** HTML, CSV, ODF export, TIFF/WebP/GIF/BMP export, legacy DOC/XLS/PPT export, "quality settings" for JPEG. Import: PNG, JPEG, plain text natively; GIF/BMP/WebP via the browser decoder; DOCX/DOC/XLSX/XLS/PPTX/PPT/ODF/RTF/HTML via a locally installed LibreOffice. **Not found:** TIFF import, CSV import (goes through LibreOffice if installed; not tested). Limits (reflowable approximation, heuristic tables, no vector graphics/forms/annotations) are in RESUME.md. Not verified in Microsoft Office or on Windows.

## §10 Compression — Linux-tested
Lossless optimization, image recompression/downsampling, presets, resolution settings, size comparison, text preserved, safe fallback, batch (`optimize.test.ts`, `optimize-ui.test.ts`, `batch.test.ts`). Open: CMYK compression follow-up.

## §11 Security and signatures — Linux-tested; Windows interoperability unverified
Passwords, encryption (RC4/AES, public-key), permissions, metadata sanitization, secure export, integrity inspection, signing (P12/PFX), signature fields, visible signatures, chain validation, multiple/incremental signatures, trust management, verification, timestamps, DocMDP, LTV/DSS distinctions (`encryption*.test.ts`, `public-key-encryption.test.ts`, `signature-*.test.ts`, `ltv-dss.test.ts`, UI tests). **Unverified:** certificate-encryption interoperability with Acrobat/other readers; PAdES conformance is *not* claimed (no independent PAdES validator available). Warn-before-invalidating-signature edits exist (`signature-ui.test.ts`).

## §12 Accessibility — Linux-tested; no formal conformance claimed
Inspection, tagging (headings, paragraphs, lists, tables, figures with alt text, links, forms), language, reading-order inspection and fixes, reports, PDF/UA *assessment* (`accessibility*.test.ts`, UI tests). No veraPDF/PAC available here, so **no PDF/UA conformance is claimed**. Gaps: keyboard navigation and screen-reader behaviour of the application itself have not been audited with a real screen reader; reading-order **editing** is limited to the fixes offered.

## §13 Archival and print production — Linux-tested inspection; no conformance claims
Preflight (fonts, boxes/bleed, colour, output intents, transparency, resolution), marks, bleed, boxes editing, ICC/CMYK conversion, transparency flattening, PDF/A inspection and preparation. **PDF/A validation and PDF/X creation/validation: not available** (no independent validator installed; PDF/A output is labelled "prepared, not validated"). No PDF/X support beyond inspection.

## §14 Advanced capabilities
| Bullet | Status |
| --- | --- |
| Advanced bookmarks; Bates numbering; custom stamps; attachments (embedded files, extraction); measurement (distance/area/perimeter/calibration); sanitization; hidden-content inspection; batch automation with Bates | Linux-tested |
| Search across multiple PDFs; regular-expression search | Linux-tested (`search.test.ts`, `search-ui.test.ts`) |
| **Filtered search** (by file, page range, date, metadata, annotation type) | **Linux-tested (2026-12-18)** — `search-filters.test.ts`, `search-filters-ui.test.ts`; documents left out by a filter say why and are never reported as "no match". Annotation filter uses the annotations the editor can list. |
| **Local document indexing** (persistent index for fast multi-PDF search) | **Not found** |
| **PDF portfolio support** (`/Collection`) | **Linux-tested for reading (2026-12-18):** recognised, view/columns/first file/sort/per-file values shown in Attachments, files saved one by one or all (`portfolio.test.ts`, `portfolio-ui.test.ts`, fixtures by pikepdf). **Creating portfolios and opening a portfolio's files as tabs: not implemented.** |
| **PDF repair and recovery of damaged files on open** | **Linux-tested (2026-12-18):** `salvage.ts` rebuilds a file from the objects found in it (object streams expanded, latest copy of an object wins, stream lengths corrected, page tree rebuilt from page objects when catalog/tree are gone); the result opens as an unsaved repaired copy that can only be saved with Save As, with a notice saying what was recovered (`salvage.test.ts`, `repair-ui.test.ts`). **Not repaired:** encrypted files, files whose page objects were lost, damaged content streams (a damaged page can still render wrongly). References to removed pages after edits are repaired separately (`repair.ts`). |
| Custom processing workflows; **local processing queues** | **Partial:** `Batch…` runs one workflow over many files with progress/cancel; **workflows can now be saved by name, kept across restarts, applied, replaced and deleted** (`batch-saved-ui.test.ts`, `saved-workflows.test.ts`; only the existing workflows — Bates and the simple ones — not user-built step lists). **Queues and scheduling are not implemented.** |
| Comparison (§4/§14) | Linux-tested (new) |

## §15 Desktop UI — foundations now present (2026-12-15); details in FEATURE-MATRIX.md
Linux-tested (not Windows, not Electron): light/dark/system themes (live), high contrast (on/off/system), custom accent colour with legibility checks, interface scale 75–200% (clipping, dialogs, toolbars, pointer coordinates), resizable and keyboard-operable side panel with persisted widths, recent documents, optional session restore, Locate for moved files, autosave of unsaved work into separate recovery data, crash recovery (real SIGKILL of a separate process; window ended with no cleanup), recovery dialog, Save-As-only rule for recovered work whose original changed or is gone, safe cleanup, no recovery copies for password-protected documents, validated and atomic preferences with damaged-file handling, visible focus indicators on 60 consecutive Tab stops (light and dark), focus-trapping dialogs.
Fixed on the way: Save of an open file that was moved, renamed or deleted used to recreate it silently at the old place (now a conflict the reader decides, `file-committer.ts`).
Still not found: right contextual properties sidebar; a keyboard-shortcut map or customization; screen-reader testing; an accessible-tooltip audit. Windows High Contrast themes are untested. **`src/main/main.ts` (user-data folder, close prompt with "keep a recoverable copy") is Electron-only wiring that has never been compiled or run in the assistant's environment.**

## §16 Architecture
Present: main/preload/renderer separation with validated IPC and `isTrustedSender`, CSP and navigation lockdown, workers for edit/render, cancellation, timeouts, process-tree kill for Tesseract/LibreOffice, reliable file commit helper (`pw-replace.exe`: source written, **never compiled or run on Windows by the assistant**). Worker-pool cancellation, timeouts and crash recovery are tested (`workers.test.ts`). Gaps: no memory-leak tests; comparison reading and pixel diff run on the renderer thread (yielding between pages, cancellable) rather than in a worker, so a 1000-page comparison keeps the window busy between yields.

## §17 Testing — what exists and what is missing
1400 automated tests (Linux): engine, unit, browser UI. **Missing:** real Electron tests on Windows (harness exists in `tests/electron`, owner-run), memory-leak tests, a documented large-file performance budget beyond the 300-page cases, screen-reader testing, a corpus of third-party real-world documents beyond the fixtures in `tests/support` (redaction has a corpus), per-feature status table (this document is the first).

## Bookmarks rename/Undo intermittent failure (cause found and fixed 2026-12-15)
`tests/browser/bookmarks-ui.test.ts` failed once in a full-suite run (1399/1400). The failure state was the renamed bookmark shown again after the first Undo, with Undo enabled and the document dirty. Analysis of `BookmarksPanel` and the document controller showed the edit queue was not at fault (rename and Undo are queued in click order). The panel shows a guessed outline immediately (`setDraft(next)`) and re-reads the document only when the document key changes. When a rename was applied and then undone between two renders, the key went back to a value the panel had already read, so it never re-read and kept showing the guess. **Fix:** the panel now re-reads the document bytes whenever a commit settles, whatever the outcome (`BookmarksPanel.commit`). No timeout was changed and no assertion weakened. The race could not be reproduced on demand (the test passed 4/4 in parallel under load before and 3/3 after), so the fix rests on the analysis above plus the full-suite result, not on a failing-then-passing reproduction.

## Unsupported PDF structures (known, reported rather than corrupted)
XFA forms (not rendered or executed); text in Type 3 fonts and some complex encodings (read-only); text tagged with replacement text/ActualText (locked); invisible/clipping text modes (listed as non-editable); text inside form XObjects (listed, not edited); baked-in (flattened) watermarks (refused); signed documents (edits warn and invalidate signatures); 3D, multimedia and rich-media annotations (shown by pdf.js where it can, never edited); portfolios (read, not created); linearization (not preserved on save).

## Unverified Windows behaviour (open until the Windows session reports)
Merged2.pdf paragraph editing; unusual text highlighting; **link, picture, page-label, background, portfolio, repair, filtered-search and saved-workflow features (added 2026-12-18, Linux only)**; certificate-encryption interoperability; 6 Windows browser non-passes and 85 tool-blocked engine tests from the earlier Windows run; `bookmarks-ui` intermittent timeout; `pw-replace.exe` build and overwrite-save; **everything added since: OCR (Tesseract detection, process kill, packaging), conversion (LibreOffice detection, `taskkill /T`, temp paths), comparison (dialog, report saving), batch/Bates, attachments, measurement, search**. The Windows session also needs the test prerequisites listed by `scripts/check-test-tools.ts` (sharp, tesseract, soffice, poppler, Python libraries); without them the new tests skip or cannot load.

## Priorities (essential first; no duplication of existing features)
1. ~~§15 foundations~~ (done, Linux-tested, 2026-12-15). Remaining §15: right contextual sidebar, shortcut map, screen-reader audit, Windows/Electron verification.
2. ~~hyperlinks, custom page labels, page backgrounds~~ (done, Linux-tested, 2026-12-18). Named destinations done 2026-12-20 (`destinations.ts`, `DestinationsDialog.tsx`, Linux-tested). Remaining: links from selected text or drawn on the page; labels shown in the viewer.
3. **§14 gaps:** a local index (opt-in, on disk, deletable), creating portfolios, a queue for Batch (filtered search, portfolio reading, repair on open and saved workflows are done).
4. **§2 content:** (crop/rotate of an existing picture done 2026-12-20: `object-edit.ts` actions `crop`/`rotate`, `CropPictureDialog.tsx`, bar buttons in Edit objects; the crop is a clip, the picture data stays — a destructive crop is not implemented), text size/typeface/line and character spacing done 2026-12-20 (whole paragraph; standard families only), underline still open (inserting images is done).
5. **§9:** HTML/CSV/ODF export, TIFF import/export, legacy Office export via LibreOffice (optional).
6. **§13:** independent validators (veraPDF, a PDF/UA checker) are required before any PDF/A, PDF/X or PDF/UA claim; none is installed.
7. **Licensing:** the release audit stays open (`docs/LICENSE-INVENTORY.md`): `sharp` is now declared (test-only, never ships); Tesseract/LibreOffice distribution and a LICENSE file for Paperwright itself are undecided; Electron's own bundled licences must be collected when the installer is built.
