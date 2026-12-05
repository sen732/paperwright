/**
 * Commit dependencies for tests that save real files on THIS machine: the strategy is the one the app uses
 * here (`process.platform`). On Windows that means the real native helper built by `npm run build:helper`,
 * found and verified by the same locator the application uses. If it is not built, the test fails with the
 * fix; it never silently substitutes a simulation, because that would hide an unverified save path.
 *
 * Tests that deliberately simulate the Windows strategy on another host (a scripted helper) pass their own
 * deps and do not use this module.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createProcessLauncher } from '../../src/main/save/helper-client';
import type { CommitDeps } from '../../src/main/save/file-committer';
import { HELPER_ENV, locateReplaceHelper, type HelperStatus } from '../../src/main/save/helper-locator';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export function hostHelperStatus(env: NodeJS.ProcessEnv = process.env): HelperStatus {
  return locateReplaceHelper({
    platform: process.platform,
    env,
    searchDirs: [path.join(root, 'dist', 'native')],
    fs: {
      isFile: (candidate) => {
        try {
          return fs.statSync(candidate).isFile();
        } catch {
          return false;
        }
      },
      readFile: (candidate) => {
        try {
          return fs.readFileSync(candidate);
        } catch {
          return undefined;
        }
      },
    },
  });
}

export function hostCommitDeps(): CommitDeps {
  const status = hostHelperStatus();
  if (status.state === 'not-needed') return { platform: process.platform };
  if (status.state === 'ready') return { platform: process.platform, launcher: createProcessLauncher(status.path) };
  throw new Error(
    `The native replace helper is required by these tests on Windows but is ${status.state}: ${status.message}\n` +
      `Run "npm run build:helper" (see docs/WINDOWS-BUILD.md), or set ${HELPER_ENV} to a verified pw-replace.exe.`,
  );
}

/**
 * Whether this user can create a FILE symlink (always on POSIX; on Windows only with Developer Mode or
 * elevation). Probed once, synchronously, so a test can be DEFINED or not at load time: a test that cannot
 * run here is absent (and reported by `npm run check:test-tools`), not a skip that fails the whole run.
 */
export function canCreateFileSymlink(): boolean {
  const probe = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-symlink-probe-'));
  try {
    fs.writeFileSync(path.join(probe, 'a'), 'x');
    fs.symlinkSync(path.join(probe, 'a'), path.join(probe, 'b'), 'file');
    return true;
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP'].includes((error as { code?: string }).code ?? '')) return false;
    throw error;
  } finally {
    fs.rmSync(probe, { recursive: true, force: true });
  }
}
