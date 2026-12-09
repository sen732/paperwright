/**
 * Builds Paperwright into dist/:
 *   dist/renderer  - HTML, CSS, the bundled React app and pdf.js assets (served by the app protocol)
 *   dist/main      - Electron main process bundle
 *   dist/preload   - Electron preload bundle (CommonJS, required for sandboxed preloads)
 *
 * esbuild strips types without checking them; type checking is `npm run typecheck`.
 */

import { build } from 'esbuild';
import { cp, mkdir, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureNativeHelper } from './helper-build-lib';
import { nodeHelperDeps } from './helper-build-node';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// PAPERWRIGHT_DIST lets a caller build into a directory of its own (the browser-test harness does, so that test processes
// running at the same time never delete each other's served files). Unset, it is the repository's dist/.
const dist = process.env.PAPERWRIGHT_DIST ? path.resolve(process.env.PAPERWRIGHT_DIST) : path.join(root, 'dist');
const require = createRequire(import.meta.url);
const pdfjsDir = path.dirname(require.resolve('pdfjs-dist/package.json'));

// dist/native holds the separately built native helper: a rebuild of the application must not delete it.
for (const part of ['renderer', 'main', 'preload']) await rm(path.join(dist, part), { recursive: true, force: true });
await mkdir(path.join(dist, 'renderer', 'pdfjs'), { recursive: true });

// Renderer bundle.
await build({
  entryPoints: [path.join(root, 'src/renderer/main.tsx')],
  outfile: path.join(dist, 'renderer/app.js'),
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'chrome130',
  jsx: 'automatic',
  sourcemap: true,
  minify: false,
  define: { 'process.env.NODE_ENV': '"production"' },
  logLevel: 'warning',
});

// Editing worker (module worker next to the page; the CSP allows worker-src 'self').
await build({
  entryPoints: [path.join(root, 'src/renderer/workers/edit.worker.ts')],
  outfile: path.join(dist, 'renderer/edit.worker.js'),
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'chrome130',
  sourcemap: true,
  minify: false,
  define: { 'process.env.NODE_ENV': '"production"' },
  logLevel: 'warning',
});

// Static renderer files.
await cp(path.join(root, 'src/renderer/index.html'), path.join(dist, 'renderer/index.html'));
await cp(path.join(root, 'src/renderer/styles.css'), path.join(dist, 'renderer/styles.css'));
await cp(path.join(pdfjsDir, 'web/pdf_viewer.css'), path.join(dist, 'renderer/pdf_viewer.css'));

// pdf.js worker and data (all served locally; nothing is fetched from the network).
await cp(
  path.join(pdfjsDir, 'build/pdf.worker.min.mjs'),
  path.join(dist, 'renderer/pdfjs/pdf.worker.min.mjs'),
);
for (const dir of ['cmaps', 'standard_fonts', 'wasm', 'iccs']) {
  await cp(path.join(pdfjsDir, dir), path.join(dist, 'renderer/pdfjs', dir), {
    recursive: true,
    // pdf.js's QuickJS interpreter exists only for its PDF-scripting sandbox.
    // Paperwright does not run PDF scripts, and the package ships no license
    // file for it, so it is deliberately not bundled. See docs/THIRD-PARTY.md.
    filter: (source) => !/quickjs-eval/.test(source),
  });
}
await cp(path.join(pdfjsDir, 'LICENSE'), path.join(dist, 'renderer/pdfjs/LICENSE'));

// Electron main and preload. `electron` stays external; it is provided at runtime.
await build({
  entryPoints: [path.join(root, 'src/main/main.ts')],
  outfile: path.join(dist, 'main/main.mjs'),
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node24',
  external: ['electron'],
  sourcemap: true,
  logLevel: 'warning',
  banner: {
    js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);",
  },
});
await build({
  entryPoints: [path.join(root, 'src/preload/preload.ts')],
  outfile: path.join(dist, 'preload/preload.cjs'),
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node24',
  external: ['electron'],
  sourcemap: true,
  logLevel: 'warning',
});

console.log('Build complete:', path.relative(root, dist));

// Windows: make sure the native helper exists and matches its sources (builds it when the toolchain is installed).
// Tests set PAPERWRIGHT_SKIP_HELPER_BUILD so that building the web app for a browser test never compiles anything.
if (process.env.PAPERWRIGHT_SKIP_HELPER_BUILD !== '1') {
  const result = ensureNativeHelper(nodeHelperDeps(root));
  if (result.state === 'unavailable') {
    console.warn(`WARNING: ${result.message}\nThe application was built, but on Windows it cannot overwrite existing files until the helper exists (Save As still works).`);
    if (process.env.PAPERWRIGHT_REQUIRE_HELPER === '1' || process.argv.includes('--require-helper')) process.exit(1);
  }
}
