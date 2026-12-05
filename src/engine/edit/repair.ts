/**
 * Repairs references to pages that an edit removed. The page tree is rebuilt first; whatever else still
 * points at a removed page would drag that page (and everything it owns) back into the saved file as a
 * hidden orphan, or leave a dangling reference. Rather than listing a few places to fix, the sweeps here
 * visit every reachable dictionary, so structures the engine does not know by name are still covered:
 *
 *  - destinations (`/Dest`) and actions (`/A`, `/AA`, `/OpenAction`) anywhere, including `/Next` chains
 *  - article threads: beads on removed pages are unlinked from the circular list, the rest is kept
 *  - stale annotation back-references (`/P`, `/IRT`)
 *  - the logical structure (tag) tree: pruned to the surviving pages instead of being thrown away
 *
 * Anything that still references a removed page afterwards is caught by the output validator, which
 * refuses the edit and names the route to the reference. Nothing here is silent: what cannot be kept is
 * reported through warnings by the caller.
 */

import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFNull,
  PDFNumber,
  PDFRef,
  type PDFContext,
  type PDFObject,
} from 'pdf-lib';
import { N, arrayOf, currentPages, dictOf, isName, items, nameOf, numberOf, refKey, resolve, walkReachable } from './pdf-objects';

export type KeySet = ReadonlySet<string>;

const MAX_DEPTH = 64;

/** The /Dict for a reference key such as "12 0". */
function refFromKey(key: string): PDFRef | undefined {
  const m = /^(\d+) (\d+)$/.exec(key);
  return m ? PDFRef.of(Number(m[1]), Number(m[2])) : undefined;
}

// ---------------------------------------------------------------------------
// Actions and destinations anywhere in the document
// ---------------------------------------------------------------------------

export interface ActionRules {
  /** True when the destination (explicit array, named, or dictionary form) points at a removed page. */
  isDeadDestination(dest: PDFObject | undefined): boolean;
  /** Thread references that no longer exist (a Thread action to them must go). */
  deadThreads: KeySet;
}

function isDeadAction(ctx: PDFContext, action: PDFDict, rules: ActionRules): boolean {
  if (isName(ctx, action.get(N('S')), 'GoTo')) return rules.isDeadDestination(action.get(N('D')));
  if (isName(ctx, action.get(N('S')), 'Thread')) {
    const target = action.get(N('D'));
    return target instanceof PDFRef && rules.deadThreads.has(refKey(target));
  }
  return false;
}

/**
 * The action that should replace `value`: the same action when it is alive, its remaining chain when
 * it is dead (a dead step is skipped, later steps still run), or undefined when nothing is left.
 * Values that are not actions are returned untouched.
 */
export function repairAction(ctx: PDFContext, value: PDFObject | undefined, rules: ActionRules, depth = 0): PDFObject | undefined {
  const action = dictOf(ctx, value);
  if (!action || nameOf(ctx, action.get(N('S'))) === undefined || depth > MAX_DEPTH) return value;

  let keptNext: PDFObject | undefined;
  const next = action.get(N('Next'));
  if (next !== undefined) {
    const list = arrayOf(ctx, next);
    if (list) {
      const kept = items(list)
        .map((entry) => repairAction(ctx, entry, rules, depth + 1))
        .filter((entry): entry is PDFObject => entry !== undefined);
      if (kept.length === list.size() && kept.every((entry, i) => entry === list.get(i))) keptNext = next;
      else if (kept.length === 0) keptNext = undefined;
      else if (kept.length === 1) keptNext = kept[0];
      else keptNext = ctx.obj(kept);
    } else {
      keptNext = repairAction(ctx, next, rules, depth + 1);
    }
    if (keptNext === undefined) action.delete(N('Next'));
    else if (keptNext !== next) action.set(N('Next'), keptNext);
  }

  if (!isDeadAction(ctx, action, rules)) return value;
  const rest = arrayOf(ctx, keptNext);
  if (rest) {
    // A dead step in front of several remaining steps: the first becomes the head, the others follow it.
    const first = dictOf(ctx, rest.get(0));
    const others = items(rest).slice(1);
    if (first && first.get(N('Next')) === undefined && others.length > 0) {
      first.set(N('Next'), others.length === 1 ? (others[0] as PDFObject) : ctx.obj(others));
    }
    return rest.get(0);
  }
  return keptNext;
}

function replaceAction(ctx: PDFContext, holder: PDFDict, key: ReturnType<typeof N>, rules: ActionRules): void {
  const current = holder.get(key);
  if (current === undefined) return;
  const fixed = repairAction(ctx, current, rules);
  if (fixed === undefined) holder.delete(key);
  else if (fixed !== current) holder.set(key, fixed);
}

/**
 * Removes dead destinations and actions from every dictionary reachable from the catalog: annotations
 * (links, widgets, anything), pages (/AA), form fields, outline items, the catalog's /OpenAction and /AA.
 */
export function sweepActionsAndDestinations(doc: PDFDocument, rules: ActionRules): void {
  const ctx = doc.context;
  const holders: PDFDict[] = [];
  walkReachable(ctx, [ctx.trailerInfo.Root as PDFRef], (object) => {
    if (object instanceof PDFDict) holders.push(object);
  });
  for (const holder of holders) {
    if (holder.get(N('Dest')) !== undefined && rules.isDeadDestination(holder.get(N('Dest')))) holder.delete(N('Dest'));
    replaceAction(ctx, holder, N('A'), rules);
    const additional = dictOf(ctx, holder.get(N('AA')));
    if (additional) {
      for (const [key] of additional.entries()) replaceAction(ctx, additional, key, rules);
      if (additional.keys().length === 0) holder.delete(N('AA'));
    }
  }
  const open = resolve(ctx, doc.catalog.get(N('OpenAction')));
  if (open instanceof PDFArray) {
    if (rules.isDeadDestination(open)) doc.catalog.delete(N('OpenAction'));
  } else if (open instanceof PDFDict) {
    replaceAction(ctx, doc.catalog, N('OpenAction'), rules);
  }
}

// ---------------------------------------------------------------------------
// Article threads
// ---------------------------------------------------------------------------

/**
 * Article threads are chains of beads (rectangles on pages) linked in a circle. Beads on removed pages
 * are taken out of the circle and the remaining beads stay a thread; a thread with no bead left is
 * dropped. Returns the references of the dropped threads.
 */
export function repairThreads(doc: PDFDocument, removed: KeySet): Set<string> {
  const ctx = doc.context;
  const dropped = new Set<string>();
  const threads = arrayOf(ctx, doc.catalog.get(N('Threads')));
  if (!threads) return dropped;

  const kept = PDFArray.withContext(ctx);
  for (const entry of items(threads)) {
    const thread = dictOf(ctx, entry);
    if (!thread) {
      kept.push(entry);
      continue;
    }
    const beads: Array<{ ref: PDFObject; dict: PDFDict }> = [];
    const seen = new Set<PDFDict>();
    let current: PDFObject | undefined = thread.get(N('F'));
    while (current !== undefined && beads.length < 100_000) {
      const dict = dictOf(ctx, current);
      if (!dict || seen.has(dict)) break;
      seen.add(dict);
      beads.push({ ref: current, dict });
      current = dict.get(N('N'));
    }
    const alive = beads.filter((b) => {
      const page = b.dict.get(N('P'));
      return !(page instanceof PDFRef && removed.has(refKey(page)));
    });
    if (alive.length === beads.length) {
      kept.push(entry);
      continue;
    }
    if (alive.length === 0) {
      if (entry instanceof PDFRef) dropped.add(refKey(entry));
      continue;
    }
    alive.forEach((bead, i) => {
      bead.dict.set(N('N'), (alive[(i + 1) % alive.length] as { ref: PDFObject }).ref);
      bead.dict.set(N('V'), (alive[(i - 1 + alive.length) % alive.length] as { ref: PDFObject }).ref);
    });
    const first = alive[0] as { ref: PDFObject; dict: PDFDict };
    thread.set(N('F'), first.ref);
    if (entry instanceof PDFRef) first.dict.set(N('T'), entry);
    kept.push(entry);
  }
  if (kept.size() === 0) doc.catalog.delete(N('Threads'));
  else doc.catalog.set(N('Threads'), kept);
  return dropped;
}

// ---------------------------------------------------------------------------
// Annotation back-references
// ---------------------------------------------------------------------------

/**
 * Annotations on the remaining pages: a /P that names a removed page is pointed at the page that really
 * holds the annotation, and an /IRT ("in reply to") that names an annotation which is no longer on any
 * page is cleared, so the annotation becomes a standalone comment instead of dragging the old one back.
 */
export function repairAnnotationBackReferences(doc: PDFDocument, removed: KeySet): void {
  const ctx = doc.context;
  const live = new Set<string>();
  for (const page of currentPages(doc.context, doc.catalog)) {
    for (const annot of items(arrayOf(ctx, page.node.get(N('Annots'))))) {
      if (annot instanceof PDFRef) live.add(refKey(annot));
    }
  }
  for (const page of currentPages(doc.context, doc.catalog)) {
    for (const annot of items(arrayOf(ctx, page.node.get(N('Annots'))))) {
      const dict = dictOf(ctx, annot);
      if (!dict) continue;
      const p = dict.get(N('P'));
      if (p instanceof PDFRef && removed.has(refKey(p))) dict.set(N('P'), page.ref);
      const reply = dict.get(N('IRT'));
      if (reply instanceof PDFRef && !live.has(refKey(reply))) {
        dict.delete(N('IRT'));
        dict.delete(N('RT'));
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Logical structure (tags)
// ---------------------------------------------------------------------------

export interface TagRepair {
  /** 'none' when the document has no tags, 'kept' when the tree was pruned to the remaining pages, 'removed' when it had to be dropped. */
  state: 'none' | 'kept' | 'removed';
  /** Structure elements that no longer exist (outline /SE entries that name them must go). */
  prunedElements: Set<string>;
  /** Why the tree was removed, for the warning. */
  reason?: string;
}

class UnsupportedTags extends Error {}

/** Applies `decide` to every entry of a number tree; returns how many remain. Mirrors the name-tree pruning. */
function mapNumberTree(
  ctx: PDFContext,
  node: PDFDict,
  decide: (key: number, value: PDFObject) => 'drop' | PDFObject,
  seen: Set<PDFDict>,
): number {
  if (seen.has(node)) return 0;
  seen.add(node);
  let count = 0;
  const nums = arrayOf(ctx, node.get(N('Nums')));
  if (nums) {
    const kept = PDFArray.withContext(ctx);
    let lowest: number | undefined;
    let highest: number | undefined;
    for (let i = 0; i + 1 < nums.size(); i += 2) {
      const key = numberOf(ctx, nums.get(i));
      const value = nums.get(i + 1);
      if (key === undefined || value === undefined) continue;
      const outcome = decide(key, value);
      if (outcome === 'drop') continue;
      kept.push(PDFNumber.of(key));
      kept.push(outcome);
      lowest ??= key;
      highest = key;
      count++;
    }
    node.set(N('Nums'), kept);
    if (lowest !== undefined && highest !== undefined && node.get(N('Limits')) !== undefined) {
      node.set(N('Limits'), ctx.obj([lowest, highest]));
    }
  }
  const kids = arrayOf(ctx, node.get(N('Kids')));
  if (kids) {
    const keptKids = PDFArray.withContext(ctx);
    let lowest: PDFObject | undefined;
    let highest: PDFObject | undefined;
    for (const kid of items(kids)) {
      const kidDict = dictOf(ctx, kid);
      if (!kidDict) continue;
      const n = mapNumberTree(ctx, kidDict, decide, seen);
      if (n === 0) continue;
      count += n;
      keptKids.push(kid);
      const limits = arrayOf(ctx, kidDict.get(N('Limits')));
      if (limits && limits.size() >= 2) {
        lowest ??= limits.get(0);
        highest = limits.get(1);
      }
    }
    node.set(N('Kids'), keptKids);
    if (lowest !== undefined && highest !== undefined && node.get(N('Limits')) !== undefined) {
      node.set(N('Limits'), ctx.obj([lowest, highest]));
    }
  }
  return count;
}

const ANNOTATION_OBJECT_EXCLUDED = new Set(['Form', 'Image', 'PS']);

/**
 * Prunes the tag tree to the remaining pages. A structure element survives when it still has content
 * (marked content or an object) on a remaining page, or has no content references to begin with; one
 * whose every content reference was on a removed page is removed, and so on up the tree. Entries of the
 * parent tree and ID tree that refer to removed elements or pages go too. When the tree has a shape this
 * code does not understand, nothing is half-repaired: the whole tree is removed and the caller warns.
 */
export function repairStructureTree(doc: PDFDocument, removed: KeySet): TagRepair {
  const ctx = doc.context;
  const result: TagRepair = { state: 'none', prunedElements: new Set() };
  const rootRef = doc.catalog.get(N('StructTreeRoot'));
  const root = dictOf(ctx, rootRef);
  if (!root) {
    if (rootRef !== undefined) doc.catalog.delete(N('StructTreeRoot'));
    return result;
  }

  const live = new Set<string>();
  for (const page of currentPages(doc.context, doc.catalog)) {
    for (const annot of items(arrayOf(ctx, page.node.get(N('Annots'))))) if (annot instanceof PDFRef) live.add(refKey(annot));
  }
  const isRemovedPage = (v: PDFObject | undefined): boolean => v instanceof PDFRef && removed.has(refKey(v));

  // StructParents keys of the removed pages and of the annotations on them (their parent-tree entries go).
  const deadKeys = new Set<number>();
  for (const key of removed) {
    const ref = refFromKey(key);
    const page = ref && dictOf(ctx, ref);
    if (!page) continue;
    const own = numberOf(ctx, page.get(N('StructParents')));
    if (own !== undefined) deadKeys.add(own);
    for (const annot of items(arrayOf(ctx, page.get(N('Annots'))))) {
      const sp = numberOf(ctx, dictOf(ctx, annot)?.get(N('StructParent')));
      if (sp !== undefined) deadKeys.add(sp);
    }
  }

  const keptElements: PDFDict[] = [];
  const visiting = new Set<PDFDict>();
  const finished = new Set<PDFDict>();

  /** True when the element stays. */
  const prune = (elemRef: PDFObject, elem: PDFDict, depth: number): boolean => {
    if (depth > 2000) throw new UnsupportedTags('the structure tree is nested too deeply');
    if (finished.has(elem)) return !(elemRef instanceof PDFRef && result.prunedElements.has(refKey(elemRef)));
    if (visiting.has(elem)) return true;
    visiting.add(elem);

    const pg = elem.get(N('Pg'));
    const k = elem.get(N('K'));
    const kidList = arrayOf(ctx, k);
    const kids: PDFObject[] = kidList ? items(kidList) : k === undefined ? [] : [k];
    const kept: PDFObject[] = [];
    for (const kid of kids) {
      const value = resolve(ctx, kid);
      if (value instanceof PDFNumber) {
        if (!isRemovedPage(pg)) kept.push(kid);
        continue;
      }
      const dict = dictOf(ctx, kid);
      if (!dict) {
        kept.push(kid);
        continue;
      }
      if (isName(ctx, dict.get(N('Type')), 'MCR')) {
        if (!isRemovedPage(dict.get(N('Pg')) ?? pg)) kept.push(kid);
      } else if (isName(ctx, dict.get(N('Type')), 'OBJR')) {
        const target = dict.get(N('Obj'));
        const targetDict = target instanceof PDFRef ? ctx.lookup(target) : undefined;
        const annotationLike =
          targetDict instanceof PDFDict && nameOf(ctx, targetDict.get(N('Subtype'))) !== undefined && !ANNOTATION_OBJECT_EXCLUDED.has(nameOf(ctx, targetDict.get(N('Subtype')))?.decodeText() ?? '');
        const gone = isRemovedPage(dict.get(N('Pg')) ?? pg) || (annotationLike && target instanceof PDFRef && !live.has(refKey(target)));
        if (!gone) kept.push(kid);
      } else if (dict.get(N('S')) !== undefined || kid instanceof PDFRef) {
        if (prune(kid, dict, depth + 1)) kept.push(kid);
      } else {
        kept.push(kid);
      }
    }
    visiting.delete(elem);
    finished.add(elem);

    const hadContent = kids.length > 0;
    if (hadContent && kept.length === 0) {
      if (elemRef instanceof PDFRef) result.prunedElements.add(refKey(elemRef));
      return false;
    }
    if (kept.length !== kids.length) {
      if (kept.length === 0) elem.delete(N('K'));
      else elem.set(N('K'), kidList || kept.length > 1 ? ctx.obj(kept) : (kept[0] as PDFObject));
    }
    if (isRemovedPage(pg)) elem.delete(N('Pg')); // every use of it was dropped above
    keptElements.push(elem);
    return true;
  };

  try {
    const rootKids = arrayOf(ctx, root.get(N('K')));
    const rootList: PDFObject[] = rootKids ? items(rootKids) : root.get(N('K')) === undefined ? [] : [root.get(N('K')) as PDFObject];
    const keptRoot: PDFObject[] = [];
    for (const kid of rootList) {
      const dict = dictOf(ctx, kid);
      if (!dict) continue;
      if (prune(kid, dict, 1)) keptRoot.push(kid);
    }
    if (rootList.length > 0 && keptRoot.length === 0) {
      doc.catalog.delete(N('StructTreeRoot'));
      doc.catalog.delete(N('MarkInfo'));
      result.state = 'removed';
      result.reason = 'none of the remaining pages has tagged content';
      return result;
    }
    if (keptRoot.length !== rootList.length) {
      if (keptRoot.length === 0) root.delete(N('K'));
      else root.set(N('K'), rootKids || keptRoot.length > 1 ? ctx.obj(keptRoot) : (keptRoot[0] as PDFObject));
    }

    // Elements that refer to others (/Ref) must not name one that was removed.
    for (const elem of keptElements) {
      const refs = arrayOf(ctx, elem.get(N('Ref')));
      if (!refs) continue;
      const keep = items(refs).filter((r) => !(r instanceof PDFRef && result.prunedElements.has(refKey(r))));
      if (keep.length !== refs.size()) {
        if (keep.length === 0) elem.delete(N('Ref'));
        else elem.set(N('Ref'), ctx.obj(keep));
      }
    }

    const parentTree = dictOf(ctx, root.get(N('ParentTree')));
    if (parentTree) {
      mapNumberTree(
        ctx,
        parentTree,
        (key, value) => {
          if (deadKeys.has(key)) return 'drop';
          const single = resolve(ctx, value);
          if (value instanceof PDFRef && result.prunedElements.has(refKey(value)) && !(single instanceof PDFArray)) return 'drop';
          const list = arrayOf(ctx, value);
          if (list && items(list).some((e) => e instanceof PDFRef && result.prunedElements.has(refKey(e)))) {
            const fixed = PDFArray.withContext(ctx);
            for (const e of items(list)) fixed.push(e instanceof PDFRef && result.prunedElements.has(refKey(e)) ? PDFNull : e);
            return fixed;
          }
          return value;
        },
        new Set(),
      );
    }
    const idTree = dictOf(ctx, root.get(N('IDTree')));
    if (idTree && result.prunedElements.size > 0) {
      pruneIdTree(ctx, idTree, result.prunedElements, new Set());
    }
  } catch (error) {
    if (!(error instanceof UnsupportedTags)) throw error;
    doc.catalog.delete(N('StructTreeRoot'));
    doc.catalog.delete(N('MarkInfo'));
    result.state = 'removed';
    result.reason = error.message;
    return result;
  }
  result.state = 'kept';
  return result;
}

function pruneIdTree(ctx: PDFContext, node: PDFDict, pruned: ReadonlySet<string>, seen: Set<PDFDict>): void {
  if (seen.has(node)) return;
  seen.add(node);
  const names = arrayOf(ctx, node.get(N('Names')));
  if (names) {
    const kept = PDFArray.withContext(ctx);
    for (let i = 0; i + 1 < names.size(); i += 2) {
      const value = names.get(i + 1);
      if (value instanceof PDFRef && pruned.has(refKey(value))) continue;
      kept.push(names.get(i) as PDFObject);
      kept.push(value as PDFObject);
    }
    node.set(N('Names'), kept);
  }
  for (const kid of items(arrayOf(ctx, node.get(N('Kids'))))) {
    const dict = dictOf(ctx, kid);
    if (dict) pruneIdTree(ctx, dict, pruned, seen);
  }
}

/**
 * Outline items may name a structure element (/SE). After tags were pruned or removed, an /SE that names
 * a removed element would keep it (and its page) alive, so it is cleared.
 */
export function clearDeadStructureLinks(doc: PDFDocument, tags: TagRepair): void {
  if (tags.state === 'none') return;
  const ctx = doc.context;
  const seen = new Set<PDFDict>();
  const stack: PDFObject[] = [];
  const outlines = doc.catalog.get(N('Outlines'));
  if (outlines !== undefined) stack.push(outlines);
  while (stack.length > 0) {
    const dict = dictOf(ctx, stack.pop());
    if (!dict || seen.has(dict)) continue;
    seen.add(dict);
    const se = dict.get(N('SE'));
    if (se !== undefined && (tags.state === 'removed' || (se instanceof PDFRef && tags.prunedElements.has(refKey(se))))) dict.delete(N('SE'));
    for (const key of ['First', 'Next']) {
      const follow = dict.get(N(key));
      if (follow !== undefined) stack.push(follow);
    }
  }
}
