/**
 * Page removal on structurally complex documents. Regression tests for the Windows report "The edit produced a
 * file that failed validation (1 page object(s) outside the page tree are still referenced)" on a 977-page
 * book: deleting a page left an orphan page object referenced from structures the engine did not know about
 * (article threads, action chains, additional actions, tag-tree links from bookmarks, reply annotations ...).
 *
 * The book fixture reproduces the original failure on the pre-fix engine (every deletion was refused). The
 * checks here are independent of the engine: they scan the whole output file for page objects, destinations,
 * stray content and tag-tree consistency, and the usual qpdf / poppler / pdf.js validation runs on every result.
 */

import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFRef, PDFString } from 'pdf-lib';
import { applyOperation, mergeDocuments } from '../../src/engine/edit';
import { PaperwrightError } from '../../src/shared/errors';
import { bookDestName, bookText, makeBookDoc } from '../support/book-fixtures';
import { assertValidPdf } from '../support/edit-assertions';
import { makeFeatureDoc } from '../support/edit-fixtures';
import { flattenOutline } from '../support/edit-inspect';
import { danglingDestinations, load, pageIndexByRef, pageObjectsAnywhere, readTags, readThreads, streamsContaining } from '../support/edit-structure';

const N = (s: string): PDFName => PDFName.of(s);
const key = (r: PDFRef): string => `${r.objectNumber} ${r.generationNumber}`;

/** Outline items by title (raw dictionaries). */
function outlineByTitle(doc: PDFDocument): Map<string, PDFDict> {
  const out = new Map<string, PDFDict>();
  const seen = new Set<PDFDict>();
  const visit = (o: unknown): void => {
    const d = o instanceof PDFRef ? doc.context.lookup(o) : o;
    if (!(d instanceof PDFDict) || seen.has(d)) return;
    seen.add(d);
    const title = d.get(N('Title'));
    if (title instanceof PDFHexString || title instanceof PDFString) out.set(title.decodeText(), d);
    visit(d.get(N('First')));
    visit(d.get(N('Next')));
  };
  visit(doc.catalog.get(N('Outlines')));
  return out;
}

function namedDestinationKeys(doc: PDFDocument): { legacy: string[]; tree: string[] } {
  const legacy: string[] = [];
  const dests = doc.catalog.get(N('Dests'));
  const d = dests instanceof PDFRef ? doc.context.lookup(dests) : dests;
  if (d instanceof PDFDict) for (const [k] of d.entries()) legacy.push(k.decodeText());
  const tree: string[] = [];
  const walk = (o: unknown): void => {
    const node = o instanceof PDFRef ? doc.context.lookup(o) : o;
    if (!(node instanceof PDFDict)) return;
    const names = node.get(N('Names'));
    const arr = names instanceof PDFRef ? doc.context.lookup(names) : names;
    if (arr instanceof PDFArray) for (let i = 0; i < arr.size(); i += 2) tree.push((arr.get(i) as PDFString).decodeText());
    const kids = node.get(N('Kids'));
    const ka = kids instanceof PDFRef ? doc.context.lookup(kids) : kids;
    if (ka instanceof PDFArray) for (let i = 0; i < ka.size(); i++) walk(ka.get(i));
  };
  const names = doc.catalog.get(N('Names'));
  const nd = names instanceof PDFRef ? doc.context.lookup(names) : names;
  if (nd instanceof PDFDict) walk(nd.get(N('Dests')));
  return { legacy, tree };
}

const destPage = (doc: PDFDocument, dest: unknown): number | undefined => {
  const d = dest instanceof PDFRef ? doc.context.lookup(dest) : dest;
  const first = d instanceof PDFArray ? d.get(0) : undefined;
  return first instanceof PDFRef ? pageIndexByRef(doc).get(key(first)) : undefined;
};

async function expectRefused(promise: Promise<unknown>, pattern: RegExp): Promise<void> {
  await assert.rejects(promise, (e: unknown) => {
    assert.ok(e instanceof PaperwrightError, String(e));
    assert.equal(e.code, 'edit-failed');
    assert.match(e.userMessage, pattern);
    return true;
  });
}

/** Everything every successful edit must satisfy, checked from the saved bytes. */
async function assertClean(bytes: Uint8Array, pages: number, what: string): Promise<PDFDocument> {
  await assertValidPdf(bytes, pages, what);
  const doc = await load(bytes);
  assert.equal(pageObjectsAnywhere(doc), pages, `${what}: the file contains exactly ${pages} page objects (no hidden orphan pages)`);
  assert.equal(danglingDestinations(doc), 0, `${what}: no destination anywhere points at a page that is gone`);
  const tags = readTags(doc);
  assert.equal(tags.danglingPg, 0, `${what}: no structure element names a missing page`);
  assert.equal(tags.danglingContentPages, 0, `${what}: no marked content or object reference names a missing page`);
  assert.equal(tags.strayRefs, 0, `${what}: no /Ref points outside the tag tree`);
  for (const t of readThreads(doc)) assert.ok(t.consistent, `${what}: article thread is a consistent circle on existing pages`);
  return doc;
}

describe('a realistic 977-page book (deep page tree, tags, threads, bookmarks, actions)', () => {
  let book: Uint8Array;
  let sourceTags: ReturnType<typeof readTags>;
  let sourceThreadBeads: number[];
  before(async () => {
    book = await makeBookDoc({ pages: 977 });
    const doc = await load(book);
    sourceTags = readTags(doc);
    sourceThreadBeads = readThreads(doc)[0]?.beadPages ?? [];
  });

  it('the fixture is what it claims to be', async () => {
    const doc = await load(book);
    assert.equal(doc.getPageCount(), 977);
    assert.ok(sourceTags.present && sourceTags.elements > 2000);
    assert.equal(sourceThreadBeads.length, 98);
    assert.ok(namedDestinationKeys(doc).tree.length === 977);
    assert.equal(pageObjectsAnywhere(doc), 977);
  });

  it('deletes a page in the middle and keeps bookmarks, destinations, tags and the rest', async () => {
    const r = await applyOperation(book, { kind: 'delete', pages: [40] });
    const doc = await assertClean(r.bytes, 976, 'book minus page 41');
    assert.equal(streamsContaining(doc, bookText(41)), 0, 'the deleted page’s content is gone from the file');
    assert.equal(streamsContaining(doc, bookText(42)), 1, 'its neighbour is untouched');

    // Bookmarks: the section for page 41 is gone; the chapter that opened there stays as a heading with its sections.
    const titles = flattenOutline((await assertValidPdf(r.bytes, 976, 'again')).outline).map((n) => n.title);
    assert.ok(!titles.includes('Section 41'));
    assert.ok(titles.includes('Section 43') && titles.includes('Chapter 5') && titles.includes('Part 1'));
    const items = outlineByTitle(doc);
    assert.equal((items.get('Chapter 5') as PDFDict).get(N('Dest')), undefined, 'the dead destination was removed, the heading kept');
    assert.equal((items.get('Chapter 5') as PDFDict).get(N('SE')) instanceof PDFRef, true, 'its structure link survives because the element does');
    assert.equal(destPage(doc, (items.get('Section 43') as PDFDict).get(N('Dest'))), 41, 'later bookmarks point at the shifted pages');

    // Named destinations.
    const named = namedDestinationKeys(doc);
    assert.ok(!named.legacy.includes(bookDestName(41)) && named.legacy.includes(bookDestName(42)));
    assert.ok(!named.tree.includes(bookDestName(41)) && named.tree.includes(bookDestName(42)));
    assert.equal(named.tree.length, 976);

    // Tags: the paragraph and link elements of the deleted page are gone, the rest of the tree is untouched.
    const tags = readTags(doc);
    assert.equal(tags.elements, sourceTags.elements - 2);
    assert.ok(tags.markInfo);
    assert.ok(!tags.parentTreeKeys.includes(40) && !tags.parentTreeKeys.includes(100040));
    assert.ok(tags.parentTreeKeys.includes(39) && tags.parentTreeKeys.includes(41));
    assert.equal(tags.parentTreeKeys.length, sourceTags.parentTreeKeys.length - 2);
    assert.ok(tags.idNames.includes('chap-5'));
    const figures = tags.pagesByType.get('Figure') ?? [];
    assert.ok(figures.some((f) => f.length === 1 && f[0] === 39), 'a figure that spanned pages 40-41 keeps its content on page 40');
    assert.equal(r.warnings.filter((w) => w.code === 'tags-removed').length, 0, 'tags are preserved, not discarded');
  });

  it('removes a bead from an article thread and keeps the rest of the thread', async () => {
    const r = await applyOperation(book, { kind: 'delete', pages: [44] });
    const doc = await assertClean(r.bytes, 976, 'book minus bead page');
    const thread = readThreads(doc)[0];
    assert.deepEqual(
      thread?.beadPages.slice().sort((a, b) => a - b),
      sourceThreadBeads.filter((p) => p !== 44).map((p) => (p > 44 ? p - 1 : p)),
    );
    assert.ok(thread?.consistent);
  });

  it('a dead action is replaced by the rest of its chain', async () => {
    const r = await applyOperation(book, { kind: 'delete', pages: [30] });
    const doc = await assertClean(r.bytes, 976, 'book minus page 31');
    const action = (outlineByTitle(doc).get('Chapter 4') as PDFDict).get(N('A')) as PDFDict;
    assert.equal((action.get(N('S')) as PDFName).decodeText(), 'URI', 'GoTo to a deleted page was replaced by the URI action that followed it');
  });

  it('the open action chain survives deleting the first page', async () => {
    const r = await applyOperation(book, { kind: 'delete', pages: [0] });
    const doc = await assertClean(r.bytes, 976, 'book minus page 1');
    const open = doc.catalog.get(N('OpenAction')) as PDFDict;
    assert.equal((open.get(N('S')) as PDFName).decodeText(), 'GoTo');
    assert.equal(destPage(doc, open.get(N('D'))), 19, 'the second step (old page 21) now runs first');
    assert.equal(open.get(N('Next')), undefined);
  });

  it('a reply to a comment on a deleted page stays as a standalone comment', async () => {
    const r = await applyOperation(book, { kind: 'delete', pages: [96] });
    const doc = await assertClean(r.bytes, 976, 'book minus page 97');
    const page = doc.getPages()[96]; // old page 98 (index 97)
    const annots = page?.node.get(N('Annots')) as PDFArray;
    let reply: PDFDict | undefined;
    for (let i = 0; i < annots.size(); i++) {
      const a = doc.context.lookup(annots.get(i) as PDFRef) as PDFDict;
      if ((a.get(N('Contents')) as PDFString | undefined)?.decodeText() === 'cross-page reply') reply = a;
    }
    assert.ok(reply, 'the reply is still there');
    assert.equal(reply.get(N('IRT')), undefined);
  });

  it('removes a form field whose only widget was on the deleted page', async () => {
    const r = await applyOperation(book, { kind: 'delete', pages: [128] });
    const ins = await assertValidPdf(r.bytes, 976, 'book minus page 129');
    assert.ok(!ins.fieldNames.includes('field-129'));
    assert.ok(ins.fieldNames.includes('field-9') && ins.fieldNames.includes('field-249'));
  });

  it('deletes several scattered pages including the first and last', async () => {
    const started = Date.now();
    const r = await applyOperation(book, { kind: 'delete', pages: [0, 3, 4, 5, 500, 900, 976] });
    const doc = await assertClean(r.bytes, 970, 'book minus 7 pages');
    assert.equal(streamsContaining(doc, bookText(1)), 0);
    assert.equal(streamsContaining(doc, bookText(977)), 0);
    assert.ok(Date.now() - started < 60_000, 'a 977-page edit stays interactive');
  });

  it('extracts a few pages into a small, clean document', async () => {
    const r = await applyOperation(book, { kind: 'extract', pages: [100, 101, 102, 103, 104] });
    const doc = await assertClean(r.bytes, 5, 'extract of 5 pages');
    assert.ok(r.bytes.length < book.length / 20, 'nothing of the other 972 pages travels along');
    const tags = readTags(doc);
    assert.ok(tags.present);
    assert.deepEqual(tags.parentTreeKeys.filter((k) => k < 100000), [100, 101, 102, 103, 104]);
    assert.deepEqual(readThreads(doc)[0]?.beadPages, [4], 'the one bead that is left is a thread of its own');
  });

  it('rotating and reordering keep every structure (nothing is removed, no warnings)', async () => {
    const rot = await applyOperation(book, { kind: 'rotate', pages: [10, 11], degrees: 90 });
    const reorder = await applyOperation(book, { kind: 'move', pages: [5], before: 500 });
    for (const [r, what] of [[rot, 'rotate'], [reorder, 'move']] as const) {
      const doc = await assertClean(r.bytes, 977, what);
      assert.equal(readTags(doc).elements, sourceTags.elements, `${what}: tag tree unchanged`);
      assert.equal(readThreads(doc)[0]?.beadPages.length, 98, `${what}: thread unchanged`);
      assert.deepEqual(r.warnings, []);
    }
  });

  it('inserts pages that carry threads and tags into another document without dragging pages along', async () => {
    const target = await makeFeatureDoc({ pages: 3, links: true });
    const r = await applyOperation(target, { kind: 'insert-pages', at: 1, source: book, sourcePages: [4, 14, 24] });
    await assertClean(r.bytes, 6, 'insert from the book');
  });

  it('merges two books', async () => {
    const small = await makeBookDoc({ pages: 60 });
    const r = await mergeDocuments([{ name: 'a', bytes: small }, { name: 'b', bytes: small }]);
    await assertClean(r.bytes, 120, 'merged books');
  });

  it('works with a classic cross-reference table too', async () => {
    const classic = await makeBookDoc({ pages: 120, classicXref: true });
    const r = await applyOperation(classic, { kind: 'delete', pages: [10, 50] });
    await assertClean(r.bytes, 118, 'classic xref book');
  });
});

describe('every structure that can hold on to a removed page, one at a time', () => {
  // A small tagged, linked, outlined document; each case adds one structure that references page 3 (index 2).
  async function withStructure(add: (doc: PDFDocument, pages: PDFRef[]) => void): Promise<Uint8Array> {
    const base = await makeFeatureDoc({ pages: 6, links: true, outlines: true, namedDests: true, forms: true, labels: true });
    const doc = await PDFDocument.load(base, { updateMetadata: false });
    add(doc, doc.getPages().map((p) => p.ref));
    return doc.save({ useObjectStreams: false });
  }
  const pageOf = (doc: PDFDocument, i: number): PDFDict => doc.getPages()[i]?.node as PDFDict;
  const addAnnot = (doc: PDFDocument, page: PDFDict, annot: PDFDict): PDFRef => {
    const ref = doc.context.register(annot);
    const existing = page.get(N('Annots'));
    const list = existing instanceof PDFRef ? (doc.context.lookup(existing) as PDFArray) : (existing as PDFArray | undefined);
    if (list) list.push(ref);
    else page.set(N('Annots'), doc.context.obj([ref]));
    return ref;
  };
  const del = async (bytes: Uint8Array) => applyOperation(bytes, { kind: 'delete', pages: [2] });

  it('article threads: beads on the deleted page are unlinked, the other beads stay a thread', async () => {
    const src = await withStructure((doc, p) => {
      const ctx = doc.context;
      const beads = [0, 1, 2].map(() => ctx.nextRef());
      const thread = ctx.nextRef();
      [1, 2, 3].forEach((pageIndex, i) => {
        ctx.assign(beads[i] as PDFRef, ctx.obj({ T: thread, N: beads[(i + 1) % 3] as PDFRef, V: beads[(i + 2) % 3] as PDFRef, P: p[pageIndex] as PDFRef, R: [0, 0, 100, 100] }) as PDFDict);
        pageOf(doc, pageIndex).set(N('B'), ctx.obj([beads[i] as PDFRef]));
      });
      ctx.assign(thread, ctx.obj({ F: beads[0] as PDFRef, I: { Title: PDFString.of('Article') } }) as PDFDict);
      doc.catalog.set(N('Threads'), ctx.obj([thread]));
    });
    const r = await del(src);
    const doc = await assertClean(r.bytes, 5, 'threads');
    assert.deepEqual(readThreads(doc).map((t) => t.beadPages.slice().sort()), [[1, 2]]);
  });

  it('article threads: a thread whose beads all sat on deleted pages is dropped', async () => {
    const src = await withStructure((doc, p) => {
      const ctx = doc.context;
      const bead = ctx.nextRef();
      const thread = ctx.nextRef();
      ctx.assign(bead, ctx.obj({ T: thread, N: bead, V: bead, P: p[2] as PDFRef, R: [0, 0, 1, 1] }) as PDFDict);
      pageOf(doc, 2).set(N('B'), ctx.obj([bead]));
      ctx.assign(thread, ctx.obj({ F: bead }) as PDFDict);
      doc.catalog.set(N('Threads'), ctx.obj([thread]));
      // A Thread action that opened it must go too.
      addAnnot(doc, pageOf(doc, 0), ctx.obj({ Type: 'Annot', Subtype: 'Link', Rect: [0, 0, 5, 5], A: { S: 'Thread', D: thread } }) as PDFDict);
    });
    const r = await del(src);
    const doc = await assertClean(r.bytes, 5, 'dropped thread');
    assert.equal(doc.catalog.get(N('Threads')), undefined);
  });

  it('bookmark structure links: the element goes away with its page, the bookmark stays', async () => {
    const src = await withStructure((doc, p) => {
      const ctx = doc.context;
      const se = ctx.register(ctx.obj({ Type: 'StructElem', S: 'P', Pg: p[2] as PDFRef, K: 0 }));
      const keep = ctx.register(ctx.obj({ Type: 'StructElem', S: 'P', Pg: p[0] as PDFRef, K: 0 }));
      doc.catalog.set(N('StructTreeRoot'), ctx.register(ctx.obj({ Type: 'StructTreeRoot', K: [se, keep] })));
      const first = ctx.lookup(ctx.lookup(doc.catalog.get(N('Outlines')) as PDFRef) && (ctx.lookup(doc.catalog.get(N('Outlines')) as PDFRef) as PDFDict).get(N('First')) as PDFRef) as PDFDict;
      first.set(N('SE'), se);
    });
    const r = await del(src);
    const doc = await assertClean(r.bytes, 5, 'outline SE');
    assert.equal([...outlineByTitle(doc).values()].filter((d) => d.get(N('SE')) !== undefined).length, 0);
    assert.equal(readTags(doc).elements, 1);
  });

  it('when no remaining page has tagged content the tags are removed, and the user is told why', async () => {
    const src = await withStructure((doc, p) => {
      const ctx = doc.context;
      const se = ctx.register(ctx.obj({ Type: 'StructElem', S: 'P', Pg: p[2] as PDFRef, K: 0 }));
      doc.catalog.set(N('StructTreeRoot'), ctx.register(ctx.obj({ Type: 'StructTreeRoot', K: [se] })));
      doc.catalog.set(N('MarkInfo'), ctx.obj({ Marked: true }));
    });
    const r = await del(src);
    await assertClean(r.bytes, 5, 'tags removed');
    const warning = r.warnings.find((w) => w.code === 'tags-removed');
    assert.ok(warning && /none of the remaining pages has tagged content/.test(warning.message));
  });

  it('action chains: a dead step is skipped and the steps after it still run', async () => {
    const src = await withStructure((doc, p) => {
      const ctx = doc.context;
      addAnnot(doc, pageOf(doc, 0), ctx.obj({ Type: 'Annot', Subtype: 'Link', Rect: [0, 0, 5, 5], A: { S: 'GoTo', D: [p[1] as PDFRef, N('Fit')], Next: { S: 'GoTo', D: [p[2] as PDFRef, N('Fit')] } } }) as PDFDict);
      addAnnot(doc, pageOf(doc, 0), ctx.obj({ Type: 'Annot', Subtype: 'Link', Rect: [0, 10, 5, 15], A: { S: 'GoTo', D: [p[2] as PDFRef, N('Fit')], Next: [{ S: 'URI', URI: PDFString.of('https://a.invalid/') }, { S: 'URI', URI: PDFString.of('https://b.invalid/') }] } }) as PDFDict);
    });
    const r = await del(src);
    const doc = await assertClean(r.bytes, 5, 'chains');
    const annots = pageOf(doc, 0).get(N('Annots')) as PDFArray;
    const links = Array.from({ length: annots.size() }, (_, i) => doc.context.lookup(annots.get(i) as PDFRef) as PDFDict).filter((d) => d.get(N('A')) instanceof PDFDict && d.get(N('Rect')) !== undefined && ((d.get(N('Rect')) as PDFArray).get(3) as PDFNumber).asNumber() <= 15);
    const kinds = links.map((d) => {
      const a = d.get(N('A')) as PDFDict;
      return `${(a.get(N('S')) as PDFName).decodeText()}${a.get(N('Next')) ? '+next' : ''}`;
    });
    assert.ok(kinds.includes('GoTo'), 'the live first step stays, its dead successor is gone');
    assert.ok(kinds.includes('URI+next'), 'a dead head is replaced by the first of its remaining steps, which keeps the one after it');
  });

  it('additional actions on pages, annotations and the catalog are repaired wherever they are', async () => {
    const src = await withStructure((doc, p) => {
      const ctx = doc.context;
      const goto = (): never => ctx.obj({ S: 'GoTo', D: [p[2] as PDFRef, N('Fit')] }) as never;
      pageOf(doc, 0).set(N('AA'), ctx.obj({ O: goto() }));
      addAnnot(doc, pageOf(doc, 1), ctx.obj({ Type: 'Annot', Subtype: 'Link', Rect: [0, 0, 5, 5], AA: { E: goto() } }) as PDFDict);
      doc.catalog.set(N('AA'), ctx.obj({ WC: goto() }));
    });
    const r = await del(src);
    const doc = await assertClean(r.bytes, 5, 'additional actions');
    assert.equal(pageOf(doc, 0).get(N('AA')), undefined);
    assert.equal(doc.catalog.get(N('AA')), undefined);
  });

  it('a destination written as a dictionary, and one reached through a named destination, are both handled', async () => {
    const src = await withStructure((doc, p) => {
      addAnnot(doc, pageOf(doc, 0), doc.context.obj({ Type: 'Annot', Subtype: 'Link', Rect: [0, 0, 5, 5], Dest: { D: [p[2] as PDFRef, N('Fit')] } }) as PDFDict);
    });
    const r = await del(src);
    await assertClean(r.bytes, 5, 'dict dest');
  });

  it('a comment that is replied to from another page: the reply survives on its own', async () => {
    const src = await withStructure((doc, p) => {
      const ctx = doc.context;
      const comment = addAnnot(doc, pageOf(doc, 2), ctx.obj({ Type: 'Annot', Subtype: 'Text', Rect: [0, 0, 5, 5], P: p[2] as PDFRef }) as PDFDict);
      addAnnot(doc, pageOf(doc, 3), ctx.obj({ Type: 'Annot', Subtype: 'Text', Rect: [0, 0, 5, 5], IRT: comment, RT: 'R', P: p[3] as PDFRef }) as PDFDict);
    });
    const r = await del(src);
    await assertClean(r.bytes, 5, 'reply');
  });

  it('a stale /P on an annotation is pointed at the page that holds it', async () => {
    const src = await withStructure((doc, p) => {
      const annots = pageOf(doc, 1).get(N('Annots')) as PDFArray | PDFRef;
      const list = annots instanceof PDFRef ? (doc.context.lookup(annots) as PDFArray) : annots;
      (doc.context.lookup(list.get(0) as PDFRef) as PDFDict).set(N('P'), p[2] as PDFRef);
    });
    const r = await del(src);
    const doc = await assertClean(r.bytes, 5, 'stale P');
    const first = doc.context.lookup(((pageOf(doc, 1).get(N('Annots')) as PDFArray).get(0)) as PDFRef) as PDFDict;
    assert.equal(key(first.get(N('P')) as PDFRef), key(doc.getPages()[1]?.ref as PDFRef));
  });

  it('page templates (/Names/Templates) are legitimate page objects: they are kept, edits still work, and their links are repaired', async () => {
    const src = await withStructure((doc, p) => {
      const ctx = doc.context;
      const template = ctx.register(ctx.obj({ Type: 'Page', MediaBox: [0, 0, 100, 100], Resources: {}, Annots: [ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Link', Rect: [0, 0, 5, 5], Dest: [p[2] as PDFRef, N('Fit')] }))] }));
      const names = ctx.lookup(doc.catalog.get(N('Names')) as PDFRef) as PDFDict;
      names.set(N('Templates'), ctx.obj({ Names: [PDFString.of('t'), template] }));
    });
    const rotated = await applyOperation(src, { kind: 'rotate', pages: [0], degrees: 90 });
    await assertValidPdf(rotated.bytes, 6, 'rotate with a template');
    const r = await del(src);
    await assertValidPdf(r.bytes, 5, 'delete with a template');
    const doc = await load(r.bytes);
    assert.equal(pageObjectsAnywhere(doc), 6, 'five pages plus the template');
    assert.equal(danglingDestinations(doc), 0);
  });

  it('/Names/Pages entries that name the deleted page are pruned', async () => {
    const src = await withStructure((doc, p) => {
      const ctx = doc.context;
      const names = ctx.lookup(doc.catalog.get(N('Names')) as PDFRef) as PDFDict;
      names.set(N('Pages'), ctx.obj({ Names: [PDFString.of('a'), p[0] as PDFRef, PDFString.of('b'), p[2] as PDFRef] }));
    });
    const r = await del(src);
    const doc = await assertClean(r.bytes, 5, 'names/pages');
    const names = (doc.context.lookup(doc.catalog.get(N('Names')) as PDFRef) as PDFDict).get(N('Pages')) as PDFDict;
    assert.equal((names.get(N('Names')) as PDFArray).size(), 2);
  });
});

describe('a reference this engine does not understand is refused, with the route, never saved damaged', () => {
  it('names the structure that still holds the page and leaves the document unchanged', async () => {
    const base = await makeFeatureDoc({ pages: 6, links: true, outlines: true });
    const doc = await PDFDocument.load(base, { updateMetadata: false });
    const page = doc.getPages()[2]?.ref as PDFRef;
    doc.catalog.set(N('PieceInfo'), doc.context.obj({ SomeProducer: { Private: { Bookmark: page } } }));
    const src = await doc.save({ useObjectStreams: false });
    const before = Uint8Array.from(src);
    await expectRefused(applyOperation(src, { kind: 'delete', pages: [2] }), /still referenced; first route: Catalog \[\d+ \d+\] > PieceInfo > SomeProducer > Private > Bookmark -> page object \d+ \d+/);
    assert.deepEqual(src, before, 'the input bytes are untouched');
    // Editing other pages of the same document is still possible.
    const ok = await applyOperation(src, { kind: 'delete', pages: [4] });
    await assertValidPdf(ok.bytes, 5, 'other deletions still work');
  });
});
