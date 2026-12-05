# pw-replace.exe: licensing and redistribution notes

Status: **assistant's working notes, not a legal audit.** The mandatory copyright and open-source redistribution audit before release
remains open and must cover this file.

## What it is
A small Windows console program (C, about 26 KB) that Paperwright starts to replace one PDF file with another using `ReplaceFileW`.
It is fully offline: it reads one request from standard input, writes one line to standard output, opens no sockets, and the build
script refuses to install it if it imports any network library.

## Source and licence
- Source: `native/pw-replace/src` (byte-identical to the experimental sources in `spikes/phase-2.0/native-helper/src`). Written for this project; contains no third-party code.
- Project licence: **not yet chosen** (owner decision pending; no irreversible licence decision has been made). The helper source follows whatever licence the project adopts.

## What ends up inside the executable
- The executable is linked statically (`-static`) with the toolchain's C runtime (MinGW-w64 CRT, MSVCRT-based) and, if used, `libgcc`.
  - MinGW-w64 runtime: permissive licences (public-domain / ZPL / BSD-style parts); keep the toolchain's notice file with redistributions.
  - `libgcc`: GPLv3 **with the GCC Runtime Library Exception**, which permits distributing the compiled program under terms of your choice when built with an unmodified GCC.
- The build tools themselves (w64devkit, GCC, binutils) are **not** redistributed and are not part of the package.
- **Not independently verified:** the exact notice text of the w64devkit release that was used. Before shipping, copy that release's licence/notice files into `LICENSES\` of the package and have the audit confirm the runtime exception applies to the final binary.

## Imports (measured on the owner's build, commit `cd170af`)
`ADVAPI32.dll`, `KERNEL32.dll`, `msvcrt.dll` (Windows system libraries). No network libraries.

## Packaging rules
- Ship `pw-replace.exe` together with `pw-replace.exe.sha256`; the app refuses to run a helper whose checksum does not match.
- The package script copies `LICENSES\pw-replace-LICENSING.md` (this file) and the project's `THIRD-PARTY.md`.
- Never download the helper at runtime; never load it from a document's folder.
- Code signing of the helper and the application is not set up. Unsigned executables may trigger SmartScreen or antivirus warnings.
