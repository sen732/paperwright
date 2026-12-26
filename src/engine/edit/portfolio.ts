/**
 * PDF portfolios: a file whose real content is a collection of attached files (the PDF cover page only says "open this in a
 * portfolio-aware reader"). The catalog's /Collection dictionary says how the files are presented: the columns (/Schema), the way
 * they are shown (/View: details, tiles or hidden), the file shown first (/D) and the sort order (/Sort). Each attached file may
 * carry values for those columns in a /CI dictionary.
 *
 * This reads all of that so the files can be listed with their columns and taken out one by one or all together, and turns a document
 * with attached files into a portfolio (or back into an ordinary document). Nothing inside a portfolio is ever run or opened.
 */

import type { PDFDict, PDFDocument } from 'pdf-lib';
import { PaperwrightError } from '../../shared/errors';
import { PDFHexString, PDFNumber, PDFString } from 'pdf-lib';
import { N, arrayOf, dictOf, items, nameOf, numberOf, textOf } from './pdf-objects';
import { attachmentSpecs } from './attachments';

export interface PortfolioField {
  key: string;
  /** What a reader shows as the column heading. */
  name: string;
  /** S text, D date, N number, or a built-in column: F file name, Desc description, Size, CreationDate, ModDate, CompressedSize. */
  type: string;
  visible: boolean;
  order: number;
}

export interface PortfolioInfo {
  isPortfolio: boolean;
  view: 'details' | 'tile' | 'hidden' | null;
  /** The key (name) of the file a reader shows first. */
  initial: string | null;
  fields: PortfolioField[];
  /** Column values by attachment id (the id `listAttachments` gives), as text. */
  values: Record<string, Record<string, string>>;
  /** Names of the schema columns the file sorts by, in order, and whether each is ascending. */
  sort: Array<{ key: string; ascending: boolean }>;
}

const BUILT_IN: Record<string, string> = { F: 'File name', Desc: 'Description', Size: 'Size', CreationDate: 'Created', ModDate: 'Modified', CompressedSize: 'Compressed size' };

function valueText(ctx: PDFDocument['context'], dict: PDFDict, key: string): string | null {
  const raw = ctx.lookup(dict.get(N(key)));
  if (raw === undefined) return null;
  // /CI values are either the value itself or a dictionary {/D value /P prefix}.
  const inner = raw instanceof PDFString || raw instanceof PDFHexString || raw instanceof PDFNumber ? raw : ctx.lookup(dictOf(ctx, raw)?.get(N('D')));
  if (inner instanceof PDFNumber) return String(inner.asNumber());
  const text = textOf(ctx, inner);
  const prefix = textOf(ctx, dictOf(ctx, raw)?.get(N('P')));
  return text === undefined ? null : `${prefix ?? ''}${text}`;
}

export function readPortfolio(doc: PDFDocument): PortfolioInfo {
  const ctx = doc.context;
  const none: PortfolioInfo = { isPortfolio: false, view: null, initial: null, fields: [], values: {}, sort: [] };
  const collection = dictOf(ctx, doc.catalog.get(N('Collection')));
  if (!collection) return none;
  const viewName = nameOf(ctx, collection.get(N('View')))?.decodeText();
  const view = viewName === 'T' ? 'tile' : viewName === 'H' ? 'hidden' : 'details';
  const schema = dictOf(ctx, collection.get(N('Schema')));
  const fields: PortfolioField[] = [];
  if (schema) {
    let fallbackOrder = 0;
    for (const [key, value] of schema.entries()) {
      const k = key.decodeText();
      if (k === 'Type') continue;
      const field = dictOf(ctx, value);
      if (!field) continue;
      fields.push({
        key: k,
        name: textOf(ctx, field.get(N('N'))) ?? BUILT_IN[k] ?? k,
        type: nameOf(ctx, field.get(N('Subtype')))?.decodeText() ?? 'S',
        visible: ctx.lookup(field.get(N('V'))) === undefined ? true : String(ctx.lookup(field.get(N('V')))) !== 'false',
        order: numberOf(ctx, field.get(N('O'))) ?? 1000 + fallbackOrder++,
      });
    }
    fields.sort((a, b) => a.order - b.order);
  }
  const sortDict = dictOf(ctx, collection.get(N('Sort')));
  const sort: PortfolioInfo['sort'] = [];
  if (sortDict) {
    const keys = ctx.lookup(sortDict.get(N('S')));
    const names = arrayOf(ctx, keys) ? items(arrayOf(ctx, keys)).map((n) => nameOf(ctx, n)?.decodeText()) : [nameOf(ctx, keys)?.decodeText()];
    const asc = ctx.lookup(sortDict.get(N('A')));
    const flags = arrayOf(ctx, asc) ? items(arrayOf(ctx, asc)).map((v) => String(ctx.lookup(v)) !== 'false') : [asc === undefined ? true : String(asc) !== 'false'];
    names.forEach((name, i) => name && sort.push({ key: name, ascending: flags[i] ?? flags[0] ?? true }));
  }
  const values: PortfolioInfo['values'] = {};
  for (const { id, spec } of attachmentSpecs(doc)) {
    const ci = dictOf(ctx, spec.get(N('CI')));
    if (!ci) continue;
    const row: Record<string, string> = {};
    for (const field of fields) {
      if (BUILT_IN[field.key]) continue;
      const text = valueText(ctx, ci, field.key);
      if (text !== null) row[field.key] = text;
    }
    if (Object.keys(row).length > 0) values[id] = row;
  }
  return { isPortfolio: true, view, initial: textOf(ctx, collection.get(N('D'))) ?? null, fields, values, sort };
}

const refuse = (detail: string): PaperwrightError => new PaperwrightError('edit-invalid-selection', `The portfolio cannot be made: ${detail}.`);

/**
 * Makes the document a portfolio of the files attached to it, shown as a list or as tiles and sorted by name, with one of them opened
 * first when given. A document that is a portfolio already keeps its own columns, values and order.
 */
export function makePortfolio(doc: PDFDocument, options: { view: 'details' | 'tile'; initial?: string | null }): void {
  const ctx = doc.context;
  // only files in the document's own list belong to a portfolio, not those of notes on pages
  const files = attachmentSpecs(doc).filter((a) => a.source === 'document');
  if (files.length === 0) throw refuse('no file is attached to the document itself');
  let first: PDFString | PDFHexString | null = null;
  if (options.initial) {
    const chosen = files.find((f) => f.id === options.initial);
    if (!chosen) throw refuse('the file to open first is not attached to the document itself');
    first = /^[\x20-\x7e]*$/.test(chosen.key) && !/[()\\]/.test(chosen.key) ? PDFString.of(chosen.key) : PDFHexString.fromText(chosen.key);
  }
  const collection = dictOf(ctx, doc.catalog.get(N('Collection'))) ?? ctx.obj({ Type: 'Collection' });
  collection.set(N('View'), N(options.view === 'tile' ? 'T' : 'D'));
  if (first) collection.set(N('D'), first);
  else collection.delete(N('D'));
  if (!dictOf(ctx, collection.get(N('Schema')))) {
    const field = (key: string, order: number): PDFDict => ctx.obj({ Type: 'CollectionField', Subtype: key, N: PDFString.of(BUILT_IN[key] as string), O: order, V: true, E: false }) as PDFDict;
    collection.set(N('Schema'), ctx.obj({ Type: 'CollectionSchema', F: field('F', 1), Desc: field('Desc', 2), ModDate: field('ModDate', 3), Size: field('Size', 4) }));
    collection.set(N('Sort'), ctx.obj({ Type: 'CollectionSort', S: 'F', A: true }));
  }
  if (!doc.catalog.has(N('Collection'))) doc.catalog.set(N('Collection'), ctx.register(collection));
}

/** Makes a portfolio an ordinary document again; the files stay attached. */
export function endPortfolio(doc: PDFDocument): void {
  if (!doc.catalog.has(N('Collection'))) throw refuse('the document is not a portfolio');
  doc.catalog.delete(N('Collection'));
  const ctx = doc.context;
  for (const { spec } of attachmentSpecs(doc)) if (dictOf(ctx, spec.get(N('CI')))) spec.delete(N('CI'));
}
