/**
 * Resources that nothing draws: pictures, forms, fonts, graphics states, patterns, shadings, colour spaces and property
 * lists that a page (or a form, or a comment's appearance) lists in its /Resources but whose content never names. They show
 * nothing, but they are still in the file: a picture an earlier editor "deleted" by no longer drawing it, a font that carried
 * words that were removed. `unusedResources` counts them; `dropUnusedResources` removes them.
 *
 * The check is deliberately conservative: a name used as an operand of any operation counts as used, a page whose content
 * cannot be read is left alone, and so is any page where a form or Type 3 font without resources of its own would fall back
 * on the page's.
 */

import { PDFArray, PDFDict, PDFName, PDFRawStream, PDFRef, PDFStream, decodePDFRawStream, type PDFContext, type PDFDocument, type PDFObject } from 'pdf-lib';
import { parseContent, type Token } from '../content/tokenizer';
import { N, dictOf, items, nameOf, resolve } from './pdf-objects';

const CATEGORIES = ['XObject', 'Font', 'ExtGState', 'Pattern', 'Shading', 'ColorSpace', 'Properties'] as const;

function namesIn(tokens: readonly Token[], into: Set<string>): void {
  for (const t of tokens) {
    if (t.t === 'name') into.add(t.v);
    else if (t.t === 'arr' || t.t === 'dict') namesIn(t.items, into);
  }
}

interface Scope {
  resources: PDFDict;
  /** The raw content of the scope, or null when it cannot be read. */
  content: Uint8Array[] | null;
  /** Where the (possibly shared) resource dictionary hangs: a page or a form stream's dictionary. */
  holder: PDFDict;
  inheritedResources: boolean;
}

function inheritedResources(ctx: PDFContext, leaf: PDFDict): { dict: PDFDict; inherited: boolean } | null {
  let node: PDFDict | undefined = leaf;
  for (let depth = 0; node && depth < 40; depth++) {
    const r = dictOf(ctx, node.get(N('Resources')));
    if (r) return { dict: r, inherited: node !== leaf };
    node = dictOf(ctx, node.get(N('Parent')));
  }
  return null;
}

function decoded(stream: PDFObject | undefined): Uint8Array | null {
  if (!(stream instanceof PDFRawStream)) return null;
  try {
    return decodePDFRawStream(stream).decode();
  } catch {
    return null;
  }
}

function usedNames(content: Uint8Array[]): { names: Set<string>; inlineImages: boolean } | null {
  const names = new Set<string>();
  let inlineImages = false;
  for (const bytes of content) {
    let ops;
    try {
      ops = parseContent(bytes);
    } catch {
      return null;
    }
    for (const op of ops) {
      if (op.op === 'BI') inlineImages = true;
      namesIn(op.args, names);
    }
  }
  return { names, inlineImages };
}

function run(doc: PDFDocument, apply: boolean): number {
  const ctx = doc.context;
  let count = 0;
  const seenForms = new Set<PDFObject>();
  const prune = (scope: Scope): void => {
    if (!scope.content || scope.inheritedResources) return;
    const used = usedNames(scope.content);
    if (!used) return;
    // A form or Type 3 font without resources of its own would use these: then nothing here can be judged.
    for (const category of ['XObject', 'Font'] as const) {
      const sub = dictOf(ctx, scope.resources.get(N(category)));
      if (!sub) continue;
      for (const [key, value] of sub.entries()) {
        if (!used.names.has(key.decodeText())) continue;
        const target = resolve(ctx, value);
        if (target instanceof PDFRawStream && nameOf(ctx, target.dict.get(N('Subtype')))?.decodeText() === 'Form' && !target.dict.has(N('Resources'))) return;
        if (target instanceof PDFDict && nameOf(ctx, target.get(N('Subtype')))?.decodeText() === 'Type3' && !target.has(N('Resources'))) return;
      }
    }
    let ownResources: PDFDict | null = null;
    for (const category of CATEGORIES) {
      if (category === 'ColorSpace' && used.inlineImages) continue;
      const sub = dictOf(ctx, scope.resources.get(N(category)));
      if (!sub) continue;
      const doomed = [...sub.keys()].filter((k) => !used.names.has(k.decodeText()));
      if (doomed.length === 0) continue;
      count += doomed.length;
      if (!apply) continue;
      if (!ownResources) {
        ownResources = PDFDict.withContext(ctx);
        for (const [k, v] of scope.resources.entries()) ownResources.set(k, v);
        scope.holder.set(N('Resources'), ownResources);
      }
      const copy = PDFDict.withContext(ctx);
      for (const [k, v] of sub.entries()) if (used.names.has(k.decodeText())) copy.set(k, v);
      ownResources.set(N(category), copy);
    }
  };
  const visitForm = (form: PDFObject | undefined, depth: number): void => {
    if (!(form instanceof PDFRawStream) || seenForms.has(form) || depth > 12) return;
    seenForms.add(form);
    if (nameOf(ctx, form.dict.get(N('Subtype')))?.decodeText() !== 'Form') return;
    const resources = dictOf(ctx, form.dict.get(N('Resources')));
    if (!resources) return;
    const data = decoded(form);
    // Nested forms first (they are found through the names this form draws, in its own resources).
    const used = data ? usedNames([data]) : null;
    const xo = dictOf(ctx, resources.get(N('XObject')));
    if (xo && used) for (const [key, value] of xo.entries()) if (used.names.has(key.decodeText())) visitForm(resolve(ctx, value), depth + 1);
    prune({ resources, content: data ? [data] : null, holder: form.dict, inheritedResources: false });
  };
  for (const page of doc.getPages()) {
    const leaf = page.node;
    const found = inheritedResources(ctx, leaf);
    const contents = resolve(ctx, leaf.get(N('Contents')));
    const list: PDFObject[] = contents instanceof PDFArray ? items(contents) : contents ? [contents] : [];
    const streams = list.map((e) => decoded(resolve(ctx, e)));
    const content = streams.every((s): s is Uint8Array => s !== null) ? (streams as Uint8Array[]) : null;
    if (found) {
      const used = content ? usedNames(content) : null;
      const xo = dictOf(ctx, found.dict.get(N('XObject')));
      if (xo && used) for (const [key, value] of xo.entries()) if (used.names.has(key.decodeText())) visitForm(resolve(ctx, value), 0);
      prune({ resources: found.dict, content, holder: leaf, inheritedResources: found.inherited });
    }
    // Appearances of comments and form fields.
    for (const entry of items(resolve(ctx, leaf.get(N('Annots'))) instanceof PDFArray ? (resolve(ctx, leaf.get(N('Annots'))) as PDFArray) : undefined)) {
      const ap = dictOf(ctx, dictOf(ctx, entry)?.get(N('AP')));
      const normal = ap ? resolve(ctx, ap.get(N('N'))) : undefined;
      if (normal instanceof PDFRawStream) visitForm(normal, 0);
      else if (normal instanceof PDFDict) for (const [, v] of normal.entries()) visitForm(resolve(ctx, v), 0);
    }
  }
  void PDFName;
  void PDFRef;
  void PDFStream;
  return count;
}

/** How many unused entries the document's resources list. */
export const unusedResources = (doc: PDFDocument): number => run(doc, false);
/** Removes them (the objects only they used are dropped when the file is written). Returns how many. */
export const dropUnusedResources = (doc: PDFDocument): number => run(doc, true);
