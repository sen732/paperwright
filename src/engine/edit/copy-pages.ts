/**
 * Copies pages between documents (insert, merge). pdf-lib's stock copyPages
 * cannot be used as is: a link or a /P back-reference that points at another
 * page makes it copy that page too, as a hidden orphan carrying all its
 * content. Here the page references are pre-mapped, destinations to pages that
 * are not copied are removed first, and form fields travel with their widgets.
 */

import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFObjectCopier,
  PDFRef,
  PDFString,
  type PDFContext,
  type PDFObject,
} from 'pdf-lib';
import { N, arrayOf, dictOf, isName, items, refKey, resolve, textOf } from './pdf-objects';
import { fixDestinations, materializeInheritedAttributes, namedDestinations, pruneFormFields, type RefSet } from './structure';
import { rebuildPageTree } from './page-tree';
import { copyOutline, explicitDestination, prepareOutlineForCopy } from './outlines';
import type { EditWarning } from './types';

interface CopierInternals {
  traversedObjects: Map<unknown, unknown>;
}

/**
 * Turns named destinations of link annotations into explicit ones: the names belong to the source document and
 * would mean something else (or nothing) in the destination.
 */
function inlineNamedDestinations(src: PDFDocument, named: ReadonlyMap<string, PDFObject>): void {
  const ctx = src.context;
  if (named.size === 0) return;
  const explicit = (dest: PDFObject | undefined): PDFObject | undefined => explicitDestination(ctx, named, dest);
  for (const page of src.getPages()) {
    for (const annot of items(arrayOf(ctx, page.node.get(N('Annots'))))) {
      const dict = dictOf(ctx, annot);
      if (!dict) continue;
      const direct = explicit(dict.get(N('Dest')));
      if (direct) dict.set(N('Dest'), direct);
      const action = dictOf(ctx, dict.get(N('A')));
      if (action && isName(ctx, action.get(N('S')), 'GoTo')) {
        const target = explicit(action.get(N('D')));
        if (target) action.set(N('D'), target);
      }
    }
  }
}

function topLevelField(ctx: PDFContext, ref: PDFRef): PDFRef {
  let current = ref;
  for (let depth = 0; depth < 64; depth++) {
    const dict = dictOf(ctx, current);
    const parent = dict?.get(N('Parent'));
    if (!(parent instanceof PDFRef)) break;
    current = parent;
  }
  return current;
}

function registerFields(dest: PDFDocument, copiedLeaves: PDFRef[], sourceForm: PDFDict | undefined, copier: PDFObjectCopier): void {
  const ctx = dest.context;
  const roots = new Map<string, PDFRef>();
  for (const leafRef of copiedLeaves) {
    const leaf = dictOf(ctx, leafRef);
    for (const annot of items(arrayOf(ctx, leaf?.get(N('Annots'))))) {
      const dict = dictOf(ctx, annot);
      if (annot instanceof PDFRef && dict && isName(ctx, dict.get(N('Subtype')), 'Widget')) {
        const top = topLevelField(ctx, annot);
        roots.set(refKey(top), top);
      }
    }
  }
  if (roots.size === 0) return;
  let form = dictOf(ctx, dest.catalog.get(N('AcroForm')));
  if (!form) {
    form = PDFDict.withContext(ctx);
    form.set(N('Fields'), PDFArray.withContext(ctx));
    dest.catalog.set(N('AcroForm'), ctx.register(form));
  }
  let fields = arrayOf(ctx, form.get(N('Fields')));
  if (!fields) {
    fields = PDFArray.withContext(ctx);
    form.set(N('Fields'), fields);
  }
  const taken = new Set<string>();
  for (const f of items(fields)) {
    const name = textOf(ctx, dictOf(ctx, f)?.get(N('T')));
    if (name !== undefined) taken.add(name);
  }
  const already = new Set(items(fields).map((f) => (f instanceof PDFRef ? refKey(f) : '')));
  for (const [key, ref] of roots) {
    if (already.has(key)) continue;
    const dict = dictOf(ctx, ref);
    const name = dict ? textOf(ctx, dict.get(N('T'))) : undefined;
    if (dict && name !== undefined && taken.has(name)) {
      // Same fully-qualified name in the destination would make the two fields share one value.
      let n = 2;
      while (taken.has(`${name}_${n}`)) n++;
      dict.set(N('T'), PDFHexString.fromText(`${name}_${n}`));
      taken.add(`${name}_${n}`);
    } else if (name !== undefined) {
      taken.add(name);
    }
    fields.push(ref);
  }
  if (sourceForm) {
    // Default appearance and the resources (fonts) it names, so copied fields still render and edit.
    if (form.get(N('DA')) === undefined && sourceForm.get(N('DA')) !== undefined) {
      form.set(N('DA'), copier.copy(sourceForm.get(N('DA')) as PDFObject));
    }
    if (form.get(N('DR')) === undefined && sourceForm.get(N('DR')) !== undefined) {
      form.set(N('DR'), copier.copy(sourceForm.get(N('DR')) as PDFObject));
    }
  }
}

/**
 * Copies the pages `indices` of `src` into `dest` and returns the references
 * of the new page objects (not yet attached to dest's page tree). `src` is
 * modified in memory and must not be used afterwards.
 */
export function copyPagesInto(
  dest: PDFDocument,
  src: PDFDocument,
  indices: readonly number[],
): { refs: PDFRef[]; warnings: EditWarning[] } {
  const warnings: EditWarning[] = [];
  materializeInheritedAttributes(src);
  const srcPages = src.getPages();
  const selected = indices.map((i) => srcPages[i]).filter((p): p is NonNullable<typeof p> => p !== undefined);
  const keep = new Set(selected.map((p) => refKey(p.ref)));
  const removed: RefSet = new Set(srcPages.map((p) => refKey(p.ref)).filter((k) => !keep.has(k)));

  // Names are resolved before anything is pruned: they belong to the source document.
  const named = namedDestinations(src);
  inlineNamedDestinations(src, named);
  const outline = prepareOutlineForCopy(src, named);
  if (outline.unsafe) src.catalog.delete(N('Outlines'));
  rebuildPageTree(src, selected.map((p) => p.ref));
  fixDestinations(src, removed);
  pruneFormFields(src);

  const copier = PDFObjectCopier.for(src.context, dest.context);
  const internals = copier as unknown as CopierInternals;
  const newRefs = selected.map((page) => {
    const ref = dest.context.nextRef();
    internals.traversedObjects.set(page.ref, ref);
    return ref;
  });
  selected.forEach((page, i) => {
    const copied = copier.copy(page.node);
    dest.context.assign(newRefs[i] as PDFRef, copied);
  });

  let hasWidgets = false;
  for (const ref of newRefs) {
    const leaf = dictOf(dest.context, ref);
    for (const annot of items(arrayOf(dest.context, leaf?.get(N('Annots'))))) {
      if (isName(dest.context, dictOf(dest.context, annot)?.get(N('Subtype')), 'Widget')) hasWidgets = true;
    }
  }
  if (hasWidgets) {
    registerFields(dest, newRefs, dictOf(src.context, src.catalog.get(N('AcroForm'))), copier);
  }
  if (outline.unsafe) {
    warnings.push({
      code: 'bookmarks-not-copied',
      message: `Bookmarks of the inserted document were not carried over because ${outline.unsafe}.`,
    });
  } else if (src.catalog.get(N('Outlines')) !== undefined) {
    copyOutline(dest, src, copier);
    if (outline.unresolved > 0) {
      warnings.push({
        code: 'bookmarks-destinations-dropped',
        message: `${outline.unresolved} bookmark${outline.unresolved === 1 ? '' : 's'} of the inserted document pointed at a named destination that does not exist and now ${outline.unresolved === 1 ? 'has' : 'have'} no target.`,
      });
    }
  }
  return { refs: newRefs, warnings };
}
