import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { TextRunListing } from '../../src/engine/edit';
import { markupRects } from '../../src/renderer/viewer/annotation-layer';

const line = (text: string, x: number, y: number, width: number) => ({ runs: [], texts: [], text, fontSize: 12, rect: { x, y, width, height: 12 } });
const listing = { pageWidth: 612, pageHeight: 792, runs: [], blocks: [], problem: null, hasFormObjects: false, lines: [line('First line of text', 72, 100, 200), line('Second line of text', 72, 114, 220), line('Third line of text', 72, 128, 180)] } as unknown as TextRunListing;

describe('text markup from a drag', () => {
  it('one line: only the dragged part, in either direction', () => {
    const a = markupRects(listing, { x: 100, y: 105 }, { x: 150, y: 107 });
    const b = markupRects(listing, { x: 150, y: 107 }, { x: 100, y: 105 });
    assert.deepEqual(a, [{ x: 100, y: 100, width: 50, height: 12 }]);
    assert.deepEqual(b, a);
    assert.deepEqual(markupRects(listing, { x: 100, y: 106 }, { x: 150, y: 106 }), a, 'a perfectly level drag');
  });
  it('several lines: the first from the start, the last up to the end, the ones between whole', () => {
    const r = markupRects(listing, { x: 120, y: 104 }, { x: 160, y: 133 });
    assert.deepEqual(r.map((x) => [x.x, x.width]), [[120, 152], [72, 220], [72, 88]]);
    const up = markupRects(listing, { x: 160, y: 133 }, { x: 120, y: 104 });
    assert.deepEqual(up, r);
  });
  it('a drag over empty space marks nothing, and a drag clipped to a line never leaves it', () => {
    assert.deepEqual(markupRects(listing, { x: 100, y: 300 }, { x: 200, y: 320 }), []);
    assert.deepEqual(markupRects(listing, { x: 10, y: 105 }, { x: 600, y: 107 }), [{ x: 72, y: 100, width: 200, height: 12 }]);
  });
});
