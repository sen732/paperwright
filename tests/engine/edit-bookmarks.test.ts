/**
 * Bookmarks of documents that are inserted or merged. Checked on the saved file with readers that do not use the
 * engine's own helpers (raw object walk), plus qpdf, poppler and pdf.js through assertValidPdf.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { applyOperation, mergeDocuments } from '../../src/engine/edit';
import { makeBookDoc } from '../support/book-fixtures';
import { assertValidPdf } from '../support/edit-assertions';
import { makeFeatureDoc } from '../support/edit-fixtures';
import { danglingDestinations, load, pageObjectsAnywhere, readOutlineRaw, readTags, visibleOutlineCount, type RawOutlineItem } from '../support/edit-structure';
import { makeOutlineDoc } from '../support/outline-fixtures';

const titles = (items: RawOutlineItem[]): string[] => items.map((i) => i.title);
const find = (items: RawOutlineItem[], title: string): RawOutlineItem | undefined => {
  for (const i of items) {
    if (i.title === title) return i;
    const inner = find(i.children, title);
    if (inner) return inner;
  }
  return undefined;
};

async function clean(bytes: Uint8Array, pages: number, what: string) {
  await assertValidPdf(bytes, pages, what);
  const doc = await load(bytes);
  assert.equal(pageObjectsAnywhere(doc), pages, `${what}: no hidden page objects`);
  assert.equal(danglingDestinations(doc), 0, `${what}: no destination points at a missing page`);
  const outline = readOutlineRaw(doc);
  assert.ok(outline.rootConsistent, `${what}: every Parent/Prev/Next/Last link agrees`);
  assert.equal(outline.rootCount, visibleOutlineCount(outline.items), `${what}: the root /Count equals the visible items`);
  return { doc, outline };
}

describe('bookmarks of inserted documents', () => {
  it('appends the source bookmarks after the destination’s own, pointing at the copied pages, with everything preserved', async () => {
    const dest = await makeFeatureDoc({ pages: 4, outlines: true, label: 'D-' });
    const source = await makeOutlineDoc({ pages: 8, label: 'S-' });
    const before = readOutlineRaw(await load(dest));
    const r = await applyOperation(dest, { kind: 'insert-pages', at: 2, source });
    const { outline, doc } = await clean(r.bytes, 12, 'insert with bookmarks');

    // The destination's bookmarks are exactly as they were, only their pages moved down by the 8 inserted pages.
    const own = outline.items.slice(0, before.items.length);
    assert.deepEqual(titles(own), titles(before.items));
    assert.deepEqual(own.map((i) => i.page), before.items.map((i) => (i.page !== null && i.page >= 2 ? i.page + 8 : i.page)));

    // The source's top-level bookmarks follow.
    assert.deepEqual(titles(outline.items.slice(before.items.length)), ['S-Part A', 'S-Links', 'S-Part B']);
    const at = (title: string): RawOutlineItem => find(outline.items, title) as RawOutlineItem;
    // Pages: source page n is document page 2 + n - 1 (0-based index 2 + n - 1).
    assert.equal(at('S-Part A').page, 2, 'XYZ destination keeps its page');
    assert.equal(at('S-Part A').destination, 'XYZ 72 700 0', 'and its position and zoom');
    assert.equal(at('S-A.1').page, 3);
    assert.equal(at('S-A.1.1').page, 4);
    assert.equal(at('S-A.1.1').destination, 'FitH 500');
    assert.equal(at('S-A.2').page, 5, 'a named destination was resolved in its own document');
    assert.equal(at('S-A.2').destination, 'XYZ 10 20 0');
    assert.equal(at('S-A.3').page, 6, 'a GoTo action bookmark keeps its target');
    assert.deepEqual(at('S-A.3').color, [1, 0, 0]);
    assert.equal(at('S-A.3').flags, 2);
    assert.equal(at('S-Part A').flags, 1);
    assert.equal(at('S-B.1').page, 8, 'a legacy-dictionary named destination was resolved');
    assert.equal(at('S-B.2').page, 7);
    assert.equal(at('S-Part B').page, 9);
    assert.equal(at('S-Links').action, 'URI');
    // Open and closed state survive.
    assert.ok(at('S-Part A').count > 0, 'open stays open');
    assert.ok(at('S-A.1').count < 0, 'closed stays closed');
    // A bookmark whose named destination does not exist keeps its title but has no target, and the user is told.
    assert.equal(at('S-Nowhere').page, null);
    assert.ok(r.warnings.some((w) => w.code === 'bookmarks-destinations-dropped'));
    assert.equal(r.warnings.some((w) => w.code === 'bookmarks-not-copied'), false);
    // The source's tag tree link is dropped and nothing of the source's tag tree came along.
    assert.equal(find(outline.items, 'S-B.2')?.hasStructureElement, false);
    assert.equal(readTags(doc).present, false, 'the tag tree of the source was not copied');
  });

  it('creates the outline when the destination has none, wherever the pages are inserted', async () => {
    for (const at of [0, 3, 5]) {
      const dest = await makeFeatureDoc({ pages: 5 });
      const source = await makeOutlineDoc({ pages: 8, label: 'S-' });
      const r = await applyOperation(dest, { kind: 'insert-pages', at, source });
      const { outline } = await clean(r.bytes, 13, `insert at ${at}`);
      assert.deepEqual(titles(outline.items), ['S-Part A', 'S-Links', 'S-Part B']);
      assert.equal(find(outline.items, 'S-A.1')?.page, at + 1);
    }
  });

  it('copies only the bookmarks of the inserted pages; a heading whose children survive is kept', async () => {
    const dest = await makeFeatureDoc({ pages: 3, outlines: true, label: 'D-' });
    const source = await makeOutlineDoc({ pages: 8, label: 'S-' });
    // Source pages 3, 4 and 5 (0-based 2, 3, 4).
    const r = await applyOperation(dest, { kind: 'insert-pages', at: 3, source, sourcePages: [2, 3, 4] });
    const { outline } = await clean(r.bytes, 6, 'subset');
    const added = outline.items.filter((i) => i.title.startsWith('S-'));
    // Part A's page (1) and A.1's page (2) were not copied but their descendants were: they stay as headings.
    assert.deepEqual(titles(added), ['S-Part A', 'S-Links', 'S-Part B']);
    const partA = added[0] as RawOutlineItem;
    assert.equal(partA.page, null);
    assert.deepEqual(titles(partA.children), ['S-A.1', 'S-A.2', 'S-A.3']);
    assert.equal(partA.children[0]?.page, null);
    assert.equal(partA.children[0]?.children[0]?.page, 3, 'A.1.1 (source page 3) is the first inserted page');
    assert.equal(partA.children[1]?.page, 4);
    assert.equal(partA.children[2]?.page, 5);
    // Part B and B.1 / B.2 pointed at pages that were not copied and are gone. The bookmark whose named destination never
    // existed is not a casualty of this insertion: it is carried over as it was (without a target), so Part B stays
    // as its heading.
    const partB = added[2] as RawOutlineItem;
    assert.equal(partB.page, null);
    assert.deepEqual(titles(partB.children), ['S-Nowhere']);
  });

  it('inserting pages that have no bookmarks adds none, and a destination without bookmarks gains none', async () => {
    const dest = await makeFeatureDoc({ pages: 3, outlines: true, label: 'D-' });
    const source = await makeFeatureDoc({ pages: 4 });
    const r = await applyOperation(dest, { kind: 'insert-pages', at: 1, source });
    const { outline } = await clean(r.bytes, 7, 'no source bookmarks');
    assert.equal(outline.items.length, readOutlineRaw(await load(dest)).items.length);
    const plain = await applyOperation(await makeFeatureDoc({ pages: 2 }), { kind: 'insert-pages', at: 0, source });
    assert.equal(readOutlineRaw(await load(plain.bytes)).items.length, 0);
  });

  it('does not copy a bookmark tree that refers back to itself, says so, and still inserts the pages', async () => {
    const dest = await makeFeatureDoc({ pages: 2, outlines: true, label: 'D-' });
    const source = await makeOutlineDoc({ pages: 6, label: 'S-', cyclic: true });
    const r = await applyOperation(dest, { kind: 'insert-pages', at: 2, source });
    const { outline } = await clean(r.bytes, 8, 'cyclic source');
    assert.equal(find(outline.items, 'S-Part A'), undefined);
    assert.deepEqual(titles(outline.items), titles(readOutlineRaw(await load(dest)).items), 'the destination bookmarks are unchanged');
    const warning = r.warnings.find((w) => w.code === 'bookmarks-not-copied');
    assert.ok(warning && /refers back to itself/.test(warning.message), String(warning?.message));
  });
});

describe('bookmarks of merged documents', () => {
  it('keeps every document’s bookmarks, in order, on the right pages', async () => {
    const a = await makeOutlineDoc({ pages: 8, label: 'A-' });
    const b = await makeFeatureDoc({ pages: 3, outlines: true, label: 'B-' });
    const c = await makeOutlineDoc({ pages: 8, label: 'C-' });
    const r = await mergeDocuments([
      { name: 'a', bytes: a },
      { name: 'b', bytes: b },
      { name: 'c', bytes: c },
    ]);
    const { outline } = await clean(r.bytes, 19, 'merge');
    const tops = titles(outline.items);
    assert.deepEqual(tops, ['A-Part A', 'A-Links', 'A-Part B', 'B-Bookmark 1', 'B-Bookmark 3', 'C-Part A', 'C-Links', 'C-Part B']);
    assert.equal(find(outline.items, 'A-A.1')?.page, 1);
    assert.equal(find(outline.items, 'B-Bookmark 2')?.page, 9);
    assert.equal(find(outline.items, 'B-Bookmark 3')?.page, 10);
    assert.equal(find(outline.items, 'C-A.2')?.page, 11 + 3, 'C starts at page index 11');
  });

  it('merges a 977-page book with its bookmarks: every bookmark opens the right page', async () => {
    const book = await makeBookDoc({ pages: 977 });
    const small = await makeOutlineDoc({ pages: 4, label: 'S-' });
    const r = await mergeDocuments([
      { name: 'small', bytes: small },
      { name: 'book', bytes: book },
    ]);
    const { outline } = await clean(r.bytes, 981, 'merge with a large book');
    // Book bookmarks are "Section n" for page n: after the 4 pages of the first document it is page n + 3 (0-based).
    const sections: RawOutlineItem[] = [];
    const collect = (items: RawOutlineItem[]): void => {
      for (const i of items) {
        if (/^Section \d+$/.test(i.title)) sections.push(i);
        collect(i.children);
      }
    };
    collect(outline.items);
    assert.ok(sections.length > 100, `many book bookmarks survive (${sections.length})`);
    for (const s of sections) {
      const n = Number(s.title.replace('Section ', ''));
      assert.equal(s.page, n - 1 + 4, `${s.title} opens page ${n} of the book`);
    }
    assert.ok(find(outline.items, 'Part 1'));
  });

  it('bookmarks survive further edits of the merged document (delete a page, then reorder)', async () => {
    const a = await makeOutlineDoc({ pages: 8, label: 'A-' });
    const b = await makeOutlineDoc({ pages: 8, label: 'B-' });
    const merged = await mergeDocuments([
      { name: 'a', bytes: a },
      { name: 'b', bytes: b },
    ]);
    const deleted = await applyOperation(merged.bytes, { kind: 'delete', pages: [8] }); // B's first page
    const { outline } = await clean(deleted.bytes, 15, 'merge then delete');
    assert.equal(find(outline.items, 'B-Part A')?.page, null, 'its target is gone but its children keep it as a heading');
    assert.equal(find(outline.items, 'B-A.1')?.page, 8);
    const moved = await applyOperation(deleted.bytes, { kind: 'move', pages: [0], before: 15 });
    await clean(moved.bytes, 15, 'then move');
  });
});
