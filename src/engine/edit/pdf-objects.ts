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
  /** Objects for which this returns true are neither visited nor followed. */
  skip?: (object: PDFObject) => boolean,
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
    if (skip?.(object)) continue;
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

/**
 * For each target object reference, the shortest route from the roots to it, as a readable chain of
 * dictionary keys and array positions (for example `Catalog > Outlines > First > SE > Pg`). Only structure
 * names and object numbers appear, never document content, so a result is safe to share in a bug report.
 * Used to explain exactly why an edit was refused.
 */
export function findReferencePaths(
  ctx: PDFContext,
  roots: ReadonlyArray<{ label: string; object: PDFObject }>,
  targets: ReadonlySet<string>,
  limit = 5,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const queue: Array<{ object: PDFObject; path: string }> = roots.map((r) => ({ object: r.object, path: r.label }));
  const seenDirect = new Set<PDFObject>();
  for (let head = 0; head < queue.length && out.length < limit; head++) {
    const { object, path } = queue[head] as { object: PDFObject; path: string };
    let value: PDFObject | undefined = object;
    let here = path;
    if (value instanceof PDFRef) {
      const key = refKey(value);
      if (targets.has(key)) {
        out.push(`${path} -> page object ${key}`);
        continue;
      }
      if (seen.has(key)) continue;
      seen.add(key);
      here = `${path} [${key}]`;
      value = ctx.lookup(value);
    } else if (seenDirect.has(value)) {
      continue;
    } else {
      seenDirect.add(value);
    }
    if (value instanceof PDFStream) value = value.dict;
    if (value instanceof PDFDict) {
      for (const [k, v] of value.entries()) queue.push({ object: v, path: `${here} > ${k.decodeText()}` });
    } else if (value instanceof PDFArray) {
      for (let i = 0; i < value.size(); i++) {
        const v = value.get(i);
        if (v !== undefined) queue.push({ object: v, path: `${here} > [${i}]` });
      }
    }
  }
  return out;
}

/**
 * The page leaves of the document as the page tree stands NOW, in order. pdf-lib's `getPages()` reads a cached
 * view that does not follow a tree rebuilt by hand (it can even come back empty), so every repair that runs
 * after the page tree was rebuilt must use this instead.
 */
export function currentPages(ctx: PDFContext, catalog: PDFDict): Array<{ ref: PDFRef; node: PDFDict }> {
  const out: Array<{ ref: PDFRef; node: PDFDict }> = [];
  const seen = new Set<PDFDict>();
  const visit = (value: PDFObject | undefined, ref: PDFRef | undefined): void => {
    const node = dictOf(ctx, value);
    if (!node || seen.has(node)) return;
    seen.add(node);
    const kids = arrayOf(ctx, node.get(PDFName.of('Kids')));
    if (kids) {
      for (const kid of items(kids)) visit(kid, kid instanceof PDFRef ? kid : undefined);
    } else if (ref) {
      out.push({ ref, node });
    }
  };
  const root = catalog.get(PDFName.of('Pages'));
  visit(root, root instanceof PDFRef ? root : undefined);
  return out;
}
