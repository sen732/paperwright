/**
 * Bookmarks (the outline tree) when pages are copied from one document into another (insert, merge).
 *
 * The source outline is first made safe to copy: named destinations are turned into explicit ones (the names belong to
 * the source document), links into the source's tag tree are dropped, and the tree is checked for cycles and absurd
 * size. Destinations that point at pages that are not copied are removed by the shared page-removal repair, which keeps
 * a heading whose children survive. The pdf-lib object copier then copies the tree: its page references are pre-mapped to
 * the new pages, so each bookmark opens the right page in the destination. Finally the copied top-level items are
 * appended after the destination's own bookmarks, which are left exactly as they were.
 */

import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFObjectCopier, PDFRef, PDFString, type PDFContext, type PDFObject } from 'pdf-lib';
import { N, dictOf, isName, resolve, textOf } from './pdf-objects';
import { childrenOf, recomputeOutlineCounts } from './structure';

const MAX_DEPTH = 100;
const MAX_ITEMS = 100_000;

/** Resolves a named destination to its explicit array (or undefined when the name is unknown). */
export function explicitDestination(ctx: PDFContext, named: ReadonlyMap<string, PDFObject>, dest: PDFObject | undefined): PDFArray | undefined {
  const r = resolve(ctx, dest);
  let key: string | undefined;
  if (r instanceof PDFName) key = r.decodeText();
  else if (r instanceof PDFString || r instanceof PDFHexString) key = textOf(ctx, r);
  if (key === undefined) return undefined;
  const target = resolve(ctx, named.get(key));
  if (target instanceof PDFDict) {
    const inner = resolve(ctx, target.get(N('D')));
    return inner instanceof PDFArray ? inner : undefined;
  }
  return target instanceof PDFArray ? target : undefined;
}

const isNamed = (ctx: PDFContext, dest: PDFObject | undefined): boolean => {
  const r = resolve(ctx, dest);
  return r instanceof PDFName || r instanceof PDFString || r instanceof PDFHexString;
};

export interface OutlineScan {
  items: number;
  /** Why the tree must not be copied, or null. */
  unsafe: string | null;
  /** Bookmarks whose named destination could not be resolved (their destination was dropped). */
  unresolved: number;
}

/**
 * Walks the outline of `doc`, resolving named destinations and removing links into the tag tree. Returns the scan; when
 * `unsafe` is set the tree was not modified beyond what had been visited and must not be used.
 */
export function prepareOutlineForCopy(doc: PDFDocument, named: ReadonlyMap<string, PDFObject>): OutlineScan {
  const ctx = doc.context;
  const scan: OutlineScan = { items: 0, unsafe: null, unresolved: 0 };
  const root = dictOf(ctx, doc.catalog.get(N('Outlines')));
  if (!root) return scan;
  const seen = new Set<PDFDict>([root]);
  const visit = (parent: PDFDict, depth: number): void => {
    if (scan.unsafe) return;
    if (depth > MAX_DEPTH) {
      scan.unsafe = `its bookmarks are nested more than ${MAX_DEPTH} levels deep`;
      return;
    }
    for (const { dict } of childrenOf(ctx, parent)) {
      if (seen.has(dict)) {
        scan.unsafe = 'its bookmark tree refers back to itself';
        return;
      }
      seen.add(dict);
      if (++scan.items > MAX_ITEMS) {
        scan.unsafe = `it has more than ${MAX_ITEMS} bookmarks`;
        return;
      }
      dict.delete(N('SE')); // the tag tree is not copied
      if (dict.get(N('Dest')) !== undefined && isNamed(ctx, dict.get(N('Dest')))) {
        const explicit = explicitDestination(ctx, named, dict.get(N('Dest')));
        if (explicit) dict.set(N('Dest'), explicit);
        else {
          dict.delete(N('Dest'));
          scan.unresolved++;
        }
      }
      const action = dictOf(ctx, dict.get(N('A')));
      if (action && isName(ctx, action.get(N('S')), 'GoTo') && isNamed(ctx, action.get(N('D')))) {
        const explicit = explicitDestination(ctx, named, action.get(N('D')));
        if (explicit) action.set(N('D'), explicit);
        else {
          dict.delete(N('A'));
          scan.unresolved++;
        }
      }
      visit(dict, depth + 1);
      if (scan.unsafe) return;
    }
  };
  visit(root, 1);
  return scan;
}

export interface OutlineCopy {
  copiedItems: number;
}

/**
 * Copies the (already prepared and pruned) outline of `src` into `dest` with `copier`, whose traversed map already
 * sends the copied pages to their new references. The copied top-level bookmarks follow `dest`'s existing ones.
 * Returns the number of top-level items added.
 */
export function copyOutline(dest: PDFDocument, src: PDFDocument, copier: PDFObjectCopier): number {
  const srcRoot = dictOf(src.context, src.catalog.get(N('Outlines')));
  if (!srcRoot || childrenOf(src.context, srcRoot).length === 0) return 0;
  const raw = src.catalog.get(N('Outlines')) as PDFObject;
  const copied = copier.copy(raw);
  const dctx = dest.context;
  const copiedRoot = dictOf(dctx, copied);
  if (!copiedRoot) return 0;
  const incoming = childrenOf(dctx, copiedRoot);
  if (incoming.length === 0) return 0;

  const destRootRaw = dest.catalog.get(N('Outlines'));
  const destRoot = dictOf(dctx, destRootRaw);
  if (!destRoot || !(destRootRaw instanceof PDFRef || destRootRaw instanceof PDFDict)) {
    copiedRoot.set(N('Type'), N('Outlines'));
    dest.catalog.set(N('Outlines'), copied);
    recomputeOutlineCounts(dctx, copiedRoot);
    return incoming.length;
  }

  const destRootRef: PDFObject = destRootRaw instanceof PDFRef ? destRootRaw : dctx.register(destRoot);
  if (!(destRootRaw instanceof PDFRef)) dest.catalog.set(N('Outlines'), destRootRef);
  const existing = childrenOf(dctx, destRoot);
  const lastExisting = existing[existing.length - 1];
  for (const item of incoming) item.dict.set(N('Parent'), destRootRef);
  const firstIn = incoming[0] as { ref: PDFObject; dict: PDFDict };
  const lastIn = incoming[incoming.length - 1] as { ref: PDFObject; dict: PDFDict };
  firstIn.dict.delete(N('Prev'));
  lastIn.dict.delete(N('Next'));
  if (lastExisting) {
    lastExisting.dict.set(N('Next'), firstIn.ref);
    firstIn.dict.set(N('Prev'), lastExisting.ref);
  } else {
    destRoot.set(N('First'), firstIn.ref);
  }
  destRoot.set(N('Last'), lastIn.ref);
  if (destRoot.get(N('Type')) === undefined) destRoot.set(N('Type'), N('Outlines'));
  recomputeOutlineCounts(dctx, destRoot);
  return incoming.length;
}
