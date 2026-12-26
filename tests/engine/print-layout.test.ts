/** Which page goes where on which sheet: sizes, turning, margins, several pages on a sheet, and pages that do not fit. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isCut, layoutSheets, printOrder, type PrintPage, type PrintSettings } from '../../src/engine/print/layout';

const A4 = { width: 595.28, height: 841.89 };
const LETTER = { width: 612, height: 792 };
const settings = (o: Partial<PrintSettings> = {}): PrintSettings => ({ paper: A4, orientation: 'auto', scale: 'fit', percent: 100, margin: 18, pagesPerSheet: 1, ...o });
const page = (index: number, width: number, height: number): PrintPage => ({ index, width, height });
const near = (a: number, b: number, what = ''): void => assert.ok(Math.abs(a - b) < 0.01, `${what} ${a} is not ${b}`);

describe('print layout', () => {
  it('orders pages: odd, even, last first', () => {
    assert.deepEqual(printOrder([0, 1, 2, 3, 4], 'odd', false), [0, 2, 4]);
    assert.deepEqual(printOrder([0, 1, 2, 3, 4], 'even', false), [1, 3]);
    assert.deepEqual(printOrder([0, 1, 2], 'all', true), [2, 1, 0]);
    assert.deepEqual(printOrder([4, 0], 'all', false), [4, 0], 'the order that was typed is kept');
  });

  it('fits inside the margins, centred, without changing proportions', () => {
    const [s] = layoutSheets([page(0, 612, 792)], settings());
    const i = s!.items[0]!;
    near(i.width / i.height, 612 / 792, 'proportions');
    near(i.x + i.width / 2, A4.width / 2, 'centre x');
    near(i.y + i.height / 2, A4.height / 2, 'centre y');
    near(i.width, A4.width - 36, 'as wide as the margins allow');
    assert.equal(i.turn, 0);
  });

  it('shrinks only pages that are too large; actual size keeps every page as it is', () => {
    const small = page(0, 200, 300);
    const large = page(1, 1190, 1684);
    const shrunk = layoutSheets([small, large], settings({ scale: 'shrink' }));
    assert.equal(shrunk[0]!.items[0]!.scale, 1);
    assert.ok(shrunk[1]!.items[0]!.scale < 0.5);
    assert.equal(shrunk.some(isCut), false);
    const actual = layoutSheets([small, large], settings({ scale: 'actual' }));
    assert.deepEqual(actual.map((s) => s.items[0]!.scale), [1, 1]);
    assert.deepEqual(actual.map(isCut), [false, true], 'the large page reaches past the paper');
    near(layoutSheets([small], settings({ scale: 'custom', percent: 50 }))[0]!.items[0]!.width, 100);
  });

  it('an A4 page at actual size on A4 paper covers the whole sheet and is not reported as cut', () => {
    const [s] = layoutSheets([page(0, 595.28, 841.89)], settings({ scale: 'actual' }));
    near(s!.items[0]!.x, 0);
    near(s!.items[0]!.y, 0);
    assert.equal(isCut(s!), false);
  });

  it('keeps one paper direction for the job and turns the pages that lie the other way', () => {
    const sheets = layoutSheets([page(0, 612, 792), page(1, 792, 612)], settings({ paper: LETTER, scale: 'actual' }));
    assert.deepEqual(sheets.map((s) => [s.width, s.height]), [[612, 792], [612, 792]]);
    assert.deepEqual(sheets.map((s) => s.items[0]!.turn), [0, 90]);
    near(sheets[1]!.items[0]!.width, 612, 'turned page fills the paper');
    const wide = layoutSheets([page(0, 792, 612)], settings({ paper: LETTER }))[0]!;
    assert.deepEqual([wide.width, wide.height, wide.items[0]!.turn], [792, 612, 0], 'automatic direction follows the first page');
    assert.equal(layoutSheets([page(0, 612, 792)], settings({ paper: LETTER, orientation: 'landscape' }))[0]!.items[0]!.turn, 90);
  });

  it('puts several pages on a sheet in reading order, none overlapping or cut', () => {
    const pages = Array.from({ length: 11 }, (_, i) => page(i, 612, 792));
    for (const n of [2, 4, 6, 9, 16] as const) {
      const sheets = layoutSheets(pages, settings({ pagesPerSheet: n }));
      assert.equal(sheets.length, Math.ceil(11 / n));
      assert.deepEqual(sheets.flatMap((s) => s.items.map((i) => i.page)), pages.map((p) => p.index));
      assert.equal(sheets.some(isCut), false);
      for (const s of sheets) {
        assert.equal(s.width > s.height, n === 2 || n === 6, `${n} on a sheet: paper direction`);
        for (const [a, p] of s.items.entries()) {
          assert.equal(p.turn, 0);
          for (const q of s.items.slice(a + 1)) assert.ok(p.x + p.width <= q.x || q.x + q.width <= p.x || p.y + p.height <= q.y || q.y + q.height <= p.y, 'pages overlap');
        }
      }
      const [first, second] = sheets[0]!.items;
      assert.ok(second!.x > first!.x && Math.abs(second!.y - first!.y) < 0.01, 'the second page is to the right of the first');
    }
  });

  it('can use the first page as the paper, and does nothing without pages', () => {
    const [s] = layoutSheets([page(0, 300, 400)], settings({ paper: null, scale: 'actual' }));
    assert.deepEqual([s!.width, s!.height], [300, 400]);
    assert.deepEqual(layoutSheets([], settings()), []);
  });
});
