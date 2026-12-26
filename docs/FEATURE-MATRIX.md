# Feature Matrix

Rewritten 2026-12-15 from the code and the tests (not from memory of what was planned). Source of truth for scope:
[MASTER-VISION.md](MASTER-VISION.md) §2–§17 (unchanged). The per-bullet evidence, with file names, is in
[MASTER-VISION-AUDIT.md](MASTER-VISION-AUDIT.md); this table is the summary and must be updated whenever the audit is.

## How to read the status columns

| Word | Meaning |
| --- | --- |
| **Implemented** | The code exists and is reachable from the interface (or the engine API). |
| **Linux-tested** | Automated tests passed in the Linux development environment, with independent tools (poppler, qpdf, pikepdf, pypdf, LibreOffice, Tesseract, pdftk, PDFBox) as the check where a result is a file. Engine tests, real-handler UI tests in headless Chromium, or both, as named in the audit. |
| **Windows-tested** | Run on Windows by the separate Windows session or the owner. Only the Phase 1 viewer rows below, and the items the Windows session reported, are in this class. **Nothing is marked Windows-tested from Linux evidence.** |
| **Production-ready** | Not claimed for any row. Reaching it needs Windows acceptance, real-world documents, and (for conformance features) an independent validator. |

"—" in the Windows column means **not verified on Windows**. Anything added after the Windows session's last report
(OCR, conversion, comparison, batch/Bates, attachments, measurement, search, and all of Section 15 below) is in that group.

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

## Sections 2–16 (summary of the audit)

**Newer than this table (2026-12-27):** many gaps named here are closed; see "Update 2026-12-27" at the top of `docs/MASTER-VISION-AUDIT.md`, which wins where they differ.

| § | Area | Implemented | Linux-tested | Windows | Main gaps (all still open) |
| --- | --- | --- | --- | --- | --- |
| 2 | Content editing | Text (select/edit/replace/delete, rotated, Unicode, mixed styles, split/merge), colour/bold/italic, search and replace, adding text, object select/replace/move/resize/delete (images, paths), undo/redo, **hyperlink editing (web/mail/phone and page links, by typed rectangle), inserting a new picture (rotation, opacity, over/under)** | Yes | Merged2.pdf paragraph editing and unusual highlighting unverified; hyperlinks and pictures added 2026-12-18 are not Windows-tested | **Links from selected text or drawn on the page; a destructive picture crop (the current crop only hides; picture crop and rotate of existing pictures are done, Linux-tested); underline of existing text; (typeface among Helvetica/Times/Courier, size, line spacing and character spacing of a paragraph are done, Linux-tested; size and spacing apply to a whole paragraph only; no other typefaces); moving/resizing an existing text object**; shapes as page content |
| 3 | Page management | Insert, delete, duplicate, replace, extract, reorder, merge, split, rotate, crop, resize, blank pages, copy between documents, headers/footers, page numbers, Bates, watermark add, bookmarks (full editing), **custom page labels, page backgrounds (colour/picture)** | Yes (bookmarks UI test race fixed 2026-12-15, see audit) | Partly reported earlier; `pw-replace.exe` never compiled on Windows; labels and backgrounds not Windows-tested | **Named destinations: editable (dialog `Destinations…`), Linux-tested, not Windows-tested; other fit modes are rewritten as /Fit when an entry is edited; the toolbar shows the current page's label, and the thumbnails show each page's label** |
| 4 | Annotations and review | Markup, notes, text boxes, callouts, ink, lines, shapes, stamps, flatten, comment list, XFDF import/export, **comparison** | Yes | — | Comparison does not cover annotations, form fields, bookmarks, metadata, attachments |
| 5 | Watermarks | Text/image, detection, click selection, removal (page/document, nested), refusals | Yes | Reported earlier for direct selection | Batch removal not wired |
| 6 | Redaction | Text, image, area, search; hidden-data inspection; metadata sanitize; secure export; font-residue refusal | Yes (four adversarial sets) | — | Batch redaction not wired; **redaction is never claimed secure while residual information could remain** (limits in PHASE-2-EDITING.md) |
| 7 | Forms | Fill, create, properties, validation, calculation, tab order, import/export, flatten | Yes | — | XFA is never run: ordinary fields beside it work, forms that exist only as XFA do not; scripts never executed |
| 8 | OCR | Local Tesseract, orientation, preprocessing, invisible text layer, batch | Yes | — (detection paths, process kill, packaging) | Engine must be bundled or installed; no PDF/A claim |
| 9 | Conversion | DOCX, XLSX, PPTX, TXT, PNG, JPEG out; pictures/text in; Office/ODF/RTF/HTML in via local LibreOffice | Yes | — | HTML/CSV/ODF/TIFF/legacy Office export; TIFF import; not verified in Microsoft Office |
| 10 | Compression | Lossless optimize, recompress/downsample, presets, batch | Yes | — | CMYK follow-up |
| 11 | Security and signatures | Passwords, RC4/AES, public-key encryption, permissions, signing, verification, trust, timestamps, DocMDP, LTV/DSS inspection | Yes | **Certificate-encryption interoperability unverified** | No PAdES conformance claim |
| 12 | Accessibility | Inspection, tagging, language, reading-order fixes, reports, PDF/UA assessment | Yes | — | No PDF/UA conformance claim; the application itself has not been tested with a screen reader |
| 13 | Archival / print | Preflight, marks, bleed, boxes, ICC/CMYK conversion, transparency flattening, PDF/A inspection and preparation | Yes | — | **No PDF/A, PDF/X or PDF/UA conformance claim** (no independent validator installed) |
| 14 | Advanced | Bookmarks, Bates, stamps, attachments, measurement, sanitize, hidden-content inspection, batch, multi-PDF and regex search, comparison, **filtered search, PDF portfolios (read), repair of damaged files on open, saved batch workflows** | Yes | Not Windows-tested | **Local index; creating portfolios; queues and scheduling; user-built workflows** |
| 15 | Desktop experience | **See the next table** | Yes (Linux, headless Chromium + real Node stores + real process kill) | **—, main-process wiring never compiled or run in Electron** | Right contextual sidebar; shortcut map; screen-reader audit |
| 16 | Architecture | Process separation, validated IPC, CSP and navigation lockdown, workers, cancellation, tool process-tree kill | Yes | Electron security config reported earlier | No memory-leak tests; comparison runs on the renderer thread (yields between pages) |
| 17 | Testing | About 1,533 automated tests | — | Windows harness exists (`tests/electron`), owner-run | Memory-leak tests, large-file performance budget, third-party real-world corpus, screen-reader testing |

## §15 Desktop experience in detail (checkpoint 2026-12-15)

Evidence: `tests/unit/recovery-store.test.ts`, `tests/unit/recovery-kill.test.ts` (real SIGKILL of a separate process),
`tests/unit/userdata-ipc.test.ts`, `tests/unit/appearance-autosave.test.ts`, `tests/browser/desktop-experience.test.ts`,
`tests/unit/save-pipeline.test.ts` (moved-file save). Windows: none.

| Requirement | Status | How it works / limits |
| --- | --- | --- |
| Autosave of unsaved sessions into separate recovery data | Implemented, Linux-tested | Copy of the edited document written to the application's own folder (not next to the file) at most N seconds (default 30; 5–300 or off) after the first unsaved change. Never writes over the original. Atomic: each version goes to a new file, one rename of the small description file commits it. Owner-only permissions where the platform supports it |
| Crash recovery, including forced termination | Implemented, Linux-tested | Test kills a writer process with SIGKILL at ten different moments, then a new process finds exactly one complete, checksum-verified copy and an untouched original. (This test found and fixed a real bug in the first design, where the data and description files could disagree.) The window-level test ends the page with no cleanup and recovers in a new window. **Real Electron process termination has not been run** |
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
| Right contextual properties sidebar | Not started | |
| Keyboard shortcut map / customization | Not started | |
