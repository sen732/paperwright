/**
 * Keeps document-level structure consistent when the set or order of pages
 * changes: links, bookmarks, named destinations, form fields, page labels,
 * tags, and unreachable objects. Without this, deleting or extracting pages
 * leaves destinations that silently drag deleted pages (and everything they
 * reference) back into the saved file, or dangling references that readers
 * handle inconsistently.
 *
 * Every function tolerates malformed input and cyclic structures.
 */

import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFRef,
  PDFStream,
  PDFString,
  type PDFContext,
  type PDFObject,
} from 'pdf-lib';
import {
  N,
  arrayOf,
  dictOf,
  isName,
  items,
  nameOf,
  numberOf,
  refKey,
  resolve,
  textOf,
  walkReachable,
  currentPages,
} from './pdf-objects';
import { repairAction, repairAnnotationBackReferences, repairThreads, sweepActionsAndDestinations, type ActionRules } from './repair';

export type RefSet = Set<string>;

/** Page attributes that PDF lets a page inherit from its ancestors. */
const INHERITABLE = ['Resources', 'MediaBox', 'CropBox', 'Rotate'] as const;

/**
 * Copies inherited attributes onto each page leaf so that pages are
 * self-contained and survive being moved, copied and re-parented.
 */
export function materializeInheritedAttributes(doc: PDFDocument): void {
  for (const page of doc.getPages()) {
    const leaf = page.node;
    for (const name of INHERITABLE) {
      const key = N(name);
      if (leaf.get(key) === undefined) {
        const inherited = leaf.getInheritableAttribute(key);
        if (inherited !== undefined) leaf.set(key, inherited);
      }
    }
    if (leaf.get(N('Resources')) === undefined) leaf.set(N('Resources'), doc.context.obj({}));
  }
}

export function pageRefKeys(doc: PDFDocument): string[] {
  return doc.getPages().map((p) => refKey(p.ref));
}

// ---------------------------------------------------------------------------
// Destinations
// ---------------------------------------------------------------------------

function collectNameTree(ctx: PDFContext, node: PDFDict | undefined, out: Map<string, PDFObject>, seen: Set<PDFDict>): void {
  if (!node || seen.has(node)) return;
  seen.add(node);
  const names = arrayOf(ctx, node.get(N('Names')));
  if (names) {
    for (let i = 0; i + 1 < names.size(); i += 2) {
      const key = textOf(ctx, names.get(i));
      const value = names.get(i + 1);
      if (key !== undefined && value !== undefined) out.set(key, value);
    }
  }
  for (const kid of items(arrayOf(ctx, node.get(N('Kids'))))) collectNameTree(ctx, dictOf(ctx, kid), out, seen);
}

/** All named destinations: the legacy /Dests dictionary and the /Names /Dests name tree. */
export function namedDestinations(doc: PDFDocument): Map<string, PDFObject> {
  const ctx = doc.context;
  const out = new Map<string, PDFObject>();
  const legacy = dictOf(ctx, doc.catalog.get(N('Dests')));
  if (legacy) {
    for (const [key, value] of legacy.entries()) out.set(key.decodeText(), value);
  }
  const names = dictOf(ctx, doc.catalog.get(N('Names')));
  collectNameTree(ctx, dictOf(ctx, names?.get(N('Dests'))), out, new Set());
  return out;
}

/** The page a destination points at, following named destinations. */
function destinationPage(ctx: PDFContext, dest: PDFObject | undefined, named: Map<string, PDFObject>, depth = 0): PDFRef | undefined {
  if (depth > 4) return undefined;
  const r = resolve(ctx, dest);
  if (r instanceof PDFArray) {
    const first = r.get(0);
    return first instanceof PDFRef ? first : undefined;
  }
  if (r instanceof PDFDict) return destinationPage(ctx, r.get(N('D')), named, depth + 1);
  if (r instanceof PDFName) {
    const target = named.get(r.decodeText());
    return target === undefined ? undefined : destinationPage(ctx, target, named, depth + 1);
  }
  if (r instanceof PDFString || r instanceof PDFHexString) {
    const text = textOf(ctx, r);
    const target = text === undefined ? undefined : named.get(text);
    return target === undefined ? undefined : destinationPage(ctx, target, named, depth + 1);
  }
  return undefined;
}

export class DestinationChecker {
  constructor(
    private readonly ctx: PDFContext,
    private readonly named: Map<string, PDFObject>,
    private readonly removed: RefSet,
  ) {}

  isDead(dest: PDFObject | undefined): boolean {
    const page = destinationPage(this.ctx, dest, this.named);
    return page !== undefined && this.removed.has(refKey(page));
  }

  /**
   * True when `holder` had a /Dest or an action that pointed at a removed page. A dead action is replaced
   * by whatever remains of its /Next chain.
   */
  clearDeadDestinations(holder: PDFDict, rules: ActionRules): boolean {
    let changed = false;
    if (holder.get(N('Dest')) !== undefined && this.isDead(holder.get(N('Dest')))) {
      holder.delete(N('Dest'));
      changed = true;
    }
    const action = holder.get(N('A'));
    if (action !== undefined) {
      const fixed = repairAction(this.ctx, action, rules);
      if (fixed !== action) {
        if (fixed === undefined) holder.delete(N('A'));
        else holder.set(N('A'), fixed);
        changed = true;
      }
    }
    return changed;
  }
}

function pruneNameTree(ctx: PDFContext, node: PDFDict, isDead: (value: PDFObject | undefined) => boolean, seen: Set<PDFDict>): number {
  if (seen.has(node)) return 0;
  seen.add(node);
  let count = 0;
  const names = arrayOf(ctx, node.get(N('Names')));
  if (names) {
    const kept = PDFArray.withContext(ctx);
    let first: PDFObject | undefined;
    let last: PDFObject | undefined;
    for (let i = 0; i + 1 < names.size(); i += 2) {
      const key = names.get(i);
      const value = names.get(i + 1);
      if (key === undefined || value === undefined || isDead(value)) continue;
      kept.push(key);
      kept.push(value);
      first ??= key;
      last = key;
      count++;
    }
    node.set(N('Names'), kept);
    if (first !== undefined && last !== undefined && node.get(N('Limits')) !== undefined) {
      const limits = PDFArray.withContext(ctx);
      limits.push(first);
      limits.push(last);
      node.set(N('Limits'), limits);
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
      const n = pruneNameTree(ctx, kidDict, isDead, seen);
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
      const limits = PDFArray.withContext(ctx);
      limits.push(lowest);
      limits.push(highest);
      node.set(N('Limits'), limits);
    }
  }
  return count;
}

/**
 * Everything that pointed at a removed page: links and actions anywhere in the document (including action
 * chains and additional actions), bookmarks, named destinations (/Dests, /Names/Dests, /Names/Pages),
 * article threads, and stale annotation back-references. See repair.ts for the sweeps.
 */
export function fixDestinations(doc: PDFDocument, removed: RefSet): void {
  if (removed.size === 0) return;
  const ctx = doc.context;
  const named = namedDestinations(doc);
  const checker = new DestinationChecker(ctx, named, removed);
  const deadThreads = repairThreads(doc, removed);
  const rules: ActionRules = { isDeadDestination: (dest) => checker.isDead(dest), deadThreads };

  // Bookmarks first: they decide whether an item whose target is gone is dropped or kept as a heading.
  fixOutlines(doc, checker, rules);
  // Then every other link, action and destination, wherever it lives.
  sweepActionsAndDestinations(doc, rules);
  repairAnnotationBackReferences(doc, removed);

  // Named destinations (done last: the checker above needs the old table).
  const legacy = dictOf(ctx, doc.catalog.get(N('Dests')));
  if (legacy) {
    for (const [key, value] of legacy.entries()) {
      if (checker.isDead(value)) legacy.delete(key);
    }
  }
  const names = dictOf(ctx, doc.catalog.get(N('Names')));
  const tree = dictOf(ctx, names?.get(N('Dests')));
  if (names && tree) {
    const remaining = pruneNameTree(ctx, tree, (value) => checker.isDead(value), new Set());
    if (remaining === 0) names.delete(N('Dests'));
  }
  // /Names/Pages maps names to pages of this document.
  const pageNames = dictOf(ctx, names?.get(N('Pages')));
  if (names && pageNames) {
    const remaining = pruneNameTree(ctx, pageNames, (value) => value instanceof PDFRef && removed.has(refKey(value)), new Set());
    if (remaining === 0) names.delete(N('Pages'));
  }
}

// ---------------------------------------------------------------------------
// Bookmarks (outlines)
// ---------------------------------------------------------------------------

export function childrenOf(ctx: PDFContext, parent: PDFDict): Array<{ ref: PDFObject; dict: PDFDict }> {
  const out: Array<{ ref: PDFObject; dict: PDFDict }> = [];
  const seen = new Set<PDFDict>();
  let current: PDFObject | undefined = parent.get(N('First'));
  while (current !== undefined && out.length < 100_000) {
    const dict = dictOf(ctx, current);
    if (!dict || seen.has(dict)) break;
    seen.add(dict);
    out.push({ ref: current, dict });
    current = dict.get(N('Next'));
  }
  return out;
}

/**
 * Recomputes /Count of the outline root and every item from the tree as it stands: the number of visible
 * descendants, positive for an open item and negative for a closed one (items without children have none).
 */
export function recomputeOutlineCounts(ctx: PDFContext, root: PDFDict): void {
  const visibleCount = (item: PDFDict): number => {
    let total = 0;
    for (const child of childrenOf(ctx, item)) {
      total += 1;
      if ((numberOf(ctx, child.dict.get(N('Count'))) ?? 0) > 0) total += visibleCount(child.dict);
    }
    return total;
  };
  // Children before parents.
  const fixCounts = (item: PDFDict, isRoot: boolean): void => {
    const children = childrenOf(ctx, item);
    for (const child of children) fixCounts(child.dict, false);
    if (children.length === 0) {
      item.delete(N('Count'));
      return;
    }
    const original = numberOf(ctx, item.get(N('Count'))) ?? 0;
    const count = visibleCount(item);
    item.set(N('Count'), PDFNumber.of(isRoot || original > 0 ? count : -count));
  };
  fixCounts(root, true);
}

function fixOutlines(doc: PDFDocument, checker: DestinationChecker, rules: ActionRules): void {
  const ctx = doc.context;
  const root = dictOf(ctx, doc.catalog.get(N('Outlines')));
  if (!root) return;
  const visiting = new Set<PDFDict>();

  /** Prunes the children of `item` whose destinations are gone and relinks the rest (counts are recomputed afterwards). */
  const process = (item: PDFDict): number => {
    if (visiting.has(item)) return 0;
    visiting.add(item);
    const children = childrenOf(ctx, item);
    const kept: Array<{ ref: PDFObject; dict: PDFDict }> = [];
    for (const child of children) {
      process(child.dict);
      const hadDead = checker.clearDeadDestinations(child.dict, rules);
      const hasChildren = childrenOf(ctx, child.dict).length > 0;
      // A dead item with no remaining children is removed; one with children stays as a heading.
      if (hadDead && !hasChildren && child.dict.get(N('Dest')) === undefined && child.dict.get(N('A')) === undefined) continue;
      kept.push(child);
    }
    kept.forEach((child, index) => {
      const prev = kept[index - 1];
      const next = kept[index + 1];
      if (prev) child.dict.set(N('Prev'), prev.ref);
      else child.dict.delete(N('Prev'));
      if (next) child.dict.set(N('Next'), next.ref);
      else child.dict.delete(N('Next'));
    });
    const first = kept[0];
    const last = kept[kept.length - 1];
    if (first && last) {
      item.set(N('First'), first.ref);
      item.set(N('Last'), last.ref);
    } else {
      item.delete(N('First'));
      item.delete(N('Last'));
    }
    return 0;
  };

  process(root);
  if (childrenOf(ctx, root).length === 0) {
    doc.catalog.delete(N('Outlines'));
    return;
  }
  recomputeOutlineCounts(ctx, root);
}

// ---------------------------------------------------------------------------
// Interactive form fields
// ---------------------------------------------------------------------------

/**
 * Removes form fields whose only widgets were on removed pages, and widgets
 * that are no longer on any page. `liveAnnots` holds the keys of every
 * annotation still present on a remaining page.
 */
export function pruneFormFields(doc: PDFDocument): void {
  const ctx = doc.context;
  const form = dictOf(ctx, doc.catalog.get(N('AcroForm')));
  if (!form) return;
  const live = new Set<string>();
  for (const page of currentPages(ctx, doc.catalog)) {
    for (const annot of items(arrayOf(ctx, page.node.get(N('Annots'))))) {
      if (annot instanceof PDFRef) live.add(refKey(annot));
    }
  }
  const dropped = new Set<string>();
  const seen = new Set<PDFDict>();

  const filter = (array: PDFArray | undefined): PDFArray => {
    const kept = PDFArray.withContext(ctx);
    for (const entry of items(array)) {
      const field = dictOf(ctx, entry);
      if (!field || seen.has(field)) continue;
      seen.add(field);
      const kidsArray = arrayOf(ctx, field.get(N('Kids')));
      let keep: boolean;
      if (kidsArray) {
        const keptKids = filter(kidsArray);
        field.set(N('Kids'), keptKids);
        keep = keptKids.size() > 0;
      } else if (isName(ctx, field.get(N('Subtype')), 'Widget')) {
        keep = entry instanceof PDFRef && live.has(refKey(entry));
      } else {
        keep = true;
      }
      if (keep) kept.push(entry);
      else if (entry instanceof PDFRef) dropped.add(refKey(entry));
    }
    return kept;
  };

  const fields = arrayOf(ctx, form.get(N('Fields')));
  if (!fields) return;
  form.set(N('Fields'), filter(fields));
  const calc = arrayOf(ctx, form.get(N('CO')));
  if (calc && dropped.size > 0) {
    const kept = PDFArray.withContext(ctx);
    for (const entry of items(calc)) {
      if (!(entry instanceof PDFRef) || !dropped.has(refKey(entry))) kept.push(entry);
    }
    form.set(N('CO'), kept);
  }
}

// ---------------------------------------------------------------------------
// Page labels
// ---------------------------------------------------------------------------

export interface PageLabel {
  /** D, R, r, A, a, or null for prefix-only labels. */
  style: string | null;
  prefix: string;
  /** Numeric value shown for this page (meaningless when style is null). */
  value: number;
}

function collectNumberTree(ctx: PDFContext, node: PDFDict | undefined, out: Array<{ key: number; value: PDFObject }>, seen: Set<PDFDict>): void {
  if (!node || seen.has(node)) return;
  seen.add(node);
  const nums = arrayOf(ctx, node.get(N('Nums')));
  if (nums) {
    for (let i = 0; i + 1 < nums.size(); i += 2) {
      const key = numberOf(ctx, nums.get(i));
      const value = nums.get(i + 1);
      if (key !== undefined && value !== undefined) out.push({ key, value });
    }
  }
  for (const kid of items(arrayOf(ctx, node.get(N('Kids'))))) collectNumberTree(ctx, dictOf(ctx, kid), out, seen);
}

/** The label of every page, or undefined when the document defines none. */
export function capturePageLabels(doc: PDFDocument): PageLabel[] | undefined {
  const ctx = doc.context;
  const root = dictOf(ctx, doc.catalog.get(N('PageLabels')));
  if (!root) return undefined;
  const entries: Array<{ key: number; value: PDFObject }> = [];
  collectNumberTree(ctx, root, entries, new Set());
  if (entries.length === 0) return undefined;
  entries.sort((a, b) => a.key - b.key);
  const labels: PageLabel[] = [];
  const count = doc.getPageCount();
  for (let i = 0; i < count; i++) {
    let active: { key: number; value: PDFObject } | undefined;
    for (const entry of entries) {
      if (entry.key <= i) active = entry;
      else break;
    }
    const dict = active ? dictOf(ctx, active.value) : undefined;
    if (!active || !dict) {
      labels.push({ style: 'D', prefix: '', value: i + 1 });
      continue;
    }
    const style = nameOf(ctx, dict.get(N('S')))?.decodeText() ?? null;
    const prefix = textOf(ctx, dict.get(N('P'))) ?? '';
    const start = numberOf(ctx, dict.get(N('St'))) ?? 1;
    labels.push({ style, prefix, value: Math.max(1, Math.trunc(start)) + (i - active.key) });
  }
  return labels;
}

/**
 * Rewrites /PageLabels for the new page order. `pageMap[i]` is the old index of
 * the page now at index i, or -1 for a page that is new (blank, inserted,
 * duplicated); a new page continues the numbering of the page before it.
 */
export function remapPageLabels(doc: PDFDocument, before: PageLabel[] | undefined, pageMap: readonly number[]): void {
  if (!before) return;
  const ctx = doc.context;
  const labels: PageLabel[] = [];
  pageMap.forEach((old, i) => {
    const carried = old >= 0 ? before[old] : undefined;
    if (carried) {
      labels.push(carried);
      return;
    }
    const previous = labels[i - 1];
    labels.push(previous ? { ...previous, value: previous.value + 1 } : { style: 'D', prefix: '', value: 1 });
  });
  const nums = PDFArray.withContext(ctx);
  let previous: PageLabel | undefined;
  labels.forEach((label, i) => {
    const continues = previous && previous.style === label.style && previous.prefix === label.prefix && label.value === previous.value + 1;
    previous = label;
    if (continues) return;
    const dict = PDFDict.withContext(ctx);
    if (label.style) dict.set(N('S'), N(label.style));
    if (label.prefix) dict.set(N('P'), PDFHexString.fromText(label.prefix));
    if (label.style && label.value !== 1) dict.set(N('St'), PDFNumber.of(label.value));
    nums.push(PDFNumber.of(i));
    nums.push(dict);
  });
  const root = PDFDict.withContext(ctx);
  root.set(N('Nums'), nums);
  doc.catalog.set(N('PageLabels'), root);
}

// ---------------------------------------------------------------------------
// Tags and unreachable objects
// ---------------------------------------------------------------------------

/**
 * Removes the logical structure tree. Its entries reference pages directly, and
 * repairing them is not implemented; keeping entries that point at deleted
 * pages would produce an invalid structure. Returns true if tags were removed.
 */
export function dropTagsIfPresent(doc: PDFDocument): boolean {
  const had = doc.catalog.get(N('StructTreeRoot')) !== undefined;
  if (had) {
    doc.catalog.delete(N('StructTreeRoot'));
    doc.catalog.delete(N('MarkInfo'));
  }
  return had;
}

/**
 * Deletes every indirect object that cannot be reached from the document
 * catalog or the trailer. pdf-lib otherwise writes removed pages' content
 * back into the file. Returns the number of objects removed.
 */
/**
 * Numbers the indirect objects 1, 2, 3... again when the numbering has become sparse (extracting 5 pages of a 977-page book
 * kept numbers up to 8985 for 190 objects). qpdf 12, found on Windows, reports such a file as damaged ("impossibly large id":
 * more object numbers than the file has bytes) and tries to reconstruct it; other strict readers may do the same. Every
 * reference in the document and the trailer is rewritten. Pending fonts and pictures are written first so that none of them
 * is later stored under an old number. Not done for an encrypted file (object numbers are part of its keys). Returns true when
 * the objects were renumbered.
 */
export async function renumberIfSparse(doc: PDFDocument): Promise<boolean> {
  const ctx = doc.context;
  if (ctx.trailerInfo.Encrypt !== undefined) return false;
  await doc.flush();
  const entries = ctx.enumerateIndirectObjects();
  const largest = Math.max(0, ...entries.map(([ref]) => ref.objectNumber));
  if (largest <= 2 * entries.length + 16) return false;
  const sorted = [...entries].sort(([a], [b]) => a.objectNumber - b.objectNumber || a.generationNumber - b.generationNumber);
  const map = new Map<string, PDFRef>();
  sorted.forEach(([ref], i) => map.set(refKey(ref), PDFRef.of(i + 1, 0)));
  const swap = (value: PDFObject): PDFObject => (value instanceof PDFRef ? (map.get(refKey(value)) ?? value) : value);
  const seen = new Set<PDFObject>();
  const rewrite = (object: PDFObject): void => {
    if (seen.has(object)) return;
    seen.add(object);
    if (object instanceof PDFDict) {
      for (const [key, value] of object.entries()) {
        object.set(key, swap(value));
        if (!(value instanceof PDFRef)) rewrite(value);
      }
    } else if (object instanceof PDFStream) {
      rewrite(object.dict);
    } else if (object instanceof PDFArray) {
      for (let i = 0; i < object.size(); i++) {
        const value = object.get(i);
        object.set(i, swap(value));
        if (!(value instanceof PDFRef)) rewrite(value);
      }
    }
  };
  for (const [, object] of sorted) rewrite(object);
  const info = ctx.trailerInfo;
  if (info.Root) info.Root = swap(info.Root);
  if (info.Info) info.Info = swap(info.Info);
  if (info.ID && !(info.ID instanceof PDFRef)) rewrite(info.ID);
  else if (info.ID) info.ID = swap(info.ID);
  for (const [ref] of sorted) ctx.delete(ref);
  for (const [ref, object] of sorted) ctx.assign(map.get(refKey(ref)) as PDFRef, object);
  ctx.largestObjectNumber = sorted.length;
  return true;
}

export function pruneUnreachable(doc: PDFDocument): number {
  const ctx = doc.context;
  const roots: PDFObject[] = [];
  const info = ctx.trailerInfo;
  for (const entry of [info.Root, info.Info, info.ID]) {
    if (entry !== undefined) roots.push(entry);
  }
  const reachable = new Set<string>();
  walkReachable(ctx, roots, (_object, ref) => {
    if (ref) reachable.add(refKey(ref));
  });
  let removed = 0;
  for (const [ref] of ctx.enumerateIndirectObjects()) {
    if (!reachable.has(refKey(ref))) {
      ctx.delete(ref);
      removed++;
    }
  }
  return removed;
}

