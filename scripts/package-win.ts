/**
 * Usage (Windows, after `npm ci`, `npm run build` and native\pw-replace\build.ps1):
 *   node --import tsx scripts/package-win.ts [outDir]      default: release\Paperwright-win32-x64
 * Offline; copies files only.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureNativeHelper } from './helper-build-lib';
import { nodeHelperDeps } from './helper-build-node';
import { assemblePackage } from './package-win-lib';
import { packageSources } from './package-win-sources';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.resolve(process.argv[2] ?? path.join(root, 'release', 'Paperwright-win32-x64'));
try {
  // The package must contain a verified helper built from the current sources: build it now if it is missing or old.
  const helper = ensureNativeHelper(nodeHelperDeps(root));
  if (helper.state === 'unavailable') throw new Error(helper.message);
  const result = assemblePackage({
    root,
    electronDist: path.join(root, 'node_modules', 'electron', 'dist'),
    distDir: path.join(root, 'dist'),
    helperDir: path.join(root, 'dist', 'native'),
    outDir: out,
    ...packageSources(root),
  });
  console.log(`Packaged: ${result.outDir}\nRun: ${result.executable}\nHelper SHA-256: ${result.helperSha256}`);
} catch (error) {
  console.error(`Packaging failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
