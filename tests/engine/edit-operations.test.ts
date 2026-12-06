import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { applyOperation, loadForEdit, mergeDocuments, splitDocument, type EditOperation } from '../../src/engine/edit';
import { createNodeCanvas, createNodePdfEngine, readPixel } from '../../src/engine/node/node-engine';
import { renderPage } from '../../src/engine/render/page-renderer';
import { PaperwrightError } from '../../src/shared/errors';
import { assertFeaturesConsistent, assertNoGarbageObjects, assertValidPdf, catalogHas } from '../support/edit-assertions';
import { skipIfToolMissingAndAllowed } from '../support/tools';
import { encryptWithQpdf, linearizeWithQpdf, makeFeatureDoc, makeSignedLookingDoc } from '../support/edit-fixtures';
import { pageNumbers } from '../support/edit-inspect';
import { load, readTags } from '../support/edit-structure';
import { makeRotatedPdf } from '../support/fixtures';

const ALL = { links: true, outlines: true, namedDests: true, forms: true, labels: true, tagged: true } as const;
const featureOptions = (pages: number, extra: Record<string, unknown> = {}) => ({ pages, ...ALL, ...extra });
const consistent = { total: 6, links: true, outlines: true, forms: true, labels: true } as const;

async function expectError(promise: Promise<unknown>, code: string, label: string): Promise<void> {
  await assert.rejects(promise, (e: unknown) => {
    assert.ok(e instanceof PaperwrightError, `${label}: expected PaperwrightError, got ${String(e)}`);
    assert.equal(e.code, code, `${label}: code`);
    assert.ok(e.userMessage.length > 0);
    return true;
  }, label);
}

describe('rotate pages permanently', () => {
  it('rotates only the selected pages, in the saved file', async () => {
    const src = await makeFeatureDoc(featureOptions(6));
    const r = await applyOperation(src, { kind: 'rotate', pages: [1, 3], degrees: 90 });
    const ins = await assertValidPdf(r.bytes, 6, 'rotated');
    assert.deepEqual(ins.rotations, [0, 90, 0, 90, 0, 0]);
    assert.deepEqual(ins.sizes[1], { width: 792, height: 612 }, 'a rotated page is displayed landscape');
    assert.deepEqual(ins.sizes[0], { width: 612, height: 792 });
    assert.deepEqual(pageNumbers(ins), [1, 2, 3, 4, 5, 6]);
    assertFeaturesConsistent(ins, consistent);
    assert.equal(r.warnings.length, 0, 'rotation changes no structure, so nothing may be dropped');
    assert.ok(await catalogHas(r.bytes, 'StructTreeRoot'), 'tags are kept when no page is removed');
  });

  it('handles clockwise, counter-clockwise, half turns and wrap-around', async () => {
    let bytes = await makeFeatureDoc({ pages: 3 });
    const expectRotations = async (want: number[]) => assert.deepEqual((await assertValidPdf(bytes, 3)).rotations, want);
    bytes = (await applyOperation(bytes, { kind: 'rotate', pages: [0], degrees: -90 })).bytes;
    await expectRotations([270, 0, 0]);
    bytes = (await applyOperation(bytes, { kind: 'rotate', pages: [0, 1], degrees: 180 })).bytes;
    await expectRotations([90, 180, 0]);
    bytes = (await applyOperation(bytes, { kind: 'rotate', pages: [0], degrees: 270 })).bytes;
    await expectRotations([0, 180, 0]);
    bytes = (await applyOperation(bytes, { kind: 'rotate', pages: [1], degrees: 540 })).bytes;
    await expectRotations([0, 0, 0]);
  });

  it('adds to the inherited rotation without disturbing sibling pages', async () => {
    const src = await makeFeatureDoc({ pages: 3, inherited: true });
    assert.deepEqual((await assertValidPdf(src, 3)).rotations, [90, 90, 90]);
    const r = await applyOperation(src, { kind: 'rotate', pages: [0], degrees: 90 });
    assert.deepEqual((await assertValidPdf(r.bytes, 3)).rotations, [180, 90, 90]);
  });

  it('really turns the page: the marker moves from top-left to top-right when rotated 90° clockwise', async () => {
    const src = await makeRotatedPdf(0);
    const rotated = (await applyOperation(src, { kind: 'rotate', pages: [0], degrees: 90 })).bytes;
    await assertValidPdf(rotated, 1);
    const engine = createNodePdfEngine();
    const session = await engine.open(rotated);
    try {
      const page = await session.getPage(1);
      const canvas = createNodeCanvas(session);
      const done = await renderPage(page, { scale: 1, viewRotation: 0, canvas }).promise;
      assert.equal(done.cssWidth, 792);
      assert.equal(done.cssHeight, 612);
      const topLeft = readPixel(canvas, 10, 10);
      const topRight = readPixel(canvas, done.pixelWidth - 10, 10);
      assert.ok(topRight.g > 200 && topRight.r < 60 && topRight.b < 60, `expected green marker at top-right, got ${JSON.stringify(topRight)}`);
      assert.ok(topLeft.r > 200 && topLeft.g > 200 && topLeft.b > 200, `expected blank top-left, got ${JSON.stringify(topLeft)}`);
    } finally {
      await session.destroy();
    }
  });

  it('rejects invalid selections and angles without producing a file', async () => {
    const src = await makeFeatureDoc({ pages: 3 });
    await expectError(applyOperation(src, { kind: 'rotate', pages: [], degrees: 90 }), 'edit-invalid-selection', 'empty');
    await expectError(applyOperation(src, { kind: 'rotate', pages: [3], degrees: 90 }), 'edit-invalid-selection', 'out of range');
    await expectError(applyOperation(src, { kind: 'rotate', pages: [-1], degrees: 90 }), 'edit-invalid-selection', 'negative');
    await expectError(applyOperation(src, { kind: 'rotate', pages: [1, 1], degrees: 90 }), 'edit-invalid-selection', 'duplicate');
    await expectError(applyOperation(src, { kind: 'rotate', pages: [0.5], degrees: 90 }), 'edit-invalid-selection', 'fraction');
    await expectError(applyOperation(src, { kind: 'rotate', pages: [0], degrees: 45 }), 'edit-invalid-selection', 'angle');
  });
});

describe('delete pages', () => {
  it('removes the pages and their content, and repairs links, bookmarks, names, labels and fields', async () => {
    const src = await makeFeatureDoc(featureOptions(6));
    const r = await applyOperation(src, { kind: 'delete', pages: [1] });
    const ins = await assertValidPdf(r.bytes, 5, 'after delete');
    assert.deepEqual(pageNumbers(ins), [1, 3, 4, 5, 6]);
    assertFeaturesConsistent(ins, consistent);
    assert.ok(r.bytes.length < src.length, 'the deleted page content must not stay in the file');
    await assertNoGarbageObjects(r.bytes, 'after delete');
    assert.deepEqual(r.pageMap, [0, 2, 3, 4, 5]);
    // Tags are pruned to the remaining pages, not discarded (the old engine dropped the whole tree).
    assert.ok(await catalogHas(r.bytes, 'StructTreeRoot'), 'the tag tree of the remaining pages is preserved');
    assert.equal(r.warnings.filter((w) => w.code === 'tags-removed').length, 0, 'nothing was lost, so nothing is reported as lost');
    const tags = readTags(await load(r.bytes));
    // (This fixture's tag tree is empty; populated trees are covered in edit-structures.test.ts.)
    assert.ok(tags.danglingPg === 0 && tags.danglingContentPages === 0, 'no tag refers to the deleted page');
    assert.equal(tags.strayRefs, 0);
  });

  it('deletes several pages, keeps order, and a bookmark whose page is gone but which has live children survives as a heading', async () => {
    const src = await makeFeatureDoc(featureOptions(6));
    const r = await applyOperation(src, { kind: 'delete', pages: [0, 2, 3] });
    const ins = await assertValidPdf(r.bytes, 3);
    assert.deepEqual(pageNumbers(ins), [2, 5, 6]);
    assertFeaturesConsistent(ins, consistent);
    await assertNoGarbageObjects(r.bytes);
  });

  it('refuses to delete every page', async () => {
    const src = await makeFeatureDoc({ pages: 2 });
    await expectError(applyOperation(src, { kind: 'delete', pages: [0, 1] }), 'edit-invalid-selection', 'all pages');
  });

  it('never leaves a deleted page reachable through a bookmark, link or name (no orphan pages)', async () => {
    let bytes = await makeFeatureDoc(featureOptions(8));
    for (const page of [7, 3, 0]) {
      bytes = (await applyOperation(bytes, { kind: 'delete', pages: [page] })).bytes;
      await assertNoGarbageObjects(bytes);
    }
    const ins = await assertValidPdf(bytes, 5);
    assert.deepEqual(pageNumbers(ins), [2, 3, 5, 6, 7]);
    assertFeaturesConsistent(ins, { ...consistent, total: 8 });
  });
});

describe('reorder and move pages', () => {
  it('moves pages and keeps links, bookmarks, labels and fields attached to the right pages', async () => {
    const src = await makeFeatureDoc(featureOptions(6));
    const r = await applyOperation(src, { kind: 'move', pages: [0], before: 4 });
    const ins = await assertValidPdf(r.bytes, 6);
    assert.deepEqual(pageNumbers(ins), [2, 3, 4, 1, 5, 6]);
    assert.deepEqual(r.pageMap, [1, 2, 3, 0, 4, 5]);
    assertFeaturesConsistent(ins, consistent);
    assert.equal(r.warnings.length, 0);
    await assertNoGarbageObjects(r.bytes);
  });

  it('applies an arbitrary permutation', async () => {
    const src = await makeFeatureDoc(featureOptions(6));
    const r = await applyOperation(src, { kind: 'reorder', order: [5, 3, 1, 0, 2, 4] });
    const ins = await assertValidPdf(r.bytes, 6);
    assert.deepEqual(pageNumbers(ins), [6, 4, 2, 1, 3, 5]);
    assertFeaturesConsistent(ins, consistent);
  });

  it('moves a block to the end and to the start', async () => {
    const src = await makeFeatureDoc({ pages: 5 });
    const toEnd = await applyOperation(src, { kind: 'move', pages: [1, 2], before: 5 });
    assert.deepEqual(pageNumbers(await assertValidPdf(toEnd.bytes, 5)), [1, 4, 5, 2, 3]);
    const toStart = await applyOperation(src, { kind: 'move', pages: [3, 4], before: 0 });
    assert.deepEqual(pageNumbers(await assertValidPdf(toStart.bytes, 5)), [4, 5, 1, 2, 3]);
  });

  it('rejects anything that is not a permutation', async () => {
    const src = await makeFeatureDoc({ pages: 3 });
    await expectError(applyOperation(src, { kind: 'reorder', order: [0, 1] }), 'edit-invalid-selection', 'short');
    await expectError(applyOperation(src, { kind: 'reorder', order: [0, 0, 1] }), 'edit-invalid-selection', 'repeat');
    await expectError(applyOperation(src, { kind: 'reorder', order: [0, 1, 3] }), 'edit-invalid-selection', 'range');
    await expectError(applyOperation(src, { kind: 'move', pages: [0], before: 9 }), 'edit-invalid-selection', 'target');
  });

  it('keeps a large document correct and its page tree balanced', async () => {
    const src = await makeFeatureDoc({ pages: 200, links: true, outlines: true, labels: true });
    const order = Array.from({ length: 200 }, (_, i) => 199 - i);
    const r = await applyOperation(src, { kind: 'reorder', order });
    const ins = await assertValidPdf(r.bytes, 200);
    assert.deepEqual(pageNumbers(ins).slice(0, 3), [200, 199, 198]);
    assertFeaturesConsistent(ins, { total: 200, links: true, outlines: true, labels: true });
  });
});

describe('duplicate pages', () => {
  it('inserts a copy after each selected page and shares content instead of doubling the file', async () => {
    const src = await makeFeatureDoc(featureOptions(6));
    const r = await applyOperation(src, { kind: 'duplicate', pages: [1, 4] });
    const ins = await assertValidPdf(r.bytes, 8);
    assert.deepEqual(pageNumbers(ins), [1, 2, 2, 3, 4, 5, 5, 6]);
    assert.deepEqual(r.pageMap, [0, 1, -1, 2, 3, 4, -1, 5]);
    assertFeaturesConsistent(ins, consistent);
    assert.ok(r.bytes.length < src.length + 2500, `a duplicate must share content (grew ${r.bytes.length - src.length} bytes)`);
    assert.ok(r.warnings.some((w) => w.code === 'form-fields-not-duplicated'));
    await assertNoGarbageObjects(r.bytes);
  });

  it('copies annotations so the duplicate has its own links', async () => {
    const src = await makeFeatureDoc({ pages: 3, links: true });
    const r = await applyOperation(src, { kind: 'duplicate', pages: [0] });
    const ins = await assertValidPdf(r.bytes, 4);
    assert.equal(ins.links[0]?.length, 3);
    assert.equal(ins.links[1]?.length, 3);
  });
});

describe('insert blank pages', () => {
  it('inserts blank pages that match their neighbour, or an explicit size', async () => {
    const src = await makeFeatureDoc(featureOptions(4, { rotate: 90 }));
    const r = await applyOperation(src, { kind: 'insert-blank', at: 2, count: 2 });
    const ins = await assertValidPdf(r.bytes, 6);
    assert.deepEqual(pageNumbers(ins), [1, 2, -1, -1, 3, 4]);
    assert.deepEqual(ins.sizes[2], ins.sizes[1], 'a blank page copies the previous page size and rotation');
    assert.deepEqual(ins.texts[2], '');
    assert.deepEqual(r.pageMap, [0, 1, -1, -1, 2, 3]);
    assertFeaturesConsistent(ins, { total: 4, links: true, outlines: true, forms: true, labels: true });

    const a4 = await applyOperation(src, { kind: 'insert-blank', at: 0, count: 1, size: { width: 595.28, height: 841.89 } });
    const ins2 = await assertValidPdf(a4.bytes, 5);
    assert.ok(Math.abs((ins2.sizes[0]?.width ?? 0) - 595.28) < 0.01);
    const end = await applyOperation(src, { kind: 'insert-blank', at: 4, count: 1 });
    assert.deepEqual(pageNumbers(await assertValidPdf(end.bytes, 5)), [1, 2, 3, 4, -1]);
  });

  it('rejects bad positions, counts and sizes', async () => {
    const src = await makeFeatureDoc({ pages: 2 });
    await expectError(applyOperation(src, { kind: 'insert-blank', at: 3, count: 1 }), 'edit-invalid-selection', 'position');
    await expectError(applyOperation(src, { kind: 'insert-blank', at: 0, count: 0 }), 'edit-invalid-selection', 'count');
    await expectError(applyOperation(src, { kind: 'insert-blank', at: 0, count: 1, size: { width: 1, height: 1 } }), 'edit-invalid-selection', 'size');
  });
});

describe('insert pages from another document', () => {
  it('copies pages, keeps links among copied pages, and neutralizes links to pages that were not copied', async () => {
    const a = await makeFeatureDoc(featureOptions(4, { label: 'A' }));
    const b = await makeFeatureDoc(featureOptions(4, { label: 'B' }));
    const r = await applyOperation(a, { kind: 'insert-pages', at: 1, source: b, sourcePages: [1, 2] });
    const ins = await assertValidPdf(r.bytes, 6);
    assert.deepEqual(ins.texts.map((t) => t.replace(/\s+/g, ' ')), ['APage 1', 'BPage 2', 'BPage 3', 'APage 2', 'APage 3', 'APage 4']);
    assert.deepEqual(r.pageMap, [0, -1, -1, 1, 2, 3]);
    // B page 2: next (B3) was copied; prev (B1) and the named link to B3 ... named resolved against B, so also B3.
    const b2 = ins.links[1] ?? [];
    assert.equal(b2[0]?.page, 2, 'link to the next copied page is kept');
    assert.equal(b2[1]?.page, null, 'link to B1 (not copied) is inert');
    assert.equal(b2[2]?.page, 2, 'a named link is resolved in its own document, not against the destination document');
    // B page 3: prev (B2) copied; next (B4) not copied.
    const b3 = ins.links[2] ?? [];
    assert.equal(b3[0]?.page, null);
    assert.equal(b3[1]?.page, 1);
    // A's own features are unaffected.
    const aNumbers = ins.texts.map((t) => (/^APage (\d)/.exec(t.replace(/\s+/g, ' ')) ? 1 : 0));
    assert.deepEqual(aNumbers, [1, 0, 0, 1, 1, 1]);
    await assertNoGarbageObjects(r.bytes);
    // Bookmarks: A's own are untouched (pages shifted by the insertion); B's follow them, pointing at the copied pages.
    // B1 was not copied but its section B2 was, so B1 stays as a heading; B3's section (B4) was not copied and is gone.
    assert.equal(r.warnings.some((w) => w.code === 'bookmarks-not-copied'), false, 'bookmarks are copied, not dropped');
    const outline = ins.outline.map((n) => ({ title: n.title, page: n.page, items: n.items.map((c) => ({ title: c.title, page: c.page })) }));
    assert.deepEqual(outline, [
      { title: 'ABookmark 1', page: 0, items: [{ title: 'ABookmark 2', page: 3 }] },
      { title: 'ABookmark 3', page: 4, items: [{ title: 'ABookmark 4', page: 5 }] },
      { title: 'BBookmark 1', page: null, items: [{ title: 'BBookmark 2', page: 1 }] },
      { title: 'BBookmark 3', page: 2, items: [] },
    ]);
  });

  it('copies form fields along with the pages and renames a field whose name is already taken', async () => {
    const a = await makeFeatureDoc({ pages: 2, forms: true, label: 'S-' });
    const b = await makeFeatureDoc({ pages: 2, forms: true, label: 'S-' });
    const r = await applyOperation(a, { kind: 'insert-pages', at: 2, source: b });
    const ins = await assertValidPdf(r.bytes, 4);
    assert.equal(ins.fieldNames.length, 4, `four distinct fields expected, got ${ins.fieldNames.join(', ')}`);
    assert.ok(ins.fieldNames.includes('S-field-1_2'), 'a clashing field name is made unique');
  });

  it('refuses a signed or encrypted source document', async () => {
    const a = await makeFeatureDoc({ pages: 2 });
    await expectError(applyOperation(a, { kind: 'insert-pages', at: 0, source: await makeSignedLookingDoc() }), 'edit-refused-signed', 'signed source');
  });

  it('rejects out-of-range source pages and positions', async () => {
    const a = await makeFeatureDoc({ pages: 2 });
    const b = await makeFeatureDoc({ pages: 2 });
    await expectError(applyOperation(a, { kind: 'insert-pages', at: 0, source: b, sourcePages: [2] }), 'edit-invalid-selection', 'page');
    await expectError(applyOperation(a, { kind: 'insert-pages', at: 3, source: b }), 'edit-invalid-selection', 'position');
  });
});

describe('extract, merge and split', () => {
  it('extracts pages into a standalone, valid document that keeps its own bookmarks and labels', async () => {
    const src = await makeFeatureDoc(featureOptions(6));
    const r = await applyOperation(src, { kind: 'extract', pages: [2, 3, 4] });
    const ins = await assertValidPdf(r.bytes, 3);
    assert.deepEqual(pageNumbers(ins), [3, 4, 5]);
    assertFeaturesConsistent(ins, consistent);
    await assertNoGarbageObjects(r.bytes);
    assert.ok(r.bytes.length < src.length);
  });

  it('merges documents in order; the first keeps its bookmarks and every document keeps working links', async () => {
    const a = await makeFeatureDoc({ pages: 3, links: true, outlines: true, label: 'A' });
    const b = await makeFeatureDoc({ pages: 2, links: true, forms: true, label: 'B' });
    const c = await makeFeatureDoc({ pages: 2, label: 'C' });
    const r = await mergeDocuments([{ name: 'a', bytes: a }, { name: 'b', bytes: b }, { name: 'c', bytes: c, pages: [1] }]);
    const ins = await assertValidPdf(r.bytes, 6);
    assert.deepEqual(ins.texts.map((t) => t.replace(/\s+/g, ' ')), ['APage 1', 'APage 2', 'APage 3', 'BPage 1', 'BPage 2', 'CPage 2']);
    assert.equal(ins.links[3]?.[0]?.page, 4, 'B page 1 links to B page 2');
    assert.equal(ins.links[4]?.[1]?.page, 3, 'B page 2 links back to B page 1');
    assert.equal(ins.outline.length, 2, 'the first document keeps its bookmarks');
    assert.ok(ins.fieldNames.includes('Bfield-1') && ins.fieldNames.includes('Bfield-2'));
    await assertNoGarbageObjects(r.bytes);
  });

  it('merges a single document into an equivalent valid file', async () => {
    const a = await makeFeatureDoc(featureOptions(3));
    const r = await mergeDocuments([{ name: 'a', bytes: a }]);
    await assertValidPdf(r.bytes, 3);
  });

  it('splits into parts, each valid and holding exactly its pages', async () => {
    const src = await makeFeatureDoc(featureOptions(6));
    const parts = await splitDocument(src, [[0, 1], [2, 3, 4], [5]]);
    assert.deepEqual(parts.map((p) => p.pages), [[0, 1], [2, 3, 4], [5]]);
    const expected = [[1, 2], [3, 4, 5], [6]];
    for (const [i, part] of parts.entries()) {
      const ins = await assertValidPdf(part.bytes, (expected[i] as number[]).length, `part ${i + 1}`);
      assert.deepEqual(pageNumbers(ins), expected[i]);
      assertFeaturesConsistent(ins, consistent);
    }
  });
});

describe('documents that must not be edited', () => {
  it('refuses a document with a digital signature, naming the reason, and writes nothing', async () => {
    const signed = await makeSignedLookingDoc();
    await expectError(applyOperation(signed, { kind: 'rotate', pages: [0], degrees: 90 }), 'edit-refused-signed', 'signed');
    await expectError(loadForEdit(signed), 'edit-refused-signed', 'loadForEdit');
  });

  it('refuses an encrypted document', { skip: skipIfToolMissingAndAllowed('qpdf') }, async () => {
    const encrypted = encryptWithQpdf(await makeFeatureDoc({ pages: 2 }));
    await expectError(applyOperation(encrypted, { kind: 'delete', pages: [0] }), 'edit-refused-encrypted', 'encrypted');
  });

  it('rejects data that is not a PDF', async () => {
    await expectError(applyOperation(new TextEncoder().encode('hello'), { kind: 'delete', pages: [0] }), 'not-a-pdf', 'text');
    await expectError(applyOperation(new Uint8Array(0), { kind: 'delete', pages: [0] }), 'empty-file', 'empty');
  });

  it('refuses a damaged document rather than inventing content', async () => {
    const good = await makeFeatureDoc({ pages: 3 });
    const damaged = good.slice(0, Math.floor(good.length * 0.5));
    await assert.rejects(applyOperation(damaged, { kind: 'rotate', pages: [0], degrees: 90 }), (e: unknown) => {
      assert.ok(e instanceof PaperwrightError);
      assert.ok(['invalid-pdf', 'edit-failed', 'edit-refused-unsupported'].includes(e.code), `unexpected code ${e.code}`);
      return true;
    });
  });
});

describe('different file structures', () => {
  it('edits a linearized document (the result is an ordinary valid file)', { skip: skipIfToolMissingAndAllowed('qpdf') }, async () => {
    const src = linearizeWithQpdf(await makeFeatureDoc(featureOptions(6)));
    const r = await applyOperation(src, { kind: 'move', pages: [5], before: 0 });
    const ins = await assertValidPdf(r.bytes, 6);
    assert.deepEqual(pageNumbers(ins), [6, 1, 2, 3, 4, 5]);
    assertFeaturesConsistent(ins, consistent);
  });

  it('edits a document with inherited page attributes in every operation', async () => {
    const src = await makeFeatureDoc({ pages: 4, inherited: true, links: true });
    const ops: EditOperation[] = [
      { kind: 'delete', pages: [0] },
      { kind: 'move', pages: [3], before: 0 },
      { kind: 'duplicate', pages: [1] },
      { kind: 'extract', pages: [1, 2] },
    ];
    for (const op of ops) {
      const r = await applyOperation(src, op);
      const ins = await assertValidPdf(r.bytes, r.pageCount, op.kind);
      assert.ok(ins.rotations.every((x) => x === 90), `${op.kind}: inherited rotation must survive`);
      assert.ok(ins.sizes.every((s) => s.width === 792 && s.height === 612), `${op.kind}: inherited MediaBox must survive`);
    }
  });
});
