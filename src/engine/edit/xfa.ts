/**
 * XFA forms (MASTER-VISION section 7: "Investigate XFA support and document the actual compatibility level").
 *
 * An XFA form is a second description of a form, in XML, kept beside the PDF's own pages and fields. Paperwright never draws or
 * runs it: it is a deprecated format (removed in PDF 2.0) that can carry scripts and connections to servers. There are two kinds:
 *
 *  - 'copy' (static or hybrid forms): the PDF has ordinary pages and fields as well, and the XFA describes the same form.
 *    Everything works on the ordinary ones. Programs that do read XFA, though, show the XFA instead of the pages, so after a
 *    change they would still show the old values and the old pages. The copy is therefore removed by the first change that it
 *    would contradict, and the person is told. The ordinary form then is the only one, in every program.
 *  - 'only' (dynamic forms): the pages hold just a "please wait" or "update your reader" note, and the form exists only in the
 *    XFA. It cannot be filled in here; it is never removed, and the person is told when the file is opened.
 */

import { PDFBool, PDFDict, PDFName, type PDFContext, type PDFDocument, type PDFObject } from 'pdf-lib';
import { N, arrayOf, dictOf, items, nameOf, resolve } from './pdf-objects';
import type { EditOperation, EditWarning } from './types';

export type XfaLevel = 'none' | 'copy' | 'only';

/** Whether the form has a field of its own that can be filled in (a signature field alone is not one). */
function hasOwnField(ctx: PDFContext, fields: PDFObject | undefined, inherited: string | undefined, seen: Set<PDFDict>): boolean {
  for (const o of items(arrayOf(ctx, fields))) {
    const field = dictOf(ctx, o);
    if (!field || seen.has(field)) continue;
    seen.add(field);
    const type = nameOf(ctx, field.get(N('FT')))?.decodeText() ?? inherited;
    if (type && type !== 'Sig') return true;
    if (hasOwnField(ctx, field.get(N('Kids')), type, seen)) return true;
  }
  return false;
}

export function xfaLevel(doc: PDFDocument): XfaLevel {
  const ctx = doc.context;
  const form = dictOf(ctx, doc.catalog.get(N('AcroForm')));
  if (!form || resolve(ctx, form.get(N('XFA'))) === undefined) return 'none';
  if (resolve(ctx, doc.catalog.get(N('NeedsRendering'))) === PDFBool.True) return 'only';
  return hasOwnField(ctx, form.get(N('Fields')), undefined, new Set()) ? 'copy' : 'only';
}

/** Changes that neither a page nor a field shows, so the XFA copy stays right. */
const HARMLESS = new Set<EditOperation['kind']>(['set-protection', 'clear-protection', 'attachment-add', 'attachment-remove', 'portfolio', 'bookmarks', 'destinations', 'page-labels', 'pdfa', 'optimize', 'annotate', 'edit-annotation', 'delete-annotation', 'import-comments', 'measure']);
const FORM_CHANGES = new Set<EditOperation['kind']>(['fill-form', 'import-form-data', 'add-form-field', 'edit-form-field', 'delete-form-field', 'flatten-form', 'form-tab-order']);

export const XFA_ONLY_MESSAGE = 'This form exists only as an XFA form, an older format that Paperwright does not run. It can be filled in with Adobe Acrobat or Reader.';

/** Called before a change is made. Returns why the change is refused, or null. */
export function prepareXfa(doc: PDFDocument, op: EditOperation, warnings: EditWarning[]): string | null {
  const level = xfaLevel(doc);
  if (level === 'none') return null;
  if (level === 'only') return FORM_CHANGES.has(op.kind) ? XFA_ONLY_MESSAGE : null;
  if (HARMLESS.has(op.kind)) return null;
  removeXfa(doc);
  warnings.push({ code: 'xfa-removed', message: 'This form also carried an XFA copy of itself, which some programs show instead of the pages and which would still show the old content. The copy was removed; the form and its values stay.' });
  return null;
}

export function removeXfa(doc: PDFDocument): void {
  dictOf(doc.context, doc.catalog.get(PDFName.of('AcroForm')))?.delete(N('XFA'));
}
