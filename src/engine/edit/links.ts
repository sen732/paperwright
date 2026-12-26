/**
 * Hyperlinks: link annotations that open a web address (or mail / phone address) or jump to a page of the same file.
 *
 * Reading lists every link annotation of a page. Writing replaces the *editable* links of one page with an edited list:
 * a link named by `id` keeps its own dictionary (border, colour, tagging, anything else) and only its rectangle, target
 * and border are rewritten; a link without `id` is new; an editable link missing from the list is removed.
 * Links whose action is something else (another file, a launched program, a script, a named action) are never listed as
 * editable and are never changed or removed here — they are shown so the reader knows they are there.
 *
 * Web addresses are limited to a short list of safe schemes: this editor never writes a link that runs a script or opens
 * a local file.
 */

import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRef, PDFString } from 'pdf-lib';
import { PaperwrightError } from '../../shared/errors';
import { N, arrayOf, dictOf, items, nameOf, numberOf, refKey, resolve, textOf } from './pdf-objects';
import { toUser } from './annotations';
import { visibleBox } from './page-boxes';
import { explicitDestination } from './outlines';
import { namedDestinations, pageRefKeys } from './structure';
import type { LinkInput } from './types';

export const LINK_SCHEMES = ['http', 'https', 'mailto', 'tel', 'ftp', 'sftp'] as const;
const MAX_LINKS = 5000;
const MAX_URI = 2048;

export interface LinkInfo {
  /** Identifies the link annotation in the file this was read from. */
  id: string;
  /** Rectangle in the page's own coordinates (as stored). */
  rect: { x0: number; y0: number; x1: number; y1: number };
  /** `uri` and `page` links can be edited; anything else is only listed. */
  kind: 'uri' | 'page' | 'other';
  uri?: string;
  /** 0-based page a `page` link opens. */
  page?: number;
  /** What an `other` link does, in words. */
  description?: string;
  border: boolean;
}

const refuse = (detail: string): PaperwrightError => new PaperwrightError('edit-invalid-selection', `The links cannot be changed: ${detail}.`);

/** Checks a web or mail address and returns it in the form that is stored (ASCII only). */
export function normalizeUri(raw: string): string {
  if (typeof raw !== 'string') throw refuse('an address is missing');
  const text = raw.trim();
  if (text.length === 0) throw refuse('an address is empty');
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\s]/.test(text)) throw refuse(`the address “${text.slice(0, 40)}” contains spaces or control characters`);
  const match = /^([A-Za-z][A-Za-z0-9+.-]*):(.*)$/.exec(text);
  if (!match) throw refuse(`“${text.slice(0, 40)}” needs a scheme such as https:// or mailto:`);
  const scheme = match[1]!.toLowerCase();
  if (!(LINK_SCHEMES as readonly string[]).includes(scheme)) throw refuse(`“${scheme}:” addresses are not allowed (use ${LINK_SCHEMES.join(', ')})`);
  if (match[2]!.length === 0 || (/^(https?|s?ftp)$/.test(scheme) && !/^\/\/[^/?#]+/.test(match[2]!))) throw refuse(`“${text.slice(0, 40)}” has no address after the scheme`);
  // Anything that is not plain ASCII is percent-encoded as UTF-8, which is how readers expect it.
  // eslint-disable-next-line no-control-regex
  const ascii = text.replace(/[^\u0000-\u007f]/gu, (ch) => encodeURIComponent(ch));
  if (ascii.length > MAX_URI) throw refuse(`an address is longer than ${MAX_URI} characters`);
  return ascii;
}

function rectOf(ctx: PDFDocument['context'], annot: PDFDict): { x0: number; y0: number; x1: number; y1: number } | null {
  const arr = arrayOf(ctx, annot.get(N('Rect')));
  if (!arr || arr.size() !== 4) return null;
  const v = [0, 1, 2, 3].map((i) => numberOf(ctx, arr.get(i)));
  if (v.some((n) => n === undefined || !Number.isFinite(n))) return null;
  const [a, b, c, d] = v as number[];
  return { x0: Math.min(a!, c!), y0: Math.min(b!, d!), x1: Math.max(a!, c!), y1: Math.max(b!, d!) };
}

function destinationPage(doc: PDFDocument, named: ReadonlyMap<string, import('pdf-lib').PDFObject>, pageIndex: ReadonlyMap<string, number>, dest: import('pdf-lib').PDFObject | undefined): number | null {
  const ctx = doc.context;
  if (dest === undefined) return null;
  const direct = resolve(ctx, dest);
  const array = direct instanceof PDFArray ? direct : explicitDestination(ctx, named, dest);
  const first = array?.get(0);
  return first instanceof PDFRef ? (pageIndex.get(refKey(first)) ?? null) : null;
}

function hasBorder(ctx: PDFDocument['context'], annot: PDFDict): boolean {
  const bs = dictOf(ctx, annot.get(N('BS')));
  if (bs) return (numberOf(ctx, bs.get(N('W'))) ?? 1) > 0;
  const border = arrayOf(ctx, annot.get(N('Border')));
  if (border && border.size() >= 3) return (numberOf(ctx, border.get(2)) ?? 1) > 0;
  return true; // the default border of a link is one point wide
}

function pageLeaf(doc: PDFDocument, page: number): PDFDict {
  const pages = doc.getPages();
  if (!Number.isInteger(page) || page < 0 || page >= pages.length) throw refuse('that page does not exist');
  return pages[page]!.node;
}

/** The link annotations on one page (0-based). */
export function readLinks(doc: PDFDocument, page: number): LinkInfo[] {
  const ctx = doc.context;
  const leaf = pageLeaf(doc, page);
  const named = namedDestinations(doc);
  const pageIndex = new Map(pageRefKeys(doc).map((key, i) => [key, i] as const));
  const out: LinkInfo[] = [];
  for (const entry of items(arrayOf(ctx, leaf.get(N('Annots'))))) {
    if (!(entry instanceof PDFRef)) continue;
    const annot = dictOf(ctx, entry);
    if (!annot || nameOf(ctx, annot.get(N('Subtype')))?.decodeText() !== 'Link') continue;
    const rect = rectOf(ctx, annot);
    if (!rect) continue;
    const base = { id: refKey(entry), rect, border: hasBorder(ctx, annot) };
    const action = dictOf(ctx, annot.get(N('A')));
    const actionType = action ? nameOf(ctx, action.get(N('S')))?.decodeText() : undefined;
    if (action && actionType === 'URI') {
      const uri = textOf(ctx, action.get(N('URI')));
      out.push(uri !== undefined ? { ...base, kind: 'uri', uri } : { ...base, kind: 'other', description: 'a web address that cannot be read' });
      continue;
    }
    if (action && actionType === 'GoTo') {
      const target = destinationPage(doc, named, pageIndex, action.get(N('D')));
      out.push(target !== null ? { ...base, kind: 'page', page: target } : { ...base, kind: 'other', description: 'a position the file does not contain' });
      continue;
    }
    if (!action && annot.get(N('Dest')) !== undefined) {
      const target = destinationPage(doc, named, pageIndex, annot.get(N('Dest')));
      out.push(target !== null ? { ...base, kind: 'page', page: target } : { ...base, kind: 'other', description: 'a position the file does not contain' });
      continue;
    }
    const description = action ? `an action of type ${actionType ?? 'unknown'}` : 'nothing';
    out.push({ ...base, kind: 'other', description });
  }
  return out;
}

function checkRect(rect: LinkInput['rect'], label: string): { x0: number; y0: number; x1: number; y1: number } {
  const values = [rect?.x0, rect?.y0, rect?.x1, rect?.y1];
  if (values.some((n) => typeof n !== 'number' || !Number.isFinite(n) || Math.abs(n) > 1e6)) throw refuse(`${label} has no valid area`);
  const x0 = Math.min(rect.x0, rect.x1);
  const x1 = Math.max(rect.x0, rect.x1);
  const y0 = Math.min(rect.y0, rect.y1);
  const y1 = Math.max(rect.y0, rect.y1);
  if (x1 - x0 < 1 || y1 - y0 < 1) throw refuse(`${label} is smaller than one point`);
  return { x0, y0, x1, y1 };
}

/** Replaces the editable links of `page` (0-based) with `links`. See the module comment. */
export function writeLinks(doc: PDFDocument, page: number, links: readonly LinkInput[]): void {
  const ctx = doc.context;
  const leaf = pageLeaf(doc, page);
  if (!Array.isArray(links) || links.length > MAX_LINKS) throw refuse(`a page can hold at most ${MAX_LINKS}`);
  const pages = doc.getPages();
  const current = readLinks(doc, page);
  const editable = new Map(current.filter((l) => l.kind !== 'other').map((l) => [l.id, l] as const));
  const known = new Map(current.map((l) => [l.id, l] as const));

  // Check everything before changing anything.
  const seen = new Set<string>();
  const planned = links.map((link, i) => {
    const label = `link ${i + 1}`;
    const rect = checkRect(link.rect, label);
    if (link.id !== undefined) {
      if (seen.has(link.id)) throw refuse(`${label} is listed twice`);
      seen.add(link.id);
      if (!known.has(link.id)) throw refuse(`${label} is no longer on the page`);
      if (!editable.has(link.id)) throw refuse(`${label} does something that cannot be edited here`);
    }
    const target = link.target;
    if (!target) {
      if (link.id === undefined) throw refuse(`${label} has no target`);
      return { link, rect, uri: undefined as string | undefined, dest: undefined as number | undefined };
    }
    if (target.type === 'uri') return { link, rect, uri: normalizeUri(target.uri), dest: undefined };
    if (target.type === 'page') {
      if (!Number.isInteger(target.page) || target.page < 0 || target.page >= pages.length) throw refuse(`${label} points to a page that does not exist`);
      return { link, rect, uri: undefined, dest: target.page };
    }
    throw refuse(`${label} has an unknown kind of target`);
  });

  // Remove editable links that are no longer wanted.
  const list = arrayOf(ctx, leaf.get(N('Annots')));
  const keep = new Set(links.flatMap((l) => (l.id !== undefined ? [l.id] : [])));
  if (list) {
    const entries = items(list);
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i];
      if (entry instanceof PDFRef && editable.has(refKey(entry)) && !keep.has(refKey(entry))) list.remove(i);
    }
  }

  const leafRef = pages[page]!.ref;
  for (const { link, rect, uri, dest } of planned) {
    let annot: PDFDict | undefined;
    if (link.id !== undefined) {
      const entry = items(arrayOf(ctx, leaf.get(N('Annots')))).find((e) => e instanceof PDFRef && refKey(e) === link.id);
      annot = dictOf(ctx, entry);
      if (!annot) throw refuse('a link is no longer on the page');
    } else {
      annot = ctx.obj({ Type: 'Annot', Subtype: 'Link', F: 4 }) as PDFDict;
      annot.set(N('P'), leafRef);
      const ref = ctx.register(annot);
      const existing = arrayOf(ctx, leaf.get(N('Annots')));
      if (existing) existing.push(ref);
      else leaf.set(N('Annots'), ctx.obj([ref]));
    }
    annot.set(N('Rect'), ctx.obj([rect.x0, rect.y0, rect.x1, rect.y1]));
    if (uri !== undefined) {
      annot.delete(N('Dest'));
      annot.set(N('A'), ctx.obj({ Type: 'Action', S: 'URI', URI: PDFString.of(uri) }));
    } else if (dest !== undefined) {
      annot.delete(N('Dest'));
      annot.set(N('A'), ctx.obj({ Type: 'Action', S: 'GoTo', D: [pages[dest]!.ref, PDFName.of('Fit')] }));
    }
    const wantBorder = link.border === true;
    if (link.border !== undefined || link.id === undefined) {
      annot.delete(N('Border'));
      const bs = dictOf(ctx, annot.get(N('BS')));
      if (bs) bs.set(N('W'), PDFNumber.of(wantBorder ? 1 : 0));
      else annot.set(N('BS'), ctx.obj({ Type: 'Border', W: wantBorder ? 1 : 0, S: 'S' }));
    }
  }
  if (arrayOf(ctx, leaf.get(N('Annots')))?.size() === 0) leaf.delete(N('Annots'));
}

/** Adds a link over each area (one for each line of a linked text). Areas are given as the page is displayed, from its top-left. */
export function addLink(doc: PDFDocument, page: number, rotation: number, rects: ReadonlyArray<{ x: number; y: number; width: number; height: number }>, target: LinkInput['target']): void {
  if (!Array.isArray(rects) || rects.length === 0 || rects.length > 200) throw refuse('between 1 and 200 areas can be linked at once');
  if (!target) throw refuse('choose what the link opens');
  const { crop } = visibleBox(doc.context, pageLeaf(doc, page));
  const height = rotation === 90 || rotation === 270 ? crop.x1 - crop.x0 : crop.y1 - crop.y0;
  const areas = rects.map((r) => {
    if (![r.x, r.y, r.width, r.height].every((v) => Number.isFinite(v))) throw refuse('an area is not valid');
    const a = toUser(crop, rotation, r.x, height - r.y);
    const b = toUser(crop, rotation, r.x + r.width, height - r.y - r.height);
    return { rect: { x0: Math.min(a.x, b.x), y0: Math.min(a.y, b.y), x1: Math.max(a.x, b.x), y1: Math.max(a.y, b.y) }, target, border: false };
  });
  const kept = readLinks(doc, page).filter((l) => l.kind !== 'other');
  writeLinks(doc, page, [...kept.map((l) => ({ id: l.id, rect: l.rect })), ...areas]);
}
