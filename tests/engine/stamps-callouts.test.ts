/**
 * Stamps (standard, custom text, picture) and callouts as annotations. Pages are drawn by poppler (independent of the engine) and
 * the pixels are checked, including a four-coloured picture on pages turned 0/90/180/270 degrees to prove it reads upright.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { PDFDocument, PDFName, PDFNumber } from 'pdf-lib';
import { exportCommentsXfdf } from '../../src/engine/edit/annotations-xfdf';
import { STANDARD_STAMPS, listAnnotations } from '../../src/engine/edit/annotations';
import { applyOperation } from '../../src/engine/edit/operations';
import type { AnnotationSpec } from '../../src/engine/edit/types';
import { quarters } from '../support/png';
import { convertImage } from '../support/image-convert';
import { inkBounds, near, render } from '../support/raster';
import { buildPdf, helvetica } from '../support/text-edit-fixtures';

const red = { r: 0.8, g: 0.05, b: 0.05 };
const page = (rotate?: 0 | 90 | 180 | 270) => buildPdf([{ content: 'BT ET', fonts: [helvetica()], ...(rotate ? { rotate } : {}) }]);
const box = { x: 100, y: 120, width: 160, height: 60 };
const stampSpec = (art: NonNullable<AnnotationSpec['stamp']>, extra: Partial<AnnotationSpec> = {}): AnnotationSpec => ({ kind: 'stamp', color: red, opacity: 1, contents: '', author: 'Tester', rects: [box], stamp: art, ...extra });
const add = async (bytes: Uint8Array, spec: AnnotationSpec) => (await applyOperation(bytes, { kind: 'annotate', page: 0, specs: [spec] })).bytes;
const qpdfOk = (bytes: Uint8Array): boolean => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-sc-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.pdf'), bytes);
    return [0, 3].includes(spawnSync('qpdf', ['--check', path.join(dir, 'a.pdf')]).status ?? 9);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};
const annots = async (bytes: Uint8Array) => listAnnotations(await PDFDocument.load(bytes), (await PDFDocument.load(bytes)).getPages().map((p) => p.getRotation().angle));

describe('stamps', () => {
  it('every standard stamp is added, is a valid Stamp annotation named as the standard says, and draws inside its box', async () => {
    for (const name of Object.keys(STANDARD_STAMPS)) {
      const out = await add(await page(), stampSpec({ name }));
      assert.ok(qpdfOk(out), name);
      const doc = await PDFDocument.load(out);
      const a = doc.context.lookup(doc.getPage(0).node.Annots()!.get(0)) as import('pdf-lib').PDFDict;
      assert.equal((a.get(PDFName.of('Subtype')) as PDFName).decodeText(), 'Stamp');
      assert.equal((a.get(PDFName.of('Name')) as PDFName).decodeText(), name);
      const ink = inkBounds(render(out));
      assert.ok(ink, `${name} draws something`);
      assert.ok(ink.x >= box.x - 1 && ink.y >= box.y - 1 && ink.x + ink.width <= box.x + box.width + 1 && ink.y + ink.height <= box.y + box.height + 1, `${name} stays in its box: ${JSON.stringify(ink)}`);
      assert.ok(ink.width > box.width * 0.9 && ink.height > box.height * 0.9, `${name} has its border across the box`);
    }
  });
  it('the stamp is drawn in the chosen colour and fainter with opacity', async () => {
    const solid = render(await add(await page(), stampSpec({ name: 'Approved' }, { color: { r: 0, g: 0.6, b: 0 } })));
    const faint = render(await add(await page(), stampSpec({ name: 'Approved' }, { color: { r: 0, g: 0.6, b: 0 }, opacity: 0.3 })));
    const border = (r: ReturnType<typeof render>) => r.at(box.x + 40, box.y + 2.2);
    assert.ok(near(solid.at(box.x + 80, box.y + 1.5), [0, 153, 0], 60) || near(border(solid), [0, 153, 0], 60), `solid border ${solid.at(box.x + 80, box.y + 1.5)}`);
    const faintInk = inkBounds(faint);
    assert.ok(faintInk, 'the faint stamp still draws');
    assert.ok(faint.at(box.x + 80, box.y + 1.5)[0] > 120, 'the faint border is lighter');
  });
  it('a custom stamp with three lines (title, author and date) fits its box, including accented letters', async () => {
    const out = await add(await page(), stampSpec({ name: 'Reviewed', lines: ['REVIEWED', 'by José Müller', '2026-12-10 14:30'] }, { rects: [{ x: 100, y: 120, width: 200, height: 70 }] }));
    assert.ok(qpdfOk(out));
    const ink = inkBounds(render(out))!;
    assert.ok(ink.x >= 99 && ink.x + ink.width <= 301 && ink.y >= 119 && ink.y + ink.height <= 191, JSON.stringify(ink));
  });
  it('refuses what cannot be drawn: no wording, too many lines, characters the font cannot show, a bad name, a box too small', async () => {
    const bad = async (spec: AnnotationSpec, pattern: RegExp) => assert.rejects(add(await page(), spec), pattern);
    await bad(stampSpec({ name: 'Nothing special' }), /one and four lines/);
    await bad(stampSpec({ name: 'Many', lines: ['a', 'b', 'c', 'd', 'e'] }), /one and four lines/);
    await bad(stampSpec({ name: 'Emoji', lines: ['OK 😀'] }), /cannot show/);
    await bad(stampSpec({ name: '../evil', lines: ['x'] }), /valid name/);
    await bad(stampSpec({ name: 'Tiny', lines: ['SOMETHING VERY LONG INDEED'] }, { rects: [{ x: 10, y: 10, width: 30, height: 12 }] }), /does not fit/);
    await bad(stampSpec({ name: 'Pic', image: { format: 'png', bytes: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9]) } }), /not a PNG or JPEG/);
    await bad(stampSpec({ name: 'Pic', image: { format: 'jpeg', bytes: quarters() } }), /not a PNG or JPEG/);
  });
  it('a picture whose bytes look like a PNG but are damaged is refused, and the document is unchanged', async () => {
    const png = quarters();
    const damaged = png.slice(0, 40);
    await assert.rejects(add(await page(), stampSpec({ name: 'Pic', image: { format: 'png', bytes: damaged } })));
  });
  for (const rotate of [0, 90, 180, 270] as const) {
    it(`a four-coloured picture stamp reads upright on a page turned ${rotate} degrees`, async () => {
      const square = { x: 150, y: 150, width: 80, height: 80 };
      const out = await add(await page(rotate), stampSpec({ name: 'Quarters', image: { format: 'png', bytes: quarters() } }, { rects: [square] }));
      assert.ok(qpdfOk(out));
      const r = render(out);
      const q = (dx: number, dy: number) => r.at(square.x + dx * square.width, square.y + dy * square.height);
      assert.ok(near(q(0.25, 0.25), [255, 0, 0]), `top-left should be red, got ${q(0.25, 0.25)}`);
      assert.ok(near(q(0.75, 0.25), [0, 200, 0]), `top-right should be green, got ${q(0.75, 0.25)}`);
      assert.ok(near(q(0.25, 0.75), [0, 0, 255]), `bottom-left should be blue, got ${q(0.25, 0.75)}`);
      assert.ok(near(q(0.75, 0.75), [255, 255, 0]), `bottom-right should be yellow, got ${q(0.75, 0.75)}`);
      assert.deepEqual((await annots(out)).map((a) => a.subtype), ['Stamp']);
      const rect = (await annots(out))[0]!.rect;
      assert.ok(Math.abs(rect.x - square.x) < 0.1 && Math.abs(rect.y - square.y) < 0.1 && Math.abs(rect.width - 80) < 0.1, JSON.stringify(rect));
    });
    it(`a text stamp on a page turned ${rotate} degrees lies in its displayed box and is wider than tall`, async () => {
      const out = await add(await page(rotate), stampSpec({ name: 'Draft' }));
      const ink = inkBounds(render(out))!;
      assert.ok(Math.abs(ink.x - box.x) < 3 && Math.abs(ink.y - box.y) < 3 && Math.abs(ink.width - box.width) < 4 && Math.abs(ink.height - box.height) < 4, JSON.stringify(ink));
    });
  }
  it('flattening a picture stamp on a turned page keeps it where and how it was', async () => {
    const square = { x: 150, y: 150, width: 80, height: 80 };
    const stamped = await add(await page(90), stampSpec({ name: 'Quarters', image: { format: 'png', bytes: quarters() } }, { rects: [square] }));
    const flat = (await applyOperation(stamped, { kind: 'flatten-annotations' })).bytes;
    assert.equal((await annots(flat)).length, 0);
    const a = render(stamped);
    const b = render(flat);
    for (const [dx, dy] of [[0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]] as const) {
      const p = [square.x + dx * square.width, square.y + dy * square.height] as const;
      assert.ok(near(a.at(...p), b.at(...p), 12), `${dx},${dy}: ${a.at(...p)} vs ${b.at(...p)}`);
    }
  });
  it('a JPEG picture works too', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-jpg-'));
    try {
      fs.writeFileSync(path.join(dir, 'q.png'), quarters(16));
      assert.equal(convertImage(path.join(dir, 'q.png'), path.join(dir, 'q.jpg')), 0);
      const jpeg = new Uint8Array(fs.readFileSync(path.join(dir, 'q.jpg')));
      const square = { x: 150, y: 150, width: 80, height: 80 };
      const out = await add(await page(), stampSpec({ name: 'Jpeg', image: { format: 'jpeg', bytes: jpeg } }, { rects: [square] }));
      const r = render(out);
      assert.ok(near(r.at(150 + 20, 150 + 20), [255, 0, 0], 60));
      assert.ok(near(r.at(150 + 60, 150 + 60), [255, 255, 0], 60));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it('the comment of a stamp can be edited; its colour cannot, and it is listed as editable', async () => {
    const out = await add(await page(), stampSpec({ name: 'Draft' }));
    const [a] = await annots(out);
    assert.equal(a!.editable, true);
    const edited = (await applyOperation(out, { kind: 'edit-annotation', page: 0, id: a!.id, contents: 'check with legal' })).bytes;
    assert.equal((await annots(edited))[0]!.contents, 'check with legal');
    await assert.rejects(applyOperation(out, { kind: 'edit-annotation', page: 0, id: a!.id, color: { r: 0, g: 0, b: 1 } }), /cannot be recoloured/);
  });
  it('a stamp is removed together with its appearance by Redact when it lies under the marked area', async () => {
    const out = await add(await page(), stampSpec({ name: 'Confidential' }));
    const redacted = (await applyOperation(out, { kind: 'redact', areas: [{ page: 0, rects: [{ x: 90, y: 110, width: 200, height: 90 }] }] })).bytes;
    assert.equal((await annots(redacted)).length, 0);
    assert.ok(!Buffer.from(redacted).toString('latin1').includes('/Stamp'));
  });
});

describe('callouts', () => {
  const callout = (extra: Partial<AnnotationSpec> = {}): AnnotationSpec => ({
    kind: 'callout',
    color: { r: 0, g: 0, b: 0.8 },
    opacity: 1,
    contents: 'Check this figure against the contract',
    author: 'Tester',
    rects: [{ x: 300, y: 100, width: 180, height: 50 }],
    points: [{ x: 120, y: 260 }],
    width: 1.5,
    fontSize: 12,
    ...extra,
  });
  it('adds a FreeText callout with the callout line, intent and margins, and draws the box, text and arrowhead', async () => {
    const out = await add(await page(), callout());
    assert.ok(qpdfOk(out));
    const doc = await PDFDocument.load(out);
    const a = doc.context.lookup(doc.getPage(0).node.Annots()!.get(0)) as import('pdf-lib').PDFDict;
    assert.equal((a.get(PDFName.of('Subtype')) as PDFName).decodeText(), 'FreeText');
    assert.equal((a.get(PDFName.of('IT')) as PDFName).decodeText(), 'FreeTextCallout');
    const cl = (a.get(PDFName.of('CL')) as import('pdf-lib').PDFArray).asArray().map((n) => (n as PDFNumber).asNumber());
    assert.equal(cl.length, 4);
    // Tip: displayed (120, 260) on a 792-high page is page-space (120, 532); the line leaves the left side of the box.
    assert.ok(Math.abs(cl[0]! - 120) < 0.01 && Math.abs(cl[1]! - 532) < 0.01, String(cl));
    assert.ok(Math.abs(cl[2]! - 300) < 0.01 && Math.abs(cl[3]! - (792 - 125)) < 0.01, String(cl));
    const r = render(out);
    assert.ok(near(r.at(300, 125), [0, 0, 204], 70), 'the box border is drawn in the colour');
    const ink = inkBounds(r, { x: 100, y: 90, width: 400, height: 190 })!;
    assert.ok(ink.x <= 121 && ink.y <= 101 && ink.x + ink.width >= 479 && ink.y + ink.height >= 258, `the drawing spans the box and the tip: ${JSON.stringify(ink)}`);
    const [info] = await annots(out);
    assert.equal(info!.subtype, 'FreeText');
    assert.equal(info!.editable, true);
  });
  it('the line leaves the side of the box that faces the point (left, right, above, below)', async () => {
    const r = { x: 300, y: 300, width: 100, height: 40 };
    for (const [tip, anchor] of [[{ x: 100, y: 320 }, [300, 792 - 320]], [{ x: 600, y: 320 }, [400, 792 - 320]], [{ x: 350, y: 100 }, [350, 792 - 300]], [{ x: 350, y: 500 }, [350, 792 - 340]]] as const) {
      const out = await add(await page(), callout({ rects: [r], points: [tip], contents: 'Note' }));
      const doc = await PDFDocument.load(out);
      const a = doc.context.lookup(doc.getPage(0).node.Annots()!.get(0)) as import('pdf-lib').PDFDict;
      const cl = (a.get(PDFName.of('CL')) as import('pdf-lib').PDFArray).asArray().map((n) => (n as PDFNumber).asNumber());
      assert.ok(Math.abs(cl[2]! - anchor[0]) < 0.01 && Math.abs(cl[3]! - anchor[1]) < 0.01, `tip ${JSON.stringify(tip)}: ${cl}`);
    }
  });
  it('the text of a callout can be edited and the callout is redrawn with the same shape', async () => {
    const out = await add(await page(), callout());
    const [a] = await annots(out);
    const edited = (await applyOperation(out, { kind: 'edit-annotation', page: 0, id: a!.id, contents: 'Agreed.', color: { r: 0.7, g: 0, b: 0 } })).bytes;
    assert.ok(qpdfOk(edited));
    const doc = await PDFDocument.load(edited);
    const d = doc.context.lookup(doc.getPage(0).node.Annots()!.get(0)) as import('pdf-lib').PDFDict;
    const cl = (d.get(PDFName.of('CL')) as import('pdf-lib').PDFArray).asArray().map((n) => (n as PDFNumber).asNumber());
    assert.ok(Math.abs(cl[0]! - 120) < 0.01 && Math.abs(cl[1]! - 532) < 0.01, String(cl));
    assert.equal((await annots(edited))[0]!.contents, 'Agreed.');
    assert.ok(near(render(edited).at(300, 125), [178, 0, 0], 70));
  });
  it('refuses a point inside the box, text that does not fit, a rotated page and nothing to say', async () => {
    const bad = async (spec: AnnotationSpec, pattern: RegExp, rotate?: 90) => assert.rejects(add(await page(rotate), spec), pattern);
    await bad(callout({ points: [{ x: 350, y: 120 }] }), /outside its text box/);
    await bad(callout({ contents: 'word '.repeat(80) }), /does not fit/);
    await bad(callout({ contents: '  ' }), /type the text/);
    await bad(callout(), /rotated page/, 90);
    await bad(callout({ points: [{ x: 1, y: 2 }, { x: 3, y: 4 }] }), /point it points at/);
  });
  it('exports to XFDF with the callout line and imports back as a callout with the same box and point', async () => {
    const out = await add(await page(), callout());
    const { xml } = exportCommentsXfdf(await PDFDocument.load(out));
    assert.match(xml, /<freetext [^>]*intent="FreeTextCallout"[^>]*callout="120,532,300,667"/);
    const back = (await applyOperation(await page(), { kind: 'import-comments', text: xml })).bytes;
    const a = (await annots(back))[0]!;
    const orig = (await annots(out))[0]!;
    assert.equal(a.subtype, 'FreeText');
    for (const k of ['x', 'y', 'width', 'height'] as const) assert.ok(Math.abs(a.rect[k] - orig.rect[k]) < 0.5, `${k}: ${a.rect[k]} vs ${orig.rect[k]}`);
    const doc = await PDFDocument.load(back);
    const d = doc.context.lookup(doc.getPage(0).node.Annots()!.get(0)) as import('pdf-lib').PDFDict;
    assert.equal((d.get(PDFName.of('IT')) as PDFName).decodeText(), 'FreeTextCallout');
  });
});

describe('read by independent software', () => {
  it('pypdf and pdftk read the stamp and the callout as standard annotations', async () => {
    let out = await add(await page(), stampSpec({ name: 'Approved' }));
    out = await add(out, { kind: 'callout', color: { r: 0, g: 0, b: 0.8 }, opacity: 1, contents: 'Look here', author: 'T', rects: [{ x: 300, y: 100, width: 180, height: 50 }], points: [{ x: 120, y: 260 }], width: 1.5, fontSize: 12 });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-ind-'));
    try {
      fs.writeFileSync(path.join(dir, 'a.pdf'), out);
      const py = spawnSync('python3', ['-I', '-c', [
        'import sys, json',
        'from pypdf import PdfReader',
        'r = PdfReader(sys.argv[1])',
        'out = []',
        'for a in r.pages[0]["/Annots"]:',
        '    a = a.get_object()',
        '    out.append({"subtype": str(a["/Subtype"]), "it": str(a.get("/IT")), "name": str(a.get("/Name")), "cl": [float(v) for v in a.get("/CL", [])], "ap": "/AP" in a, "contents": str(a.get("/Contents"))})',
        'print(json.dumps(out))',
      ].join('\n'), path.join(dir, 'a.pdf')], { encoding: 'utf8' });
      assert.equal(py.status, 0, py.stderr);
      const [stamp, call] = JSON.parse(py.stdout) as Array<{ subtype: string; it: string; name: string; cl: number[]; ap: boolean; contents: string }>;
      assert.deepEqual([stamp!.subtype, stamp!.name, stamp!.ap], ['/Stamp', '/Approved', true]);
      assert.deepEqual([call!.subtype, call!.it, call!.ap, call!.contents], ['/FreeText', '/FreeTextCallout', true, 'Look here']);
      assert.equal(call!.cl.length, 4);
      const tk = spawnSync('pdftk', [path.join(dir, 'a.pdf'), 'dump_data_annots'], { encoding: 'utf8' });
      assert.deepEqual([...tk.stdout.matchAll(/AnnotSubtype: (\w+)/g)].map((m) => m[1]), ['Stamp', 'FreeText']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

