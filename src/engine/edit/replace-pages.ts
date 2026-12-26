/**
 * Replacing pages by pages of another PDF. The new page takes the old one's place in every sense: bookmarks, links and named
 * destinations that led to the old page lead to the new one, its page label stays, and (when wanted) so do the comments, links and
 * form fields that were on it.
 */

import { PDFArray, PDFDict, PDFName, PDFRef, PDFStream, type PDFDocument, type PDFObject } from 'pdf-lib';
import { N, arrayOf, dictOf, items, refKey } from './pdf-objects';

/** Points every explicit destination (`[page /Fit …]`, wherever it is written) that names an old page at its replacement. */
export function redirectDestinations(doc: PDFDocument, moved: ReadonlyMap<string, PDFRef>): void {
  const visit = (object: PDFObject | undefined): void => {
    if (object instanceof PDFArray) {
      const first = object.get(0) as PDFObject | undefined;
      const target = first instanceof PDFRef && object.size() > 1 && object.get(1) instanceof PDFName ? moved.get(refKey(first)) : undefined;
      if (target) object.set(0, target);
      for (const item of object.asArray()) if (!(item instanceof PDFRef)) visit(item);
    } else if (object instanceof PDFDict) {
      for (const [, value] of object.entries()) if (!(value instanceof PDFRef)) visit(value);
    } else if (object instanceof PDFStream) {
      visit(object.dict);
    }
  };
  for (const [, object] of doc.context.enumerateIndirectObjects()) visit(object);
}

/** Moves what lies on top of the old page (comments, links, form fields) to the new one, above what the new page brought along. */
export function carryAnnotations(doc: PDFDocument, from: PDFRef, to: PDFRef): number {
  const ctx = doc.context;
  const old = dictOf(ctx, from);
  const next = dictOf(ctx, to);
  const kept = items(arrayOf(ctx, old?.get(N('Annots'))));
  if (!old || !next || kept.length === 0) return 0;
  for (const annot of kept) {
    const dict = dictOf(ctx, annot);
    if (!dict) continue;
    dict.set(N('P'), to);
    // the tag that spoke about it belonged to the replaced page
    dict.delete(N('StructParent'));
  }
  next.set(N('Annots'), ctx.obj([...items(arrayOf(ctx, next.get(N('Annots')))), ...kept]));
  old.delete(N('Annots'));
  return kept.length;
}
