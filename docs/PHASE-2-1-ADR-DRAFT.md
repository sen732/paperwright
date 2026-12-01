# ADR (DRAFT): Phase 2 PDF writing architecture

(The owner's 2026-12-01 instruction folds all of this into **Phase 2**; the file name keeps "2-1" only for continuity. No separate phase numbering is implied.)

Status: **DRAFT for owner review. No production code exists or is authorized.** Decision 2 of the 2026-12-01 review approved the
dual-mode direction *conditionally*; the custom TypeScript writer is **not** approved for production. Evidence is Linux-only
(assistant-run) unless stated. "Tested" means measured in `spikes/phase-2.0`; "documented" means read from a source;
"unverified" means neither.

## 1. Decision proposed
- **Dual-mode save** behind one **command model** and one **replaceable `PdfWriter` interface** (section 5).
  - *Incremental* for operations that only add or replace objects.
  - *Full rewrite* for structural reconstruction.
- **Independent validation of every saved file** before it replaces the original (section 6). Failure discards the output.
- **Explicit unsupported-case detection**; never silent signature invalidation, never silent removal of encryption.
- qpdf remains test-only. Engine choice (custom TS writer, pdf-lib, a fork, PDFium, qpdf sidecar) stays open until the gates in
  section 9 pass.

## 2. Signatures (requirement 1)
Documented (not tested by me, no Acrobat available here):
- A signature's /ByteRange covers fixed bytes. **Preserving the signed bytes is not the same as preserving validity**: an incremental
  update appended after signing leaves the cryptographic check passing. Whether the document is still *acceptable* depends on what
  changed. The NDSS 2021 "Shadow Attacks" paper shows well-formed post-signing updates can change what is displayed while the
  digest still verifies, and that vendors respond by analysing the update, not just the ByteRange.
- **DocMDP** (certification) levels: P=1 no changes at all (even another signature or a timestamp breaks it); P=2 form filling and
  signing; P=3 form filling, signing and annotations. **FieldMDP** locks named fields; changing a locked field invalidates the signature.
- Adobe community reports Acrobat rejecting DSS additions after a P=1 certification contrary to ISO 32000-2: validator behaviour
  varies by product and version.

Tested: a hand-built signed file; pypdf's incremental append kept the original bytes as a prefix and `openssl cms -verify` of the
original ByteRange still passed (3/3). Every full rewrite (pdf-lib, qpdf, pikepdf) broke it (0/13). Certificate-chain trust, DocMDP
change analysis and Acrobat's verdict were **not** tested; no certified (DocMDP) sample exists in the corpus.

Proposed rules (to be proven by tests before they become guarantees):
1. Detect signatures (Sig fields, /Perms /DocMDP, FieldMDP /Lock) on open and show them; never hide them.
2. Signed file + full-rewrite operation: **refuse**, or require an explicit "invalidate signatures" confirmation that is logged in the UI.
3. Signed file + incremental operation: allowed only if the operation is in the DocMDP-permitted set for the strictest certifying
   signature (P=1: none; P=2: field values and signatures; P=3: plus annotations). Text/content edits and page changes: **never** allowed
   on certified or signed files without invalidation. Unknown DocMDP/FieldMDP structure: refuse.
4. After any save of a signed file, re-verify the original ByteRange digest and report the result; the UI says "original signed revision
   intact" and never "signature valid" (validity includes trust and change analysis that Paperwright does not yet perform).

## 3. Supported incremental operations (requirement 2): tested vs not
Only pypdf's incremental append was measured, and only for **no-op, metadata and page rotation**: 20/20 outputs kept the original bytes as a
prefix and passed `qpdf --check`, except where noted in section 4. Everything else is **unsupported until tested**:
| Operation | Status |
| --- | --- |
| Metadata (Info) | tested via pypdf on the non-encrypted corpus files: works; XMP sync not tested |
| Rotate page | tested: works |
| Add / edit annotation, form value, text edit by replaced content stream | **not tested as incremental** (the text-edit prototype rewrote the file) |
| Delete / reorder / merge / split | structural: full rewrite only |
| Anything on encrypted files | **not supported**: 2 of 3 incremental outputs failed `qpdf --check` |

## 4. Cross-reference, object streams, trailers, generations, malformed input (requirement 4)
Tested (`spikes/phase-2.0/robustness`, 13 files, 5 independent readers, 20 s timeout):
- Readers **disagree** about damaged files. pdf.js, poppler and pikepdf silently reconstruct bad startxref, shifted offsets, missing endobj,
  wrong stream length, trailing junk, junk before the header and a missing EOF; qpdf warns; pypdf rejects a missing EOF and a truncated tail;
  an unbounded page-tree cycle is rejected by four of five readers (poppler returned success); 20,000-level nesting is rejected by all but
  qpdf. **"It opens" is not validation.**
- **Incremental append onto damaged input is dangerous.** pypdf wrote output without complaint for bad-startxref, missing-endobj and shifted-offset files, kept
  the original prefix, passed qpdf with warnings, and the intended edit was **invisible to poppler in all three cases**. A silent lost edit is worse than a
  refusal. Rule: append only when the previous section parses with **no reconstruction**; otherwise fall back to rewrite (unsigned) or refuse (signed).
- **pypdf `/Size` discrepancy.** Observed: pypdf's incremental output declares trailer /Size 16 where the original declared 15 and qpdf counts
  highest object number 14 (one plus that is 15); `qpdf --check` warns "reported number of objects (16) is not one plus the highest object number (14)". It
  reproduced on the xref-stream, linearized and pypdf-incremental corpus files; classic-xref inputs were not separately checked. What it demonstrates: a
  writer must itself recompute /Size and the xref entries, and "five readers opened it" does not establish validity. What remains uncertain: why pypdf does
  this (reserved but unwritten object number is a hypothesis, not checked in its source), and whether Acrobat, veraPDF or preflight reject it.
  My earlier RESULTS.md note called this benign and single-file; that was wrong and is corrected there.
- Harness note: the first pdf.js probe run reported REJECT for every file because of a bug in my script (`doc.destroy` is not a function). That was a harness
  failure, not a parser result. The probe now separates REJECT (a parser exception) from HARNESS-ERROR and aborts when a known-valid file fails in any reader.
- Appending to a **linearized** file works but the result is no longer linearized (expected; must be reported, not hidden).
- Mixed xref-stream and classic sections, object generations above 0, free-list handling, hybrid-reference files and /Prev chains longer than
  two: **not tested**. Required corpus additions.

## 5. Replaceable writer interface (requirement 3), design only
```ts
interface PdfWriter {
  readonly id: string;                       // "ts-incremental", "pdflib-rewrite", ...
  capabilities(doc: DocumentFacts): WriterCapabilities;   // per-operation: supported | unsupported(reason)
  plan(doc: DocumentFacts, commands: EditCommand[]): SavePlan; // mode, objects touched, risks; NO side effects
  write(plan: SavePlan, source: Uint8Array | FileHandle): AsyncIterable<Uint8Array>; // streams, supports abort
}
interface DocumentFacts { signed: SigInfo[]; docMdp?: 1|2|3; encrypted: EncInfo|null; tagged: boolean; hasForms: boolean;
  xrefKind: 'table'|'stream'|'hybrid'|'reconstructed'; linearized: boolean; incrementalSections: number; warnings: string[] }
```
The command model, the capability check, the validator chain and the save-to-disk step are engine-independent; a writer only turns a
validated plan into bytes. A pdf-lib-backed rewrite writer, a custom incremental writer and (later) a qpdf or PDFium writer can sit behind
the same contract and be compared by the same fidelity harness. This is a design sketch, not code.

## 6. Independent validation (requirement 6)
Structure: re-parse with a **different** parser than the writer (pdf.js in-app; `qpdf --check` in CI and optionally on the owner's PC),
check the intended edit is visible (semantic assertion, see section 4), check the prefix for incremental saves, re-verify signature digests,
check trailer /Size, xref offsets and page count. Visual: raster-compare original and output per page (poppler in CI; pdf.js render in-app for
user-visible diff). Both live in `spikes/phase-2.0/lib/compare.py` today and must be ported to TypeScript tests before 2.1 (CI tool availability on
Windows is unverified).

## 7. Encryption (requirement 5)
Tested: pikepdf rewrite kept encryption on 14/14 outputs (same password supplied); pdf-lib refused encrypted input clearly; the qpdf CLI dropped
encryption when told to (`--decrypt`). **No engine enforced the owner-restricted permissions**: pikepdf and qpdf edited a file whose permissions
forbid modification without objecting. So permission enforcement is Paperwright's job.
Proposed: decrypt only in memory with a user-supplied password; respect /P and the encryption dictionary (refuse edit classes the file forbids,
no bypass); save re-encrypted with the original parameters or refuse; offering "remove security" is a separate, explicit feature that requires the
owner password and says what it does. Incremental write on encrypted files needs new strings and streams encrypted with the file key (RC4,
AES-128, AES-256 differ): a custom writer must implement and test all three; until then encrypted files are rewrite-only or read-only.
Password entry UI does not exist yet.

## 8. What cannot safely preserve what (requirement 9), current knowledge
| Operation | Signatures | Encryption | Forms | Tags / accessibility |
| --- | --- | --- | --- | --- |
| Any full rewrite | **destroyed** (tested 0/13) | engine-dependent; must be re-applied (tested pikepdf) | preserved (tested) | preserved structurally (tested); **new content untagged** |
| Incremental metadata/rotate | original revision intact (tested) | **unsafe** (tested failures) | preserved | preserved |
| Add page content / text edit | invalid under DocMDP; otherwise untested incremental | unsupported | n/a | needs marked-content + structure entries (**not tested**); edited text may leave stale ActualText |
| Delete/reorder/merge | destroyed | as above | field /Parent and /Kids repair needed (**not tested**) | struct tree page refs need updating (**not tested**) |

## 9. Gates before the owner is asked to approve 2.1 implementation
1. Windows atomic-save probe results from the owner (local drives; also network/OneDrive/USB if wanted).
2. Real-world, legally redistributable corpus (requirement 7) with a LICENSES file. **I could not fetch binary files here (Bash network off),** so
   this needs either the owner supplying files or a session with network access. Candidate sources to verify, not yet verified: PDF Association
   sample files, veraPDF corpus, Poppler and pdf.js test PDFs (check each file's licence individually).
3. Certified (DocMDP P=1/2/3) and FieldMDP samples plus a second validator for them (not available here; Acrobat verdicts require the owner).
4. A tested incremental prototype (annotation, form value, content-stream replacement) with the harness, on encrypted and xref-stream inputs.
5. Measurement of @cantoo/pdf-lib and PDFium-WASM on a machine with network access (still unmeasured).
6. Corrections: RESULTS.md /Size note; matrix limitations; licences audit remains Phase 10.

## 10. Isolation (requirement 10)
All experiments stay in `spikes/`, outside every tsconfig, test glob and the runner. No AGPL dependency, no weakened test, MASTER-VISION unchanged.
