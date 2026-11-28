# Testing

Requirements: [MASTER-VISION.md](MASTER-VISION.md) §17. The original project's
149 tests are **not** counted, reused or claimed. Every number below was
produced by running the suite in this reconstruction.

## Latest full run

Date: 2026-11-27. Platform: **Linux (cloud container) only.** Node v22.23.5,
pdfjs-dist 6.2.108, Playwright 1.63.0 with Chromium build 1243, pdf-lib 1.17.1.

| Suite | Tests | Passed | Failed | Skipped |
| --- | --- | --- | --- | --- |
| Unit (`tests/unit`) | 79 | 79 | 0 | 0 |
| Engine (`tests/engine`) | 60 | 60 | 0 | 0 |
| Browser (`tests/browser`, real Chromium) | 28 | 28 | 0 | 0 |
| **Total** | **167** | **167** | **0** | **0** |

Commands: `npm test` (all), `npm run test:unit`, `npm run test:engine`,
`npm run test:browser`, `npm run typecheck`, `npm run build`.

## What each layer actually does

- **Unit:** pure logic (geometry, zoom, layout, errors, PDF byte checks, date
  parsing, scheduler, security policy, IPC handlers, file reading). No mocks of
  the thing under test; the IPC and file tests inject a fake dialog and file
  system *around* real logic.
- **Engine:** real PDF files generated at test time with pdf-lib (text, image,
  multi-page mixed sizes, per-page `/Rotate`, CropBox) are opened with the real
  pdf.js, rendered with `@napi-rs/canvas`, and checked by pixel and text content.
  Corrupted inputs (truncated, header-only, garbage, plain text, empty) must be
  rejected with the right error code. Cleanup tests check sessions, listeners and
  worker threads are released. Worker tests use real `worker_threads`.
- **Browser:** the production build is served with the **production
  Content-Security-Policy** and driven in real headless Chromium through
  Playwright. Tests assert on pixels, selection text, scroll position, DOM
  counts, console errors, CSP violations and that no request leaves the origin.

## Verification of the tests themselves

Deliberate fault injection (2026-11-27): (1) renderer ignoring view rotation
→ 2 engine tests failed; (2) fit-width ignoring padding → 2 unit tests failed.
Both faults were reverted and the files confirmed byte-identical. Only these two
mutations were tried; this is not a mutation-testing score.

## Test reliability: one intermittent failure found and fixed

During the pre-commit gate, one browser test ("the text layer is aligned with
the rendered glyphs") failed intermittently in the full suite (about 2 of the
first 6 full runs) although it passed 14/14 in isolation.

- **Cause (measured, not assumed):** a race in the shared test helper
  `waitForPageRendered`. After a zoom click the page box is resized at once, but
  the old canvas and text layer stay on screen until the re-render finishes (by
  design). The helper only checked "canvas has pixels and text exists", which was
  already true for that stale render, so the test sometimes measured old content
  against the new layout. In the captured failing states the text layer still had
  `--total-scale-factor: 1.784` while the zoom target was 2.
- **Not a rendering defect:** the viewer keeps the old render visible until the new one is
  ready, and the final state was aligned. An earlier guess (a text-layer timing
  issue) was tested and **not** confirmed, and a first version of the fix broke a
  different test (rotated pages) before being corrected; both are why the helper
  now compares the layout width of the canvas and text layer with the page box.
- **After the fix:** 8 consecutive full-suite runs passed (167/167, 0 skipped), and
  the three affected tests passed 49/49 repeated runs under heavy CPU load.
- **Limit:** intermittent failures can still exist elsewhere. Eight clean runs
  lower, but do not remove, that possibility.

## Not verified — do not infer otherwise

| Requirement (§17) | Status |
| --- | --- |
| Real Electron testing | **Not done.** `electron` is unavailable in the development workspace |
| Windows compatibility testing | **Not done.** All results are Linux-only |
| Real-world document testing | **Not done.** Fixtures are synthetic |
| Large-file performance testing | **Not done** |
| Memory-leak testing | Only an open/close accumulation test (DOM, canvases, listeners); no heap measurement |
| Security testing | Policy logic and CSP enforcement tested; no penetration or fuzz testing |
| Accessibility testing | **Not done** |
| Independent PDF parser validation | Not applicable yet (the viewer does not write PDFs) |
| Type-checking of `.tsx` and Electron entry files | **Not done** (types unavailable offline) |

## Known test-environment notes

- `node_modules` is a symlink to a pre-installed toolchain directory in this
  workspace; there is no lockfile yet.
- Browser tests run Chromium headless without a GPU. Rendering differences on
  real GPUs or on Windows are not covered.
- The synthetic drag-and-drop test dispatches DOM events; it does not exercise
  an operating-system file drag.
