# Reconstruction Record

## What happened

The original PaperWright application was lost. A Git bundle of an earlier
reconstruction checkpoint (commit `bee2739`, tag `reconstruction-start`) could
not be delivered to the working environment because the attachment interface
rejected ZIP files.

## Decision

On 2026-11-27 the repository owner explicitly authorized abandoning restoration
of commit `bee2739` and starting a **new** reconstruction repository.

## What this repository is

- A brand-new Git repository with its own, new history.
- Its first commit is **not** `bee2739` and is **not** a continuation of the
  original history.

## What this repository is not

- It is **not** the original application, and none of the original source code
  has been recovered.
- It does **not** contain the original Git history, checkpoints or tags.
- It does **not** carry over the original test suite. The earlier claim of 149
  passing tests is unverified here and is **not** asserted.

## Verified test status

| Item | Status |
| --- | --- |
| Application code | None |
| Application tests | **0 verified** |
| Original 149 tests | Not recovered; no claim made |

## Next steps

1. Verify the GitHub backup (see `docs/BACKUP.md`).
2. Only then begin application development, guided by
   `docs/MASTER-VISION.md`.
