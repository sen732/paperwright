# Roadmap

Derived from MASTER-VISION §20. A phase is only marked complete when its exit
criteria are verified, not when code exists.

| Phase | Scope | State |
| --- | --- | --- |
| 0 | Persistent GitHub backup and master specification | **Complete** (verified 2026-11-27) |
| 1 | Application architecture and PDF rendering | **Automated verification complete on Linux and Windows (owner-reported, `e483242`). Not finalized:** the manual Windows acceptance checklist is still open. See [PHASE-1-REPORT.md](PHASE-1-REPORT.md) |
| 2 | Page management and content editing | Not started |
| 3 | Watermark removal and permanent redaction | Not started |
| 4 | PDF security and signatures | Not started |
| 5 | OCR and scanned document processing | Not started |
| 6 | Conversion, compression, and comparison | Not started |
| 7 | Professional desktop UI and design system | Not started (a minimal viewer shell exists) |
| 8 | Advanced Acrobat-class functionality | Not started |
| 9 | Real-document testing, integration, and performance | Not started |
| 10 | Windows installation, licensing audit, final validation, release | Not started |

## Phase 1 exit criteria

- [x] Documentation set exists (STATUS, ROADMAP, FEATURE-MATRIX, TESTING, THIRD-PARTY, BACKUP, WINDOWS-VERIFICATION, PHASE-1-REPORT).
- [x] Modular separation: main, preload, renderer, PDF engine, rendering engine, file handling, workers.
- [x] Viewer features implemented (open, render, navigate, thumbnails, zoom, fit, rotate, select text, info, tabs, drag and drop, errors).
- [x] Engine, unit and Chromium tests pass on Linux (206/206).
- [x] **Electron app launched and Electron integration tests passing** (Windows, owner-reported: 13/13 on `e483242`).
- [x] **`.tsx` files type-checked** (Windows, owner-reported: `typecheck:react` passed with real React types).
- [x] **Reproducible install** (`package-lock.json` committed as `5b2aee1`; `npm ci` passed on Windows; reviewed).
- [x] **Full automated suite on Windows** (owner-reported: 206/206, 0 skipped).
- [ ] **Mandatory manual Windows gates (owner decision, 2026-11-30): checks #1, #2, #3, #6, #7, #8, #12 and #14** in `docs/WINDOWS-VERIFICATION.md`. None run yet. Any critical security, data-integrity or stability failure found during manual testing also blocks Phase 2.
- [ ] **Owner approval of the Phase 1 report** (`docs/PHASE-1-REPORT.md`) as the finalized checkpoint, after the gates pass.

Still open and **required before public release** (preferably earlier): manual checks #4, #5, #9, #10, #11 and #13, and the mandatory comprehensive software licensing audit before the final release checkpoint (Phase 10; not done, see THIRD-PARTY.md).

Carried forward, not Phase 1 blockers but required before release: Node 22 LTS on
Windows, real-world document testing, large-file and memory testing,
accessibility testing, licence audit.

## Standing rules (from MASTER-VISION §19)

Every checkpoint: run tests, verify source, commit, push, verify the remote
hash, verify tags, update docs. No force-pushing. Stop substantial development
if backup verification fails.
