/** Redaction removes what is under the marked areas from the file: text, picture pixels, shapes and comments, not just hides them. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { PDFDocument, PDFName, PDFRawStream, decodePDFRawStream } from 'pdf-lib';
import { pageContentStreams, readPageText } from '../../src/engine/content/text-runs';
import { addAnnotation } from '../../src/engine/edit/annotations';
import { applyOperation } from '../../src/engine/edit/operations';
import type { EditOperation } from '../../src/engine/edit/types';
import { PaperwrightError } from '../../src/shared/errors';
import { assertValidPdf } from '../support/edit-assertions';
import { encodePng } from '../support/fixtures';
import { countPixels, isInk, renderPage } from '../support/render';
import { buildPdf, helvetica } from '../support/text-edit-fixtures';

const SECRET = '123-45-6789';
const JPEG_RED = '/9j/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAAgACADASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFgEBAQEAAAAAAAAAAAAAAAAAAAYH/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AgAE82EAAAAAB/9k=';
interface Word { text: string; x0: number; y0: number; x1: number; y1: number }

/** Word boxes from poppler (points from the top-left of page 1), independent of this code's own geometry. */
function words(bytes: Uint8Array): Word[] {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-words-'));
  try {
    fs.writeFileSync(path.join(dir, 'in.pdf'), bytes);
    const r = spawnSync('pdftotext', ['-bbox', '-f', '1', '-l', '1', path.join(dir, 'in.pdf'), path.join(dir, 'out.html')], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const html = fs.readFileSync(path.join(dir, 'out.html'), 'utf8');
    return [...html.matchAll(/<word xMin="([\d.]+)" yMin="([\d.]+)" xMax="([\d.]+)" yMax="([\d.]+)">([^<]*)<\/word>/g)].map((m) => ({ text: m[5] as string, x0: +(m[1] as string), y0: +(m[2] as string), x1: +(m[3] as string), y1: +(m[4] as string) }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
function plainText(bytes: Uint8Array): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-text-'));
  try {
    fs.writeFileSync(path.join(dir, 'in.pdf'), bytes);
    const r = spawnSync('pdftotext', ['-raw', path.join(dir, 'in.pdf'), '-'], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
/** Every stream of the file, decompressed, as one string (latin1), plus the raw file: where a leftover secret would show. */
function everything(bytes: Uint8Array): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-qdf-'));
  try {
    fs.writeFileSync(path.join(dir, 'in.pdf'), bytes);
    const r = spawnSync('qpdf', ['--qdf', '--object-streams=disable', '--stream-data=uncompress', path.join(dir, 'in.pdf'), path.join(dir, 'out.pdf')], { encoding: 'utf8' });
    assert.ok(r.status === 0 || r.status === 3, r.stderr);
    return fs.readFileSync(path.join(dir, 'out.pdf')).toString('latin1');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
const hexOf = (s: string): string => Buffer.from(s, 'latin1').toString('hex');
function assertGone(bytes: Uint8Array, secret: string, where: string): void {
  const all = everything(bytes);
  assert.ok(!all.includes(secret), `${where}: the text "${secret}" is not in the file`);
  assert.ok(!all.toLowerCase().includes(hexOf(secret)), `${where}: the text "${secret}" is not in the file as a hex string`);
}

const LINE = `BT /F1 12 Tf 72 700 Td [(Name: John ) -60 (Smith, SSN ) 40 (${SECRET}) -20 ( end of line)] TJ ET`;
const redact = (rects: Array<{ x: number; y: number; width: number; height: number }>, page = 0): EditOperation => ({ kind: 'redact', areas: [{ page, rects }] });
const around = (w: Word, pad = 0.2) => ({ x: w.x0 - pad, y: w.y0 - pad, width: w.x1 - w.x0 + 2 * pad, height: w.y1 - w.y0 + 2 * pad });

describe('redaction of text', () => {
  it('removes the marked word completely, keeps every other word exactly where it was, and paints the area', async () => {
    const bytes = await buildPdf([{ content: `${LINE}\nBT /F1 12 Tf 72 680 Td (Different words entirely.) Tj ET`, fonts: [helvetica()] }]);
    const before = words(bytes);
    const secret = before.find((w) => w.text === SECRET);
    assert.ok(secret, JSON.stringify(before.map((w) => w.text)));
    const out = await applyOperation(bytes, redact([around(secret)]));
    await assertValidPdf(out.bytes, 1, 'redacted');
    assertGone(out.bytes, SECRET, 'whole');
    assertGone(out.bytes, '6789', 'tail');
    assertGone(out.bytes, '123-45', 'head');
    assert.ok(!plainText(out.bytes).includes('6789'));
    const after = words(out.bytes);
    for (const w of before) {
      if (w.text === SECRET) continue;
      const same = after.find((a) => a.text === w.text);
      assert.ok(same, `"${w.text}" is still there`);
      assert.ok(Math.abs(same.x0 - w.x0) < 0.05 && Math.abs(same.x1 - w.x1) < 0.05 && Math.abs(same.y0 - w.y0) < 0.05, `"${w.text}" did not move (${w.x0.toFixed(2)} -> ${same.x0.toFixed(2)})`);
    }
    assert.match(out.warnings.map((x) => x.message).join(' '), /Redacted 1 page: 1[12] characters/);
    const img = renderPage(out.bytes);
    const box = { x0: secret.x0, y0: secret.y0, x1: secret.x1, y1: secret.y1 };
    const area = (secret.x1 - secret.x0) * (secret.y1 - secret.y0);
    assert.ok(countPixels(img, box, (r, g, b) => r < 30 && g < 30 && b < 30) > 0.9 * area, 'the area is painted black');
  });

  it('a partial word: only the characters touched are removed', async () => {
    const bytes = await buildPdf([{ content: LINE, fonts: [helvetica()] }]);
    const w = words(bytes).find((x) => x.text === SECRET)!;
    // The middle third of the number.
    const third = (w.x1 - w.x0) / 3;
    const out = await applyOperation(bytes, redact([{ x: w.x0 + third + 0.3, y: w.y0, width: third - 0.6, height: w.y1 - w.y0 }]));
    const text = plainText(out.bytes);
    assert.ok(!text.includes('45-'), text);
    assert.ok(text.includes('123') && text.includes('789'), text);
  });

  it('works with Tj, with several areas and with text on rotated pages', async () => {
    const content = 'BT /F1 14 Tf 72 700 Td (Confidential: alpha) Tj 0 -30 Td (and beta here) Tj ET';
    const base = await buildPdf([{ content, fonts: [helvetica()] }]);
    const w = words(base);
    const alpha = w.find((x) => x.text === 'alpha')!;
    const beta = w.find((x) => x.text === 'beta')!;
    const out = await applyOperation(base, redact([around(alpha), around(beta)]));
    const text = plainText(out.bytes);
    assert.ok(!/alpha|beta/.test(text) && text.includes('Confidential') && text.includes('here'), text);
    assertGone(out.bytes, 'alpha', 'tj');

    for (const rotate of [90, 180, 270]) {
      const doc = await PDFDocument.load(base);
      doc.getPage(0).setRotation({ type: 'degrees' as never, angle: rotate } as never);
      const rotated = await doc.save();
      const rw = words(rotated);
      const target = rw.find((x) => x.text === 'alpha');
      assert.ok(target, `rotated ${rotate}: found the word`);
      const result = await applyOperation(rotated, redact([around(target)]));
      await assertValidPdf(result.bytes, 1, `rotated ${rotate}`);
      const t = plainText(result.bytes);
      assert.ok(!t.includes('alpha') && t.includes('Confidential') && t.includes('beta'), `rotated ${rotate}: ${t}`);
    }
  });

  it('refuses text tagged with replacement text, leaving the file as it was', async () => {
    const content = `/Span <</ActualText (${SECRET})>> BDC BT /F1 12 Tf 72 700 Td (${SECRET}) Tj ET EMC`;
    const bytes = await buildPdf([{ content, fonts: [helvetica()] }]);
    const w = words(bytes).find((x) => x.text === SECRET)!;
    await assert.rejects(applyOperation(bytes, redact([around(w)])), (e: unknown) => e instanceof PaperwrightError && /replacement text/.test(e.message));
  });

  it('refuses areas outside the page and empty requests', async () => {
    const bytes = await buildPdf([{ content: LINE, fonts: [helvetica()] }]);
    await assert.rejects(applyOperation(bytes, redact([{ x: 5000, y: 5000, width: 10, height: 10 }])), PaperwrightError);
    await assert.rejects(applyOperation(bytes, { kind: 'redact', areas: [] }), PaperwrightError);
    await assert.rejects(applyOperation(bytes, redact([{ x: 10, y: 10, width: 0, height: 5 }])), PaperwrightError);
  });
});

describe('redaction of pictures, shapes and comments', () => {
  async function imagePage(): Promise<Uint8Array> {
    const doc = await PDFDocument.create();
    const png = encodePng(64, 64, (x) => (x < 32 ? [255, 0, 0] : [0, 0, 255]));
    const image = await doc.embedPng(png);
    const page = doc.addPage([612, 792]);
    page.drawImage(image, { x: 100, y: 400, width: 200, height: 200 }); // top-origin y 192..392
    return doc.save();
  }
  async function pixelsOf(bytes: Uint8Array): Promise<Array<{ width: number; height: number; data: Uint8Array }>> {
    const doc = await PDFDocument.load(bytes);
    const found: Array<{ width: number; height: number; data: Uint8Array }> = [];
    for (const [, object] of doc.context.enumerateIndirectObjects()) {
      if (!(object instanceof PDFRawStream) || object.dict.get(PDFName.of('Subtype')) !== PDFName.of('Image')) continue;
      if (object.dict.get(PDFName.of('ColorSpace')) !== PDFName.of('DeviceRGB')) continue;
      found.push({ width: Number(object.dict.get(PDFName.of('Width'))?.toString()), height: Number(object.dict.get(PDFName.of('Height'))?.toString()), data: decodePDFRawStream(object).decode() });
    }
    return found;
  }

  it('blacks out the pixels in the area, keeps the rest, and leaves no copy of the original pixels', async () => {
    const bytes = await imagePage();
    // The picture is 200 pt square at x 100, top 192. Cover its middle: x 150..250, y 242..342 (a quarter of the area, off-centre).
    const out = await applyOperation(bytes, redact([{ x: 150, y: 242, width: 100, height: 100 }]));
    await assertValidPdf(out.bytes, 1, 'picture redacted');
    const images = await pixelsOf(out.bytes);
    assert.equal(images.length, 1, 'only the redacted copy of the picture is in the file');
    const { width, height, data } = images[0]!;
    const at = (col: number, row: number): number[] => Array.from(data.subarray((row * width + col) * 3, (row * width + col) * 3 + 3));
    assert.deepEqual(at(24, 24), [0, 0, 0], 'a pixel under the area is black');
    assert.deepEqual(at(4, 4), [255, 0, 0], 'a red pixel outside it is as it was');
    assert.deepEqual(at(60, 60), [0, 0, 255], 'a blue pixel outside it is as it was');
    const img = renderPage(out.bytes);
    assert.ok(countPixels(img, { x0: 155, y0: 247, x1: 245, y1: 337 }, (r, g, b) => r < 20 && g < 20 && b < 20) > 7000, 'black on screen');
    assert.ok(countPixels(img, { x0: 105, y0: 197, x1: 140, y1: 230 }, (r, g, b) => r > 200 && g < 60 && b < 60) > 900, 'red kept on screen');
  });

  it('a picture entirely inside the area is removed, with its data', async () => {
    const bytes = await imagePage();
    const out = await applyOperation(bytes, redact([{ x: 90, y: 180, width: 230, height: 230 }]));
    assert.equal((await pixelsOf(out.bytes)).length, 0);
    await assertValidPdf(out.bytes, 1, 'picture gone');
    const img = renderPage(out.bytes);
    assert.ok(countPixels(img, { x0: 105, y0: 197, x1: 295, y1: 387 }, isInk) > 30000);
  });

  it('a picture that cannot be blacked out pixel by pixel (JPEG) is removed whole and its place painted', async () => {
    const doc = await PDFDocument.create();
    const jpg = await doc.embedJpg(new Uint8Array(Buffer.from(JPEG_RED, 'base64')));
    doc.addPage([612, 792]).drawImage(jpg, { x: 100, y: 400, width: 200, height: 200 });
    const out = await applyOperation(await doc.save(), redact([{ x: 150, y: 242, width: 100, height: 100 }]));
    await assertValidPdf(out.bytes, 1, 'jpeg redacted');
    const all = everything(out.bytes);
    assert.ok(!/\/DCTDecode/.test(all), 'the JPEG data is not in the file');
    assert.match(out.warnings.map((w) => w.message).join(' '), /removed completely/);
    const img = renderPage(out.bytes);
    assert.ok(countPixels(img, { x0: 105, y0: 197, x1: 295, y1: 387 }, (r, g, b) => r < 20 && g < 20 && b < 20) > 30000, 'the whole picture area is black');
  });

  it('removes invisible text (such as an OCR layer) under the area as well', async () => {
    const content = `BT 3 Tr /F1 12 Tf 72 700 Td (hidden ${SECRET} words) Tj ET\nBT 0 Tr /F1 12 Tf 72 650 Td (visible text) Tj ET`;
    const bytes = await buildPdf([{ content, fonts: [helvetica()] }]);
    assert.ok(plainText(bytes).includes(SECRET), 'the invisible text can be extracted before');
    const out = await applyOperation(bytes, redact([{ x: 60, y: 80, width: 200, height: 24 }]));
    assertGone(out.bytes, SECRET, 'invisible');
    assertGone(out.bytes, 'hidden', 'invisible');
    assert.ok(plainText(out.bytes).includes('visible text'));
  });

  it('removes comments and links under the area and refuses a form field there', async () => {
    const doc = await PDFDocument.load(await buildPdf([{ content: LINE, fonts: [helvetica()] }]));
    const leaf = doc.getPage(0).node;
    const leafRef = doc.context.getObjectRef(leaf)!;
    await addAnnotation({ doc }, leaf, leafRef, 0, { kind: 'note', color: { r: 1, g: 1, b: 0 }, opacity: 1, contents: 'secret note about John', author: 'A', rects: [{ x: 300, y: 300, width: 20, height: 20 }] });
    await addAnnotation({ doc }, leaf, leafRef, 0, { kind: 'square', color: { r: 1, g: 0, b: 0 }, opacity: 1, contents: 'other', author: 'A', rects: [{ x: 400, y: 500, width: 50, height: 50 }] });
    const bytes = await doc.save();
    const out = await applyOperation(bytes, redact([{ x: 290, y: 290, width: 50, height: 50 }]));
    const left = await PDFDocument.load(out.bytes);
    assert.equal(left.getPage(0).node.Annots()?.size(), 1, 'only the comment under the area went');
    assertGone(out.bytes, 'secret note about John', 'note');
    assert.ok(!everything(out.bytes).includes(Buffer.from('secret note about John', 'utf16le').swap16().toString('latin1')));

    const form = await PDFDocument.create();
    const page = form.addPage([612, 792]);
    form.getForm().createTextField('name').addToPage(page, { x: 100, y: 600, width: 150, height: 20 });
    await assert.rejects(applyOperation(await form.save(), redact([{ x: 90, y: 160, width: 200, height: 40 }])), (e: unknown) => e instanceof PaperwrightError && /form field/.test(e.message));
  });

  it('removes a shape lying inside the area; refuses to cut a group of drawing it only overlaps', async () => {
    const shape = await buildPdf([{ content: '0.5 g 100 600 50 20 re f 200 600 60 20 re f', fonts: [helvetica()] }]);
    const out = await applyOperation(shape, redact([{ x: 90, y: 160, width: 70, height: 40 }]));
    const text = everything(out.bytes);
    assert.ok(!/100 600 50 20 re/.test(text), 'the shape inside the area is gone');
    assert.ok(/200 600 60 20 re/.test(text), 'the other shape stays');

    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const form = doc.context.formXObject([], { BBox: [0, 0, 100, 100] });
    void form;
    const embedded = await doc.embedPage((await PDFDocument.load(shape)).getPage(0), { left: 0, bottom: 0, right: 300, top: 300 });
    page.drawPage(embedded, { x: 100, y: 400 });
    await assert.rejects(applyOperation(await doc.save(), redact([{ x: 150, y: 350, width: 30, height: 30 }])), (e: unknown) => e instanceof PaperwrightError && /form object/.test(e.message));
  });
});
