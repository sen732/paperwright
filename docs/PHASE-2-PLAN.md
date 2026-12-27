# Phase 2 Plan: Page Management and Content Editing

**Status: plan approved with decisions D1 to D7 (owner, 2026-11-30). Only sub-checkpoint 2.0
(research and isolated experimental spikes) is authorized. 2.1 and production PDF writing are NOT
authorized until the owner separately approves the chosen architecture. Every commit and push,
including experimental work, needs the owner's approval of the exact file list.** Nothing in this plan is verified
capability; where it depends on a library or technique I have not tested, it says so.

Authority: [MASTER-VISION.md](MASTER-VISION.md) §2 (full content editing), §3 (complete page
management), §17 (testing), §18 (licensing), §19 (backup), §20 (Phase 2 = "Page management and
content editing"). This plan does **not** reduce the project's scope: annotations (§4),
watermark removal (§5), permanent redaction (§6), forms (§7), OCR (§8), conversion (§9),
compression (§10), security and signatures (§11), accessibility (§12), archival/print (§13),
advanced capabilities (§14), the full desktop UI (§15) and the mandatory comprehensive
licensing audit before the final release checkpoint all remain in the roadmap for their own
phases. Phase 2 is only the first slice of "write a PDF", and later phases build on it.

## 1. Ground rules (apply to every sub-checkpoint)

1. **No fake features.** A button, menu item or shortcut exists only when the operation behind
   it works, is tested, and is recorded in the feature matrix. Unfinished operations are absent
   or visibly disabled with the reason, never simulated.
2. **No white-rectangle "text editing".** Editing existing text changes the page's content
   stream, or the operation is reported as unsupported (MASTER-VISION §2).
3. **Detect and report, never corrupt.** Unsupported fonts, encodings, layouts, encrypted files
   and damaged structures produce a clear message and leave the file untouched.
4. **The original file is never at risk.** Writes are atomic; a crash, cancellation or failed
   validation leaves the original unchanged and byte-identical.
5. **Save-and-reopen is the definition of done.** An edit is "working" only after the saved file
   reopens, renders as expected, and passes independent validation (section 6).
6. **Offline.** No network access, no cloud service, no telemetry.
7. **Windows from the first line.** All eight issues found in Phase 1 validation surfaced only
   on Windows runs, and four of them (#5 to #8 in STATUS-PHASE-1.md) were Windows path handling that
   Linux tests could not see. Every
   sub-checkpoint includes explicit Windows path tests (`path.win32` rules on any machine) and a
   real Windows run by the owner before it is called done.
8. **Evidence conventions stay.** Linux (assistant), Windows (owner-reported), manual
   (owner-reported). No claim without a test that exercised it on the stated platform. The
   original project's tests are never counted.
9. **Approval gates.** Every commit and push waits for the owner's approval of the exact file
   list; every sub-checkpoint ends with an owner Windows rerun; Phase 2 is finalized only by the
   owner.

## 2. What exists today and what Phase 2 needs that does not

| Today (Phase 1, `36d7500`) | Phase 2 needs |
| --- | --- |
| pdf.js reads and renders; it cannot write PDFs | A PDF **writing** pipeline |
| `pdf-lib` is used **only in tests** to generate fixtures | A production decision on the write library (section 4) |
| `qpdf` is a **test-only** tool (encrypted-file fixtures) | Independent output validation, possibly also in the product (decision D2) |
| One IPC channel, read-only (`paperwright:open-pdf-files`) | Validated Save / Save As channels; the renderer never touches the file system |
| Documents are immutable byte arrays in tabs | A document model with an edit session, undo/redo, dirty state |
| No unsaved-changes protection | Close/exit prompts that prevent data loss |
| No real-world or large-file corpus | A corpus and performance and memory measurements (section 6) |
| No fonts bundled for new text | A licensed font strategy for Unicode text (decision D5) |

## 3. Scope (all of MASTER-VISION §2 and §3)

**Page management (§3):** insert, delete, duplicate, replace, extract and reorder pages (drag
and drop); merge and split; rotate (saved to the file); crop; resize; change orientation;
insert blank pages; copy pages between documents; headers and footers; page numbering; custom
page labels; backgrounds; bookmarks and named destinations; internal and external links. All
operations must preserve PDF validity and unrelated content.

**Content editing (§2):** select, edit, replace and delete existing text; change font, size,
colour, style (bold, italic, underline), alignment, character and line spacing; edit rotated
text; Unicode editing; search and replace; add new text; move and resize text objects; insert
images; select, replace, crop, resize, rotate, move and delete existing images; add and edit
vector shapes; edit hyperlinks; preserve surrounding content; undo and redo; save changes into
actual PDF content.

Editing **existing** text is the hardest item in the project (fonts are often subsets, encodings
vary, text may be clipped, in patterns, in Type 3 fonts, or split into positioned fragments).
Per MASTER-VISION §2 the plan commits to a documented **supported matrix** with explicit
detection and reporting of everything outside it, expanding over sub-checkpoints; it does not
promise that every PDF's text is editable. Decision D6 asks the owner to confirm that framing.

## 4. The write-engine decision, with evidence and unknowns

I checked the current documentation of the main candidates (sources at the end). Capabilities I
have **not** tested myself are marked.

| Option | What the documentation says | Licence | Open questions |
| --- | --- | --- | --- |
| **pdf-lib** (already a dev dependency, 1.17.1) | Creates and modifies PDFs, forms, embedding. States there are no APIs to remove or edit page text outside form fields; no text extraction | MIT | Upstream maintenance is described as limited by the fork that depends on it. Fidelity on real-world files: **untested** |
| **@cantoo/pdf-lib** (fork) | Adds SVG drawing and incremental-update support (`saveIncremental`); same editing limits; maintained "as long as we need it", no guarantee beyond its roadmap | MIT | Real maintenance health and fidelity: **untested** |
| **PDFium (WASM), e.g. `@embedpdf/pdfium`** | Wrapper README lists rendering, text, forms, annotations, signature verification and "PDF modification and creation" as feature names, with no API detail; says nothing of page-object editing, saving, Node or Electron | Wrapper MIT; PDFium Apache-2.0 | Whether page-object and text editing and saving are exposed, and whether it runs in an Electron worker: **unverified; needs a spike** |
| **MuPDF** | Licensed under the **GNU AGPL**, which requires releasing the full source of systems built with it, or a paid commercial licence | AGPL or commercial | Needs an owner decision on the project's own licence (D1). **Not recommended** unless the owner chooses an AGPL-compatible licence for Paperwright |
| **qpdf** (C++ library / CLI) | Strong structural tool; used here already for validation | Apache-2.0 | Shipping it means a bundled Windows binary or library binding; currently test-only |
| **Own content-stream engine** | Required in any case for editing existing text and images: parse and rewrite content streams, map fonts and encodings | Project's own | Large effort; the core risk of Phase 2 |

**Hypothesis to test (not a decision):** structural page operations through a pdf-lib-class
library in a worker; an in-house content-stream editor for existing text and images; qpdf and
pdf.js as **independent** validators. PDFium is the main alternative to evaluate. Sub-checkpoint
2.0 exists to replace this hypothesis with a measured decision.

## 5. Architecture

- **Document model.** A tab holds the original bytes plus an **edit session**: an ordered list
  of commands (the command pattern). Undo/redo moves a cursor in that list; a command is a pure
  function over the write session, so each is individually testable. The viewer re-opens the
  materialized bytes for the changed pages; unchanged pages are not re-rendered.
- **Write in workers.** Parsing, rewriting and validation run in the existing worker pool with
  its timeout, cancellation and crash recovery. A hostile or huge file can be cancelled and
  cannot freeze the app. Memory ceilings are measured in 2.0 and enforced.
- **Saving.** First implementation is a **full rewrite**; incremental update is added where
  signatures later require it (Phase 4). Save and Save As go through new validated IPC
  channels: the main process shows the native Save dialog, receives bytes, validates size and
  schema, writes a temporary file in the target directory, flushes, validates it (section 6),
  then atomically replaces the target. Windows specifics are designed in, not patched later:
  retry on `EBUSY`/`EPERM` (antivirus and indexers), read-only and locked targets, UNC and long
  paths, reserved names, case-insensitivity, same-volume rename.
- **No silent overwrite.** Exact "Save" semantics are decision D4.
- **Renderer stays sandboxed.** No file-system or Node access is added to the renderer; the
  preload bridge gains only the new validated channels, each with argument validation tested
  the same way `validateOpenPdfFilesArgs` is.
- **Unsaved-changes protection.** Dirty indicator per tab; prompts on tab close, window close
  and app exit; the close path is covered by Electron tests.

## 6. Verification strategy (MASTER-VISION §17)

| Requirement | How it is met |
| --- | --- |
| Unit tests | Pure logic: command objects, geometry, label and numbering logic, path rules |
| Engine tests | Real generated PDFs: every operation, with exact structural assertions (page count, page order, boxes, rotation, resources, labels, outlines, link targets) |
| PDF output verification | Inspect the saved bytes, not the in-memory model |
| **Save-and-reopen** | Every operation test saves, reopens in pdf.js, renders, and compares pixels or text with the expectation |
| **Independent parser validation** | Each saved file must pass `qpdf --check` and reopen in pdf.js; a third parse with the write library is **not** counted as independent. qpdf is already required on both test machines. (`mutool`-style tools are AGPL and would be considered test-only if ever used; not planned.) |
| **No-op round trip** | Opening and saving with no edits must preserve page count, page content streams, metadata, outlines, annotations and form fields; the fidelity harness lists exactly what changes, and any loss is a defect or a documented limit |
| Unrelated-content preservation | For each edited file, untouched pages' content-stream hashes and rendered pixels must be unchanged |
| UI interaction tests | Chromium tests on the production CSP build, as today |
| Real Electron tests | `test:electron` grows save, close-with-unsaved-changes, and dialog-cancel cases |
| Windows compatibility | `path.win32`-rule tests on any platform; owner's Windows run per sub-checkpoint; manual checklist items per sub-checkpoint |
| Real-world documents | See D3: a small corpus (hash manifest, licences recorded, files outside the repo if not redistributable) covering scans, forms, tagged, large, malformed, many fonts, non-Latin text |
| Large-file performance | Measure first (2.0 defines the corpus and the metrics), then set budgets from measurements; no invented targets |
| Cancellation and failure | Kill the worker mid-save, fill the disk, lock the target, corrupt the input: the original must stay byte-identical |
| Memory leaks | Repeated edit/undo/save cycles with heap measurement (Phase 1 only counted DOM and canvases) |
| Security | Malformed object counts, recursion and decompression bombs against the writer, IPC argument fuzzing, save-path validation with Windows-shaped inputs |
| Accessibility | Keyboard-operable page management, labelled controls, focus order tested; screen-reader testing is recorded as not done until it is |
| Regression | Every defect found adds a failing-first test; the strict runner (a skip is a failure) stays |

Each feature's matrix row records implementation, engine test, UI test, real-document and
platform status, and known limitations (§17 statuses: Verified, Implemented but unverified,
Partially implemented, Unsupported, Blocked).

## 7. Sub-checkpoints

Each ends with: tests and typecheck and build green on Linux, a pre-commit gate (staged-file
list, `MASTER-VISION.md` unchanged, no secrets, no unsafe casts, no skipped tests), owner
approval, push with hash verification, the owner's Windows rerun, and an updated STATUS,
TESTING, FEATURE-MATRIX and ROADMAP.

### 2.0 Spikes and decision record (no product features)
- **S1 write-engine matrix:** pdf-lib, @cantoo/pdf-lib and PDFium-WASM (and qpdf as a sidecar)
  against a fixed task list (rotate, delete, reorder, merge, split, crop, add text with an
  embedded Unicode font, add image, preserve outlines/links/labels/annotations) on the corpus.
  Criteria: correctness (validators pass), fidelity (no-op round trip), Windows and Electron
  operation, worker memory and time, licence, maintenance health, bundle size.
- **S2 content-stream editing:** feasibility of locating and rewriting text and image
  operators on generated fixtures and a few real files; the first draft of the supported
  matrix and the unsupported-detection rules.
- **Output:** a decision record (library, risks, what is Unsupported) and the corpus plan.
  Spike code is clearly marked and not shipped. **Owner approves the decision before 2.1.**

### 2.1 Save pipeline and fidelity harness
Edit session and command stack, dirty state, validated Save and Save As IPC, atomic
Windows-safe write, close-with-unsaved-changes prompts, the validator chain (qpdf, pdf.js,
rendered-pixel comparison), the no-op round-trip fidelity report. **Only edit available:**
document metadata. Exit: a file saved from every fixture and corpus document validates;
cancellation and failure tests leave originals byte-identical; Windows rerun and manual gates
(save dialog, overwrite, locked file, spaces/Unicode/long paths, close prompts).

### 2.2 Core page operations
Rotate (saved), delete, duplicate, extract, insert blank, reorder with drag and drop in the
thumbnail sidebar, multi-select, context menu, keyboard operation, undo/redo for all of them.
Exit: each operation verified by save-and-reopen on fixtures and corpus; untouched pages
byte-identical; UI and Electron tests; Windows rerun and manual gates.

### 2.3 Merge, split, replace, copy between documents
Merge, split (by range, by size, by bookmarks where present), replace pages, insert from
another PDF, copy between tabs. Resource and name-collision handling, shared objects,
outlines and links to moved or removed pages, page labels, encrypted inputs refused clearly.
Exit: as above, plus bookmark/link integrity assertions.

### 2.4 Page geometry
Crop, resize, orientation change; `MediaBox`/`CropBox` semantics; content preserved.

### 2.5 Page decoration and navigation structures
Headers and footers, page numbering, custom page labels, backgrounds (colour and image),
bookmarks and named destinations, internal and external links (create, edit, delete; external
links are never opened automatically). Requires the font decision (D5). Exit: text rendered
with embedded fonts; Unicode cases; link and bookmark targets verified in the saved file.

### 2.6 Adding content
New text objects (fonts, size, colour, style, alignment, spacing, rotation, Unicode), images
(insert, move, resize, rotate, crop, delete), vector shapes; a selectable object overlay in
the viewer with hit-testing; undo/redo. Exit: saved as real content-stream operators, verified
by extraction and rendering after reopen.

### 2.7 Editing existing content (may span several checkpoints, 2.7a, 2.7b, ...)
Select and manipulate existing images; detect existing text objects; edit, replace and delete
text in the supported matrix (starting with the simplest, most common font and encoding cases);
formatting changes; rotated text; search and replace; hyperlink editing; for everything outside
the matrix, a precise "unsupported because ..." message. The supported matrix is published in
`docs/` and grows with evidence. Exit per increment: round-trip, surrounding-content
preservation, and corpus results recorded honestly, including failures.

### 2.8 Hardening and Phase 2 report
Large-file and memory measurements against the corpus, security and fuzz pass on the writer and
IPC, accessibility pass on the new UI, the full manual Windows checklist for Phase 2, the
complete feature-matrix update, and the Phase 2 completion report in the same form as the
Phase 1 report, with the same honesty about what is not done.

No calendar estimates are given: the effort is dominated by 2.0's outcome and by 2.7, and an
estimate before 2.0 would be invented.

## 8. Windows and offline checklist (applied to every sub-checkpoint)

Drive-letter, UNC and long paths; reserved device names and alternate-stream syntax in any
user-supplied name; backslash and forward slash; case-insensitive comparisons; locked and
read-only targets; antivirus-induced `EBUSY`/`EPERM`; same-volume atomic replace; CRLF in text
fixtures; DPI scaling of any new UI; no network requests (Chromium assertion plus the owner's
Resource Monitor check at each manual gate, remembering that is an observation, not proof).

## 9. Security considerations

PDFs are untrusted input. The writer runs in a worker with a timeout and a measured memory
ceiling; embedded JavaScript is never executed; external links are never opened automatically;
the save channel validates arguments and paths as strictly as the resolver; fonts are embedded
only if their licence allows it; any new dependency or binary is recorded in THIRD-PARTY.md
with its licence **before** it is adopted. This plan does not replace the mandatory
comprehensive software licensing audit before the final release checkpoint.

## 10. Risks

| Risk | Mitigation |
| --- | --- |
| Existing-text editing proves unreliable on real files | Supported-matrix approach, detection and reporting, corpus-based measurement, honest Unsupported status |
| The write library loses information in a round trip | The fidelity harness, chosen in 2.0 with evidence; refuse the library otherwise |
| pdf-lib-class maintenance risk | Decision record weighs it; isolate the engine behind an interface so it can be replaced |
| PDFium-WASM unfit for Electron workers or editing | Spike S1 tests it before any commitment |
| Windows file-locking and antivirus on atomic replace | Designed into 2.1; retried and reported, tested with real locks |
| Scope growth in 2.7 | It is split into increments, each separately approved and verified |
| Data loss from unsaved edits or a failed save | Prompts, atomic writes, failure-injection tests |
| Plan assumes unverified capabilities | Everything marked "untested" is resolved by 2.0 before dependence |

## 11. Owner decisions (2026-11-30)

| # | Decision | Owner's ruling |
| --- | --- | --- |
| D1 | Project licence stance | **Prefer permissive licensing.** No MuPDF or other AGPL dependency without the owner's separate approval. **No irreversible project licensing decision yet.** |
| D2 | qpdf in the product | **Test-only for now.** Evaluate bundling during 2.0 (licence obligations, packaging, security, maintenance) |
| D3 | Test corpus | **Approved:** a small redistributable public corpus with documented licences in the repo, plus private real-world samples **outside** the repository |
| D4 | Save semantics | **Approved:** atomic Save with an explicit first-overwrite confirmation and an optional versioned backup. Protect originals from failed writes. Test Windows filesystem edge cases and **document any guarantee that cannot be established** |
| D5 | Fonts for new text | **Approved:** a small Unicode-capable, openly licensed bundle **after verifying** redistribution, embedding and modification rights |
| D6 | Existing-text editing | **Approved as a growing supported matrix** with clear unsupported-case reporting. This is a development strategy, **not permission to abandon difficult existing-text editing features** |
| D7 | Start | **2.0 research and experimental spikes ONLY**, after the documentation checkpoint is committed, pushed and verified. No production PDF editing code |

### Additional requirements from the owner (apply to 2.0 and everything after)

1. Compare **byte-level, structural, semantic and visual** preservation **separately**, never as one pass/fail.
2. Test saving **signed, encrypted, annotated, tagged and form-containing** PDFs, with **clear rejection when preservation cannot be guaranteed**.
3. Validate output **independently of the writing engine**.
4. Evaluate qpdf as a production component: licence obligations, packaging, security, maintenance.
5. Keep experimental dependencies and spike artifacts **isolated from the production application**.
6. Preserve the complete Acrobat-class MASTER-VISION.
7. Keep the mandatory comprehensive licensing and redistribution audit before the final release.
8. Never silently disable or skip tests.
9. Owner approval for every commit and push, including experimental work.

## 12. What this plan does not claim

It does not claim any library can do what the project needs; it does not give dates or
effort estimates; it does not claim Windows behaviour that has not been run; and it does not
claim that Phase 2 will make Paperwright a complete Acrobat alternative. It is the first of
the remaining phases, in a roadmap whose end goal is unchanged: a fully offline, free,
professional Acrobat-class PDF editor with no fake or placeholder features.

## Sources

- [@cantoo/pdf-lib README](https://unpkg.com/@cantoo/pdf-lib@2.7.1/README.md): fork purpose (SVG), incremental update, stated limits on editing existing text, MIT licence.
- [@embedpdf/pdfium README](https://cdn.jsdelivr.net/npm/@embedpdf/pdfium@2.14.3/README.md): feature list, MIT wrapper, bundled PDFium (Apache-2.0); no editing, Node or Electron detail.
- [qpdf licence](https://qpdf.readthedocs.io/en/12.1/license.html): Apache-2.0.
- [MuPDF licence](https://mupdf.readthedocs.io/en/1.27.0/license.html): GNU AGPL or commercial licence; AGPL conditions include releasing the source of systems built with it.

Library claims above are the packages' own documentation as read on 2026-11-30; none was
exercised by me. Spike 2.0 exists to test them.
