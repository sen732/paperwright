/**
 * Decides whether a document may be edited, and explains refusals. Paperwright
 * refuses (rather than silently damaging) encrypted documents and documents
 * with digital signatures: a full rewrite invalidates signatures, and the
 * editing engine does not implement encryption.
 */

import { EncryptedPDFError, PDFDocument, PDFName, ParseSpeeds, type PDFContext } from 'pdf-lib';
import { PaperwrightError, makeError, type PaperwrightErrorCode } from '../../shared/errors';
import { assertPdfBytes } from '../../shared/pdf-bytes';
import { N, arrayOf, dictOf, isName, items, resolve } from './pdf-objects';

export interface Refusal {
  code: PaperwrightErrorCode;
  /** Plain-language reason, safe to show to a person. */
  reason: string;
}

export interface DocumentAnalysis {
  pageCount: number;
  hasSignatures: boolean;
  hasAcroForm: boolean;
  hasXfa: boolean;
  hasOutlines: boolean;
  hasPageLabels: boolean;
  isTagged: boolean;
  /** Empty when the document may be edited. */
  refusals: Refusal[];
}

const BYTE_RANGE = Array.from('/ByteRange', (c) => c.charCodeAt(0));

/**
 * A signed revision always contains a /ByteRange entry in an uncompressed
 * signature dictionary, so a raw scan is reliable and independent of how the
 * file's objects are packed. False positives (the token in a text stream) only
 * cause a conservative refusal.
 */
export function containsByteRange(bytes: Uint8Array): boolean {
  const first = BYTE_RANGE[0] ?? 0x2f;
  const limit = bytes.length - BYTE_RANGE.length;
  for (let i = bytes.indexOf(first); i !== -1 && i <= limit; i = bytes.indexOf(first, i + 1)) {
    let match = true;
    for (let j = 1; j < BYTE_RANGE.length; j++) {
      if (bytes[i + j] !== BYTE_RANGE[j]) {
        match = false;
        break;
      }
    }
    if (match) return true;
  }
  return false;
}

/**
 * An encrypted file names its encryption dictionary in the trailer or in the
 * cross-reference stream dictionary, which are never compressed. pdf-lib
 * cannot always report encryption itself (compressed objects decrypt to
 * garbage and fail to parse), so detect it from the raw bytes first.
 */
export function containsEncryptEntry(bytes: Uint8Array): boolean {
  const text = new TextDecoder('latin1').decode(bytes);
  return /\/Encrypt\s*(?:\d+\s+\d+\s+R|<<)/.test(text);
}

/** True when a signature field with a value exists, or a certification (DocMDP) entry is present. */
function hasSignatureStructure(doc: PDFDocument): boolean {
  const ctx = doc.context;
  const root = doc.catalog;
  const perms = dictOf(ctx, root.get(N('Perms')));
  if (perms && (perms.get(N('DocMDP')) || perms.get(N('UR3')))) return true;
  const form = dictOf(ctx, root.get(N('AcroForm')));
  if (!form) return false;
  const seen = new Set<unknown>();
  const stack = items(arrayOf(ctx, form.get(N('Fields')))).map((o) => ({ o, inheritedFt: undefined as PDFName | undefined }));
  let guard = 0;
  while (stack.length > 0 && guard++ < 200_000) {
    const entry = stack.pop();
    if (!entry) break;
    const field = dictOf(ctx, entry.o);
    if (!field || seen.has(field)) continue;
    seen.add(field);
    const ft = (resolve(ctx, field.get(N('FT'))) as PDFName | undefined) ?? entry.inheritedFt;
    if (ft === N('Sig') && dictOf(ctx, field.get(N('V')))) return true;
    for (const kid of items(arrayOf(ctx, field.get(N('Kids'))))) {
      stack.push({ o: kid, inheritedFt: ft instanceof PDFName ? ft : undefined });
    }
  }
  return false;
}

function describe(ctx: PDFContext, doc: PDFDocument): Omit<DocumentAnalysis, 'refusals' | 'hasSignatures'> {
  const root = doc.catalog;
  const form = dictOf(ctx, root.get(N('AcroForm')));
  return {
    pageCount: doc.getPageCount(),
    hasAcroForm: form !== undefined,
    hasXfa: form?.get(N('XFA')) !== undefined,
    hasOutlines: dictOf(ctx, root.get(N('Outlines'))) !== undefined,
    hasPageLabels: dictOf(ctx, root.get(N('PageLabels'))) !== undefined,
    isTagged: root.get(N('StructTreeRoot')) !== undefined,
  };
}

export interface LoadedForEdit {
  doc: PDFDocument;
  analysis: DocumentAnalysis;
}

/** pdf-lib load options used everywhere: never rewrite metadata behind the user's back. */
export const LOAD_OPTIONS = {
  updateMetadata: false,
  ignoreEncryption: false,
  throwOnInvalidObject: false,
  parseSpeed: ParseSpeeds.Fast,
} as const;

/**
 * Loads a document for editing and analyses it. Never throws for refusals:
 * returns them in `analysis.refusals` (with `doc` absent when it cannot be
 * parsed at all). Throws only for input that is not a PDF.
 */
export async function analyzeDocument(bytes: Uint8Array): Promise<{ analysis: DocumentAnalysis; doc?: PDFDocument }> {
  assertPdfBytes(bytes);
  const empty: DocumentAnalysis = {
    pageCount: 0,
    hasSignatures: false,
    hasAcroForm: false,
    hasXfa: false,
    hasOutlines: false,
    hasPageLabels: false,
    isTagged: false,
    refusals: [],
  };
  if (containsEncryptEntry(bytes)) {
    return {
      analysis: {
        ...empty,
        refusals: [{ code: 'edit-refused-encrypted', reason: makeError('edit-refused-encrypted').userMessage }],
      },
    };
  }
  let doc: PDFDocument;
  try {
    doc = await PDFDocument.load(bytes, LOAD_OPTIONS);
    // Touch the structure so a damaged tree fails here, as a classified error, not later.
    doc.catalog.lookup(N('Pages'));
    doc.getPageCount();
  } catch (error) {
    if (error instanceof EncryptedPDFError) {
      return {
        analysis: {
          ...empty,
          refusals: [{ code: 'edit-refused-encrypted', reason: makeError('edit-refused-encrypted').userMessage }],
        },
      };
    }
    return {
      analysis: {
        ...empty,
        refusals: [{ code: 'invalid-pdf', reason: makeError('invalid-pdf').userMessage }],
      },
    };
  }
  const ctx = doc.context;
  const refusals: Refusal[] = [];
  const signed = containsByteRange(bytes) || hasSignatureStructure(doc);
  if (signed) {
    refusals.push({ code: 'edit-refused-signed', reason: makeError('edit-refused-signed').userMessage });
  }
  const pagesRoot = dictOf(ctx, doc.catalog.get(N('Pages')));
  if (!pagesRoot || !isName(ctx, pagesRoot.get(N('Type')), 'Pages')) {
    refusals.push({
      code: 'edit-refused-unsupported',
      reason: 'The document has no usable page tree.',
    });
  }
  if (refusals.length === 0 && doc.getPageCount() === 0) {
    refusals.push({ code: 'edit-refused-unsupported', reason: 'The document has no pages.' });
  }
  return { analysis: { ...describe(ctx, doc), hasSignatures: signed, refusals }, doc };
}

/** Loads for editing or throws the classified refusal. */
export async function loadForEdit(bytes: Uint8Array): Promise<LoadedForEdit> {
  const { analysis, doc } = await analyzeDocument(bytes);
  const refusal = analysis.refusals[0];
  if (refusal) {
    throw new PaperwrightError(refusal.code, refusal.reason);
  }
  if (!doc) throw makeError('invalid-pdf');
  return { doc, analysis };
}

