/**
 * Structural validation of an edited document. This is a second, strict parse
 * of the bytes that were actually produced (not of the in-memory model), plus
 * checks for the failure classes this engine is prone to: wrong page count,
 * rotation or size, orphaned pages kept alive by destinations, and
 * back-references to pages that are not in the page tree.
 * It does not replace independent validators (the test suite also uses qpdf,
 * pdf.js and poppler).
 */

import { PDFDict, PDFDocument, PDFRef } from 'pdf-lib';
import { PaperwrightError } from '../../shared/errors';
import { LOAD_OPTIONS } from './analyze';
import { N, arrayOf, dictOf, findReferencePaths, isName, items, numberOf, refKey, walkReachable } from './pdf-objects';

export interface Expectation {
  pageCount: number;
  /** Expected /Rotate (0, 90, 180, 270) per page; undefined entries are not checked. */
  rotations?: Array<number | undefined>;
  /** Expected unrotated MediaBox size per page; undefined entries are not checked. */
  sizes?: Array<{ width: number; height: number } | undefined>;
  /** Expected CropBox (in the page's own coordinates) per page; undefined entries are not checked. */
  crops?: Array<{ x0: number; y0: number; x1: number; y1: number } | undefined>;
}

function fail(detail: string, cause?: unknown): never {
  throw new PaperwrightError('edit-failed', `The edit produced a file that failed validation (${detail}). The document was left unchanged.`, cause === undefined ? undefined : { cause });
}

export async function validateEditedDocument(bytes: Uint8Array, expectation: Expectation): Promise<void> {
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, 1024));
  if (!head.includes('%PDF-')) fail('missing header');
  const tail = new TextDecoder('latin1').decode(bytes.subarray(Math.max(0, bytes.length - 2048)));
  if (!tail.includes('%%EOF')) fail('missing end-of-file marker');

  let doc: PDFDocument;
  try {
    doc = await PDFDocument.load(bytes, { ...LOAD_OPTIONS, throwOnInvalidObject: true });
  } catch (error) {
    fail('the file could not be parsed again', error);
  }
  const ctx = doc.context;
  const pages = doc.getPages();
  if (pages.length !== expectation.pageCount) fail(`expected ${expectation.pageCount} pages, found ${pages.length}`);

  const rootPages = dictOf(ctx, doc.catalog.get(N('Pages')));
  if (!rootPages) fail('no page tree');
  const declared = numberOf(ctx, rootPages.get(N('Count')));
  if (declared !== pages.length) fail(`page tree count ${String(declared)} does not match ${pages.length} pages`);

  const leafKeys = new Set(pages.map((p) => refKey(p.ref)));
  pages.forEach((page, i) => {
    const box = arrayOf(ctx, page.node.get(N('MediaBox')) ?? page.node.getInheritableAttribute(N('MediaBox')));
    if (!box || box.size() !== 4) fail(`page ${i + 1} has no valid MediaBox`);
    const angle = page.getRotation().angle;
    if (angle % 90 !== 0) fail(`page ${i + 1} has rotation ${angle}`);
    const wantRotation = expectation.rotations?.[i];
    if (wantRotation !== undefined && ((angle % 360) + 360) % 360 !== wantRotation) {
      fail(`page ${i + 1} has rotation ${angle}, expected ${wantRotation}`);
    }
    const wantSize = expectation.sizes?.[i];
    if (wantSize) {
      const m = page.getMediaBox();
      if (Math.abs(m.width - wantSize.width) > 0.01 || Math.abs(m.height - wantSize.height) > 0.01) {
        fail(`page ${i + 1} changed size`);
      }
    }
    const crop = expectation.crops?.[i];
    if (crop) {
      const c = page.getCropBox();
      const near = (a: number, b: number): boolean => Math.abs(a - b) <= 0.01;
      if (!near(c.x, crop.x0) || !near(c.y, crop.y0) || !near(c.x + c.width, crop.x1) || !near(c.y + c.height, crop.y1)) fail(`page ${i + 1} has the wrong visible area`);
    }
    // Whatever the operation, a stored CropBox must be a real area inside the page.
    const rawCrop = arrayOf(ctx, page.node.get(N('CropBox')));
    if (rawCrop) {
      const m = page.getMediaBox();
      const c = page.getCropBox();
      if (!(c.width >= 3 && c.height >= 3)) fail(`page ${i + 1} has an empty CropBox`);
      if (c.x < m.x - 0.5 || c.y < m.y - 0.5 || c.x + c.width > m.x + m.width + 0.5 || c.y + c.height > m.y + m.height + 0.5) fail(`page ${i + 1} has a CropBox outside its MediaBox`);
    }
    const parent = page.node.get(N('Parent'));
    if (!(parent instanceof PDFRef) || !dictOf(ctx, parent)) fail(`page ${i + 1} has no parent`);
    for (const annot of items(arrayOf(ctx, page.node.get(N('Annots'))))) {
      const dict = dictOf(ctx, annot);
      const p = dict?.get(N('P'));
      if (p instanceof PDFRef && !leafKeys.has(refKey(p))) fail(`an annotation on page ${i + 1} points at a page that is not in the document`);
    }
  });

  const orphanKeys = new Set<string>();
  // Spawnable page templates (/Names/Templates) are legitimate Page objects outside the page tree.
  const templates = dictOf(ctx, dictOf(ctx, doc.catalog.get(N('Names')))?.get(N('Templates')));
  walkReachable(
    ctx,
    [ctx.trailerInfo.Root as PDFRef],
    (object, ref) => {
      if (object instanceof PDFDict && isName(ctx, object.get(N('Type')), 'Page') && ref && !leafKeys.has(refKey(ref))) orphanKeys.add(refKey(ref));
    },
    (object) => templates !== undefined && object === templates,
  );
  if (orphanKeys.size > 0) {
    // Say exactly which structure still holds the page. Paths contain object numbers and key names only.
    const routes = findReferencePaths(ctx, [{ label: 'Catalog', object: ctx.trailerInfo.Root as PDFRef }], orphanKeys, 3);
    fail(`${orphanKeys.size} page object(s) outside the page tree are still referenced${routes.length > 0 ? `; first route: ${routes[0]}` : ''}`);
  }
}


/**
 * The check the main process runs on bytes it is about to commit to disk:
 * strict re-parse and at least one page. The page count is returned so the
 * caller can compare it with what the renderer claimed.
 */
export async function validateBytesForSave(bytes: Uint8Array): Promise<number> {
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, 1024));
  if (!head.includes('%PDF-')) fail('missing header');
  const tail = new TextDecoder('latin1').decode(bytes.subarray(Math.max(0, bytes.length - 2048)));
  if (!tail.includes('%%EOF')) fail('missing end-of-file marker');
  try {
    // A password protected file is checked as written: its structure must parse and have pages (its contents cannot be read without the password).
    const encrypted = /\/Encrypt\s+\d+\s+\d+\s+R/.test(new TextDecoder('latin1').decode(bytes.subarray(Math.max(0, bytes.length - 4096))));
    const doc = await PDFDocument.load(bytes, { ...LOAD_OPTIONS, ignoreEncryption: encrypted, throwOnInvalidObject: true });
    const pages = doc.getPageCount();
    if (pages < 1) fail('no pages');
    return pages;
  } catch (error) {
    if (error instanceof PaperwrightError) throw error;
    return fail('the file could not be parsed again', error);
  }
}
