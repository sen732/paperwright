# Phase 2.0 spike results and proposed architecture (DRAFT for owner approval)

Status: experiments only. Nothing here is production code and nothing is committed. Evidence is **Linux, assistant-run**
(Node 22.23, qpdf 11.9.0, pikepdf 10.16, pypdf 6.17, pdf-lib 1.17.1, poppler 24.02, openssl). No Windows result exists
for anything below. Raw data: `results/matrix.json`, `results/summary.txt`. Re-run: `corpus/` then `run-engines.mjs`.

## 1. Method (what was measured and how it is kept independent)
- Corpus: 13 PDFs from independent producers: Chromium (tagged, Type0 subset fonts), LibreOffice (subset simple fonts),
  pikepdf (multipage, annotated, AcroForm, AES-256, owner-restricted AES-128, object streams), pypdf (true incremental
  revision), qpdf (linearized), and a hand-built **signed** PDF (PKCS#7 detached, self-signed; CMS verified by openssl).
  The corpus is synthetic and small: **no real-world, scanned, huge or hostile PDFs were tested** (D3 private samples pending).
- Engines under test: pdf-lib 1.17.1, qpdf CLI, pikepdf (= qpdf C++ library), pypdf incremental append.
  **Not measured here (no network): @cantoo/pdf-lib, PDFium-WASM.** Their findings below are documentation only.
- Operations: no-op, rotate, delete page, reorder, merge, metadata, add text. 308 runs; 207 produced a file; the rest are
  refusals, unsupported operations, or N/A (single-page files). Counts and reasons are in the matrix.
- Comparator (`lib/compare.py`) never uses the writer. Four separate dimensions: **byte** (identical, original kept as exact
  prefix, raw content-stream bytes), **structural** (`qpdf --check`, Encrypt, StructTreeRoot and element count, AcroForm,
  annotation counts, xref kind), **semantic** (pdftotext per page, Info, annotations, field values, rotations),
  **visual** (poppler raster difference per page; rotation compared after rotating back), plus **signature** (openssl over every
  /ByteRange). Known limits: the semantic check of page-structure operations (delete/reorder/merge) reports expected changes;
  tag/ActualText correctness of *added* content is not measured; pypdf's incremental output (including the `incremental.pdf` corpus file) carries a trailer /Size one larger than qpdf's
  count of the highest object number plus one; qpdf `--check` warns. **Correction (2026-12-01):** an earlier draft called this
  "benign" and attributed it to one file. It reproduces on every pypdf incremental output I inspected (xref-stream, linearized and the corpus file;
  other inputs not separately checked). All five readers still opened those files, which shows only that readers tolerate it. The cause inside pypdf
  and whether strict validators (Acrobat, veraPDF, preflight) reject it are **not established**. Details: docs/PHASE-2-1-ADR-DRAFT.md section 4.
- Harness defects found and fixed during the work (so earlier numbers are not used): single-page delete counted as failure,
  rotate visual compare, qpdf warning exit code, a font-subset detection bug.

## 2. Measured results

| Question | pdf-lib | qpdf CLI | pikepdf (qpdf lib) | pypdf incremental |
| --- | --- | --- | --- | --- |
| Output passes `qpdf --check` (non-encrypted inputs) | all | all | all | all |
| Byte-identical no-op | never (rewrites all) | never | never | yes (nothing appended) |
| Original bytes kept as exact prefix after an edit | no | no | no | **yes** (20/20 edits) |
| Visual difference on no-op | 0 | 0 | 0 | 0 |
| Tagged / form / annotation structure after non-structural ops | preserved | preserved | preserved | preserved |
| Silent metadata change on no-op | **yes** (Info/Producer/ModDate rewritten) | no | no | no |
| Digital signature still verifies after save | **0 of 5** | **0 of 3** | **0 of 5** | **3 of 3** (supported ops only) |
| Encrypted input | **refused** (clear error) | written; encryption **dropped** where I passed `--decrypt` (my choice; restrictions silently removed) | written, encryption kept (14/14) | 1 of 3 still encrypted; 2 outputs **failed qpdf --check** (owner-restricted file) |
| Add text/content | yes | **no** | yes | not implemented in spike |
| Delete/reorder/merge | yes | yes | yes | no (incremental only does append-style edits in this spike) |

Reading: every full-rewrite engine invalidates signatures and rewrites bytes; only an incremental append keeps both the signed
revision and the original bytes. Incremental append on **encrypted** files produced invalid output in 2 of 3 cases, so it must
not be used there without a purpose-built, validated implementation.

### Text editing in existing content streams (S2, `lib/textedit.py`)
Prototype decodes runs through ToUnicode, classifies fonts, replaces only when safe, and reports otherwise.
- Standard-14 simple font: replaced on all 4 pages; extracted text correct; `qpdf --check` clean; visual diff 0.23% (only the edited word).
- Chromium Type0 Identity-H subset, tagged: "grew"→"were" (all letters exist in the subset) replaced; text extraction correct; structure unchanged.
- LibreOffice subset simple font: same edit replaced. Typing a letter absent from the subset (e.g. "z") is **refused with the letter named**.
- Text not found / unreadable fonts: reported, never silent (a first version silently did nothing; fixed).
- Findings that the matrix must carry: kerning (TJ) adjustments are dropped on edited runs; new glyphs outside a subset need whole-run
  font substitution (needs a bundled font, D5); line reflow, text split across runs, Type3, vertical writing, RTL/ligatures and
  ActualText in tagged PDFs are **not handled and not tested**. This shows feasibility for a *growing supported matrix* (D6), not
  Acrobat-grade reflow.

## 3. Documentation-based findings (not measured by me)
- **qpdf**: licence page states Apache-2.0 (the fetched page did not address NOTICE/third-party components; to be audited in Phase 10).
  Debian tracker lists 19 CVEs 2015-2024, mostly memory-safety and recursion/DoS in the parser; the newest listed (CVE-2024-24246,
  heap overflow) is fixed in newer releases. Parser-bug class means: run it out-of-process, with timeouts, on untrusted input.
  Local facts: Linux `qpdf` is an 18 KB launcher over a 2.4 MB libqpdf with 18 shared-library dependencies; a Windows build must
  ship its own DLLs. I have **not** verified the Windows distribution, its size or its bundled-component licences.
- **@cantoo/pdf-lib**: MIT; adds SVG drawing; states it will maintain the fork "as long as we need it" and "cannot guarantee
  support for issues too far from our own roadmap". Incremental save/encryption claims were not confirmed.
- **@embedpdf/pdfium**: MIT wrapper around Apache-2.0 PDFium; README lists modification, forms, annotations, signature *verification*;
  save/incremental/text-object editing and Node/Electron use are **not documented**. Unmeasured.
- **Fonts (OFL)**: bundling with an app and embedding in PDFs (full or subset) are permitted; modified/subsetted *distributed font
  files* must stay OFL; Reserved Font Names matter; fonts cannot be sold alone. The OFL FAQ is not a legal opinion; per-font licence
  files and RFNs still need checking for any specific font chosen.

## 4. Proposed architecture (for approval; nothing implemented)
1. **Two save modes behind one command log**:
   a. *Incremental append* (original bytes untouched, prefix-verified) for edits that only add or replace objects: annotations,
      form-field values, metadata, page rotation, and text edits expressed as replaced content streams. Mandatory for signed PDFs.
   b. *Full rewrite* for structural edits (delete, reorder, merge, split, optimize), with a hard rule: **refuse when the file is
      signed**, unless the user explicitly accepts that signatures will be invalidated (never silent), and refuse or require an
      explicit password flow for encrypted files.
2. **Writer**: a purpose-built TypeScript object-level writer (parse with pdf.js-independent code or pdf-lib's parser, append a new
   section) for mode (a); pdf-lib 1.17.1 (MIT, existing) only for creating new content in mode (b). pdf-lib's silent Info rewrite and
   encrypted-input refusal are handled by explicit options and checks. This keeps everything permissive and offline.
3. **Validation chain, independent of the writer**: structural re-parse by pdf.js (already in the app) plus `qpdf --check` where
   available; byte-prefix check for mode (a); signature ByteRange re-verification; a fidelity harness equivalent to `lib/compare.py`
   run in CI on the corpus. A save that fails validation is discarded and the original stays untouched (D4).
4. **qpdf**: remain test-only for 2.1. Bundling it as a sidecar is feasible (Apache-2.0, process isolation, timeout) but adds a
   per-platform binary, a parser-CVE surface, and a Windows packaging/licence audit I have not done. Decide after 2.1 shows what the
   TS writer cannot do. Not adopted yet.
5. **Rejected for now**: MuPDF/AGPL (D1); @cantoo/pdf-lib and PDFium-WASM stay *unevaluated candidates* until measured on a machine
   with network access; the approach above does not depend on them.

## 5. Risks and gaps
- Everything is Linux; Windows atomic-save behaviour is unmeasured (`atomic-save-probe.mjs` is ready for the owner to run; its Linux run is meaningless for Windows).
- Corpus is small and synthetic; no scanned, huge, malformed or real signed (Acrobat/eIDAS) files; signature check is cryptographic digest only, not certificate-chain trust.
- A purpose-built incremental writer is real engineering effort and the main schedule risk; the spike proves the *principle* (pypdf) not my implementation.
- Tagged-PDF accessibility of newly added content is not measured.
- Licensing audit (Phase 10) is still mandatory and not done.
