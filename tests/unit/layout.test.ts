import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  computeLayout,
  pageIndexAtOffset,
  scrollOffsetForPage,
  visiblePageRange,
} from '../../src/shared/layout';

const sizes = [
  { width: 600, height: 800 },
  { width: 800, height: 600 },
  { width: 600, height: 800 },
  { width: 600, height: 800 },
];
const options = { gap: 10, padding: 20 };

describe('computeLayout', () => {
  it('stacks pages with gaps and padding, scaled', () => {
    const layout = computeLayout(sizes, 0.5, options);
    assert.deepEqual(layout.heights, [400, 300, 400, 400]);
    assert.deepEqual(layout.widths, [300, 400, 300, 300]);
    assert.deepEqual(layout.offsets, [20, 430, 740, 1150]);
    assert.equal(layout.totalHeight, 1150 + 400 + 20);
    assert.equal(layout.maxWidth, 400);
  });

  it('handles an empty document', () => {
    const layout = computeLayout([], 1, options);
    assert.deepEqual(layout.offsets, []);
    assert.equal(layout.totalHeight, 40);
    assert.equal(pageIndexAtOffset(layout, 100), -1);
    assert.equal(visiblePageRange(layout, 0, 500, 0), null);
  });

  it('offsets never overlap', () => {
    const layout = computeLayout(sizes, 1.37, options);
    for (let i = 1; i < layout.offsets.length; i++) {
      const prevBottom = (layout.offsets[i - 1] ?? 0) + (layout.heights[i - 1] ?? 0);
      assert.equal((layout.offsets[i] ?? 0) - prevBottom, options.gap);
    }
  });
});

describe('pageIndexAtOffset', () => {
  const layout = computeLayout(sizes, 1, options); // offsets 20, 830, 1440, 2250

  it('returns the last page whose top is at or above the anchor', () => {
    assert.equal(pageIndexAtOffset(layout, 0), 0);
    assert.equal(pageIndexAtOffset(layout, 20), 0);
    assert.equal(pageIndexAtOffset(layout, 829), 0);
    assert.equal(pageIndexAtOffset(layout, 830), 1);
    assert.equal(pageIndexAtOffset(layout, 1439), 1);
    assert.equal(pageIndexAtOffset(layout, 1440), 2);
    assert.equal(pageIndexAtOffset(layout, 99999), 3);
  });
});

describe('scrollOffsetForPage', () => {
  const layout = computeLayout(sizes, 1, options);

  it('scrolls to the page top minus padding, never negative', () => {
    assert.equal(scrollOffsetForPage(layout, 0, 20), 0);
    assert.equal(scrollOffsetForPage(layout, 1, 20), 810);
    assert.equal(scrollOffsetForPage(layout, 99, 20), 0);
  });

  it('round-trips with pageIndexAtOffset', () => {
    for (let i = 0; i < sizes.length; i++) {
      const offset = scrollOffsetForPage(layout, i, 20) + 20;
      assert.equal(pageIndexAtOffset(layout, offset), i);
    }
  });
});

describe('visiblePageRange', () => {
  const layout = computeLayout(sizes, 1, options);

  it('finds pages intersecting the viewport', () => {
    assert.deepEqual(visiblePageRange(layout, 0, 500, 0), { first: 0, last: 0 });
    assert.deepEqual(visiblePageRange(layout, 700, 300, 0), { first: 0, last: 1 });
    assert.deepEqual(visiblePageRange(layout, 1500, 100, 0), { first: 2, last: 2 });
  });

  it('extends by the margin', () => {
    // Pages span 20-820, 830-1430, 1440-2240, 2250-3050.
    // Window 1200-1900 (margin 300) touches pages 1 and 2 only.
    assert.deepEqual(visiblePageRange(layout, 1500, 100, 300), { first: 1, last: 2 });
    // Window 700-2400 (margin 800) reaches back into page 0 and forward into page 3.
    assert.deepEqual(visiblePageRange(layout, 1500, 100, 800), { first: 0, last: 3 });
  });

  it('returns null when the viewport is past the end', () => {
    assert.equal(visiblePageRange(layout, 99999, 500, 0), null);
  });
});
