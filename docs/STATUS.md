# Paperwright: current status

This file records what is true **now**. The requirements are in [MASTER-VISION.md](MASTER-VISION.md), the work log with every test run is in
[RESUME.md](RESUME.md), and the state at the end of Phase 1 is kept in [STATUS-PHASE-1.md](STATUS-PHASE-1.md).

**Last updated:** 2026-12-27, for the program code of `main` at `3625431`.

## Summary

| Item | State |
| --- | --- |
| Version | 0.1.0. Notes for the first public release: [RELEASE-NOTES-0.1.0.md](RELEASE-NOTES-0.1.0.md) |
| Code | All finished work is in `main`: the editor, the Windows fixes and the installer |
| Functions | Most of the specification is built. What is open is listed below and in [MASTER-VISION-AUDIT.md](MASTER-VISION-AUDIT.md), "Update 2026-12-27" |
| Installer | `npm run installer:win` makes it ([WINDOWS-BUILD.md](WINDOWS-BUILD.md)). The build of `de049e4` was installed and tested on Windows 10. It is not signed |
| Licence | GPL-3.0-only ([LICENSE](../LICENSE)). The checks before a public release were done for 0.1.0 on 2026-12-27: [LEGAL-COMPLIANCE.md](LEGAL-COMPLIANCE.md) |

## Test results

All Windows runs were made on one PC (Windows 10 Home 19045, Node 26.13.1, Electron 45.5.0).

| What | Version | Result |
| --- | --- | --- |
| Headless suite (unit, engine, browser) on Windows | `502617a` | 1,682 of 1,685 passed, 1 failed, 2 skipped. The failure and one skip were fixed in `3625431` and the affected files pass; the whole suite was not run again. The other skip does not apply on Windows |
| Headless suite on Linux | `cb7d5c5` | 1,683 of 1,684 passed. The failure was a mistake in the test, fixed in `502617a` |
| Real program on Windows, from source | `98bca9c` (before the newest functions were merged) | 64 of 64 |
| Real program on Windows, installed copy | `de049e4` (with the newest functions) | 68 of 68 |
| Installer on Windows 10: install, upgrade, uninstall, "Open with", printing to PDF, bundled text recognition, portable copy | `f3b586b` | Works |

`3625431` differs from the tested `502617a` only in how a cancelled Office conversion or text recognition cleans up, in one test and in notes.

## Not verified

- **Windows 11.**
- **A physical printer.** The preview and "Microsoft Print to PDF" were tested.
- **Many newer functions in the real program.** They pass the headless tests on Windows. In the real program only some were driven: typefaces of the computer, the
  folder index and the print preview.
- **Other readers:** output was checked with qpdf, poppler, pikepdf, pypdf, LibreOffice and others, not with Adobe Acrobat or Microsoft Office. Certificate
  encryption has not been opened by any other reader.
- **Standards:** no independent PDF/A, PDF/X, PDF/UA or PAdES validator was available, so no conformance is claimed.
- **Accessibility of the program:** keyboard use and contrast are tested; no screen reader has been tried.
- **Places to save:** network shares are refused; USB drives, cloud folders and very long paths are untested.
- **Node 22 on Windows**, the oldest supported version. The Windows runs used Node 26.
- **Redaction** has a large adversarial test set, and is still not declared secure for every PDF. Known limits: [PHASE-2-EDITING.md](PHASE-2-EDITING.md).

## Open problems

- The `optimize-ui` browser test timed out 3 times in about 15 runs on Windows at `bf5fbcf`. No cause was found.
- The crash test in `features-windows` can time out while starting the program under heavy load. The program's window was open and responding each
  time; the test tool had not finished connecting.

## Not built

- A destructive picture crop (the present crop hides the cropped part but keeps the data).
- Export to OpenDocument and the old Office formats.
- Scheduled batch jobs.
- Removing watermarks that are part of a scanned picture. This is refused on purpose.
- Forms that exist only as XFA.
