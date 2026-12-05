# Paperwright: project resume (read this first in a new session)

Goal: fully offline, free, professional Acrobat-class PDF editor (Electron + React + TypeScript, Windows 10/11 first).
`docs/MASTER-VISION.md` is authoritative; never edit it without the owner's explicit authorization. GitHub is the source of truth.
Repo: https://github.com/sen732/paperwright (branch `main`).

## Git status
- **Latest verified GitHub commit: `cd170af`** (verified 2026-12-02: remote hash equal to local, fresh clone clean). The owner's Windows native-helper results were produced from this commit.
  History: `8604675` native-helper experiment (C helper and PowerShell harness), `8dee430` architecture direction and Zone.Identifier policy, `d5ad8f7` metadata results and resume update, `7c92a36` metadata probe and Windows save findings, `7cf9b8e` resume doc, `fce55cd` robustness research, `c6eac87` spikes, `034e85c` docs baseline, `e483242` Phase 1 code.
- **Uncommitted changes (not backed up until pushed):** at the time of writing, a revised `spikes/phase-2.0/native-helper/tests/run-scenarios.ps1` and these two docs were pending the owner's approval to commit; check `git status --short`. Anything listed there is not on GitHub.

## State
- **Current phase: Phase 2 — PDF Editing and Page Management.** Currently architecture research only (all former "2.x" labels are part of Phase 2).
  **Production implementation is authorized (owner, 2026-12-05).** Batch 1 (page editing, Save/Save As, helper packaging, hardened commit) is written and Linux-tested (308/308) but uncommitted; see `docs/PHASE-2-EDITING.md` and `docs/WINDOWS-BUILD.md`. Outstanding: run `npm ci`, `npm run build`, `npm run build:helper`, `npm start` and `npm run test:electron` on Windows; run `typecheck:react`/`typecheck:electron`; regenerate and review the lockfile. Phase 1 (viewer) is finalized by the owner.
- Phase 1 implemented: viewer (open, tabs, render, zoom, text layer, thumbnails, errors), security hardening, bounded test runner.
- Phase 2 research done: `spikes/phase-2.0/` (isolated; outside every tsconfig, test glob and the runner), `docs/PHASE-2-PLAN.md`, `docs/PHASE-2-1-ADR-DRAFT.md`
  (draft decision record; name kept for continuity, not a separate phase). Engine experiments are Linux/assistant-run on a synthetic corpus; Windows atomic-save and metadata
  experiments are owner-reported, one machine, one local filesystem.

## Decisions (owner)
- Permissive licences only; no AGPL/MuPDF without separate approval; qpdf stays test-only; no irreversible project-licence decision.
- Dual-mode saving is the preferred direction: incremental where demonstrably safe, full rewrite where structure requires it; shared
  command model; replaceable writer interface; independent output validation; atomic save (first-overwrite confirmation, optional
  backup). A custom TypeScript writer is **not yet approved**.
- File replacement (approved direction, **subject to a Windows feasibility experiment**): a small purpose-built native Windows helper executable using `ReplaceFileW`, restricted validated request/response contract,
  exact Win32 error codes, partial-failure states, no silent downgrade to Node rename. Language (Rust/C/C++) **not chosen**. PowerShell/.NET only an experimental fallback needing separate approval.
  Default policy: **preserve Zone.Identifier** when editing a downloaded PDF.
- First production editing target: **permanent page rotation** (90/180/270, inherited `/Rotate`, undo/redo, dirty indicator, Save/Save As, validation), unsigned+unencrypted+structurally clean only; signed/encrypted refused initially.
  The custom incremental writer needs a separately approved implementation design first.
- Saving: PDF writing is **separate** from filesystem replacement. Prefer a metadata-preserving Windows replacement (.NET `File.Replace` kept creation time, ACL entry and
  Zone.Identifier where Node `rename` lost them; owner-reported). Validate before replacing; verified backup; recovery for interrupted saves. No crash-safety or power-loss claim.
- Never silently invalidate signatures, drop encryption, or repair malformed files; refuse or disclose. Never show "signature valid"
  just because the signed revision is intact. Text editing must modify real content streams (no white-box overlays).
- Owner approval is required before **every** commit and push (normal fast-forward only, never force). After a push: verify remote
  hash, fresh clone, clean tree, MASTER-VISION unchanged.

## Tests
Linux (assistant): `npm test` 206/206, 0 skipped, typecheck passes (latest runs 2026-12-01). Owner-reported Windows on `e483242`: 206/206 and Electron 13/13.
**Two separate Linux runs reported 205/206 (2026-11-30 and 2026-12-01); neither failing test was captured; 14 runs after the first and 11 after the second passed 206/206 (8 of those with saved logs). Cause unknown;
not fixed, not shown harmless.** Always save full test output. Linux uses older dependency versions than the lockfile; nothing after `e483242` has been run on Windows except the probes.

## Known limitations and risks
- Spike evidence: synthetic corpus, Linux only; @cantoo/pdf-lib and PDFium-WASM unmeasured; no certified (DocMDP) or real-world corpus yet.
- Full rewrites destroyed signatures (0/13); incremental append on encrypted files gave invalid output; incremental append onto damaged files
  can silently lose the edit; pypdf output has a /Size discrepancy (cause unestablished).
- Unexplained intermittent Linux 205/206 (twice) and an unexplained early Windows `npm test` stall (recorded, unresolved).
- Open manual Windows checks for release: #4, #5, #9, #10, #11, #13. Node 22 LTS on Windows, large files, accessibility untested.
- Licensing audit is mandatory before release and not done.

## Next
0. **Batch 1 is local and unpushed:** run `git status`; commit only with the owner's explicit approval. Then: the owner tests the Windows desktop app (page editing and Save/Save As) once the helper is packaged; real Electron run; further batches (crop/resize, page labels, bookmarks, headers/footers, worker for large files, autosave, existing-text editing).
1. Native-helper experiment, first Windows run done (owner-reported, commit `cd170af`: 65 PASS, 0 FAIL, 2 SKIPPED, 1 INFO; build 26,624 bytes, identical rebuilds, no network DLLs). Review found a harness defect (S10b junction passed for the wrong reason) and several unexercised branches (see STATUS.md gap 11). Next, in order, one step at a time with the owner:
   a. Review and (with approval) commit the revised harness (exact-reason assertions, extra rejection cases, provenance, recovery executed on a fixture, SKIPPED = not tested).
   b. Owner runs the revised harness twice (non-elevated), saving `results.json`; compare against the earlier run; triage helper defects vs harness defects.
   c. Only after review: `-Stress`, an elevated run for the symlink case, optionally a FAT32/exFAT volume to test the predicted false "metadata partial".
   d. Then propose helper changes (request nonce and version token, a "metadata not applicable" state, wider metadata checks, msvcrt dependency) and a way to induce real `ReplaceFileW` partial failures. No production code.
2. Research still open: real-world redistributable corpus; certified (DocMDP/FieldMDP) samples; tested incremental prototype incl. inherited `/Rotate`, xref/object streams, incremental sections, linearized, annotations;
   @cantoo/pdf-lib and PDFium-WASM measurement where network exists.
3. Then a separately approved writer implementation design and the final architecture approval, before any production editing code.

## Resume commands
```
git clone https://github.com/sen732/paperwright.git && cd paperwright
git log --oneline -3          # expect cd170af (or newer, if later checkpoints were pushed)
npm ci && npm test 2>&1 | tee run.log   # needs qpdf on PATH; a skip counts as a failure; keep the log
npm run typecheck
# spikes (isolated): see spikes/phase-2.0/RESULTS.md; need python3 (pikepdf, pypdf, Pillow, numpy), poppler, qpdf, openssl, LibreOffice
```
