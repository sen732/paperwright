/**
 * Independent structural readers for edit tests. They look at the OUTPUT bytes with plain pdf-lib calls (not
 * the engine's own helpers) and scan the whole file, including objects nothing points at, so a deleted page
 * that is still referenced or still lying around is found even if the engine's validator missed it.
 */

import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRawStream, PDFRef, PDFStream, PDFString, decodePDFRawStream, type PDFObject } from 'pdf-lib';

const N = (s: string): PDFName => PDFName.of(s);
const key = (r: PDFRef): string => `${r.objectNumber} ${r.generationNumber}`;

export async function load(bytes: Uint8Array): Promise<PDFDocument> {
  return PDFDocument.load(bytes, { updateMetadata: false, throwOnInvalidObject: true });
}

const dict = (doc: PDFDocument, o: PDFObject | undefined): PDFDict | undefined => {
  const r = o instanceof PDFRef ? doc.context.lookup(o) : o;
  return r instanceof PDFDict ? r : r instanceof PDFStream ? r.dict : undefined;
};
const arr = (doc: PDFDocument, o: PDFObject | undefined): PDFArray | undefined => {
  const r = o instanceof PDFRef ? doc.context.lookup(o) : o;
  return r instanceof PDFArray ? r : undefined;
};
const list = (a: PDFArray | undefined): PDFObject[] => (a ? Array.from({ length: a.size() }, (_, i) => a.get(i) as PDFObject) : []);
const nameText = (o: PDFObject | undefined): string | undefined => (o instanceof PDFName ? o.decodeText() : undefined);
const text = (o: PDFObject | undefined): string | undefined => (o instanceof PDFString ? o.decodeText() : undefined);

/** page object key -> 0-based index in the page tree. */
export function pageIndexByRef(doc: PDFDocument): Map<string, number> {
  return new Map(doc.getPages().map((p, i) => [key(p.ref), i]));
}

/** Every indirect object in the file that is a Page dictionary, reachable or not. Must equal the page count. */
export function pageObjectsAnywhere(doc: PDFDocument): number {
  let n = 0;
  for (const [, object] of doc.context.enumerateIndirectObjects()) {
    if (object instanceof PDFDict && nameText(object.get(N('Type'))) === 'Page') n++;
  }
  return n;
}

const DEST_TYPES = new Set(['XYZ', 'Fit', 'FitH', 'FitV', 'FitR', 'FitB', 'FitBH', 'FitBV']);

/** Every explicit destination array anywhere in the file whose page is NOT in the page tree. */
export function danglingDestinations(doc: PDFDocument): number {
  const pages = pageIndexByRef(doc);
  let bad = 0;
  for (const [, object] of doc.context.enumerateIndirectObjects()) {
    const visit = (o: PDFObject | undefined, depth: number): void => {
      if (depth > 6 || !o) return;
      if (o instanceof PDFArray) {
        const first = o.get(0);
        const second = o.get(1);
        if (first instanceof PDFRef && second instanceof PDFName && DEST_TYPES.has(second.decodeText()) && !pages.has(key(first))) bad++;
        for (const v of list(o)) visit(v instanceof PDFRef ? undefined : v, depth + 1);
      } else if (o instanceof PDFDict) {
        for (const [, v] of o.entries()) visit(v instanceof PDFRef ? undefined : v, depth + 1);
      } else if (o instanceof PDFStream) {
        visit(o.dict, depth + 1);
      }
    };
    visit(object, 0);
  }
  return bad;
}

/** Number of content streams anywhere in the file whose decoded bytes contain `needle` (deleted pages must leave none). Matches one whole show-text operand. */
export function streamsContaining(doc: PDFDocument, needle: string): number {
  let n = 0;
  for (const [, object] of doc.context.enumerateIndirectObjects()) {
    if (!(object instanceof PDFRawStream)) continue;
    try {
      const decoded = decodePDFRawStream(object).decode();
      const text = Buffer.from(decoded).toString('latin1');
      // pdf-lib writes show-text operands as hex strings; match the whole operand so "BOOKPAGE 4" does not match "BOOKPAGE 41".
      const hex = `<${Buffer.from(needle, 'latin1').toString('hex').toUpperCase()}> Tj`;
      if (text.includes(hex) || text.includes(`(${needle}) Tj`)) n++;
    } catch {
      /* not a flate/plain stream we can decode: images and fonts */
    }
  }
  return n;
}

export interface TagReport {
  present: boolean;
  markInfo: boolean;
  elements: number;
  /** Elements whose /Pg is not a page of the document. */
  danglingPg: number;
  /** Content references (MCR / OBJR) naming a page that is not in the document. */
  danglingContentPages: number;
  /** For each element of the given structure type: the page indices its content sits on. */
  pagesByType: Map<string, number[][]>;
  parentTreeKeys: number[];
  idNames: string[];
  /** Elements named by /Ref that are not reachable through /K. */
  strayRefs: number;
}

function numberTreeEntries(doc: PDFDocument, node: PDFDict | undefined, out: Array<{ key: number; value: PDFObject }>, seen = new Set<PDFDict>()): void {
  if (!node || seen.has(node)) return;
  seen.add(node);
  const nums = arr(doc, node.get(N('Nums')));
  for (let i = 0; nums && i + 1 < nums.size(); i += 2) out.push({ key: (nums.get(i) as PDFNumber).asNumber(), value: nums.get(i + 1) as PDFObject });
  for (const kid of list(arr(doc, node.get(N('Kids'))))) numberTreeEntries(doc, dict(doc, kid), out, seen);
}

export function readTags(doc: PDFDocument): TagReport {
  const report: TagReport = {
    present: false,
    markInfo: doc.catalog.get(N('MarkInfo')) !== undefined,
    elements: 0,
    danglingPg: 0,
    danglingContentPages: 0,
    pagesByType: new Map(),
    parentTreeKeys: [],
    idNames: [],
    strayRefs: 0,
  };
  const root = dict(doc, doc.catalog.get(N('StructTreeRoot')));
  if (!root) return report;
  report.present = true;
  const pages = pageIndexByRef(doc);
  const reached = new Set<string>();
  const refTargets: string[] = [];
  const seen = new Set<PDFDict>();
  const walk = (o: PDFObject | undefined, parentPg: PDFObject | undefined, ref: PDFRef | undefined): number[] => {
    const d = dict(doc, o);
    if (!d || seen.has(d)) return [];
    seen.add(d);
    if (ref) reached.add(key(ref));
    const type = nameText(d.get(N('S'))) ?? 'Root';
    report.elements += d.get(N('S')) !== undefined ? 1 : 0;
    const pg = d.get(N('Pg'));
    if (pg !== undefined && !(pg instanceof PDFRef && pages.has(key(pg)))) report.danglingPg++;
    const found: number[] = [];
    const k = d.get(N('K'));
    const kids = arr(doc, k) ? list(arr(doc, k)) : k === undefined ? [] : [k];
    for (const kid of kids) {
      const resolved = kid instanceof PDFRef ? doc.context.lookup(kid) : kid;
      if (resolved instanceof PDFNumber) {
        if (pg instanceof PDFRef && pages.has(key(pg))) found.push(pages.get(key(pg)) as number);
        continue;
      }
      const kd = dict(doc, kid);
      if (!kd) continue;
      const kt = nameText(kd.get(N('Type')));
      if (kt === 'MCR' || kt === 'OBJR') {
        const kpg = kd.get(N('Pg')) ?? pg;
        if (kpg instanceof PDFRef) {
          if (pages.has(key(kpg))) found.push(pages.get(key(kpg)) as number);
          else report.danglingContentPages++;
        }
      } else {
        found.push(...walk(kid, pg, kid instanceof PDFRef ? kid : undefined));
      }
    }
    for (const r of list(arr(doc, d.get(N('Ref'))))) if (r instanceof PDFRef) refTargets.push(key(r));
    if (d.get(N('S')) !== undefined) {
      const bucket = report.pagesByType.get(type) ?? [];
      bucket.push(found);
      report.pagesByType.set(type, bucket);
    }
    void parentPg;
    return found;
  };
  const rootK = root.get(N('K'));
  for (const kid of arr(doc, rootK) ? list(arr(doc, rootK)) : rootK === undefined ? [] : [rootK]) walk(kid, undefined, kid instanceof PDFRef ? kid : undefined);
  report.strayRefs = refTargets.filter((t) => !reached.has(t)).length;
  const entries: Array<{ key: number; value: PDFObject }> = [];
  numberTreeEntries(doc, dict(doc, root.get(N('ParentTree'))), entries);
  report.parentTreeKeys = entries.map((e) => e.key).sort((a, b) => a - b);
  const idTree = dict(doc, root.get(N('IDTree')));
  const names = arr(doc, idTree?.get(N('Names')));
  for (let i = 0; names && i + 1 < names.size(); i += 2) report.idNames.push(text(names.get(i)) ?? '?');
  return report;
}

export interface ThreadReport {
  /** Page index of each bead, in thread order. */
  beadPages: number[];
  /** next/prev links are consistent and form a circle. */
  consistent: boolean;
}

export function readThreads(doc: PDFDocument): ThreadReport[] {
  const pages = pageIndexByRef(doc);
  const out: ThreadReport[] = [];
  for (const entry of list(arr(doc, doc.catalog.get(N('Threads'))))) {
    const thread = dict(doc, entry);
    let current: PDFObject | undefined = thread?.get(N('F'));
    const first = current;
    const beads: PDFDict[] = [];
    const beadPages: number[] = [];
    let consistent = true;
    for (let guard = 0; current && guard < 10000; guard++) {
      const bead = dict(doc, current);
      if (!bead) {
        consistent = false;
        break;
      }
      beads.push(bead);
      const p = bead.get(N('P'));
      if (p instanceof PDFRef && pages.has(key(p))) beadPages.push(pages.get(key(p)) as number);
      else consistent = false;
      const next = bead.get(N('N'));
      const nextBead = dict(doc, next);
      const back = nextBead?.get(N('V'));
      if (!nextBead || !(back instanceof PDFRef) || !(current instanceof PDFRef) || key(back) !== key(current)) consistent = false;
      current = next;
      if (current instanceof PDFRef && first instanceof PDFRef && key(current) === key(first)) break;
    }
    out.push({ beadPages, consistent });
  }
  return out;
}
