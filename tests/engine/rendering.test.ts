import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { createNodeCanvas, createNodePdfEngine, readPixel } from '../../src/engine/node/node-engine';
import type { PdfDocumentSession } from '../../src/engine/pdf/engine';
import { getPageViewport, renderPage } from '../../src/engine/render/page-renderer';
import {
  pdfPointToViewport,
  rotatedSize,
  totalRotation,
  type Rotation,
} from '../../src/shared/geometry';
import {
  LETTER,
  makeCropBoxPdf,
  makeImagePdf,
  makeRotatedPdf,
  makeTextPdf,
} from '../support/fixtures';

const engine = createNodePdfEngine();
const sessions: PdfDocumentSession[] = [];

async function open(bytes: Uint8Array): Promise<PdfDocumentSession> {
  const session = await engine.open(bytes);
  sessions.push(session);
  return session;
}

after(async () => {
  await Promise.all(sessions.map((s) => s.destroy()));
});

type Rgb = { r: number; g: number; b: number };
const near = (actual: Rgb, expected: Rgb, tolerance = 12): boolean =>
  Math.abs(actual.r - expected.r) <= tolerance &&
  Math.abs(actual.g - expected.g) <= tolerance &&
  Math.abs(actual.b - expected.b) <= tolerance;
const RED = { r: 255, g: 0, b: 0 };
const BLUE = { r: 0, g: 0, b: 255 };
const GREEN = { r: 0, g: 255, b: 0 };
const WHITE = { r: 255, g: 255, b: 255 };

async function renderToCanvas(
  session: PdfDocumentSession,
  pageNumber: number,
  options: { scale?: number; viewRotation?: Rotation; outputScale?: number; maxCanvasPixels?: number } = {},
) {
  const page = await session.getPage(pageNumber);
  const canvas = createNodeCanvas(session);
  const result = await renderPage(page, {
    scale: options.scale ?? 1,
    viewRotation: options.viewRotation ?? 0,
    outputScale: options.outputScale,
    maxCanvasPixels: options.maxCanvasPixels,
    canvas,
  }).promise;
  return { canvas, result, page };
}

describe('rendering an image PDF (pixel-level checks)', () => {
  // The fixture draws a 200x200 image at PDF (100,400): left half red, right half blue.
  // In top-origin CSS pixels at scale 1 it covers x 100..300, y 192..392.
  it('places the image exactly where the PDF says, with correct colours', async () => {
    const session = await open(await makeImagePdf());
    const { canvas, result } = await renderToCanvas(session, 1);
    assert.equal(result.pixelWidth, 612);
    assert.equal(result.pixelHeight, 792);
    assert.ok(near(readPixel(canvas, 150, 292), RED), 'left half is red');
    assert.ok(near(readPixel(canvas, 250, 292), BLUE), 'right half is blue');
    // Immediately outside the image edges is untouched white page.
    assert.ok(near(readPixel(canvas, 95, 292), WHITE), 'left of image');
    assert.ok(near(readPixel(canvas, 305, 292), WHITE), 'right of image');
    assert.ok(near(readPixel(canvas, 150, 186), WHITE), 'above image');
    assert.ok(near(readPixel(canvas, 150, 398), WHITE), 'below image');
    // Page corners are white.
    assert.ok(near(readPixel(canvas, 5, 5), WHITE));
    assert.ok(near(readPixel(canvas, 606, 786), WHITE));
  });

  it('scales the image with the zoom level', async () => {
    const session = await open(await makeImagePdf());
    const { canvas, result } = await renderToCanvas(session, 1, { scale: 2 });
    assert.equal(result.pixelWidth, 1224);
    assert.equal(result.pixelHeight, 1584);
    assert.ok(near(readPixel(canvas, 300, 584), RED));
    assert.ok(near(readPixel(canvas, 500, 584), BLUE));
    assert.ok(near(readPixel(canvas, 190, 584), WHITE));
    assert.ok(near(readPixel(canvas, 610, 584), WHITE));
  });

  it('renders at device-pixel ratio 2 with a 2x backing store and unchanged CSS size', async () => {
    const session = await open(await makeImagePdf());
    const { canvas, result } = await renderToCanvas(session, 1, { outputScale: 2 });
    assert.equal(result.cssWidth, 612);
    assert.equal(result.pixelWidth, 1224);
    assert.equal(result.pixelHeight, 1584);
    assert.equal(result.outputScale, 2);
    assert.ok(near(readPixel(canvas, 300, 584), RED));
    assert.ok(near(readPixel(canvas, 500, 584), BLUE));
  });
});

describe('rendering text', () => {
  it('draws dark text pixels where the text is and leaves the rest white', async () => {
    const session = await open(await makeTextPdf(['HELLO']));
    const { canvas } = await renderToCanvas(session, 1);
    const ctx = canvas.getContext('2d');
    assert.ok(ctx);
    // First baseline is y=700 (PDF) => y=92 (top-origin); 24pt text occupies ~y 74..96.
    const dark = countDark(ctx.getImageData(60, 60, 400, 50).data);
    assert.ok(dark > 200, `expected glyph pixels in the text band, found ${dark}`);
    const lowerHalf = countDark(ctx.getImageData(0, 400, 612, 392).data);
    assert.equal(lowerHalf, 0, 'no ink in the empty lower half');
  });
});

function countDark(data: Uint8ClampedArray): number {
  let dark = 0;
  for (let i = 0; i < data.length; i += 4) {
    if ((data[i] ?? 255) < 100 && (data[i + 1] ?? 255) < 100 && (data[i + 2] ?? 255) < 100) dark++;
  }
  return dark;
}

describe('rotation (page /Rotate and view rotation)', () => {
  // The fixture's green marker sits at the unrotated TOP-LEFT corner. Rotating the
  // page clockwise moves it: 90 -> top-right, 180 -> bottom-right, 270 -> bottom-left.
  const corner = (w: number, h: number, which: 'tl' | 'tr' | 'br' | 'bl') => ({
    x: which === 'tl' || which === 'bl' ? 12 : w - 12,
    y: which === 'tl' || which === 'tr' ? 12 : h - 12,
  });
  const expectedCorner = { 0: 'tl', 90: 'tr', 180: 'br', 270: 'bl' } as const;

  it('page /Rotate moves the marker to the correct corner and swaps the canvas size', async () => {
    for (const rotate of [0, 90, 180, 270] as const) {
      const session = await open(await makeRotatedPdf(rotate));
      const { canvas, result } = await renderToCanvas(session, 1);
      const size = rotatedSize(LETTER, rotate);
      assert.equal(result.pixelWidth, size.width, `/Rotate ${rotate} width`);
      assert.equal(result.pixelHeight, size.height, `/Rotate ${rotate} height`);
      const p = corner(result.pixelWidth, result.pixelHeight, expectedCorner[rotate]);
      assert.ok(near(readPixel(canvas, p.x, p.y), GREEN), `/Rotate ${rotate}: marker at ${expectedCorner[rotate]}`);
      // The opposite corner is plain white.
      const opposite = { 0: 'br', 90: 'bl', 180: 'tl', 270: 'tr' } as const;
      const q = corner(result.pixelWidth, result.pixelHeight, opposite[rotate]);
      assert.ok(near(readPixel(canvas, q.x, q.y), WHITE), `/Rotate ${rotate}: opposite corner blank`);
    }
  });

  it('view rotation is applied on top of the page /Rotate', async () => {
    const session = await open(await makeRotatedPdf(0));
    for (const view of [90, 180, 270] as const) {
      const { canvas, result } = await renderToCanvas(session, 1, { viewRotation: view });
      assert.equal(result.rotation, view);
      const p = corner(result.pixelWidth, result.pixelHeight, expectedCorner[view]);
      assert.ok(near(readPixel(canvas, p.x, p.y), GREEN), `view ${view}`);
    }
    // Combined: page /Rotate 90 + view 90 behaves as 180.
    const combined = await open(await makeRotatedPdf(90));
    const { canvas, result } = await renderToCanvas(combined, 1, { viewRotation: 90 });
    assert.equal(result.rotation, 180);
    const p = corner(result.pixelWidth, result.pixelHeight, 'br');
    assert.ok(near(readPixel(canvas, p.x, p.y), GREEN));
  });

  it('view rotation changes only the display: page data is untouched', async () => {
    const session = await open(await makeRotatedPdf(0));
    const before = await session.getPageGeometry(1);
    await renderToCanvas(session, 1, { viewRotation: 90 });
    const after = await session.getPageGeometry(1);
    assert.deepEqual(after, before);
  });
});

describe('coordinate conversion agrees with pdf.js', () => {
  it('matches PageViewport for every rotation, scale and a CropBox with a non-zero origin', async () => {
    const session = await open(await makeCropBoxPdf());
    const page = await session.getPage(1);
    const box = [page.view[0] ?? 0, page.view[1] ?? 0, page.view[2] ?? 0, page.view[3] ?? 0] as const;
    const points = [
      { x: 100, y: 100 },
      { x: 400, y: 100 },
      { x: 400, y: 500 },
      { x: 100, y: 500 },
      { x: 237.5, y: 311.25 },
    ];
    for (const view of [0, 90, 180, 270] as const) {
      for (const scale of [0.5, 1, 1.5, 3]) {
        const viewport = getPageViewport(page, scale, view);
        const rotation = totalRotation(page.rotate, view);
        for (const point of points) {
          const expected = viewport.convertToViewportPoint(point.x, point.y);
          const actual = pdfPointToViewport(point, box, scale, rotation);
          assert.ok(Math.abs(actual.x - (expected[0] ?? NaN)) < 1e-6, `x view ${view} scale ${scale}`);
          assert.ok(Math.abs(actual.y - (expected[1] ?? NaN)) < 1e-6, `y view ${view} scale ${scale}`);
        }
      }
    }
  });
});

describe('CropBox rendering', () => {
  it('renders only the crop area, with content in the right place', async () => {
    const session = await open(await makeCropBoxPdf());
    const { canvas, result } = await renderToCanvas(session, 1);
    assert.equal(result.pixelWidth, 300);
    assert.equal(result.pixelHeight, 400);
    // The red 40x40 marker is at the crop's bottom-left: top-origin x 0..40, y 360..400.
    assert.ok(near(readPixel(canvas, 20, 380), RED));
    assert.ok(near(readPixel(canvas, 20, 340), WHITE));
    assert.ok(near(readPixel(canvas, 60, 380), WHITE));
    assert.ok(near(readPixel(canvas, 280, 20), WHITE));
  });
});

describe('render safety limits and cancellation', () => {
  it('reduces the backing-store scale to respect the pixel budget', async () => {
    const session = await open(await makeImagePdf());
    const budget = 200_000;
    const { result } = await renderToCanvas(session, 1, { outputScale: 3, maxCanvasPixels: budget });
    assert.ok(result.outputScale < 3, 'output scale was reduced');
    assert.ok(result.pixelWidth * result.pixelHeight <= budget * 1.01, 'within budget');
    assert.equal(result.cssWidth, 612, 'CSS size unaffected');
  });

  it('a cancelled render rejects with code "cancelled" and leaves the document usable', async () => {
    const session = await open(await makeImagePdf());
    const page = await session.getPage(1);
    const canvas = createNodeCanvas(session);
    const handle = renderPage(page, { scale: 1, viewRotation: 0, canvas });
    handle.cancel();
    await assert.rejects(handle.promise, (e: unknown) => (e as { code?: string }).code === 'cancelled');
    // The same page renders fine afterwards.
    const again = await renderToCanvas(session, 1);
    assert.ok(near(readPixel(again.canvas, 150, 292), RED));
  });
});
