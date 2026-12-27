# pw-replace.exe: licensing and redistribution notes

Status: **assistant's working notes, not a legal audit.** The mandatory copyright and open-source redistribution audit before release
remains open and must cover this file.

## What it is
A small Windows console program (C, about 26 KB) that Paperwright starts to replace one PDF file with another using `ReplaceFileW`.
It is fully offline: it reads one request from standard input, writes one line to standard output, opens no sockets, and the build
script refuses to install it if it imports any network library.

## Source and licence
- Source: `native/pw-replace/src` (byte-identical to the experimental sources in `spikes/phase-2.0/native-helper/src`). Written for this project; contains no third-party code.
- Project licence: GPL-3.0-only (the owner's choice, 2026-12-26); it covers this helper too.

## What ends up inside the executable
- The executable is linked statically (`-static`) with the toolchain's C runtime (MinGW-w64 CRT, MSVCRT-based) and, if used, `libgcc`.
  - MinGW-w64 runtime: permissive licences (public-domain / ZPL / BSD-style parts); keep the toolchain's notice file with redistributions.
  - `libgcc`: GPLv3 **with the GCC Runtime Library Exception**, which permits distributing the compiled program under terms of your choice when built with an unmodified GCC.
- The build tools themselves (w64devkit, GCC, binutils) are **not** redistributed and are not part of the package.
- Toolchain of the 0.1.0 package: **w64devkit 2.10.1** (GCC 16.2.0, MinGW-w64 14.0.0), unmodified. The packaging script copies its notice file to `LICENSES\helper-toolchain-COPYING.MinGW-w64-runtime.txt`; the text of the GCC Runtime Library Exception is in `LICENSES\ocr\gcc-runtime-exception.txt`. Update this line when the toolchain changes (`VERSION.txt` in its folder, `gcc_version` in `dist\native\pw-replace.build.json`).

## Imports (measured on the owner's build, commit `cd170af`)
`ADVAPI32.dll`, `KERNEL32.dll`, `msvcrt.dll` (Windows system libraries). No network libraries.

## Packaging rules
- Ship `pw-replace.exe` together with `pw-replace.exe.sha256`; the app refuses to run a helper whose checksum does not match.
- The package script copies `LICENSES\pw-replace-LICENSING.md` (this file) and the project's `THIRD-PARTY.md`.
- Never download the helper at runtime; never load it from a document's folder.
- Code signing of the helper and the application is not set up. Unsigned executables may trigger SmartScreen or antivirus warnings.
