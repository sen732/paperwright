/**
 * Which documents may have a recovery copy written to disk.
 *
 * A recovery copy is an unencrypted PDF in the application's own folder. That is harmless for a document that was an
 * ordinary file on disk anyway, but it would defeat the protection of a document that was opened with a password, and it
 * would leave a readable copy of a document the reader has asked to save with a password. So:
 *
 *  - a document that was opened encrypted (any cipher, any permission set) is never copied;
 *  - a document that is set to be saved with passwords is never copied;
 *  - everything else is copied, and only after its edits have been applied (a recovery copy never holds text that a
 *    completed redaction removed, because it is made from the edited bytes, not from the undo history).
 *
 * The reader is told, in the status area, when a document is not being copied and why.
 */

export interface RecoveryCandidate {
  /** The cipher of the file as opened (absent: it was not encrypted). */
  encryptionMethod?: string | undefined;
  /** The document will be written with passwords. */
  savesProtected?: boolean | undefined;
  /** Passwords or keys are held for this document. */
  hasProtection?: boolean | undefined;
}

export type RecoveryDecision = { allowed: true } | { allowed: false; reason: string };

export function recoveryDecision(doc: RecoveryCandidate): RecoveryDecision {
  if (doc.encryptionMethod || doc.hasProtection) {
    return { allowed: false, reason: 'This document was opened with a password, so no recovery copy is kept on disk. Save often.' };
  }
  if (doc.savesProtected) {
    return { allowed: false, reason: 'This document will be saved with a password, so no unprotected recovery copy is kept on disk. Save often.' };
  }
  return { allowed: true };
}
