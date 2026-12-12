/**
 * Tagged (and untagged) PDFs for the accessibility tests, written by hand with pdf-lib's low-level objects so that each
 * defect can be switched on separately. No generator that tags PDFs is available offline (TeX Live 2023 does not tag),
 * so the structure is written out explicitly: Document > H1, P, Figure, Table, L, Link, Form, and a second page.
 */

import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFRef, PDFString, StandardFonts, type PDFObject } from 'pdf-lib';

const N = PDFName.of;

export interface TagOptions {
  tagged?: boolean;
  marked?: boolean;
  lang?: string | null;
  title?: string | null;
  displayTitle?: boolean;
  figureAlt?: string | null;
  headingSkip?: boolean;
  noHeadings?: boolean;
  tableHeaders?: boolean;
  tableScope?: boolean;
  badRole?: boolean;
  untaggedText?: boolean;
  untaggedImage?: boolean;
  parentTree?: boolean;
  /** Put the body paragraph before the heading in the tag order although it is drawn below it. */
  swapOrder?: boolean;
  /** A text field with this tooltip (null: none). Undefined: no field at all. */
  field?: string | null;
  fieldTagged?: boolean;
  linkTagged?: boolean;
  tabs?: boolean;
  /** Replacement text on the body paragraph (what it says now). */
  paragraphActualText?: string;
  /** Pad to this many pages (plain tagged paragraphs) so long-document checks apply. */
  pages?: number;
}

export interface TaggedFixture {
  bytes: Uint8Array;
  /** Object keys of the tags, by role label, for the remediation tests. */
  keys: Record<string, string>;
}

export async function taggedDoc(opts: TagOptions = {}): Promise<TaggedFixture> {
  const o = { tagged: true, marked: true, lang: 'en-US', title: 'Annual Report', displayTitle: true, figureAlt: 'Bar chart of sales by quarter', tableHeaders: true, tableScope: true, parentTree: true, tabs: true, linkTagged: true, fieldTagged: true, ...opts };
  const doc = await PDFDocument.create({ updateMetadata: false });
  const ctx = doc.context;
  const font = doc.embedStandardFont(StandardFonts.Helvetica);
  const page1 = doc.addPage([612, 792]);
  const page2 = doc.addPage([612, 792]);
  const extra: Array<ReturnType<PDFDocument['addPage']>> = [];
  for (let i = 2; i < (o.pages ?? 2); i++) extra.push(doc.addPage([612, 792]));
  const keys: Record<string, string> = {};
  const key = (r: PDFRef): string => `${r.objectNumber} ${r.generationNumber}`;

  // a 4x4 picture
  const image = ctx.flateStream(new Uint8Array(4 * 4 * 3).map((_, i) => (i * 37) % 256), { Type: 'XObject', Subtype: 'Image', Width: 4, Height: 4, ColorSpace: 'DeviceRGB', BitsPerComponent: 8 });
  const imageRef = ctx.register(image);

  const resources = (page: ReturnType<PDFDocument['addPage']>): void => {
    page.node.set(N('Resources'), ctx.obj({ Font: { F1: font.ref }, XObject: { Im1: imageRef } }));
  };
  [page1, page2, ...extra].forEach(resources);

  const mc = (tag: string, mcid: number | null, body: string): string => (mcid === null ? `/Artifact BMC ${body} EMC\n` : `/${tag} <</MCID ${mcid}>> BDC ${body} EMC\n`);
  const text = (x: number, y: number, size: number, s: string): string => `BT /F1 ${size} Tf ${x} ${y} Td (${s}) Tj ET`;

  // page 1 content: mcid 0 heading, 1 paragraph, 2 figure, 3-6 table cells, 7-10 list, 11 link text
  let c1 = '';
  c1 += mc('H1', 0, text(72, 720, 24, 'Annual Report'));
  c1 += mc('P', 1, text(72, 690, 12, 'This paragraph introduces the report.'));
  c1 += o.untaggedImage ? `q 100 0 0 100 72 540 cm /Im1 Do Q\n` : mc('Figure', 2, 'q 100 0 0 100 72 540 cm /Im1 Do Q');
  c1 += mc('TH', 3, text(72, 500, 12, 'Quarter')) + mc('TH', 4, text(200, 500, 12, 'Sales'));
  c1 += mc('TD', 5, text(72, 480, 12, 'Q1')) + mc('TD', 6, text(200, 480, 12, '100'));
  c1 += mc('Lbl', 7, text(72, 440, 12, '1.')) + mc('LBody', 8, text(90, 440, 12, 'First item'));
  c1 += mc('Lbl', 9, text(72, 420, 12, '2.')) + mc('LBody', 10, text(90, 420, 12, 'Second item'));
  c1 += mc('Span', 11, text(72, 390, 12, 'See the website'));
  if (o.untaggedText) c1 += text(72, 100, 10, 'Loose text outside any tag');
  c1 += mc(null as unknown as string, null, text(72, 40, 9, 'Page footer'));
  page1.node.set(N('Contents'), ctx.register(ctx.flateStream(c1)));

  // page 2: mcid 0 heading (H2, or H3 when skipping), 1 paragraph
  let c2 = '';
  c2 += mc('H2', 0, text(72, 720, 18, 'Second part'));
  c2 += mc('P', 1, text(72, 690, 12, 'More text on the second page.'));
  page2.node.set(N('Contents'), ctx.register(ctx.flateStream(c2)));
  extra.forEach((p, i) => p.node.set(N('Contents'), ctx.register(ctx.flateStream(mc('P', 0, text(72, 700, 12, `Padding page ${i + 3}`))))));

  // annotations
  const annots1: PDFRef[] = [];
  let linkRef: PDFRef | undefined;
  let fieldRef: PDFRef | undefined;
  linkRef = ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Link', Rect: [72, 385, 200, 402], Border: [0, 0, 0], A: { S: 'URI', URI: PDFString.of('https://example.org/') }, F: 4, StructParent: 1 }));
  annots1.push(linkRef);
  if (o.field !== undefined) {
    fieldRef = ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Widget', FT: 'Tx', T: PDFString.of('name'), Rect: [72, 340, 250, 360], F: 4, StructParent: 2, ...(o.field !== null ? { TU: PDFString.of(o.field) } : {}) }));
    annots1.push(fieldRef);
    doc.catalog.set(N('AcroForm'), ctx.obj({ Fields: [fieldRef], DA: PDFString.of('/Helv 0 Tf 0 g') }));
  }
  page1.node.set(N('Annots'), ctx.obj(annots1));
  if (o.tabs) page1.node.set(N('Tabs'), N('S'));

  if (o.tagged) {
    const root = ctx.obj({}) as PDFDict;
    const rootRef = ctx.register(root);
    const elem = (role: string, parent: PDFRef, pg: PDFRef | null, kids: PDFObject[], extraEntries: Record<string, unknown> = {}): PDFRef => {
      const d = ctx.obj({ Type: 'StructElem', S: N(role), P: parent, ...(pg ? { Pg: pg } : {}), ...extraEntries }) as PDFDict;
      d.set(N('K'), kids.length === 1 ? (kids[0] as PDFObject) : ctx.obj(kids));
      return ctx.register(d);
    };
    const docRef = ctx.nextRef();
    const p1 = page1.ref;
    const p2 = page2.ref;
    const pgs: Record<number, PDFRef[]> = { 1: [], 2: [] };
    const level2 = o.headingSkip ? 'H3' : 'H2';
    const heading = o.noHeadings ? 'P' : 'H1';

    const h1 = elem(heading, docRef, p1, [PDFNumber.of(0)]);
    const para = elem('P', docRef, p1, [PDFNumber.of(1)], o.paragraphActualText ? { ActualText: PDFString.of(o.paragraphActualText) } : {});
    const fig = elem(o.badRole ? 'Pic' : 'Figure', docRef, p1, [PDFNumber.of(2)], o.figureAlt !== null && o.figureAlt !== undefined ? { Alt: PDFString.of(o.figureAlt) } : {});
    const cell = (role: string, mcid: number, scope?: string): PDFRef => elem(role, docRef, p1, [PDFNumber.of(mcid)], scope ? { A: ctx.obj({ O: N('Table'), Scope: N(scope) }) } : {});
    const th = (mcid: number, scope: string): PDFRef => cell(o.tableHeaders ? 'TH' : 'TD', mcid, o.tableHeaders && o.tableScope ? scope : undefined);
    const tr1 = elem('TR', docRef, p1, [th(3, 'Column'), th(4, 'Column')]);
    const tr2 = elem('TR', docRef, p1, [cell('TD', 5), cell('TD', 6)]);
    const table = elem('Table', docRef, p1, [tr1, tr2]);
    const li = (a: number, b: number): PDFRef => elem('LI', docRef, p1, [elem('Lbl', docRef, p1, [PDFNumber.of(a)]), elem('LBody', docRef, p1, [PDFNumber.of(b)])]);
    const list = elem('L', docRef, p1, [li(7, 8), li(9, 10)]);
    const linkKids: PDFObject[] = [PDFNumber.of(11)];
    if (o.linkTagged) linkKids.push(ctx.obj({ Type: 'OBJR', Obj: linkRef, Pg: p1 }));
    const link = elem('Link', docRef, p1, linkKids);
    const h2 = elem(o.noHeadings ? 'P' : level2, docRef, p2, [PDFNumber.of(0)]);
    const para2 = elem('P', docRef, p2, [PDFNumber.of(1)]);
    const kids: PDFRef[] = [h1, para, fig, table, list, link];
    if (fieldRef && o.fieldTagged) kids.push(elem('Form', docRef, p1, [ctx.obj({ Type: 'OBJR', Obj: fieldRef, Pg: p1 })]));
    kids.push(h2, para2);
    const extraElems = extra.map((p, i) => elem('P', docRef, p.ref, [PDFNumber.of(0)], { ID: PDFString.of(`pad${i}`) }));
    kids.push(...extraElems);
    if (o.swapOrder) {
      const a = kids.indexOf(h1);
      const b = kids.indexOf(para);
      [kids[a], kids[b]] = [kids[b] as PDFRef, kids[a] as PDFRef];
    }
    const documentElem = ctx.obj({ Type: 'StructElem', S: N('Document'), P: rootRef, K: kids }) as PDFDict;
    ctx.assign(docRef, documentElem);
    for (const k of kids) (ctx.lookup(k) as PDFDict).set(N('P'), docRef);
    // parents of children of children
    root.set(N('Type'), N('StructTreeRoot'));
    root.set(N('K'), docRef);
    if (o.badRole) root.set(N('RoleMap'), ctx.obj({}));
    // parent tree: page 1 mcids 0..11 -> element; StructParent 1 (link), 2 (field)
    const parentOfMcid1: PDFRef[] = [h1, para, fig, tr1ChildRef(ctx, tr1, 0), tr1ChildRef(ctx, tr1, 1), tr2ChildRef(ctx, tr2, 0), tr2ChildRef(ctx, tr2, 1), lblOf(ctx, list, 0, 'Lbl'), lblOf(ctx, list, 0, 'LBody'), lblOf(ctx, list, 1, 'Lbl'), lblOf(ctx, list, 1, 'LBody'), link];
    const nums: PDFObject[] = [PDFNumber.of(0), ctx.obj(parentOfMcid1), PDFNumber.of(1), link, PDFNumber.of(2), fieldRef && o.fieldTagged ? (kids[kids.length - 3 - extraElems.length] as PDFRef) : link, PDFNumber.of(3), ctx.obj([h2, para2])];
    extra.forEach((p, i) => {
      p.node.set(N('StructParents'), PDFNumber.of(4 + i));
      nums.push(PDFNumber.of(4 + i), ctx.obj([extraElems[i] as PDFRef]));
    });
    if (o.parentTree) root.set(N('ParentTree'), ctx.obj({ Nums: nums }));
    page1.node.set(N('StructParents'), PDFNumber.of(0));
    page2.node.set(N('StructParents'), PDFNumber.of(3));
    void pgs;
    keys.document = key(docRef);
    keys.h1 = key(h1);
    keys.p = key(para);
    keys.figure = key(fig);
    keys.table = key(table);
    keys.tr1 = key(tr1);
    keys.list = key(list);
    keys.link = key(link);
    keys.h2 = key(h2);
    keys.p2 = key(para2);
    doc.catalog.set(N('StructTreeRoot'), rootRef);
    if (o.marked) doc.catalog.set(N('MarkInfo'), ctx.obj({ Marked: true }));
  }
  if (o.lang) doc.catalog.set(N('Lang'), PDFString.of(o.lang));
  if (o.title) doc.setTitle(o.title, { showInWindowTitleBar: o.displayTitle });
  else if (o.displayTitle) doc.catalog.set(N('ViewerPreferences'), ctx.obj({ DisplayDocTitle: true }));
  const bytes = await doc.save({ useObjectStreams: false });
  return { bytes, keys };
}

function tr1ChildRef(ctx: PDFDocument['context'], tr: PDFRef, i: number): PDFRef {
  const k = (ctx.lookup(tr) as PDFDict).get(N('K')) as PDFArray;
  return k.get(i) as PDFRef;
}
const tr2ChildRef = tr1ChildRef;
function lblOf(ctx: PDFDocument['context'], list: PDFRef, item: number, which: 'Lbl' | 'LBody'): PDFRef {
  const k = (ctx.lookup(list) as PDFDict).get(N('K')) as PDFArray;
  const li = ctx.lookup(k.get(item) as PDFRef) as PDFDict;
  const kk = li.get(N('K')) as PDFArray;
  return kk.get(which === 'Lbl' ? 0 : 1) as PDFRef;
}

void PDFHexString;
