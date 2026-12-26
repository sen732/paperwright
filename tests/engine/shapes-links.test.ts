/** Shapes drawn into the page itself, and links over marked text: where they land on upright, turned and cropped pages. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { PDFDocument, degrees } from 'pdf-lib';
import sharp from 'sharp';
import { applyOperation, type AnnotationSpec } from '../../src/engine/edit';
import { listAnnotations } from '../../src/engine/edit/annotations';
import { readLinks } from '../../src/engine/edit/links';
import { listPageObjects } from '../../src/engine/edit/object-edit';
import { assertNoGarbageObjects, assertValidPdf } from '../support/edit-assertions';
import { makeFeatureDoc } from '../support/edit-fixtures';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-shapes-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const red = { r: 1, g: 0, b: 0 };
const yellow = { r: 1, g: 1, b: 0 };
const spec = (o: Partial<AnnotationSpec> & Pick<AnnotationSpec, 'kind'>): AnnotationSpec => ({ color: red, opacity: 1, author: '', contents: '', width: 4, ...o });

async function blank(rotate = 0, crop = false): Promise<Uint8Array> {
  const d = await PDFDocument.create({ updateMetadata: false });
  const p = d.addPage([300, 400]);
  p.setRotation(degrees(rotate));
  if (crop) p.setCropBox(20, 30, 260, 340);
  return new Uint8Array(await d.save());
}
/** The page as poppler draws it, one pixel a point. */
async function draw(bytes: Uint8Array): Promise<(x: number, y: number) => number[]> {
  const f = path.join(dir, 'x.pdf');
  fs.writeFileSync(f, bytes);
  assert.equal(spawnSync('pdftoppm', ['-r', '72', '-cropbox', '-png', '-singlefile', f, path.join(dir, 'x')]).status, 0);
  const { data, info } = await sharp(path.join(dir, 'x.png')).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  return (x, y) => [...data.subarray((y * info.width + x) * 3, (y * info.width + x) * 3 + 3)];
}

describe('shapes in the page', () => {
  it('land where they were drawn, with line and inside colours, on turned and cropped pages, and are no comments', async () => {
    for (const [rotate, crop] of [[0, false], [90, false], [180, true], [270, true]] as const) {
      const r = await applyOperation(await blank(rotate, crop), { kind: 'add-shapes', page: 0, specs: [spec({ kind: 'square', rects: [{ x: 40, y: 60, width: 100, height: 50 }], fill: yellow })] });
      const at = await draw(r.bytes);
      const what = `turned ${rotate}, cropped ${crop}`;
      assert.deepEqual(at(40, 85), [255, 0, 0], `${what}: the left edge`);
      assert.deepEqual(at(140, 85), [255, 0, 0], `${what}: the right edge`);
      assert.deepEqual(at(90, 60), [255, 0, 0], `${what}: the top edge`);
      assert.deepEqual(at(90, 85), [255, 255, 0], `${what}: inside`);
      assert.deepEqual(at(90, 120), [255, 255, 255], `${what}: below`);
      const d = await PDFDocument.load(r.bytes);
      assert.equal(listAnnotations(d, [rotate]).length, 0);
      const objects = listPageObjects(d, 0, rotate).objects;
      assert.equal(objects.length, 1, 'one object to move or delete');
      await assertNoGarbageObjects(r.bytes);
    }
  });

  it('an ellipse without fill, a line, an arrow and a freehand stroke; comments and links on the page stay', async () => {
    const src = (await applyOperation(await makeFeatureDoc({ pages: 2, links: true }), { kind: 'annotate', page: 0, specs: [spec({ kind: 'square', rects: [{ x: 5, y: 5, width: 20, height: 20 }], contents: 'stay' })] })).bytes;
    const before = await assertValidPdf(src, 2);
    const r = await applyOperation(src, {
      kind: 'add-shapes',
      page: 0,
      specs: [
        spec({ kind: 'circle', rects: [{ x: 100, y: 300, width: 80, height: 80 }] }),
        spec({ kind: 'line', points: [{ x: 200, y: 400 }, { x: 300, y: 400 }] }),
        spec({ kind: 'arrow', points: [{ x: 200, y: 450 }, { x: 300, y: 450 }] }),
        spec({ kind: 'ink', strokes: [[{ x: 200, y: 500 }, { x: 250, y: 500 }, { x: 250, y: 550 }]] }),
      ],
    });
    const at = await draw(r.bytes);
    assert.deepEqual([at(100, 340), at(140, 340), at(250, 400), at(290, 445), at(250, 530), at(210, 445)], [[255, 0, 0], [255, 255, 255], [255, 0, 0], [255, 0, 0], [255, 0, 0], [255, 255, 255]]);
    const ins = await assertValidPdf(r.bytes, 2);
    assert.deepEqual(ins.links, before.links);
    const d = await PDFDocument.load(r.bytes);
    assert.deepEqual(listAnnotations(d, [0, 0]).filter((a) => a.contents === 'stay').length, 1);
    assert.equal(listPageObjects(d, 0, 0).objects.filter((o) => o.kind === 'form').length, 4, 'each shape is one object, the arrow with its head');
    await assertNoGarbageObjects(r.bytes);
  });

  it('a drawn shape moves and is deleted as one object', async () => {
    const made = (await applyOperation(await blank(), { kind: 'add-shapes', page: 0, specs: [spec({ kind: 'arrow', points: [{ x: 50, y: 50 }, { x: 150, y: 50 }] })] })).bytes;
    const o = listPageObjects(await PDFDocument.load(made), 0, 0).objects[0]!;
    const moved = (await applyOperation(made, { kind: 'object', page: 0, object: o.id, objectKind: o.kind, action: { type: 'place', rect: { ...o.rect, y: o.rect.y + 100 } } })).bytes;
    const at = await draw(moved);
    assert.deepEqual([at(100, 50), at(100, 150)], [[255, 255, 255], [255, 0, 0]]);
    const gone = await applyOperation(moved, { kind: 'object', page: 0, object: listPageObjects(await PDFDocument.load(moved), 0, 0).objects[0]!.id, objectKind: o.kind, action: { type: 'delete' } });
    assert.deepEqual((await draw(gone.bytes))(100, 150), [255, 255, 255]);
  });

  it('refuses text notes, bad colours and missing pages', async () => {
    const b = await blank();
    await assert.rejects(applyOperation(b, { kind: 'add-shapes', page: 0, specs: [spec({ kind: 'note', rects: [{ x: 1, y: 1, width: 20, height: 20 }] })] }), /only shapes/);
    await assert.rejects(applyOperation(b, { kind: 'add-shapes', page: 0, specs: [spec({ kind: 'square', rects: [{ x: 1, y: 1, width: 20, height: 20 }], fill: { r: 2, g: 0, b: 0 } })] }), /colour inside/);
    await assert.rejects(applyOperation(b, { kind: 'add-shapes', page: 4, specs: [spec({ kind: 'line', points: [{ x: 1, y: 1 }, { x: 9, y: 9 }] })] }));
  });
});

describe('links over text', () => {
  it('adds one link a line in the right place on turned and cropped pages and leaves the others alone', async () => {
    const rects = [{ x: 40, y: 60, width: 100, height: 12 }, { x: 20, y: 75, width: 60, height: 12 }];
    const want: Record<string, number[]> = { '0': [40, 328, 140, 340], '90': [60, 40, 72, 140], '180': [160, 60, 260, 72], '270': [228, 260, 240, 360] };
    for (const rotate of [0, 90, 180, 270]) {
      const r = await applyOperation(await blank(rotate), { kind: 'add-link', page: 0, rects, target: { type: 'uri', uri: 'https://example.com/a' } });
      const links = readLinks(await PDFDocument.load(r.bytes), 0);
      assert.equal(links.length, 2);
      const { x0, y0, x1, y1 } = links[0]!.rect;
      assert.deepEqual([x0, y0, x1, y1], want[String(rotate)], `turned ${rotate}`);
      assert.deepEqual([links[0]!.uri, links[0]!.border], ['https://example.com/a', false]);
    }
    const src = await makeFeatureDoc({ pages: 3, links: true });
    const before = await assertValidPdf(src, 3);
    const r = await applyOperation(src, { kind: 'add-link', page: 1, rects: [rects[0]!], target: { type: 'page', page: 2 } });
    const now = readLinks(await PDFDocument.load(r.bytes), 1);
    assert.equal(now.at(-1)!.page, 2);
    assert.equal(now.length, before.links[1]!.length + 1);
    assert.deepEqual((await assertValidPdf(r.bytes, 3)).links[0], before.links[0]);
  });

  it('refuses addresses that run or open something on the computer, and pages that do not exist', async () => {
    const b = await blank();
    const rects = [{ x: 1, y: 1, width: 20, height: 20 }];
    await assert.rejects(applyOperation(b, { kind: 'add-link', page: 0, rects, target: { type: 'uri', uri: 'javascript:alert(1)' } }), /not allowed/);
    await assert.rejects(applyOperation(b, { kind: 'add-link', page: 0, rects, target: { type: 'page', page: 7 } }), /does not exist/);
    await assert.rejects(applyOperation(b, { kind: 'add-link', page: 0, rects: [], target: { type: 'page', page: 0 } }));
  });
});
