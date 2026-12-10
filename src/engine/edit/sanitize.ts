/**
 * Hidden data: what a PDF carries besides what the pages show. `inspectHidden` lists it; `sanitizeDocument` removes the kinds
 * the reader chooses (document information and XMP metadata, attachments, JavaScript, page thumbnails, comments, bookmarks).
 * Removal deletes the entries, and the objects only they used are dropped when the file is written.
 */

import { PDFArray, PDFDict, PDFName, PDFRawStream, PDFRef, PDFStream, type PDFContext, type PDFDocument, type PDFObject } from 'pdf-lib';
import { dropUnusedResources, unusedResources } from './unused-resources';
import { N, arrayOf, dictOf, items, nameOf, resolve } from './pdf-objects';

export interface SanitizeOptions {
  metadata: boolean;
  attachments: boolean;
  javascript: boolean;
  thumbnails: boolean;
  comments: boolean;
  bookmarks: boolean;
  /** Pictures, forms, fonts and other resources that no page, form or comment draws. */
  unusedResources?: boolean;
}
export type HiddenKind = keyof SanitizeOptions;
export interface HiddenItem {
  kind: HiddenKind;
  label: string;
  count: number;
}

const INFO_KEYS = ['Title', 'Author', 'Subject', 'Keywords', 'Creator', 'Producer', 'CreationDate', 'ModDate', 'Trapped'];

function catalogOf(doc: PDFDocument): PDFDict {
  return doc.catalog;
}
const isJavaScriptAction = (ctx: PDFContext, action: PDFObject | undefined): boolean => {
  const d = dictOf(ctx, action);
  return !!d && nameOf(ctx, d.get(N('S')))?.decodeText() === 'JavaScript';
};

function actionDicts(ctx: PDFContext, owner: PDFDict | undefined): Array<{ holder: PDFDict; key: PDFName }> {
  const out: Array<{ holder: PDFDict; key: PDFName }> = [];
  if (!owner) return out;
  if (isJavaScriptAction(ctx, owner.get(N('A')))) out.push({ holder: owner, key: N('A') });
  const aa = dictOf(ctx, owner.get(N('AA')));
  if (aa) for (const [key, value] of aa.entries()) if (isJavaScriptAction(ctx, value)) out.push({ holder: aa, key });
  return out;
}

function metadataStreams(ctx: PDFContext): Array<{ holder: PDFDict }> {
  const out: Array<{ holder: PDFDict }> = [];
  for (const [, object] of ctx.enumerateIndirectObjects()) {
    const dict = object instanceof PDFDict ? object : object instanceof PDFStream ? object.dict : undefined;
    if (!dict) continue;
    const meta = resolve(ctx, dict.get(N('Metadata')));
    if (meta instanceof PDFStream || meta instanceof PDFRawStream) out.push({ holder: dict });
  }
  const trailerCatalog = dictOf(ctx, ctx.trailerInfo.Root);
  void trailerCatalog;
  return out;
}

function infoDict(doc: PDFDocument): PDFDict | undefined {
  return dictOf(doc.context, doc.context.trailerInfo.Info);
}

function treeCount(ctx: PDFContext, node: PDFDict | undefined, depth = 0): number {
  if (!node || depth > 20) return 0;
  const names = arrayOf(ctx, node.get(N('Names')));
  let n = names ? Math.floor(names.size() / 2) : 0;
  for (const kid of items(arrayOf(ctx, node.get(N('Kids'))))) n += treeCount(ctx, dictOf(ctx, kid), depth + 1);
  return n;
}

export function inspectHidden(doc: PDFDocument): HiddenItem[] {
  const ctx = doc.context;
  const catalog = catalogOf(doc);
  const out: HiddenItem[] = [];
  const info = infoDict(doc);
  const filled = info ? INFO_KEYS.filter((k) => info.has(N(k))).length + [...info.keys()].filter((k) => !INFO_KEYS.includes(k.decodeText())).length : 0;
  const xmp = metadataStreams(ctx).length;
  if (filled + xmp > 0) out.push({ kind: 'metadata', label: `Document information (${filled} entr${filled === 1 ? 'y' : 'ies'}) and ${xmp} metadata stream${xmp === 1 ? '' : 's'}`, count: filled + xmp });
  const names = dictOf(ctx, catalog.get(N('Names')));
  const files = treeCount(ctx, dictOf(ctx, names?.get(N('EmbeddedFiles'))));
  let attachedNotes = 0;
  let comments = 0;
  let thumbs = 0;
  let scripts = treeCount(ctx, dictOf(ctx, names?.get(N('JavaScript'))));
  if (isJavaScriptAction(ctx, catalog.get(N('OpenAction')))) scripts++;
  scripts += actionDicts(ctx, catalog).length;
  for (const page of doc.getPages()) {
    if (page.node.has(N('Thumb'))) thumbs++;
    scripts += actionDicts(ctx, page.node).length;
    for (const entry of items(arrayOf(ctx, page.node.get(N('Annots'))))) {
      const annot = dictOf(ctx, entry);
      if (!annot) continue;
      const subtype = nameOf(ctx, annot.get(N('Subtype')))?.decodeText();
      scripts += actionDicts(ctx, annot).length;
      if (subtype === 'FileAttachment') attachedNotes++;
      else if (subtype !== 'Link' && subtype !== 'Widget' && subtype !== 'Popup') comments++;
    }
  }
  if (files + attachedNotes > 0) out.push({ kind: 'attachments', label: `${files + attachedNotes} attached file${files + attachedNotes === 1 ? '' : 's'}`, count: files + attachedNotes });
  if (scripts > 0) out.push({ kind: 'javascript', label: `${scripts} JavaScript action${scripts === 1 ? '' : 's'}`, count: scripts });
  if (thumbs > 0) out.push({ kind: 'thumbnails', label: `${thumbs} page thumbnail${thumbs === 1 ? '' : 's'}`, count: thumbs });
  if (comments > 0) out.push({ kind: 'comments', label: `${comments} comment${comments === 1 ? '' : 's'} and mark${comments === 1 ? '' : 's'}`, count: comments });
  const outlines = dictOf(ctx, catalog.get(N('Outlines')));
  if (outlines) out.push({ kind: 'bookmarks', label: 'Bookmarks', count: 1 });
  const unused = unusedResources(doc);
  if (unused > 0) out.push({ kind: 'unusedResources', label: `${unused} unused picture${unused === 1 ? '' : 's'}, font${unused === 1 ? '' : 's'} or other resource${unused === 1 ? '' : 's'} that nothing draws (they show nothing but can still hold content that was "deleted")`, count: unused });
  return out;
}

/** Removes the chosen kinds. Returns how many entries were removed per kind. */
export function sanitizeDocument(doc: PDFDocument, options: SanitizeOptions): Partial<Record<HiddenKind, number>> {
  const ctx = doc.context;
  const catalog = catalogOf(doc);
  const removed: Partial<Record<HiddenKind, number>> = {};
  const bump = (kind: HiddenKind, n = 1): void => {
    removed[kind] = (removed[kind] ?? 0) + n;
  };
  if (options.metadata) {
    const info = infoDict(doc);
    if (info) for (const key of [...info.keys()]) (info.delete(key), bump('metadata'));
    for (const { holder } of metadataStreams(ctx)) (holder.delete(N('Metadata')), bump('metadata'));
    catalog.delete(N('PieceInfo'));
    for (const page of doc.getPages()) page.node.delete(N('PieceInfo'));
  }
  if (options.attachments) {
    const names = dictOf(ctx, catalog.get(N('Names')));
    if (names?.has(N('EmbeddedFiles'))) (bump('attachments', Math.max(1, treeCount(ctx, dictOf(ctx, names.get(N('EmbeddedFiles')))))), names.delete(N('EmbeddedFiles')));
    catalog.delete(N('AF'));
  }
  if (options.javascript) {
    const names = dictOf(ctx, catalog.get(N('Names')));
    if (names?.has(N('JavaScript'))) (bump('javascript', Math.max(1, treeCount(ctx, dictOf(ctx, names.get(N('JavaScript')))))), names.delete(N('JavaScript')));
    if (isJavaScriptAction(ctx, catalog.get(N('OpenAction')))) (catalog.delete(N('OpenAction')), bump('javascript'));
    for (const { holder, key } of actionDicts(ctx, catalog)) (holder.delete(key), bump('javascript'));
  }
  for (const page of doc.getPages()) {
    if (options.thumbnails && page.node.has(N('Thumb'))) (page.node.delete(N('Thumb')), bump('thumbnails'));
    if (options.javascript) for (const { holder, key } of actionDicts(ctx, page.node)) (holder.delete(key), bump('javascript'));
    const annots = arrayOf(ctx, page.node.get(N('Annots')));
    if (!annots) continue;
    const keep: PDFObject[] = [];
    for (const entry of items(annots)) {
      const annot = dictOf(ctx, entry);
      if (!annot) {
        keep.push(entry);
        continue;
      }
      const subtype = nameOf(ctx, annot.get(N('Subtype')))?.decodeText();
      if (options.javascript) for (const { holder, key } of actionDicts(ctx, annot)) (holder.delete(key), bump('javascript'));
      if (options.attachments && subtype === 'FileAttachment') {
        bump('attachments');
        continue;
      }
      if (options.comments && subtype !== 'Link' && subtype !== 'Widget' && subtype !== 'FileAttachment') {
        if (subtype !== 'Popup') bump('comments');
        continue;
      }
      keep.push(entry);
    }
    if (keep.length !== annots.size()) {
      if (keep.length > 0) page.node.set(N('Annots'), ctx.obj(keep));
      else page.node.delete(N('Annots'));
    }
  }
  if (options.bookmarks && catalog.has(N('Outlines'))) {
    catalog.delete(N('Outlines'));
    bump('bookmarks');
  }
  if (options.unusedResources) {
    const n = dropUnusedResources(doc);
    if (n > 0) bump('unusedResources', n);
  }
  void PDFArray;
  void PDFRef;
  return removed;
}
