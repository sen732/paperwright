/** Replacing pages by pages of another PDF: what is shown, where bookmarks and links lead, labels, comments, and counts that differ. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PDFDocument, PDFName, degrees } from 'pdf-lib';
import { applyOperation, type EditOperation } from '../../src/engine/edit';
import { assertNoGarbageObjects, assertValidPdf } from '../support/edit-assertions';
import { makeFeatureDoc } from '../support/edit-fixtures';
import { flattenOutline } from '../support/edit-inspect';
import { danglingDestinations, load } from '../support/edit-structure';

const ALL = { links: true, outlines: true, namedDests: true, forms: true, labels: true, tagged: true } as const;
const doc = () => makeFeatureDoc({ pages: 6, ...ALL });
const other = (pages: number, extra: Record<string, unknown> = {}) => makeFeatureDoc({ pages, label: 'New ', outlines: true, ...extra });
const replace = async (o: Omit<Extract<EditOperation, { kind: 'replace-pages' }>, 'kind'>, bytes?: Uint8Array) => applyOperation(bytes ?? (await doc()), { kind: 'replace-pages', ...o });
/** `n` for a page of the document, `New n` for one of the source. */
const shown = (texts: string[]): string[] => texts.map((t) => /(New )?\D*(\d+)/.exec(t)!).map((m) => `${m[1] ?? ''}${m[2]}`);

describe('replace pages', () => {
  it('shows the new pages in the place of the old ones; bookmarks, labels and page order stay', async () => {
    const src = await doc();
    const before = await assertValidPdf(src, 6);
    const r = await replace({ pages: [1, 3], source: await other(2), keepAnnotations: false }, src);
    const ins = await assertValidPdf(r.bytes, 6, 'replaced');
    assert.deepEqual(shown(ins.texts), ['1', 'New 1', '3', 'New 2', '5', '6']);
    assert.deepEqual(ins.labels, before.labels);
    assert.deepEqual(flattenOutline(ins.outline), flattenOutline(before.outline), 'the same bookmarks lead to the same places');
    assert.equal(danglingDestinations(await load(r.bytes)), 0);
    await assertNoGarbageObjects(r.bytes, 'replaced');
    assert.deepEqual(r.pageMap, [0, 1, 2, 3, 4, 5]);
    assert.deepEqual(r.changedPages, [1, 3]);
  });

  it('links on other pages lead to the new page', async () => {
    const src = await doc();
    const was = await assertValidPdf(src, 6);
    const ins = await assertValidPdf((await replace({ pages: [1], source: await other(1), keepAnnotations: false }, src)).bytes, 6);
    assert.deepEqual(ins.links.filter((_, i) => i !== 1), was.links.filter((_, i) => i !== 1));
    assert.ok(was.links[1]!.length > 0 && ins.links[1]!.length === 0, 'the old page took its own links with it');
  });

  it('keeps the comments, links and fields of the old page when asked', async () => {
    const src = await doc();
    const was = await assertValidPdf(src, 6);
    const r = await replace({ pages: [1], source: await other(1), keepAnnotations: true }, src);
    const ins = await assertValidPdf(r.bytes, 6);
    assert.deepEqual(ins.links, was.links);
    assert.deepEqual(ins.fieldNames, was.fieldNames);
    const out = await load(r.bytes);
    const page = out.getPage(1);
    const annots = page.node.Annots()!;
    for (let i = 0; i < annots.size(); i++) {
      const p = (annots.lookup(i) as unknown as { get(n: PDFName): unknown }).get(PDFName.of('P'));
      if (p !== undefined) assert.equal(String(p), String(page.ref));
    }
    await assertNoGarbageObjects(r.bytes);
  });

  it('takes size and rotation from the new page', async () => {
    const s = await PDFDocument.create();
    s.addPage([300, 500]).setRotation(degrees(90));
    s.getPage(0).drawText('New 1');
    const r = await replace({ pages: [0], source: await s.save(), keepAnnotations: false });
    const ins = await assertValidPdf(r.bytes, 6);
    assert.deepEqual(ins.sizes[0], { width: 500, height: 300 });
    assert.equal(ins.rotations[0], 90);
    assert.deepEqual(ins.sizes[1], { width: 612, height: 792 });
  });

  it('more new pages follow the last replaced one; with fewer, the pages left over go', async () => {
    const more = await replace({ pages: [1, 2], source: await other(4), keepAnnotations: false });
    const a = await assertValidPdf(more.bytes, 8);
    assert.deepEqual(shown(a.texts), ['1', 'New 1', 'New 2', 'New 3', 'New 4', '4', '5', '6']);
    assert.deepEqual(more.pageMap, [0, 1, 2, -1, -1, 3, 4, 5]);
    const fewer = await replace({ pages: [1, 2, 4], source: await other(3), sourcePages: [2], keepAnnotations: true });
    const b = await assertValidPdf(fewer.bytes, 4);
    assert.deepEqual(shown(b.texts), ['1', 'New 3', '4', '6']);
    assert.equal(danglingDestinations(await load(fewer.bytes)), 0);
    await assertNoGarbageObjects(fewer.bytes);
  });

  it('can replace every page, and refuses pages that do not exist', async () => {
    const all = await replace({ pages: [0, 1, 2, 3, 4, 5], source: await other(1), keepAnnotations: false });
    assert.deepEqual(shown((await assertValidPdf(all.bytes, 1)).texts), ['New 1']);
    await assert.rejects(replace({ pages: [6], source: await other(1), keepAnnotations: false }));
    await assert.rejects(replace({ pages: [0], source: await other(1), sourcePages: [3], keepAnnotations: false }));
  });
});
