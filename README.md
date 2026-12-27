# Paperwright

A free PDF editor for Windows that works entirely on your own computer: no account, no subscription, no internet
connection, no telemetry and no AI.

Paperwright is built with Electron, React and TypeScript. It is free software under the
[GNU General Public License, version 3](LICENSE).

## State of the project

- Version 0.1.0. The everyday functions below are built and tested. Downloads, once a version is
  published, are on the [Releases page](https://github.com/sen732/paperwright/releases). You can also [build it yourself](#build-it), including the installer.
- Tested on one Windows 10 PC and on Linux. **Windows 11 and printing on a physical printer have not been tested.**
- What was tested, where, and what is still open: [docs/STATUS.md](docs/STATUS.md).

## What it does

| Area | Functions |
| --- | --- |
| Read | Tabs, thumbnails, bookmarks, zoom, search in one or many PDFs, an optional search index for folders you choose |
| Edit text | Change existing text with paragraph reflow; colour, bold, italic, underline, size, typeface, spacing and alignment; move, resize or delete text; add text; find and replace |
| Pictures and shapes | Add, replace, move, resize, rotate, crop and delete pictures; draw shapes; edit links |
| Pages | Insert, delete, replace, reorder, rotate, crop, resize, merge, split and extract; headers, footers, page and Bates numbers, backgrounds, watermarks, page labels |
| Review | Highlights, notes, drawings, stamps, callouts, comment import and export (XFDF), comparison of two documents |
| Forms | Fill, create, check, calculate, flatten, import and export data |
| Remove | Watermarks (by clicking them or from a list), redaction of areas and words, hidden data |
| Protect and sign | Passwords, permissions, certificate encryption, digital signatures and their inspection |
| Scans | Offline text recognition (OCR) with Tesseract, with a check of the words before they are added |
| Convert | PDF to Word, Excel, PowerPoint, HTML, CSV, text, PNG, JPEG and TIFF; pictures and text to PDF; Office files to PDF when LibreOffice is installed |
| Print | Preview, page ranges, several pages on a sheet, copies, grey |
| Specialist | Smaller files, accessibility check and repair, preflight, CMYK conversion, PDF/A and PDF/X preparation, attachments, portfolios, measuring, batch workflows |
| Program | Autosave and crash recovery, light, dark and high-contrast themes, interface size, keyboard shortcuts you can change |

The full list with limits is in [docs/FEATURE-MATRIX.md](docs/FEATURE-MATRIX.md).

## Known limits

- **Redaction:** the marked content is removed from the file, and the result is checked. Paperwright still does not promise that no trace can
  remain in every kind of PDF. Check important files yourself before you pass them on.
- **Standards:** no conformance with PDF/A, PDF/X, PDF/UA or PAdES is claimed, because no independent validator has confirmed it.
- **Signatures:** whether a certificate has been revoked is not looked up online. Signed files open for reading; editing them would break the signature.
- **Conversion** to Office formats is an approximation of the layout. It has been checked with LibreOffice, not with Microsoft Office.
- **Cropping a picture** hides the cropped part; the picture data stays in the file.
- **XFA forms:** forms that exist only as XFA are not supported. Ordinary fields beside an XFA copy work.
- **Added text and typefaces:** scripts whose letters must be joined or reordered (Arabic, Hebrew, Thai, Indic) are refused.
- **Text recognition** comes with English, German and French in the Windows package.
- **Saving** over an existing file works on local drives only. Network shares are refused; USB and cloud folders are untested.
- **Printing** sends pages as 300 dpi pictures.
- The installer is **not signed**, so Windows SmartScreen may warn when it starts.

## Build it

You need Windows 10 or 11 (64-bit), Node.js 22.13 or newer, Git, and the portable
[w64devkit](https://github.com/skeeto/w64devkit) toolchain for the small helper that replaces files safely.

```powershell
git clone https://github.com/sen732/paperwright.git
cd paperwright
npm ci
npm run build
npm run build:helper
npm start
```

To make the installer you also need [Inno Setup 7](https://jrsoftware.org/isdl.php) and, for text recognition, an installed
[Tesseract](https://github.com/UB-Mannheim/tesseract/wiki) with the `eng`, `deu`, `fra` and `osd` language files:

```powershell
npm run installer:win
```

It writes `release\<version>\` with the installer, a portable zip, the matching source code and checksums. It publishes nothing. The
installer needs no administrator rights. Tool locations, options and the details are in [docs/WINDOWS-BUILD.md](docs/WINDOWS-BUILD.md).

Downloading the packages and tools needs the internet once. The finished program does not use it.

## Test it

```powershell
npm run typecheck; npm run typecheck:electron; npm run typecheck:react
npm test                # unit, engine and browser tests
npm run test:electron   # the real program on Windows
```

The tests check results with independent programs such as qpdf and poppler, which you have to install:
[docs/TESTING.md](docs/TESTING.md).

## Documents

| File | Purpose |
| --- | --- |
| [docs/STATUS.md](docs/STATUS.md) | What exists now and how well it is verified |
| [docs/FEATURE-MATRIX.md](docs/FEATURE-MATRIX.md) | Functions, where they were tested, and gaps |
| [docs/ROADMAP.md](docs/ROADMAP.md) | Phases and what is left |
| [docs/WINDOWS-BUILD.md](docs/WINDOWS-BUILD.md) | Building, packaging and the installer |
| [docs/TESTING.md](docs/TESTING.md) | Test results and how to run the tests |
| [docs/MASTER-VISION.md](docs/MASTER-VISION.md) | The full specification |
| [docs/RESUME.md](docs/RESUME.md), [DEVELOPMENT-HANDOFF.md](DEVELOPMENT-HANDOFF.md) | Working notes for whoever continues development |
| [docs/LEGAL-COMPLIANCE.md](docs/LEGAL-COMPLIANCE.md), [docs/THIRD-PARTY.md](docs/THIRD-PARTY.md) | Licences of everything that is used, and what to check before a release |
| [RECONSTRUCTION.md](RECONSTRUCTION.md), [docs/BACKUP.md](docs/BACKUP.md) | How this repository began after the original program was lost |

## Licence

Paperwright is licensed under the GNU General Public License, version 3 only ([LICENSE](LICENSE)). It comes without any warranty. The licences of
the software it includes are in [THIRD-PARTY-LICENSES.txt](THIRD-PARTY-LICENSES.txt).

Paperwright is not connected with Adobe or Microsoft. Their product names are used only to say what its files work with.
