# Native ReplaceFileW helper experiment (spike, not production)

Question: can a small purpose-built native Windows executable replace a PDF while keeping ACLs, creation time and Zone.Identifier, report exact Win32 errors, and fail safely, without running any shell or arbitrary command?

No production PDF editing code is involved. Nothing here is wired into the app.

## Files
- `src/pw_common.h`, `src/pw_protocol.[ch]`, `src/pw_path.[ch]`: portable pure logic (request parsing, strict UTF-8, path policy). Compiles and tests on any OS.
- `src/pw_replace_win.c`: Windows-only `main` (reads stdin, validates, calls `ReplaceFileW`, observes the result, writes one response line).
- `tests/host_tests.c`: 86 portable checks of the pure logic.
- `tests/run-scenarios.ps1`: independent PowerShell harness (roughly 70 checks; creates fixtures in a fresh disposable folder; re-reads the disk to verify every claim).
- `build.ps1`: builds with the portable w64devkit twice, compares hashes, reports size and imported DLLs.
- `CONTRACT.md`: protocol, states, exit codes, length-prefixed vs newline-delimited evaluation.

## Build (Windows, PowerShell, no admin rights)
    cd <repo>\spikes\phase-2.0\native-helper
    .\build.ps1
Uses `C:\pw-experiment\tools\w64devkit\bin\gcc.exe`; changes PATH for that PowerShell process only; writes only to a new timestamped folder under `C:\pw-experiment\work\build`. Output executables are never committed.

## Run the scenarios
    .\tests\run-scenarios.ps1 -Helper <path-to-pw-replace.exe>
    .\tests\run-scenarios.ps1 -Helper <path> -Stress        # optional race test
Results: console table plus `results.json` in the run folder. Nothing is deleted; the run folder is left for you to inspect and remove. Exit code 1 if any check fails.

## Security design
- No shell, no command line arguments, no file name parsing by a command interpreter; request is length-prefixed and bounded before use.
- Strict UTF-8 and path grammar; only drive-absolute paths; UNC, device, extended, ADS and traversal forms refused.
- Reparse points, hard-linked files, junction ancestors and substituted drives refused (final-path check).
- Never deletes, never overwrites a backup, no recursion; no IGNORE flags so a failed ACL or stream merge is an error, not a silent loss.
- Response never echoes paths. State derived from observation.
- Imports: kernel32/advapi32 (plus system runtime); `build.ps1` flags any network library.

## Limitations (honest)
- Written on Linux. The Windows code and both PowerShell scripts have NOT been compiled or run by the author. Portable logic was tested with gcc (ASan/UBSan) and clang and mutation-checked; Windows API code was only syntax-checked against hand-written stub headers, which proves nothing about real headers.
- Expect first-run build and harness defects; triage each as helper finding vs harness bug before drawing conclusions.
- TOCTOU narrowed, not eliminated. No atomicity, durability or power-loss claim. Network shares, USB, cloud sync, antivirus, cross-volume and ReFS untested; one machine only.
- Symbolic-link scenarios skip without privilege.
- Project-wide, two intermittent Linux test failures (205/206, outputs not captured) remain UNRESOLVED and the original Windows `npm test` stall is undiagnosed; see docs/STATUS.md.
- The stub-header syntax check does not establish Windows compatibility.

## Licensing and packaging
- Only our own source is shipped; the compiled exe statically links the w64devkit (MinGW-w64, MSVCRT) runtime. The MinGW-w64 runtime is permissive and the GCC runtime library exception applies; keep the runtime's notice file with any redistribution. w64devkit's own licence text was not independently verified here and a licensing audit remains mandatory before any shipping decision.
- Expected size: a few hundred KB or less statically linked (to be measured by `build.ps1`). Fully offline.
- Reproducible-build claim limited to two builds on the same machine and path; cross-machine reproducibility unproven.
