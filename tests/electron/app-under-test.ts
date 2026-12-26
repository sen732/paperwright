/**
 * Which Paperwright the real-Electron tests start: the built one in dist/ (default), or a packaged or installed one when
 * PAPERWRIGHT_APP_EXE names its Paperwright.exe. The same tests then check what the reader really gets.
 */

import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const installedExe = process.env.PAPERWRIGHT_APP_EXE || undefined;

/** Pass `executablePath` to Playwright's launch, and put `entry` where the application entry belongs among the arguments. */
export const appUnderTest: { executablePath?: string; entry: string[] } = installedExe
  ? { executablePath: installedExe, entry: [] }
  : { entry: [path.join(root, 'dist', 'main', 'main.mjs')] };

/** The program to start directly, as Windows does for a double-click (without Playwright). */
export function programPath(): string {
  return installedExe ?? (createRequire(import.meta.url)('electron') as string);
}
