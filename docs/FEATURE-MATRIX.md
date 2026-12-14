# Feature Matrix

> **2026-12-14: the status column below is out of date (it still says "Not started" for areas that now exist). `docs/MASTER-VISION-AUDIT.md` is the current per-bullet audit and supersedes it until this table is rewritten.**

Source of truth for scope: [MASTER-VISION.md](MASTER-VISION.md) §2–§14. Every
requirement from the specification is listed by section. Statuses (§17):
**Verified**, **Implemented but unverified**, **Partially implemented**,
**Unsupported**, **Blocked**, plus **Not started**.

Columns for each implemented feature: Engine = automated engine tests, UI =
automated UI tests, Real doc = tested on real-world documents (none yet),
Platform = where it was verified. **Windows** below means the owner-reported
automated run on `e483242` (full suite 206/206 and real Electron 13/13), **not**
the 8 mandatory manual Windows gates passed (owner-reported); six manual checks remain open.

## Phase 1 — Viewer (implemented; automated verification complete, manual acceptance open)

| Feature | Status | Engine | UI | Real doc | Platform | Limitations |
| --- | --- | --- | --- | --- | --- | --- |
| Open local PDF (bytes) | Verified | Pass | Pass | No | Linux, Windows (automated) | Encrypted PDFs rejected |
| Open via native dialog | Verified | Logic tested | Real Electron IPC with the dialog stubbed | No | Windows (automated; real dialog manual, owner-reported) | |
| Page rendering | Verified | Pass | Pass | No | Linux, Windows (automated) | Generated fixtures only |
| Page navigation (next/prev/number box/scroll) | Verified | Layout unit tests | Pass | No | Linux, Windows (automated) | |
| Thumbnails | Verified | — | Pass | No | Linux, Windows (automated) | |
| Zoom in/out, limits (10%–800%) | Verified | Pass | Pass | No | Linux, Windows (automated) | |
| Fit width / fit page | Verified | Pass | Pass | No | Linux | |
| View rotation | Verified | Pass | Pass | No | Linux | View only; not saved to file |
| Text selection | Verified | Pass | Pass | No | Linux | |
| Text copying | Verified | — | Pass (headless Chromium) | No | Linux; Windows manual (owner-reported) | |
| Document information | Verified | Pass | Pass | No | Linux | |
| Multiple tabs | Verified | Pass | Pass | No | Linux, Windows (automated) | |
| Drag-and-drop opening | Verified | — | Pass (synthetic events) | No | Linux; Windows manual real drag (owner-reported) | |
| Basic error handling | Verified | Pass | Pass | No | Linux, Windows (automated) | Password entry unsupported (reported, not prompted) |
| Keyboard shortcuts for zoom | Verified | — | Pass | No | Linux | |
| High-DPI rendering | Verified | — | Pass | No | Linux | |
| Background worker pool | Verified | Pass | — | — | Linux, Windows (automated) | Only an inspect/extract-text task exists |

## §2 Full PDF content editing — Not started
Text selection for *viewing* exists (above); editing, replacing, deleting text,
fonts, images, shapes, links, saving changes: all **Not started**.

## §3 Page management — Partially implemented (local batch, not yet committed; Linux only)
Details, limitations and evidence: [PHASE-2-EDITING.md](PHASE-2-EDITING.md).

| Feature | Status | Engine | UI | Platform | Limitations |
| --- | --- | --- | --- | --- | --- |
| Rotate pages and save | Implemented, tested | Pass | Pass (Chromium) | Linux (assistant) | Unsigned, unencrypted files only; full rewrite |
| Delete / reorder / move / duplicate | Implemented, tested | Pass | Pass (incl. drag-and-drop) | Linux | Tags removed on delete; form fields not duplicated |
| Insert blank / insert from file | Implemented, tested | Pass | Pass | Linux | Bookmarks of the inserted file not carried over |
| Extract, merge, split | Implemented, tested | Pass | Pass | Linux | Bookmarks of merged-in files not carried over |
| Undo / redo, unsaved indicator, close prompt | Implemented, tested | Pass | Pass | Linux | Snapshot history; no autosave |
| Save / Save As | Implemented, tested with a simulated helper on Linux | Pass | Pass (real handlers, real files) | Linux | Conflict detection and optional `.bak` backup included. **Windows overwrite needs `pw-replace.exe`: source, build and packaging scripts are written, but the helper was never compiled by the assistant and nothing has run on Windows or in real Electron.** Without the helper, overwrite is refused and Save As works |
| Crop, resize, replace page, headers/footers, numbering, labels, backgrounds, bookmark editing | Not started | | | | |

(Viewing-only rotation remains separate and does not modify files.)

## §4 Annotations and review — Not started
Highlight, underline, strikethrough, squiggly, notes, text boxes, callouts,
drawing, lines/arrows, shapes, stamps, flattening, comment lists, import/export,
comparison: all **Not started**.

## §5 Watermark detection and removal — Implemented, Linux-tested (direct selection by click is the default; automatic search optional). Windows Electron verification pending; see PHASE-2-EDITING.md

## §6 Permanent redaction — Not started

## §7 PDF forms — Not started
Form widgets are not specially handled; pdf.js's default annotation rendering
applies. XFA is disabled by design (security) and its compatibility level has
not been investigated.

## §8 Offline OCR and scan processing — Implemented, Linux-tested; Windows not verified
Done (Linux): local Tesseract run as a separate process (no network); language
list from installed data, several languages at once; page rendering without
annotations; orientation detection (turned/upside-down/mixed-orientation pages)
and a try-all-turns fallback; deskew, contrast, background evening, edge
clearing, optional denoise/despeckle on a *copy* only; word confidence limit and
page assessment (blank / unreliable pages and photographs get no text); invisible
text layer (render mode 3, Identity-H font with ToUnicode, any script) placed
over each word with CropBox and /Rotate handled; replace and remove the layer;
tagged documents (artifact marking and a stated limitation); permission check;
batch OCR with progress and cancel; undo/redo/save/reopen; redaction removes the
hidden words and OCR of a redacted page cannot bring them back.
Not done / limits: engine must be installed or bundled by the Windows packaging
step; text font is not embedded (no PDF/A claim); OCR text is not added to the tag
tree; no in-place correction of recognized words, no handwriting, no table/column
reconstruction beyond what the engine returns; small tilts (<4°) are written
level; no Windows run.

## §9 Conversion — Implemented (first checkpoint), Linux-tested; Windows not verified
PDF to Word (.docx), Excel (.xlsx), PowerPoint (.pptx), plain text and PNG/JPEG
pictures, done by Paperwright itself from the same page reader the text editor
uses; pictures, plain text to PDF done natively; Word/Excel/PowerPoint/OpenDocument/
RTF/HTML to PDF through a locally installed LibreOffice (private profile, macros
and linked-content updates off, no network, cancel kills the whole process tree).
Not done / limits: output is a reflowable approximation (see RESUME.md), not
verified in Microsoft Office; tables are found by text alignment only; scanned
pages produce no text until OCR; vector graphics, form fields, annotations,
bookmarks and page backgrounds are not carried to Office files; text outside
Western European letters in plain-text-to-PDF needs LibreOffice; PDF to HTML/
Markdown/CSV/RTF/ODF not done; no TIFF; no Windows run.

## §10 Compression and optimization — Not started

## §11 Security and digital signatures — Not started
Encrypted PDFs are detected and reported as unsupported (tests with qpdf-generated files pass on Windows, owner-reported). No password prompt,
no encryption, no signing, no verification.

## §12 Accessibility — Partially started (viewer only)
Basic labels exist on viewer controls. No tagged-PDF support, reading-order
tools, PDF/UA assessment or screen-reader testing. No accessibility claim is
made.

## §13 Archival and print production — Not started

## §14 Advanced professional capabilities — Comparison implemented, Linux-tested; the rest see the audit in RESUME.md
**Document comparison** (`src/engine/compare`, toolbar "Compare…"), Linux-tested, Windows not verified:
- Words: added, removed, changed and moved passages (Myers diff per page pair; moved = identical passage removed in one place and added in another, 6+ words), options to ignore case and punctuation; NFKC folding (ligatures, soft hyphens).
- Typography and position of unchanged words: typeface, size, bold/italic, position (with a tolerance; a whole-page shift is one finding; text pushed along by an edit is not reported separately). Colours are compared only visually.
- Pictures (same data / moved / resized / replaced / added / removed, by hash of the stored data) and drawn shapes (matched by box; moved, added, removed). Shape and text *colours* and picture *content* are not read from the file; the visual view covers them.
- Pages: paired by content (word triples, picture hashes, and a 16 × 16 look-alike picture for pages without text), so inserted, removed and reordered pages are found; or by page number. Different page counts and sizes are handled.
- Visual comparison: both pages drawn at the same resolution, pixels compared with a colour tolerance and a one-pixel edge tolerance (anti-aliasing, sub-pixel shifts and resampling are ignored; verified with sub-point shifts); stray pixels are listed as specks, not changes. Kept apart from the structural list and labelled as pictures only.
- Scanned pages: the recognized-text layer is compared and marked "recognized text" (typography/position of it are not compared); a page without text says it cannot be compared by words.
- Security: a document whose permissions do not allow copying is compared by pictures only; no words, structure or report are produced.
- Viewing: side by side with marks on both pages, overlay of differences (red/green), scroll-together, zoom, next/previous difference and page, change list with filter, page map.
- Report: PDF (Latin text; other scripts shown as "?" and counted), self-contained HTML (no scripts, all scripts of the world), JSON. Contains summary, page map, every difference, pictures of up to 40 changed pages.
- Limits: multi-column pages are read paragraph by paragraph from the text reader (columns of scans are read by lines); text in form objects is not compared; a stored picture re-encoded identically is reported as replaced; tables are not compared cell by cell; annotations, form fields, bookmarks, metadata and attachments are not compared yet; both documents must be open as tabs.
Other §14 items (filtered search, local indexing, portfolio support, repair/recovery review, saved workflows/queues): see RESUME.md audit.

## §15 Desktop UI — Partially implemented
Present: top toolbar, tabs, thumbnail sidebar, document info panel, central
viewer, drag and drop, dark theme. Missing: light/system themes, custom accents,
right contextual sidebar, resizable/collapsible panels (thumbnails can be hidden
only), recent documents, search, bookmarks panel, autosave/recovery, UI
scaling, high-contrast mode.

## §16 Architecture — Partially implemented
Present: main/preload/renderer separation, PDF engine, rendering engine, file
handling, worker pool with timeout, cancellation and crash recovery, secure
Electron configuration (verified by real-Electron tests on Windows, owner-reported). Missing: process-tree cleanup,
memory management beyond page release, settings and recovery system, and
dedicated OCR/conversion/security/form engines.
