/**
 * Page-tree surgery. Every edit computes the final ordered list of page
 * objects and the tree is rebuilt once, instead of calling pdf-lib's
 * remove/insert per page (which is quadratic and keeps stale intermediate
 * nodes). The rebuilt tree is balanced, so very large documents stay fast to
 * open in other readers.
 */

import { PDFDict, PDFDocument, PDFName, PDFNumber, PDFPageLeaf, PDFPageTree, PDFRef, type PDFContext } from 'pdf-lib';
import { makeError } from '../../shared/errors';
import { N } from './pdf-objects';

const FANOUT = 32;

interface PdfLibInternals {
  pageCount: number | undefined;
  pageCache: { invalidate(): void };
}

function invalidatePageCaches(doc: PDFDocument): void {
  const internals = doc as unknown as PdfLibInternals;
  internals.pageCount = undefined;
  internals.pageCache.invalidate();
}

function setParent(ctx: PDFContext, child: PDFRef, parent: PDFRef): void {
  const dict = ctx.lookup(child);
  if (dict instanceof PDFDict) dict.set(PDFName.of('Parent'), parent);
}

/** Replaces the document's page tree by a balanced tree over `leaves`, in order. */
export function rebuildPageTree(doc: PDFDocument, leaves: readonly PDFRef[]): void {
  const ctx = doc.context;
  const rootRef = doc.catalog.get(N('Pages'));
  if (!(rootRef instanceof PDFRef)) throw makeError('edit-refused-unsupported');
  const root = ctx.lookup(rootRef);
  if (!(root instanceof PDFDict)) throw makeError('edit-refused-unsupported');
  if (leaves.length === 0) throw makeError('edit-invalid-selection');

  let level: Array<{ ref: PDFRef; count: number }> = leaves.map((ref) => ({ ref, count: 1 }));
  while (level.length > FANOUT) {
    const next: Array<{ ref: PDFRef; count: number }> = [];
    for (let i = 0; i < level.length; i += FANOUT) {
      const group = level.slice(i, i + FANOUT);
      // A real PDFPageTree, not a bare dictionary: pdf-lib's page copier walks /Parent with PDFPageTree.ascend().
      const node = PDFPageTree.withContext(ctx);
      const nodeRef = ctx.nextRef();
      node.set(N('Type'), N('Pages'));
      node.set(N('Kids'), ctx.obj(group.map((g) => g.ref)));
      const count = group.reduce((sum, g) => sum + g.count, 0);
      node.set(N('Count'), PDFNumber.of(count));
      ctx.assign(nodeRef, node);
      for (const g of group) setParent(ctx, g.ref, nodeRef);
      next.push({ ref: nodeRef, count });
    }
    level = next;
  }
  for (const entry of level) setParent(ctx, entry.ref, rootRef);
  root.set(N('Kids'), ctx.obj(level.map((g) => g.ref)));
  root.set(N('Count'), PDFNumber.of(leaves.length));
  // Pages are self-contained (see materializeInheritedAttributes); stale inherited values on the root would only confuse.
  for (const key of ['Resources', 'MediaBox', 'CropBox', 'Rotate']) root.delete(N(key));
  invalidatePageCaches(doc);
}

/** A new, empty page object (not yet in the tree). */
export function createBlankLeaf(doc: PDFDocument, width: number, height: number, rotate: number): PDFRef {
  const ctx = doc.context;
  const leaf = PDFPageLeaf.withContextAndParent(ctx, ctx.nextRef());
  leaf.delete(N('Parent'));
  leaf.set(N('MediaBox'), ctx.obj([0, 0, width, height]));
  if (rotate % 360 !== 0) leaf.set(N('Rotate'), PDFNumber.of(((rotate % 360) + 360) % 360));
  return ctx.register(leaf);
}
