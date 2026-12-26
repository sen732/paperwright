# Licence inventory (working draft, not a legal clearance)

Generated from the committed `package-lock.json` by `node --import tsx scripts/license-inventory.ts --markdown` (2026-12-15, after `sharp` was declared). Licences are what each package **declares about itself**; nothing here is legal advice or a clearance. MASTER-VISION §18 still requires, before any public release: `LICENSE`, `THIRD-PARTY-LICENSES.txt` with the full text of every licence that ships, `NOTICE.txt` where required, and `docs/LEGAL-COMPLIANCE.md`. `LICENSE` (GPL-3.0-only), `THIRD-PARTY-LICENSES.txt` and `docs/LEGAL-COMPLIANCE.md` exist since 2026-12-27; no package asks for a separate `NOTICE.txt` (Apache-2.0 notices, where a package has one, are in the licence texts).

## npm packages (all 102 in the lockfile)

| Package | Version | Declared licence | Needed at run time | Notes |
| --- | --- | --- | --- | --- |
| @napi-rs/canvas | 1.2.1 | MIT | yes |  |
| @napi-rs/canvas-android-arm64 | 1.2.1 | MIT | yes | optional; only on android |
| @napi-rs/canvas-darwin-arm64 | 1.2.1 | MIT | yes | optional; only on darwin |
| @napi-rs/canvas-darwin-x64 | 1.2.1 | MIT | yes | optional; only on darwin |
| @napi-rs/canvas-linux-arm-gnueabihf | 1.2.1 | MIT | yes | optional; only on linux |
| @napi-rs/canvas-linux-arm64-gnu | 1.2.1 | MIT | yes | optional; only on linux |
| @napi-rs/canvas-linux-arm64-musl | 1.2.1 | MIT | yes | optional; only on linux |
| @napi-rs/canvas-linux-riscv64-gnu | 1.2.1 | MIT | yes | optional; only on linux |
| @napi-rs/canvas-linux-x64-gnu | 1.2.1 | MIT | yes | optional; only on linux |
| @napi-rs/canvas-linux-x64-musl | 1.2.1 | MIT | yes | optional; only on linux |
| @napi-rs/canvas-win32-arm64-msvc | 1.2.1 | MIT | yes | optional; only on win32 |
| @napi-rs/canvas-win32-x64-msvc | 1.2.1 | MIT | yes | optional; only on win32 |
| @pdf-lib/standard-fonts | 1.0.0 | MIT | yes |  |
| @pdf-lib/upng | 1.0.1 | MIT | yes |  |
| pako | 1.0.11 | (MIT AND Zlib) | yes |  |
| pdf-lib | 1.17.1 | MIT | yes |  |
| pdfjs-dist | 6.5.438 | Apache-2.0 | yes |  |
| react | 19.3.1 | MIT | yes |  |
| react-dom | 19.3.1 | MIT | yes |  |
| scheduler | 0.28.0 | MIT | yes |  |
| tslib | 1.14.1 | 0BSD | yes |  |
| @electron-internal/extract-zip | 1.0.10 | MIT | no (build/test only) |  |
| @electron/get | 5.1.0 | MIT | no (build/test only) |  |
| @emnapi/runtime | 1.11.3 | MIT | no (build/test only) | optional |
| @emnapi/runtime//tslib | 2.9.1 | 0BSD | no (build/test only) | optional |
| @esbuild/aix-ppc64 | 0.28.2 | MIT | no (build/test only) | optional; only on aix |
| @esbuild/android-arm | 0.28.2 | MIT | no (build/test only) | optional; only on android |
| @esbuild/android-arm64 | 0.28.2 | MIT | no (build/test only) | optional; only on android |
| @esbuild/android-x64 | 0.28.2 | MIT | no (build/test only) | optional; only on android |
| @esbuild/darwin-arm64 | 0.28.2 | MIT | no (build/test only) | optional; only on darwin |
| @esbuild/darwin-x64 | 0.28.2 | MIT | no (build/test only) | optional; only on darwin |
| @esbuild/freebsd-arm64 | 0.28.2 | MIT | no (build/test only) | optional; only on freebsd |
| @esbuild/freebsd-x64 | 0.28.2 | MIT | no (build/test only) | optional; only on freebsd |
| @esbuild/linux-arm | 0.28.2 | MIT | no (build/test only) | optional; only on linux |
| @esbuild/linux-arm64 | 0.28.2 | MIT | no (build/test only) | optional; only on linux |
| @esbuild/linux-ia32 | 0.28.2 | MIT | no (build/test only) | optional; only on linux |
| @esbuild/linux-loong64 | 0.28.2 | MIT | no (build/test only) | optional; only on linux |
| @esbuild/linux-mips64el | 0.28.2 | MIT | no (build/test only) | optional; only on linux |
| @esbuild/linux-ppc64 | 0.28.2 | MIT | no (build/test only) | optional; only on linux |
| @esbuild/linux-riscv64 | 0.28.2 | MIT | no (build/test only) | optional; only on linux |
| @esbuild/linux-s390x | 0.28.2 | MIT | no (build/test only) | optional; only on linux |
| @esbuild/linux-x64 | 0.28.2 | MIT | no (build/test only) | optional; only on linux |
| @esbuild/netbsd-arm64 | 0.28.2 | MIT | no (build/test only) | optional; only on netbsd |
| @esbuild/netbsd-x64 | 0.28.2 | MIT | no (build/test only) | optional; only on netbsd |
| @esbuild/openbsd-arm64 | 0.28.2 | MIT | no (build/test only) | optional; only on openbsd |
| @esbuild/openbsd-x64 | 0.28.2 | MIT | no (build/test only) | optional; only on openbsd |
| @esbuild/openharmony-arm64 | 0.28.2 | MIT | no (build/test only) | optional; only on openharmony |
| @esbuild/sunos-x64 | 0.28.2 | MIT | no (build/test only) | optional; only on sunos |
| @esbuild/win32-arm64 | 0.28.2 | MIT | no (build/test only) | optional; only on win32 |
| @esbuild/win32-ia32 | 0.28.2 | MIT | no (build/test only) | optional; only on win32 |
| @esbuild/win32-x64 | 0.28.2 | MIT | no (build/test only) | optional; only on win32 |
| @img/colour | 1.1.0 | MIT | no (build/test only) |  |
| @img/sharp-darwin-arm64 | 0.35.6 | Apache-2.0 | no (build/test only) | optional; only on darwin |
| @img/sharp-darwin-x64 | 0.35.6 | Apache-2.0 | no (build/test only) | optional; only on darwin |
| @img/sharp-freebsd-wasm32 | 0.35.6 | Apache-2.0 | no (build/test only) | optional; only on freebsd |
| @img/sharp-libvips-darwin-arm64 | 1.3.5 | LGPL-3.0-or-later | no (build/test only) | optional; only on darwin; NEEDS REVIEW |
| @img/sharp-libvips-darwin-x64 | 1.3.5 | LGPL-3.0-or-later | no (build/test only) | optional; only on darwin; NEEDS REVIEW |
| @img/sharp-libvips-linux-arm | 1.3.5 | LGPL-3.0-or-later | no (build/test only) | optional; only on linux; NEEDS REVIEW |
| @img/sharp-libvips-linux-arm64 | 1.3.5 | LGPL-3.0-or-later | no (build/test only) | optional; only on linux; NEEDS REVIEW |
| @img/sharp-libvips-linux-ppc64 | 1.3.5 | LGPL-3.0-or-later | no (build/test only) | optional; only on linux; NEEDS REVIEW |
| @img/sharp-libvips-linux-riscv64 | 1.3.5 | LGPL-3.0-or-later | no (build/test only) | optional; only on linux; NEEDS REVIEW |
| @img/sharp-libvips-linux-s390x | 1.3.5 | LGPL-3.0-or-later | no (build/test only) | optional; only on linux; NEEDS REVIEW |
| @img/sharp-libvips-linux-x64 | 1.3.5 | LGPL-3.0-or-later | no (build/test only) | optional; only on linux; NEEDS REVIEW |
| @img/sharp-libvips-linuxmusl-arm64 | 1.3.5 | LGPL-3.0-or-later | no (build/test only) | optional; only on linux; NEEDS REVIEW |
| @img/sharp-libvips-linuxmusl-x64 | 1.3.5 | LGPL-3.0-or-later | no (build/test only) | optional; only on linux; NEEDS REVIEW |
| @img/sharp-linux-arm | 0.35.6 | Apache-2.0 | no (build/test only) | optional; only on linux |
| @img/sharp-linux-arm64 | 0.35.6 | Apache-2.0 | no (build/test only) | optional; only on linux |
| @img/sharp-linux-ppc64 | 0.35.6 | Apache-2.0 | no (build/test only) | optional; only on linux |
| @img/sharp-linux-riscv64 | 0.35.6 | Apache-2.0 | no (build/test only) | optional; only on linux |
| @img/sharp-linux-s390x | 0.35.6 | Apache-2.0 | no (build/test only) | optional; only on linux |
| @img/sharp-linux-x64 | 0.35.6 | Apache-2.0 | no (build/test only) | optional; only on linux |
| @img/sharp-linuxmusl-arm64 | 0.35.6 | Apache-2.0 | no (build/test only) | optional; only on linux |
| @img/sharp-linuxmusl-x64 | 0.35.6 | Apache-2.0 | no (build/test only) | optional; only on linux |
| @img/sharp-wasm32 | 0.35.6 | Apache-2.0 AND LGPL-3.0-or-later AND MIT | no (build/test only) | optional; NEEDS REVIEW |
| @img/sharp-webcontainers-wasm32 | 0.35.6 | Apache-2.0 | no (build/test only) | optional |
| @img/sharp-win32-arm64 | 0.35.6 | Apache-2.0 AND LGPL-3.0-or-later | no (build/test only) | optional; only on win32; NEEDS REVIEW |
| @img/sharp-win32-ia32 | 0.35.6 | Apache-2.0 AND LGPL-3.0-or-later | no (build/test only) | optional; only on win32; NEEDS REVIEW |
| @img/sharp-win32-x64 | 0.35.6 | Apache-2.0 AND LGPL-3.0-or-later | no (build/test only) | optional; only on win32; NEEDS REVIEW |
| @types/node | 26.6.11 | MIT | no (build/test only) |  |
| @types/react | 19.3.3 | MIT | no (build/test only) |  |
| @types/react-dom | 19.3.0 | MIT | no (build/test only) |  |
| csstype | 3.2.4 | MIT | no (build/test only) |  |
| debug | 4.4.3 | MIT | no (build/test only) |  |
| detect-libc | 2.1.2 | Apache-2.0 | no (build/test only) |  |
| electron | 45.5.0 | MIT | no (build/test only) |  |
| electron//@types/node | 24.19.4 | MIT | no (build/test only) |  |
| electron//undici-types | 7.24.6 | MIT | no (build/test only) |  |
| env-paths | 3.0.0 | MIT | no (build/test only) |  |
| esbuild | 0.28.2 | MIT | no (build/test only) |  |
| fsevents | 2.3.3 | MIT | no (build/test only) | optional; only on darwin |
| graceful-fs | 4.2.12 | BlueOak-1.0.0 | no (build/test only) |  |
| ms | 2.1.3 | MIT | no (build/test only) |  |
| playwright | 1.65.1 | Apache-2.0 | no (build/test only) |  |
| playwright-core | 1.65.1 | Apache-2.0 | no (build/test only) |  |
| progress | 2.0.3 | MIT | no (build/test only) |  |
| semver | 7.8.6 | ISC | no (build/test only) |  |
| sharp | 0.35.6 | Apache-2.0 | no (build/test only) |  |
| sumchecker | 3.0.1 | Apache-2.0 | no (build/test only) |  |
| tsx | 4.23.15 | MIT | no (build/test only) |  |
| typescript | 6.0.3 | Apache-2.0 | no (build/test only) |  |
| undici | 7.30.2 | MIT | no (build/test only) | optional |
| undici-types | 8.9.0 | MIT | no (build/test only) |  |

## Declared problems and gaps found by this inventory

1. **`sharp` (fixed 2026-12-15).** `tests/**` (OCR, conversion, comparison, OCR UI) import `sharp`. It is now declared in `devDependencies` (`^0.35.6`, Apache-2.0) and in the lockfile; `npm ci --ignore-scripts` in an empty folder installs it and `npm ls` is clean. It is **test-only and must never ship**: its Windows binary package `@img/sharp-win32-x64` is declared `Apache-2.0 AND LGPL-3.0-or-later` (the bundled libvips), and the other platform binaries similarly. Packaging must keep every `@img/*` and `sharp` package out of the installer (electron-builder includes only runtime dependencies; verify when the installer is built). No other dependency was added or changed; the lockfile change is additions only.
2. **Electron** (MIT) bundles Chromium and Node.js with many further licences; the installer must carry the `LICENSES.chromium.html` and `LICENSE` files Electron ships. Not yet packaged, so not yet checked.
3. **Fonts and CMaps**: `pdfjs-dist` standard font data and CMaps and the ICC profile used for colour conversion (`src/engine/edit/icc-srgb.ts`) must have their own licences recorded; the origin and licence of the bundled sRGB profile has to be confirmed before release.
4. **Optional external programs (never bundled by default)**: Tesseract 5.x (Apache-2.0), Leptonica (BSD-2-Clause), `tessdata`/`tessdata_fast` language data (Apache-2.0; check each language file), LibreOffice (MPL-2.0 plus many bundled components). If an installer ever ships them, their notices, source-offer obligations (MPL-2.0 requires making the source of modified MPL files available) and the size (LibreOffice is about 300 MB) must be settled first. Today the application only *finds* a copy the user installed, and says so in its dialogs. The Windows test PC uses `tessdata_fast` 4.1.0 `deu` and `fra` (Apache-2.0; versions and checksums in THIRD-PARTY.md) for testing only; nothing is bundled.
5. **Test-only tools used by the Linux test runs** (poppler, qpdf, pikepdf, pypdf, reportlab, python-docx, openpyxl, python-pptx, Pillow, OpenSSL, PDFBox, pandoc): none is distributed with Paperwright.
6. **`pw-replace.exe`** is Paperwright's own helper (source in the repository); its build toolchain's runtime licences (if a runtime is linked into it) are not yet recorded.
7. The licence of Paperwright itself: settled, GPL-3.0-only (owner's choice, 2026-12-26).

## Before a public release

- Produce `THIRD-PARTY-LICENSES.txt` from the *installed* app contents (the lockfile is a starting point; the installer's `resources` and Electron's notices are what ship).
- Decide the Tesseract / language data / LibreOffice distribution choice (detect-only, optional download on the user's request, or bundled) and record it in `docs/THIRD-PARTY.md`.
- Keep confirming there is no AI, telemetry or network call at run time. Today: the Content-Security-Policy has `connect-src 'self'` (`src/main/security.ts`), navigation and new windows are refused and all permission requests denied (`src/main/main.ts`), and `fetch(`, `XMLHttpRequest`, `WebSocket` and absolute web addresses do not occur in `src/main` or `src/renderer` (checked 2026-12-14). Re-check after every dependency change, and check what the bundled dependencies do (pdf.js is configured with local fonts, CMaps and no XFA).
- Re-run `scripts/license-inventory.ts` after every dependency change.
