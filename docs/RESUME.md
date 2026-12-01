# Paperwright: project resume (read this first in a new session)

Goal: fully offline, free, professional Acrobat-class PDF editor (Electron + React + TypeScript, Windows 10/11 first).
`docs/MASTER-VISION.md` is authoritative; never edit it without the owner's explicit authorization. GitHub is the source of truth.
Repo: https://github.com/sen732/paperwright (branch `main`).

## Git status
- **Latest verified GitHub commit** (before the commit that adds this file): `fce55cd`. Verified 2026-12-01: remote hash equal to local,
  fresh clone contains the work, working tree clean. The commit that adds this file becomes the newest; run `git log --oneline -3` to see it.
  Earlier: `c6eac87` (spikes), `034e85c` (docs baseline), `e483242` (Phase 1 code).
- **Uncommitted changes: none** once this file is pushed. Anything else listed by `git status` is uncommitted work, not backed up.

## State
- **Current phase: Phase 2 — PDF Editing and Page Management.** Currently architecture research only (all former "2.x" labels are part of Phase 2).
  **Production PDF editing implementation is not yet authorized.** Phase 1 (viewer) is finalized by the owner.
- Phase 1 implemented: viewer (open, tabs, render, zoom, text layer, thumbnails, errors), security hardening, bounded test runner.
- Phase 2 research done (Linux-only, assistant-run): `spikes/phase-2.0/` (isolated; outside every tsconfig, test glob and the runner),
  `docs/PHASE-2-PLAN.md`, `docs/PHASE-2-1-ADR-DRAFT.md` (draft decision record; name kept for continuity, not a separate phase).

## Decisions (owner)
- Permissive licences only; no AGPL/MuPDF without separate approval; qpdf stays test-only; no irreversible project-licence decision.
- Dual-mode saving is the preferred direction: incremental where demonstrably safe, full rewrite where structure requires it; shared
  command model; replaceable writer interface; independent output validation; atomic save (first-overwrite confirmation, optional
  backup). A custom TypeScript writer is **not yet approved**.
- Never silently invalidate signatures, drop encryption, or repair malformed files; refuse or disclose. Never show "signature valid"
  just because the signed revision is intact. Text editing must modify real content streams (no white-box overlays).
- Owner approval is required before **every** commit and push (normal fast-forward only, never force). After a push: verify remote
  hash, fresh clone, clean tree, MASTER-VISION unchanged.

## Tests (Linux, assistant-run, 2026-12-01)
`npm test`: 206/206, 0 skipped. `npm run typecheck`: pass. Owner-reported Windows on `e483242`: 206/206 and Electron 13/13.
Not run on Windows since: spikes, anything after `e483242`. Linux uses older dependency versions than the lockfile.

## Known limitations and risks
- Spike evidence: synthetic corpus, Linux only; @cantoo/pdf-lib and PDFium-WASM unmeasured; no certified (DocMDP) or real-world corpus yet.
- Full rewrites destroyed signatures (0/13); incremental append on encrypted files gave invalid output; incremental append onto damaged files
  can silently lose the edit; pypdf output has a /Size discrepancy (cause unestablished).
- Unexplained intermittent 205/206 Linux run and an unexplained early Windows `npm test` stall (recorded, unresolved).
- Open manual Windows checks for release: #4, #5, #9, #10, #11, #13. Node 22 LTS on Windows, large files, accessibility untested.
- Licensing audit is mandatory before release and not done.

## Next
1. Owner runs `spikes/phase-2.0/atomic-save-probe.mjs` on Windows, one step at a time with the assistant, and returns the JSON (no Windows result exists yet).
2. Real-world redistributable corpus (licences and hashes recorded; private files stay out of GitHub).
3. Isolated experiments: tested incremental prototype (annotation, form value, content-stream replacement; encrypted and xref-stream inputs);
   measure @cantoo/pdf-lib and PDFium-WASM where network exists; DocMDP/FieldMDP samples.
4. Final Phase 2 writing-architecture recommendation, then request approval before any production editing code.

## Resume commands
```
git clone https://github.com/sen732/paperwright.git && cd paperwright
git log --oneline -3          # expect the RESUME commit on top of fce55cd, or newer
npm ci && npm test            # needs qpdf on PATH; a skip counts as a failure
npm run typecheck
# spikes (isolated): see spikes/phase-2.0/RESULTS.md; need python3 (pikepdf, pypdf, Pillow, numpy), poppler, qpdf, openssl, LibreOffice
```
