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

The following are filled in only after they have actually been checked.

| Check | Result |
| --- | --- |
| Remote was empty before first push | Not yet verified |
| Write access confirmed | Not yet verified |
| `main` pushed without force | Not yet verified |
| Remote commit hash matches local | Not yet verified |
| Fresh clone contains all expected files | Not yet verified |
| No secrets present in pushed content | Not yet verified |
