/**
 * A realistic "book" for edit tests: hundreds of pages in a deep page tree with inherited attributes,
 * tagged content (marked content, elements that span pages, link objects), a parent tree and an ID tree,
 * article threads, multi-level bookmarks with actions and structure links, a multi-level name tree,
 * comments and replies, additional actions and form fields. Built with pdf-lib's low-level API, so the
 * shapes match what real producers (InDesign, Word, LaTeX, scanners) emit and the flat fixtures do not.
 *
 * Every page n (1-based) shows the text `BOOKPAGE n`.
 */

import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFOperator, PDFOperatorNames, PDFRef, PDFString, StandardFonts, rgb } from 'pdf-lib';

const N = (s: string): PDFName => PDFName.of(s);
const items = (a: PDFArray | undefined): PDFRef[] => {
  const out: PDFRef[] = [];
  for (let i = 0; a && i < a.size(); i++) {
    const v = a.get(i);
    if (v instanceof PDFRef) out.push(v);
  }
  return out;
};

export interface BookOptions {
  pages: number;
  /** Children per page-tree node (default 7, so 977 pages need four levels). */
  fanout?: number;
  /** Write the file with a classic cross-reference table instead of object streams. */
  classicXref?: boolean;
}

export const bookText = (n: number): string => `BOOKPAGE ${n}`;
/** Key of the named destination for page n. */
export const bookDestName = (n: number): string => `pg-${String(n).padStart(4, '0')}`;

export async function makeBookDoc(options: BookOptions): Promise<Uint8Array> {
  const count = options.pages;
  const fanout = options.fanout ?? 7;
  const doc = await PDFDocument.create({ updateMetadata: false });
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const ctx = doc.context;

  const pages = Array.from({ length: count }, (_, i) => {
    const page = doc.addPage([612, 792]);
    // One marked-content sequence per page (MCID 0) so the tag tree has real content to point at.
    page.pushOperators(PDFOperator.of(PDFOperatorNames.BeginMarkedContentSequence, [N('P'), ctx.obj({ MCID: 0 }) as never]));
    page.drawText(bookText(i + 1), { x: 72, y: 700, size: 28, font, color: rgb(0, 0, 0) });
    page.pushOperators(PDFOperator.of(PDFOperatorNames.EndMarkedContent));
    page.node.set(N('StructParents'), PDFNumber.of(i));
    return page;
  });
  const ref = (i: number): PDFRef => (pages[i] as { ref: PDFRef }).ref;
  const pageDict = (i: number): PDFDict => (pages[i] as { node: PDFDict }).node;
  const dest = (i: number, name = 'Fit'): PDFArray => ctx.obj([ref(i), N(name)]) as PDFArray;

  // --- A few form fields (created first: pdf-lib's form API needs its own page-tree classes) -------------
  const form = doc.getForm();
  for (let i = 8; i < count; i += 120) {
    const field = form.createTextField(`field-${i + 1}`);
    field.setText(`value ${i + 1}`);
    field.addToPage(pages[i] as never, { x: 72, y: 400, width: 200, height: 24, font } as never);
  }
  form.updateFieldAppearances(font);

  // --- Deep page tree with the MediaBox inherited from the root -----------------------------------------
  const rootRef = doc.catalog.get(N('Pages')) as PDFRef;
  const root = ctx.lookup(rootRef) as PDFDict;
  let level: Array<{ ref: PDFRef; count: number }> = pages.map((_, i) => ({ ref: ref(i), count: 1 }));
  while (level.length > fanout) {
    const next: Array<{ ref: PDFRef; count: number }> = [];
    for (let i = 0; i < level.length; i += fanout) {
      const group = level.slice(i, i + fanout);
      const nodeRef = ctx.nextRef();
      const node = ctx.obj({ Type: 'Pages', Kids: group.map((g) => g.ref), Count: group.reduce((s, g) => s + g.count, 0) }) as PDFDict;
      ctx.assign(nodeRef, node);
      for (const g of group) (ctx.lookup(g.ref) as PDFDict).set(N('Parent'), nodeRef);
      next.push({ ref: nodeRef, count: group.reduce((s, g) => s + g.count, 0) });
    }
    level = next;
  }
  for (const entry of level) (ctx.lookup(entry.ref) as PDFDict).set(N('Parent'), rootRef);
  root.set(N('Kids'), ctx.obj(level.map((g) => g.ref)));
  root.set(N('Count'), PDFNumber.of(count));
  root.set(N('MediaBox'), ctx.obj([0, 0, 612, 792]));
  for (let i = 0; i < count; i++) pageDict(i).delete(N('MediaBox'));

  // --- Annotations: links, a comment on every page, replies, tagged link objects ------------------------
  const linkAnnot = new Map<number, PDFRef>();
  const commentAnnot = new Map<number, PDFRef>();
  for (let i = 0; i < count; i++) {
    const annots: PDFRef[] = items(pageDict(i).get(N('Annots')) as PDFArray | undefined); // widgets already there
    const reg = (d: Record<string, unknown>): PDFRef => {
      const r = ctx.register(ctx.obj(d as never));
      annots.push(r);
      return r;
    };
    linkAnnot.set(i, reg({ Type: 'Annot', Subtype: 'Link', Rect: [72, 600, 200, 620], Border: [0, 0, 0], Dest: dest((i + 1) % count), StructParent: 100000 + i, P: ref(i) }));
    reg({ Type: 'Annot', Subtype: 'Link', Rect: [72, 560, 200, 580], Border: [0, 0, 0], A: { S: 'GoTo', D: PDFString.of(bookDestName(((i + 7) % count) + 1)) } });
    reg({ Type: 'Annot', Subtype: 'Link', Rect: [72, 520, 200, 540], Border: [0, 0, 0], A: { S: 'URI', URI: PDFString.of('https://example.invalid/') } });
    commentAnnot.set(i, reg({ Type: 'Annot', Subtype: 'Text', Rect: [300, 600, 320, 620], Contents: PDFString.of(`note ${i + 1}`), P: ref(i) }));
    pageDict(i).set(N('Annots'), ctx.obj(annots));
  }
  // Replies: same-page ones, and a few that answer a comment on a different page (as review tools can emit).
  for (let i = 0; i < count; i += 50) {
    const reply = ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Text', Rect: [330, 600, 350, 620], IRT: commentAnnot.get(i) as PDFRef, RT: 'R', P: ref(i), Contents: PDFString.of('re') }));
    (pageDict(i).get(N('Annots')) as PDFArray).push(reply);
  }
  for (let i = 97; i < count; i += 97) {
    const reply = ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Text', Rect: [360, 600, 380, 620], IRT: commentAnnot.get(i - 1) as PDFRef, P: ref(i), Contents: PDFString.of('cross-page reply') }));
    (pageDict(i).get(N('Annots')) as PDFArray).push(reply);
  }

  // --- Additional actions -------------------------------------------------------------------------------
  for (let i = 3; i < count; i += 41) pageDict(i).set(N('AA'), ctx.obj({ O: { S: 'GoTo', D: dest((i + 5) % count) } }));
  doc.catalog.set(N('OpenAction'), ctx.obj({ S: 'GoTo', D: dest(0), Next: { S: 'GoTo', D: dest(Math.min(count - 1, 20)) } }));
  doc.catalog.set(N('AA'), ctx.obj({ WC: { S: 'GoTo', D: dest(Math.min(count - 1, 30)) } }));

  // --- Named destinations: legacy dictionary and a three-level name tree -------------------------------
  const legacy = PDFDict.withContext(ctx);
  for (let i = 0; i < count; i++) legacy.set(N(bookDestName(i + 1)), dest(i));
  doc.catalog.set(N('Dests'), ctx.register(legacy));
  const leaves: PDFRef[] = [];
  for (let start = 0; start < count; start += 40) {
    const end = Math.min(count, start + 40);
    const names: unknown[] = [];
    for (let i = start; i < end; i++) names.push(PDFString.of(bookDestName(i + 1)), dest(i, 'XYZ'));
    leaves.push(ctx.register(ctx.obj({ Names: names as never, Limits: [PDFString.of(bookDestName(start + 1)), PDFString.of(bookDestName(end))] })));
  }
  const nameKids: PDFRef[] = [];
  for (let i = 0; i < leaves.length; i += 5) {
    const group = leaves.slice(i, i + 5);
    const firstLimits = (ctx.lookup(group[0] as PDFRef) as PDFDict).get(N('Limits')) as PDFArray;
    const lastLimits = (ctx.lookup(group[group.length - 1] as PDFRef) as PDFDict).get(N('Limits')) as PDFArray;
    nameKids.push(ctx.register(ctx.obj({ Kids: group, Limits: [firstLimits.get(0), lastLimits.get(1)] })));
  }
  doc.catalog.set(N('Names'), ctx.obj({ Dests: ctx.register(ctx.obj({ Kids: nameKids })) }));

  // --- Tags -----------------------------------------------------------------------------------------------
  const chapterSize = 10;
  const sectRefs: PDFRef[] = [];
  const pElem = new Map<number, PDFRef>();
  const linkElem = new Map<number, PDFRef>();
  const docElemRef = ctx.nextRef();
  const structRootRef = ctx.nextRef();
  const chapterElems: Array<{ ref: PDFRef; kids: PDFRef[] }> = [];
  for (let c = 0; c * chapterSize < count; c++) {
    const sectRef = ctx.nextRef();
    const kids: PDFRef[] = [];
    for (let i = c * chapterSize; i < Math.min(count, (c + 1) * chapterSize); i++) {
      const p = ctx.register(ctx.obj({ Type: 'StructElem', S: 'P', P: sectRef, Pg: ref(i), K: 0 }));
      pElem.set(i, p);
      kids.push(p);
      const lk = ctx.register(ctx.obj({ Type: 'StructElem', S: 'Link', P: sectRef, Pg: ref(i), K: [{ Type: 'OBJR', Obj: linkAnnot.get(i) as PDFRef }] }));
      linkElem.set(i, lk);
      kids.push(lk);
    }
    chapterElems.push({ ref: sectRef, kids });
    sectRefs.push(sectRef);
  }
  // A figure spanning two pages (no /Pg of its own; each content reference names its page).
  const figures: PDFRef[] = [];
  for (let c = 0; c < chapterElems.length; c++) {
    const i = c * chapterSize + chapterSize - 1;
    if (i + 1 >= count) continue;
    const fig = ctx.register(ctx.obj({ Type: 'StructElem', S: 'Figure', P: (chapterElems[c] as { ref: PDFRef }).ref, K: [{ Type: 'MCR', Pg: ref(i), MCID: 0 }, { Type: 'MCR', Pg: ref(i + 1), MCID: 0 }] }));
    figures.push(fig);
    (chapterElems[c] as { kids: PDFRef[] }).kids.push(fig);
  }
  // Footnote-style cross reference between two paragraphs.
  if (count > 12) (ctx.lookup(pElem.get(1) as PDFRef) as PDFDict).set(N('Ref'), ctx.obj([pElem.get(11) as PDFRef]));
  chapterElems.forEach((ch, c) => {
    ctx.assign(ch.ref, ctx.obj({ Type: 'StructElem', S: 'Sect', P: docElemRef, ID: PDFString.of(`chap-${c + 1}`), K: ch.kids }) as PDFDict);
  });
  ctx.assign(docElemRef, ctx.obj({ Type: 'StructElem', S: 'Document', P: structRootRef, K: sectRefs }) as PDFDict);
  // Parent tree: page keys 0..count-1 -> array indexed by MCID; link annotations -> their element.
  const pageEntries: unknown[] = [];
  for (let i = 0; i < count; i++) pageEntries.push(PDFNumber.of(i), ctx.obj([pElem.get(i) as PDFRef]));
  const annotEntries: unknown[] = [];
  for (let i = 0; i < count; i++) annotEntries.push(PDFNumber.of(100000 + i), linkElem.get(i) as PDFRef);
  const ptA = ctx.register(ctx.obj({ Nums: pageEntries as never, Limits: [0, count - 1] }));
  const ptB = ctx.register(ctx.obj({ Nums: annotEntries as never, Limits: [100000, 100000 + count - 1] }));
  const idNames: unknown[] = [];
  sectRefs.forEach((r, c) => idNames.push(PDFString.of(`chap-${c + 1}`), r));
  ctx.assign(
    structRootRef,
    ctx.obj({
      Type: 'StructTreeRoot',
      K: docElemRef,
      ParentTree: ctx.register(ctx.obj({ Kids: [ptA, ptB] })),
      ParentTreeNextKey: 100000 + count,
      IDTree: ctx.register(ctx.obj({ Names: idNames as never })),
      RoleMap: {},
    }) as PDFDict,
  );
  doc.catalog.set(N('StructTreeRoot'), structRootRef);
  doc.catalog.set(N('MarkInfo'), ctx.obj({ Marked: true }));

  // --- Article threads: one article with a bead on every 10th page ---------------------------------------
  const beadPages: number[] = [];
  for (let i = 4; i < count; i += 10) beadPages.push(i);
  if (beadPages.length > 1) {
    const threadRef = ctx.nextRef();
    const beadRefs = beadPages.map(() => ctx.nextRef());
    beadPages.forEach((p, k) => {
      const d = ctx.obj({
        Type: 'Bead',
        P: ref(p),
        R: [72, 100, 540, 700],
        N: beadRefs[(k + 1) % beadRefs.length] as PDFRef,
        V: beadRefs[(k - 1 + beadRefs.length) % beadRefs.length] as PDFRef,
        ...(k === 0 ? { T: threadRef } : {}),
      }) as PDFDict;
      ctx.assign(beadRefs[k] as PDFRef, d);
      pageDict(p).set(N('B'), ctx.obj([beadRefs[k] as PDFRef]));
    });
    ctx.assign(threadRef, ctx.obj({ Type: 'Thread', F: beadRefs[0] as PDFRef, I: { Title: PDFString.of('Article') } }) as PDFDict);
    doc.catalog.set(N('Threads'), ctx.obj([threadRef]));
  }

  // --- Bookmarks: parts (every 100 pages) > chapters (every 10) > sections (every 2) --------------------
  const outlineRoot = ctx.nextRef();
  interface Node { ref: PDFRef; dict: PDFDict; kids: Node[] }
  const mk = (title: string, page: number, extra: Record<string, unknown> = {}): Node => {
    const dict = ctx.obj({ Title: PDFHexString.fromText(title), ...extra }) as PDFDict;
    return { ref: ctx.register(dict), dict, kids: [] };
  };
  const parts: Node[] = [];
  for (let p = 0; p < count; p += 100) {
    const part = mk(`Part ${p / 100 + 1}`, p, { Dest: dest(p) });
    parts.push(part);
    for (let c = p; c < Math.min(count, p + 100); c += 10) {
      const chapter = mk(`Chapter ${c / 10 + 1}`, c, c % 30 === 0 ? { A: { S: 'GoTo', D: dest(c), Next: { S: 'URI', URI: PDFString.of('https://example.invalid/') } } } : { Dest: dest(c) });
      if (c % 20 === 0) chapter.dict.set(N('SE'), chapterElems[Math.floor(c / chapterSize)]?.ref as PDFRef);
      part.kids.push(chapter);
      for (let s = c; s < Math.min(count, c + 10); s += 2) {
        chapter.kids.push(mk(`Section ${s + 1}`, s, { Dest: dest(s, 'XYZ') }));
      }
    }
  }
  const wire = (children: Node[], parent: PDFRef): number => {
    let total = 0;
    children.forEach((node, k) => {
      node.dict.set(N('Parent'), parent);
      if (k > 0) node.dict.set(N('Prev'), (children[k - 1] as Node).ref);
      if (k < children.length - 1) node.dict.set(N('Next'), (children[k + 1] as Node).ref);
      const inner = wire(node.kids, node.ref);
      if (node.kids.length > 0) {
        node.dict.set(N('First'), (node.kids[0] as Node).ref);
        node.dict.set(N('Last'), (node.kids[node.kids.length - 1] as Node).ref);
        node.dict.set(N('Count'), PDFNumber.of(inner));
      }
      total += 1 + inner;
    });
    return total;
  };
  const total = wire(parts, outlineRoot);
  ctx.assign(outlineRoot, ctx.obj({ Type: 'Outlines', First: (parts[0] as Node).ref, Last: (parts[parts.length - 1] as Node).ref, Count: total }) as PDFDict);
  doc.catalog.set(N('Outlines'), outlineRoot);

  // --- Page labels: roman front matter, then arabic -----------------------------------------------------
  const front = Math.min(12, Math.floor(count / 4));
  doc.catalog.set(N('PageLabels'), ctx.obj({ Nums: [0, { S: 'r' }, front, { S: 'D' }] }));

  return doc.save({ useObjectStreams: !options.classicXref, addDefaultPage: false });
}
