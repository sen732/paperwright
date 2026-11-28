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
guarantee.

### Phase 1 checkpoint (2026-11-28)

| Check | Result |
| --- | --- |
| Push type | Normal fast-forward `775d9a4..37c2bc8`; no force |
| Remote commit hash equals local | Verified: `37c2bc829a776df2d6c92d53e366a3445574d576` on both |
| Earlier commits preserved | Verified: `c47edfc`, `1c8bd67`, `775d9a4` are all ancestors of remote `main` |
| `docs/MASTER-VISION.md` unchanged | Verified: SHA-256 `2b0f3924...ef0ede`, no diff against the Phase 0 version |
| Fresh clone builds and type-checks | Verified (toolchain linked from the workspace) |
| Fresh clone passes the test suite | Verified: 167 run, 167 passed, 0 failed, 0 skipped (Linux) |
| Excluded content not committed | Verified: no `node_modules`, build output, source maps, scratch files, key/env files; secret-pattern scan clean; no file over 1 MB |
| Working tree clean after push | Verified before this documentation update |

Not covered by this backup verification: the Electron shell has never been run,
`.tsx` files are not type-checked, nothing has been tested on Windows, and the
repository has no lockfile, so a clone cannot yet reproduce the exact dependency
versions on a machine that lacks this workspace's pre-installed toolchain.
