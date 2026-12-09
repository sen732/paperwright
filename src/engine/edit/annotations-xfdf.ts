/**
 * Comments in and out as XFDF (ISO 19444-1), the XML form Acrobat and other readers use to move comments between files.
 * Export writes the comment kinds Paperwright draws (highlight, underline, strikeout, squiggly, note, text box, rectangle,
 * ellipse, line/arrow, freehand) with page-space coordinates. Import reads the same kinds and turns them into annotations with
 * appearances; elements it does not support (stamps, carets, polygons, file attachments, replies, rich text formatting) are
 * listed as skipped, never silently dropped. Nothing in the file is run or followed.
 */

import { type PDFContext, type PDFDict, type PDFDocument } from 'pdf-lib';
import { visibleBox } from './page-boxes';
import { userToDisplay } from './annotations';
import { N, arrayOf, dictOf, items, nameOf, numberOf, textOf } from './pdf-objects';
import type { AnnotationKind, AnnotationSpec } from './types';
import { escapeXml, parseXml, type XmlNode } from './xml-lite';

const SUBTYPE_TO_ELEMENT: Record<string, string> = {
  Highlight: 'highlight',
  Underline: 'underline',
  StrikeOut: 'strikeout',
  Squiggly: 'squiggly',
  Text: 'text',
  FreeText: 'freetext',
  Square: 'square',
  Circle: 'circle',
  Line: 'line',
  Ink: 'ink',
};
const MARKUP = new Set(['highlight', 'underline', 'strikeout', 'squiggly']);
const f = (n: number): string => String(Math.round(n * 10000) / 10000);
const hex = (c: number): string => Math.round(Math.max(0, Math.min(1, c)) * 255).toString(16).padStart(2, '0');

export interface XfdfExport {
  xml: string;
  exported: number;
  /** Comments of kinds this export does not write. */
  skipped: Array<{ page: number; subtype: string }>;
}

function numbers(ctx: PDFContext, value: ReturnType<PDFDict['get']>): number[] {
  return items(arrayOf(ctx, value)).map((v) => numberOf(ctx, v) ?? Number.NaN);
}

/** All comments of the document as an XFDF file. `source` is the document's name, written as the file reference. */
export function exportCommentsXfdf(doc: PDFDocument, source?: string): XfdfExport {
  const ctx = doc.context;
  const out: string[] = [];
  const skipped: XfdfExport['skipped'] = [];
  doc.getPages().forEach((page, pageIndex) => {
    for (const entry of items(arrayOf(ctx, page.node.get(N('Annots'))))) {
      const annot = dictOf(ctx, entry);
      if (!annot) continue;
      const subtype = nameOf(ctx, annot.get(N('Subtype')))?.decodeText() ?? '';
      if (['Link', 'Widget', 'Popup', ''].includes(subtype)) continue;
      const element = SUBTYPE_TO_ELEMENT[subtype];
      if (!element || annot.has(N('IRT'))) {
        skipped.push({ page: pageIndex, subtype: annot.has(N('IRT')) ? `${subtype} (reply)` : subtype });
        continue;
      }
      const rect = numbers(ctx, annot.get(N('Rect')));
      if (rect.length !== 4 || rect.some((n) => !Number.isFinite(n))) {
        skipped.push({ page: pageIndex, subtype });
        continue;
      }
      const attrs: Array<[string, string]> = [['page', String(pageIndex)]];
      const nm = textOf(ctx, annot.get(N('NM')));
      if (nm) attrs.push(['name', nm]);
      attrs.push(['rect', [Math.min(rect[0]!, rect[2]!), Math.min(rect[1]!, rect[3]!), Math.max(rect[0]!, rect[2]!), Math.max(rect[1]!, rect[3]!)].map(f).join(',')]);
      const c = numbers(ctx, annot.get(N('C')));
      if (c.length === 3 && c.every(Number.isFinite)) attrs.push(['color', `#${hex(c[0]!)}${hex(c[1]!)}${hex(c[2]!)}`]);
      const ca = numberOf(ctx, annot.get(N('CA')));
      if (ca !== undefined && ca < 1) attrs.push(['opacity', f(ca)]);
      const title = textOf(ctx, annot.get(N('T')));
      if (title) attrs.push(['title', title]);
      const date = textOf(ctx, annot.get(N('M')));
      if (date) attrs.push(['date', date]);
      const created = textOf(ctx, annot.get(N('CreationDate')));
      if (created) attrs.push(['creationdate', created]);
      attrs.push(['flags', 'print']);
      let body = '';
      if (MARKUP.has(element)) {
        const quads = numbers(ctx, annot.get(N('QuadPoints')));
        if (quads.length === 0 || quads.length % 8 !== 0 || quads.some((n) => !Number.isFinite(n))) {
          skipped.push({ page: pageIndex, subtype });
          continue;
        }
        attrs.push(['coords', quads.map(f).join(',')]);
      } else if (element === 'text') attrs.push(['icon', 'Note']);
      else if (element === 'line') {
        const l = numbers(ctx, annot.get(N('L')));
        if (l.length !== 4 || l.some((n) => !Number.isFinite(n))) {
          skipped.push({ page: pageIndex, subtype });
          continue;
        }
        attrs.push(['start', `${f(l[0]!)},${f(l[1]!)}`], ['end', `${f(l[2]!)},${f(l[3]!)}`]);
        const le = items(arrayOf(ctx, annot.get(N('LE')))).map((v) => nameOf(ctx, v)?.decodeText() ?? 'None');
        attrs.push(['head', le[0] ?? 'None'], ['tail', le[1] ?? 'None']);
      } else if (element === 'ink') {
        const lists = items(arrayOf(ctx, annot.get(N('InkList')))).map((l) => numbers(ctx, l));
        if (lists.length === 0 || lists.some((l) => l.length < 4 || l.length % 2 !== 0 || l.some((n) => !Number.isFinite(n)))) {
          skipped.push({ page: pageIndex, subtype });
          continue;
        }
        body += `<inklist>${lists.map((l) => `<gesture>${l.reduce<string[]>((acc, v, i) => (i % 2 === 0 ? [...acc, `${f(v)},`] : [...acc.slice(0, -1), `${acc[acc.length - 1]}${f(v)}`]), []).join(';')}</gesture>`).join('')}</inklist>`;
      }
      if (['square', 'circle', 'line', 'ink', 'underline', 'squiggly'].includes(element)) {
        const bs = dictOf(ctx, annot.get(N('BS')));
        const w = bs ? numberOf(ctx, bs.get(N('W'))) : undefined;
        if (w !== undefined) attrs.push(['width', f(w)]);
      }
      if (element === 'freetext') {
        if (nameOf(ctx, annot.get(N('IT')))?.decodeText() === 'FreeTextCallout') {
          const cl = numbers(ctx, annot.get(N('CL')));
          if (cl.length >= 4 && cl.every(Number.isFinite)) {
            attrs.push(['intent', 'FreeTextCallout'], ['callout', cl.map(f).join(',')]);
            const rd = numbers(ctx, annot.get(N('RD')));
            if (rd.length === 4 && rd.every(Number.isFinite)) attrs.push(['fringe', rd.map(f).join(',')]);
          }
        }
        const da = textOf(ctx, annot.get(N('DA')));
        if (da) body += `<defaultappearance>${escapeXml(da)}</defaultappearance>`;
      }
      const contents = textOf(ctx, annot.get(N('Contents')));
      if (contents) body += `<contents>${escapeXml(contents)}</contents>`;
      out.push(`<${element} ${attrs.map(([k, v]) => `${k}="${escapeXml(v)}"`).join(' ')}>${body}</${element}>`);
    }
  });
  const file = source ? `<f href="${escapeXml(source)}"/>\n` : '';
  return {
    xml: `<?xml version="1.0" encoding="UTF-8"?>\n<xfdf xmlns="http://ns.adobe.com/xfdf/" xml:space="preserve">\n${file}<annots>\n${out.join('\n')}${out.length ? '\n' : ''}</annots>\n</xfdf>\n`,
    exported: out.length,
    skipped,
  };
}

// ------------------------------- reading --------------------------------

export interface ImportedComment {
  page: number;
  spec: AnnotationSpec;
}
export interface XfdfImport {
  comments: ImportedComment[];
  skipped: Array<{ page: number | null; element: string; reason: string }>;
}
/** How a page is shown: its visible box and rotation, used to turn page-space numbers into positions on the displayed page. */
export interface PageGeometry {
  crop: { x0: number; y0: number; x1: number; y1: number };
  rotation: number;
}

const ELEMENT_KIND: Record<string, AnnotationKind> = { highlight: 'highlight', underline: 'underline', strikeout: 'strikeout', squiggly: 'squiggly', text: 'note', freetext: 'freetext', square: 'square', circle: 'circle', line: 'line', ink: 'ink' };
const IGNORED = new Set(['popup', 'link']);

const list = (s: string | undefined): number[] | null => {
  if (s === undefined) return null;
  const parts = s.split(/[\s,;]+/).filter((x) => x !== '');
  const nums = parts.map(Number);
  return nums.every((v) => Number.isFinite(v) && Math.abs(v) <= 1e6) && nums.length > 0 ? nums : null;
};
const textOfChild = (node: XmlNode, name: string): string | undefined => node.children.find((c) => c.name === name)?.text;

function colour(s: string | undefined, fallback: { r: number; g: number; b: number }): { r: number; g: number; b: number } {
  const m = /^#([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})$/.exec(s ?? '');
  return m ? { r: parseInt(m[1]!, 16) / 255, g: parseInt(m[2]!, 16) / 255, b: parseInt(m[3]!, 16) / 255 } : fallback;
}

export function parseCommentsXfdf(text: string, pageCount: number, geometry: (page: number) => PageGeometry): XfdfImport {
  const root = parseXml(text);
  if (root.name !== 'xfdf') throw new Error('not-xfdf');
  const result: XfdfImport = { comments: [], skipped: [] };
  const annots = root.children.find((c) => c.name === 'annots');
  if (!annots) return result;
  if (annots.children.length > 20000) throw new Error('too-many');
  for (const node of annots.children) {
    const element = node.name;
    if (IGNORED.has(element)) continue;
    const kind = ELEMENT_KIND[element];
    const page = /^\d+$/.test(node.attrs['page'] ?? '') ? Number(node.attrs['page']) : null;
    const skip = (reason: string): void => void result.skipped.push({ page, element, reason });
    if (!kind) {
      skip('this kind of comment is not supported');
      continue;
    }
    if (node.attrs['inreplyto']) {
      skip('replies are not supported');
      continue;
    }
    if (page === null || page >= pageCount) {
      skip('it is on a page this document does not have');
      continue;
    }
    const { crop, rotation } = geometry(page);
    const disp = (x: number, y: number): { x: number; y: number } => userToDisplay(crop, rotation, { x, y });
    const boxOf = (pts: Array<{ x: number; y: number }>): { x: number; y: number; width: number; height: number } => {
      const xs = pts.map((p) => p.x);
      const ys = pts.map((p) => p.y);
      return { x: Math.min(...xs), y: Math.min(...ys), width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) };
    };
    const rect = list(node.attrs['rect']);
    const rectBox = rect && rect.length === 4 ? boxOf([disp(rect[0]!, rect[1]!), disp(rect[2]!, rect[3]!)]) : null;
    const defaultColour = kind === 'highlight' ? { r: 1, g: 1, b: 0 } : { r: 1, g: 0, b: 0 };
    const contents = (textOfChild(node, 'contents') ?? '').slice(0, 20000);
    const opacity = Number(node.attrs['opacity'] ?? 1);
    const width = Number(node.attrs['width'] ?? Number.NaN);
    const spec: AnnotationSpec = {
      kind,
      color: colour(node.attrs['color'], defaultColour),
      opacity: opacity > 0 && opacity <= 1 ? opacity : 1,
      contents,
      author: (node.attrs['title'] ?? '').slice(0, 200),
      ...(node.attrs['name'] && node.attrs['name'].length <= 200 ? { id: node.attrs['name'] } : {}),
      ...(width > 0 && width <= 100 ? { width } : {}),
    };
    if (MARKUP.has(element)) {
      const coords = list(node.attrs['coords']);
      if (coords && coords.length % 8 === 0) {
        const rects = [];
        for (let i = 0; i < coords.length; i += 8) rects.push(boxOf([0, 2, 4, 6].map((k) => disp(coords[i + k]!, coords[i + k + 1]!))));
        spec.rects = rects;
      } else if (rectBox) spec.rects = [rectBox];
      else {
        skip('it has no position');
        continue;
      }
    } else if (kind === 'note') {
      if (!rectBox) {
        skip('it has no position');
        continue;
      }
      spec.rects = [{ x: rectBox.x, y: rectBox.y, width: 20, height: 20 }];
    } else if (kind === 'freetext') {
      if (!rectBox) {
        skip('it has no position');
        continue;
      }
      if (rotation !== 0) {
        skip('text boxes cannot be added to a rotated page yet');
        continue;
      }
      // A callout: the text box (the rectangle without its callout-line margin) and the point the line ends at.
      const callout = node.attrs['intent'] === 'FreeTextCallout' ? list(node.attrs['callout']) : null;
      if (callout && (callout.length === 4 || callout.length === 6)) {
        spec.kind = 'callout';
        spec.points = [disp(callout[0]!, callout[1]!)];
        const fringe = list(node.attrs['fringe']);
        spec.rects = [fringe && fringe.length === 4 ? boxOf([disp(rect![0]! + fringe[0]!, rect![1]! + fringe[1]!), disp(rect![2]! - fringe[2]!, rect![3]! - fringe[3]!)]) : rectBox];
      } else spec.rects = [rectBox];
      const size = /\s(\d+(?:\.\d+)?)\s+Tf/.exec(textOfChild(node, 'defaultappearance') ?? '');
      const fs = size ? Number(size[1]) : 12;
      if (fs >= 4 && fs <= 200) spec.fontSize = fs;
    } else if (kind === 'square' || kind === 'circle') {
      if (!rectBox) {
        skip('it has no position');
        continue;
      }
      // The comment's box includes half the stroke width on every side, which is added again when the shape is drawn.
      const inset = (spec.width ?? 1.5) / 2;
      spec.rects = [rectBox.width > 2 * inset + 1 && rectBox.height > 2 * inset + 1 ? { x: rectBox.x + inset, y: rectBox.y + inset, width: rectBox.width - 2 * inset, height: rectBox.height - 2 * inset } : rectBox];
    } else if (kind === 'line') {
      const a = list(node.attrs['start']);
      const b = list(node.attrs['end']);
      if (!a || !b || a.length !== 2 || b.length !== 2) {
        skip('its end points are missing');
        continue;
      }
      spec.points = [disp(a[0]!, a[1]!), disp(b[0]!, b[1]!)];
      const tail = node.attrs['tail'] ?? 'None';
      if (tail !== 'None') spec.kind = 'arrow';
    } else if (kind === 'ink') {
      const gestures = node.children.find((c) => c.name === 'inklist')?.children.filter((c) => c.name === 'gesture') ?? [];
      const strokes = gestures.map((g) => {
        const pts = g.text.split(';').map((pair) => list(pair));
        return pts.every((p) => p && p.length === 2) ? (pts as number[][]).map((p) => disp(p[0]!, p[1]!)) : null;
      });
      if (strokes.length === 0 || strokes.some((s) => !s)) {
        skip('its drawing could not be read');
        continue;
      }
      spec.strokes = strokes as Array<Array<{ x: number; y: number }>>;
    }
    result.comments.push({ page, spec });
  }
  return result;
}

export const geometryOf = (doc: PDFDocument, rotations: number[]) => (page: number): PageGeometry => ({
  crop: visibleBox(doc.context, doc.getPage(page).node).crop,
  rotation: rotations[page] ?? 0,
});
