# Phase 2 — PDF Editing and Page Management: what exists

> **Development log.** Each part describes the state on the day it was written, mostly on Linux. Notes such as "not yet committed" or "not run on Windows"
> are historical; the current state is in [STATUS.md](STATUS.md). The limits and residual risks described here still apply unless a later part or
> [RESUME.md](RESUME.md) says otherwise.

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

- Bookmarks of inserted or merged documents **are copied** (see "Bookmarks on insert and merge"). They are appended after the destination's own top-level bookmarks, not placed next to the insertion point. A source outline that is cyclic, too deep or too large is refused for copying with a `bookmarks-not-copied` warning (the pages are still inserted); `/SE` structure links are dropped; items whose destination cannot be resolved are dropped with a `bookmarks-destinations-dropped` warning, keeping headings that still have children.
- Form fields are not duplicated by "Duplicate" (warning); fields travel with copied pages and are renamed on a name clash.
- Deleting pages **prunes** the tag tree (accessibility structure) to the remaining pages: elements, marked-content and object references, ParentTree entries, IDTree names and `/Ref` links of removed pages go; everything else stays. The tree is removed (with a `tags-removed` warning saying why) only when none of the remaining pages has tagged content or the tree is too exotic to reason about. Rotation, move and duplicate keep it unchanged.
- Page removal repairs a **fixed set of reference kinds** (see "Page-deletion root cause"). Any other structure that still references a removed page is refused by output validation, with the route named, never saved damaged. Not specially handled: structure destinations (`/SD`), Rendition/Movie actions that name annotations, OBJR entries for exotic objects, and a dead GoTo step followed by several `/Next` steps is only approximated.
- Article-thread repair assumes beads are reachable through the thread's `/F` → `/N` chain.
- A duplicated page continues the previous page's numbering run for page labels.
- Edits, analysis, extract, merge and split run in a Web Worker (see "Editing worker"). If the worker cannot start, work falls back to the interface thread (`WorkerEditRunner.startFailure` says why). Cancelling a running edit terminates the worker (the engine cannot be interrupted), so a fresh worker starts for the next job. Opening a file and rendering are not yet in this worker (pdf.js has its own).
- Whole-document snapshot undo (default 100 steps / 768 MiB, reported when trimmed); a full-rewrite save, not an incremental one.
- No crash-recovery of unsaved work (autosave) yet.
- Real existing-text editing is **not implemented** and is not approximated with overlays or annotations.

## Editing worker

`src/engine/edit/edit-runner.ts` defines `EditRunner` (analyze, apply, merge, split) and `runEditTask`, the single place a task description maps to an engine call. `createInlineRunner()` runs it on the calling thread (tests, fallback). `src/renderer/workers/edit.worker.ts` is the worker entry (bundled to `dist/renderer/edit.worker.js`; the CSP's `worker-src 'self'` allows it), and `worker-edit-runner.ts` is the client:

- jobs run **one at a time in submission order**; the worker keeps no document state;
- input bytes are copied to the worker (the session keeps its own), result bytes are **transferred** back;
- **progress** (`{label, fraction}`) is reported from `applyOperation`; a throwing listener never fails a job;
- **cancel** (AbortSignal, `EditSession.cancelRunning()`, `EditSession.dispose()`) rejects the job as `cancelled` and terminates the worker; queued jobs survive and start a new worker. A result that arrives after cancel or dispose is ignored, and `EditSession` re-checks before it records history, so a result can never enter a closed document;
- a worker **crash, error event or unreadable message** fails only the running job with `worker-crashed`; the next job starts a fresh worker. A worker that never answers once (cannot load) switches to inline execution and records `startFailure`;
- `dispose()` rejects everything pending and terminates the worker. Closing a tab disposes its edit session;
- closing a tab **while an edit is still running** asks to save/discard like unsaved changes do (the pending edit would otherwise be silently lost);
- undo/redo are unavailable while an edit runs, and edits of one document are applied in order.

Web Worker was chosen over an Electron utility process because the engine is pure `bytes -> bytes` (no Node APIs needed), transfer is cheap, and it needs no new IPC or main-process surface. A utility process remains an option for OCR or conversion work that needs native code. Tests: `tests/unit/worker-edit-runner.test.ts` (17, fake controllable worker running the real engine) and a browser test that the real bundled worker starts.

## Bookmarks on insert and merge

The source outline is prepared (named destinations resolved to explicit ones, `/SE` dropped, cycle/depth/size guards), copied through the same object copier that copies the pages (so destinations point at the copied pages), appended after the destination's top-level items with hierarchy, titles, colours, flags and open state preserved, dead destinations removed by the shared destination repair, and counts recomputed. `tests/engine/edit-bookmarks.test.ts` (8 tests) verifies with independent readers: subset inserts, a merge of three documents, a 977-page book, a cyclic outline, and later edits of a merged document.

## In-place view update (flicker fix)

Root cause and measurements: `docs/perf/flicker-baseline-cd60f38.md` and `docs/perf/after-inplace-update.md`. Edits no longer rebuild the viewer: the engine reports `pageMap` and `changedPages`, changed visible pages are drawn off-screen and swapped in one synchronous commit, unchanged pages keep their canvases, text layers, selection and focus. Regression tests: `tests/browser/visual-stability.test.ts` (12).

## Text selection (found on Windows after 8d7b93c)

Dragging into empty space between or beside lines could extend the selection many lines; the text layer of rotated pages
did not line up with the drawn page. Causes, fix and measurements: `docs/perf/text-selection.md`. Tests:
`tests/browser/text-selection.test.ts` (29). Not yet verified on Windows.

## Tab switching keeps the reader's place

A hidden (background) tab's viewer has no size, and the browser can reset its scroll offset and still deliver scroll and
resize events for it; those were taken for the reader moving, so switching back could land on another page (reproduced
with no load; reliably under CPU load, and on the previous commit). The viewer now ignores scroll and resize while hidden,
remembers the reader's position, and puts it back when shown. `tests/browser/tab-position.test.ts` (4).

## Crop and resize (Linux-verified; not yet verified on Windows)

- **Crop** sets `/CropBox` from margins given in the page as displayed (correct for /Rotate 0/90/180/270). It composes with an existing CropBox; "Remove the crop" deletes it. Nothing is deleted from the file. Applies to selected pages, all pages or a typed range.
- **Resize** changes the page size. Without scaling the content keeps its size and is centred (MediaBox changes, CropBox removed). With scaling the content is wrapped in a `q … cm … Q` pair (separate head/tail streams, original streams untouched), and annotation `Rect`/`QuadPoints`/`Vertices`/`L`/`CL`/`InkList` are scaled with it.
- Both edit the page in place (no page-tree rebuild, so bookmarks, labels, forms are untouched) and refuse `/UserUnit` other than 1, invalid margins, results under 3 pt, or sizes outside 3–14400 pt. Validation checks the CropBox independently (qpdf, `pdfinfo -box`, pdf.js).
- Navigation safety: resize-with-scaling is **refused** when any link, bookmark, action or named destination opens a position (coordinates) on a page being scaled, because the content would move away from it; the message says how many and suggests resizing without scaling. Whole-page destinations (/Fit) and all-null coordinates are unaffected. Rescaling those destinations instead of refusing is still to do.
- Link and annotation rectangles on scaled pages are moved with the content.
- Tests: `tests/engine/edit-geometry.test.ts` (16), `tests/unit/units.test.ts` (4), `tests/browser/page-setup.test.ts` (4: dialog, in-place update with no flash/rebuild, undo/redo, saved file, invalid input).

## Headers, footers, page numbers, Bates numbers, watermarks (Linux-verified; not yet verified on Windows)

- One engine operation (`stamp`) places lines of real text on the selected pages, in the page as displayed (correct on /Rotate 90/180/270 pages and relative to the CropBox). Up to 12 texts go on in one edit, so one Undo removes them all.
- Tokens: `{page}`, `{pages}`, `{roman}`, `{date}`, `{bates}` (prefix, suffix, start, digit count). `{page}` counts from a chosen first number and follows the page's place in the document, not in the selection.
- The page's own content is never rewritten: it is wrapped in `q … Q` (over) or left untouched with the stamp placed before it (under). Pages that share a Resources dictionary (for example after Duplicate) get their own copy first, so stamping one page cannot change another.
- Fonts: the built-in Helvetica, Times and Courier families (regular, bold, italic, bold italic), WinAnsi text. Text outside Western European languages is refused with an explanation (embedding a font for it is future work). Opacity uses an ExtGState; angle and colour are supported.
- Interface: "Header & footer…" (six positions), "Page numbers…" (preset: centred footer "Page {page} of {pages}") and "Watermark…". The dialogs now never grow past the window; their body scrolls and the buttons stay reachable.
- Tests: `tests/engine/edit-stamp.test.ts` (13: positions on every anchor, rotated and cropped pages, original streams byte-identical, shared resources, rendered red pixels over and under, accents, refusals, undo) and `tests/browser/stamp-ui.test.ts` (4).

## Open issue: intermittent bookmarks UI test failure (cause not yet understood)

One full-suite run (498 tests) failed `tests/browser/bookmarks-ui.test.ts` "adds a bookmark for the current page and names it…" with a 15 s wait timing out; which step is unknown. It passed alone 3 times, 3 times with all CPUs saturated, and in the following full run. It is not explained and must not be treated as harmless: a possible cause is the rename being dropped while an earlier edit was still finishing (`commit` ignores input when the panel is busy). The wait helper now reports the rows, dirty state and notices on timeout so a recurrence identifies the step.

## Bookmarks (Linux-verified; not yet verified on Windows)

- The Bookmarks view in the sidebar (switch with Pages / Bookmarks) lists the outline, goes to the page when one is clicked, and offers Add (for the page you are on, after the selected one), Add inside, Rename (double-click or F2), Delete, Move up/down, Indent/Outdent and "This page". Keyboard: arrows, Enter, F2, Delete. The list is windowed, so a large outline is cheap to draw, and it is read in the editing worker.
- The engine edit (`bookmarks`) takes the whole edited tree. A bookmark that already exists is named by id and keeps its own dictionary (action, colour, flags, structure link); only the title, destination (when re-pointed), place and open/closed state are rewritten. Links and counts are rebuilt from the tree. Removing everything removes the outline. Deleted bookmarks leave no objects in the saved file.
- Refused: empty or control-character names, pages out of range, a new bookmark without a page, an id that is not in the file, the same bookmark twice, an outline that loops or is deeper than 100 levels or larger than 100,000 items.
- Limits: the panel cannot show bookmarks of a document that cannot be edited (signed, encrypted) because it reads them through the editing engine; a new bookmark opens its page with the zoom unchanged (it does not record the current view); a bookmark's destination is not editable beyond "this page"; adding then naming is two undo steps.
- Tests: `tests/engine/edit-bookmark-editing.test.ts` (15, read back with pdf.js; the earlier `edit-bookmarks.test.ts` for copying bookmarks on insert/merge is unchanged), `tests/unit/bookmark-tree.test.ts` (8), `tests/browser/bookmarks-ui.test.ts` (4).

## Editing existing text (Linux-verified only; not run on Windows or in real Electron)

- **Mode:** toolbar "Edit text". Over each rendered page a box is drawn for every piece of text (one per Tj/TJ/'/" operation). Click a box, change the text inline, Enter applies, Escape cancels. Locked text shows the reason when clicked. The mode is switched off while the view is rotated (the boxes are placed for the page as stored).
- **How the edit is made:** a lossless tokenizer (`src/engine/content/tokenizer.ts`) records the byte range of every operation; an interpreter (`text-runs.ts`) follows the matrices, text state, font and marked content to locate each run. Only the string operand (or the TJ array) is replaced; every other byte of the stream is kept. The result is written as a NEW stream object and the page's /Contents is pointed at it, so a stream shared with another page (Duplicate shares them) is never altered. The edit is read back and checked before it is accepted. Warnings (not refusals): `text-width-changed`, `text-overlap`. Neighbouring text does not move or reflow.
- **Fonts allowed:** simple fonts (WinAnsi, Standard, Differences with known glyph names; widths from /Widths or the standard 14 metrics) and Type 0 Identity-H/V fonts that have a ToUnicode map. In subset fonts only characters already used in the document can be typed, because the others have no glyph.
- **Refused, with a reason shown:** Type 3 fonts, MacRoman/MacExpert, symbolic fonts without ToUnicode, invisible (Tr 3) or clipping text, text with ActualText/Alt/E marked content, missing fonts, an encoding that disagrees with its ToUnicode map, characters the font does not have, a page whose content cannot be parsed unambiguously.
- **Generated and watermark-like text is refused (added after a Windows report at `f3e4d5e`):** clicking a diagonal translucent watermark in Edit text mode left a huge horizontal "CONFIDENTIAL" and a width warning. Text made by the Watermark, Header & footer, Page numbers and Bates tools (their fonts are named `PWF…`) is now listed as locked, as is any text whose matrix is rotated, skewed or mirrored, and any text drawn under an ExtGState with `ca`/`CA` below 1, a soft mask or a non-Normal blend mode. Message: “…added as a watermark or stamp and can’t be edited with inline text editing yet. Use the Watermark / Header & footer / Page numbers tools instead.” The engine refuses these too, not only the UI. Root cause: the first version only decided editability from fonts and encodings, never from the graphics state or transform. In the engine, the edit itself kept the `cm` and opacity bytes intact when reproduced on Linux, so the visual change seen on Windows is not explained by the stream rewrite alone and was not reproduced here; the refusal removes the path rather than fixing a proven cause. Editing such text later must preserve the full matrix, opacity, colour, rotation and fitted box, as a separate feature. Tests: `tests/engine/edit-text-generated.test.ts` (4) and one case in `tests/browser/text-edit-ui.test.ts`.
- **Split lines (Windows report after `6aab7d1`):** clicking body text opened a narrow, empty-looking field over the start of the sentence with the rest of the line still showing. Root causes, both reproduced on Linux with a sentence written as three operations: (1) the editor was built for one text operation, and word processors write a sentence as many, so it showed one fragment (a word, or just a space); (2) the field kept the browser's default width, so it was unrelated to the text under it and hid the neighbouring fragments. Now the listing groups consecutive editable runs that continue each other (same baseline within 0.15 em, similar size, gap within 0.12 em) into a *line*; the editor shows the whole line, is as wide as the text it holds (never narrower than the line), and the change is compared with the old line from both ends and applied by the same checked, read-back edit to the run(s) it falls in (`edit-line`). A pure insertion goes to the end of the run before it. All-or-nothing: if any run's edit is refused (for example a character the font lacks) nothing is changed. Locked runs (watermarks, invisible text) never join a line. Verified on Linux at fit-width, zoomed in and zoomed out. Not yet on Windows Electron.
- **Limits of line editing:** runs are not moved, so after an edit that changes a width the pieces may no longer touch and then list as separate lines; fragments separated by a visible gap are separate lines, even if they read as one sentence; a change that needs a character the font of the run it lands in lacks is refused even if another run's font has it; a run left empty by deleting all its text stays in the file as an empty string.
- **Limits:** no line- or paragraph-level reflow; text inside Form XObjects is not listed (flagged); only Identity Type 0 encodings; per-operation granularity means a sentence split across several operations is edited piece by piece.
- Tests: `tests/unit/content-tokenizer.test.ts` (8), `tests/engine/edit-text.test.ts` (22, includes pixel comparison and qpdf/pdf.js/poppler checks), `tests/browser/text-edit-ui.test.ts` (4).
- More tests: `tests/engine/edit-text-lines.test.ts` (7).

## Paragraph editing and the caret-based editor (Linux-verified only; not run on Windows or in real Electron)

Windows testing after `2d1be79` showed that editing one text fragment in an HTML input box was not acceptable. Edit text now works on **paragraphs**.

- **Paragraphs:** consecutive editable lines with the same font, size, colour and spacing, regular line spacing (0.9–2.5 em, constant within 12 %) and the same left edge (the first line may be indented) form a paragraph (`planBlocks`). The paragraph's text is its lines joined by spaces (or directly after a hyphen that ends a line before a lower-case letter).
- **The editor:** clicking a paragraph opens a native text area laid out like the page: the font family and weight are matched to the PDF font (Arial/Times New Roman/Courier New are metric-compatible with Helvetica/Times/Courier), the size and line spacing come from the PDF at the current zoom, the first baseline sits on the PDF's baseline, the first-line indent is kept, the colour is the PDF fill colour, and the caret is placed at the character nearest the click. Typing, Backspace/Delete, selection, Home/End, arrows, Ctrl+A/C/V/X and the text area's own undo work natively. **Enter** applies, **Shift+Enter** is ignored (a line break would end the paragraph; pasted line breaks become spaces), **Escape** cancels, clicking elsewhere applies. Opening the editor never changes the zoom or scroll position (`focus({preventScroll})`), and is tested at three zoom levels. The editor has an opaque background so the old text under it is not seen; it is only the editing surface, nothing is drawn into the PDF.
- **Reflow (`edit-block`):** the new text is wrapped to the paragraph's width with the font's real character widths (character and word spacing and horizontal scaling included); a word wider than a line is broken between characters. The text is written into the lines the paragraph already has, by the same checked, read-back edit as a single run (kerning of untouched lines is kept; a line that comes out as it was is not touched). Lines no longer needed are emptied. Extra lines are added as new text operations just below the last line, at the paragraph's leading and left edge, and the text state is restored so following text is unaffected. A single-line paragraph may grow to the next obstacle or the page margin before wrapping. Nothing else is moved: if the extra lines would touch other text or a picture, or leave the page, the edit is refused with that reason and the file is unchanged. Warnings: `text-grew`, `text-shrank`.
- **When a paragraph cannot be re-wrapped** (`reflowable: false`, with the reason): it mixes fonts, sizes or colours (such as a bold word), or the text after it continues from where it ends (so changing its length would move that text). Its lines are then edited one at a time (`edit-line`, as before).
- **Watermarks over body text (Windows report):** (1) in Edit text mode the locked boxes used to be drawn over the body text and took its clicks; locked boxes are now underneath the editable ones and their hit area is the outline of the locked text's own letters (`quad`), so the body under a diagonal watermark is clicked and edited normally; (2) in normal reading mode the watermark's tilted text span covered whole lines and took the selection; spans rotated by an angle that is not a multiple of 90° (pdf.js `--rotate`) are now left out of pointer hit-testing (still searchable and copyable). The watermark, its opacity and its transform are never changed when the body text is edited. Watermark and stamp text itself remains locked.
- **Not reproduced:** the report that the editor "feels magnified or incorrectly scaled". The old input box had a default width unrelated to the text and a different font; the new editor uses the page's own size and spacing, and tests check its position, width, font size and line count against the page at three zoom levels. If something still looks magnified on Windows (for example with a display scale other than 100 %), I need the PDF, the zoom shown and a screenshot.
- **Limits (not Word-level yet):** a paragraph is re-wrapped only if its lines share one style (mixed bold/italic or colours fall back to line editing); no paragraph split or merge (Enter applies); text is left aligned (centred, right-aligned or justified paragraphs are re-wrapped ragged-right from the left edge, which changes how they look; single centred lines are not grouped); the editor's live wrapping uses the browser's font metrics, so for fonts that are not Helvetica/Times/Courier-compatible it can differ slightly from the final wrap, which uses the PDF font's widths; fonts and subsets are as limited as before (characters the font lacks are refused); lists, columns and tables are not recognised as structures (columns are separate paragraphs only if the left edges differ); text in form XObjects, rotated text, and text on pages shown rotated by the view are not editable; no ligatures, right-to-left or complex scripts; content after the paragraph is never moved, so a longer paragraph needs free space below.
- Tests: `tests/engine/edit-text-blocks.test.ts` (8: detection, shorter/longer text, only changed lines rewritten, blocked growth and unchanged file, refusals, continuation refusal, watermark untouched), `tests/browser/text-edit-ui.test.ts` (now 9: watermark over body text in edit mode and in reading mode, caret editor geometry/zoom/scroll invariants, wrapping edit with undo, redo, save, no flash).

## Windows report on `Merged2.pdf` (after `a035877`): small capitals set glyph by glyph

**Owner's `diagnose:text` for page 2:** 1,403 text runs, 1,401 of one character, one embedded font (`AAAAAA+LiberationSerif`), 1,362 runs at 15 pt and 40 at 20 pt, 96 reconstructed paragraphs of which 91 had one line and 40 contained tab characters; the first line came out as "I" (20 pt), "T\tIS\tTHE\t41ST\tMILLENNIUM." (15 pt), "F" (20 pt), "OR\tMORE…". The owner's screenshot showed the editor over only "It is the 41st Millennium.", its letters spread far apart and the last word wrapped onto the line below.

**Causes (each reproduced with a fixture of the same structure and with LibreOffice and Chromium small-capitals PDFs):**
1. **Tab characters.** The font's ToUnicode map reads the space glyph as U+0009. The PDF has no tab; this is the font's blank glyph used between words. The text box draws a tab eight characters wide, which is the "exaggerated spacing" and made the line wrap. Such a glyph is now read as a space (a code that really is a space is preferred when the editor writes a space), and pasted tabs become spaces.
2. **Mixed sizes were never one line.** Runs of one typeface at two sizes on one baseline (20 pt capitals, 15 pt capitals) were not joined because the sizes differ by more than 10 %. Each size became its own line and then its own "paragraph". Runs of the same font and colour at two sizes in the ratio 0.6–0.95 now join into a line, and a paragraph whose runs show small capitals (two sizes, no lower-case letters, a full-size capital and several small ones) is one paragraph.
3. **The editor's size and spacing** were taken from whichever run came first, and the spacing fit was measured over a line of two sizes against one size.

**What small-capitals paragraphs do now**
- Shown as typed ("It is the 41st Millennium"): the small letters in lower case, drawn in small capitals in the editor (`font-variant: small-caps`), at the full-capital size.
- Edited as a paragraph: each character is written at the size it has on the page (capitals at full size, lower-case letters as capitals at the small size, digits, punctuation and spaces at the size most of them have now) in the page's own font and with its own space glyph; centred and left-aligned paragraphs keep their alignment; unchanged lines above the first change are untouched; the text state after the written text is restored (font, size, matrix).
- Refused with a reason: a justified small-capitals paragraph (it cannot yet be re-spread), a letter the subset font does not hold, growth into content below.
- **Text tagged with replacement text** (`/ActualText`, as some browsers write small capitals) stays locked, as before; the unlocked capitals between those locked letters used to be offered as fragments such as "I" or " 41". Text that continues on from such protected text is now locked too, with a reason, and edits to it are refused.

**Tests:** `tests/engine/edit-text-smallcaps.test.ts` (11) on a fixture of the reported structure (`tests/support/small-caps-fixture.ts`: one glyph per operation, 20/15 pt, centred or left, space mapped to a tab or a space, optionally tagged); the browser test "small capitals set glyph by glyph" (editor text without tabs, one box, lines and edges against the page at display scales 1 and 1.75, edit, undo, redo, save, reopen); selection tests on the same structure at display scales 1, 1.5, 1.75 and after Edit text was used (`tests/browser/text-selection.test.ts`).

**Selection/highlighting regression against `f618997`:** the report's details were not available. On the Merged2-like structure (a span per glyph, two sizes) drags within, between and past lines select exactly the lines reached with no overshoot, and no highlighted rectangle is taller than a line, at those display scales, in the normal viewer and after Edit text was used. This did **not** reproduce a regression; it is not proof there is none on Windows. Please send what was seen (a screenshot of the highlight, and which PDF).

**Intermittent `visual-stability.test.ts` failure: causes found, in the tests (Linux).** Two separate causes, neither a defect in the viewer:
1. *Shared build output.* Every browser test file's harness ran `scripts/build.ts`, which deletes and rewrites the one `dist/renderer` that the other processes were serving. With two or three browser files running together (as in my contention experiments), pages failed to load (`.pw-app` never appeared, "An unexpected error occurred" on open). The harness now builds into a private directory per test process (`PAPERWRIGHT_DIST`, removed on exit); the repository's `dist/` is untouched by the browser tests.
2. *The test did not wait for the edit to reach the view.* An edit is applied to the page view and the thumbnail strip in a later step than the one in which the toolbar reports it finished. `settled()` only checked that the pages on screen were drawn, so on a slow machine it returned while the previous edit's swap was pending, and the swap landed inside the next measurement as an extra "new page element" (diagnosed by the added `createdLog`: the page created in the "delete" window was page 4, exactly where the preceding "insert blank" puts its page). The measured steps now wait for the view and strip to show the page count the edit must produce; the "twenty quick edits" test waits until the controls are idle and the counts have stayed the same for a second; the renumbering test waits for the strip to have its final length. The assertions themselves are unchanged and stricter diagnostics were added (`createdLog`, `idleAtReset` in the stability probe).
After the fix the file passed 7 of 7 runs while two other browser files ran beside it (before: it failed in most such runs). A full run on a quiet machine is not evidence of the fix; the contention runs are.

**Limits:** a font whose small letters are drawn as real small-caps glyphs (OpenType `smcp`) is not small capitals here; digits written at both sizes in one paragraph take the majority size when a line is rewritten; Windows Electron not run.

## Windows acceptance failure at `4f4bb05`: the editor did not look like the paragraph (root cause and fix)

**Report:** the editor showed the start of the sentence with exaggerated spacing and apparent magnification, covered only part of the sentence, left the rest visible outside it and overlapped the next line. The screenshot and `diagnose:text` output the report mentions were not attached, so this was investigated by measurement on Linux, not from the owner's file.

**Measured causes (all reproduced, on PDFs printed by Chromium and exported by LibreOffice, with embedded subset fonts):**
1. **Alignment was ignored.** Paragraphs were recognised only by a shared *left* edge. Lines of a centred or right-aligned paragraph have different left edges, so each line became its own one-line "paragraph": the editor covered one line, the other lines stayed visible outside it, and a longer text wrapped onto the line below (the overlap). Justified paragraphs were recognised, but the editor drew them left-aligned and ragged over justified text, so words did not line up with the page.
2. **The font was not the PDF's.** The editor can only use an installed font; widths differed from the PDF's, so lines broke at other words (extra lines, text running past the original lines) and the letters looked wider or tighter than the page. The first fix only mapped fonts to a family; it never measured the difference.
3. **Scale** came from the page's integer `clientWidth`; it is now taken from the page's drawn size.

**Not the cause (measured):** the editor's font size was the PDF's (within 20 % in every tested case), there were no transforms or CSS zoom on the editor, and the page scale was unchanged by opening the editor. The new measurements ran at display scales 1 and 1.75 (and 100 %–173 % style zoom); the earlier end-to-end tests also ran at 1.5 and 2.

**Fixes**
- Paragraph detection recognises lines that share a left edge, a right edge, or a centre, and classifies the paragraph as left, centre, right or justified (`planBlocks`, `fitting`, `blockAlignment`). Lines of several words only: a column of numbers is not a paragraph. A single centred line (centred on the page with room on both sides) is treated as centred.
- Editing keeps the alignment: a centred paragraph stays centred on the same axis, a right-aligned one against the same edge, a justified one flush on both edges with a natural last line (spaces are widened with `TJ` adjustments, which work in every font type). Lines from the first changed line on are rewritten as new text operations in order; unchanged lines above are untouched.
- The editor uses the paragraph's alignment, its own area, and a letter spacing **measured** from the page's lines (or from each separately placed word when the page has them), then checked against the page's line breaks in a hidden copy of the editor and adjusted in small steps within a fixed limit until the lines break at the same words. A paragraph whose fonts differ much from any installed font is still approximated; the letters are not the PDF's letters.
- **Geometry diagnostic for any machine:** with the editor open, press **Ctrl+Alt+D**. The editor's geometry (device pixel ratio, window and screen sizes, page size in points and CSS pixels, scale, the paragraph's PDF rectangles, each line and run rectangle, the editor's computed font, size, letter and word spacing, line height, text alignment, transforms and zoom, the PDF.js text layer spans nearby, and the fit that was applied) is copied to the clipboard and stored in `window.__pwTextGeometry`. Text is cut to 24 characters per line. Nothing else from the document is included.

**Regression tests**
- `tests/browser/text-edit-ui.test.ts` ("the editor draws the paragraph where the PDF does"): 14 measured comparisons on Chromium-printed PDFs with embedded fonts, a rotated watermark, every word placed separately — left, centred, right, justified, plus "wide" and "tight" letter-spaced variants standing for fonts the editor does not have — at display scales 1 and 1.75 and zoomed in. They compare, from a hidden copy of the editor laid out with the editor's own computed style, the line count, the first words of every line, both ends of every line, each line's vertical position, each separately placed word's position (taken from the page's content, not from the editor), the editor's width and height against the paragraph's area, and its font size. Mutation-checked: forcing left alignment, or removing the spacing fit, fails them.
- The same file's end-to-end tests: click, type, commit, reopen the paragraph (still centred / right / justified), undo, redo, save, validate with qpdf and pdf.js, watermark text still present.
- `tests/engine/edit-text-align.test.ts` (11): recognition of every alignment, word-by-word centred text, numbers not merged, centred / right / justified edits keep their axis or edges, an unchanged line is left exactly as it was, growth into content below is refused.

**Known limits:** a justified paragraph of two lines is read as left-aligned; mixed-style paragraphs are still edited line by line; the editor's letters come from an installed font, so very different fonts are approximated; justified text edited in a font with a very wide or very narrow space may differ by a fraction of a point at line ends; nothing here has been run on Windows Electron.

## Windows acceptance failure at `484d05d`: the paragraph editor was unusable (root cause and fix)

**Report:** at 173 % zoom on a real watermarked PDF, Edit text showed only a small blue caret/marker before the first line and no usable editor.

**Not assumed from the screenshot.** The click-to-edit chain (hit-testing, paragraph identification, editor creation and attachment, focus, caret, keyboard, operation dispatch, render update) was driven end to end with a real keyboard and mouse in headless Chromium on Linux, on hand-built PDFs and on a PDF exported by LibreOffice with embedded subset TrueType fonts. On those the editor existed, was topmost, focused and received input, so the failure was not in the editor's layering, focus or CSS. What did fail was the step before it: **paragraph identification on a PDF written the way many word processors write text — every word its own text operation, with no space characters, the next word simply moved into place.** The grouping only joined text that touched, so each word became its own one-word "paragraph"; the first box was one word wide (the "small marker before the first line"), and clicking it opened an editor on that single word. This also explains the earlier "narrow, empty-looking field over the beginning of the sentence" report at `f3e4d5e`. It could not be confirmed on the owner's actual file (not available here); `npm run diagnose:text` (below) will show how a given PDF is read.

**Fixes**
- Words that are placed apart (up to 0.8 em, on the same baseline, with no space character on either side) now join into one line with an implied space; a larger gap (a column, a tab stop, a table cell) still starts a new line. Line and paragraph text include the implied spaces.
- Editing a paragraph writes real spaces (the whole line goes into the line's first run, the other runs are emptied). Editing inside one word of a mixed-style line (`edit-line`) still changes only that word; removing or changing the implied space between two placed words is refused ("the space between two separately placed words cannot be removed or changed here"), because there is nothing in the file to change.
- All runs changed by one edit are now planned, applied and read back **in one pass** (`TextEditSession`), instead of one read-back of the whole page per run: a 12-line paragraph of single words edits in milliseconds (a LibreOffice paragraph: 41 ms).
- Decorative text (rotated, skewed, mirrored, translucent, masked or blended) is no longer an obstacle when extra lines are added: the bounding square of a diagonal watermark had wrongly blocked growth ("the space below the paragraph is used by other content").
- The editor's font stack now follows the PDF font descriptor (serif, fixed-pitch, italic, forced-bold flags) as well as its name, so a Caladea/Cambria-like font shows as a serif font instead of Arial.
- A lone bullet or symbol no longer gets an editable box; when a paragraph can only be edited one line at a time, a notice says so as soon as the editor opens.
- Display scales 100 %, 150 % and 200 % (device pixel ratio 1, 1.5, 2) are tested.

**What the Linux tests establish and what they do not.** They show the editor receives typed characters, that Enter changes the actual PDF (read back by pdf.js and qpdf), that Save and reopen keep the change, that the watermark stays, and that zoom and scroll do not change — for word-by-word, line-by-line and mixed layouts at three zoom levels and three display scales. They are **not** Windows Electron runs; nothing here has been run on Windows.

**Diagnostics for a Windows machine:** `npm run diagnose:text -- C:\path\to\file.pdf 1` prints, for a page, every text operation and why it is locked, the lines and paragraphs they form and whether each can be re-wrapped; add `--json` for a file to send. It changes nothing.

**New regression tests:** `tests/engine/edit-text-lines.test.ts` (now 13: word-by-word lines, column gaps, editing a word, the implied space, paragraph edit, 12-line paragraph in one pass), `tests/browser/text-edit-ui.test.ts` (now 12: end-to-end click, type, commit, save, reopen at display scales 1, 1.5 and 2 on a watermarked word-by-word paragraph, with focus, topmost and size checks).

## Editing existing pictures and shapes (Linux-verified only; not run on Windows or in real Electron)

- **Mode:** toolbar "Edit objects" (exclusive with Edit text). Boxes appear over each picture, group of drawing (form XObject) and filled/stroked shape. Click selects (the smallest under the pointer wins), drag moves, the four corner handles resize, Delete/Backspace or the Delete button removes, and "Replace image…" swaps a picture for a PNG or JPEG. The selection survives a move or resize.
- **How:** the content interpreter (`src/engine/content/objects.ts`) finds each `Do` (image, form), inline image (`BI`) and path-painting operation with the matrix in force. Moving/resizing wraps the original operation(s) in `q <matrix> cm … Q`, the matrix being computed so the result is exact on the page as shown (including rotated pages and a non-origin crop box); the original bytes are untouched. Deleting removes the operation(s), and the XObject resource and its data too when nothing else on the page uses them. Replacing embeds the new image and fits it inside the old frame without stretching (warning `image-fitted` when the shape differs). New content streams are always new objects, so pages sharing a stream are not affected.
- **Refused:** stale or wrong-kind object ids, non-finite or sub-point sizes, files that are not PNG/JPEG or are damaged or over 200 MB, replacing anything but an XObject image, pages whose content cannot be parsed safely.
- **Limits:** shapes are found by their painting operator, so a drawing made of many separate paths is many objects (no grouping/multi-select yet); clipped paths (`W n`) are not listed; objects inside Form XObjects are not listed individually (the form moves as a whole); inline images can be moved or deleted but not replaced; image masks/soft masks stay attached to the old image on replace (the new image has none); no rotate or crop of an object; disabled while the view is rotated; no object-level snapping.
- Tests: `tests/engine/edit-objects.test.ts` (10, rendered-pixel checks, shared-stream safety, refusals), `tests/browser/object-edit-ui.test.ts` (3).

## Not done in this batch

Page labels UI, replace-page, backgrounds (a full-page image or colour behind the content), native-helper packaging and a signed
build, an installer, real Electron and Windows verification of this batch, autosave/recovery, line-level text reflow, text and objects inside form XObjects,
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


## Page-deletion root cause (owner report: 977-page PDF on Windows)

**Symptom.** Deleting a page was refused with "The edit produced a file that failed validation (1 page object(s) outside the page tree are still referenced). The document was left unchanged." The original was preserved, which is the intended behaviour of the output validator.

**Cause (a genuine implementation defect, not an unsupported file).** The engine rebuilt the page tree without the deleted page and then repaired only a hard-coded list of reference kinds (`/Dest` and GoTo `/A` on page annotations, bookmarks, named destinations, `OpenAction`). Any other reachable reference kept the deleted page object alive as an orphan. Reproduced kinds, all now repaired:

- article-thread beads (`/B` on kept pages → bead `/P`; the old code deleted `Threads` from the catalog but left the beads);
- bookmark `/SE` → structure element `/Pg`; the old code dropped the whole tag tree, silently losing accessibility data for every remaining page;
- `/Next` action chains, page / annotation / catalog `/AA` additional actions;
- reply annotations (`/IRT`) to a comment on a deleted page, and stale annotation `/P`;
- `/Names/Pages`.

Two further defects were found while building the regression fixture:

- repair loops that iterated `doc.getPages()` after the page tree had been rebuilt by hand got an **empty list** from pdf-lib's stale cache, so form-field pruning and annotation clean-up silently did nothing. They now walk the real tree (`currentPages`);
- balanced page-tree nodes were plain dictionaries, so **merging or inserting from a document with more than 32 pages failed** (`Parent.ascend is not a function`). They are now `PDFPageTree` nodes.

Validator change: `/Names/Templates` page objects are legitimate pages outside the tree and no longer count as orphans. The check was **not** weakened otherwise; it now also reports the first route (`Catalog [2 0] > Dests > … > IRT > P -> page object 196 0`) — key names and object numbers only, never document content — so a failure on a file we cannot see can be diagnosed from one line.

**Tests.** `tests/engine/edit-structures.test.ts` (25 tests) builds a 977-page book (nested page tree, inherited attributes, tags with a figure spanning pages, article thread, bookmarks, named destinations, labels, forms, action chains, replies). It fails on the previous engine with the owner's exact message for every deletion. Checks are independent of the engine: exactly N page objects in the file, no destination to a missing page, deleted page text absent, tag-tree and thread consistency, plus qpdf, pdfinfo and pdf.js validity. It also covers each reference kind alone and a refusal for an unrecognised structure. Run on Linux only; nothing here has run on Windows or in the real Electron app.

**Selection regression re-examined (Linux).** `TextSelectionGuard` (f618997) is still wired as before and none of the later changes bypass it: the edit layers sit above the text layer only in Edit text / Edit objects mode, and the reading-mode drags and the drags after Edit text was used pass at display scales 1, 1.5 and 1.75, also on a page set glyph by glyph in two sizes. One gap was found and fixed: diagonal text (a watermark, class `pw-oblique`, added after f618997) was excluded from pointer hit-testing but not from the guard's nearest-text search, so a drag ending in empty space between lines could snap onto the watermark's tilted box and select the watermark text and everything between. `nearestTextPosition` now skips `pw-oblique` spans. Test: "selection on a page with a diagonal watermark" (fails without the change, passes with it). Whether this is what the Windows report shows is not known; it still needs checking on the Windows PC.

**Combined regression page (Linux): `tests/browser/small-caps-page.test.ts`.** One page with a paragraph set glyph by glyph (20 pt / 15 pt, space mapped to a tab), Helvetica body text, a 45-degree watermark at 25 % opacity crossing the body, a raster image and a stroked rectangle. The paragraph is edited in the real interface, saved and reopened. Checked: the saved text and the size of every character; the watermark's operators, matrix and `/GS1` alpha byte for byte; the image object and placement; qpdf, poppler and pdf.js validity; poppler renderings before and after identical pixel for pixel in the watermark, image, graphic and body regions and everywhere below the paragraph; and that drags ending between body lines, over the watermark's tilted box, never select the watermark (the test fails without the `pw-oblique` change in `nearestTextPosition`). Not covered: the Windows application, and the real Merged2.pdf, which stay unverified until tested on the Windows PC; the same applies to the earlier selection/highlighting report.

## Paragraph split and merge (Linux, assistant; branch `dev/phase2-editing-continuation`)
- **Split:** in the editor, Shift+Enter inserts a paragraph break (Enter still applies the edit). `edit-block` accepts a line feed in the text: each paragraph is wrapped by itself and written in the page's own font and content stream (no overlay). The paragraphs are `max(2 × leading, 2.6 em)` apart (3.7 × the small size in small capitals), more than the page reader's 2.5 em limit for lines of one paragraph, so the two come back as two paragraphs when the page is read again. Centred, right-aligned, justified (the last line of each paragraph is not spread) and small-capitals paragraphs keep their alignment. Refused, file untouched, when the moved or added lines would touch other text or a picture, or pass the page edge.
- **Merge:** Backspace at the start of a paragraph (or Delete at the end of the previous one) joins it to the paragraph directly above (below) when both are reflowable and have the same font size, typeface and alignment. The engine operation is `edit-block` with `mergeAt` (number of lines of the first paragraph) and the lines of both; the joined text is wrapped into the first paragraph's width, the second paragraph's old lines are emptied, and nothing below is moved (the space is left). Refused by the engine's existing rule when the styles differ (“mixes fonts, sizes or colours”).
- Limits: paragraph breaks cannot be combined with a merge in one edit; at most 8 paragraphs per edit; pasted line breaks are still turned into spaces; the gap left by a merge is not closed; no Windows run.
- Tests: `tests/engine/edit-text-split.test.ts` (10), `tests/browser/text-edit-split.test.ts` (2: split, join, undo, redo, save with qpdf/poppler/pdf.js validation; Delete join and no join across sizes).

## Mixed typefaces and colours inside one paragraph (Linux, assistant; branch `dev/phase2-editing-continuation`)
- **Detection** (`text-layout.ts`): lines that mix typefaces or colours at one size (a bold word, a red word) are grouped into one paragraph when they share the paragraph's main style (`dominantKey`) and `mixable()` holds: same size, spacing, rise, mode and orientation, a device fill colour (`g`, `rg`, `k`), a named typeface, not decorative. A bold heading above a regular paragraph stays a paragraph of its own. Anything else (a word of another size, a pattern colour, a skewed word) is still refused with a clear reason and edited a line at a time.
- **Editing** (`text-mixed.ts`): the paragraph is edited as plain text; every character keeps its style. An alignment of old and new text (`matchChars`, common prefix/suffix plus a longest-common-subsequence walk) decides which old character each new one came from; inserted characters take the style of the old characters they replace, otherwise of the character before. Wrapping uses each character's own font widths (small slack of 0.05 em so lines the producer filled to the margin stay as they were). Lines before the first changed line are untouched; the rest are written again as text operations, one piece per stretch of one style (`Tf`, colour operator, `Tj`/`TJ`), left, centred, right or justified (spaces widened with `TJ`), and the text state and fill colour are restored afterwards. The old runs from the first changed line on are emptied. After writing, the page is read back and every character must read back in the typeface and colour it was given, else nothing is applied.
- **Interface:** the editor shows the paragraph in its main style and tells the reader once that characters left alone keep their formatting.
- **Not yet:** paragraph breaks and joins inside a mixed paragraph (refused), words of another size, bold/italic/colour/size controls in the editor, justified small capitals.
- Tests: `tests/engine/edit-text-mixed.test.ts` (10: left/centred/justified detection and edit, typing inside a bold word, growth onto more lines with other content untouched, earlier lines unchanged, another size refused), `tests/browser/text-edit-mixed.test.ts` (2). Rendered by poppler and inspected: bold and red words stay, the justified lines stay flush.

## New text boxes ("Add text") (Linux, assistant; branch `dev/phase2-editing-continuation`)
- With Edit text on, **Add text** arms the page: a click on an empty place opens a one-line field at that point; Enter (or leaving the field) writes the line, Escape cancels. It is written by the stamp engine (Helvetica 12 pt black, top-left anchor at the click) with `StampSpec.editable`, which names the font resource `PWT…` instead of `PWF…`, so the new line is ordinary page text that the editor can edit again. Header-style stamps stay non-editable.
- Text containing `{page}`, `{pages}`, `{roman}`, `{date}` or `{bates}` is refused (those belong to headers/footers).
- Limits: one line, one font and size, Western European letters only. Tests: `tests/engine/add-text.test.ts`, `tests/browser/text-add.test.ts` (display scales 1 and 1.75; save, qpdf/poppler/pdf.js validity, position within 1.5 pt, undo, Escape, refusal).

## Replace text across the document (Linux, assistant; branch `dev/phase2-editing-continuation`)
- **Replace text…** (Edit content group) finds text in the editable paragraphs of all pages (default), selected pages or a page range, with Match case and Whole words only, and rewrites each paragraph through the same checked, read-back edit as the inline editor (`src/engine/edit/text-replace.ts`, operation `replace-text`). Fonts and colours of unchanged characters are kept (including mixed-style paragraphs).
- A paragraph that cannot take the change (letters the font lacks, no room below for a longer text, protected text) is left as it was and reported in the notice; the other paragraphs are still replaced. If nothing can be replaced the file is untouched and the reason is shown. The result is one undo step. A replacement containing the searched text is applied once per place (no repeated expansion). Paragraphs that cannot be re-wrapped are handled line by line; text broken across lines inside such a paragraph is not found.
- Limits: matches do not span paragraphs; text in form XObjects, annotations and scanned pages is not searched. Tests: `tests/engine/replace-text.test.ts` (7), `tests/browser/text-replace.test.ts` (2).

## Formatting controls: colour, bold, italic (Linux, assistant; branch `dev/phase2-editing-continuation`)
- The paragraph editor shows a **format bar** (B, I, seven colour swatches; Ctrl+B / Ctrl+I also work). It acts on the selected characters, or on the whole paragraph when nothing is selected, and ends the edit. Engine operation `format-block` (`formatBlockText` in `text-block.ts`, using `editMixedBlock` with a `FormatChange`): the text is unchanged, the characters in the range get a new fill operator (`r g b rg`) and/or the bold/italic version of their typeface, and the paragraph is wrapped again with the new widths (it can grow by lines, like any edit; nothing below is moved).
- Typefaces: the same family already in the page's font resources (e.g. an existing `Helvetica-Bold`), otherwise, for standard fonts that are not embedded (Helvetica/Arial, Times, Courier), the standard bold/italic font is added to the page's resources (`PWT<n>`, WinAnsi). Anything else (an embedded or partly included font with no sibling in the file) is refused with the reason, file untouched. Small capitals, patterned or spot colours, mixed sizes and fonts defined inside the page are refused too.
- A change typed in the editor must be applied (Enter) before formatting; the bar says so and changes nothing.
- Read-back verifies every character's font and colour. Limits: no custom colour picker, no size control yet, formatting applies per paragraph (a line-only target has no bar).
- Tests: `tests/engine/format-block.test.ts` (6), `tests/browser/text-format.test.ts` (2).

## Annotations and comments (Linux, assistant; branch `dev/phase2-editing-continuation`; MASTER-VISION §4, first part)
- Engine (`src/engine/edit/annotations.ts`): operations `annotate`, `edit-annotation`, `delete-annotation`, `flatten-annotations`; `listAnnotations` (runner task `annotation-list`). Kinds: highlight (Multiply blend), underline, strikethrough, squiggly, sticky note, text box (Helvetica, wrapped, refused if it does not fit or has characters outside WinAnsi), rectangle, ellipse, line, arrow, freehand. Each is a standard annotation dictionary with /Rect, /QuadPoints or /L or /InkList, /C, /CA, /Contents, /T (author), /M, /NM and a form-XObject appearance, so poppler, pdf.js and other readers draw it. Coordinates come in as points on the displayed page and are mapped through the page's /Rotate and CropBox; text boxes on rotated pages are refused.
- Editing an annotation (comment text, colour, opacity) redraws its appearance from the stored geometry; delete removes it (and its popup); flatten draws the appearance into the page content (scaled from BBox to Rect, honouring /Matrix) and removes the annotation; links and form widgets are kept; hidden annotations are dropped; annotations with no appearance are left and reported.
- Interface: a **Comment** button in the Edit content group opens a second tool row (11 tools, colour, opacity, Comments, Flatten comments; kept out of the main row so the page does not move down — an earlier layout with the tools in the main row pushed the page lower and the existing rotated-page selection test then dragged outside the window), `AnnotationLayer` for drags/clicks (text markup follows the lines under the drag), Comments sidebar tab (list, go to page, edit text, delete, flatten all, author name kept in local storage).
- Not done yet: import/export of comments (XFDF/FDF), reply threads, popups, custom stamps, callouts, annotation moving/resizing on the page, PDF comparison, annotations on rotated *views* (the tools switch off while the view is rotated, as the other editing layers do), selecting existing annotations on the page.
- Tests: `tests/engine/annotations.test.ts` (7; pixel checks on poppler renderings at rotations 0/90/180/270, qpdf/pdf.js validity), `tests/browser/annotations.test.ts` (3; display scales 1 and 1.75), `tests/unit/markup-rects.test.ts` (3).

## Redaction and hidden data (Linux, assistant; branch `dev/phase2-editing-continuation`; MASTER-VISION §6)

**Engine** (`src/engine/edit/redact.ts`, op `redact`): areas are rectangles in points on the displayed page from its top-left. Per-glyph boxes come from each text run's matrix, font widths, character/word spacing, horizontal scaling and rise. Glyphs inside an area are removed from the content stream and replaced by a `TJ` adjustment so every other glyph keeps its exact place; invisible text (render mode 3, e.g. OCR layers) is removed the same way. Pictures under an area get their pixels masked into a new image (a picture that cannot be masked, such as a JPEG, is removed whole and the area painted), vector shapes under an area are removed, and comments and links under it are deleted. The area is then painted black. After writing, the text is read back and the operation fails if any redacted character is still there. Things that cannot be proven safe are refused with a reason (text with `/ActualText`, form fields, text inside form XObjects). Removed pictures and fonts-only resources are dropped from the file; tests search the decompressed file and its hex strings for the removed text.

**Finding text** (`text-find.ts`, runner task `text-find`): returns the display boxes of every match (per line), joining text across text operations; options match case / whole word. The UI uses it to mark search results.

**Hidden data** (`sanitize.ts`, op `sanitize`, task `hidden-inspect`): lists and removes document information and XMP metadata, attached files, JavaScript, page thumbnails, comments and marks, and bookmarks; each kind is chosen separately. Orphaned objects are dropped when the file is written.

**UI**: second toolbar row (open with "Comment"): "Redact area" (drag), "Mark text…" (search dialog, all pages or a selection), "Apply redactions (N)", "Clear marks", "Hidden data…". Marks are shown as dashed red boxes on the page and are cleared when the document changes. Not available on rotated views (same limit as the comment tools).

**Tests**: engine `redact` 11, `sanitize-find` 6; browser `redaction` 3. Linux only: not verified on Windows/Electron.

**Not done**: redaction code patterns (e.g. regex/SSN presets), redaction of text inside form XObjects, overlay text on redacted areas, certificate-signed document handling, rotated-view marking.

## Forms: filling and flattening (Linux, assistant; branch `dev/phase2-editing-continuation`; MASTER-VISION §7, first part)

**Engine** (`src/engine/edit/forms.ts`): `listFormFields` walks the AcroForm field tree (inherited type, flags, value, options, max length) and reports each field's widgets as boxes on the displayed page (rotation and crop aware). Ops `fill-form` (values by field name: text, check box true/false, radio/drop-down option, list-box options; appearances are redrawn with Helvetica; read-only fields, unknown names, over-long text, wrong value types and unknown options are refused with a reason, and in a mixed request the valid values are kept and the rest reported) and `flatten-form` (fields drawn into the page, dangling annotation entries and the empty form removed). Scripts in forms are never run.

**UI**: "Fill form" in the second toolbar row puts a control over every widget; a change is saved to the document when the control loses focus (Tab moves to the next field without rebuilding the controls). "Flatten form" removes the form. Not available on rotated views.

**Tests**: engine `forms` 6 (field listing, every field kind, render check with poppler, refusals, rotated page, flatten), browser `forms-ui` 2. Linux only.

**Not done yet**: creating and editing fields, field properties (required/read-only/default/tab order/appearance), validation/formatting/calculation (JavaScript is intentionally not run), signature fields, data import/export (FDF/XFDF/JSON), non-Latin text in fields (WinAnsi only), XFA (not supported; compatibility level to be documented).

## Redaction security hardening (Linux, assistant; branch `dev/phase2-editing-continuation`)

Redaction is **not** to be treated as secure or complete until independent security tests (ideally on real documents, on Windows too) have shown the removed information cannot be recovered. Current state:

- **Leak check** (`leaks.ts`): after the page edits, every removed text string (four characters or more once spaces are trimmed) is searched for in objects the page edit never touches: document information, XMP metadata, bookmark titles, form values and their drawn appearance, comments and annotation appearances on any page, tagged-PDF replacement text, attachment names and contents, and any other dictionary string. If found, the whole redaction is refused (nothing changes) with the place named; the reader removes the other copy (Hidden data…) and redacts again. Limits: strings under four characters are not searched for; text other pages show legitimately is not treated as a leak; strings inside page content of other pages, fonts' ToUnicode maps and image pixels are not searched.
- **Refusals added**: a page with more drawing objects than can be inspected (4000), and a detailed drawing (more than eight path operations, possibly text converted to outlines) that is only partly under an area. Already refused: text tagged with replacement text, groups of drawing (form objects) partly under an area, fields under an area, text in fonts that are missing.
- **Independent tests** (`tests/engine/redact-security.test.ts`, 19; `tests/support/recovery.ts`): the secret is searched for in the decompressed file (plain, hex and UTF-16 forms), in poppler text extraction, and again after reopening and saving with pdf-lib, plus `qpdf --check`. Cases: shared content streams, switched-off layers, invisible and spaced text, whole and partial form objects, shared pictures, metadata/bookmark/form/comment/tag/attachment copies, removing the copy then redacting, a dead incremental revision, truncated pages, outlined text, tagged text.
- **Not yet covered**: text inside form objects (only refused when partly under an area), patterns, Type 3 glyph procedures, soft masks, scanned pages (needs OCR-based marking), ToUnicode leakage, encrypted files, real-world corpus testing, Windows verification.

## Forms: creating fields, properties, tab order, data import/export (Linux, assistant; branch `dev/phase2-editing-continuation`; MASTER-VISION §7, second part)

**Engine** (`forms.ts`, `forms-data.ts`): ops `add-form-field` (text, multi-line, check box, radio button/group, drop-down, list box; position as a box on the displayed page; required, read-only, tooltip, font size, length limit, colours; refused on rotated pages, off-page, duplicate or malformed names, empty/duplicate choices), `edit-form-field` (rename, required, read-only, length limit, tooltip, default value, choices, font size, alignment; refused when the change does not fit, e.g. a limit shorter than the current text), `delete-form-field`, `form-tab-order` (page `/Tabs` row/column/structure) and `import-form-data`. Data files: JSON, XFDF and FDF. Export nests dotted names; import tolerates other tools' files, ignores DOCTYPE and never expands declared entities, limits nesting and size, and reports names the form does not have.

**UI** (second toolbar row): "Add field…" (choose a kind, drag a box, name it in a dialog), "Fields…" (properties, delete, tab order), "Form data…" (shows the values as JSON/XFDF/FDF, saves them as a file through the browser download, opens a data file or pasted text and fills the form from it), plus Fill form / Flatten form.

**Tests**: engine `forms-edit` 11, browser `forms-edit-ui` 1. Linux only; saving/opening data files through the browser download/file input is unverified in Electron on Windows.

**Not done**: JavaScript-free formatting/validation/calculation (number, date, percent formats, sum/product calculations) — to be generated as known-safe actions and interpreted natively; signature fields; button actions; moving/resizing existing widgets; non-Latin text in fields; XFA (not supported: such forms show their fallback page; document actual level against real files).

## Password protection (Linux, assistant; branch `dev/phase2-editing-continuation`; MASTER-VISION §11, first part)

Accepted as Linux-tested development progress, **not production-ready security functionality and not verified on Windows**.

**Engine** (`src/engine/security/`): the PDF standard security handler written from the specification. `primitives.ts` has MD5 and RC4 (no platform equivalents) and AES-CBC/SHA-2 through Web Crypto; `standard-handler.ts` has key derivation, user/owner password checks (it tells which one opened the file) and per-object keys for revisions 2–6; `document.ts` reads (RC4 40/128, AES-128, AES-256, including encrypted object streams, which are decrypted in the bytes first because the parser cannot read them encrypted) and writes (AES-256 revision 6, AES-128 revision 4, or **the file's own encryption again**). A file that cannot be fully unlocked is refused rather than opened looking empty. `permissions.ts` maps every edit kind to the permission bits it needs.

**What "keep the protection" means.** Opening a protected file keeps the *file key and the /Encrypt entries* (O, U, OE, UE, Perms, P, cipher, EncryptMetadata) in memory, not the typed password. Saving writes the document with exactly those entries and key, so the owner password, the user password and every permission are the file's own, byte for byte, whichever password opened it. The original owner password is never needed and never replaced. The catalog marker `/PaperwrightProtect` (`M` original|fresh) says how a document is to be written; it is removed when written and is undo-aware (undoing "Remove password" restores the original protection). A marker whose protection is not available makes the save fail with nothing written; it never falls back to a plain file.

**Who may do what** (`permissions.ts`, enforced in `DocumentController.edit` and the extract/split/merge/insert paths): a document opened with the owner password, or not protected, may do everything. One opened with the user password (including the empty password, which is tried silently first) gets what the permission bits allow: page assembly (rotate, delete, reorder, insert) needs *assemble*; changing content (text, objects, crop, redaction, sanitising, flattening, stamps) needs *modify*; comments need *annotate*; filling forms needs *fill forms* or *annotate*; adding/removing form fields needs *modify* and *annotate*; extract, split and merge need *copy* and *assemble* on every source; selecting and copying text needs *copy* (the text layer is made unselectable and copy/cut events are blocked). Only the owner may Protect… or Remove password. Printing and accessibility bits are stored and preserved; there is no print or screen-reader export feature yet, and when one is added it must call `printDenial` / the same checks. A test fails if a new edit kind is added without a permission rule.

**Files made from a protected document.** Extract and split write each piece with the source's own encryption (same passwords and permissions) and open the extract protected the same way. Merge asks, when any input is protected (an open tab or a file, which is unlocked with its password first and whose permissions are checked), whether the new file is protected with new passwords (AES-256/128, permissions chosen) or saved without protection; cancelling writes nothing. Inserting pages from a protected file asks for its password, checks its permissions, and asks for confirmation before putting them into an unprotected document. Save and Save As write protected files protected. Removing a password asks for confirmation first. If the controller has no way to ask, such an output is refused.

**Secrets.** Passwords are typed into a dialog and used once; only the file key (or, for Protect…, the new passwords) stays in memory, wiped when the tab closes; copies for derived tabs are independent. Nothing is persisted, logged or put in error text (tested: wrong-password errors and the browser console carry no password). The bytes handed to the save pipeline are already encrypted, so temporary files next to the target never hold plain content (tested: none left after saves and cancelled opens).

**Tests**: `encryption` 18 (primitives against Node crypto and RC4 vectors; our output checked by qpdf and poppler; qpdf-made RC4 40/128, AES-128/256 files with and without object streams), `encryption-preserve` 16 (RC4 40/128, AES-128/256 opened as user and as owner, edited and saved: O/U/OE/UE/Perms equal to the original, qpdf `--show-encryption` identical, both passwords still work; EncryptMetadata false; unavailable protection refused; extract/split/new-password outputs; the permission table), browser `protection-ui` 7 (prompt, wrong/cancelled password, restricted file opening without a prompt and refusing edits, Protect…/Remove password with confirmation, extract/split/merge/insert outputs, no temporary files, no password in the console). Linux only.

**Limits**: legacy RC4 files are kept RC4 (with a notice; the owner can re-protect with AES-256); re-saving with the same RC4 key reuses its keystream per object number, as every editor that keeps the key does. Programs that ignore permissions can still do what the document forbids once it is open: permissions are advisory outside Paperwright. Not done: certificate-based encryption and public-key handlers, Unicode normalisation of non-ASCII passwords for revisions 2–4, Crypt filters other than Identity, protecting/limiting future print and export features (the hooks exist), the Windows file-handling path.

## Digital signatures (Linux, assistant; branch `dev/phase2-editing-continuation`; MASTER-VISION §11, second part)
Linux-tested development progress only. Nothing here has run on Windows. No Windows certificate-store access exists.

**Verifying** (`src/engine/signature/`): own DER/X.509/CMS reader; signature checks through WebCrypto (RSA PKCS#1, RSA-PSS, ECDSA P-256/384/521, SHA-256/384/512; SHA-1 signatures are reported as weak, never produced). Each signature gets a verdict (valid, valid but signer not trusted, modified after signing, invalid, unsupported) and a chain result against the certificates the reader chose to trust (`pw.trustedCertificates` in local storage; no system roots). `analyzeUpdates` separates later revisions that only add signatures from other changes, so a second signature does not mark the first as changed, while appended data or changed objects do. Wrapped signatures (`/ByteRange` not covering the whole file) are reported. Revocation (CRL/OCSP) is never checked and the dialog says so.
**Signing** (`sign-pdf.ts`, `cms-sign.ts`, `pkcs12.ts`): incremental update, so earlier signatures stay valid. PKCS#12 (AES and 3DES) and PEM key/certificate files; invisible or visible (drag a box) signatures; optional certification (DocMDP, first signature only); PAdES/CAdES; SHA-256/384/512. The output is verified before it is returned. It is written as a new copy; the original is never touched. Refused: password protected documents (a signature must cover the encrypted file; remove protection, sign, protect the copy), rotated pages for visible signatures, a key that does not match the certificate, SHA-1.
**Signed documents** stay read-only (existing behaviour): no edit can silently break a signature. Adding a signature (invisible) is allowed.
**Independent checks**: pdfsig, qpdf, OpenSSL `cms -verify`. Tests: `signature-verify` (19), `signature-sign` (16), `tests/browser/signature-ui.test.ts` (6).
**Not done / unverified**: RFC 3161 timestamp tokens are parsed but untested against real TSA output; DocMDP change-policy enforcement; LTV/DSS; signature appearance images; signature-field creation (belongs with forms); certificate-based (public-key) encryption; Windows verification.

## Forms: signature fields, formats, range checks, calculations (Linux, assistant; branch `dev/phase2-editing-continuation`; MASTER-VISION §7 third part)
- **Signature fields**: "Signature field" in Add field creates an empty `/FT /Sig` widget (light box, printable). `Sign invisibly…` offers the document's empty signature fields ("Sign in the signature field"), which signs that field in place instead of adding one. Files up to 8 MB are always scanned for signature fields on open and after save (an empty field can sit in a compressed object stream); larger files only when a `/ByteRange` or `/Sig` is visible to the quick scan.
- **Formats**: number (decimals, four separator styles, currency symbol before/after, minus/red/parentheses/red parentheses), percent, six date patterns, three time patterns. The stored value is plain (`1234.5`, `0.125`, the date in its own pattern); the page shows the formatted text. Typed text that does not fit the format is refused with the reason and nothing changes. Changing a format re-draws the value already in the field and refuses a format that value cannot take.
- **Range check**: smallest/largest value, refused with the limit named.
- **Calculations**: sum, product, average, smallest, largest over other text fields, recomputed on every fill/edit/add, in dependency order (`/AcroForm /CO` is written). Empty sources are skipped. Circles, self-reference and unknown sources are refused and change nothing. A calculated field cannot be typed into.
- **Storage and compatibility**: the settings are written as the standard Acrobat calls in the field's `/AA` (`AFNumber_Format`, `AFPercent_Format`, `AFDate_FormatEx`, `AFTime_FormatEx`, matching `*_Keystroke`, `AFRange_Validate`, `AFSimple_Calculate`), so other readers apply them. **Paperwright never runs JavaScript**: it writes and reads only these fixed call shapes and evaluates them itself. Any other script on a field is kept untouched, reported ("custom script, not run") and never executed.
- **Limits**: only text fields take a format/range/calculation; the on-page overlay input shows the stored plain value while editing; user-typed numbers in the thousands-separator style of the field are accepted; the computed value is drawn with the field's own format only; no per-field JavaScript, no conditional visibility; no per-widget (multi-widget) formatting differences; Windows unverified.
- Tests: `tests/engine/forms-logic.test.ts` (11), `tests/browser/forms-logic-ui.test.ts` (2). Independent checks: qpdf (decoded appearance text, `--json` scripts, `--check`), pdftoppm (red ink), pdfsig (signing into the created field).

## Redaction: adversarial and real-producer verification (Linux, assistant; branch `dev/phase2-editing-continuation`)
**Redaction is still NOT declared secure.** What has been verified, on Linux only:
- `tests/engine/redact-adversarial.test.ts` (23): each case first proves the secret is recoverable in the input, then requires "refused and unchanged" or "unrecoverable" (poppler text, qpdf-decompressed file in plain/hex/UTF-16BE/LE/BOM forms, reopen+save, `qpdf --check`). Covered: text under a white box; split/kerned/moved text; the same words marked and unmarked; tiling patterns; Type 3 fonts with a ToUnicode map that spells the words; pictures with soft masks; inline pictures; shared form objects; link URIs, free-text comments, page XMP, named destinations, layer names, custom document-information keys, page private data, page labels, orphan objects, page thumbnails, second pages; rotated pages (90/180/270); a crop box that does not start at the origin; soft-mask groups with text; stamp annotations whose appearance holds the words.
- Engine fixes that this round found: the leak check now looks at string values stored under /P (page labels); it also reads tiling-pattern content, Type 3 glyph procedures and font character maps (ToUnicode, each destination string on its own); Type 3 fonts expose their ToUnicode text so removed Type 3 text is recorded as removed; patterns and shadings that nothing paints any more are dropped from the page resources; a page that still paints with a tiling pattern holding text/pictures, or uses a soft mask whose group holds text/pictures, is refused.
- `tests/engine/redact-corpus.test.ts` (4): documents made by six other producers (wkhtmltopdf/Qt, cairo, LibreOffice, XeLaTeX, pdfLaTeX, ReportLab: CID TrueType Identity-H, CFF CID, Type 1 custom encoding, WinAnsi subsets, unembedded standard fonts). poppler (`pdftotext -bbox`) locates the words; after redaction the words are unrecoverable, neighbours and page 2 are intact, the marked place is rendered solid by pdftoppm, partial-word and whole-page marks work, and later page operations do not bring anything back. All six redacted (none refused).
- `tests/browser/redaction-protected.test.ts`: a password protected file redacted in the application stays encrypted with its original passwords and its decrypted form holds no trace.
**Known residual risks (not covered)**: embedded font subsets keep the glyph outlines of removed characters (they show which characters existed, not their order); old-style named-destination dictionaries and other places that hold the words only as PDF *names*; words that exist only as pictures of text (scans need OCR to mark); ToUnicode maps in other font kinds are checked only for a destination string equal to the words; real-world corpus testing is limited to the six generated producers; a document produced by Acrobat, Word for Windows, InDesign or scanners has not been seen; no Windows run.

## Signatures: timestamps and document permissions (Linux, assistant; branch `dev/phase2-editing-continuation`)
The report of each signature now keeps six things apart, and none implies another: (1) **cryptographic validity** (`integrity`: the signature matches the bytes it covers); (2) **certificate-chain trust** (`trust`, against the certificates the reader chose to trust; no system roots); (3) **revocation** (always `not-checked`, offline); (4) **timestamp validity** (`timestamp.valid`: the token is correct for this signature) and, separately, **timestamp authority trust** (`timestamp.authority`: the authority's own chain and its timestamping key usage); (5) **changes after signing** (`coversWholeFile`, `laterChanges`: none / signatures only / permitted by the certification / other); (6) **document permissions** (`docMdp`: level, respected / violated / not-evaluated, with the reason).
- A timestamp is used as "the time the signature existed" only when its authority is trusted. A correct token from an authority nobody trusts is shown as such, its time is not relied on and it cannot rescue an expired signer.
- The one-line verdict `valid` is worded "Intact and signer trusted (revocation not checked)"; no screen says a signature is simply "valid" or "verified".
- DocMDP: later revisions are classified as signatures added, form fields filled in (value/appearance/appearance-state of a field only), annotations added/changed/removed, or other. Level 1 allows nothing, level 2 signatures and form filling, level 3 also annotations. A violation makes the verdict "modified" and says so. This evaluation is Paperwright's own reading of ISO 32000-2 §12.8.2.2; no independent tool reports it, and creating fields, moving them, or changing flags counts as a violation (stricter than some readers).
- Tests: `signature-timestamp.test.ts` (8; tokens made by OpenSSL `ts`, checked by `openssl ts -verify`; trusted/rogue/wrong-key-usage authorities, wrong data, SHA-384/512, expired signer), `signature-docmdp.test.ts` (7; revisions appended to Paperwright-certified forms). **Not covered**: LTV/DSS validation data, CRL/OCSP (never checked), timestamps in document-timestamp (`DocTimeStamp`) signatures as signatures of their own, DocMDP on xref-stream files (the test helper writes classic tables only), Windows.

## Redaction: second adversarial set and carving attack (Linux, assistant; branch `dev/phase2-editing-continuation`)
Redaction is still **not claimed secure**. This set adds `tests/engine/redact-adversarial2.test.ts` (20 cases): nested form objects (two and three levels, whole or partly under the area, sharing the page's resources), content and resources shared between pages (the marked page is cleaned, the unmarked page keeps its text), hidden content (render mode 3, clipped, white, size zero, zero horizontal scale, text on a switched-off layer, several content streams), and history (a secret deleted in a later revision, live and in an earlier revision, a deleted annotation whose object is still in the file, object streams, single-revision output).
- New independent attack in `tests/support/recovery.ts`: `carvedText` scans the raw file for every stream-looking span and inflates it, finding data that no live object points to (earlier revisions, orphans), which qpdf's normalised output hides. `assertUnrecoverable` now includes it for every redaction test.
- **Leak found and fixed**: text of size zero under a marked area was left in the file, because a box with no area never "touched" the area. Degenerate boxes now count as touching when they lie inside or on the edge of the area.
- Output is always a single rewritten revision (no `/Prev`, one `%%EOF`), so earlier revisions are not carried along.
- Still open: font subsets keep glyph outlines; words stored only as PDF names or old-style destination keys; scans/OCR; no Acrobat/Word/InDesign-made corpus; no Windows.

## Comments as XFDF (Linux, assistant; branch `dev/phase2-editing-continuation`)
- **Export** (`annotations-xfdf.ts`, Comments panel "Export comments…", runner `exportComments`): highlight, underline, strikeout, squiggly, note (`text`), text box (`freetext`), rectangle (`square`), ellipse (`circle`), line/arrow (`line`, `head`/`tail`), freehand (`ink`/`inklist`/`gesture`). Coordinates are in page space (PDF points, origin bottom-left, `rect="left,bottom,right,top"`), as XFDF defines them; colour, opacity, width, title, date, creation date, name (`/NM`), contents. Comments of other kinds (stamps, carets, polygons, replies...) are counted as skipped, not written.
- **Import** (op `import-comments`, "Import comments…"): reads the same kinds, converts page space to the displayed page for the page's rotation and visible box, and draws each as a normal annotation with an appearance stream. Skipped and reported: unsupported kinds, replies (`inreplyto`), comments on pages the file does not have, comments with missing or invalid positions or numbers (never placed by guessing), and text boxes on rotated pages (existing limitation). Rich text (`contents-richtext`) is ignored in favour of `contents`; subjects are not kept. Comments whose `name` is already on the page are not added twice, so importing a file twice is harmless.
- **Safety**: the XML reader (`xml-lite.ts`) refuses entity definitions (so no entity expansion or external entities), deep nesting, huge files and unbalanced markup; nothing in the file is run or followed; coordinates beyond 1e6 are rejected. Importing needs the "annotate" permission.
- **Tests** (`xfdf-comments.test.ts`, 23; `comments-xfdf-ui.test.ts`, 1): well-formedness by xmllint; round trip into another document for 0/90/180/270 degree pages; results read by pdftk (`dump_data_annots`) and checked by qpdf; Acrobat-style hand-written files; hostile files.
- **Not verified**: no independent XFDF *reader* (Acrobat, Foxit...) was available, so interoperability with other software is **not claimed**: the format follows ISO 19444-1 from the specification, tested only against files written by hand and by this code. Windows unverified. Not done: replies/threads, popups, custom stamps, rich text, FDF comment export, XFDF merge of form data together with comments in one file.

## Stamps and callouts (Linux, assistant; branch `dev/phase2-editing-continuation`)
- **Stamps** are standard `Stamp` annotations (ISO 32000 §12.5.6.12) with a drawn appearance: the 16 standard names (Approved, AsIs, Completed, Confidential, Departmental, Draft, Experimental, Expired, Final, ForComment, ForPublicRelease, NotApproved, NotForPublicRelease, Sold, TopSecret, Void), **custom wording** (1-4 lines, the first large; the dialog can add "by <name>" and the date and time, fixed when placed) and **picture stamps** (PNG or JPEG up to 20 MB, drawn to fit the box keeping its proportions). Colour and opacity come from the comment toolbar. On pages turned 90/180/270 degrees the appearance carries a matrix so the stamp reads upright; flattening keeps it.
- **Callouts** are `FreeText` annotations with `/IT /FreeTextCallout`, the callout line `/CL` (from the point called out to the middle of the nearest side of the text box), `/RD` margins, an arrowhead at the point, and a white box with border and the wrapped text. Drag from the point to where the text should go, then type. Editing the text or colour redraws the callout; XFDF export/import carries `intent`, `callout` and `fringe`.
- Limits: callouts and text boxes are refused on turned pages (existing limit; the UI tools are also off there); a stamp's wording, picture and colour are fixed once placed (only its comment can be edited; delete and place again to change it); the text font covers Western European characters; no dynamic stamps that update, no stamp library saved between sessions, no stamp XFDF (stamps are listed as skipped), no multi-point callout knee.
- **Tests**: `stamps-callouts.test.ts` (23: pages rendered by poppler and the pixels checked, including a four-coloured picture on pages turned 0/90/180/270 and after flattening; pypdf and pdftk read the annotations; qpdf checks the files), `stamps-ui.test.ts` (1). Not verified in Acrobat or any other reader; Windows unverified.

## Certificate-based encryption, engine layer (Linux, assistant; branch `dev/phase2-editing-continuation`)
- `/Filter /Adobe.PubSec`, SubFilter `adbe.pkcs7.s5`: AES-128 (V4) and AES-256 (V5), RSA recipients only. Each recipient gets a CMS EnvelopedData (RSAES-PKCS1-v1_5 key transport, AES-CBC content) holding a 20-byte seed and the permission bits (4 bytes, most significant first). The file key is SHA-1 (V4) or SHA-256 (V5) over seed + all recipient blobs in order (+ 4x0xFF when metadata is not encrypted), truncated to 16/32 bytes. Opening: `decryptBytesWithCertificate(bytes, {pkcs8, certificates})`; reads s3/s4/s5 files, but RC2 content ciphers are refused with a clear message.
- Files: `rsa.ts` (BigInt RSA), `enveloped.ts` (CMS), `public-key.ts` (key derivation), `document.ts` (`encryptDocumentForCertificates`, certificate decrypt, `readEncryption` accepts PubSec). A password attempt on such a file says that certificates are needed.
- Checked: our CMS against OpenSSL in both directions (`openssl cms`, pkeyutl), and the file key re-derived independently (OpenSSL opens the recipient blob, Node hashes and decrypts the title string). NOT checked: Acrobat or any other PDF reader (none that opens such files was available; qpdf and poppler do not support PubSec). Interoperability is therefore NOT claimed; the feature is experimental.
- Not done yet: ECC recipients (refused with a reason), per-recipient permissions, owner-style permission enforcement for certificate files, any third-party reader check.

## Long-term validation data (DSS) (Linux, assistant; branch `dev/phase2-editing-continuation`)
Five statements are kept apart, in code, report and UI; none implies another:
1. **Embedded**: the file holds certificates, OCSP responses or CRLs (in /DSS, in the signature's /VRI entry, or inside the signature as Adobe's revocation attribute). `report.validation.embedded`.
2. **Cryptographically checked**: an OCSP response names the certificate (hash of issuer name and key, serial) and is signed by the issuer or by a responder the issuer certified for OCSP signing; a CRL has the issuer's name and a valid signature by the issuer (cRLSign if the key usage says so). `validation.dataChecked`, per-certificate `validation.coverage`. Unchecked data is never used for a verdict.
3. **Trust**: unchanged `report.trust`. Good revocation data does not make an untrusted signer trusted (tested), and the notes say the data was checked against certificates inside the file, not a trusted root.
4. **Revocation**: `report.revocation` is `not-checked` (no data), `good` (every non-anchor certificate of the chain is covered by verified data saying good, not older than the signing time), `revoked`, or `inconclusive` (data present but incomplete, unverifiable, stale, delta/partitioned CRL). The signing time used is a trusted timestamp when there is one, otherwise the signer's own claim, and the report says which.
5. **Independently verified**: always `false` in the report; nothing outside Paperwright judges a file inside the application. Tests use OpenSSL (`ocsp`, `crl`, `ca`) to create the data and to give its own verdict, and pypdf/qpdf/pdfsig to read what is written.
- Writing: `addValidationData` (ltv-write.ts) appends an incremental update with the /DSS and per-signature /VRI (key: SHA-1 of the signature value), merging into an existing store without duplicates; classic and cross-reference-stream files; refuses encrypted files, unreadable data, unsuccessful OCSP responses and files without signatures; re-verifies earlier signatures before returning. Later-change analysis treats DSS additions as a separate kind (`validation-data`) that is allowed under every DocMDP level.
- UI: Signatures dialog shows the line and has "Add validation data" (certificates, OCSP, CRL files). Paperwright never fetches revocation data itself.
- Not done: DocTimeStamp (document timestamps) and LTA, automatic gathering of validation data (offline), delta CRLs, CRL scoping, OCSP nonce checks, ETSI "LTV valid" profiles; not tested against Acrobat or other readers.

### Certificate protection in the application (Linux, assistant)
- Protect… has "Protect with: Certificates (experimental)": choose recipient files (.cer/.crt/.pem, several), each shown with its name and expiry; refused with a reason and blocking Protect: non-RSA keys, certificates whose key usage excludes encryption, expired or not-yet-valid certificates (`recipientProblem`). Permissions are the same checkboxes. Saved with the same machinery as password protection (`protectBytes`, `fresh.certificates`).
- Opening such a file asks for a certificate file (.pfx/.p12) and its password in a "Certificate required" dialog (never the password dialog); a wrong password or a certificate that is not a recipient is refused with a reason and asked again. Saving writes it protected again for the same recipients (same file key). Protection of a certificate-protected document cannot be changed or removed here (the message says so); restrictions in force are the ones set when it was protected.
- Checks added: AES-128 file key and a content stream decrypted independently (OpenSSL opens the recipient blob, Node derives the key and decrypts), refusals, kinds, re-save round trip, and a browser test of both directions (protect for two recipients and open each; outsider refused).
- Still NOT verified against any third-party PDF reader (none available offline that handles Adobe.PubSec). Do not call this feature complete until it opens in Acrobat or another reader.

## Redaction: third adversarial set, OCR and raw-pixel recovery (Linux, assistant; branch `dev/phase2-editing-continuation`)
`tests/engine/redact-adversarial3.test.ts` (32 cases) and an extended `tests/support/recovery.ts`.
- **Independent recovery tools used**: poppler text extraction; qpdf uncompressed form; raw-byte **carving through every PDF filter** (Flate, ASCIIHex, ASCII85, RunLength, LZW, chained up to three deep); reopen-and-save; poppler rendering + **tesseract OCR** of the page; `pdfimages` extraction + OCR of every stored picture (also inverted); and a search for the covered picture's **raw pixel bytes** in every decoded stream of the output.
- **Covered**: picture of text (plain, partly covered, 1-bit stencil, explicit mask hiding all pixels, colour-key mask, empty clip, sliver clip, switched-off layer; all redacted, none merely refused), a picture in a form (refused, safe), a "deleted" picture still in an earlier revision, JavaScript/XFA/untyped data streams, a title in an object stream, a file with cross-reference + object streams, page content in ASCIIHex / ASCII85 / RunLength / LZW / chained filters, slanted, sheared, scaled/raised, clip-mode, letter-by-letter and overlapping text, replacement text in inline and resource property lists, comments inside the content stream, resource and font names containing the words.
- **Real leaks found and fixed**: (1) words in a script, form-data (XFA) or other data stream were not looked for: redaction now refuses and names "a script, form data or other data stream" (page content, pictures, forms, fonts, profiles excluded); (2) a picture the page no longer draws but still lists in its resources (an earlier "delete") stayed in the file: resources of a redacted page that its content does not draw are dropped (unless a drawn form inherits the page's resources); (3) `%` comments in a content stream could quote removed text: redacted pages are rewritten as their operations alone; (4) resource names and font names that contain the words are refused.
- **Limits, stated plainly**: OCR proves only what OCR can read; unused pictures are dropped only on pages that are redacted (not on other pages, and not offered yet by Hidden data); font programs keep the outlines of subsetted glyphs; text recorded in producer-specific private data is only found when stored as readable strings; no Acrobat/Word/InDesign-made corpus. Redaction is still **not** claimed secure.



## Hidden data: unused pictures and resources; embedded-font findings

**Unused resources (whole document).** Hidden data has a new kind, "unused pictures, fonts or other resources that nothing draws"
(`src/engine/edit/unused-resources.ts`). It looks at every page, every form a page draws (nested forms too) and the appearance
streams of comments and form fields, and lists resources (pictures and forms, fonts, graphics states, patterns, shadings, colour
spaces, property lists) that the content never names. Removal gives the page (or form) its own copy of the resource dictionary
without them, so a dictionary shared with other pages is never changed for those pages; the objects only they used are dropped when
the file is written. Deliberately conservative: a page whose content cannot be parsed, a page whose resources are inherited from
the page tree, and any page where a drawn form or Type 3 font has no resources of its own (it would use the page's) are left alone;
inline images keep colour spaces. Tests (`tests/engine/unused-resources.test.ts`, 6): listing counts; raw-byte carving through all
filters proves the unused pixels are gone and the drawn pictures stay; qpdf --check; poppler renders byte-identical before and after;
object-stream files; a page with unreadable content; shared resource dictionaries; forms that inherit page resources.
Limits: this is name-based, not a proof that a picture is semantically unused (a name built by other means does not exist in PDF, but
a producer that relies on non-standard behaviour could be mis-judged); it does not cover pictures held by other structures (patterns
whose content draws pictures are treated as used if named); it is opt-in in the Hidden data dialog, not automatic.

**Embedded fonts (findings).** Using reportlab-made DejaVu subsets inspected with python fontTools and pikepdf: the subset keeps
outlines for every character the producer included (reportlab keeps the whole ASCII range, so letters of a secret are not
identifying), glyph names are `glyphNNNNN` (post format 3, no readable names), and `ToUnicode` maps one entry per code, not in text
order, so no word or sentence can be read from either. **But** characters used only by removed text (the fixture uses Armenian and
Greek letters) remain in the font program and in `ToUnicode` after redaction. Paperwright does not rewrite font programs or
`ToUnicode` maps, so it now emits the warning `redact-font-outlines` whenever text is removed from a page that uses an embedded
font. That is a recorded residual risk, not secure removal. `tests/engine/redact-fonts.test.ts` pins this behaviour.


## Watermark removal by direct selection (default; Linux-tested, Windows Electron not yet verified)

The owner asked (2026-12-13) for watermark removal to work like selecting an object in a drawing program, with no document-wide
scan first. **Remove watermark** in the page toolbar now enters a selection mode at once; the automatic search below is kept as
the panel's optional **Find watermarks automatically…** and is never run unless asked.

*Engine* `src/engine/edit/watermark-pick.ts`: `listPageMarks(doc, page)` lists everything one page draws that can be clicked:
each text block (consecutive runs of one style and angle inside a `BT…ET`), picture, inline picture, painted shape, form XObject
use and, recursively (up to 8 levels, cycles refused), what each form draws, plus every annotation except links, pop-ups and
widgets. Each entry has its exact outline on the page as shown (a turned rectangle for turned text, pictures and forms; page
/Rotate applied), opacity, angle, paint order, nesting depth and parent, whether the file marks it as a watermark, and whether it
can be removed (with the reason). Runner tasks `mark-list` (per page, cached by document state) and `mark-matches` (counts on the
page and in the document, and how many places draw the form involved: run only after a click).
Operation `{ kind: 'remove-objects', page, ids, scope: 'selected' | 'page' | 'document', forms: 'instance' | 'all' }`. A match is the
same words / picture data / form data / shape bytes / annotation appearance at the same angle as shown, with each page's /Rotate taken out (±2°), opacity (±0.05) and size (±10%).
For something inside a form drawn in several places, `instance` copies the form chain for the clicked place only (new resource
names point that one `Do` at the copies) and edits the copy; `all` edits the form itself. For a whole form, `instance` removes this
`Do` and `all` every `Do` of that form in the document. Removal range: the outermost `q…Q`, marked-content or `BT…ET` block holding
only the object, if removing it cannot change later content (state it sets is restored by a `Q` or set again before the next
paint; `gs` and `cm` never count as set again); otherwise, for text, only the showing operators (`'` becomes `T*`; `"` is refused);
otherwise refused. Every changed content stream (page or form) is checked like the automatic removal: everything else it shows
must be identical (resource names of copied forms are mapped back), or the whole operation fails and nothing is changed. Then
unused resource entries are dropped, other pages' unused listings of removed pictures/forms too, then unreachable objects.
An opaque picture covering at least half the page (a scan) is listed but refused, with the explanation that a mark in its pixels
cannot be removed without guessing what is beneath; a clipping path that is also painted is refused.

*Interface* `src/renderer/viewer/watermark-pick-layer.ts` (SVG outline layer per page, in page units so it follows zoom; hover
outline, click selects, Shift/Ctrl+click adds or removes, Esc clears; when several objects are under the click a list next to the
pointer names each, topmost first, with how deep inside drawing groups it is) and `src/renderer/components/WatermarkPickPanel.tsx`
(selected objects with opacity/angle/notes, Remove: selected / matching on this page / matching in the whole document with counts,
"only where I clicked / everywhere it is drawn" for shared groups, live preview switch, Clear, Find automatically, Done). The
removal is worked out on a copy in the worker after each selection (if it would be refused the reason is shown and Remove is
disabled); the preview of the result is off by default, turned off again on every new selection, and drawn in the panel, never
over the page (it used to be laid over the page, which made the selected object look removed: owner report on Windows,
24a47c3; regression `watermark-pick-ui` "selecting a picture or shape among overlapping ones", scales 1 and 1.5, which checks
the page canvas pixel for pixel through every choice of a five-object stack and the file bytes). An opaque, upright object the
file does not mark shows "This does not look like a watermark (opaque, upright picture|text|shape). It is only selected; nothing
changes unless you press Remove." (testid `wm-ordinary`). A click picks the topmost object; if it is the only thing its drawing group draws, the
whole group is picked instead. The mode is off while the view is turned (as the other editing layers).

*Tests.* `tests/engine/watermark-pick.test.ts` (11): turned outline and paint order, page rotation, scan refusal, selected / page
/ document reach, state-leaking watermark block, overlapping objects, shared template one place vs every place, two-level nested
forms, whole watermark form one use vs every use (form gone from file), annotations. Oracle: twin documents built without the
mark must render pixel-identical (poppler); words gone from the decompressed file. `tests/browser/watermark-pick-ui.test.ts` (4,
real Playwright mouse events in Chromium): no search or "Looking for watermarks…" on entry; hover outline is turned and a point
inside the bounding box but off the text outlines nothing (fault-injected: making hit-testing use bounding boxes fails it); click,
preview without the red ink, document-wide removal after zooming, Undo/Redo/Save, reopen in a fresh app; overlap list choosing
the watermark beneath body text; nested shared form one place then every place; page with /Rotate 90 over a scan (scan refused
with its reason), Shift+click two marks. The Electron watermark tests now reach the automatic search through the panel.
*Not yet verified:* the real Windows Electron app (handed to the Windows acceptance thread), other readers, very large pages
(listing stops at 5000 objects per page and says so), shadings painted with `sh` (not selectable), soft-masked groups as a
whole, optional-content visibility (hidden layers are still listed).

## Watermark removal (Linux-tested)

`src/engine/edit/watermark.ts`; operation `remove-watermarks` (ids chosen by the reader); `findWatermarks` is a read-only runner task.
Removal deletes drawing instructions from the page content, then the resource entries only they used; the objects only those used
(a picture, a form, a font, a graphics state) are dropped when the file is written. Nothing is covered with a rectangle.

*Evidence and confidence.* `certain`: marked content `/Artifact` with `/Subtype /Watermark`, or a Watermark annotation.
`likely`: an optional-content layer named "watermark", or one text/picture/form drawn on most pages (or three or more times on a page)
that is translucent, set at an angle, or covers over a quarter of the page. `ambiguous`: a single translucent and slanted (or page-sized)
drawing. Only `certain` ones are ticked in the dialog at the start; the rest are the reader's explicit choice, with a before/after preview
of a page. Headers, footers, page numbers and small opaque logos are never offered. Unmarked drawings are only taken as a unit when an
outermost `q…Q` block holds exactly that one thing; text next to a mark is never swept up (a group of several text blocks needs each to be
slanted or translucent).

*Safety.* Before changing a page the engine records everything the page shows (every text run with font, size and position; every drawn
object) and after removal requires that all of it except the removed ranges is identical, else it restores the page and refuses. A marked
watermark whose instructions set colour, font or transform outside a `q…Q` (state that later content may depend on) is listed as not
removable and refused. Pages whose content cannot be parsed are skipped with a note. Signed and encrypted documents follow the existing
editing rules.

*Verification (independent).* Each fixture is also built without the watermark; after removal poppler renders the pages pixel-identical to
that twin (and a precondition proves the watermark was visible). Raw carving through every filter shows the watermark words or picture
pixels are gone from the file. Producers other than Paperwright's builder: pikepdf overlays (form objects) and pypdf merged pages (both with
reportlab-made translucent diagonal text). Browser test: dialog, preview canvases, Remove, Undo, Redo, Save, reopen in a fresh application.

*Not covered / limits.* Watermarks baked into a form or picture that also holds real page content; watermarks only inside forms the page
draws (only the page's own content and watermark annotations are searched); tiled watermarks made of many different shapes; any
watermark applied as a pattern fill or soft mask; vector-shape watermarks without an `/Artifact` marker (they are classed `shape` only when
marked). Heuristic detection can be wrong in both directions, which is why unmarked ones are never removed without a choice.
No Acrobat, Word or InDesign corpus was available, so real-world producer variation is untested.

## Redaction: embedded-font residue is now a refusal

After redaction, characters that the removed text used in an embedded font and that no other text in the document shows with that font
would remain in the font file (and its ToUnicode map). Paperwright cannot rewrite font programs, so the redaction is **refused**
(`edit-refused-font-residue`, nothing changed) unless the reader accepts the known residue explicitly (`keepFontShapes`; the application asks
"Redact anyway?"). Accepted redactions carry a `redact-font-outlines` warning. This replaces the earlier always-on warning. Characters all of
which still appear elsewhere in the same font do not trigger it. The check looks at page text only: a character used only by a form or comment
counts as residue (more refusals, never fewer). Tests: `redact-fonts.test.ts`, `redact-font-ui.test.ts`.

## Adversarial set 4 and the stamps UI flake

`redact-adversarial4.test.ts` (8): junk before the header and after the last `%%EOF`; a secret in a comment between objects; an orphan object;
a superseded object; wrong `/Length` and wrong xref offsets (recovery mode); three revisions; the title in an earlier revision; an older
object stream with trailing data; a page tree that loops (pdf-lib cannot even write it, so it is a later revision of the page tree node).
Each case ends clean (independent recovery) or refused; the test does not require which, and records only that the secret is never left.
Root cause of the intermittent stamps UI failure: the picture stamp is armed asynchronously after the file is read, and a later tool choice
could be overwritten by that late completion (and the test waited on a 'stamp' layer that already existed). Fixed in the application
(stale completions are ignored; the Stamp control exposes `data-armed`) and the test waits for it; 16/16 consecutive runs pass.

## Watermarks inside form XObjects (Linux-tested)

`watermark.ts` now scans a page as nested scopes: the page content and every indirect form XObject it draws with `Do` (own /Resources
required, depth < 6, cycle guard, each form scanned once and cloned per use so shared templates are edited once). A form that holds real
content is never offered whole; only its mark-like inner units are. A form whose every paint is translucent/slanted/marked is offered whole
and suppresses its inner units. Signatures carry a style suffix so upright opaque body text with the same words never joins a faint copy.
Removal rewrites the form stream, re-checks the "every other text run and drawn object is unchanged" invariant for that form (restore and
refuse otherwise) and prunes the form's private resources. 11 tests (`watermark-forms.test.ts`: per-page, shared, reused six times, two
levels, /Matrix rotation, heuristic, real-only forms not offered, forms without resources not searched, self-drawing form, same words in
body text, annotations preserved) compare pixel-for-pixel with a twin built without the watermark and run `assertUnrecoverable`; a browser
test covers dialog, Undo/Redo, Save, reopen. NOT claimed: complete compatibility. Not found: forms without own /Resources, forms only
reached from annotation appearances, pattern/soft-mask/unmarked vector watermarks, watermarks baked into pictures or into forms that hold
real content.

## Redaction: embedded TrueType fonts are scrubbed (Linux-tested, not claimed secure)

`font-scrub.ts`. When redacted characters are used by no remaining text, a supported font is rewritten instead of refusing: the glyph
outlines are emptied (glyf/loca rebuilt, hmtx zeroed, glyphs that a kept composite glyph needs stay), the cmap loses those codes (formats 4
and 6 rebuilt, checksums and head adjustment recomputed, `post` reduced to format 3, GPOS/GSUB/kern/hdmx/DSIG dropped), the font's ToUnicode
entries and /Widths or /W entries are removed. Supported: /FontFile2 TrueType used by a simple /TrueType font or an Identity-H Type0 font
(CIDToGIDMap Identity or stream), program referenced by exactly one descriptor, font object indirect. Everything else (CFF/OpenType, Type 1,
shared programs, direct fonts, unresolved codes) is still refused unless the user accepts "Redact anyway". Tests (`redact-fonts.test.ts`,
4): simple and Identity-H fixtures checked with fontTools (outline count down, still loads), pikepdf (ToUnicode no longer maps the characters),
qpdf --check, text extraction, and a pixel-identical render of the kept line; a shared-program fixture still refuses. Limits: nothing
checks other copies of the same font (e.g. in another embedded file), names in the font `name` table, or glyph shapes reproduced by other
glyphs. OCR/forensics beyond these checks is untested, so redaction is still NOT claimed secure.

## Redaction: CFF, OpenType and Type 1 font scrubbing; text drawn elsewhere (Linux-tested, not claimed secure)

`font-cff.ts`, `font-type1.ts`, dispatcher in `font-scrub.ts`.
- **CFF** (/FontFile3 Type1C, CIDFontType0C, OpenType): removed glyphs' charstrings are overwritten in place with `endchar` bytes of the same
  length (no offset moves), subroutines no remaining glyph can reach are overwritten with `return`, charset names are cleared (format 0) or,
  for composite (Identity-H) fonts, replaced by one standard range, unused custom strings are overwritten; OpenType also loses the glyphs
  in cmap/hmtx/post and optional tables. Refused: glyphs built with the old accent form of endchar, computed subroutine numbers, name-keyed
  fonts in simple PDF fonts with a compressed charset, predefined charsets, several fonts in one file.
- **Type 1** (/FontFile): eexec decrypted, glyph entries deleted (name included), unreachable subroutines replaced by `return`, `/Encoding`
  lines in the clear text dropped, re-encrypted, Length1/2/3 updated. Refused: PFB segments, ASCII-hex eexec, `seac` accents that need a
  removed glyph, a PDF encoding that does not name a glyph a remaining character uses.
- PDF side: ToUnicode entries, /Widths or /W, `/Differences` names (set to /.notdef), `/CharSet` and `/CIDSet` bits of the removed characters.
- **Never damage other drawing:** characters drawn by any form XObject (including nested ones and annotation appearances) or tiling pattern
  count as still shown, so their glyphs stay; a drawing without resources that sets text, an unreadable stream, or a font named by the
  AcroForm /DR makes the font "locked" (not rewritten; refusal unless "Redact anyway"). The leak check now also reads annotation appearances
  through the fonts (text in an embedded font was invisible to it before).
- Tests (`redact-font-programs.test.ts`, 10; `redact-fonts.test.ts`, 6): real fixtures from pdflatex (Charter, Type 1), xelatex (Inter, CFF)
  and an OpenType subset; independent checks with fontTools (CFF/Type 1 charstrings, cmap), pikepdf (ToUnicode, Differences, CharSet), qpdf,
  text extraction, `assertUnrecoverable`, pixel-identical kept line; form/nested-form fixtures keep every glyph and render the same copy;
  annotation-appearance copy refuses; AcroForm /DR and shared programs refuse; a file with an earlier revision leaves one font program.
- Also fixed: pdf-lib reads the whole backing buffer of a JPEG, so `Buffer` views (pooled) failed with "SOI not found" depending on
  allocation history; engine embeds now copy such views (test fixture fixed the same way).
- NOT claimed: secure redaction. Not covered: fonts used by Type 3 glyph procedures, fonts inside embedded files, CFF2/variable fonts,
  glyph shapes reproduced by other glyphs, producer names or font-name hints, OCR of every surviving glyph combination.

## Watermarks that are pictures (Linux-tested)

- **Separately stored marks** are found and removed whole: pictures drawn through a soft mask or a blend mode other than Normal count as
  soft (a new "soft" signal beside transparency), a flat-coloured picture whose outline is only its soft mask is a "stencil picture"
  (the usual output of watermarking tools; evidence `stencil-picture`, likely when repeated or tiled, otherwise ambiguous and never
  pre-ticked), inline pictures and pictures inside shared forms work as before. A lone small upright stencil (a logo) is not offered.
- **Removal is exact:** the drawing instructions go, then the picture and its mask leave the file. Resource entries that other pages list
  without drawing (a shared resource dictionary) are swept too, otherwise the removed picture would stay in the file. Tests compare the
  JPEG scans' raw bytes with pikepdf (never re-encoded), the other pictures, text and annotations, render against a twin built without
  the mark, search the file for the mask data, and cover Undo/Redo/Save/Reopen in the app.
- **Baked-in marks are not touched.** When a page is mostly one opaque picture, the dialog says that a mark inside that picture's own
  pixels cannot be removed (it would mean guessing the picture beneath it, which Paperwright does not do) and that pictures are never
  altered by watermark removal. Only marks stored apart from the picture are listed. No reconstruction, inpainting or re-encoding exists
  in Paperwright, and none is described as lossless removal.
- NOT claimed: complete compatibility. Not found: marks made by patterns, soft-mask graphics states over whole groups, shading fills,
  marks inside pictures that also hold real content, pictures reached only from annotation appearances. The dialog now shows every note.


## Optimize file size (MASTER-VISION section 10) — implemented, Linux-tested

**Where:** `src/engine/edit/optimize.ts`, op `optimize` (presets lossless / standard 150 dpi / small 96 dpi / custom 36–1200 dpi), toolbar **Optimize…** with a dialog that shows the resulting size per preset before anything is applied. One undoable step; refused when the result would not be smaller.

**What it does:** merges byte-identical Image XObjects (dict + bytes compared in full, references rewritten); recompresses Flate/unfiltered streams; reduces raw-sample pictures (Flate/uncompressed, 8 bpc, Gray/RGB/CMYK) whose placed resolution exceeds 1.5× the target, by area averaging, and reduces their SMask in step.

**Verified (Linux):** qpdf --check, pikepdf/pdfimages pixel sizes, poppler renders, extracted text equal, LaTeX document fonts/pages unchanged, JPEG kept byte-for-byte, browser test with Undo/Redo/Save/reopen.

**Limits (recorded, not hidden):** JPEG, JPEG 2000, JBIG2 and CCITT pictures are never recompressed (no encoder available offline) and are reported as kept; pictures with Decode, Mask, stencil masks, predictors or several filters are kept with a reason; picture use is tracked through page content and forms only, so pictures listed in unscanned resources keep full size; font programs are deliberately not merged (would defeat per-font redaction scrubbing). No batch mode yet. Windows: not verified.

## Accessibility (MASTER-VISION section 12) — implemented, Linux-tested; NOT a PDF/UA validator

**Where:** `src/engine/edit/accessibility.ts` (inspection, read-only), `accessibility-fix.ts` (remediation, op `accessibility`), toolbar **Accessibility…** (`AccessibilityDialog.tsx`).

**Inspection (automated):** tagged flag (MarkInfo), ParentTree, document language (and its form), title and "show title", tag types against the standard set and the role map, headings (skips, first level, H mixed with H1–H6, empty), pictures/figures and formulas (missing or placeholder-looking alternative text, pictures tagged as something else), lists and tables (children, header cells, Scope, irregular rows), untagged text and pictures, marked content no tag refers to and tags pointing at missing content, replacement text that no longer matches what is drawn, links and form fields (tag membership, tooltip label), tab order, fonts not embedded or not mappable to text, image-only pages (OCR is not available), long documents without bookmarks, and a per-page reading-order heuristic (a tag that follows another but lies wholly above it in the same column) plus a note where the tag order differs from the drawing order. Every finding has severity (error/warning/info), page, the tag it is in and which remediation applies. The report always lists what only a person can judge (`review`) and states that it is not a PDF/UA or WCAG result.

**Remediation:** document title, language, title-bar flag (the XMP `dc:title` is kept in step when the packet has one); alternative text on a tag; tag type changes only between types that can stand for the same content (P/H/H1–H6/Span/Figure/Caption/cells…; containers only among containers), header Scope; moving a tag among its siblings (references only; content is never touched); repair of MarkInfo, page tab order and a full ParentTree rebuild (refused when marked content lives in form XObjects, when two tags claim the same content, or when a tag is a direct object). Field labels reuse the form editor's tooltip change. Each change is one undoable edit.

**Preservation:** tests run rotate, crop, resize, lossless optimize, replace text, edit text, fill form, insert page, redact, delete page and extract on tagged documents and check, with pikepdf walking the tree and ParentTree independently, that the tags, language, title, flag and parent tree stay consistent (only the pages' own tags go with a deleted page). Removing document metadata (Hidden data) removes the title; the inspection then reports it.

**Independent checks used:** qpdf --check, pikepdf (tag tree and ParentTree walked separately from Paperwright's reader), pdfinfo (Tagged, Title), pdftotext (text unchanged), poppler renders (pixel-identical after remediation), and a real tagged export from LibreOffice (headings, captions, table, list, pictures, custom role map). **No complete PDF/UA validator (veraPDF, PAC) is available offline here, so no file is claimed PDF/UA compliant and Paperwright never writes the PDF/UA identifier.**

**Not implemented (recorded):** checks inside form XObjects; XFA; OCR; PDF/UA identification and the XMP/Info consistency rules beyond the title; screen-reader testing (NVDA/JAWS/VoiceOver) and keyboard-navigation testing of the Paperwright interface itself. The test fixtures are hand-built (TeX Live 2023 does not tag) plus the LibreOffice file (those tests are skipped when pandoc/soffice are missing). Windows: not verified.


## Preflight and print production (MASTER-VISION section 13) — implemented, Linux-tested; NOT a PDF/X or PDF/A validator

**Where:** `src/engine/edit/preflight.ts` (inspection, read-only; `EditRunner.preflight`), `print.ts` (remediation, op `print`), toolbar **Preflight…** (`PreflightDialog.tsx`). Profiles: general print, PDF/X-1a, PDF/X-3, PDF/X-4 requirements (they change finding severities only).

**Inspection:** fonts (embedded / subset / Type 3 / embedding-restriction flag), colour (Device RGB/CMYK/Gray, Lab, ICC with header parsing, spot and registration colours, patterns, shadings, images), output intents (profile validity, class, colour space, identifier), page boxes (inherited MediaBox/CropBox, TrimBox/BleedBox/ArtBox nesting, bleed size, mixed sizes, UserUnit), transparency (CA/ca, blend modes, soft masks, groups), overprint, picture resolution (placed ppi through the transformation matrix, also inside forms and annotation appearances), hairlines, total ink (vector CMYK and raw Flate CMYK pictures), transfer functions, PostScript XObjects, OPI, JavaScript, layers, embedded files, form fields, trapping flag, file ID, title, version. Every finding has severity, page and, where Paperwright can fix it, the matching action.

**Remediation (each one undoable edit; page content is not altered):** set/remove page boxes (nesting validated), define bleed (set the bleed box, or enlarge the page around the trim; no artwork is invented), add trim marks / registration marks / colour bars (registration colour or black, drawn as Artifacts outside the bleed), record an output intent from a user-supplied ICC profile (profile bytes stored unchanged; no colour conversion), remove output intents, set the Trapped flag.

**Verified (Linux):** hand-built defect fixtures with exact inventory values, real pdfTeX PDF/X-1a/3/4 files (no error/warning findings), corpus and LibreOffice documents, qpdf --check, pikepdf and `pdfinfo -box` for boxes, SHA-256 of the stored profile, poppler renders (original content pixel-identical), `pdffonts` agreement on non-embedded fonts, tagged documents stay accessibility-error-free after marks, browser test with Undo/Redo/Save/reopen.

**Not claimed / not implemented:** no PDF/X or PDF/A validator (veraPDF, Acrobat preflight, callas) is available offline, so **no file is claimed PDF/X or PDF/A conformant and Paperwright never writes the PDF/X identification (GTS_PDFXVersion, XMP pdfxid)**; a file's own claim is reported as a claim. The PDF/X rules checked are a subset. No RGB→CMYK conversion, no transparency flattening, no font embedding or replacement, no invented bleed artwork, JPEG pictures are not decoded for ink coverage, overprint is not previewed, encrypted files are refused. PDF/A inspection/creation not started. Windows: not verified.


### Accessibility follow-ups (section 12, second checkpoint) — implemented, Linux-tested

**Tagging an untagged document** (`accessibility-tag.ts`, action `tag-untagged`, button **Tag the document**): text objects become paragraphs (lines close together and of one size are joined into one paragraph), pictures become Figures (alternative text is left for a person), vector drawings and empty or decorative text become artifacts, Link and Form tags refer to the annotations (OBJR, StructParent, tab order), MarkInfo, the Document element and the ParentTree are written. Only marked-content brackets are inserted around existing drawing instructions: poppler renders are pixel-identical and extracted text is equal. With "guess headings", text clearly larger than the body size becomes H1–H4 (stated in the result as a guess). Refused when the file already has tags, when marked content already carries identifiers but there is no tree, or when brackets would cross a text object or saved state. The result states that the tags come from layout: lists, tables, columns, true reading order and picture descriptions need a person.
**Link and Form tags** for an already tagged file (`tag-annotations`); **table header associations** (`table-headers`: header cells get IDs, an IDTree is written, data cells get Headers; handles ColSpan/RowSpan, multi-level headers, row and column headers; the inspection warns when a complex table lacks them); **language of a passage** (`set-language` on one tag; the inspection reports tags whose text is mostly Cyrillic, Greek, Arabic, Hebrew, Han, kana, Hangul, Thai or Devanagari while the document language is another one, and never guesses which language); **mark as decoration** (`mark-decorative`: the picture's marked content becomes an Artifact, its tag is removed, the ParentTree rebuilt); **colour contrast** (text with a plain RGB/grey/CMYK colour against the white page, WCAG 4.5:1, 3:1 for large text; text over shapes or pictures is listed as not judged).
**Verified (Linux):** qpdf, pikepdf reading tags and ParentTree separately from Paperwright, pdftotext, pdfinfo (Tagged), poppler renders, the corpus (LaTeX, LibreOffice and others), a LibreOffice multilingual export (tagged and untagged), preservation across rotate, crop, optimize, insert, delete, redact and print marks, browser test with Undo/Redo/Save.
**Still NOT done / not claimed:** no PDF/UA validator is available offline, so nothing is claimed PDF/UA; lists and tables are not inferred from layout; links are not joined to their words; contrast over backgrounds, gradients and pictures is not computed; checks inside form XObjects; screen-reader (NVDA/JAWS/VoiceOver) and keyboard testing of the interface; Windows: not verified.

### Intermittent test failures (investigated)
`visual-stability` "twenty quick edits and undos…" and the `page-setup` crop "no page flashed blank" started their measurement before the page that picking a thumbnail scrolled to had been drawn, so a page not yet drawn counted as a flash. Both now wait for a complete view first (assertions unchanged); the visual-stability file passed 6/6 repeats, the crop file 6/6. The `bookmarks-ui` "adds a bookmark" timeout could not be reproduced in 20 runs (alone and under load); it stays open.

## PDF/A inspection and preparation (MASTER-VISION section 13) — implemented, Linux-tested; NOT a PDF/A validator

**What it is.** `inspectPdfa(doc, bytes, profile)` (`src/engine/edit/pdfa.ts`) checks a document against a practical subset of the rules of PDF/A-1b, 2b, 2u and 3b: PDF version, encryption, file ID, XMP presence / well-formedness / packet / filters, Info↔XMP agreement (title, author, subject, keywords, producer, creator, dates), forbidden actions (JavaScript, Launch, Sound, Movie, ResetForm, ImportData, named actions other than the four page ones, catalog/page/field additional actions), optional content (A-1), embedded files (error in A-1, warning in A-2, AFRelationship in A-3), NeedAppearances / XFA, LZW, external streams, fonts not embedded, ToUnicode (2u), annotations (print flag, hidden flags, appearance streams, forbidden types), device colour without a matching output intent, ICC validity, transparency (error in A-1), transfer functions / PostScript / OPI. The dialog (File ▸ PDF/A…) lists findings and offers the fixes that are safe.

**What preparation does** (`pdfa-fix.ts`): sync-metadata (rebuilds XMP from Info, keeping other XMP blocks that declare their own namespaces), file-id, annotations (print flag, appearance, hidden flags), strip-actions, remove-embedded-files, srgb-intent (embeds the generated sRGB profile as an output intent; agrees with lcms to 1 level).

**What it never does.** It never writes `pdfaid:part/conformance`, so a prepared file is *not* declared PDF/A; a file's own claim is reported as "claims", not as verified. It cannot embed missing fonts, flatten transparency, or re-encode LZW; those findings stay. **There is no independent PDF/A validator (veraPDF) in the offline workspace**, so no conformance is claimed. pdfTeX `pdfx` output (a-2b/2u/3b) is used as a positive control and produces no errors; the a-1b control is PDF 1.5 from this pdfTeX and is correctly flagged.

**Side effects on every save.** Sources with a header older than 1.5 are saved without object streams and the header is patched back to the source version when < 1.7; `xmp:ModifyDate` / `MetadataDate` follow the Info ModDate (`touchXmpModifyDate`), so edits no longer leave Info and XMP disagreeing.

**Windows:** not verified.

## RGB to CMYK conversion with ICC colour management (MASTER-VISION section 13) — implemented, Linux-tested

**Engine.** `src/engine/colour/icc.ts` is a small colour-management module written for this project, offline: a matrix/TRC RGB source (the generated sRGB by default, or an embedded ICCBased RGB profile) → XYZ D50 → Lab → the CMYK profile's B2A table (mft1/mft2, Lab PCS), with perceptual (B2A0) and relative colorimetric (B2A1) intents and optional black point compensation computed the way LittleCMS does it for CMYK output profiles. Unsupported (refused with a message, never approximated): ICC v4 `mAB/mBA` tables, XYZ-PCS CMYK profiles, LUT-based RGB sources, device-link and named-colour profiles.

**Accuracy and the outlier.** Verified against LittleCMS 2 (PIL ImageCms) with FOGRA39L coated, 350 colours, three intent/BPC settings: every colour is within **1 ink level** of LittleCMS evaluated exactly (`NOOPTIMIZE`). The first version had one 3.8 ΔE outlier (a dark green, `[23,46,27]`, up to ~40 levels on one ink): the cause was tetrahedral interpolation of the profile's 17-point table; LittleCMS interpolates these tables multilinearly. Fixed and pinned by a test. LittleCMS's own default (optimised, resampled) transform differs from its exact one by a few levels on average, so the tests compare against the exact one and bound the optimised one separately. Bulk image conversion uses a 33-point table and stays within 3 levels (3 % of channel values allowed beyond that in the test sample).

**Operation (`{kind:'colour'}`, "Colour to CMYK…").** Converts rg/RG, cs/CS + sc/scn/SC/SCN for DeviceRGB and ICCBased RGB (and DefaultRGB), inside page content, form XObjects, coloured tiling patterns, Type 3 glyph procedures and annotation appearance streams; 8-bit RGB images (Flate/LZW/ASCII filters; soft masks kept; other keys kept) and Indexed-RGB palettes (pixels untouched); the blending colour space of transparency groups (page and form groups) becomes DeviceCMYK. Options: intent, black point compensation, "keep pure black as K and white as no ink", and optionally recording the profile as output intent (`GTS_PDFX` output-intent entry only; no PDF/X identification). Only colour operators and image samples are rewritten, so geometry, text, fonts, transparency settings and structure are untouched; text extraction is identical.

**Reported and left RGB (the result says "NOT COMPLETE"):** JPEG (DCT) and JPEG 2000 images, shadings (sh and shading patterns), uncoloured patterns, inline RGB images, CalRGB colours, RGB images with a Decode array, colour-key mask, soft-mask Matte, ≠8 bits per sample, or unusual sizes, annotation `/C` `/IC` colour entries and field default-appearance strings, soft-mask groups, unreadable content streams, forms drawn with different inherited colour spaces (the conversion refuses, changing nothing). Completeness is never claimed while any of these remains.

**Independent verification used:** LittleCMS (colour maths, vectors, palette, image samples), pikepdf's content parser (what the file now says), qpdf --check, pdftotext, pdffonts/pdfimages, poppler renders (the same pixels are inked), a real pdfTeX document with xcolor text and an RGBA PNG. Browser test: examine → convert → Undo/Redo → Save → reopen → converting again finds nothing but the reported items. Not verified: Windows; Acrobat; any press/RIP; no PDF/X validator exists offline, so no PDF/X claim.

### RGB to CMYK: extended coverage (Linux-tested; not Windows-tested)
Also converted now: **CalRGB** (a generated matrix/TRC ICC profile with Bradford adaptation from the declared white point, `colour/calrgb.ts`; compared with LittleCMS on an equivalent profile); **inline RGB pictures** that are unfiltered 8-bit (rewritten as `/CS /CMYK`; compressed, Decode-array or named/ICC inline pictures are reported and left); **axial and radial shadings** (the colour ramp of any function of type 0, 2 or 3, including stitching, is sampled 1024 times, converted, and stored as a sampled CMYK function; `/Background` converted; function-based and mesh shadings and PostScript functions are reported and left); **annotation colours** (`/C`, `/IC`, widget `/MK` `/BC` `/BG`) and **default appearance strings** (`/DA` on annotations and the AcroForm); **baseline / extended-sequential JPEG** pictures (`colour/jpeg.ts`, own decoder, checked against PIL within 1–3 levels; stored as lossless Flate CMYK, so the file grows — nothing is re-compressed with loss). Progressive, arithmetic, 12-bit, multi-scan and explicit-ColorTransform JPEGs, JPEG 2000, uncoloured patterns and soft-mask-group content are still reported and left RGB (NOT COMPLETE). Tests: `tests/engine/colour-coverage.test.ts` (8), `colour-convert.test.ts`.

#### Second extension (Linux-tested; not Windows-tested)
Now also converted: **progressive JPEG** (the decoder handles spectral selection and successive approximation; compared with libjpeg through PIL on 4:4:4, 4:2:2, 4:2:0 and greyscale files, mean error < 0.5 level, max ≤ 6; truncated or corrupt files are refused, never half-decoded); **JPEG 2000** RGB pictures with an explicit /ColorSpace (decoded by OpenJPEG, BSD-2-Clause, which ships inside `pdfjs-dist` and is therefore already part of the offline app; also works inside the app's own worker; a JPEG 2000 picture whose colour space is only inside the file is reported, not guessed); **uncoloured tiling patterns** (`[/Pattern /DeviceRGB]` becomes `[/Pattern /DeviceCMYK]` after all content has been read, so pages and forms sharing the entry stay consistent; each `scn` gets CMYK numbers); **type 4 PostScript calculator functions** in axial/radial shadings (a bounded interpreter: no loops, 100 000-step budget, anything unknown refuses); **mesh shadings** types 4, 5, 6 and 7 (vertex colours converted, coordinates and flags copied bit for bit; with a Function the ramp is sampled instead). Left, reported as NOT COMPLETE: function-based (type 1) shadings, JPEG 2000 with alpha, an index, a non-RGB model or no /ColorSpace, JPEGs with an explicit ColorTransform, mesh data that does not parse, compressed inline pictures, and **content inside soft-mask groups — deliberately**: a luminosity mask is computed in its group's colour space, and converting that content to CMYK would change the mask and therefore the page's appearance.
**Measured (Linux, 2 cores, 1600×1200 photo, `scripts/measure-colour.mts`):** converted pictures are stored losslessly with PNG row prediction. JPEG 192 KB → 2.5 MB (13×), progressive JPEG 175 KB → 2.5 MB, JPEG 2000 469 KB → 2.7 MB (5.8×); 1.1–2.5 s per 1.9 megapixels for JPEG, 5.5 s for JPEG 2000 (first call also loads the decoder); mean ink difference against LittleCMS 0.12–0.23 of 255 (p99 ≤ 3, max 19). Text-only and vector documents: 0.98–1.00× size, 60–260 ms. The dialog states the growth before converting. A real alternative for huge photos (re-encoding as CMYK JPEG) is lossy and is not offered.
**Clean state for flattened pictures:** each flattened picture is laid down under a graphics state with overprint off, no soft mask, Normal blend and full opacity, so overprint or masks set earlier on the page cannot make the covered content print through.

### What stays under a flattened area
Flattening covers; it does not remove. Opaque text, pictures and shapes painted before a flattened picture and overlapping it stay in the page content under the opaque picture: they print once, look the same and (for text) stay findable and copyable. The flatten report counts them per page ("up to N … are still in the file underneath the new picture … not redaction"). The count is generous (bounds, not exact hiding). Translucent objects themselves are made invisible (text as render mode 3, the rest deleted). Never use flattening to hide information; use Redact (with its documented limits).

## Flatten transparency (MASTER-VISION section 13) — implemented, Linux-tested; NOT a PDF/A or PDF/X conversion
`src/engine/edit/transparency.ts`; op `{kind:'flatten-transparency', pages|null, dpi, rasters}`; runner task `flatten-inspect` (report, and with `jobs` the one-page documents to render); `TransparencyDialog` ("Flatten transparency…" in the comment/print toolbar).
Design: the page content is scanned (graphics state with `q/Q/cm/gs`, paths, text runs, pictures, inline pictures, shadings, forms and patterns, recursively through resources). A paint is *transparent* when opacity (`ca`/`CA`) is below 1, a blend mode other than Normal/Compatible or a soft mask is in force, a picture has `/SMask` or `/SMaskInData`, or a form/pattern uses any of these. Transparent paints whose generous boxes touch are grouped into at most 8 regions per page (more are merged). For each region the caller renders a one-page document (page box = the region snapped to the viewer's pixel grid, content cut after the region's last transparent paint, no rotation or annotations), in the application with pdf.js, in tests with poppler. That picture (device RGB, Flate) is placed after the region's last paint; the transparent paints themselves become invisible: shapes/pictures/forms are removed, text keeps its operators under `Tr 3` (so it stays findable, invisible), and the transparency entries are taken out of the graphics states (`gs` operators rewritten or dropped); unused transparent ExtGState/XObject/Pattern entries and the page transparency group are removed. Regions above 24 megapixels are lowered in resolution and say so.
Safeguards: a page is refused (and left unchanged, reported) when its drawing instructions are unbalanced, cannot be read, use a user unit ≠ 1, have too many transparent objects, or the matrix where the picture goes cannot be reversed; sizes of the supplied pictures are checked against the plan; the result is scanned again and says NOT COMPLETE when transparency remains on unselected/refused pages or in annotations (annotation appearances are counted, not flattened). It never claims PDF/A or PDF/X conformance.
Costs, always reported: inside a region everything painted so far is pixels at the chosen dpi (the vector originals stay underneath, covered); a transparent drawing group loses its searchable text; colour in the pictures is device RGB (do Colour to CMYK first when the result must be CMYK — flattening after conversion would put RGB pictures into a CMYK document, which the result states).
Tests: `tests/engine/transparency.test.ts` (9: poppler before/after at 300/200/100 dpi on a 3-page fixture with alpha, stroke alpha, blend mode, luminosity soft mask, soft-masked picture and a translucent drawing group, with a blank-picture fault injection to prove the comparison detects wrong content; pikepdf walks all resources for anything transparent; qpdf --check; pdftotext; unselected pages byte-identical; refusals) and `tests/browser/transparency-ui.test.ts` (real pdf.js rendering, Undo/Redo/Save/reopen). Not verified: Windows, other renderers, knockout/isolated group subtleties, Type 3 fonts with transparency, transparent annotation appearances (reported only), tiling patterns that are themselves transparent are removed only when unused, very large pages.
