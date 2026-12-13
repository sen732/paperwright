/**
 * Accessibility remediation: the changes that can be made without guessing what the content means.
 *
 *  - metadata: document title, language, "show the title in the title bar" (and the same title in the XMP packet when it has one).
 *  - set-alt: alternative text of a tag (the person writes the text; nothing is generated).
 *  - retag: the type of one tag (for example P → H2, TD → TH) and the Scope of a header cell, only between types that can stand for
 *    the same content, so a table or a list is never turned into something its parts do not fit.
 *  - reorder: move a tag among its siblings; only the order of the references changes, never the content they point at.
 *  - repair: the flag that says the file is tagged, the tab order of pages with links and fields, and the ParentTree that lets
 *    assistive technology go from content to tags.
 *
 * Nothing here creates tags for untagged content, and nothing here can make a file "PDF/UA".
 */

import { PDFArray, PDFDict, PDFHexString, PDFName, PDFNumber, PDFRawStream, PDFRef, PDFStream, decodePDFRawStream, type PDFContext, type PDFDocument, type PDFObject } from 'pdf-lib';
import { PaperwrightError } from '../../shared/errors';
import { STANDARD_ROLES, readStructTree, standardRole, type RawNode } from './accessibility';
import { applyTagAction } from './accessibility-tag';
import { N, arrayOf, currentPages, dictOf, items, nameOf, numberOf, refKey, resolve, textOf } from './pdf-objects';

export type AccessibilityAction =
  | { type: 'metadata'; title?: string; language?: string; displayDocTitle?: boolean }
  | { type: 'set-alt'; element: string; alt: string }
  | { type: 'retag'; element: string; role?: string; scope?: 'Row' | 'Column' | 'Both' }
  | { type: 'reorder'; element: string; to: 'up' | 'down' | 'first' | 'last' | number }
  | { type: 'repair'; markInfo?: boolean; tabOrder?: boolean; parentTree?: boolean }
  | import('./accessibility-tag').TagAction;

const refuse = (why: string): PaperwrightError => new PaperwrightError('edit-refused-unsupported', why);
const bad = (why: string): PaperwrightError => new PaperwrightError('edit-invalid-selection', why);

const LANG = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8})*$/;

/** Types that hold a piece of content and nothing structural, and can stand for each other. */
const LEAF = new Set(['P', 'H', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'Span', 'Figure', 'Formula', 'Caption', 'Code', 'Quote', 'Note', 'Reference', 'BibEntry', 'Lbl', 'LBody', 'TH', 'TD']);
const BLOCK = new Set(['Div', 'Sect', 'Art', 'Part', 'BlockQuote', 'NonStruct']);
const CELL = new Set(['TH', 'TD']);

function find(doc: PDFDocument, id: string): { node: RawNode; all: RawNode[] } {
  const tree = readStructTree(doc);
  if (!tree) throw refuse('The document has no tags, so there is nothing to edit.');
  const node = tree.all.find((n) => n.ref && refKey(n.ref) === id);
  if (!node) throw bad('that tag is no longer in the document');
  return { node, all: tree.all };
}

const hasElementChildren = (n: RawNode): boolean => n.kids.some((k) => k.kind === 'elem');

export function applyAccessibilityFix(doc: PDFDocument, action: AccessibilityAction): string[] {
  switch (action.type) {
    case 'metadata':
      return setMetadata(doc, action);
    case 'set-alt':
      return setAlt(doc, action);
    case 'retag':
      return retag(doc, action);
    case 'reorder':
      return reorder(doc, action);
    case 'repair':
      return repair(doc, action);
    case 'tag-untagged':
    case 'tag-annotations':
    case 'table-headers':
    case 'set-language':
    case 'mark-decorative':
      return applyTagAction(doc, action);
    default:
      throw bad('unknown accessibility action');
  }
}

function setMetadata(doc: PDFDocument, a: Extract<AccessibilityAction, { type: 'metadata' }>): string[] {
  const ctx = doc.context;
  const out: string[] = [];
  if (a.title === undefined && a.language === undefined && a.displayDocTitle === undefined) throw bad('nothing to change');
  if (a.language !== undefined) {
    const lang = a.language.trim();
    if (!LANG.test(lang) || lang.length > 35) throw bad('the language must be a language tag such as en, en-US or fil');
    doc.catalog.set(N('Lang'), PDFHexString.fromText(lang));
    out.push(`Document language set to ${lang}.`);
  }
  if (a.title !== undefined) {
    const title = a.title.trim();
    if (title === '' || title.length > 500) throw bad('the title must be between 1 and 500 characters');
    let info = dictOf(ctx, ctx.trailerInfo.Info);
    if (!info) {
      info = ctx.obj({}) as PDFDict;
      ctx.trailerInfo.Info = ctx.register(info);
    }
    info.set(N('Title'), PDFHexString.fromText(title));
    out.push('Document title set.');
    const xmp = updateXmpTitle(doc, title);
    if (xmp === 'missing-title') out.push('The file has an XMP metadata packet without a title; it was left unchanged, so the two may disagree.');
    else if (xmp === 'unreadable') out.push('The file has an XMP metadata packet that could not be read; it was left unchanged, so it may still carry the old title.');
  }
  if (a.displayDocTitle !== undefined) {
    let prefs = dictOf(ctx, doc.catalog.get(N('ViewerPreferences')));
    if (!prefs) {
      prefs = ctx.obj({}) as PDFDict;
      doc.catalog.set(N('ViewerPreferences'), prefs);
    }
    prefs.set(N('DisplayDocTitle'), ctx.obj(a.displayDocTitle) as PDFObject);
    out.push(a.displayDocTitle ? 'The window title bar will show the document title.' : 'The window title bar will show the file name.');
  }
  return out;
}

const xmlEscape = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Replaces dc:title in the XMP packet when it is there in the usual shape. */
function updateXmpTitle(doc: PDFDocument, title: string): 'updated' | 'none' | 'missing-title' | 'unreadable' {
  const ctx = doc.context;
  const ref = doc.catalog.get(N('Metadata'));
  const stream = resolve(ctx, ref);
  if (!(stream instanceof PDFRawStream)) return stream === undefined ? 'none' : 'unreadable';
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(decodePDFRawStream(stream).decode());
  } catch {
    return 'unreadable';
  }
  const re = /<dc:title>[\s\S]*?<\/dc:title>/;
  if (!re.test(text)) return 'missing-title';
  const next = text.replace(re, `<dc:title><rdf:Alt><rdf:li xml:lang="x-default">${xmlEscape(title)}</rdf:li></rdf:Alt></dc:title>`);
  const bytes = new TextEncoder().encode(next);
  const dict = stream.dict.clone(ctx);
  dict.delete(N('Filter'));
  dict.delete(N('DecodeParms'));
  dict.set(N('Length'), PDFNumber.of(bytes.length));
  const replacement = PDFRawStream.of(dict, bytes);
  if (ref instanceof PDFRef) ctx.assign(ref, replacement);
  else doc.catalog.set(N('Metadata'), replacement);
  return 'updated';
}

function setAlt(doc: PDFDocument, a: Extract<AccessibilityAction, { type: 'set-alt' }>): string[] {
  const alt = a.alt.trim();
  if (alt === '') throw bad('write the alternative text; to mark a picture as decoration, mark it as an artifact (not supported yet)');
  if (alt.length > 2000) throw bad('the alternative text is too long (2000 characters at most)');
  const { node } = find(doc, a.element);
  if (node.standard === null) throw bad('this tag has no standard type; give it one first');
  node.dict.set(N('Alt'), PDFHexString.fromText(alt));
  return [`Alternative text set on a ${node.role}.`];
}

function retag(doc: PDFDocument, a: Extract<AccessibilityAction, { type: 'retag' }>): string[] {
  const ctx = doc.context;
  const { node } = find(doc, a.element);
  const out: string[] = [];
  if (a.role === undefined && a.scope === undefined) throw bad('nothing to change');
  if (a.role !== undefined) {
    if (!STANDARD_ROLES.has(a.role) || a.role === 'Artifact' || a.role === 'Private') throw bad(`"${a.role}" is not a tag type that can be used here`);
    const from = node.standard;
    if (a.role !== node.role) {
      const hasKids = hasElementChildren(node);
      const ok = (from !== null && CELL.has(from) && CELL.has(a.role)) || (from !== null && BLOCK.has(from) && BLOCK.has(a.role)) || (!hasKids && (from === null || LEAF.has(from)) && LEAF.has(a.role));
      if (!ok) throw refuse(`A ${node.role} tag cannot be changed to ${a.role}: ${hasKids ? 'it contains other tags that would no longer fit' : 'the two do not stand for the same kind of content'}. Only paragraphs, headings, captions, cells and similar content tags can be changed into each other.`);
      node.dict.set(N('S'), N(a.role));
      out.push(`Tag changed from ${node.role || 'no type'} to ${a.role}.`);
    }
  }
  if (a.scope !== undefined) {
    if (!['Row', 'Column', 'Both'].includes(a.scope)) throw bad('scope must be Row, Column or Both');
    const current = a.role ?? node.role;
    if (standardRole(current, new Map()) !== 'TH') throw refuse('Scope applies to header cells (TH) only.');
    const existing = resolve(ctx, node.dict.get(N('A')));
    const target = existing instanceof PDFDict && nameOf(ctx, existing.get(N('O')))?.decodeText() === 'Table' ? existing : undefined;
    if (existing instanceof PDFArray) {
      const dicts = items(existing).map((x) => dictOf(ctx, x)).filter((d): d is PDFDict => !!d);
      const table = dicts.find((d) => nameOf(ctx, d.get(N('O')))?.decodeText() === 'Table');
      if (table) table.set(N('Scope'), N(a.scope));
      else existing.push(ctx.obj({ O: N('Table'), Scope: N(a.scope) }));
    } else if (target) target.set(N('Scope'), N(a.scope));
    else if (existing === undefined) node.dict.set(N('A'), ctx.obj({ O: N('Table'), Scope: N(a.scope) }));
    else throw refuse('This cell has attributes in a form Paperwright does not edit.');
    out.push(`Header scope set to ${a.scope}.`);
  }
  return out;
}

function sameRef(a: PDFObject | undefined, b: PDFRef): boolean {
  return a instanceof PDFRef && a.objectNumber === b.objectNumber && a.generationNumber === b.generationNumber;
}

function reorder(doc: PDFDocument, a: Extract<AccessibilityAction, { type: 'reorder' }>): string[] {
  const ctx = doc.context;
  const { node } = find(doc, a.element);
  if (!node.ref) throw bad('this tag cannot be moved');
  const parentDict = node.parent ? node.parent.dict : dictOf(ctx, doc.catalog.get(N('StructTreeRoot')));
  if (!parentDict) throw bad('this tag has no parent');
  const k = parentDict.get(N('K'));
  const list = resolve(ctx, k);
  if (!(list instanceof PDFArray)) throw bad('this tag is the only one in its place; there is nothing to reorder it with');
  const entries = items(list);
  if (entries.some((e) => resolve(ctx, e) instanceof PDFArray)) throw refuse('The tags here are grouped in nested lists; Paperwright does not reorder those.');
  const from = entries.findIndex((e) => sameRef(e, node.ref as PDFRef));
  if (from < 0) throw refuse('This tag is not listed directly under its parent, so it cannot be moved.');
  let to: number;
  if (a.to === 'up') to = from - 1;
  else if (a.to === 'down') to = from + 1;
  else if (a.to === 'first') to = 0;
  else if (a.to === 'last') to = entries.length - 1;
  else {
    if (!Number.isInteger(a.to)) throw bad('the position must be a whole number');
    to = a.to;
  }
  if (to < 0 || to >= entries.length) throw bad('the tag is already there');
  if (to === from) throw bad('the tag is already there');
  const next = [...entries];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved as PDFObject);
  if (next.length !== entries.length) throw refuse('Reordering would have changed the number of tags; nothing was changed.');
  const fresh = ctx.obj(next);
  if (k instanceof PDFRef) ctx.assign(k, fresh);
  else parentDict.set(N('K'), fresh);
  return [`Moved a ${node.role} tag from position ${from + 1} to ${to + 1} of ${entries.length}.`];
}

function repair(doc: PDFDocument, a: Extract<AccessibilityAction, { type: 'repair' }>): string[] {
  const ctx = doc.context;
  const out: string[] = [];
  if (!a.markInfo && !a.tabOrder && !a.parentTree) throw bad('nothing to repair');
  if (a.markInfo) {
    if (!dictOf(ctx, doc.catalog.get(N('StructTreeRoot')))) throw refuse('The document has no tags, so it cannot be marked as tagged.');
    const info = dictOf(ctx, doc.catalog.get(N('MarkInfo')));
    if (info) info.set(N('Marked'), ctx.obj(true) as PDFObject);
    else doc.catalog.set(N('MarkInfo'), ctx.obj({ Marked: true }));
    out.push('The document is now marked as tagged.');
  }
  if (a.tabOrder) {
    let n = 0;
    for (const p of currentPages(ctx, doc.catalog)) {
      const annots = items(arrayOf(ctx, p.node.get(N('Annots')))).map((x) => dictOf(ctx, x)).filter((d): d is PDFDict => !!d && nameOf(ctx, d.get(N('Subtype')))?.decodeText() !== 'Popup');
      if (annots.length === 0) continue;
      if (nameOf(ctx, p.node.get(N('Tabs')))?.decodeText() !== 'S') {
        p.node.set(N('Tabs'), N('S'));
        n++;
      }
    }
    out.push(n > 0 ? `Tab order set to follow the tag structure on ${n} page${n === 1 ? '' : 's'}.` : 'The tab order was already right.');
  }
  if (a.parentTree) out.push(...rebuildParentTree(doc));
  return out;
}

/**
 * Rebuilds the ParentTree from the tags: for every page with marked content a tag refers to, StructParents and an array giving the
 * owner tag of each MCID; for every annotation a tag refers to (OBJR), StructParent and the owner tag. Refused when marked content
 * is referenced from inside form objects (Stm), where the owner of the numbers is another stream.
 */
export function rebuildParentTree(doc: PDFDocument): string[] {
  const ctx = doc.context;
  const tree = readStructTree(doc);
  if (!tree) throw refuse('The document has no tags.');
  if (tree.truncated || tree.malformed.length > 0) throw refuse('The tag tree is damaged or too large to rebuild its parent tree safely.');
  const pages = currentPages(ctx, doc.catalog);
  const pageIndex = new Map<string, number>(pages.map((p, i) => [refKey(p.ref), i]));
  const perPage = new Map<number, Map<number, RawNode>>();
  const objects: Array<{ obj: PDFRef; owner: RawNode }> = [];
  for (const n of tree.all) {
    if (!n.ref) throw refuse('A tag in this document is not an indirect object, so the parent tree cannot refer to it.');
    for (const k of n.kids) {
      if (k.kind === 'mcid') {
        if (k.stream) throw refuse('Some marked content is inside form objects; Paperwright does not rebuild the parent tree for that.');
        const pi = k.page ? pageIndex.get(refKey(k.page)) : undefined;
        if (pi === undefined) throw refuse('A tag points at a page that is not in the document; repair that first.');
        let m = perPage.get(pi);
        if (!m) perPage.set(pi, (m = new Map()));
        if (m.has(k.mcid)) throw refuse(`Two tags claim the same marked content on page ${pi + 1}; Paperwright cannot decide which is right.`);
        m.set(k.mcid, n);
      } else if (k.kind === 'obj' && k.obj) objects.push({ obj: k.obj, owner: n });
    }
  }
  const nums: PDFObject[] = [];
  let next = 0;
  for (const [pi, m] of [...perPage.entries()].sort((a, b) => a[0] - b[0])) {
    const max = Math.max(...m.keys());
    if (max > 100000) throw refuse('A page has an unreasonably large marked-content number.');
    const arr: PDFObject[] = [];
    for (let i = 0; i <= max; i++) arr.push(m.get(i)?.ref ?? ctx.obj(null));
    const key = next++;
    (pages[pi] as { node: PDFDict }).node.set(N('StructParents'), PDFNumber.of(key));
    nums.push(PDFNumber.of(key), ctx.obj(arr));
  }
  const done = new Set<string>();
  for (const { obj, owner } of objects) {
    const k = refKey(obj);
    if (done.has(k)) throw refuse('Two tags refer to the same annotation; Paperwright cannot decide which is right.');
    done.add(k);
    const target = dictOf(ctx, obj);
    if (!target) continue;
    const key = next++;
    target.set(N('StructParent'), PDFNumber.of(key));
    nums.push(PDFNumber.of(key), owner.ref as PDFRef);
  }
  // annotations whose old StructParent no longer leads to a tag
  for (const page of pages) for (const annot of items(arrayOf(ctx, page.node.get(N('Annots'))))) {
    const d = dictOf(ctx, annot);
    if (d && d.has(N('StructParent')) && !(annot instanceof PDFRef && done.has(refKey(annot)))) d.delete(N('StructParent'));
  }
  // pages whose old StructParents no longer lead anywhere
  for (let i = 0; i < pages.length; i++) if (!perPage.has(i)) (pages[i] as { node: PDFDict }).node.delete(N('StructParents'));
  tree.root.set(N('ParentTree'), ctx.obj({ Nums: nums }));
  tree.root.set(N('ParentTreeNextKey'), PDFNumber.of(next));
  return [`Rebuilt the parent tree: ${perPage.size} page${perPage.size === 1 ? '' : 's'} and ${objects.length} annotation${objects.length === 1 ? '' : 's'}.`];
}

void numberOf;
void textOf;
