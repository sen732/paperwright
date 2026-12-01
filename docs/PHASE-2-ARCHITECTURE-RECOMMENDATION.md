# Phase 2: production architecture recommendation and approved direction

Status: **direction approved by the owner on 2026-12-01 (section 0); production PDF editing implementation is NOT yet authorized.** The custom incremental PDF writer still needs a
separately approved implementation design. Baseline commit `d5ad8f7`.

## 0. Owner decisions recorded (2026-12-01)
**Decision 1, Windows file replacement.** A small, purpose-built **native Windows helper executable** is the preferred direction, **subject to a successful isolated Windows feasibility experiment**. Requirements:
use `ReplaceFileW` where appropriate; preserve ACLs, creation time and Zone.Identifier per the approved security policy; keep the helper isolated from the PDF writer and renderer; a restricted, validated request/response contract;
no arbitrary command execution or unsafe path handling; report exact Windows error codes and distinguish complete success from partial failure; test read-only files, open handles, access denied, long paths, Unicode paths and cross-volume
behaviour; define cancellation boundaries, helper crash recovery, backup recovery and orphan cleanup; no claim of atomicity or power-loss durability without evidence; evaluate packaging, binary size, offline operation, licences and
reproducible builds; **never silently downgrade to ordinary Node.js rename**. PowerShell/.NET stays an **experimental fallback candidate; production use requires separate validation and approval.**
**Do not commit to Rust, C, C++ or any language** until the Windows toolchain and packaging implications are evaluated.
**Security policy (default):** preserve Zone.Identifier when editing an existing downloaded PDF, unless a separately approved security policy requires otherwise.
**Decision 2, first production editing target:** permanent page rotation (once the architecture and save infrastructure are ready). Initial support: unsigned, unencrypted, structurally clean PDFs only; **signed and encrypted documents are refused
initially with clear explanations.** Required: rotate 90/180/270 written into the real PDF structure (not simulated); correct inherited `/Rotate`; immediate viewer update; undo/redo; unsaved-changes indicator; Save and Save As; reopen with rotation preserved;
independent output validation; unrelated content preserved; unsupported documents handled without corruption; tests for cancellation, failed saves and crash recovery; real Windows Electron testing. xref streams, object streams, incremental sections,
linearized PDFs and annotation behaviour must be investigated **before** declaring support for them.
The sections below are the assistant's analysis; where they differ from the decisions above (for example "disclosed fallback", "refuse or require invalidation"), **section 0 governs.**

Evidence labels: **Tested-L** (assistant, Linux, synthetic corpus), **Tested-W** (owner-reported Windows, one machine, one local filesystem),
**Documented** (read from a primary source, not tested by us), **Assessment** (my engineering judgement, unmeasured).
Details and raw tables: `docs/PHASE-2-1-ADR-DRAFT.md` (file name kept for continuity; it is Phase 2 work), `spikes/phase-2.0/`.

## 1. Decisions already taken (owner)
Dual-mode save (incremental where demonstrably safe, full rewrite where structure requires it); shared command model; replaceable `PdfWriter`; independent validation;
explicit unsupported-case detection; no silent signature invalidation or encryption removal; qpdf test-only; no AGPL. PDF writing is separate from filesystem replacement.
Metadata-preserving Windows replacement preferred; **Zone.Identifier is preserved by default when editing an existing downloaded PDF** unless a separately approved security policy says otherwise.
No silent fallback to an unsafe replacement. ReplaceFile atomicity and power-loss durability are **not** assumed.

## 2. File-replacement component: the three options

What the evidence settles: the *Win32 ReplaceFile semantics* keep the measured metadata (Tested-W via .NET `File.Replace`) and Node `rename` does not (Tested-W: lost creation time,
an explicit ACL entry, Zone.Identifier). What it does **not** settle: how the app should call ReplaceFile. No candidate delivery mechanism other than PowerShell/.NET has been run on Windows, and
the native options cannot be built here (the Windows Rust target and a Windows C toolchain are not installed, and the workspace has no network).

| Criterion | A. PowerShell/.NET helper | B1. Native helper executable (small, purpose-built) | B2. In-process native call (N-API addon or FFI such as koffi) | C. Pure Node (`fs`) |
| --- | --- | --- | --- | --- |
| Metadata preservation | **Tested-W: kept** (ReplaceFile semantics) | Same API, **untested** | Same API, **untested** | **Tested-W: loses creation time, ACL entry, Zone.Identifier.** Core Node cannot restore ACLs or creation time |
| Error detail | Exception text; partial-failure codes 1175/1176/1177 awkward to read | Raw Win32 error codes, structured output (Assessment) | Raw error codes (Assessment) | errno strings only |
| Security / exposure | Needs `powershell.exe`; under AppLocker/WDAC Constrained Language Mode, only allowed .NET types are callable and `System.IO.File` was not among the types shown on Microsoft's page (**Documented, partly; not tested**), so it may be blocked on managed machines; antivirus often scrutinises PowerShell children (Assessment); argument quoting/encoding risks (we already hit UTF-8 vs ANSI display mojibake, Tested-W) | No interpreter; fixed argument list passed without a shell; small attack surface; but a new native binary to maintain, scan and sign (Assessment) | No extra process; a bug or crash takes down the Electron process; ABI tied to Electron/Node versions for N-API addons (Assessment) | Smallest surface |
| Reliability | Cold start cost unmeasured; depends on a Windows component whose availability is outside our control | One process per save; deterministic; independent of Electron ABI | Fastest call; failure modes hit the app directly | Simplest |
| Cancellation / timeouts | Kill the process tree (Assessment) | Kill the process; a hung antivirus-blocked call cannot freeze the app | A blocking synchronous Win32 call cannot be cancelled; would need a worker thread | `fs` promises are not cancellable mid-rename either |
| Packaging | Nothing to ship (OS component), but version differences between Windows PowerShell 5.1 and PowerShell 7 | One extra `.exe` as an unpacked resource per architecture (x64, arm64); code-signing and SmartScreen/antivirus reputation matter (Assessment) | Prebuilt binary per Electron ABI/arch; koffi advertises prebuilt Windows x64/arm64 binaries and MIT licence (**Documented**; its page does not mention Electron or wide-string calls: must be tested) | Nothing |
| Licensing | OS component, nothing redistributed | Our own code; Rust std and `windows-sys` are MIT/Apache-2.0 (**Assessment, verify in audit**), or plain C with no dependency | koffi MIT (**Documented**) | None |
| Offline | Yes | Yes | Yes | Yes |
| Evidence level | Windows result exists | **None yet** | **None yet** | Windows result exists (negative) |

**Option C is rejected for the default path.** It silently drops a security marker, permissions and the creation time, which breaks the rule that a save must not silently weaken a file.
It remains acceptable only where the volume does not support the metadata and the user is told (explicit, not a silent fallback).

### Recommendation (approved as direction, subject to the feasibility experiment): **B1, a small native helper executable; PowerShell/.NET (A) is the only measured reference and an experimental fallback candidate**
Why B1: it keeps the proven semantics (ReplaceFile) without depending on PowerShell policy or an interpreter, isolates crashes and hangs from the app, can be killed on cancel/timeout,
exposes exact Win32 error codes so the 1175/1176/1177 partial-failure states can be reported and recovered, and does not couple to Electron's ABI the way an addon would.
**Honest limits of this recommendation:** B1 has no measurement yet; I chose it on documented behaviour and engineering judgement. If a spike shows signing, antivirus or build cost is unacceptable,
A is the evidence-backed candidate, but its production use needs separate validation and approval, with the Constrained-Language-Mode risk disclosed and a clear error (never a silent switch to `rename`).
**Gate before approval for production:** a B1 spike (source plus build instructions, run by the owner on Windows) must reproduce the metadata results (creation time, ACL entry, Zone.Identifier, backup) and add open-target, read-only-target,
cross-volume and missing-WRITE_DAC cases, with a malformed-argument and path-edge test (Unicode, long path, trailing dot, reserved names). The implementation language is **not chosen**; it is decided only after the toolchain and packaging implications are evaluated. The owner would need a Windows build toolchain, or I need network access to a Windows target to cross-compile; neither exists today.

### Contract (any option)
`replace(tempPath, targetPath, backupPath?) -> { status, win32Error?, state }` with explicit states: `replaced`, `replaced-metadata-partial` (e.g. ACL not applied), `not-replaced-original-intact`,
`original-at-backup-new-at-temp` (1177-like), `unknown-reread-required`. The caller never infers success from an absent error: it re-reads both names (11.7 of the ADR). Same volume required; a cross-volume target is refused with a clear message, not
copied silently. Permission or lock errors are expected cases with clear user-facing messages; Save As is always available.

## 3. Smallest genuinely functional first feature (to validate the architecture end to end)
**Recommendation: permanent page rotation, saved with an incremental update**, on unsigned, unencrypted, structurally clean PDFs.
Why it is the smallest real feature that crosses every layer:
- user-visible and persistent (rotate page(s), Save, reopen elsewhere: rotated), so it is not a placeholder;
- needs the **command model** with undo/redo and dirty state, the **PdfWriter** (an incremental section that changes one dictionary key per page, no content-stream work), the
  **validator chain** (reopen with a different parser, assert the new `/Rotate` is readable, original bytes are an exact prefix, `/Size` and xref correct, visual diff equals the expected rotation), the **FileCommitter**
  (same-directory temp, flush, validate, backup, metadata-preserving replace, recovery), worker isolation, cancellation, Save and Save As over validated IPC, and a Windows Electron test;
- exercises refusals that must exist anyway: signed (**refused initially**; rotation is not an allowed change under DocMDP P=1/2/3 as documented in the ADR), encrypted (**refused initially**), damaged or reconstructed-xref input, forms and tagged files kept intact;
- existing evidence: pypdf incremental rotate kept the original bytes as a prefix and passed `qpdf --check` on the non-encrypted corpus (Tested-L).
Must-test cases beyond that evidence: **inherited `/Rotate`** from a parent Pages node (the writer must write an explicit value on the page), existing non-multiples handling (`/Rotate` must be a multiple of 90), xref-stream and object-stream inputs, files with several incremental sections, linearized input (result disclosed as no longer linearized), CropBox/MediaBox interaction, and annotations on rotated pages.
Runner-up: editing document metadata (Info and XMP) is smaller still but exercises less (no visual validation, no page model); better as the second feature.
Not first, on purpose: text editing (hardest, highest corruption risk), delete/reorder/merge (full-rewrite mode and signature refusal), annotations (appearance streams).

## 4. What this recommendation does not claim
No Windows result for B1/B2; no network-share, USB, OneDrive, antivirus or power-loss claims; no claim that ReplaceFile is atomic or durable; no corpus beyond synthetic files; the custom incremental writer is
still **not approved for production** and is the largest engineering risk. The licensing audit (dependencies, any native helper, fonts) remains mandatory before release.

## 5. Status of the decision requests
1. File replacement: **approved as direction (B1) subject to the feasibility experiment**; A is an experimental fallback candidate needing separate approval; C rejected as a silent default. Language not chosen.
2. First feature: **page rotation approved as the target**, once the architecture and save infrastructure are ready; signed and encrypted refused initially.
3. Next work: prepare the isolated Windows native-helper feasibility experiment (toolchain, what it installs, files created, safe run, verification, result capture, packaging). No production code.
