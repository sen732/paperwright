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
| Liberation fonts (version 1) | GPL-2.0 with font exceptions | Separate font files that are read as data, not linked: treated as works side by side | Keep the agreement; offer the source (it is in the third-party sources archive). See check 2 below |
| ICC profile in pdf.js | CC0 | Compatible | Nothing |
| Electron, Chromium, Node.js, FFmpeg | MIT, BSD, LGPL-2.1 and others | Separate runtime, unmodified | Ship `LICENSES.chromium.html`; FFmpeg stays its own replaceable file (`ffmpeg.dll`), and its source is in the third-party sources archive |
| Tesseract, language data | Apache-2.0 | Compatible; also a separate program | Keep the licence |
| Libraries of the Tesseract build | see `packaging/windows/ocr-licences/README.txt` | Separate program | Keep the texts; the sources of the LGPL and GPL ones (libiconv, JBIG-KIT, GCC runtime) must be obtainable: they are in the third-party sources archive |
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

## Third-party sources archive

`Paperwright-<version>-third-party-sources.zip` goes next to every published installer, for as long as the installer is there. For 0.1.0 it holds:

- the source of Tesseract and of all 22 library packages in `resources\ocr`, in the versions listed in `packaging/windows/ocr-licences/README.txt`,
  with the MSYS2 build recipes and patches. The versions were found from the recipe that was current when each file was built and, where
  the file names its own version, agree with it;
- the source of the Liberation fonts 1.07.4 (upstream commit `b72da68`, whose glyph list is the same as that of the fonts in pdf.js);
- the source of FFmpeg as used by Electron 45.5.0 (Chromium 156.0.8078.109, revision `9db86ce5b5b4`), with Electron's patches and build settings.

`SOURCES.txt` in the archive gives the origin and SHA-256 of every file. When Electron, pdf.js or the Tesseract build changes, make a new archive.

## Before a public release

Checked for 0.1.0 on 2026-12-27, on the package built from `3625431`. This is the development assistant's reading, not a lawyer's.

1. **Done.** The built package was opened: `LICENSES` covers every row of the table above, and there is no `sharp`, `@img`, `node_modules` or
   source map in it. `libsharpyuv-0.dll` belongs to WebP and has nothing to do with `sharp`. The source zip is the same as the commit
   except for Windows line ends.
2. **Done, as a reading.** Liberation 1.07.4 is GPL-2.0 with an exception for embedding in documents. Paperwright hands the font files, unmodified, to the
   renderer as data and contains no code from them, so they are treated as separate works in one package (the "mere aggregation" of GPL-2.0 section 2).
   That needs the agreement (included) and the source (in the archive above). Whoever does not want to rely on this reading can leave the
   four `LiberationSans` files out; documents without embedded Helvetica or Arial are then shown with another font.
3. **Done.** The exact sources are in the archive above. A link to the projects would not have been enough: MSYS2 no longer offers most of these versions.
4. **Done.** `pw-replace.exe` is built with w64devkit 2.10.1 (GCC 16.2.0, MinGW-w64 14.0.0). Its runtime notice is in `LICENSES`; see `native/pw-replace/LICENSING.md`.
5. **Known and accepted for now.** The installer is not signed. That is allowed, but Windows warns the person when it starts.
