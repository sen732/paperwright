# Roadmap

Derived from MASTER-VISION §20. A phase is only marked complete when its exit
criteria are verified, not when code exists.

| Phase | Scope | State |
| --- | --- | --- |
| 0 | Persistent GitHub backup and master specification | **Complete** (verified 2026-11-27) |
| 1 | Application architecture and PDF rendering | **Finalized by the owner (2026-11-30)** after automated verification on Linux and Windows and the 8 mandatory manual Windows gates (owner-reported). Qualifications and open items: [PHASE-1-REPORT.md](PHASE-1-REPORT.md) |
| 2 | Page management and content editing | **Plan approved with decisions D1 to D7 (2026-11-30). Only 2.0 (research and isolated spikes) is authorized; no production PDF editing code.** [PHASE-2-PLAN.md](PHASE-2-PLAN.md) |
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
- [x] **Mandatory manual Windows gates (owner decision, 2026-11-30): checks #1, #2, #3, #6, #7, #8, #12 and #14** in `docs/WINDOWS-VERIFICATION.md`. All passed (owner-reported; no screenshots or logs supplied to the assistant). No critical security, data-integrity or stability failure was reported.
- [x] **Phase 1 finalized by the owner** (2026-11-30) with the qualifications in `docs/PHASE-1-REPORT.md`.

Still open and **required before public release** (preferably earlier): manual checks #4, #5, #9, #10, #11 and #13 (#9 and #13 are partly covered; network-share and long paths, and 100%/200% scaling, are unverified), and the mandatory comprehensive software licensing audit before the final release checkpoint (Phase 10; not done, see THIRD-PARTY.md).

Carried forward, not Phase 1 blockers but required before release: Node 22 LTS on
Windows, real-world document testing, large-file and memory testing,
accessibility testing, licence audit.

## Standing rules (from MASTER-VISION §19)

Every checkpoint: run tests, verify source, commit, push, verify the remote
hash, verify tags, update docs. No force-pushing. Stop substantial development
if backup verification fails.
