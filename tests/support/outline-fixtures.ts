/**
 * A document whose bookmarks exercise everything the copier has to get right: nesting, open and closed items, explicit
 * destinations of several types, named destinations (name tree and legacy dictionary), action bookmarks, colours and
 * styles, a link into the tag tree, and a bookmark whose named destination does not exist.
 */

import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFRef, PDFString, StandardFonts, rgb } from 'pdf-lib';

const N = (s: string): PDFName => PDFName.of(s);

export const outText = (label: string, n: number): string => `${label}OUT ${n}`;

export interface OutlineDocOptions {
  pages: number;
  label?: string;
  /** Make the bookmark tree refer back to itself (an invalid file). */
  cyclic?: boolean;
  /** Leave out the outline entirely. */
  noOutline?: boolean;
}

export async function makeOutlineDoc(options: OutlineDocOptions): Promise<Uint8Array> {
  const label = options.label ?? '';
  const doc = await PDFDocument.create({ updateMetadata: false });
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const ctx = doc.context;
  const pages = Array.from({ length: options.pages }, (_, i) => {
    const page = doc.addPage([612, 792]);
    page.drawText(outText(label, i + 1), { x: 72, y: 700, size: 28, font, color: rgb(0, 0, 0) });
    return page;
  });
  // 1-based page number; a short document points the pages it does not have at its last page.
  const ref = (n: number): PDFRef => (pages[Math.min(n, pages.length) - 1] as (typeof pages)[number]).ref;
  if (options.noOutline) return doc.save({ useObjectStreams: false });
  const dest = (n: number, type = 'Fit', ...params: Array<number | null>): PDFArray => ctx.obj([ref(n), N(type), ...params]) as PDFArray;

  // Named destinations: name tree "nm-N" and legacy dictionary "legacy-N" for a few pages.
  const nameTree = ctx.obj({ Names: [PDFString.of('nm-4'), dest(4, 'XYZ', 10, 20, 0)] });
  doc.catalog.set(N('Names'), ctx.obj({ Dests: nameTree }));
  doc.catalog.set(N('Dests'), ctx.obj({ 'legacy-7': dest(7, 'FitH', 300) }));

  // A minimal tag tree so that a bookmark can point into it (the copier must not drag it along).
  const struct = ctx.register(ctx.obj({ Type: 'StructElem', S: 'H1', Pg: ref(6), K: 0 }));
  doc.catalog.set(N('StructTreeRoot'), ctx.register(ctx.obj({ Type: 'StructTreeRoot', K: [struct] })));

  interface Item {
    ref: PDFRef;
    dict: PDFDict;
    kids: Item[];
  }
  const make = (title: string, entries: Record<string, unknown>, kids: Item[] = [], open = true): Item => {
    const dict = ctx.obj({ Title: PDFHexString.fromText(`${label}${title}`), ...entries }) as PDFDict;
    const item: Item = { ref: ctx.register(dict), dict, kids };
    if (kids.length > 0) dict.set(N('Count'), PDFNumber.of(open ? kids.length : -kids.length));
    return item;
  };
  const link = (items: Item[], parent: PDFRef): void => {
    items.forEach((it, i) => {
      it.dict.set(N('Parent'), parent);
      if (i > 0) it.dict.set(N('Prev'), (items[i - 1] as Item).ref);
      if (i < items.length - 1) it.dict.set(N('Next'), (items[i + 1] as Item).ref);
      if (it.kids.length > 0) {
        it.dict.set(N('First'), (it.kids[0] as Item).ref);
        it.dict.set(N('Last'), (it.kids[it.kids.length - 1] as Item).ref);
        link(it.kids, it.ref);
      }
    });
  };

  const a11 = make('A.1.1', { Dest: dest(3, 'FitH', 500) });
  const a1 = make('A.1', { Dest: dest(2) }, [a11], false); // closed
  const a2 = make('A.2', { Dest: PDFString.of('nm-4') });
  const a3 = make('A.3', { A: { S: 'GoTo', D: dest(5, 'FitR', 0, 0, 100, 100) }, C: [1, 0, 0], F: 2 });
  const partA = make('Part A', { Dest: dest(1, 'XYZ', 72, 700, 0), F: 1 }, [a1, a2, a3]);
  const links = make('Links', { A: { S: 'URI', URI: PDFString.of('https://example.invalid/x') } });
  const b1 = make('B.1', { Dest: N('legacy-7') });
  const b2 = make('B.2', { Dest: dest(6), SE: struct });
  const bad = make('Nowhere', { Dest: PDFString.of('no-such-name') });
  const partB = make('Part B', { Dest: dest(8, 'Fit') }, [b1, b2, bad]);
  const top = [partA, links, partB];
  const root = ctx.obj({ Type: 'Outlines' }) as PDFDict;
  const rootRef = ctx.register(root);
  link(top, rootRef);
  root.set(N('First'), partA.ref);
  root.set(N('Last'), partB.ref);
  root.set(N('Count'), PDFNumber.of(3 + 3 + 3)); // top-level 3, Part A shows 3 (A.1 closed hides A.1.1), Part B 3
  doc.catalog.set(N('Outlines'), rootRef);
  if (options.cyclic) a11.dict.set(N('Next'), partA.ref); // item -> its own ancestor
  return doc.save({ useObjectStreams: false });
}
