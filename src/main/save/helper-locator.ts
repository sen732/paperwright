/**
 * Finds and verifies the native replace helper. It is never downloaded and
 * never taken from a document's folder: only from an explicit absolute
 * environment override (development) or the application's own folders.
 *
 * Verification: the helper must be a plausible Windows executable and its
 * SHA-256 must match the `pw-replace.exe.sha256` file written by the build
 * script next to it. That catches missing, truncated or mismatched copies;
 * it is NOT protection against someone who can already write to the
 * application folder (they could replace both files).
 */

import crypto from 'node:crypto';
import path from 'node:path';

export const HELPER_FILE = 'pw-replace.exe';
export const HELPER_ENV = 'PAPERWRIGHT_REPLACE_HELPER';
const MIN_BYTES = 4 * 1024;
const MAX_BYTES = 8 * 1024 * 1024;

export interface HelperFs {
  isFile(candidate: string): boolean;
  readFile(candidate: string): Uint8Array | undefined;
}

export interface LocatorInput {
  platform: NodeJS.Platform;
  env: Readonly<Record<string, string | undefined>>;
  /** Absolute folders to search, in priority order (packaged resources first, then the development build output). */
  searchDirs: readonly string[];
  fs: HelperFs;
  /** Path rules to apply; Windows rules by default. Tests and packaging on other hosts pass their own. */
  pathApi?: Pick<typeof path.win32, 'isAbsolute' | 'basename' | 'join'>;
}

export type HelperStatus =
  | { state: 'ready'; path: string; sha256: string }
  | { state: 'not-needed' }
  | { state: 'missing'; message: string }
  | { state: 'invalid'; message: string; path: string };

export const HELPER_HOW_TO_FIX =
  'Build it with "powershell -File native\\pw-replace\\build.ps1" (see docs/WINDOWS-BUILD.md), or install a packaged build that includes it.';

function candidates(input: LocatorInput): string[] {
  const p = input.pathApi ?? path.win32;
  const out: string[] = [];
  const override = input.env[HELPER_ENV];
  if (override && p.isAbsolute(override) && p.basename(override).toLowerCase() === HELPER_FILE) {
    out.push(override);
  }
  for (const dir of input.searchDirs.filter((d) => p.isAbsolute(d))) out.push(p.join(dir, HELPER_FILE));
  return out;
}

export function locateReplaceHelper(input: LocatorInput): HelperStatus {
  if (input.platform !== 'win32') return { state: 'not-needed' };
  const found = candidates(input).find((c) => input.fs.isFile(c));
  if (!found) {
    return {
      state: 'missing',
      message: `Paperwright's Windows file-replacement helper (${HELPER_FILE}) was not found. ${HELPER_HOW_TO_FIX}`,
    };
  }
  const bytes = input.fs.readFile(found);
  const invalid = (why: string): HelperStatus => ({
    state: 'invalid',
    path: found,
    message: `Paperwright's Windows file-replacement helper cannot be used (${why}). Rebuild or reinstall it. ${HELPER_HOW_TO_FIX}`,
  });
  if (!bytes) return invalid('it could not be read');
  if (bytes.length < MIN_BYTES || bytes.length > MAX_BYTES) return invalid('its size is not plausible');
  if (bytes[0] !== 0x4d || bytes[1] !== 0x5a) return invalid('it is not a Windows executable');
  const sidecar = input.fs.readFile(`${found}.sha256`);
  if (!sidecar) return invalid('its checksum file is missing');
  const expected = /^([0-9a-fA-F]{64})(?:\s|$)/.exec(new TextDecoder().decode(sidecar).trim())?.[1]?.toLowerCase();
  if (!expected) return invalid('its checksum file is malformed');
  const actual = crypto.createHash('sha256').update(bytes).digest('hex');
  if (actual !== expected) return invalid('its checksum does not match');
  return { state: 'ready', path: found, sha256: actual };
}
