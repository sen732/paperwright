import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DEFAULT_ZOOM,
  MAX_ZOOM,
  MIN_ZOOM,
  ZOOM_STEPS,
  clampZoom,
  fitPageScale,
  fitWidthScale,
  formatZoomPercent,
  limitOutputScale,
  resolveScale,
  zoomIn,
  zoomOut,
} from '../../src/shared/zoom';

describe('clampZoom', () => {
  it('clamps to the allowed range and repairs non-finite values', () => {
    assert.equal(clampZoom(0.001), MIN_ZOOM);
    assert.equal(clampZoom(1000), MAX_ZOOM);
    assert.equal(clampZoom(1.5), 1.5);
    assert.equal(clampZoom(Number.NaN), DEFAULT_ZOOM);
    assert.equal(clampZoom(Infinity), DEFAULT_ZOOM);
  });
});

describe('zoomIn / zoomOut', () => {
  it('step through the presets', () => {
    assert.equal(zoomIn(1), 1.25);
    assert.equal(zoomOut(1), 0.75);
    assert.equal(zoomIn(0.1), 0.25);
    assert.equal(zoomOut(0.25), 0.1);
  });

  it('from a value between presets, go to the adjacent preset', () => {
    assert.equal(zoomIn(1.1), 1.25);
    assert.equal(zoomOut(1.1), 1);
    assert.equal(zoomIn(0.8), 1);
    assert.equal(zoomOut(0.8), 0.75);
  });

  it('saturate at the limits', () => {
    assert.equal(zoomIn(MAX_ZOOM), MAX_ZOOM);
    assert.equal(zoomOut(MIN_ZOOM), MIN_ZOOM);
  });

  it('presets are strictly increasing and within range', () => {
    for (let i = 1; i < ZOOM_STEPS.length; i++) {
      assert.ok((ZOOM_STEPS[i] ?? 0) > (ZOOM_STEPS[i - 1] ?? 0));
    }
    assert.equal(ZOOM_STEPS[0], MIN_ZOOM);
    assert.equal(ZOOM_STEPS[ZOOM_STEPS.length - 1], MAX_ZOOM);
  });

  it('repeated zooming in then out never leaves the range', () => {
    let z = 1;
    for (let i = 0; i < 30; i++) z = zoomIn(z);
    assert.equal(z, MAX_ZOOM);
    for (let i = 0; i < 30; i++) z = zoomOut(z);
    assert.equal(z, MIN_ZOOM);
  });
});

describe('fit calculations', () => {
  const letter = { width: 612, height: 792 };

  it('fit width fills the container width minus padding', () => {
    const scale = fitWidthScale({ width: 1000, height: 600 }, letter, { padding: 20 });
    assert.ok(Math.abs(scale - 960 / 612) < 1e-12);
  });

  it('fit page is limited by the tighter dimension', () => {
    // Wide container: height is the limit.
    const wide = fitPageScale({ width: 2000, height: 800 }, letter, { padding: 0 });
    assert.ok(Math.abs(wide - 800 / 792) < 1e-12);
    // Narrow container: width is the limit.
    const narrow = fitPageScale({ width: 400, height: 3000 }, letter, { padding: 0 });
    assert.ok(Math.abs(narrow - 400 / 612) < 1e-12);
  });

  it('a page fitted to the page never overflows the container', () => {
    for (const container of [
      { width: 300, height: 300 },
      { width: 1920, height: 1080 },
      { width: 500, height: 2000 },
    ]) {
      const s = fitPageScale(container, letter, { padding: 16 });
      if (s > MIN_ZOOM && s < MAX_ZOOM) {
        assert.ok(letter.width * s <= container.width - 32 + 1e-9);
        assert.ok(letter.height * s <= container.height - 32 + 1e-9);
      }
    }
  });

  it('falls back to the default when the container has no usable space', () => {
    assert.equal(fitWidthScale({ width: 10, height: 10 }, letter, { padding: 16 }), DEFAULT_ZOOM);
    assert.equal(fitPageScale({ width: 0, height: 0 }, letter), DEFAULT_ZOOM);
    assert.equal(fitWidthScale({ width: 500, height: 500 }, { width: 0, height: 0 }), DEFAULT_ZOOM);
  });

  it('resolveScale dispatches on mode', () => {
    const container = { width: 1000, height: 800 };
    assert.equal(resolveScale('custom', 2, container, letter), 2);
    assert.equal(resolveScale('custom', 99, container, letter), MAX_ZOOM);
    assert.equal(resolveScale('fit-width', 1, container, letter), fitWidthScale(container, letter));
    assert.equal(resolveScale('fit-page', 1, container, letter), fitPageScale(container, letter));
  });
});

describe('formatZoomPercent', () => {
  it('rounds to a whole percent', () => {
    assert.equal(formatZoomPercent(1), '100%');
    assert.equal(formatZoomPercent(1.256), '126%');
    assert.equal(formatZoomPercent(0.333), '33%');
  });
});

describe('limitOutputScale', () => {
  const page = { width: 612, height: 792 };

  it('leaves the scale alone when the canvas fits', () => {
    assert.equal(limitOutputScale(page, 1, 2, 64 * 1024 * 1024), 2);
  });

  it('reduces the scale so the backing store stays within the pixel budget', () => {
    const budget = 1_000_000;
    const out = limitOutputScale(page, 4, 2, budget);
    assert.ok(out < 2);
    const pixels = page.width * 4 * out * (page.height * 4 * out);
    assert.ok(pixels <= budget * 1.0001, `pixels ${pixels} exceed budget`);
  });
});
