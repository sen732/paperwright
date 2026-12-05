# pw-replace.exe request/response contract (experimental, version 1)

Status: spike. Not production. Not yet compiled or run on Windows by the author.

## Process model
- Caller starts `pw-replace.exe` with NO arguments and NO shell (`spawn`/`CreateProcess`, never `cmd /c`). Arguments are ignored by design.
- One request on stdin, then stdin must be closed. One response line on stdout. Nothing else is read or written.
- The helper has no read timeout: a caller that never closes stdin blocks it. The caller MUST impose a timeout and kill the process (scenario S12 documents this).

## Request (binary, length-prefixed, little-endian)
| bytes | meaning |
|---|---|
| 4 | ASCII `PWRQ` |
| 2 | version = 1 |
| 2 | operation = 1 (replace) |
| 3 x (4 + n) | fields in order: target, replacement, backup. Each is u32 byte length + strict UTF-8. Backup length 0 = no backup |

Limits: each field at most 100000 bytes; whole request at most 300012 bytes; trailing bytes after the third field are refused; empty target or replacement refused.
UTF-8 is validated strictly: overlong forms, surrogates, code points above U+10FFFF, NUL, C0/C1 controls, DEL, U+FFFE/U+FFFF are refused.

## Path policy (validated before any filesystem call)
Only `X:\seg\seg...`. Refused: UNC, `\\?\`, `\\.\`, relative, `X:file`, forward slashes, empty segments, `.`/`..`, trailing dot or space, `:` (alternate streams), `<>"|?*`, reserved device names (CON, PRN, AUX, NUL, COM1-9, LPT1-9 incl. superscript digits, CONIN$, CONOUT$) with or without extension, segment over 255 UTF-16 units, path over 32000 units, drive root.
Policy: target ends `.pdf`; replacement matches `*.pw-<16 lowercase hex>.tmp`; all three in the same directory; names distinct; backup ends `.pdf` or `.bak` and must not already exist.
Filesystem checks: target and replacement must be existing regular files, not reparse points, link count 1, same volume, not the same file, and the OS-reported final path must equal the lexical path (defeats junction ancestors and substituted drives).

## Response (one ASCII line, never contains paths)
`PW1 state=<state> win32=<decimal> stage=<stage> [reason=<token>] [field=<name>] [meta=<ok|creation,streams,acl>] ...`

| exit | state | on-disk meaning (the caller must still verify) |
|---|---|---|
| 0 | replaced | target has the new content; replacement gone; backup (if requested) holds the old content; creation time, streams and DACL observed unchanged |
| 10 | replaced-metadata-partial | content replaced, but `meta=` lists what was observed to differ; the caller must treat the save as done and warn |
| 20 | not-replaced-original-intact | original target and replacement both still present, no backup created |
| 30 | original-at-backup-new-at-temp | target absent; old content at backup, new content at replacement path: caller runs recovery |
| 40 | unknown-reread-required | helper could not classify; caller must inspect the disk (win32 1175/1176/1177 and any unexpected shape land here) |
| 50 | rejected | request refused before any change; `reason` says why |
| 60 | internal | helper bug or resource failure; treat as unknown |

The helper classifies by observation (file identity, existence, times), not by the `ReplaceFileW` return value alone. The harness additionally re-reads content hashes and never trusts the claim.
The helper never deletes, never overwrites a backup, never recurses.

## Length-prefixed vs newline-delimited (evaluation)
- Newline-delimited text: paths may legally contain no newline, but U+2028/NEL, lone surrogates and invalid UTF-8 need separate handling; a missing terminator or an embedded newline desynchronises fields; length unknown up front so bounds are checked late. Rejected by the helper (`bad-magic`) and tested (S11 newline-text).
- Length-prefixed: sizes known before reading, bounds checked first, no delimiter ambiguity, trivial to build in Node (`Buffer`), trailing-byte and truncation detection are exact. Chosen. Cost: not human-typeable; the harness builds requests programmatically.
- Command-line arguments were rejected: length limits, quoting rules, and visibility in process listings.

## Known limits
- TOCTOU: validation and `ReplaceFileW` are separate steps. The helper holds the parent directory open without delete sharing and re-checks file identity after the call, which narrows but does not eliminate the window between check and replace. A hostile local process running as the same user can already modify the file directly, so this is a reliability measure, not a security boundary.
- No atomicity or power-loss claim is made. `ReplaceFileW` documents none.
- Network shares, USB, OneDrive/cloud placeholders, antivirus filters, cross-volume: untested.
