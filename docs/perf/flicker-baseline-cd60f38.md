# Flicker baseline (before the in-place update) — commit cd60f38

Measured on **Linux, headless Chromium (Playwright), 60-page book fixture, 1280x800, DPR 1** with
`tests/browser/stability-baseline.ts` (per-animation-frame sampler in `tests/browser/stability-probe.ts`).
These are NOT Windows or real-Electron numbers. One run each; frame counts vary by a frame or two.

| op | frames | blank page frames | blank thumb frames | viewer hosts rebuilt | page elements recreated | thumb elements recreated | max scroll jump (px) | focus lost |
|---|---|---|---|---|---|---|---|---|
| rotate | 81 | 4 | 6 | 1 | 60 | 60 | 2850 | yes |
| duplicate | 80 | 4 | 7 | 1 | 61 | 61 | 2224 | no |
| delete | 80 | 4 | 6 | 1 | 60 | 60 | 2224 | no |
| undo | 75 | 5 | 7 | 1 | 61 | 61 | 2224 | no |
| redo | 76 | 4 | 5 | 1 | 60 | 60 | 16 | no |

## Root cause
`DocumentController.reload()` opens a new pdf.js session and `DocumentStore.replaceSession()` bumps `viewVersion`.
`ViewRegistry.sync()` treats a changed version as "stale": it **destroys the whole DocumentView** (viewer + thumbnail
strip: every canvas set to 0x0, every text layer emptied, DOM removed, selection and scroll forgotten), then builds a
new one that starts blank and re-renders everything, and finally restores zoom/page. Every edit, undo and redo
therefore blanks every visible page and thumbnail, re-renders all of them, loses the page selection, jumps the scroll
position and drops keyboard focus.
