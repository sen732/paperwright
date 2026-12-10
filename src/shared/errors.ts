/**
 * Error model shared by every Paperwright layer. pdf.js errors are classified
 * by their `name`/`code` properties (not `instanceof`), so this module has no
 * dependency on pdf.js and works across worker and process boundaries.
 */

export type PaperwrightErrorCode =
  | 'empty-file'
  | 'not-a-pdf'
  | 'invalid-pdf'
  | 'password-required'
  | 'incorrect-password'
  | 'file-too-large'
  | 'read-failed'
  | 'invalid-page'
  | 'document-destroyed'
  | 'cancelled'
  | 'timeout'
  | 'worker-crashed'
  | 'invalid-request'
  | 'edit-refused-encrypted'
  | 'edit-refused-signed'
  | 'edit-refused-unsupported'
  | 'edit-refused-font-residue'
  | 'edit-invalid-selection'
  | 'edit-failed'
  | 'save-failed'
  | 'save-refused'
  | 'save-conflict'
  | 'unknown';

export class PaperwrightError extends Error {
  readonly code: PaperwrightErrorCode;
  /** Message safe to show to a person. */
  readonly userMessage: string;

  constructor(code: PaperwrightErrorCode, userMessage: string, options?: { cause?: unknown }) {
    super(`${code}: ${userMessage}`, options);
    this.name = 'PaperwrightError';
    this.code = code;
    this.userMessage = userMessage;
  }
}

export const USER_MESSAGES: Record<PaperwrightErrorCode, string> = {
  'empty-file': 'This file is empty.',
  'not-a-pdf': 'This file is not a PDF document.',
  'invalid-pdf':
    'This PDF could not be read. The file may be damaged or use a structure Paperwright cannot parse.',
  'password-required':
    'This PDF is password protected. Paperwright cannot prompt for a password yet.',
  'incorrect-password': 'The password for this PDF was not accepted.',
  'file-too-large': 'This file is larger than Paperwright can currently open.',
  'read-failed': 'The file could not be read from disk.',
  'invalid-page': 'That page does not exist in this document.',
  'document-destroyed': 'This document has already been closed.',
  cancelled: 'The operation was cancelled.',
  timeout: 'The operation took too long and was stopped.',
  'worker-crashed': 'A background process stopped unexpectedly.',
  'invalid-request': 'The request was not valid.',
  'edit-refused-encrypted':
    'This PDF is encrypted. Paperwright cannot edit encrypted documents yet, so it will not change this file.',
  'edit-refused-signed':
    'This PDF contains digital signatures. Editing it would invalidate them, so Paperwright will not change this file.',
  'edit-refused-font-residue':
    'Redaction would leave the shapes of some removed characters in an embedded font file.',
  'edit-refused-unsupported':
    'This PDF uses a structure Paperwright cannot edit safely, so it will not change this file.',
  'edit-invalid-selection': 'The selected pages cannot be used for this operation.',
  'edit-failed': 'The edit could not be completed. The document was left unchanged.',
  'save-failed': 'The file could not be saved. Your original file was not changed.',
  'save-refused':
    'Paperwright refused to save because it could not do so safely. Your original file was not changed.',
  'save-conflict':
    'The file was changed by another program after it was opened. Paperwright did not overwrite it.',
  unknown: 'An unexpected error occurred.',
};

export function makeError(code: PaperwrightErrorCode, cause?: unknown): PaperwrightError {
  return new PaperwrightError(code, USER_MESSAGES[code], cause === undefined ? undefined : { cause });
}

interface NamedError {
  name?: unknown;
  code?: unknown;
  message?: unknown;
}

/** pdf.js PasswordResponses.INCORRECT_PASSWORD (NEED_PASSWORD is 1). */
const INCORRECT_PASSWORD = 2;

/**
 * Converts any thrown value into a PaperwrightError. Already-classified errors
 * pass through unchanged.
 */
export function classifyPdfError(error: unknown): PaperwrightError {
  if (error instanceof PaperwrightError) return error;
  const e = (typeof error === 'object' && error !== null ? error : {}) as NamedError;
  const name = typeof e.name === 'string' ? e.name : '';
  switch (name) {
    case 'PasswordException':
      return makeError(e.code === INCORRECT_PASSWORD ? 'incorrect-password' : 'password-required', error);
    case 'InvalidPDFException':
    case 'FormatError':
    case 'MissingPDFException':
    case 'UnexpectedResponseException':
      return makeError('invalid-pdf', error);
    case 'RenderingCancelledException':
    case 'AbortException':
      return makeError('cancelled', error);
    default:
      return makeError('unknown', error);
  }
}

/** True when the error represents a deliberate cancellation, not a failure. */
export function isCancellation(error: unknown): boolean {
  if (error instanceof PaperwrightError) return error.code === 'cancelled';
  const name = (error as NamedError | null)?.name;
  return name === 'RenderingCancelledException' || name === 'AbortException' || name === 'AbortError';
}
