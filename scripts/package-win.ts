/**
 * Usage (Windows, after `npm ci`, `npm run build` and native\pw-replace\build.ps1):
 *   node --import tsx scripts/package-win.ts [outDir]      default: release\Paperwright-win32-x64
 * Offline; copies files only.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assemblePackage } from './package-win-lib';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.resolve(process.argv[2] ?? path.join(root, 'release', 'Paperwright-win32-x64'));
try {
  const result = assemblePackage({
    root,
    electronDist: path.join(root, 'node_modules', 'electron', 'dist'),
    distDir: path.join(root, 'dist'),
    helperDir: path.join(root, 'dist', 'native'),
    outDir: out,
  });
  console.log(`Packaged: ${result.outDir}\nRun: ${result.executable}\nHelper SHA-256: ${result.helperSha256}`);
} catch (error) {
  console.error(`Packaging failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
