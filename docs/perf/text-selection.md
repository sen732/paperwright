# Text selection accuracy: causes, fix and measurements

**Linux, headless Chromium (Playwright). NOT Windows, NOT real Electron.** One run each. Reproduced from the owner's report
("dragging slightly downward can extend the selection several lines; the number of lines varies"). The owner's screenshot
was not available to the assistant, so the cause was established by measurement, not from the picture.

## Method
`tests/browser/selection-probe.ts` drags in real Chromium over PDFs with known text (`tests/support/text-fixtures.ts`),
then compares the browser's actual selection (which lines it covers, the exact string it would copy) with the line the
pointer is really over, taken from the rendered text spans' own boxes. "Overshoot" = last selected line minus the line the
pointer was on (positive = the selection ran past the pointer).

## Before the fix (commit 8d7b93c), pointer 12 px or so below or above the anchor line
| layout (12 pt unless noted) | worst overshoot |
|---|---|
| Helvetica, leading 14 (text boxes touch) | 0 |
| Helvetica, leading 24 | 21 lines (selection ran to the end of the page) |
| Times 11/13, one run per word | 12 lines |
| justified, one run per word, 16 | 15 lines |
| centred, 18 | 17 lines |
| Courier 10/12, small print 8/9 | 1 |

The amount depended on the layout (how much empty space lay between lines and how many lines followed), which is why it
looked unpredictable.

## Causes
1. **Gaps resolve to the end of the layer.** The text layer is absolutely positioned spans with empty space between
   them. A drag ending over that space is over the layer itself, not over a span; Chromium resolves the selection end to the
   end of the layer's content. Layouts whose line boxes touch (tight leading) never expose the gap, so they looked fine.
   pdf.js's own viewer avoids this with an inert `endOfContent` element and a `selecting` state; Paperwright's text layer
   lacked both.
2. **Rotated pages had a text layer of the wrong shape.** pdf.js lays text out in unrotated page coordinates and expects
   the layer to be that size and then turned to match the drawn page. Paperwright copied only the spans onto a layer that
   filled the rotated page box, so on a page rotated by the file (/Rotate), by Paperwright's own Rotate edit, or by the view
   rotation, the invisible text did not line up with the visible text. (An old test helper assumed pdf.js turned the layer
   itself; it did not, and it only compared widths.)
3. **Empty margins froze the selection.** With cause 1 fixed alone, a drag that left the text sideways (past the end of a
   line) stopped updating until the pointer returned to text.

## Fix (real DOM selection throughout; clipboard, search and accessibility unchanged)
- `src/renderer/viewer/text-selection.ts`: `TextSelectionGuard` (one per viewer, event delegation). While a drag is in
  progress it marks the affected text layers `selecting`, which stretches the inert `endOfContent` over them so gaps no
  longer resolve to the end of the page. When the pointer is over empty space it moves only the selection's end to the
  nearest text (the line level with the pointer, clamped to its start or end; page start or end in the gutter between pages)
  with `Selection.extend`. Nothing is marked outside a drag, so double-click and new selections work normally.
- `src/renderer/viewer/page-view.ts`: each text layer ends with `endOfContent` (kept through re-renders and edits); the
  layer takes the unrotated page size and `data-main-rotation`, and `styles.css` turns it to match the page.
- Also found while investigating: `DocumentViewer.relayout` read `clientWidth` once per page (forced re-layout, quadratic on
  long documents); now read once.

## After the fix
Same sweep (`.scratch` script, ten drags per layout from 12 px above to 22 px below the anchor line), final code: worst
overshoot **0** for Helvetica 12/14 at device pixel ratios 1, 1.25 and 1.5, Helvetica 12/24, justified, centred and large
type. It reads 1 for Times word-by-word, Courier and small print, and both are measurement artefacts rather than runaway:
for an upward drag the anchor line itself is part of the selection (selected lines 5-6 with the pointer on line 5 is
correct), and one sample was taken before the next animation frame had moved the selection end from line 6 to the nearer
line 7 while the pointer sat in a gap. The regression tests judge this properly (see below). Before: up to 21.

The new test file fails against the old code with the original symptom (for example "selection reaches line 22 but the
pointer is at between lines 4/5") and passes with the fix.

## Tests (`tests/browser/text-selection.test.ts`, 29)
Small up and down moves across ten layouts (tight, loose, double spaced, one run per word, monospaced, justified, centred,
right aligned, small print, large type); partial line, double and triple click, multi-line drags with the exact copied
text and Ctrl+C; keyboard selection; zoom levels; device pixel ratios 1.25, 1.5, 2; a scrolled later page; pages stored
rotated 90, 180, 270; view rotation; layer housekeeping (only touched pages marked, cleared on release, searchable
text intact, endOfContent last); selection after a duplicate and after a permanent rotation edit; CPU load.

## Not verified / limits
Windows and real Electron; right-to-left and vertical-writing text (offsets fall back to the nearer end of the run); text
runs that overlap each other; keyboard selection extension was only checked for staying local, because headless Chromium does
not always place a caret in a read-only layer; pages with highly unusual reading order are selected in DOM (content-stream)
order, which is what is copied.
