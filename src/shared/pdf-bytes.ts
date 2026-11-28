/** Cheap structural checks performed before a file is handed to the PDF parser. */

import { makeError } from './errors';

/** Largest PDF Paperwright will open in this phase (512 MiB). */
export const MAX_PDF_BYTES = 512 * 1024 * 1024;

/** The PDF spec requires the header within the first 1024 bytes. */
const HEADER_SEARCH_WINDOW = 1024;
const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d]; // "%PDF-"

export function hasPdfHeader(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.length, HEADER_SEARCH_WINDOW) - PDF_MAGIC.length;
  for (let i = 0; i <= limit; i++) {
    let match = true;
    for (let j = 0; j < PDF_MAGIC.length; j++) {
      if (bytes[i + j] !== PDF_MAGIC[j]) {
        match = false;
        break;
      }
    }
    if (match) return true;
  }
  return false;
}

/** Throws a classified PaperwrightError when the bytes cannot be a PDF. */
export function assertPdfBytes(bytes: Uint8Array): void {
  if (bytes.length === 0) throw makeError('empty-file');
  if (bytes.length > MAX_PDF_BYTES) throw makeError('file-too-large');
  if (!hasPdfHeader(bytes)) throw makeError('not-a-pdf');
}
