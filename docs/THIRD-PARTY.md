# Third-Party Software

This is a **working inventory**, not the formal licence audit required before
release by MASTER-VISION §18 (`LICENSE`, `THIRD-PARTY-LICENSES.txt`,
`docs/LEGAL-COMPLIANCE.md`). **No legal clearance is claimed.** Versions and
licences below were read from the installed `package.json` files in the
development workspace on 2026-11-27; transitive dependencies have **not** been
inventoried.

## Direct dependencies

| Package | Version | Licence (declared) | Role | Ships in app? |
| --- | --- | --- | --- | --- |
| pdfjs-dist | 6.2.108 | Apache-2.0 | PDF parsing and rendering | Yes |
| react | 19.2.8 | MIT | UI | Yes |
| react-dom | 19.2.8 | MIT | UI | Yes |
| electron | ^45.0.0 (declared; **not installed here, version unverified**) | MIT (Electron itself; bundled Chromium and Node carry many further licences) | Desktop shell | Yes |

## Development and test dependencies

| Package | Version | Licence (declared) | Role |
| --- | --- | --- | --- |
| typescript | 6.0.3 | Apache-2.0 | Type checking |
| esbuild | 0.28.2 | MIT | Bundling |
| tsx | 4.23.12 | MIT | Running TypeScript in Node |
| playwright | 1.63.0 | Apache-2.0 | Browser tests (Chromium build 1243) |
| pdf-lib | 1.17.1 | MIT | Generating test PDFs |
| @napi-rs/canvas | declared `^1.0.0`; the copy pdf.js actually loads here is nested at **1.0.7** | MIT | Canvas for Node rendering in tests and workers; prebuilt binaries, no native compile step (avoids the previous node-canvas problem) |

**Correction (2026-11-28):** the Phase 1 version of this file listed
`@napi-rs/canvas` as 0.1.100 and `package.json` did not declare it. 0.1.100 is an
unrelated top-level copy in the development workspace that Paperwright does not
use; `pdfjs-dist` 6.2.108 declares `@napi-rs/canvas ^1.0.0` as an *optional*
dependency and loads its own nested copy. `package.json` now declares it
explicitly at `^1.0.0` so it is not silently skipped. Whether npm resolves it as
expected on a clean install is **unverified** (no registry access here).
| @types/node | 26.6.3 | MIT | Types |
| @types/react, @types/react-dom | declared, **not installed here** | MIT (expected; unverified) | Types |

`@napi-rs/canvas` and `pdfjs-dist/legacy` are used only in Node (tests and
worker threads). The renderer uses the standard pdf.js build in the browser.
Whether `@napi-rs/canvas` ships in the final installer depends on whether
workers are packaged; that decision is not yet made.

## Data and assets copied from pdfjs-dist into `dist/renderer/pdfjs/`

Each carries its own licence file, which is copied alongside it. These have been
**listed but not reviewed**:

| Asset | Licence file(s) present | Note |
| --- | --- | --- |
| CMaps (`cmaps/`) | `LICENSE` (Adobe copyright, BSD-style header) | Needs review of notice requirements before redistribution |
| Standard fonts (`standard_fonts/`) | `LICENSE_FOXIT`, `LICENSE_LIBERATION` | Foxit and Liberation fonts; review required |
| WASM decoders (`wasm/`) | `LICENSE_JBIG2`, `LICENSE_OPENJPEG`, `LICENSE_QCMS`, `LICENSE_PDFJS_*` | Third-party decoders; review required |
| ICC profile (`iccs/`) | `LICENSE` | Review required |

## Tools present in the workspace but NOT dependencies

`qpdf`, `pdftoppm`/`pdftotext` (poppler), and `tesseract` exist in the
development container. Nothing in Paperwright uses them. If a later phase adopts
any of them, they must be added here with licence review (several are GPL or
LGPL, which has distribution implications; MASTER-VISION §18 requires this to be
examined, not assumed).

## Required before release (not done)

- Resolve and record every transitive dependency and exact version from a real
  lockfile.
- Audit Electron/Chromium bundled licences from the actual installer.
- Review fonts, icons, OCR language data (none yet), and the data files above.
- Produce `LICENSE`, `THIRD-PARTY-LICENSES.txt`, `NOTICE.txt` if required, and
  `docs/LEGAL-COMPLIANCE.md`.
- Paperwright's own licence has **not** been chosen; no `LICENSE` file exists.
