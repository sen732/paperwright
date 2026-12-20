/**
 * Rotating and cropping a picture that is already on a page. Checked by drawing the result with poppler (a separate
 * reader) on upright and rotated pages, on the stored picture data (unchanged) and on the content (the crop travels
 * with the picture when it is moved).
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PDFDocument, PDFName, PDFRawStream, degrees } from 'pdf-lib';
import { listPageObjects } from '../../src/engine/edit/object-edit';
import { applyOperation } from '../../src/engine/edit/operations';
import type { EditOperation } from '../../src/engine/edit/types';
import { PaperwrightError } from '../../src/shared/errors';
import { assertValidPdf } from '../support/edit-assertions';
import { haveQpdf, qpdfCheck } from '../support/edit-fixtures';
import { quarters } from '../support/png';
import { near, render } from '../support/pixel-render';

const W = 200;
const H = 300;
const RED = [255, 0, 0];
const GREEN = [0, 200, 0];
const BLUE = [0, 0, 255];
const YELLOW = [255, 255, 0];
const WHITE = [255, 255, 255];

async function pageWithPicture(rotation: number): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.addPage([W, H]).setRotation(degrees(rotation));
  const blank = await doc.save();
  return (await applyOperation(blank, { kind: 'add-image', page: 0, spec: { image: { format: 'png', bytes: quarters(8) }, x: 20, y: 30, width: 80, height: 60 } })).bytes;
}

const objectsOf = async (bytes: Uint8Array, rotation: number) => listPageObjects(await PDFDocument.load(bytes), 0, rotation).objects;
const pictureOf = async (bytes: Uint8Array, rotation: number) => (await objectsOf(bytes, rotation)).find((o) => o.kind === 'image')!;

async function act(bytes: Uint8Array, rotation: number, action: Extract<EditOperation, { kind: 'object' }>['action']): Promise<Uint8Array> {
  const pic = await pictureOf(bytes, rotation);
  return (await applyOperation(bytes, { kind: 'object', page: 0, object: pic.id, objectKind: 'image', action })).bytes;
}

const imageDataOf = async (bytes: Uint8Array): Promise<string[]> => {
  const doc = await PDFDocument.load(bytes);
  const out: string[] = [];
  for (const [, obj] of doc.context.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFRawStream)) continue;
    if (obj.dict.get(PDFName.of('Subtype'))?.toString() === '/Image') out.push(Buffer.from(obj.contents).toString('base64'));
  }
  return out.sort();
};

for (const rotation of [0, 90, 180, 270]) {
  describe(`picture rotate and crop on a page turned ${rotation}°`, () => {
    it('crops the left half away: only the right-hand colours show, the rest of the picture stays stored', async () => {
      const original = await pageWithPicture(rotation);
      const before = await pictureOf(original, rotation);
      assert.equal(before.picture?.cropSupported, true);
      assert.ok(Math.abs((before.picture?.fullWidth ?? 0) - 80) < 1e-6);
      const out = await act(original, rotation, { type: 'crop', margins: { left: 40, top: 0, right: 0, bottom: 0 } });
      await assertValidPdf(out, 1, 'cropped picture');
      const shot = render(out);
      near(shot.at(90, 40), GREEN, 'top-right stays');
      near(shot.at(90, 80), YELLOW, 'bottom-right stays');
      near(shot.at(30, 40), WHITE, 'top-left is hidden');
      near(shot.at(30, 80), WHITE, 'bottom-left is hidden');
      const after = await pictureOf(out, rotation);
      assert.ok(Math.abs(after.rect.x - 60) < 1e-6 && Math.abs(after.rect.width - 40) < 1e-6 && Math.abs(after.rect.height - 60) < 1e-6, JSON.stringify(after.rect));
      assert.deepEqual(after.picture?.crop, { left: 40, top: 0, right: 0, bottom: 0 });
      assert.deepEqual(await imageDataOf(out), await imageDataOf(original), 'the stored picture is byte for byte the same');
      if (haveQpdf()) assert.ok([0, 3].includes(qpdfCheck(out).status), qpdfCheck(out).output);
    });

    it('crops from the top, bottom and right as the reader sees them, and re-cropping starts from the whole picture', async () => {
      const original = await pageWithPicture(rotation);
      const topGone = await act(original, rotation, { type: 'crop', margins: { left: 0, top: 30, right: 0, bottom: 0 } });
      let shot = render(topGone);
      near(shot.at(30, 40), WHITE, 'top-left hidden');
      near(shot.at(30, 80), BLUE, 'bottom-left shows');
      near(shot.at(90, 80), YELLOW, 'bottom-right shows');
      const sides = await act(topGone, rotation, { type: 'crop', margins: { left: 0, top: 0, right: 40, bottom: 30 } });
      shot = render(sides);
      near(shot.at(30, 40), RED, 'top-left shows after re-crop');
      near(shot.at(30, 80), WHITE, 'bottom hidden');
      near(shot.at(90, 40), WHITE, 'right hidden');
      const whole = await act(sides, rotation, { type: 'crop', margins: { left: 0, top: 0, right: 0, bottom: 0 } });
      shot = render(whole);
      near(shot.at(30, 40), RED, 'whole picture');
      near(shot.at(90, 80), YELLOW, 'whole picture');
      assert.equal((await pictureOf(whole, rotation)).picture?.crop.left, 0);
    });

    it('moves and resizes the cropped part, keeping the crop with the picture', async () => {
      const original = await pageWithPicture(rotation);
      const cropped = await act(original, rotation, { type: 'crop', margins: { left: 40, top: 0, right: 0, bottom: 0 } });
      const pic = await pictureOf(cropped, rotation);
      const moved = await act(cropped, rotation, { type: 'place', rect: { x: pic.rect.x + 50, y: pic.rect.y + 100, width: pic.rect.width * 2, height: pic.rect.height } });
      const shot = render(moved);
      // The visible part (right half) now spans x 110..190, y 130..190.
      near(shot.at(130, 150), GREEN, 'moved top');
      near(shot.at(130, 180), YELLOW, 'moved bottom');
      near(shot.at(60, 40), WHITE, 'the old place is empty');
      near(shot.at(30, 150), WHITE, 'the hidden half did not come back');
      assert.ok(Math.abs((await pictureOf(moved, rotation)).rect.x - 110) < 1e-6);
    });

    it('turns a picture a quarter turn clockwise about its centre, and back', async () => {
      const original = await pageWithPicture(rotation);
      const turned = await act(original, rotation, { type: 'rotate', degrees: 90 });
      await assertValidPdf(turned, 1, 'turned picture');
      const shot = render(turned);
      // 80 × 60 around (60, 60) becomes 60 × 80: x 30..90, y 20..100. Clockwise: red moves to the top-right.
      near(shot.at(75, 40), RED, 'red top-right');
      near(shot.at(75, 80), GREEN, 'green bottom-right');
      near(shot.at(45, 80), YELLOW, 'yellow bottom-left');
      near(shot.at(45, 40), BLUE, 'blue top-left');
      const r = (await pictureOf(turned, rotation)).rect;
      assert.ok(Math.abs(r.x - 30) < 1e-3 && Math.abs(r.y - 20) < 1e-3 && Math.abs(r.width - 60) < 1e-3 && Math.abs(r.height - 80) < 1e-3, JSON.stringify(r));
      const back = await act(turned, rotation, { type: 'rotate', degrees: -90 });
      const again = render(back);
      near(again.at(30, 40), RED, 'back: red top-left');
      near(again.at(90, 80), YELLOW, 'back: yellow bottom-right');
      assert.deepEqual(await imageDataOf(back), await imageDataOf(original));
    });
  });
}

describe('picture rotate and crop: combinations and limits', () => {
  it('rotates a cropped picture about the centre of what is shown, and crops a turned picture', async () => {
    const original = await pageWithPicture(0);
    const cropped = await act(original, 0, { type: 'crop', margins: { left: 40, top: 0, right: 0, bottom: 0 } });
    // Visible: x 60..100, y 30..90, centre (80, 60). Turned 180° it is in the same place, upside down.
    const turned = await act(cropped, 0, { type: 'rotate', degrees: 180 });
    const shot = render(turned);
    near(shot.at(70, 40), YELLOW, 'upside down: yellow on top');
    near(shot.at(70, 80), GREEN, 'upside down: green below');
    near(shot.at(30, 60), WHITE, 'the hidden half stays hidden');
    // Turned a quarter, the displayed top of the picture is its own left edge: cropping 15 from the top removes 15 from its left side.
    const quarter = await act(original, 0, { type: 'rotate', degrees: 90 });
    const again = await act(quarter, 0, { type: 'crop', margins: { left: 0, top: 40, right: 0, bottom: 0 } });
    const s2 = render(again);
    near(s2.at(75, 30), WHITE, 'top of the turned picture is cropped away');
    near(s2.at(75, 80), GREEN, 'lower part remains');
  });

  it('refuses to crop at an angle that is not a multiple of 90 degrees and to crop everything', async () => {
    const original = await pageWithPicture(0);
    const tilted = await act(original, 0, { type: 'rotate', degrees: 30 });
    await assert.rejects(() => act(tilted, 0, { type: 'crop', margins: { left: 5, top: 0, right: 0, bottom: 0 } }), (e: unknown) => e instanceof PaperwrightError && /multiple of 90/.test(e.message));
    await assert.rejects(() => act(original, 0, { type: 'crop', margins: { left: 50, top: 0, right: 40, bottom: 0 } }), (e: unknown) => e instanceof PaperwrightError);
    await assert.rejects(() => act(original, 0, { type: 'crop', margins: { left: -1, top: 0, right: 0, bottom: 0 } }), (e: unknown) => e instanceof PaperwrightError);
    await assert.rejects(() => act(original, 0, { type: 'rotate', degrees: Number.NaN }), (e: unknown) => e instanceof PaperwrightError);
  });

  it('warns that cropped data is still stored, and a deleted cropped picture leaves no data', async () => {
    const original = await pageWithPicture(0);
    const pic = await pictureOf(original, 0);
    const result = await applyOperation(original, { kind: 'object', page: 0, object: pic.id, objectKind: 'image', action: { type: 'crop', margins: { left: 10, top: 0, right: 0, bottom: 0 } } });
    assert.ok(result.warnings.some((w) => w.code === 'crop-keeps-data'));
    const gone = await act(result.bytes, 0, { type: 'delete' });
    assert.equal((await imageDataOf(gone)).length, 0, 'no picture data is left');
    assert.equal((await objectsOf(gone, 0)).length, 0);
  });
});
