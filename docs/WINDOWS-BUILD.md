# Building, running and packaging Paperwright on Windows

Status: **written on Linux, not yet run on Windows.** Every command below is unverified until the owner
runs it. Report failures verbatim; nothing here has been confirmed by a Windows run.

Paperwright is fully offline. The build needs the npm registry once (`npm ci`) and a local C toolchain
for the native helper; the finished app makes no network requests.

## Prerequisites

| Need | Notes |
|---|---|
| Windows 10 or 11, x64 | Windows is the first supported platform. |
| Node.js 22 | Same major as the development machine. |
| Git | To clone the repository. |
| w64devkit (portable GCC) | Only for building the native helper. Unzip anywhere; no install, no PATH change. Default location the script expects: `C:\pw-experiment\tools\w64devkit` (override with `-ToolDir`). |

## Build and run from source

```powershell
git clone https://github.com/sen732/paperwright.git
cd paperwright
npm ci
npm run build           # bundles main, preload, renderer and the editing worker into dist\ (also builds the helper when its toolchain is found)
npm run build:helper    # compiles dist\native\pw-replace.exe (+ .sha256, build.json)
npm start               # launches the app with Electron
```

Custom toolchain location:
`powershell -NoProfile -ExecutionPolicy Bypass -File native\pw-replace\build.ps1 -ToolDir D:\tools\w64devkit`

`build.ps1` builds the helper twice and requires identical hashes, runs the host tests, and fails if the
executable imports any networking DLL. It writes nothing outside `dist\native` and a temp folder.

### Helper during `npm run build`

`npm run build` no longer deletes `dist\native`. After bundling it makes sure a verified helper is there: if `pw-replace.exe`
is missing, fails the SHA-256 check, or was built from an older `native\pw-replace` source (the build stamps the source hash
in `pw-replace.source.sha256`), it rebuilds it with `build.ps1` when the toolchain exists (`PW_TOOLDIR`, or
`C:\pw-experiment\tools\w64devkit`). Otherwise it prints a warning and the app will refuse to overwrite files until the
helper exists. `npm run build -- --require-helper` (or `PAPERWRIGHT_REQUIRE_HELPER=1`) turns that warning into a failure;
`PAPERWRIGHT_SKIP_HELPER_BUILD=1` skips the step (used by the browser tests). `npm run package:win` runs the same check.
A running app looks for the helper again on each save and re-verifies it when the file changes, so building it no longer
requires a restart.

## Package a runnable folder

```powershell
npm run build
npm run build:helper
npm run package:win     # writes a new folder (default release\Paperwright-win32-x64)
```

The packager copies the Electron runtime from `node_modules\electron\dist`, renames `electron.exe` to
`Paperwright.exe` (and `electron_wer.dll` to match), sets its icon and version, places the app in `resources\app`, the helper
in `resources\native`, text recognition in `resources\ocr`, and the licence files in `LICENSES`. It refuses to run if the
helper is missing or fails verification, and it refuses to write into an existing folder. This is a plain folder that runs
without installing.

Text recognition is copied from `C:\Program Files\Tesseract-OCR` (or `PAPERWRIGHT_TESSERACT_DIR`): only `tesseract.exe`, the
libraries it loads, and the language data `eng`, `deu`, `fra` and `osd`, which are looked for in `TESSDATA_PREFIX` first.
`PAPERWRIGHT_NO_OCR=1` leaves it out.

## Make the installer

```powershell
npm run installer:win   # everything below into release\<version>\
```

Needs [Inno Setup 7](https://jrsoftware.org/isdl.php) and no uncommitted changes. It builds, packages, and writes the installer
`Paperwright-Setup-<version>.exe`, a portable zip, the source code of exactly that commit (GPL-3.0 requires it to be available to
whoever gets the program) and `SHA256SUMS.txt`. It publishes nothing. The installer (`packaging\windows\paperwright.iss`):

* installs for the current user, without administrator rights, into `%LOCALAPPDATA%\Programs\Paperwright`;
* offers Paperwright in "Open with" for PDFs and in Settings > Default apps, but does not make it the default;
* replaces an older version and keeps settings and recovery copies; refuses while Paperwright is open, because it may hold unsaved work;
* on uninstall, asks whether settings and recovery copies should go too (No is the default, and the answer when silent).

It is not signed, so Windows SmartScreen warns about a downloaded copy, and Smart App Control, if on, blocks it.

To run the real-app tests against an installed or portable copy instead of `dist\`:

```powershell
$env:PAPERWRIGHT_APP_EXE = "$env:LOCALAPPDATA\Programs\Paperwright\Paperwright.exe"
npm run test:electron
```

## Where the app looks for the helper

1. `PAPERWRIGHT_REPLACE_HELPER` (absolute path to a file named `pw-replace.exe`), a developer override.
2. `resources\native\` next to the app (packaged build).
3. `dist\native\` (running from source).

A candidate is accepted only if it is a regular file of plausible size starting with `MZ`, and its
SHA-256 equals the value in the `pw-replace.exe.sha256` file beside it. The checksum detects corruption
and accidental mismatch. It does **not** defend against someone who can already write to the app folder.

## Save behaviour when the helper is unavailable

On Windows, replacing an existing file is done **only** by the helper (an atomic replace with backup
support). If the helper is missing or fails verification, Paperwright:

* refuses to overwrite and shows a message naming the problem and the fix;
* still allows **Save As** to a new file name, which does not need the helper;
* never falls back to a direct write, delete-then-rename or other non-atomic replacement.

If the helper dies, times out (30 s) or returns an unreadable reply, the app inspects the disk and
reports one of: saved (new bytes verified), not saved (file unchanged), or "left in place", naming every
file involved. A temp file that might hold the only copy of your work is never deleted automatically.

## Test tools (required by `npm test`)

The tests validate every saved PDF with programs that share no code with Paperwright or pdf-lib: **qpdf**
(`--check`, plus generating encrypted and linearized test files) and poppler's **pdfinfo** (a second page
count). They are test-only: never bundled, never used by the app. A missing tool makes the tests **fail
with instructions**; nothing is skipped silently. `npm test` first runs `npm run check:test-tools`, which lists
what is found and what is missing, and (on Windows) whether the built helper is present.

Setup without administrator rights or an installer, as plain folders under your user profile:

1. **qpdf**: download `qpdf-<version>-msvc64.zip` from <https://github.com/qpdf/qpdf/releases> (official
   project; the release also lists SHA-256 checksums in its `.sha256` file).
2. **poppler**: poppler has no official Windows binaries. The commonly used community build is
   `Release-<version>.zip` from <https://github.com/oschwartz10612/poppler-windows/releases>. It is
   third-party and unsigned, so compare its hash with the one on the release/winget manifest and treat it as
   a test tool only.
3. Check each zip against its published hash, then extract (PowerShell):

```powershell
$tools = "$env:USERPROFILE\pw-test-tools"
Get-FileHash "$tools\downloads\*.zip" -Algorithm SHA256        # compare with the published values
Expand-Archive "$tools\downloads\qpdf-*-msvc64.zip"  -DestinationPath "$tools\qpdf"
Expand-Archive "$tools\downloads\Release-*.zip"      -DestinationPath "$tools\poppler"
$env:PAPERWRIGHT_QPDF    = (Get-ChildItem "$tools\qpdf"    -Recurse -Filter qpdf.exe    | Select-Object -First 1).FullName
$env:PAPERWRIGHT_PDFINFO = (Get-ChildItem "$tools\poppler" -Recurse -Filter pdfinfo.exe | Select-Object -First 1).FullName
npm run check:test-tools
```

   Those variables last for the current PowerShell window. To keep them, run `setx PAPERWRIGHT_QPDF "<full path>"`
   and `setx PAPERWRIGHT_PDFINFO "<full path>"` (per-user, no administrator rights; open a new window afterwards),
   or put the two folders on your user PATH. `PAPERWRIGHT_TEST_TOOLS_DIR` may instead point at one folder
   that contains both programs. Keep each program next to its own DLLs (do not copy the `.exe` alone).
4. Knowingly running without a tool: `PAPERWRIGHT_ALLOW_MISSING_TEST_TOOLS=1`. The affected tests are then
   skipped visibly and the run is **not** a complete verification.

**Symbolic links.** One test creates a file symlink to prove saves are refused through links. Windows allows
that only with Developer Mode (Settings, For developers) or elevation. Without it that single test is not
defined (so it cannot turn the run into a failure) and `npm run check:test-tools` says so; a second test using a
directory junction, which needs no privilege, always runs. Nothing in the suite requires running as administrator.

**Windows save tests use the real helper.** Tests that save real files run the same strategy as the app:
on Windows that is `dist\native\pw-replace.exe`, found and verified by the app's own locator. If it is not
built they fail with the fix (`npm run build:helper`) instead of using a simulation.

## Test commands

```powershell
npm run typecheck         # node + web projects (works offline)
npm run check:test-tools  # lists qpdf, pdfinfo, the helper and symlink support
npm test                  # runs the check above, then unit, engine and browser tests (browser tests need Playwright's Chromium)
npm run test:electron     # real Electron tests; needs Electron, a build and the helper. Never yet run.
```

## Known limitations

* **Saving is limited to local drive-letter paths** (`C:\Folder\file.pdf`). Network shares (UNC paths) are refused by the native helper and are therefore refused by the app with an explanation; mapped network drives, USB drives and OneDrive/cloud folders are untested and may be refused. Opening files from those places for reading is not restricted.

* `typecheck:react` and `typecheck:electron` need `@types/react`, `electron` types and similar packages.
  They could not be run on the Linux development machine (no network), so TSX files and `main.ts` have
  been checked only by the bundler. Run both after `npm ci` and report errors.
* `package-lock.json` was edited by hand (moving `pdf-lib` to production dependencies). Regenerate it
  with `npm install` on a machine with network access, then review the diff before committing.
* Helper licence and redistribution: see `native\pw-replace\LICENSING.md` and `docs\THIRD-PARTY.md`.
