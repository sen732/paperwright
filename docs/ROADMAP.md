# Roadmap

Derived from MASTER-VISION §20. "Built" means that the functions exist and have automated tests; it does not mean that every exit criterion is met.
The evidence is in [STATUS.md](STATUS.md), the open points of each section in [MASTER-VISION-AUDIT.md](MASTER-VISION-AUDIT.md).

| Phase | Scope | State (2026-12-27) | Open |
| --- | --- | --- | --- |
| 0 | GitHub backup and master specification | **Complete** (2026-11-27) | |
| 1 | Architecture and PDF rendering | **Finalized by the owner** (2026-11-30), see [PHASE-1-REPORT.md](PHASE-1-REPORT.md) | Some manual checks, below |
| 2 | Page management and content editing | Built | Destructive picture crop |
| 3 | Watermark removal and permanent redaction | Built | Redaction is not declared secure for every PDF |
| 4 | PDF security and signatures | Built | Certificate encryption not checked in other readers; no PAdES claim |
| 5 | OCR and scanned documents | Built | |
| 6 | Conversion, compression and comparison | Built | OpenDocument and old Office export; not checked in Microsoft Office |
| 7 | Desktop interface | Built | Test with a real screen reader |
| 8 | Advanced functions | Built | Scheduled batch jobs |
| 9 | Real documents, integration, performance | Partly done | More real-world documents; memory of the worker processes |
| 10 | Windows installation, licence audit, validation, release | Installer built and tested on Windows 10 | Windows 11, a physical printer, the licence checks below, signing (optional), the release itself |

## Before a public release

1. Print from the installed program on a physical printer.
2. Try the installer and the program on Windows 11.
3. Do the five checks at the end of [LEGAL-COMPLIANCE.md](LEGAL-COMPLIANCE.md).
4. Finish the open manual checks in [WINDOWS-VERIFICATION.md](WINDOWS-VERIFICATION.md), section 5 (#4, #5, #9, #10, #11 and #13; automated tests now cover parts of them).
5. The owner decides on the release. Nothing is published without that decision.

## Standing rules (from MASTER-VISION §19)

Every checkpoint: run tests, verify source, commit, push, verify the remote hash, verify tags, update docs. No force-pushing. Stop substantial
development if backup verification fails.
