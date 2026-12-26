# Third-Party Software

This is a **working inventory**, not the formal licence audit required before
release by MASTER-VISION §18. The full texts are in `THIRD-PARTY-LICENSES.txt`, the reasoning in
`docs/LEGAL-COMPLIANCE.md`. **No legal clearance is claimed.** Versions and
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
| pdf-lib | 1.17.1 | MIT | Page editing engine (`src/engine/edit`), bundled into the renderer and main bundles; also generates test PDFs |
| @pdf-lib/standard-fonts, @pdf-lib/upng | per lockfile | MIT | Dependencies of pdf-lib (bundled) |
| pako | per lockfile | MIT AND Zlib | Dependency of pdf-lib (bundled) |
| tslib | per lockfile | 0BSD | Dependency of pdf-lib (bundled) |
| electron | 45.5.0 | MIT (Electron itself; bundled Chromium and Node carry many further licences) | Desktop shell | Yes |

## Development and test dependencies (locked versions)

| Package | Locked version | Licence (declared) | Role |
| --- | --- | --- | --- |
| typescript | 6.0.3 | Apache-2.0 | Type checking |
| esbuild | 0.28.2 | MIT | Bundling |
| tsx | 4.23.15 | MIT | Running TypeScript in Node |
| resedit, pe-library | 3.1.1 / 2.0.3 | MIT | Write the icon and version into Paperwright.exe when packaging |
| playwright | 1.65.1 | Apache-2.0 | Browser tests and real-Electron tests |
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
| `pdfinfo` (poppler utilities; tested with 24.02.0 on Linux) | **Test-only:** `tests/support/edit-fixtures.ts` uses it as a second, unrelated page counter for every saved or edited PDF. `npm test` fails if it is missing. Poppler publishes no official Windows binaries; the documented Windows source is the community build `oschwartz10612/poppler-windows` (MIT-licensed packaging of poppler, which is GPL), downloaded by the developer, never committed or shipped | **No.** Not bundled, not called by the app. Licence implications arise only if a later phase ships or calls it |
| `pdftoppm`/`pdftotext`/`pdfimages`/`pdffonts` (poppler) | **Test-only** independent readers for the OCR tests (word boxes, extracted text, rendered comparison). Tests that need them skip when absent | No |
| **LibreOffice** (tested: 24.2.7.2 on Linux) | **Used by the product** (optional) to convert Word/Excel/PowerPoint/OpenDocument/RTF/HTML to PDF (`src/main/convert/soffice.ts`). Separate process, fixed arguments, no shell, private temporary profile with macros disabled and link updating off, deleted afterwards. Found at `PAPERWRIGHT_SOFFICE`, `<resources>/libreoffice/program/soffice(.exe)`, PATH, standard install folders | **No.** MPL-2.0 (with many bundled third-party components under their own licences); roughly 300 MB, so the Windows plan is to detect a user-installed copy and say plainly when none is found, not to bundle it unless that is decided. Not used for PDF to Office (Paperwright writes those itself) |
| `python-docx`, `openpyxl`, `python-pptx`, `reportlab`, `Pillow` (Python) | **Test-only** independent readers/writers for the conversion tests; tests skip when absent | No |
| **Tesseract OCR** (tested: 5.3.4 with Leptonica 1.82.0 on Linux) | **Used by the product** for offline OCR (section 8). Run as a separate local process by the main process (`src/main/ocr/tesseract.ts`): fixed argument list, no shell, pictures in a private temporary folder deleted afterwards, no network. Found in this order: `PAPERWRIGHT_TESSERACT`, `<resources>/ocr/tesseract(.exe)`, PATH, standard install folders (Windows: `Program Files\Tesseract-OCR`). Languages are the `*.traineddata` files in its `tessdata` folder; `osd.traineddata` enables page-orientation detection | **Yes, in the Windows package** (`resources\ocr`; notices in `packaging/windows/ocr-licences`, copied to `LICENSES\ocr`). Tesseract (Apache-2.0), Leptonica (BSD-2-Clause-style) and the `tessdata` language files (Apache-2.0; `tessdata_fast`/`tessdata_best` from the tesseract-ocr GitHub project) are permissively licensed; shipping them needs their licence texts in the installer's third-party notices. No official Windows build is produced by the Tesseract project; the community build from UB Mannheim (Apache-2.0 for Tesseract, the installer adds the DLL licences) is the documented Windows source, downloaded by the developer, never committed. See "Windows packaging for OCR" in RESUME.md. **Windows test PC (2026-12-24, owner-approved download):** Tesseract 5.4.0.20240606 (UB Mannheim build) with `eng`/`osd` from its installer and `deu`/`fra` from `tesseract-ocr/tessdata_fast` tag 4.1.0 (Apache-2.0, LICENSE file kept with them), in `%USERPROFILE%\pw-test-tools\tessdata-fast-4.1.0`, used through TESSDATA_PREFIX. Git blob ids match the repository (deu 97ed7b2b60f2771c07040660ef0f6daf596dc7bf, fra d9e2b2160be0d1ca3b8f1bf2730fae476ef3b4a6); SHA-256 deu 19d219bbb6672c869d20a9636c6816a81eb9a71796cb93ebe0cb1530e2cdb22d, fra ced037562e8c80c13122dece28dd477d399af80911a28791a66a63ac1e3445ca. Test data only: not committed, not shipped |

If a later phase adopts any external tool for the product (OCR, conversion,
validation), it must be added here with licence review (several candidates are
GPL or LGPL, which has distribution implications; MASTER-VISION §18 requires this
to be examined, not assumed).

## Native helper: pw-replace.exe (Paperwright's own code)

- First-party C source in `native/pw-replace/src`, compiled with the portable **w64devkit** (GCC/MinGW-w64) toolchain, which is **not** redistributed.
- The binary statically uses the MinGW-w64 runtime/headers; those are permissively licensed (ZPL/public-domain style header and CRT terms), but the exact terms for
  the shipped binary have **not been audited**. See `native/pw-replace/LICENSING.md` for the checklist (include the notices, record the toolchain version from `build.json`).
- Imports only Windows system DLLs (checked by `build.ps1`: no networking DLLs). Fully offline.
- Paperwright's own licence (GPL-3.0-only, chosen by the owner 2026-12-26, see `LICENSE`) also covers this source.

## Required before release (not done)

- Record every transitive dependency and its licence from the lockfile (the lockfile
  now exists; the audit has not been done).
- Audit Electron/Chromium bundled licences from the actual installer.
- Review fonts, icons, OCR language data (tessdata licence texts to be included with a bundled engine), and the data files above.
- Produce `THIRD-PARTY-LICENSES.txt`, `NOTICE.txt` if required, and
  `docs/LEGAL-COMPLIANCE.md`.
- Done 2026-12-26: the owner chose GPL version 3 for Paperwright (`LICENSE`, `"license": "GPL-3.0-only"` in package.json). Every released build must come with, or offer, its exact source.
