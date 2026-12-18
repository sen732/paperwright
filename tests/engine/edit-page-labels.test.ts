/** Custom page labels: written by the editor, read back by pdf.js (independent) and by the editor, and carried through page edits. */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { formatPageLabel, readPageLabelRanges } from '../../src/engine/edit/page-labels';
import { applyOperation } from '../../src/engine/edit/operations';
import type { PageLabelRange } from '../../src/engine/edit/types';
import { createNodePdfEngine } from '../../src/engine/node/node-engine';
import { PaperwrightError } from '../../src/shared/errors';
import { assertValidPdf } from '../support/edit-assertions';
import { makeFeatureDoc } from '../support/edit-fixtures';

const engine = createNodePdfEngine();

async function labelsByPdfJs(bytes: Uint8Array): Promise<string[] | null> {
  const session = await engine.open(bytes);
  try {
    return await (session as unknown as { proxy: any }).proxy.getPageLabels();
  } finally {
    await session.destroy();
  }
}
const set = async (bytes: Uint8Array, ranges: PageLabelRange[]): Promise<Uint8Array> => (await applyOperation(bytes, { kind: 'page-labels', ranges })).bytes;
const read = async (bytes: Uint8Array) => readPageLabelRanges(await PDFDocument.load(bytes));

describe('page labels', () => {
  it('writes roman front matter, a lettered appendix with a prefix and a restart, exactly as another reader shows them', async () => {
    const original = await makeFeatureDoc({ pages: 9 });
    const ranges: PageLabelRange[] = [
      { from: 0, style: 'r', prefix: '', start: 1 },
      { from: 3, style: 'D', prefix: '', start: 1 },
      { from: 6, style: 'D', prefix: 'A-', start: 10 },
      { from: 8, style: null, prefix: 'Index', start: 1 },
    ];
    const out = await set(original, ranges);
    await assertValidPdf(out, 9, 'with page labels');
    assert.deepEqual(await labelsByPdfJs(out), ['i', 'ii', 'iii', '1', '2', '3', 'A-10', 'A-11', 'Index']);
    assert.deepEqual(await read(out), ranges);
    // My own formatter agrees with the other reader for every page.
    const mine = ranges.flatMap((r, i) => Array.from({ length: (ranges[i + 1]?.from ?? 9) - r.from }, (_, k) => formatPageLabel(r, k)));
    assert.deepEqual(mine, await labelsByPdfJs(out));
  });

  it('formats roman numerals and letters the way the specification does', async () => {
    const r = (style: PageLabelRange['style'], start = 1) => ({ from: 0, style, prefix: '', start });
    assert.deepEqual([1, 4, 9, 14, 40, 90, 400, 1994, 3999].map((n) => formatPageLabel(r('R', n), 0)), ['I', 'IV', 'IX', 'XIV', 'XL', 'XC', 'CD', 'MCMXCIV', 'MMMCMXCIX']);
    assert.deepEqual([1, 26, 27, 28, 52, 53].map((n) => formatPageLabel(r('a', n), 0)), ['a', 'z', 'aa', 'bb', 'zz', 'aaa']);
    // Check against pdf.js for a longer lettered run
    const out = await set(await makeFeatureDoc({ pages: 30 }), [{ from: 0, style: 'A', prefix: '', start: 1 }]);
    assert.deepEqual(await labelsByPdfJs(out), Array.from({ length: 30 }, (_, k) => formatPageLabel(r('A'), k)));
  });

  it('keeps labels with their pages when pages are moved or deleted afterwards, and removes them on request', async () => {
    const base = await set(await makeFeatureDoc({ pages: 6 }), [{ from: 0, style: 'r', prefix: '', start: 1 }, { from: 2, style: 'D', prefix: '', start: 1 }]);
    assert.deepEqual(await labelsByPdfJs(base), ['i', 'ii', '1', '2', '3', '4']);
    const deleted = (await applyOperation(base, { kind: 'delete', pages: [0] })).bytes;
    assert.deepEqual(await labelsByPdfJs(deleted), ['ii', '1', '2', '3', '4']);
    const none = await set(deleted, []);
    assert.equal(await labelsByPdfJs(none), null);
    assert.deepEqual(await read(none), []);
    assert.equal((await PDFDocument.load(none)).catalog.get((await PDFDocument.load(none)).context.obj('PageLabels') as never), undefined);
  });

  it('refuses a scheme that would be wrong, changing nothing', async () => {
    const bytes = await makeFeatureDoc({ pages: 5 });
    const D = (from: number, extra: Partial<PageLabelRange> = {}): PageLabelRange => ({ from, style: 'D', prefix: '', start: 1, ...extra });
    const bad: Array<[PageLabelRange[], RegExp]> = [
      [[D(1)], /first range must start on the first page/],
      [[D(0), D(0)], /after the one before/],
      [[D(0), D(9)], /does not exist/],
      [[D(0, { start: 0 })], /whole number/],
      [[D(0, { start: 1.5 })], /whole number/],
      [[D(0, { style: 'X' as never })], /unknown numbering style/],
      [[D(0, { style: null })], /neither a numbering style nor a prefix/],
      [[D(0, { prefix: 'a'.repeat(101) })], /longer than 100/],
      [[D(0, { prefix: 'a\u0000b' })], /control characters/],
    ];
    for (const [ranges, message] of bad) await assert.rejects(set(bytes, ranges), (e: unknown) => e instanceof PaperwrightError && message.test(e.message), message.source);
  });
});
