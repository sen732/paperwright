# Third-Party Software

This is a **working inventory**, not the formal licence audit required before
release by MASTER-VISION §18 (`LICENSE`, `THIRD-PARTY-LICENSES.txt`,
`docs/LEGAL-COMPLIANCE.md`). **No legal clearance is claimed.** Versions and
licences below were read from the committed lockfile on 2026-11-30;
transitive dependencies have **not** been inventoried.

## Direct dependencies (locked versions)

Versions and licence fields below are read from the committed `package-lock.json`
(generated on the owner's Windows PC, commit `5b2aee1`). The licence field is
what each package declares; **transitive dependencies (71 packages in the lock)
have not been audited**.

| Package | Locked version | Licence (declared) | Role | Ships in app? |
| --- | --- | --- | --- | --- |
| pdfjs-dist | 6.5.438 | Apache-2.0 | PDF parsing and rendering | Yes |
| react | 19.3.1 | MIT | UI | Yes |
| react-dom | 19.3.1 | MIT | UI | Yes |
| electron | 45.5.0 | MIT (Electron itself; bundled Chromium and Node carry many further licences) | Desktop shell | Yes |

## Development and test dependencies (locked versions)

| Package | Locked version | Licence (declared) | Role |
| --- | --- | --- | --- |
| typescript | 6.0.3 | Apache-2.0 | Type checking |
| esbuild | 0.28.2 | MIT | Bundling |
| tsx | 4.23.15 | MIT | Running TypeScript in Node |
| playwright | 1.65.1 | Apache-2.0 | Browser tests and real-Electron tests |
| pdf-lib | 1.17.1 | MIT | Generating test PDFs |
| @napi-rs/canvas | 1.2.1 (declared `^1.0.0`) | MIT | Canvas for Node rendering in tests and workers; prebuilt binaries (including `win32-x64-msvc`), no native compile step |
| @types/node | 26.6.11 | MIT | Types |
| @types/react, @types/react-dom | 19.3.3 / 19.3.0 | MIT | Types |

The Linux development workspace has older copies of some of these (for example
pdfjs-dist 6.2.108); the lockfile versions above are what the Windows run used.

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

## External tools

| Tool | Use | Ships in app? |
| --- | --- | --- |
| `qpdf` (tested with 11.9.0 on Linux, 12.4.2 on Windows) | **Test-only:** `tests/engine/corrupted.test.ts` generates encrypted PDFs with it. `npm test` fails if it is missing | **No.** Not bundled, not called by the app. Licence (Apache-2.0 for current qpdf releases, to be confirmed) is only relevant if a later phase ships or calls it |
| `pdftoppm`/`pdftotext` (poppler), `tesseract` | Exist in the Linux workspace; **nothing in Paperwright uses them** | No |

If a later phase adopts any external tool for the product (OCR, conversion,
validation), it must be added here with licence review (several candidates are
GPL or LGPL, which has distribution implications; MASTER-VISION §18 requires this
to be examined, not assumed).

## Required before release (not done)

- Record every transitive dependency and its licence from the lockfile (the lockfile
  now exists; the audit has not been done).
- Audit Electron/Chromium bundled licences from the actual installer.
- Review fonts, icons, OCR language data (none yet), and the data files above.
- Produce `LICENSE`, `THIRD-PARTY-LICENSES.txt`, `NOTICE.txt` if required, and
  `docs/LEGAL-COMPLIANCE.md`.
- Paperwright's own licence has **not** been chosen; no `LICENSE` file exists.
