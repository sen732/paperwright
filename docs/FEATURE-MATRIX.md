# Feature Matrix

Rewritten 2026-12-15 from the code and the tests; sections 2–17 brought up to date on 2026-12-27. Source of truth for scope:
[MASTER-VISION.md](MASTER-VISION.md) §2–§17 (unchanged). The per-bullet evidence, with file names, is in
[MASTER-VISION-AUDIT.md](MASTER-VISION-AUDIT.md); this table is the summary and must be updated whenever the audit is.

## How to read the status columns

| Word | Meaning |
| --- | --- |
| **Implemented** | The code exists and is reachable from the interface (or the engine API). |
| **Linux-tested** | Automated tests passed in the Linux development environment, with independent tools (poppler, qpdf, pikepdf, pypdf, LibreOffice, Tesseract, pdftk, PDFBox) as the check where a result is a file. Engine tests, real-handler UI tests in headless Chromium, or both, as named in the audit. |
| **Real program on Windows** | Driven in the real Electron window on Windows 10 by an automated test, or during the installer check (printing to PDF). **Nothing is listed there from Linux or Chromium evidence.** |
| **Production-ready** | Not claimed for any row. Reaching it needs Windows acceptance, real-world documents, and (for conformance features) an independent validator. |

Windows 11 has not been tested.

## Phase 1 — Viewer (state 2026-11-30; some manual checks are still open)

| Feature | Status | Engine | UI | Real doc | Platform | Limitations |
| --- | --- | --- | --- | --- | --- | --- |
| Open local PDF (bytes) | Verified | Pass | Pass | No | Linux, Windows (automated) | Password-protected PDFs ask for the password (added in Phase 2) |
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
| Basic error handling | Verified | Pass | Pass | No | Linux, Windows (automated) | |
| Keyboard shortcuts for zoom | Verified | — | Pass | No | Linux | |
| High-DPI rendering | Verified | — | Pass | No | Linux | |
| Background worker pool | Verified | Pass | — | — | Linux, Windows (automated) | |

## Sections 2–17 (summary of the audit, state 2026-12-27)

The whole headless suite (engine, interface in Chromium) passes on Linux and on Windows; see [STATUS.md](STATUS.md) for the numbers. The column
"Real program on Windows" names only what was driven in the real Electron window on Windows 10.

| § | Area | Built | Real program on Windows | Limits and gaps |
| --- | --- | --- | --- | --- |
| 2 | Content editing | Existing text: change, reflow, move, resize, align, delete, colour, bold, italic, underline, size, typeface (also those installed on the computer), line and character spacing; paragraph split and merge; add text; find and replace. Pictures: add, replace, move, resize, rotate, crop, delete. Shapes drawn into the page. Links, also from selected text. Undo and redo | Paragraph editing including the owner's `Merged2.pdf`, moving and resizing pictures, undo and redo, list of installed typefaces | Size and spacing apply to a whole paragraph. Cropping hides the picture data, it does not delete it. Arabic, Hebrew, Thai and Indic scripts are refused when a typeface has to be embedded. Text with replacement text (ActualText) is locked |
| 3 | Page management | Insert, delete, duplicate, replace, extract, reorder, drag to another document, merge, split, rotate, crop, resize, blank pages, headers and footers, page and Bates numbers, watermarks, backgrounds, page labels, bookmarks, named destinations | Rotate, delete, duplicate, insert, move, extract, merge, split, crop, resize, bookmarks | Tags of replaced pages are dropped |
| 4 | Annotations and review | Markup, notes, text boxes, callouts, ink, lines, shapes, stamps, flatten, comment list, XFDF import and export; comparison of text, pictures, comments, form fields, bookmarks, attached files and properties | Rectangle and note, comparison with reports | XFDF was not checked with another reader |
| 5 | Watermarks | Detection, removal by clicking or from a list, page or document, nested marks, in batch | Removal by clicking and from the list | Marks that are part of a scanned picture are refused |
| 6 | Redaction | Text, pictures, areas, search, hidden data, metadata, in batch | Redacting a word, checked in the file's bytes | **Never claimed secure while residual information could remain** (limits in PHASE-2-EDITING.md) |
| 7 | Forms | Fill, create, properties, validation, calculation, tab order, data import and export, flatten | Filling | Forms that exist only as XFA are not supported; scripts are never run |
| 8 | Text recognition | Local Tesseract, orientation, preprocessing, invisible text layer, check of the words before they are added, batch | English, German and French | Languages outside the package need their data files |
| 9 | Conversion | To DOCX, XLSX, PPTX, HTML, CSV, TXT, PNG, JPEG, TIFF; from pictures (also TIFF) and text; from Office, OpenDocument, RTF and HTML files with an installed LibreOffice | PDF to Word and PNG; picture, text and Word file to PDF | No OpenDocument or old Office export; not checked in Microsoft Office |
| 10 | Compression | Lossless clean-up, photos and scans at a chosen resolution and quality, presets, batch | – | JPEG 2000, JBIG2, CCITT, indexed and YCCK pictures are kept as they are |
| 11 | Security and signatures | Passwords (RC4, AES), certificate encryption, permissions, signing, verification, trust, timestamps, DocMDP, validation data | Password protection, invisible signature | Certificate encryption not checked in other readers; revocation is not looked up online; no PAdES claim |
| 12 | Accessibility | Inspection, tagging, language, alternative text, reading-order fixes, reports | Alternative text, field label, heading level and language by keyboard | No PDF/UA claim; the program was not tried with a screen reader |
| 13 | Archive and print | Printing with preview; preflight, marks, bleed, boxes, ICC and CMYK conversion, transparency flattening, PDF/A and PDF/X preparation | Print preview, printing to PDF, PDF/A preparation, CMYK and output intent | No physical printer tried; **no PDF/A or PDF/X claim** (no independent validator) |
| 14 | Advanced | Attachments, portfolios (make, change, end), measuring, search in many PDFs with filters and regular expressions, optional folder index, repair of damaged files, batch with several steps, saved workflows and a queue | Attachments, Bates batch, measuring, search in many files, folder index | No scheduling; the queue lives as long as the Batch window |
| 15 | Desktop experience | See the next table | Recovery after a killed program, recent files, themes, contrast, interface size, toolbar, keyboard file choice | No screen-reader test |
| 16 | Architecture | Separate processes, validated IPC, content-security policy, workers, cancellation | Security settings, no network requests | Comparison runs on the window's own thread |
| 17 | Testing | About 1,685 headless tests and 68 tests of the real program | – | More real-world documents; memory of the worker processes |

## §15 Desktop experience in detail (checkpoint 2026-12-15)

Evidence: `tests/unit/recovery-store.test.ts`, `tests/unit/recovery-kill.test.ts` (real SIGKILL of a separate process),
`tests/unit/userdata-ipc.test.ts`, `tests/unit/appearance-autosave.test.ts`, `tests/browser/desktop-experience.test.ts`,
`tests/unit/save-pipeline.test.ts` (moved-file save). In the real program on Windows: `desktop-windows`, `appearance-windows`, `toolbar-windows` and
`keyboard-files-windows` in `tests/electron`. The table was written on Linux on 2026-12-15; its last two rows are of 2026-12-27.

| Requirement | Status | How it works / limits |
| --- | --- | --- |
| Autosave of unsaved sessions into separate recovery data | Implemented, Linux-tested | Copy of the edited document written to the application's own folder (not next to the file) at most N seconds (default 30; 5–300 or off) after the first unsaved change. Never writes over the original. Atomic: each version goes to a new file, one rename of the small description file commits it. Owner-only permissions where the platform supports it |
| Crash recovery, including forced termination | Implemented, Linux-tested | Test kills a writer process with SIGKILL at ten different moments, then a new process finds exactly one complete, checksum-verified copy and an untouched original. (This test found and fixed a real bug in the first design, where the data and description files could disagree.) The window-level test ends the page with no cleanup and recovers in a new window. In the real program on Windows, a killed process was recovered after a restart (`desktop-windows`) |
| Recovery dialog at start | Implemented, Linux-tested | Lists documents with the state of the original (unchanged / changed / missing / never saved). Recover, Discard, Recover all, Discard all, Decide later |
| Recovered work and the original | Implemented, Linux-tested | Opened as an unsaved edit. Plain Save only if the original is exactly as it was; otherwise the document can only be saved with Save As, so another program's changes are never overwritten and a missing file is never silently recreated. Old copy is removed only after the recovered document has its own copy |
| Cleanup | Implemented, Linux-tested | Copy removed after a successful save, when changes are undone to the saved state, when the document is closed, on explicit discard, and when the reader chooses "Discard changes and close" at quit. "Close and keep a recoverable copy" keeps them. Damaged copies and leftovers of interrupted writes are removed |
| Encrypted documents | Implemented, Linux-tested (policy) | A document opened with a password, or set to be saved with one, is **never** copied to disk; the status line says so. Passwords are never sent to the recovery store (it receives bytes only). Recovery copies hold the edited document, so a completed redaction is in them as redacted, never as the original text. A copy is as sensitive as the original file: it sits in the application data folder unencrypted until saved, closed or discarded |
| Recent documents | Implemented, Linux-tested | Last 20, in the main process (the window sees names and handles, never folders); Recent… dialog and the start screen; Remove, Clear (files never touched) |
| Session restoration | Implemented, Linux-tested | Optional ("Open the documents that were open last time", off by default). The list follows what is open. Documents with pending recovery are restored by recovery, not twice |
| Missing, moved or renamed documents | Implemented, Linux-tested | Recent list shows "not found" with Locate…; restore skips gone files with a notice; **Save of an open document whose file was moved, renamed or deleted no longer recreates it silently**: it raises the conflict dialog (Save As, or Overwrite to recreate on purpose). Changed-on-disk detection existed before |
| Themes: light, dark, system | Implemented, Linux-tested | Follows the operating system live when set to system |
| High contrast | Implemented, Linux-tested | On/off/system (also follows "more contrast" and forced colours); full-strength text and borders, thicker outlines. Windows High Contrast themes themselves are untested |
| Custom accent colour | Implemented, Linux-tested | Colour picker; readable text colour chosen automatically; if the colour is too close to the background (under 3:1) focus outlines use the text colour and the dialog warns |
| Interface scaling 75%–200% | Implemented, Linux-tested | Applied as a browser zoom of the interface only (not the document). Tests: no horizontal overflow, dialogs inside the window, toolbars scroll instead of taking the page area, real mouse clicks, drags and double-click text selection land correctly at 75%, 100%, 150%, 200% in Chromium 158. Electron 45 uses a different Chromium build: re-check on Windows |
| Resizable / hideable panel | Implemented, Linux-tested | Drag or keyboard (arrows, Shift, Home, End, Enter = default); separate widths for thumbnails and for the wider panels; limited so the page area keeps 380 px; widths persist |
| Keyboard accessibility and focus | Implemented, Linux-tested (Tab order sample, focus ring present on 60 consecutive stops in dark and light; dialogs trap and restore focus) | Not a full audit; no screen-reader run |
| Preferences persistence | Implemented, Linux-tested | One validated JSON file, atomic and serialized; a damaged file is kept aside as `.corrupt` and defaults are used; out-of-range or wrong-typed values are replaced. Old `localStorage` settings (author, backup) are moved over once |
| Tools panel at the right, with search | Implemented, tested | Lists every tool |
| Keyboard shortcuts: list, change, remove, reset | Implemented, tested | F1 or Preferences. Drop-down tools (stamp, field kind, colour) are only in the toolbar |
