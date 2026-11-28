# Roadmap

Derived from MASTER-VISION §20. A phase is only marked complete when its exit
criteria are verified, not when code exists.

| Phase | Scope | State |
| --- | --- | --- |
| 0 | Persistent GitHub backup and master specification | **Complete** (verified 2026-11-27) |
| 1 | Application architecture and PDF rendering | **Committed and pushed (`37c2bc8`); not fully verified.** Electron integration, `.tsx` type-checking, a lockfile and Windows verification are still open |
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

- [x] Documentation set exists (STATUS, ROADMAP, FEATURE-MATRIX, TESTING, THIRD-PARTY).
- [x] Modular separation: main, preload, renderer, PDF engine, rendering engine, file handling, workers.
- [x] Viewer features implemented (open, render, navigate, thumbnails, zoom, fit, rotate, select text, info, tabs, drag and drop, errors).
- [x] Engine, unit and Chromium tests pass on Linux.
- [ ] **Electron app launched and Electron integration test passing** (blocked: `electron` not installable in the current workspace; tests are written in `tests/electron/` but never executed).
- [ ] **`.tsx` files type-checked** (blocked: `@types/react` unavailable offline).
- [ ] **Reproducible install** (`package-lock.json`).
- [ ] **Windows 10/11 smoke test** (procedure in `docs/WINDOWS-VERIFICATION.md`; not run).

The four unchecked items must be closed before Phase 1 can be called fully
verified. They do not block starting Phase 2 design work, but Phase 2 code
should not be built on an unverified Electron shell for long.

## Standing rules (from MASTER-VISION §19)

Every checkpoint: run tests, verify source, commit, push, verify the remote
hash, verify tags, update docs. No force-pushing. Stop substantial development
if backup verification fails.
