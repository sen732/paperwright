# Paperwright 0.1.0

The first public version of Paperwright: a free PDF editor for Windows that works entirely on your own computer. No account, no
subscription, no internet connection, no telemetry and no AI.

This is an early version. **Keep a copy of important PDFs before you edit them.**

## Download

| File | For |
| --- | --- |
| `Paperwright-Setup-0.1.0.exe` | **Most people.** Installs for your user account, without administrator rights |
| `Paperwright-0.1.0-portable.zip` | Use without installing: unpack it and start `Paperwright.exe` |
| `Paperwright-0.1.0-source.zip` | The source code of this version |
| `Paperwright-0.1.0-third-party-sources.zip` | The source code of libraries and fonts that come with it. You don't need it to use Paperwright |
| `SHA256SUMS.txt` | Checksums of the files above |

You need 64-bit Windows 10 or 11.

**Windows will warn you.** The installer is not signed with a paid certificate, so Microsoft Defender SmartScreen may say "Windows protected
your PC". Choose **More info**, then **Run anyway**, if you downloaded it from this page. If Smart App Control is turned on, Windows blocks it
completely. To check the download, run `Get-FileHash .\Paperwright-Setup-0.1.0.exe` in PowerShell and compare the result with `SHA256SUMS.txt`.

## What it does

- Read PDFs in tabs, with search, bookmarks and thumbnails.
- Change existing text with paragraph reflow; add, move and format text; edit pictures and shapes.
- Insert, delete, reorder, rotate, crop, merge and split pages; add headers, page numbers and watermarks, and remove watermarks.
- Comment, highlight, draw and stamp; compare two documents.
- Fill in and create forms; sign documents and protect them with passwords; redact.
- Recognise text in scans (OCR) in English, German and French.
- Convert PDF to Word, Excel, PowerPoint, HTML, text and pictures, and pictures and text to PDF. Office files to PDF needs LibreOffice.
- Print with a preview; autosave and recover after a crash.

The full list, with limits, is in the [feature matrix](https://github.com/sen732/paperwright/blob/main/docs/FEATURE-MATRIX.md).

## Tested and not tested

- Tested automatically on **one Windows 10 PC** and on Linux.
- **Not tested: Windows 11, and printing on a physical printer.** Printing to PDF works.
- Files it makes were checked with other programs, but not with Adobe Acrobat or Microsoft Office.

## Known limits

- **Redaction** removes the marked content and checks the result, but it can't promise that no trace is left in every kind of PDF. Check important
  files yourself before you pass them on.
- Conversion to Office formats only approximates the layout.
- Saving over an existing file works on local drives only. Network shares are refused; USB drives and cloud folders are untested.
- Added text in Arabic, Hebrew, Thai and Indic scripts is not supported, nor are forms that exist only as XFA.
- Conformance with PDF/A, PDF/X, PDF/UA or PAdES is not claimed.
- Paperwright does not check for updates. New versions appear on this page.

Please report problems under [Issues](https://github.com/sen732/paperwright/issues). Issues are public, so don't attach private documents.

## Licence

GNU General Public License, version 3. There is no warranty. The licences of the included software are in the `LICENSES` folder of the program and in
[THIRD-PARTY-LICENSES.txt](https://github.com/sen732/paperwright/blob/main/THIRD-PARTY-LICENSES.txt). Paperwright is not connected with Adobe or Microsoft.
