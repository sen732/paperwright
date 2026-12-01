# Paperwright: project resume (read this first in a new session)

Goal: fully offline, free, professional Acrobat-class PDF editor (Electron + React + TypeScript, Windows 10/11 first).
`docs/MASTER-VISION.md` is authoritative; never edit it without the owner's explicit authorization. GitHub is the source of truth.
Repo: https://github.com/sen732/paperwright (branch `main`).

## Git status
- **Latest verified GitHub commit: `7c92a36`** (verified 2026-12-01: remote hash equal to local, fresh clone clean, only the two approved files changed).
  History: `7cf9b8e` resume doc, `fce55cd` robustness research, `c6eac87` spikes, `034e85c` docs baseline, `e483242` Phase 1 code.
- **Uncommitted changes (not backed up until pushed):** edits to `docs/RESUME.md`, `docs/STATUS.md`, `docs/PHASE-2-1-ADR-DRAFT.md`, awaiting the owner's approval of the final diff.
  Check with `git status --short`; anything listed there is not on GitHub.

## State
- **Current phase: Phase 2 — PDF Editing and Page Management.** Currently architecture research only (all former "2.x" labels are part of Phase 2).
  **Production PDF editing implementation is not yet authorized.** Phase 1 (viewer) is finalized by the owner.
- Phase 1 implemented: viewer (open, tabs, render, zoom, text layer, thumbnails, errors), security hardening, bounded test runner.
- Phase 2 research done: `spikes/phase-2.0/` (isolated; outside every tsconfig, test glob and the runner), `docs/PHASE-2-PLAN.md`, `docs/PHASE-2-1-ADR-DRAFT.md`
  (draft decision record; name kept for continuity, not a separate phase). Engine experiments are Linux/assistant-run on a synthetic corpus; Windows atomic-save and metadata
  experiments are owner-reported, one machine, one local filesystem.

## Decisions (owner)
- Permissive licences only; no AGPL/MuPDF without separate approval; qpdf stays test-only; no irreversible project-licence decision.
- Dual-mode saving is the preferred direction: incremental where demonstrably safe, full rewrite where structure requires it; shared
  command model; replaceable writer interface; independent output validation; atomic save (first-overwrite confirmation, optional
  backup). A custom TypeScript writer is **not yet approved**.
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
1. Isolated research still open: real-world redistributable corpus (licences and hashes recorded; private files stay out of GitHub); certified (DocMDP/FieldMDP) samples;
   a tested incremental prototype (annotation, form value, content-stream replacement; encrypted and xref-stream inputs); @cantoo/pdf-lib and PDFium-WASM measurement where network exists;
   choose how to call a metadata-preserving replace from Electron (helper process, native addon; pure-Node rename is not equivalent).
2. Final writing-architecture recommendation, then request approval before any production editing code.

## Resume commands
```
git clone https://github.com/sen732/paperwright.git && cd paperwright
git log --oneline -3          # expect 7c92a36 (or newer, if later checkpoints were pushed)
npm ci && npm test 2>&1 | tee run.log   # needs qpdf on PATH; a skip counts as a failure; keep the log
npm run typecheck
# spikes (isolated): see spikes/phase-2.0/RESULTS.md; need python3 (pikepdf, pypdf, Pillow, numpy), poppler, qpdf, openssl, LibreOffice
```
