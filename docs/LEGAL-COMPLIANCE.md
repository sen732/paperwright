# Legal compliance

State: 2026-12-27. Written by the development assistant from the files in this repository. **It is not legal advice and not a legal clearance.** MASTER-VISION §18 asks that no clearance is claimed before the final distribution package has been checked; the list at the end says what is left.

## Paperwright's own licence

GNU General Public License, version 3 only (`GPL-3.0-only`), chosen by the owner on 2026-12-26. The text is in `LICENSE`. What this means when Paperwright is passed on:

- The licence text goes with every copy. The Windows package has it as `LICENSE.txt`.
- Whoever gets the program must be able to get the exact source code it was built from. `npm run installer:win` therefore also makes `Paperwright-<version>-source.zip`; publish it next to the installer, in the same place and for as long as the installer is there.
- There is no warranty.

## What is distributed with it

Full texts: `THIRD-PARTY-LICENSES.txt` (made by `npm run licenses`; a test fails when it is out of date). Versions and the test-only packages: `docs/LICENSE-INVENTORY.md`, `docs/THIRD-PARTY.md`.

| Part | Licence | With GPL-3.0 | What it asks for |
| --- | --- | --- | --- |
| pdf-lib and its parts, React, scheduler | MIT | Compatible | Keep the notice |
| pako | MIT and Zlib | Compatible | Keep the notice |
| tslib | 0BSD | Compatible | Nothing |
| pdf.js | Apache-2.0 | Compatible with version 3 (not with version 2) | Keep licence and notices |
| JBIG2, JPEG 2000 and colour decoders in pdf.js | BSD, MIT, Apache-2.0 | Compatible | Keep the notices |
| Adobe character maps | BSD style | Compatible | Keep the notice |
| Foxit fonts | BSD style | Compatible | Keep the notice |
| Liberation fonts (version 1) | GPL-2.0 with font exceptions | Separate font files that are read as data, not linked: treated as works side by side | Keep the agreement; source is public. **To be confirmed** (below) |
| ICC profile in pdf.js | CC0 | Compatible | Nothing |
| Electron, Chromium, Node.js, FFmpeg | MIT, BSD, LGPL-2.1 and others | Separate runtime, unmodified | Ship `LICENSES.chromium.html`; FFmpeg stays its own replaceable file (`ffmpeg.dll`) |
| Tesseract, language data | Apache-2.0 | Compatible; also a separate program | Keep the licence |
| Libraries of the Tesseract build | see `packaging/windows/ocr-licences/README.txt` | Separate program | Keep the texts; the sources of the LGPL and GPL ones (libiconv, JBIG-KIT, GCC runtime) must be obtainable |
| `pw-replace.exe` | Paperwright's own, GPL-3.0-only | – | The runtime linked into it is covered by the GCC runtime exception and the MinGW-w64 terms |

Not distributed: LibreOffice (used only when the person has installed it), the typefaces on the person's computer (read from there; a typeface that forbids embedding is refused), ICC profiles of printing conditions (the person supplies them), and every test tool. `sharp` and its LGPL libraries are for tests only and must never be in a package.

## Things Paperwright made itself instead of taking

The sRGB profile (`icc-srgb.ts`, generated from the published numbers), the JPEG encoder, the TIFF, fax and font readers, the application icon (`packaging/windows/paperwright.svg`). They contain no copied code or data.

## Names

"Adobe", "Acrobat" and "Reader" belong to Adobe, "Microsoft Office" and "Windows" to Microsoft. Paperwright uses them only to say what its files work with. It is not connected with, or approved by, either company.

## Standards

No conformance with PDF/A, PDF/X, PDF/UA or PAdES is claimed anywhere in the program or its documents: no independent validator has confirmed it. The program says so where it matters.

## Privacy

Paperwright makes no network requests, has no accounts, no telemetry and no AI. This is enforced by the content-security policy, blocked navigation and refused permissions, and tested in the real program (`tests/electron/offline.electron.ts`). What it stores on the computer (settings, recent files, recovery copies, the optional folder search index) stays in the person's own profile and can be deleted there.

## Before a public release

1. Check the built installer itself: open it, compare its `LICENSES` folder with the table above, and confirm that no `sharp` or `@img` files are inside.
2. Confirm the reading of the Liberation font agreement, or leave these fonts out (documents without embedded Helvetica, Times or Courier would then be shown with other fonts).
3. Confirm where the sources of the LGPL and GPL libraries of the Tesseract build are offered, for the exact versions in the package.
4. Record the version of the C toolchain that built the `pw-replace.exe` that ships, with its notices.
5. The installer is not signed. That is allowed, but Windows warns the person when it starts.
