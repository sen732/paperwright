# After: in-place update and editing worker (working tree, uncommitted; baseline commit cd60f38)

**Linux, headless Chromium (Playwright), 1280x800, DPR 1, one run each; NOT Windows, NOT real Electron.** Script:
`PW_TIMING=1 node --import tsx tests/browser/stability-baseline.ts <pages>`. Frame times include the test machine's load.

## 60-page book (compare `flicker-baseline-cd60f38.md`)
Blank page frames 0, blank thumbnail frames 0, viewer hosts rebuilt 0, page/thumbnail elements recreated 0 for rotate, delete
and redo (1 for duplicate and undo: the new page), focus kept, no anchor-page jump.

## 300 pages
| op | blank page | blank thumb | hosts rebuilt | pages created | longest frame ms |
|---|---|---|---|---|---|
| rotate | 0 | 0 | 0 | 0 | 117 |
| duplicate | 0 | 0 | 0 | 1 | 50 |
| delete | 0 | 0 | 0 | 0 | 100 |
| undo | 0 | 0 | 0 | 1 | 100 |
| redo | 0 | 0 | 0 | 0 | 117 |

## 977 pages
Before the layout fix below, the viewer's synchronous commit took about 950 ms (duplicate and redo showed 850-933 ms
frames). Cause: `applyLayout` read `content.clientWidth` inside the per-page loop after writing styles, forcing a full
re-layout for each of 977 pages. Reading it once brought the commit to about 11-21 ms.

| op | blank page | blank thumb | hosts rebuilt | longest frame ms |
|---|---|---|---|---|
| rotate | 0 | 0 | 0 | 33 |
| duplicate | 0 | 0 | 0 | 83 |
| delete | 0 | 0 | 0 | 100 |
| undo | 0 | 0 | 0 | 117 |
| redo | 0 | 0 | 0 | 67 |

Other phases at 977 pages (single samples): pdf.js open 130-320 ms, `getInfo` +15-30 ms, `getAllPageGeometries` 190-940 ms
(asynchronous, off the commit path), thumbnail commit 30-60 ms.

## Not measured
Engine time per operation on the worker vs inline, memory over repeated edits, and anything on Windows. The 300-page
longest-frame numbers were the same before and after moving the engine to the worker, so on these simple fixtures the
engine was not the dominant stall; the worker matters for heavy documents and is verified for correctness, not yet for speed.
