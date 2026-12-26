/**
 * Preparing a file for PDF/X in one undoable step (MASTER-VISION section 13). It does the parts that change nothing visible:
 *
 *  - a title (PDF/X requires one), the Trapped entry, the file identifier, and metadata that agrees with the document information;
 *  - a TrimBox for every page that has neither a TrimBox nor an ArtBox: the visible page, kept inside its BleedBox;
 *  - removes JavaScript and other actions, and attachments, which print files do not carry.
 *
 * Colours, transparency, fonts and the printing condition are decisions for the person, with their own tools; preflight names the
 * tool next to each finding. As with PDF/A, the PDF/X identification is never written: that would state a conformance which only
 * an independent validator can establish.
 */

import { PDFHexString, PDFName, type PDFDict, type PDFDocument } from 'pdf-lib';
import { PaperwrightError } from '../../shared/errors';
import { writeBox, readBox, type Rect } from './page-boxes';
import { applyPdfaAction } from './pdfa-fix';
import { applyPrintAction, visibleBox } from './print';
import { N, currentPages, dictOf, nameOf, textOf } from './pdf-objects';

export interface PdfxPreparation {
  /** Used only when the document has no title. */
  title?: string;
  /** Used only when the document does not say whether it is trapped. */
  trapped?: 'True' | 'False';
}

const bad = (why: string): PaperwrightError => new PaperwrightError('edit-invalid-selection', why);

function infoOf(doc: PDFDocument): PDFDict {
  const ctx = doc.context;
  let info = dictOf(ctx, ctx.trailerInfo.Info);
  if (!info) {
    info = ctx.obj({}) as PDFDict;
    ctx.trailerInfo.Info = ctx.register(info);
  }
  return info;
}

const clip = (a: Rect, b: Rect): Rect => ({ x0: Math.max(a.x0, b.x0), y0: Math.max(a.y0, b.y0), x1: Math.min(a.x1, b.x1), y1: Math.min(a.y1, b.y1) });

export function preparePdfx(doc: PDFDocument, options: PdfxPreparation): string[] {
  const ctx = doc.context;
  const out: string[] = [];
  const info = infoOf(doc);

  if (!textOf(ctx, info.get(N('Title')))?.trim()) {
    const title = options.title?.trim();
    if (!title) throw bad('PDF/X needs a document title; give one');
    info.set(N('Title'), PDFHexString.fromText(title));
    out.push(`Title set to "${title}".`);
  }
  const trapped = nameOf(ctx, info.get(PDFName.of('Trapped')))?.decodeText();
  if (trapped !== 'True' && trapped !== 'False') out.push(...applyPrintAction(doc, { type: 'set-trapped', value: options.trapped ?? 'False' }));

  let boxes = 0;
  currentPages(ctx, doc.catalog).forEach((p, i) => {
    if (readBox(ctx, p.node, 'TrimBox') || readBox(ctx, p.node, 'ArtBox')) return;
    const visible = visibleBox(ctx, p.node);
    const bleed = readBox(ctx, p.node, 'BleedBox');
    const trim = bleed ? clip(visible, bleed) : visible;
    if (trim.x1 - trim.x0 < 3 || trim.y1 - trim.y0 < 3) throw bad(`the boxes of page ${i + 1} do not overlap; set its TrimBox by hand`);
    writeBox(ctx, p.node, 'TrimBox', trim);
    boxes++;
  });
  if (boxes > 0) out.push(`TrimBox set to the visible page on ${boxes} page${boxes === 1 ? '' : 's'}.`);

  // the PDF/A preparation does the same work; its "nothing to do" answers are left out
  for (const type of ['strip-actions', 'remove-embedded-files', 'file-id', 'sync-metadata'] as const) {
    out.push(...applyPdfaAction(doc, { type }).filter((m) => !/^(No forbidden|The file has no|The file already)/.test(m)).map((m) => m.replace(/PDF\/A/g, 'PDF/X')));
  }
  return out;
}
