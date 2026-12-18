/**
 * New pictures and page backgrounds. Placement is checked by drawing the result with poppler and looking at pixels, so
 * the test does not trust the editor's own arithmetic. It is run on an upright page and on pages rotated 90, 180 and 270.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { PDFDocument, degrees, rgb } from 'pdf-lib';
import { applyOperation } from '../../src/engine/edit/operations';
import { pictureSize } from '../../src/engine/edit/images';
import type { EditOperation } from '../../src/engine/edit/types';
import { PaperwrightError } from '../../src/shared/errors';
import { assertValidPdf } from '../support/edit-assertions';
import { makePng, quarters } from '../support/png';
import { haveQpdf, qpdfCheck } from '../support/edit-fixtures';
import { near, render } from '../support/pixel-render';

const W = 200;
const H = 300;

async function blank(pages = 1, rotation = 0): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i++) {
    const page = doc.addPage([W, H]);
    page.setRotation(degrees(rotation));
  }
  return doc.save();
}

const RED = [255, 0, 0];
const GREEN = [0, 200, 0];
const BLUE = [0, 0, 255];
const YELLOW = [255, 255, 0];
const WHITE = [255, 255, 255];
const image = { format: 'png' as const, bytes: quarters(8) };

for (const rotation of [0, 90, 180, 270]) {
  describe(`pictures and backgrounds on a page rotated ${rotation}°`, () => {
    const displayed = rotation % 180 === 0 ? [W, H] : [H, W];

    it('places a picture where the reader sees the given rectangle', async () => {
      const out = (await applyOperation(await blank(1, rotation), { kind: 'add-image', page: 0, spec: { image, x: 20, y: 30, width: 80, height: 60 } })).bytes;
      await assertValidPdf(out, 1, 'with a picture');
      const shot = render(out);
      assert.deepEqual(shot.size, displayed);
      near(shot.at(30, 40), RED, 'top-left of the picture');
      near(shot.at(90, 40), GREEN, 'top-right of the picture');
      near(shot.at(30, 80), BLUE, 'bottom-left of the picture');
      near(shot.at(90, 80), YELLOW, 'bottom-right of the picture');
      near(shot.at(10, 40), WHITE, 'left of the picture');
      near(shot.at(110, 40), WHITE, 'right of the picture');
      near(shot.at(30, 100), WHITE, 'below the picture');
      if (haveQpdf()) assert.ok([0, 3].includes(qpdfCheck(out).status), qpdfCheck(out).output);
    });

    it('turns a picture clockwise as displayed, around its centre', async () => {
      // 100×100 centred at (100,100) and turned a quarter turn clockwise: red moves from top-left to top-right.
      const out = (await applyOperation(await blank(1, rotation), { kind: 'add-image', page: 0, spec: { image, x: 50, y: 50, width: 100, height: 100, rotation: 90 } })).bytes;
      const shot = render(out);
      near(shot.at(120, 70), RED, 'red top-right');
      near(shot.at(120, 130), GREEN, 'green bottom-right');
      near(shot.at(80, 130), YELLOW, 'yellow bottom-left');
      near(shot.at(80, 70), BLUE, 'blue top-left');
    });

    it('fills the background with a colour, under what the page already shows', async () => {
      const doc = await PDFDocument.load(await blank(1, rotation));
      doc.getPage(0).drawRectangle({ x: 20, y: 20, width: 40, height: 40, color: rgb(0, 0, 0) });
      const out = (await applyOperation(await doc.save(), { kind: 'background', pages: [0], spec: { color: { r: 1, g: 0.9, b: 0.5 } } })).bytes;
      const shot = render(out);
      near(shot.at(5, 5), [255, 230, 128], 'corner');
      near(shot.at(displayed[0]! - 5, displayed[1]! - 5), [255, 230, 128], 'far corner');
      // Where the black square is drawn on the page without the background, it is still black with it: the background is under.
      const before = render(await doc.save());
      let found: [number, number] | null = null;
      for (let y = 0; y < displayed[1]! && !found; y += 4) for (let x = 0; x < displayed[0]! && !found; x += 4) if (before.at(x, y).every((v) => v === 0)) found = [x, y];
      assert.ok(found, 'the black square is visible without the background');
      near(shot.at(found![0], found![1]), [0, 0, 0], 'the black square stays on top of the background', 5);
    });

    it('fills the page with a picture (cover) or shows all of it (contain), upright for the reader', async () => {
      const cover = render((await applyOperation(await blank(1, rotation), { kind: 'background', pages: [0], spec: { image, fit: 'cover' } })).bytes);
      const [w, h] = displayed as [number, number];
      near(cover.at(10, 10), RED, 'cover top-left');
      near(cover.at(w - 10, 10), GREEN, 'cover top-right');
      near(cover.at(10, h - 10), BLUE, 'cover bottom-left');
      near(cover.at(w - 10, h - 10), YELLOW, 'cover bottom-right');
      const contain = render((await applyOperation(await blank(1, rotation), { kind: 'background', pages: [0], spec: { image, fit: 'contain', color: { r: 0.5, g: 0.5, b: 0.5 } } })).bytes);
      const side = Math.min(w, h);
      const mid = [w / 2, h / 2];
      near(contain.at(Math.round(mid[0]! - side / 4), Math.round(mid[1]! - side / 4)), RED, 'contain top-left of the picture');
      near(contain.at(Math.round(mid[0]! + side / 4), Math.round(mid[1]! + side / 4)), YELLOW, 'contain bottom-right of the picture');
      const outside = w > h ? [5, 5] : [5, 5];
      near(contain.at(outside[0]!, outside[1]!), w === side && h === side ? RED : [128, 128, 128], 'outside the picture shows the colour');
    });
  });
}

describe('pictures: other behaviour', () => {
  it('can put a picture under the page content, with transparency, on the chosen page only', async () => {
    const doc = await PDFDocument.load(await blank(2));
    doc.getPage(0).drawRectangle({ x: 0, y: 0, width: W, height: H, color: rgb(1, 1, 1) });
    const original = await doc.save();
    const under = render((await applyOperation(original, { kind: 'add-image', page: 0, spec: { image, x: 10, y: 10, width: 100, height: 100, layer: 'under' } })).bytes);
    near(under.at(30, 30), WHITE, 'the page content covers a picture placed under it');
    const faded = render((await applyOperation(await blank(1), { kind: 'add-image', page: 0, spec: { image, x: 10, y: 10, width: 100, height: 100, opacity: 0.5 } })).bytes);
    near(faded.at(30, 30), [255, 128, 128], 'half-transparent red over white');
    const second = (await applyOperation(await blank(2), { kind: 'add-image', page: 1, spec: { image, x: 10, y: 10, width: 100, height: 100 } })).bytes;
    near(render(second, 1).at(30, 30), WHITE, 'page 1 got no picture');
    near(render(second, 2).at(30, 30), RED, 'page 2 got the picture');
  });

  it('adds a JPEG, and refuses files that are not pictures, are damaged, or are placed wrongly', async () => {
    const jpegPath = path.join(os.tmpdir(), `pw-${process.pid}.jpg`);
    execFileSync('python3', ['-I', '-c', 'import sys\nfrom PIL import Image\nImage.new("RGB",(40,20),(0,128,255)).save(sys.argv[1],"JPEG")', jpegPath]);
    const jpeg = new Uint8Array(fs.readFileSync(jpegPath));
    fs.rmSync(jpegPath);
    assert.deepEqual(pictureSize({ format: 'jpeg', bytes: jpeg }), { width: 40, height: 20 });
    const shot = render((await applyOperation(await blank(1), { kind: 'add-image', page: 0, spec: { image: { format: 'jpeg', bytes: jpeg }, x: 10, y: 10, width: 80, height: 40 } })).bytes);
    near(shot.at(50, 30), [0, 128, 255], 'the JPEG picture', 30);

    const base = await blank(1);
    const spec = (patch: object): EditOperation => ({ kind: 'add-image', page: 0, spec: { image, x: 0, y: 0, width: 10, height: 10, ...patch } });
    const bad: Array<[EditOperation, RegExp]> = [
      [spec({ image: { format: 'png', bytes: new Uint8Array([1, 2, 3]) } }), /not a PNG/],
      [spec({ image: { format: 'jpeg', bytes: quarters() } }), /not a JPEG/],
      [spec({ image: { format: 'png', bytes: new Uint8Array(0) } }), /empty/],
      [spec({ image: { format: 'gif' as never, bytes: quarters() } }), /only PNG and JPEG/],
      [spec({ width: 0 }), /at least 1 point/],
      [spec({ x: NaN }), /at least 1 point/],
      [spec({ opacity: 0 }), /opacity/],
      [spec({ rotation: Infinity }), /rotation/],
      [{ kind: 'add-image', page: 3, spec: { image, x: 0, y: 0, width: 10, height: 10 } }, /does not exist/],
      [{ kind: 'background', pages: [0], spec: {} }, /choose a colour or a picture/],
      [{ kind: 'background', pages: [0], spec: { color: { r: 2, g: 0, b: 0 } } }, /colour is not valid/],
      [{ kind: 'background', pages: [0], spec: { image, fit: 'zoom' as never } }, /fit is not one of/],
    ];
    for (const [op, message] of bad) await assert.rejects(applyOperation(base, op), (e: unknown) => e instanceof PaperwrightError && message.test(e.message), message.source);
    // A PNG claiming an enormous size is refused before anything is decoded.
    const huge = makePng(8, 8, () => [0, 0, 0]);
    new DataView(huge.buffer).setUint32(16, 50_000);
    new DataView(huge.buffer).setUint32(20, 50_000);
    await assert.rejects(applyOperation(base, spec({ image: { format: 'png', bytes: huge } })), /larger than 120 million pixels/);
  });
});
