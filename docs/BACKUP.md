# Backup

## Remote

- Repository: https://github.com/sen732/paperwright.git
- Branch: `main`

## Policy

- `main` is pushed to the remote and the push is verified before any
  application development begins.
- History is never force-pushed.
- No secrets, tokens, keys or credentials are committed. `.gitignore` excludes
  common credential files, and the remote contents are checked after each push.

## Verification record

Verified on 2026-11-27 (Phase 0). Results below were actually observed.

| Check | Result |
| --- | --- |
| Remote was empty before first push | Verified: `git ls-remote` returned no refs |
| Write access confirmed | Verified: dry-run push, then real push succeeded |
| `main` pushed without force | Verified: plain `git push`, new branch created |
| Remote commit hash matches local | Verified: `1c8bd67f81c9d62240e2168eed4498635af70613` on both |
| Fresh clone contains all expected files | Verified: all five files present, `.git` history is `c47edfc` then `1c8bd67` |
| Spec saved completely | Verified: byte-identical to the supplied file (SHA-256 `2b0f3924...ef0ede`), all 24 top-level headings present |
| No secrets present in pushed content | Verified: pattern scan of full history and filename scan found nothing |

Limits of this verification: the secret scan is a pattern search, not a
guarantee, and the tests-passing status of the application remains zero
because no application code exists yet.
