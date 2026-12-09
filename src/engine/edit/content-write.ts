/** Writing changed content streams back to a page, and the resource bookkeeping that goes with it. */

import { PDFArray, PDFDict, PDFName, PDFRef, type PDFContext, type PDFObject } from 'pdf-lib';
import { parseContent } from '../content/tokenizer';
import type { ContentStream } from '../content/text-runs';
import { N, dictOf, items, resolve } from './pdf-objects';

/**
 * Replaces the given streams of a page with new ones. Each is written as a new object, so a stream that another page
 * shares is never changed under it; the page's /Contents then points at the new objects.
 */
export function writeContentStreams(ctx: PDFContext, leaf: PDFDict, streams: readonly ContentStream[], changed: ReadonlyMap<number, Uint8Array>): void {
  const contents = resolve(ctx, leaf.get(N('Contents')));
  const original: PDFObject[] = contents instanceof PDFArray ? items(contents) : [leaf.get(N('Contents')) as PDFObject];
  const next = original.map((entry) => {
    const index = streams.findIndex((s) => s.ref && entry instanceof PDFRef && s.ref.objectNumber === entry.objectNumber && s.ref.generationNumber === entry.generationNumber);
    const bytes = index >= 0 ? changed.get(index) : undefined;
    return bytes ? ctx.register(ctx.flateStream(bytes)) : entry;
  });
  leaf.set(N('Contents'), next.length === 1 ? (next[0] as PDFObject) : ctx.obj(next));
}

/** A private copy of one level of a dictionary, so that adding to it cannot change pages that share the original. */
function privateCopy(ctx: PDFContext, dict: PDFDict | undefined): PDFDict {
  const copy = PDFDict.withContext(ctx);
  if (dict) for (const [k, v] of dict.entries()) copy.set(k, v);
  return copy;
}

export function privatePageResources(ctx: PDFContext, page: PDFDict): PDFDict {
  const resources = privateCopy(ctx, dictOf(ctx, page.get(N('Resources'))));
  page.set(N('Resources'), resources);
  return resources;
}

export function privateSubDict(ctx: PDFContext, resources: PDFDict, key: string): PDFDict {
  const sub = privateCopy(ctx, dictOf(ctx, resources.get(N(key))));
  resources.set(N(key), sub);
  return sub;
}

export function freshName(dict: PDFDict, prefix: string): PDFName {
  for (let i = 1; ; i++) {
    const name = N(`${prefix}${i}`);
    if (!dict.has(name)) return name;
  }
}

/** True when some `Do` in the streams still draws the named XObject. */
export function xobjectStillUsed(streams: ReadonlyArray<{ bytes: Uint8Array }>, name: string): boolean {
  return streams.some((s) => parseContent(s.bytes).some((op) => op.op === 'Do' && op.args[0]?.t === 'name' && op.args[0].v === name));
}

/** True when any operation in the streams names the resource (a pattern in `scn`, a shading in `sh`, a graphics state in `gs`, ...). */
export function resourceNameStillUsed(streams: ReadonlyArray<{ bytes: Uint8Array }>, name: string): boolean {
  return streams.some((s) => parseContent(s.bytes).some((op) => op.args.some((a) => a.t === 'name' && a.v === name)));
}
