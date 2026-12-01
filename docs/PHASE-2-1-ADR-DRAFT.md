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
1. ~~Windows atomic-save probe on a local drive~~ and ~~metadata probe~~ received (owner-reported, sections 11.1 and 11.7). Still open: network, USB, OneDrive, antivirus, open-handle behaviour of `File.Replace`, cross-volume, other filesystems and Windows versions.
2. Real-world, legally redistributable corpus (requirement 7) with a LICENSES file. **I could not fetch binary files here (Bash network off),** so
   this needs either the owner supplying files or a session with network access. Candidate sources to verify, not yet verified: PDF Association
   sample files, veraPDF corpus, Poppler and pdf.js test PDFs (check each file's licence individually).
3. Certified (DocMDP P=1/2/3) and FieldMDP samples plus a second validator for them (not available here; Acrobat verdicts require the owner).
4. A tested incremental prototype (annotation, form value, content-stream replacement) with the harness, on encrypted and xref-stream inputs.
5. Measurement of @cantoo/pdf-lib and PDFium-WASM on a machine with network access (still unmeasured).
6. Corrections: RESULTS.md /Size note; matrix limitations; licences audit remains Phase 10.

## 10. Isolation (requirement 10)
All experiments stay in `spikes/`, outside every tsconfig, test glob and the runner. No AGPL dependency, no weakened test, MASTER-VISION unchanged.

## 11. Windows atomic-save findings and save pipeline (owner-reported 2026-12-01)

### 11.1 Findings
Source: owner ran `spikes/phase-2.0/atomic-save-probe.mjs` on Windows, Node v26.13.1, local folder `C:\Users\SEN\pw-probe-sandbox`, baseline commit `7cf9b8e`.
The assistant has the owner's summary, **not** the raw JSON. **Owner-reported, one machine, one local NTFS-style folder; not independently verified.**

| # | Probe | Reported result | Meaning for the design |
| --- | --- | --- | --- |
| 1 | rename temp over existing file | OK | same-directory temp + `rename` replaces an existing file on this setup |
| 2 | replace while another handle is open | REJECTED, EPERM, original intact | a viewer, indexer or antivirus holding the file blocks replacement: **expected**, needs a clear message and retry |
| 3 | replace read-only file | REJECTED, EPERM, original intact | the read-only attribute is honoured; **expected**; ask the user, never clear the attribute silently |
| 4-6 | Unicode, multiple spaces, emoji names | OK | no filename defect seen |
| 7 | 324-character path | OK | long paths worked on this machine (settings of other machines unknown) |
| 8 | rename from OS temp dir | OK (same volume here) | says nothing about cross-volume: still write the temp file beside the target |
| 9 | .NET `File.Replace` with backup | OK | ReplaceFile with backup is available on this machine through PowerShell/.NET; Node has no native equivalent |
| 10 | crash before rename (child killed) | original intact, temp file left over | orphans happen and need cleanup (11.4) |

Totals reported: 10 tests, 8 OK, 2 safely rejected, 0 unexpected failures.

**Mojibake in the JSON display.** Linux check (assistant): the probe writes UTF-8 without a BOM, and reading the same bytes as Windows-1252 reproduces the
pattern the owner saw (for example `rÃ©sumÃ© æ—¥æœ¬èªž âœ“`). Most likely cause: Windows PowerShell 5.1 `Get-Content` without `-Encoding UTF8` (or a console code page)
decodes UTF-8 as ANSI. **This is consistent with a display issue, not proof**: confirm by `Get-Content <file> -Encoding UTF8` or opening the JSON in an editor. The probe's own
file operations were reported OK, which a filename defect would have broken. Proposed hardening: write names in JSON with `\uXXXX` escapes so no viewer can garble them.

### 11.2 Three properties, kept separate
- **Atomic visibility**: another reader sees either the old complete file or the new complete file, never a half-written one. Same-directory temp + rename gives this
  *on the volumes tested*; not tested on network shares, USB, OneDrive or with antivirus in the path.
- **Byte and metadata preservation**: the new file contains exactly the bytes we wrote (checked by re-reading), and for incremental saves the original bytes as a prefix.
  A replacement can also keep or lose the original's metadata (permissions, creation time, alternate data streams such as the downloaded-file marker). **Measured in 11.7:**
  Node `rename` lost creation time, the explicit ACL entry and the Zone.Identifier stream; .NET `File.Replace` kept every measured property except the intentionally changed content and last-write time.
- **Durability after power loss**: only an `fsync` of the temp file before the rename, and arguably of the directory afterwards, narrows this window. Node exposes
  `fsync` on a file (FlushFileBuffers on Windows); a directory flush is not portable. **A script cannot test sudden power loss and no guarantee is claimed.** Disk caches
  and network or cloud-sync layers can break the assumption.

### 11.3 Proposed save pipeline (design only)
1. **Preflight, no side effects.** Re-stat the target: if size, modification time or content hash differs from what was opened, ask (external change). Check the read-only attribute,
   that the directory accepts a new file, and free space (output estimate plus margin). Run the writer's `capabilities`/`plan`; signed, encrypted and unsupported cases refuse or disclose here.
2. **First-overwrite confirmation** (per document, per session) and the optional backup choice (D4).
3. **Write** to a temp file in the **same directory** (`<name>.pw-<random>.tmp`, created exclusively with the `wx` flag), streamed from a worker with cancellation and timeout. Never in the OS temp dir.
4. **Flush** (`fsync`) the temp file, close it.
5. **Validate the temp file independently** (section 6): reopen with a different parser, assert the intended edit is present, prefix check for incremental, signature digest re-check, page count, visual diff for fidelity edits.
   **Any failure: delete the temp file, report what failed, leave the original untouched.**
6. **Backup (if enabled)**: copy the original to `<name> (backup <timestamp>).pdf` in the same directory *before* replacement; verify the copy's size and hash. If the copy fails, do not replace.
7. **Replace** through a separate **file-replacement component** (11.7): on Windows prefer a metadata-preserving replacement (ReplaceFile semantics, same volume, with backup); plain `rename` is the fallback only where metadata loss is acceptable and disclosed. On EPERM/EBUSY/EACCES: retry a few times with short backoff for transient locks (antivirus), then stop. On a partial failure (ReplaceFile can leave the original under a backup name or the new file under its temp name) follow the recovery rules in 11.7.
8. **Post-check**: re-read the destination, compare hash with the validated temp bytes; report mismatch as an error with the backup location.
9. **Cleanup** the temp file on every path (success, failure, cancel). The user's document state stays "dirty" until step 8 succeeds.

### 11.4 Orphaned temp files
Identification relies on three things: the name pattern `*.pw-<16 hex>.tmp`, exclusive creation by the app, and a registry of in-flight saves
(`userData/pending-saves.json`, written before step 3, removed after step 9). On launch, for each registry entry whose process is gone: if the temp file exists, **offer** to delete it
(never auto-delete a file that does not match the pattern or is not listed; never touch the original or backups). Temp files from other sessions found by scanning are only *reported* with a
"delete" choice. Unvalidated temp files are never promoted to the original automatically after a crash.

### 11.5 Errors the UI must handle (Windows)
EPERM/EBUSY (file open elsewhere or locked): "The file is open in another program. Close it and try again, or Save As." EPERM on read-only: "This file is read-only. Save a copy instead, or
remove the read-only attribute yourself." EACCES/ENOSPC/ENAMETOOLONG/EXDEV, a vanished target, a changed-on-disk target: each its own message, each leaving the original intact and the document dirty.
Save As is always available as the safe fallback.

### 11.6 Not established (updated in 11.7)
Network shares, USB drives, OneDrive/Dropbox folders, real antivirus interference, ACL/ADS/timestamp preservation, power-loss durability, other Windows versions, Node 22 behaviour, behaviour
of `fsync` on the owner's drive, and cross-volume handling. No guarantee is claimed for any of these.

### 11.7 Windows metadata experiment and file-replacement recommendation
**Owner-reported result** (`spikes/phase-2.0/atomic-save-metadata-probe.ps1`, one Windows machine, one local filesystem, alternate data streams supported there, probe exit code 0).
The assistant has the owner's summary, not the raw output.

| Property measured | Node `fs.renameSync` over the original | .NET `File.Replace` (with backup) |
| --- | --- | --- |
| Creation timestamp | **lost** | kept |
| Explicit ACL entry | **lost** | kept |
| Zone.Identifier stream (Mark of the Web) | **lost** | kept |
| Content / last-write time | changed (expected) | changed (expected) |
| Every other measured property | not itemised in the owner's summary | kept |
| Backup file vs original | n/a | **all measured original properties preserved** |

Observed on one machine; **not a guarantee** for other volumes, Windows versions, accounts or permission setups.

Documented (Microsoft `ReplaceFile`, read 2026-12-01, not tested by us): it preserves creation time, short name, object ID, DACLs, encryption, compression and named streams not already in the replacement;
ACL preservation needs WRITE_DAC and can silently not apply when the "ignore ACL errors" flag is used; backup, replaced and replacement files must be on the **same volume**; the page makes **no atomicity claim**, and its
error codes 1175/1176/1177 describe partial-failure states (replaced file still present, or replacement file left under its temp name having inherited streams and attributes, or the original left under the backup name).

**Recommendation (subject to further testing; not approved for production):**
1. Prefer a **metadata-preserving replacement** on Windows. Plain Node `rename` silently dropped a security-relevant stream, an ACL entry and the creation time, which conflicts with the rule that a save must not silently weaken a file.
2. **Keep PDF writing separate from filesystem replacement.** The `PdfWriter` (section 5) produces and validates bytes in a temp file; a separate `FileCommitter` replaces the original. They share only a validated temp path and a result object, so either can be changed without the other.
3. **Policy for the Mark of the Web (owner-approved default, 2026-12-01): preserve Zone.Identifier when editing an existing downloaded PDF**, unless a separately approved security policy requires otherwise. It is security-relevant and was silently lost by Node rename in the Windows experiment. Any "unblock" or stripping must be an explicit, separately approved user action.
4. **Validate before replacing an original** (11.3 step 5); never replace on a validation failure; keep the optional backup and verify it before replacing.
5. **Recovery for interrupted or partially failed saves:** the in-flight registry (11.4) records original path, temp path, backup path and stage. On launch, a leftover state is *reported with options* (restore from backup, keep the new file, delete the temp file), never resolved automatically. After any replace error the app re-reads both names and tells the user exactly which file holds which content.
6. **Do not claim complete crash safety or power-loss durability.** `fsync` narrows a window; ReplaceFile and rename are not documented as atomic across a crash; the tests here cannot simulate power loss.
7. **How to call ReplaceFile from Electron is undecided and untested:** candidates are a PowerShell/.NET helper process (startup cost, antivirus and execution-policy exposure), a small native addon that calls `ReplaceFileW` (build, signing, maintenance cost), or pure-Node `rename` followed by re-applying metadata (cannot restore ACLs or creation time with core Node APIs, so **not equivalent**). Each needs its own evaluation before a choice.

Further testing that would be useful (only if the owner wants these guarantees): `File.Replace` while the target is open elsewhere, on a read-only target, across volumes, on a network share/USB/OneDrive path, with a mismatched ACL (WRITE_DAC missing), and on an NTFS file with many streams. None has been run; no guarantee is claimed for them.

### 11.8 Owner decisions of 2026-12-01
Native Windows helper executable approved as the preferred direction **subject to an isolated Windows feasibility experiment** (language not chosen; PowerShell/.NET is an experimental fallback needing separate validation and approval; never a silent downgrade to Node rename).
Permanent page rotation approved as the first production editing target (unsigned, unencrypted, structurally clean PDFs; signed and encrypted refused initially). Full text in `docs/PHASE-2-ARCHITECTURE-RECOMMENDATION.md` section 0.
The custom incremental writer still needs a separately approved implementation design. No production editing code is authorized.
