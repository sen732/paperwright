/**
 * Keeps the answer to "is the native replace helper usable?" current while the application runs.
 *
 * The first version looked the helper up once at start-up. If it was missing then (for example because a rebuild had
 * just deleted it), the application kept reporting it missing even after it was built, until Paperwright was
 * restarted. Now the helper is looked up again whenever the last answer was not "ready", and a ready answer is
 * re-verified whenever the file's size or modification time changes (so a replaced or corrupted helper is noticed).
 * Verification itself (size, MZ header, SHA-256 against the sidecar) is unchanged and unweakened: every answer still
 * comes from `locateReplaceHelper`.
 */

import { locateReplaceHelper, type HelperFs, type HelperStatus, type LocatorInput } from './helper-locator';

export interface HelperFileSignature {
  size: number;
  mtimeMs: number;
}

export interface ProviderFs extends HelperFs {
  /** Size and modification time of a file, or undefined when it does not exist. */
  signature(candidate: string): HelperFileSignature | undefined;
}

export interface HelperProvider {
  /** The current state of the helper; cheap when nothing changed. */
  current(): HelperStatus;
}

export function createHelperProvider(input: Omit<LocatorInput, 'fs'> & { fs: ProviderFs }): HelperProvider {
  let last: HelperStatus | undefined;
  let lastSignature: string | undefined;
  let lastSidecarSignature: string | undefined;

  const signatureOf = (file: string): string => {
    const s = input.fs.signature(file);
    return s ? `${s.size}:${s.mtimeMs}` : 'absent';
  };

  return {
    current(): HelperStatus {
      if (last?.state === 'not-needed') return last;
      if (last?.state === 'ready') {
        // Still the same, intact file? Then the earlier verification stands.
        if (signatureOf(last.path) === lastSignature && signatureOf(`${last.path}.sha256`) === lastSidecarSignature) return last;
      }
      const status = locateReplaceHelper(input);
      last = status;
      if (status.state === 'ready') {
        lastSignature = signatureOf(status.path);
        lastSidecarSignature = signatureOf(`${status.path}.sha256`);
      } else {
        lastSignature = undefined;
        lastSidecarSignature = undefined;
      }
      return status;
    },
  };
}
