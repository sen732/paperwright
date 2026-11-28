import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  boxSize,
  normalizeRotation,
  pdfPointToViewport,
  rotateView,
  rotatedSize,
  totalRotation,
  viewportPointToPdf,
  type PdfBox,
  type Rotation,
} from '../../src/shared/geometry';

const ROTATIONS: Rotation[] = [0, 90, 180, 270];

describe('normalizeRotation', () => {
  it('wraps positive, negative and large multiples of 90', () => {
    assert.equal(normalizeRotation(0), 0);
    assert.equal(normalizeRotation(90), 90);
    assert.equal(normalizeRotation(360), 0);
    assert.equal(normalizeRotation(450), 90);
    assert.equal(normalizeRotation(-90), 270);
    assert.equal(normalizeRotation(-450), 270);
  });

  it('rejects angles that are not multiples of 90', () => {
    assert.throws(() => normalizeRotation(45), RangeError);
    assert.throws(() => normalizeRotation(Number.NaN), RangeError);
    assert.throws(() => normalizeRotation(Infinity), RangeError);
  });
});

describe('rotateView / totalRotation', () => {
  it('four clockwise turns return to the start', () => {
    let r: Rotation = 0;
    for (let i = 0; i < 4; i++) r = rotateView(r, 'cw');
    assert.equal(r, 0);
  });

  it('counter-clockwise from 0 gives 270', () => {
    assert.equal(rotateView(0, 'ccw'), 270);
  });

  it('adds the page /Rotate to the view rotation', () => {
    assert.equal(totalRotation(90, 90), 180);
    assert.equal(totalRotation(270, 180), 90);
    assert.equal(totalRotation(0, 0), 0);
  });
});

describe('rotatedSize / boxSize', () => {
  it('swaps width and height only for 90 and 270', () => {
    const size = { width: 612, height: 792 };
    assert.deepEqual(rotatedSize(size, 0), size);
    assert.deepEqual(rotatedSize(size, 180), size);
    assert.deepEqual(rotatedSize(size, 90), { width: 792, height: 612 });
    assert.deepEqual(rotatedSize(size, 270), { width: 792, height: 612 });
  });

  it('computes a box size regardless of corner order', () => {
    assert.deepEqual(boxSize([100, 100, 400, 500]), { width: 300, height: 400 });
    assert.deepEqual(boxSize([400, 500, 100, 100]), { width: 300, height: 400 });
  });
});

describe('PDF <-> viewport coordinate conversion', () => {
  const box: PdfBox = [100, 100, 400, 500]; // 300 x 400, non-zero origin

  it('maps the four corners of the box correctly for every rotation (scale 1)', () => {
    // Corners in PDF space: bottom-left, bottom-right, top-right, top-left.
    const bl = { x: 100, y: 100 };
    const br = { x: 400, y: 100 };
    const tr = { x: 400, y: 500 };
    const tl = { x: 100, y: 500 };

    // Rotation 0: top-left of the page is viewport (0,0).
    assert.deepEqual(pdfPointToViewport(tl, box, 1, 0), { x: 0, y: 0 });
    assert.deepEqual(pdfPointToViewport(br, box, 1, 0), { x: 300, y: 400 });

    // Rotation 90 clockwise: the page's bottom-left moves to the viewport top-left.
    assert.deepEqual(pdfPointToViewport(bl, box, 1, 90), { x: 0, y: 0 });
    assert.deepEqual(pdfPointToViewport(tr, box, 1, 90), { x: 400, y: 300 });

    // Rotation 180: the page's bottom-right is the viewport top-left.
    assert.deepEqual(pdfPointToViewport(br, box, 1, 180), { x: 0, y: 0 });
    assert.deepEqual(pdfPointToViewport(tl, box, 1, 180), { x: 300, y: 400 });

    // Rotation 270: the page's top-right is the viewport top-left.
    assert.deepEqual(pdfPointToViewport(tr, box, 1, 270), { x: 0, y: 0 });
    assert.deepEqual(pdfPointToViewport(bl, box, 1, 270), { x: 400, y: 300 });
  });

  it('scales coordinates', () => {
    assert.deepEqual(pdfPointToViewport({ x: 400, y: 100 }, box, 2, 0), { x: 600, y: 800 });
  });

  it('round-trips arbitrary points for every rotation and scale', () => {
    for (const rotation of ROTATIONS) {
      for (const scale of [0.5, 1, 1.75, 4]) {
        for (const point of [
          { x: 100, y: 100 },
          { x: 250.5, y: 333.25 },
          { x: 400, y: 500 },
        ]) {
          const there = pdfPointToViewport(point, box, scale, rotation);
          const back = viewportPointToPdf(there, box, scale, rotation);
          assert.ok(Math.abs(back.x - point.x) < 1e-9, `x @ rot ${rotation} scale ${scale}`);
          assert.ok(Math.abs(back.y - point.y) < 1e-9, `y @ rot ${rotation} scale ${scale}`);
        }
      }
    }
  });
});
