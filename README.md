# PaperWright

PaperWright is an effort to build a PDF editor that can genuinely compete with
Adobe Acrobat Pro in professional PDF editing capability.

## Status: new reconstruction — Phase 1 (PDF viewer foundation)

- This repository is a **fresh reconstruction**. It is **not** a recovery of
  the original PaperWright application.
- The original application, its Git history and its source code are **lost**
  and have **not** been recovered.
- It currently contains a PDF **viewer** foundation only: open, render,
  navigate, thumbnails, zoom, view rotation, text selection, document info,
  tabs and drag-and-drop. **There is no PDF editing yet.**
- The reconstruction's own test suite passes on Linux (see
  [docs/TESTING.md](docs/TESTING.md) for exact numbers and what is *not*
  verified). The Electron shell has not yet been run, and nothing has been
  tested on Windows.
- No claim is made about the original project's test suite. In particular,
  this repository does **not** claim that the original 149 tests still pass.

See [RECONSTRUCTION.md](RECONSTRUCTION.md) for the full account of what was
lost and what this repository is, and [docs/BACKUP.md](docs/BACKUP.md) for how
the backup was verified.

## Documents

| File | Purpose |
| --- | --- |
| [RECONSTRUCTION.md](RECONSTRUCTION.md) | Honest account of the loss and the reconstruction |
| [docs/BACKUP.md](docs/BACKUP.md) | Backup policy and verification record |
| [docs/MASTER-VISION.md](docs/MASTER-VISION.md) | Master vision specification for the product |
| [docs/STATUS.md](docs/STATUS.md) | What exists now and how well it is verified |
| [docs/ROADMAP.md](docs/ROADMAP.md) | Phases and exit criteria |
| [docs/FEATURE-MATRIX.md](docs/FEATURE-MATRIX.md) | Every specified feature and its status |
| [docs/TESTING.md](docs/TESTING.md) | Test results and verification gaps |
| [docs/THIRD-PARTY.md](docs/THIRD-PARTY.md) | Dependency and licence inventory (not a legal audit) |

## Development

Phase 0 (backup) is complete and Phase 1 is in progress. Commands:
`npm run build`, `npm run typecheck`, `npm test`. Dependencies are declared in
`package.json`; a lockfile does not exist yet.
