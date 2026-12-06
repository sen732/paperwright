/**
 * Bookmarks (the outline tree): reading it for display and rewriting it from an edited tree.
 *
 * The edited tree is described relative to the one in the file. A bookmark that already exists is named by its `id`
 * and keeps its own dictionary (its action, colour, style flags and anything else it carries); only what the person
 * changed — title, destination, place in the tree, open or closed — is rewritten. New bookmarks get new dictionaries.
 * Links (/First /Last /Next /Prev /Parent) and counts are rebuilt from the tree, so they cannot disagree with it.
 */

import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFRef, type PDFObject } from 'pdf-lib';
import { PaperwrightError } from '../../shared/errors';
import { N, dictOf, isName, refKey, resolve, textOf } from './pdf-objects';
import { explicitDestination } from './outlines';
import { childrenOf, namedDestinations, pageRefKeys, recomputeOutlineCounts } from './structure';
import type { BookmarkInput } from './types';

const MAX_DEPTH = 100;
const MAX_ITEMS = 100_000;

export interface BookmarkNode {
  /** Identifies the bookmark in the file this was read from. */
  id: string;
  title: string;
  /** 0-based page it opens, or null when it opens something else (or nothing). */
  page: number | null;
  open: boolean;
  children: BookmarkNode[];
}

export interface BookmarkTree {
  nodes: BookmarkNode[];
  total: number;
  /** Why the tree cannot be edited here, or null. */
  unsafe: string | null;
}

const refuse = (detail: string): PaperwrightError => new PaperwrightError('edit-invalid-selection', `The bookmarks cannot be changed: ${detail}.`);

function destinationPage(doc: PDFDocument, named: ReadonlyMap<string, PDFObject>, pageIndex: ReadonlyMap<string, number>, item: PDFDict): number | null {
  const ctx = doc.context;
  let dest: PDFObject | undefined = item.get(N('Dest'));
  if (dest === undefined) {
    const action = dictOf(ctx, item.get(N('A')));
    if (action && isName(ctx, action.get(N('S')), 'GoTo')) dest = action.get(N('D'));
  }
  if (dest === undefined) return null;
  const array = resolve(ctx, dest) instanceof PDFArray ? (resolve(ctx, dest) as PDFArray) : explicitDestination(ctx, named, dest);
  const first = array?.get(0);
  if (first instanceof PDFRef) return pageIndex.get(refKey(first)) ?? null;
  return null;
}

export function readBookmarks(doc: PDFDocument): BookmarkTree {
  const ctx = doc.context;
  const result: BookmarkTree = { nodes: [], total: 0, unsafe: null };
  const root = dictOf(ctx, doc.catalog.get(N('Outlines')));
  if (!root) return result;
  const named = namedDestinations(doc);
  const pageIndex = new Map(pageRefKeys(doc).map((key, i) => [key, i] as const));
  const seen = new Set<PDFDict>([root]);

  const visit = (parent: PDFDict, depth: number): BookmarkNode[] => {
    const out: BookmarkNode[] = [];
    if (result.unsafe) return out;
    if (depth > MAX_DEPTH) {
      result.unsafe = `they are nested more than ${MAX_DEPTH} levels deep`;
      return out;
    }
    for (const child of childrenOf(ctx, parent)) {
      if (!(child.ref instanceof PDFRef)) {
        result.unsafe = 'one of them is stored in a way that cannot be changed safely';
        return out;
      }
      if (seen.has(child.dict)) {
        result.unsafe = 'they loop back on themselves';
        return out;
      }
      seen.add(child.dict);
      if (++result.total > MAX_ITEMS) {
        result.unsafe = `there are more than ${MAX_ITEMS}`;
        return out;
      }
      const count = resolve(ctx, child.dict.get(N('Count')));
      out.push({
        id: refKey(child.ref),
        title: textOf(ctx, child.dict.get(N('Title'))) ?? '',
        page: destinationPage(doc, named, pageIndex, child.dict),
        open: count instanceof PDFNumber ? count.asNumber() > 0 : false,
        children: visit(child.dict, depth + 1),
      });
    }
    return out;
  };
  result.nodes = visit(root, 1);
  return result;
}

/** Replaces the outline with `tree`. See the module comment for how existing bookmarks are kept. */
export function writeBookmarks(doc: PDFDocument, tree: readonly BookmarkInput[]): void {
  const ctx = doc.context;
  const current = readBookmarks(doc);
  if (current.unsafe) throw refuse(current.unsafe);
  const pageRefs = doc.getPages().map((p) => p.ref);

  // Existing items by id.
  const existing = new Map<string, PDFDict>();
  const existingRefs = new Map<string, PDFRef>();
  const collect = (parent: PDFDict): void => {
    for (const child of childrenOf(ctx, parent)) {
      if (child.ref instanceof PDFRef) {
        existing.set(refKey(child.ref), child.dict);
        existingRefs.set(refKey(child.ref), child.ref);
      }
      collect(child.dict);
    }
  };
  let root = dictOf(ctx, doc.catalog.get(N('Outlines')));
  if (root) collect(root);

  // Check everything before changing anything.
  const used = new Set<string>();
  let total = 0;
  const check = (nodes: readonly BookmarkInput[], depth: number): void => {
    if (depth > MAX_DEPTH) throw refuse(`they would be nested more than ${MAX_DEPTH} levels deep`);
    for (const node of nodes) {
      if (++total > MAX_ITEMS) throw refuse(`there would be more than ${MAX_ITEMS}`);
      if (typeof node.title !== 'string' || node.title.trim().length === 0) throw refuse('a bookmark needs a name');
      if (node.title.length > 2000) throw refuse('a bookmark name is longer than 2000 characters');
      if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(node.title)) throw refuse('a bookmark name has a control character');
      if (node.id !== undefined) {
        if (!existing.has(node.id)) throw refuse('a bookmark in the edit is not in the document any more');
        if (used.has(node.id)) throw refuse('the same bookmark appears twice');
        used.add(node.id);
      } else if (node.page === undefined) {
        throw refuse('a new bookmark needs a page');
      }
      if (node.page !== undefined && (!Number.isInteger(node.page) || node.page < 0 || node.page >= pageRefs.length)) throw refuse('a bookmark points at a page that does not exist');
      if (typeof node.open !== 'boolean') throw refuse('a bookmark is missing whether it is open');
      check(node.children, depth + 1);
    }
  };
  check(tree, 1);

  if (tree.length === 0) {
    doc.catalog.delete(N('Outlines'));
    return;
  }
  if (!root) {
    root = ctx.obj({ Type: 'Outlines' });
    doc.catalog.set(N('Outlines'), ctx.register(root));
  }
  const rootRef = doc.catalog.get(N('Outlines')) as PDFObject;

  const build = (nodes: readonly BookmarkInput[], parentDict: PDFDict, parentRef: PDFObject): void => {
    const made: Array<{ ref: PDFObject; dict: PDFDict; input: BookmarkInput }> = [];
    for (const input of nodes) {
      let dict = input.id === undefined ? undefined : existing.get(input.id);
      let ref: PDFObject;
      if (dict) {
        ref = existingRefs.get(input.id!) as PDFRef;
      } else {
        dict = PDFDict.withContext(ctx);
        ref = ctx.register(dict);
      }
      const oldTitle = textOf(ctx, dict.get(N('Title')));
      if (oldTitle !== input.title) dict.set(N('Title'), PDFHexString.fromText(input.title));
      if (input.page !== undefined) {
        dict.set(N('Dest'), ctx.obj([pageRefs[input.page] as PDFRef, N('XYZ'), ctx.obj(null), ctx.obj(null), ctx.obj(null)]));
        dict.delete(N('A'));
      }
      for (const key of ['First', 'Last', 'Next', 'Prev']) dict.delete(N(key));
      dict.set(N('Parent'), parentRef);
      made.push({ ref, dict, input });
    }
    made.forEach((m, i) => {
      if (i > 0) m.dict.set(N('Prev'), made[i - 1]!.ref);
      if (i < made.length - 1) m.dict.set(N('Next'), made[i + 1]!.ref);
    });
    const first = made[0];
    const last = made[made.length - 1];
    if (first && last) {
      parentDict.set(N('First'), first.ref);
      parentDict.set(N('Last'), last.ref);
    }
    for (const m of made) {
      if (m.input.children.length > 0) {
        m.dict.set(N('Count'), PDFNumber.of(m.input.open ? 1 : -1));
        build(m.input.children, m.dict, m.ref);
      } else {
        m.dict.delete(N('Count'));
      }
    }
  };
  for (const key of ['First', 'Last', 'Count']) root.delete(N(key));
  build(tree, root, rootRef);
  recomputeOutlineCounts(ctx, root);
}

