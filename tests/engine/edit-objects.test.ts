/**
 * Editing pictures and shapes already on a page. Results are checked on rendered pixels (a separate reader), on the
 * content stream (original operations stay byte for byte), and on the structure (unused picture data is gone, streams
 * shared with other pages are untouched).
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { deflateSync } from 'node:zlib';
import { PDFDocument, PDFName, type PDFDict, type PDFRef } from 'pdf-lib';
import { pageContentStreams } from '../../src/engine/content/text-runs';
import { applyOperation } from '../../src/engine/edit/operations';
import { listPageObjects } from '../../src/engine/edit/object-edit';
import type { EditOperation } from '../../src/engine/edit/types';
import { createNodeCanvas, createNodePdfEngine } from '../../src/engine/node/node-engine';
import { renderPage } from '../../src/engine/render/page-renderer';
import { PaperwrightError } from '../../src/shared/errors';
import { assertValidPdf } from '../support/edit-assertions';
import { buildPdf, helvetica, latin1 } from '../support/text-edit-fixtures';

const engine = createNodePdfEngine();

/** A solid-colour RGB image XObject. */
const solidImage = (w: number, h: number, rgb: [number, number, number]) => (doc: PDFDocument): PDFRef => {
  const data = new Uint8Array(w * h * 3);
  for (let i = 0; i < w * h; i++) data.set(rgb, i * 3);
  const stream = doc.context.flateStream(data, { Type: 'XObject', Subtype: 'Image', Width: w, Height: h, ColorSpace: 'DeviceRGB', BitsPerComponent: 8 });
  return doc.context.register(stream);
};

function crc32(buf: Uint8Array): number {
  let c = ~0;
  for (const b of buf) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

/** A valid solid-colour PNG, built by hand so the test needs no image library. */
function png(w: number, h: number, rgb: [number, number, number]): Uint8Array {
  const chunk = (type: string, data: Uint8Array): Uint8Array => {
    const out = new Uint8Array(12 + data.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, data.length);
    out.set(latin1(type), 4);
    out.set(data, 8);
    dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
    return out;
  };
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, w);
  dv.setUint32(4, h);
  ihdr.set([8, 2, 0, 0, 0], 8);
  const raw = new Uint8Array((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set(rgb, y * (w * 3 + 1) + 1 + x * 3);
  const parts = [Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', new Uint8Array())];
  return Buffer.concat(parts);
}

async function pixels(bytes: Uint8Array): Promise<{ w: number; h: number; data: Uint8ClampedArray }> {
  const session = await engine.open(bytes);
  try {
    const page = await session.getPage(1);
    const canvas = createNodeCanvas(session);
    const done = await renderPage(page, { scale: 1, viewRotation: 0, canvas }).promise;
    return { w: done.pixelWidth, h: done.pixelHeight, data: canvas.getContext('2d')!.getImageData(0, 0, done.pixelWidth, done.pixelHeight).data };
  } finally {
    await session.destroy();
  }
}

/** Colour at a point given in page points from the top-left. */
const at = (img: { w: number; data: Uint8ClampedArray }, x: number, y: number): [number, number, number] => {
  const i = (Math.round(y) * img.w + Math.round(x)) * 4;
  return [img.data[i] as number, img.data[i + 1] as number, img.data[i + 2] as number];
};
const near = (a: number[], b: number[], tol = 6): boolean => a.every((v, i) => Math.abs(v - (b[i] as number)) <= tol);

// Image: 200x100 at bottom-left (100, 500) -> shown from the top at x 100..300, y 192..292. Green rectangle elsewhere.
const CONTENT = 'q 200 0 0 100 100 500 cm /Im1 Do Q 0 0.5 0 rg 400 100 100 60 re f';
const RED: [number, number, number] = [255, 0, 0];
const GREEN: [number, number, number] = [0, 128, 0];
const WHITE: [number, number, number] = [255, 255, 255];

const build = () => buildPdf([{ content: CONTENT, fonts: [helvetica()], xobjects: { Im1: solidImage(4, 2, RED) } }]);
const run = (bytes: Uint8Array, op: EditOperation) => applyOperation(bytes, op);
const objectOp = (id: string, objectKind: 'image' | 'path' | 'form' | 'inline-image', action: Extract<EditOperation, { kind: 'object' }>['action']): EditOperation => ({ kind: 'object', page: 0, object: id, objectKind, action });

async function listed(bytes: Uint8Array) {
  const doc = await PDFDocument.load(bytes);
  return listPageObjects(doc, 0, 0);
}

describe('editing existing pictures and shapes', () => {
  it('lists the image and the filled shape where they are drawn on the page', async () => {
    const found = await listed(await build());
    assert.equal(found.problem, null);
    const image = found.objects.find((o) => o.kind === 'image')!;
    assert.deepEqual(image.pixels, { width: 4, height: 2 });
    assert.ok(Math.abs(image.rect.x - 100) < 0.01 && Math.abs(image.rect.y - 192) < 0.01);
    assert.ok(Math.abs(image.rect.width - 200) < 0.01 && Math.abs(image.rect.height - 100) < 0.01);
    const path = found.objects.find((o) => o.kind === 'path')!;
    assert.ok(Math.abs(path.rect.x - 400) < 0.01 && Math.abs(path.rect.y - 632) < 0.01);
  });

  it('moves and resizes an image: it appears at the new place, not the old one, and nothing else changes', async () => {
    const bytes = await build();
    const image = (await listed(bytes)).objects.find((o) => o.kind === 'image')!;
    const out = await run(bytes, objectOp(image.id, 'image', { type: 'place', rect: { x: 50, y: 400, width: 100, height: 50 } }));
    await assertValidPdf(out.bytes, 1);
    const before = await pixels(bytes);
    const after = await pixels(out.bytes);
    assert.ok(near(at(before, 200, 240), RED));
    assert.ok(near(at(after, 200, 240), WHITE), 'old place is empty');
    assert.ok(near(at(after, 100, 425), RED), 'new place has the picture');
    assert.ok(near(at(after, 149, 449), RED) && near(at(after, 152, 452), WHITE), 'new size is exact');
    assert.ok(near(at(after, 450, 650), GREEN), 'the shape is untouched');
    const doc = await PDFDocument.load(out.bytes);
    const stream = String.fromCharCode(...pageContentStreams(doc.context, doc.getPages()[0]!.node)[0]!.bytes);
    assert.ok(stream.includes('/Im1 Do') && stream.includes('0 0.5 0 rg 400 100 100 60 re f'), 'original operations are kept as they were');
  });

  it('moves a shape', async () => {
    const bytes = await build();
    const path = (await listed(bytes)).objects.find((o) => o.kind === 'path')!;
    const out = await run(bytes, objectOp(path.id, 'path', { type: 'place', rect: { x: 40, y: 40, width: 100, height: 60 } }));
    const after = await pixels(out.bytes);
    assert.ok(near(at(after, 450, 650), WHITE));
    assert.ok(near(at(after, 90, 70), GREEN));
    assert.ok(near(at(after, 200, 240), RED), 'the picture is untouched');
  });

  it('works on a rotated page: the rectangle is given as shown', async () => {
    const bytes = await buildPdf([{ content: CONTENT, fonts: [helvetica()], rotate: 90, xobjects: { Im1: solidImage(4, 2, RED) } }]);
    const doc = await PDFDocument.load(bytes);
    const image = listPageObjects(doc, 0, 90).objects.find((o) => o.kind === 'image')!;
    const out = await run(bytes, objectOp(image.id, 'image', { type: 'place', rect: { x: image.rect.x + 30, y: image.rect.y + 20, width: image.rect.width, height: image.rect.height } }));
    const moved = listPageObjects(await PDFDocument.load(out.bytes), 0, 90).objects.find((o) => o.kind === 'image')!;
    assert.ok(Math.abs(moved.rect.x - (image.rect.x + 30)) < 0.01 && Math.abs(moved.rect.y - (image.rect.y + 20)) < 0.01);
    assert.ok(Math.abs(moved.rect.width - image.rect.width) < 0.01);
  });

  it('deletes an image and drops its data from the file', async () => {
    const bytes = await build();
    const image = (await listed(bytes)).objects.find((o) => o.kind === 'image')!;
    const out = await run(bytes, objectOp(image.id, 'image', { type: 'delete' }));
    await assertValidPdf(out.bytes, 1);
    const after = await pixels(out.bytes);
    assert.ok(near(at(after, 200, 240), WHITE));
    assert.ok(near(at(after, 450, 650), GREEN));
    const doc = await PDFDocument.load(out.bytes);
    const found = listPageObjects(doc, 0, 0);
    assert.equal(found.objects.filter((o) => o.kind === 'image').length, 0);
    const hasImage = [...doc.context.enumerateIndirectObjects()].some(([, o]) => (o as { dict?: PDFDict }).dict?.get(PDFName.of('Subtype')) === PDFName.of('Image'));
    assert.equal(hasImage, false, 'no image data left');
  });

  it('replaces an image with a PNG, fitted inside the old frame without stretching', async () => {
    const bytes = await build();
    const image = (await listed(bytes)).objects.find((o) => o.kind === 'image')!;
    const out = await run(bytes, objectOp(image.id, 'image', { type: 'replace-image', bytes: png(10, 10, [0, 0, 255]) }));
    await assertValidPdf(out.bytes, 1);
    assert.ok(out.warnings.some((w) => w.code === 'image-fitted'));
    const after = await pixels(out.bytes);
    assert.ok(near(at(after, 200, 242), [0, 0, 255]), 'new picture in the middle of the frame');
    assert.ok(near(at(after, 110, 242), WHITE), 'square picture leaves the sides of a wide frame empty');
    assert.ok(near(at(after, 450, 650), GREEN));
    const doc = await PDFDocument.load(out.bytes);
    const hasOld = [...doc.context.enumerateIndirectObjects()].some(([, o]) => {
      const d = (o as { dict?: PDFDict }).dict;
      return d?.get(PDFName.of('Subtype')) === PDFName.of('Image') && String(d.get(PDFName.of('Width'))) === '4';
    });
    assert.equal(hasOld, false, 'the replaced picture is not kept');
  });

  it('keeps a picture that is still drawn elsewhere on the page when one use is deleted', async () => {
    const content = 'q 100 0 0 100 50 600 cm /Im1 Do Q q 100 0 0 100 300 600 cm /Im1 Do Q';
    const bytes = await buildPdf([{ content, fonts: [helvetica()], xobjects: { Im1: solidImage(2, 2, RED) } }]);
    const found = (await listed(bytes)).objects.filter((o) => o.kind === 'image');
    assert.equal(found.length, 2);
    const out = await run(bytes, objectOp(found[0]!.id, 'image', { type: 'delete' }));
    const after = await pixels(out.bytes);
    assert.ok(near(at(after, 100, 142), WHITE));
    assert.ok(near(at(after, 350, 142), RED));
  });

  it("does not change another page that shares the same content stream", async () => {
    const bytes = await build();
    const doc = await PDFDocument.load(bytes);
    doc.addPage([612, 792]);
    const [p1, p2] = doc.getPages();
    p2!.node.set(PDFName.of('Contents'), p1!.node.get(PDFName.of('Contents'))!);
    p2!.node.set(PDFName.of('Resources'), p1!.node.get(PDFName.of('Resources'))!);
    const shared = await doc.save({ useObjectStreams: false });
    const image = (await listed(shared)).objects.find((o) => o.kind === 'image')!;
    const out = await run(shared, objectOp(image.id, 'image', { type: 'delete' }));
    const check = await PDFDocument.load(out.bytes);
    assert.equal(listPageObjects(check, 0, 0).objects.filter((o) => o.kind === 'image').length, 0);
    assert.equal(listPageObjects(check, 1, 0).objects.filter((o) => o.kind === 'image').length, 1, 'the other page still has its picture');
  });

  it('refuses stale ids, wrong kinds, bad sizes and non-image replacements, leaving the file alone', async () => {
    const bytes = await build();
    const found = await listed(bytes);
    const image = found.objects.find((o) => o.kind === 'image')!;
    const path = found.objects.find((o) => o.kind === 'path')!;
    const bad: EditOperation[] = [
      objectOp('0:99:99', 'image', { type: 'delete' }),
      objectOp(image.id, 'path', { type: 'delete' }),
      objectOp(image.id, 'image', { type: 'place', rect: { x: 0, y: 0, width: 0, height: 10 } }),
      objectOp(image.id, 'image', { type: 'place', rect: { x: Number.NaN, y: 0, width: 10, height: 10 } }),
      objectOp(image.id, 'image', { type: 'replace-image', bytes: latin1('not a picture at all') }),
      objectOp(path.id, 'path', { type: 'replace-image', bytes: png(2, 2, RED) }),
    ];
    for (const op of bad) await assert.rejects(run(bytes, op), (e: unknown) => e instanceof PaperwrightError);
    const damaged = png(4, 4, RED);
    damaged.set([0, 0, 0, 0], 40);
    await assert.rejects(run(bytes, objectOp(image.id, 'image', { type: 'replace-image', bytes: damaged })), (e: unknown) => e instanceof PaperwrightError);
  });

  it('refuses a page whose drawing instructions cannot be read safely', async () => {
    const bytes = await buildPdf([{ content: 'q 1 0 0 1 0 0 cm (unclosed string Tj', fonts: [helvetica()] }]);
    const found = await listed(bytes);
    assert.ok(found.problem);
    assert.equal(found.objects.length, 0);
  });
});
