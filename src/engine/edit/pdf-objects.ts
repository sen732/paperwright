/**
 * Small, defensive helpers over pdf-lib's low-level object model. Every
 * accessor tolerates missing, wrongly typed and cyclic structures, because the
 * editing engine runs on arbitrary (possibly hostile or damaged) PDFs.
 */

import {
  PDFArray,
  PDFDict,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFRef,
  PDFStream,
  PDFString,
  type PDFContext,
  type PDFObject,
} from 'pdf-lib';

export const N = (name: string): PDFName => PDFName.of(name);

/** Stable key for an indirect reference ("12 0 R"). */
export function refKey(ref: PDFRef): string {
  return `${ref.objectNumber} ${ref.generationNumber}`;
}

/** Follows an indirect reference (once; pdf-lib resolves chains). Missing targets give undefined. */
export function resolve(ctx: PDFContext, object: PDFObject | undefined): PDFObject | undefined {
  if (object === undefined) return undefined;
  if (object instanceof PDFRef) return ctx.lookup(object);
  return object;
}

export function dictOf(ctx: PDFContext, object: PDFObject | undefined): PDFDict | undefined {
  const r = resolve(ctx, object);
  if (r instanceof PDFDict) return r;
  if (r instanceof PDFStream) return r.dict;
  return undefined;
}

export function arrayOf(ctx: PDFContext, object: PDFObject | undefined): PDFArray | undefined {
  const r = resolve(ctx, object);
  return r instanceof PDFArray ? r : undefined;
}

export function nameOf(ctx: PDFContext, object: PDFObject | undefined): PDFName | undefined {
  const r = resolve(ctx, object);
  return r instanceof PDFName ? r : undefined;
}

export function numberOf(ctx: PDFContext, object: PDFObject | undefined): number | undefined {
  const r = resolve(ctx, object);
  return r instanceof PDFNumber ? r.asNumber() : undefined;
}

export function textOf(ctx: PDFContext, object: PDFObject | undefined): string | undefined {
  const r = resolve(ctx, object);
  if (r instanceof PDFString || r instanceof PDFHexString) {
    try {
      return r.decodeText();
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** Entries of an array as raw objects (references NOT followed). */
export function items(array: PDFArray | undefined): PDFObject[] {
  if (!array) return [];
  const out: PDFObject[] = [];
  for (let i = 0; i < array.size(); i++) {
    const v = array.get(i);
    if (v !== undefined) out.push(v);
  }
  return out;
}

export function isName(ctx: PDFContext, object: PDFObject | undefined, name: string): boolean {
  return nameOf(ctx, object) === N(name);
}

/**
 * Visits every object reachable from `roots`, following references, each
 * indirect object at most once. `visit` receives the object and, for indirect
 * objects, its reference.
 */
export function walkReachable(
  ctx: PDFContext,
  roots: PDFObject[],
  visit: (object: PDFObject, ref: PDFRef | undefined) => void,
): void {
  const seenRefs = new Set<string>();
  const seenDirect = new Set<PDFObject>();
  const stack: Array<{ object: PDFObject; ref: PDFRef | undefined }> = roots.map((object) => ({
    object,
    ref: undefined,
  }));
  while (stack.length > 0) {
    const entry = stack.pop();
    if (!entry) break;
    let { object, ref } = entry;
    if (object instanceof PDFRef) {
      const key = refKey(object);
      if (seenRefs.has(key)) continue;
      seenRefs.add(key);
      const target = ctx.lookup(object);
      if (target === undefined) continue;
      ref = object;
      object = target;
    } else if (seenDirect.has(object)) {
      continue;
    } else {
      seenDirect.add(object);
    }
    visit(object, ref);
    if (object instanceof PDFDict) {
      for (const [, value] of object.entries()) stack.push({ object: value, ref: undefined });
    } else if (object instanceof PDFStream) {
      for (const [, value] of object.dict.entries()) stack.push({ object: value, ref: undefined });
    } else if (object instanceof PDFArray) {
      for (const value of items(object)) stack.push({ object: value, ref: undefined });
    }
  }
}
