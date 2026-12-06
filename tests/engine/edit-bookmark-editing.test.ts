/**
 * Creating, renaming, moving, re-pointing and deleting bookmarks. The result is read back with pdf.js (a second reader of
 * the outline) and checked with qpdf; existing bookmarks must keep what the edit did not touch.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFHexString, PDFString } from 'pdf-lib';
import { readBookmarks, type BookmarkNode } from '../../src/engine/edit/bookmarks';
import { applyOperation } from '../../src/engine/edit/operations';
import { EditSession } from '../../src/engine/edit/session';
import type { BookmarkInput, EditOperation } from '../../src/engine/edit/types';
import { createNodePdfEngine } from '../../src/engine/node/node-engine';
import { PaperwrightError } from '../../src/shared/errors';
import { assertValidPdf } from '../support/edit-assertions';
import { makeFeatureDoc } from '../support/edit-fixtures';

const engine = createNodePdfEngine();

interface Seen {
  title: string;
  page: number | null;
  children: Seen[];
}

/** The outline as pdf.js reads it. */
async function outlineOf(bytes: Uint8Array): Promise<Seen[]> {
  const session = await engine.open(bytes);
  try {
    const proxy = (session as unknown as { proxy: any }).proxy;
    const walk = async (items: any[] | null): Promise<Seen[]> => {
      const out: Seen[] = [];
      for (const it of items ?? []) {
        let page: number | null = null;
        if (Array.isArray(it.dest) && it.dest[0] && typeof it.dest[0] === 'object') page = await proxy.getPageIndex(it.dest[0]);
        out.push({ title: it.title, page, children: await walk(it.items) });
      }
      return out;
    };
    return await walk(await proxy.getOutline());
  } finally {
    await session.destroy();
  }
}

const flat = (tree: Seen[]): string[] => tree.flatMap((n) => [`${n.title}@${n.page}`, ...flat(n.children).map((c) => `  ${c}`)]);

async function treeOf(bytes: Uint8Array): Promise<BookmarkNode[]> {
  return readBookmarks(await PDFDocument.load(bytes)).nodes;
}

/** Turns what was read into what an edit sends, so a test changes only what it means to. */
function toInput(nodes: BookmarkNode[]): BookmarkInput[] {
  return nodes.map((n) => ({ id: n.id, title: n.title, open: n.open, children: toInput(n.children) }));
}

const edit = (tree: BookmarkInput[]): EditOperation => ({ kind: 'bookmarks', tree });
const doc = () => makeFeatureDoc({ pages: 6, outlines: true });

describe('reading bookmarks', () => {
  it('matches what pdf.js sees', async () => {
    const bytes = await doc();
    const mine = await treeOf(bytes);
    const theirs = await outlineOf(bytes);
    const simplify = (n: BookmarkNode[]): Seen[] => n.map((x) => ({ title: x.title, page: x.page, children: simplify(x.children) }));
    assert.deepEqual(simplify(mine), theirs);
    assert.equal(mine.length, 3);
    assert.equal(mine[0]!.children.length, 1);
  });

  it('a document with no bookmarks reads as empty', async () => {
    const tree = readBookmarks(await PDFDocument.load(await makeFeatureDoc({ pages: 2 })));
    assert.deepEqual(tree, { nodes: [], total: 0, unsafe: null });
  });

  it('reports a loop instead of following it', async () => {
    const d = await PDFDocument.load(await doc());
    const first = d.catalog.lookup(PDFName.of('Outlines'), PDFDict).get(PDFName.of('First'))!;
    const item = d.context.lookup(first, PDFDict);
    item.set(PDFName.of('First'), first);
    const tree = readBookmarks(d);
    assert.ok(tree.unsafe, 'a loop is reported');
  });
});

describe('editing bookmarks', () => {
  it('adds a bookmark at the end, on a given page', async () => {
    const bytes = await doc();
    const tree = toInput(await treeOf(bytes));
    tree.push({ title: 'Appendix', page: 5, open: true, children: [] });
    const out = await applyOperation(bytes, edit(tree));
    await assertValidPdf(out.bytes, 6, 'added');
    const seen = flat(await outlineOf(out.bytes));
    assert.equal(seen.at(-1), 'Appendix@5');
    assert.equal(seen.length, flat(await outlineOf(bytes)).length + 1);
    assert.deepEqual(out.changedPages, [], 'no page changed');
  });

  it('builds an outline in a document that had none, with nesting and a closed parent', async () => {
    const bytes = await makeFeatureDoc({ pages: 4 });
    const out = await applyOperation(
      bytes,
      edit([
        { title: 'Part I', page: 0, open: false, children: [{ title: 'Chapter 1', page: 1, open: true, children: [] }, { title: 'Chapter 2', page: 2, open: true, children: [] }] },
        { title: 'Part II', page: 3, open: true, children: [] },
      ]),
    );
    await assertValidPdf(out.bytes, 4, 'built');
    assert.deepEqual(flat(await outlineOf(out.bytes)), ['Part I@0', '  Chapter 1@1', '  Chapter 2@2', 'Part II@3']);
    const read = await treeOf(out.bytes);
    assert.equal(read[0]!.open, false);
    const d = await PDFDocument.load(out.bytes);
    const rootCount = (d.catalog.lookup(PDFName.of('Outlines'), PDFDict).get(PDFName.of('Count')) as PDFNumber).asNumber();
    assert.equal(rootCount, 2, 'only the visible items are counted: Part I (closed) and Part II');
  });

  it('renames, moves, re-points and deletes in one edit', async () => {
    const bytes = await doc();
    const nodes = await treeOf(bytes);
    // Bookmark 1 (chapter, child 2), Bookmark 3 (chapter, child 4), Bookmark 5 (chapter, child 6)
    const [c1, c3, c5] = nodes;
    const tree: BookmarkInput[] = [
      { id: c5!.id, title: 'Fifth, first now', open: true, children: toInput(c5!.children) },
      { id: c1!.id, title: c1!.title, open: true, children: [...toInput(c1!.children), { id: c3!.id, title: c3!.title, page: 4, open: true, children: [] }] },
    ];
    const out = await applyOperation(bytes, edit(tree));
    await assertValidPdf(out.bytes, 6, 'reshaped');
    assert.deepEqual(flat(await outlineOf(out.bytes)), ['Fifth, first now@4', '  Bookmark 6@5', 'Bookmark 1@0', '  Bookmark 2@1', '  Bookmark 3@4']);
    // Bookmark 4 (the child of 3) is gone from the tree, and so is its object.
    const doc2 = await PDFDocument.load(out.bytes);
    let titles = 0;
    for (const [, obj] of doc2.context.enumerateIndirectObjects()) {
      if (obj instanceof PDFDict && obj.has(PDFName.of('Title')) && obj.has(PDFName.of('Parent'))) titles++;
    }
    assert.equal(titles, 5, 'deleted bookmarks leave no objects behind');
  });

  it('unchanged bookmarks keep their action, colour and style; a changed title does not disturb them', async () => {
    const bytes = await doc();
    const d = await PDFDocument.load(bytes);
    const root = d.catalog.lookup(PDFName.of('Outlines'), PDFDict);
    const first = d.context.lookup(root.get(PDFName.of('First'))!, PDFDict);
    first.set(PDFName.of('C'), d.context.obj([1, 0, 0]));
    first.set(PDFName.of('F'), PDFNumber.of(3));
    first.delete(PDFName.of('Dest'));
    first.set(PDFName.of('A'), d.context.obj({ S: 'URI', URI: PDFString.of('https://example.org/') }));
    const prepared = await d.save();
    const nodes = await treeOf(prepared);
    const tree = toInput(nodes);
    tree[0]!.title = 'Renamed';
    const out = await applyOperation(prepared, edit(tree));
    const after = await PDFDocument.load(out.bytes);
    const item = after.context.lookup(after.catalog.lookup(PDFName.of('Outlines'), PDFDict).get(PDFName.of('First'))!, PDFDict);
    assert.equal((item.lookup(PDFName.of('Title')) as PDFHexString).decodeText(), 'Renamed');
    assert.equal((item.lookup(PDFName.of('F')) as PDFNumber).asNumber(), 3);
    assert.equal((item.lookup(PDFName.of('C')) as PDFArray).size(), 3);
    assert.equal(item.lookup(PDFName.of('A'), PDFDict).lookup(PDFName.of('S'), PDFName).decodeText(), 'URI', 'the link action is kept');
    assert.ok(!item.has(PDFName.of('Dest')));
  });

  it('pointing an existing bookmark at a page replaces its old action', async () => {
    const bytes = await doc();
    const [c1] = await treeOf(bytes);
    const out = await applyOperation(bytes, edit([{ id: c1!.id, title: c1!.title, page: 3, open: true, children: toInput(c1!.children) }]));
    assert.deepEqual(flat(await outlineOf(out.bytes)), ['Bookmark 1@3', '  Bookmark 2@1']);
  });

  it('reading what was written and writing it back changes nothing visible', async () => {
    const bytes = await doc();
    const once = await applyOperation(bytes, edit(toInput(await treeOf(bytes))));
    assert.deepEqual(flat(await outlineOf(once.bytes)), flat(await outlineOf(bytes)));
    await assertValidPdf(once.bytes, 6, 'round trip');
    const open = (n: BookmarkNode[]): boolean[] => n.flatMap((x) => [x.open, ...open(x.children)]);
    assert.deepEqual(open(await treeOf(once.bytes)), open(await treeOf(bytes)));
  });

  it('removing every bookmark removes the outline', async () => {
    const out = await applyOperation(await doc(), edit([]));
    await assertValidPdf(out.bytes, 6, 'emptied');
    assert.deepEqual(await outlineOf(out.bytes), []);
    const d = await PDFDocument.load(out.bytes);
    assert.ok(!d.catalog.has(PDFName.of('Outlines')));
  });

  it('non-Latin titles survive', async () => {
    const bytes = await makeFeatureDoc({ pages: 2 });
    const out = await applyOperation(bytes, edit([{ title: '第一章 — Écran ✓', page: 0, open: true, children: [] }]));
    assert.equal((await outlineOf(out.bytes))[0]!.title, '第一章 — Écran ✓');
  });

  it('undo and redo restore exact bytes', async () => {
    const bytes = await doc();
    const session = await EditSession.open(bytes);
    await session.apply(edit([...toInput(await treeOf(bytes)), { title: 'New', page: 0, open: true, children: [] }]));
    const edited = Array.from(session.bytes);
    session.undo();
    assert.deepEqual(Array.from(session.bytes), Array.from(bytes));
    session.redo();
    assert.deepEqual(Array.from(session.bytes), edited);
  });

  it('refuses a bad edit and leaves the document alone', async () => {
    const bytes = await doc();
    const nodes = await treeOf(bytes);
    const good = toInput(nodes);
    const bads: BookmarkInput[][] = [
      [{ title: '', page: 0, open: true, children: [] }],
      [{ title: '   ', page: 0, open: true, children: [] }],
      [{ title: 'x', open: true, children: [] }],
      [{ title: 'x', page: 6, open: true, children: [] }],
      [{ title: 'x', page: -1, open: true, children: [] }],
      [{ title: 'x', page: 1.5, open: true, children: [] }],
      [{ id: '99999 0', title: 'x', open: true, children: [] }],
      [{ ...good[0]!, children: [] }, { ...good[0]!, children: [] }],
      [{ title: 'bad\u0001', page: 0, open: true, children: [] }],
    ];
    for (const tree of bads) await assert.rejects(applyOperation(bytes, edit(tree)), (e: unknown) => e instanceof PaperwrightError && e.code === 'edit-invalid-selection');
  });

  it('refuses to edit a tree that loops', async () => {
    const d = await PDFDocument.load(await doc());
    const first = d.catalog.lookup(PDFName.of('Outlines'), PDFDict).get(PDFName.of('First'))!;
    d.context.lookup(first, PDFDict).set(PDFName.of('First'), first);
    await assert.rejects(applyOperation(await d.save(), edit([{ title: 'x', page: 0, open: true, children: [] }])), PaperwrightError);
  });
});

describe('bookmarks and page edits together', () => {
  it('a bookmark added then its page deleted: the outline stays valid and the rest are kept', async () => {
    const bytes = await doc();
    const added = await applyOperation(bytes, edit([...toInput(await treeOf(bytes)), { title: 'Last page', page: 5, open: true, children: [] }]));
    const removed = await applyOperation(added.bytes, { kind: 'delete', pages: [5] });
    await assertValidPdf(removed.bytes, 5, 'after delete');
    const seen = flat(await outlineOf(removed.bytes));
    assert.ok(seen.every((s) => !s.endsWith('@5')), 'nothing points at the removed page');
    assert.ok(seen.includes('Bookmark 1@0'));
  });
});
