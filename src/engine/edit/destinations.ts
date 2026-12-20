/**
 * Named destinations: names that links and bookmarks (here or in other documents) can jump to.
 *
 * Reading merges the old /Dests dictionary and the /Names /Dests name tree. Writing replaces the whole set with one
 * sorted name tree and drops the old dictionary. An entry that is unchanged (same page, same position) keeps its own
 * stored value, so nothing about it is rewritten. A changed or new entry becomes `[page /XYZ left top null]` (the
 * zoom stays as the reader has it) or `[page /Fit]` when it has no position. Other fit modes read from a file are
 * reported (`fit`) but are rewritten as `/Fit` if the entry is edited.
 */

import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNull, PDFNumber, PDFRef, PDFString, type PDFObject } from 'pdf-lib';
import { PaperwrightError } from '../../shared/errors';
import { N, arrayOf, dictOf, nameOf, numberOf, refKey, resolve } from './pdf-objects';
import { namedDestinations, pageRefKeys } from './structure';
import type { DestinationInput } from './types';

export const MAX_DESTINATIONS = 10000;
const MAX_NAME = 255;

export interface DestinationInfo {
  name: string;
  /** 0-based page, or null when the destination points at a page that is not in the document. */
  page: number | null;
  /** The destination type as stored (XYZ, Fit, FitH, ...). */
  fit: string;
  /** Position (page units from the left / bottom edge as stored) for XYZ destinations. */
  left?: number;
  top?: number;
}

const refuse = (detail: string): PaperwrightError => new PaperwrightError('edit-invalid-selection', `The named destinations cannot be changed: ${detail}.`);

function explicit(ctx: PDFDocument['context'], value: PDFObject | undefined): PDFArray | undefined {
  const r = resolve(ctx, value);
  if (r instanceof PDFArray) return r;
  if (r instanceof PDFDict) return arrayOf(ctx, r.get(N('D')));
  return undefined;
}

export function readDestinations(doc: PDFDocument): DestinationInfo[] {
  const ctx = doc.context;
  const keys = pageRefKeys(doc);
  const out: DestinationInfo[] = [];
  for (const [name, value] of namedDestinations(doc)) {
    const arr = explicit(ctx, value);
    const first = arr?.get(0);
    const index = first instanceof PDFRef ? keys.indexOf(refKey(first)) : -1;
    const fit = arr ? (nameOf(ctx, arr.get(1))?.decodeText() ?? 'XYZ') : 'XYZ';
    const info: DestinationInfo = { name, page: index >= 0 ? index : null, fit };
    if (arr && fit === 'XYZ') {
      const left = numberOf(ctx, arr.get(2));
      const top = numberOf(ctx, arr.get(3));
      if (left !== undefined) info.left = left;
      if (top !== undefined) info.top = top;
    }
    out.push(info);
  }
  return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

const encodeName = (name: string): PDFString | PDFHexString => (/^[\x20-\x7e]*$/.test(name) ? PDFString.of(name) : PDFHexString.fromText(name));

export function writeDestinations(doc: PDFDocument, wanted: DestinationInput[]): void {
  const ctx = doc.context;
  if (wanted.length > MAX_DESTINATIONS) throw refuse(`there are more than ${MAX_DESTINATIONS}`);
  const pages = doc.getPages();
  const seen = new Set<string>();
  const existing = namedDestinations(doc);
  const keys = pageRefKeys(doc);
  const rows: Array<[string, PDFObject]> = [];
  for (const input of wanted) {
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (name.length === 0) throw refuse('a name is empty');
    if (name.length > MAX_NAME) throw refuse(`the name “${name.slice(0, 20)}…” is longer than ${MAX_NAME} characters`);
    if (seen.has(name)) throw refuse(`the name “${name}” is used twice`);
    seen.add(name);
    if (!Number.isInteger(input.page) || input.page < 0 || input.page >= pages.length) throw refuse(`“${name}” points at page ${input.page + 1}, which does not exist`);
    for (const v of [input.left, input.top]) if (v !== undefined && (!Number.isFinite(v) || Math.abs(v) > 1e7)) throw refuse(`“${name}” has a position that is not a sensible number`);
    // Unchanged: keep the stored value exactly.
    const old = existing.get(name);
    const arr = explicit(ctx, old);
    const first = arr?.get(0);
    if (old !== undefined && arr && first instanceof PDFRef && keys.indexOf(refKey(first)) === input.page) {
      const fit = nameOf(ctx, arr.get(1))?.decodeText() ?? 'XYZ';
      const l = numberOf(ctx, arr.get(2));
      const t = numberOf(ctx, arr.get(3));
      const samePos = fit === 'XYZ' ? input.left === l && input.top === t : input.left === undefined && input.top === undefined;
      if (samePos) {
        rows.push([name, old]);
        continue;
      }
    }
    const page = pages[input.page]!;
    const dest = ctx.obj(
      input.left === undefined && input.top === undefined
        ? [page.ref, N('Fit')]
        : [page.ref, N('XYZ'), input.left === undefined ? PDFNull : PDFNumber.of(input.left), input.top === undefined ? PDFNull : PDFNumber.of(input.top), PDFNull],
    );
    rows.push([name, dest]);
  }
  rows.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  doc.catalog.delete(N('Dests'));
  const names = dictOf(ctx, doc.catalog.get(N('Names')));
  if (rows.length === 0) {
    names?.delete(N('Dests'));
    return;
  }
  const list = ctx.obj([]) as PDFArray;
  for (const [name, value] of rows) {
    list.push(encodeName(name));
    list.push(value);
  }
  const tree = ctx.register(ctx.obj({ Names: list }));
  if (names) names.set(N('Dests'), tree);
  else doc.catalog.set(N('Names'), ctx.obj({ Dests: tree }));
}

