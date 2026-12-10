/**
 * Hidden data: unused pictures, forms and fonts throughout the document. A picture a page no longer draws still holds its
 * pixels; removal must drop the picture's bytes, keep every resource that something draws, and leave the pages looking the same.
 * Independent checks: qpdf --check, raw-byte carving through every filter, pdfimages listing, poppler rendering comparison.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { PDFDocument, PDFName, StandardFonts } from 'pdf-lib';
import { applyOperation } from '../../src/engine/edit/operations';
import { inspectHidden } from '../../src/engine/edit/sanitize';
import { containsBytes } from '../support/recovery';

const N = PDFName.of;
const ALL_OFF = { metadata: false, attachments: false, javascript: false, thumbnails: false, comments: false, bookmarks: false } as const;

/** A distinctive pixel pattern: not compressible away by accident, easy to search for in raw and decoded bytes. */
function pixels(seed: number): Uint8Array {
  const out = new Uint8Array(32 * 32 * 3);
  for (let i = 0; i < out.length; i++) out[i] = (i * 37 + seed * 101 + ((i >> 5) ^ seed)) & 0xff;
  return out;
}
const needle = (seed: number): Uint8Array => pixels(seed).slice(300, 380);

async function build(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const ctx = doc.context;
  const picture = (seed: number) => ctx.register(ctx.flateStream(pixels(seed), { Type: 'XObject', Subtype: 'Image', Width: 32, Height: 32, ColorSpace: 'DeviceRGB', BitsPerComponent: 8 }));
  const used = picture(1);
  const unusedOnPage1 = picture(2);
  const unusedOnPage2 = picture(3);
  const nestedUnused = picture(4);
  const formUsedPic = picture(5);
  // a form that draws picture 5 and lists picture 4 without drawing it
  const form = ctx.register(
    ctx.flateStream('q 20 0 0 20 0 0 cm /Im5 Do Q', {
      Type: 'XObject',
      Subtype: 'Form',
      BBox: [0, 0, 20, 20],
      Resources: ctx.obj({ XObject: { Im5: formUsedPic, Im4: nestedUnused } }),
    }),
  );
  const p1 = doc.addPage([300, 300]);
  p1.drawText('Page one', { x: 20, y: 250, size: 12, font });
  p1.node.set(
    N('Resources'),
    ctx.obj({ Font: { F1: font.ref, F9: doc.context.register(ctx.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Courier' })) }, XObject: { Im1: used, Im2: unusedOnPage1, Fm1: form } }),
  );
  p1.node.set(N('Contents'), ctx.register(ctx.flateStream('BT /F1 12 Tf 20 250 Td (Page one) Tj ET q 50 0 0 50 20 150 cm /Im1 Do Q q 1 0 0 1 100 150 cm /Fm1 Do Q')));
  const p2 = doc.addPage([300, 300]);
  p2.node.set(N('Resources'), ctx.obj({ Font: { F1: font.ref }, XObject: { Im3: unusedOnPage2 } }));
  p2.node.set(N('Contents'), ctx.register(ctx.flateStream('BT /F1 12 Tf 20 250 Td (Page two) Tj ET')));
  return doc.save({ useObjectStreams: false });
}

const sanitize = (bytes: Uint8Array, unusedResources = true) => applyOperation(bytes, { kind: 'sanitize', ...ALL_OFF, unusedResources });

function render(bytes: Uint8Array): Buffer[] {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-ur-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.pdf'), bytes);
    const r = spawnSync('pdftoppm', ['-r', '40', '-gray', path.join(dir, 'a.pdf'), path.join(dir, 'p')]);
    assert.equal(r.status, 0, String(r.stderr));
    return fs.readdirSync(dir).filter((f) => f.startsWith('p-')).sort().map((f) => fs.readFileSync(path.join(dir, f)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
function qpdfCheck(bytes: Uint8Array, allowed?: RegExp): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-ur-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.pdf'), bytes);
    const r = spawnSync('qpdf', ['--check', path.join(dir, 'a.pdf')], { encoding: 'utf8' });
    const warnings = (r.stdout + r.stderr).split('\n').filter((l) => l.startsWith('WARNING'));
    if (allowed) assert.ok(warnings.every((w) => allowed.test(w)), r.stdout + r.stderr);
    else assert.equal(r.status, 0, r.stdout + r.stderr);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('unused pictures and resources (Hidden data)', () => {
  it('lists the resources nothing draws, on every page and inside forms', async () => {
    const bytes = await build();
    const item = inspectHidden(await PDFDocument.load(bytes)).find((i) => i.kind === 'unusedResources');
    // Im2 and F9 (page 1), Im4 (inside the form), Im3 (page 2)
    assert.equal(item?.count, 4, JSON.stringify(item));
  });

  it('removes the unused pictures completely and leaves what is drawn, visibly unchanged', async () => {
    const bytes = await build();
    for (const seed of [1, 2, 3, 4, 5]) assert.ok(containsBytes(bytes, needle(seed)), `precondition: picture ${seed} is in the file`);
    const before = render(bytes);
    const out = (await sanitize(bytes)).bytes;
    for (const seed of [2, 3, 4]) assert.ok(!containsBytes(out, needle(seed)), `unused picture ${seed} is gone from every decoded stream`);
    for (const seed of [1, 5]) assert.ok(containsBytes(out, needle(seed)), `drawn picture ${seed} is kept`);
    qpdfCheck(out);
    const after = render(out);
    assert.equal(after.length, before.length);
    after.forEach((b, i) => assert.ok(b.equals(before[i]!), `page ${i + 1} renders identically`));
    assert.ok(!inspectHidden(await PDFDocument.load(out)).some((i) => i.kind === 'unusedResources'));
    const pdftotext = spawnSync('pdftotext', ['-', '-'], { input: Buffer.from(out) });
    assert.match(String(pdftotext.stdout), /Page one[\s\S]*Page two/);
  });

  it('does nothing unless asked, and refuses when there is nothing to remove', async () => {
    const bytes = await build();
    const out = await applyOperation(bytes, { kind: 'sanitize', ...ALL_OFF, metadata: true, unusedResources: false }).catch((e: unknown) => e);
    // metadata may be absent too; either way the unused pictures must still be there
    if (!(out instanceof Error)) assert.ok(containsBytes((out as { bytes: Uint8Array }).bytes, needle(2)));
    const cleaned = (await sanitize(bytes)).bytes;
    await assert.rejects(sanitize(cleaned), /none of the chosen/);
  });

  it('keeps everything when a form without resources of its own would inherit the page\'s', async () => {
    const doc = await PDFDocument.create();
    const ctx = doc.context;
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const pic = ctx.register(ctx.flateStream(pixels(7), { Type: 'XObject', Subtype: 'Image', Width: 32, Height: 32, ColorSpace: 'DeviceRGB', BitsPerComponent: 8 }));
    const other = ctx.register(ctx.flateStream(pixels(8), { Type: 'XObject', Subtype: 'Image', Width: 32, Height: 32, ColorSpace: 'DeviceRGB', BitsPerComponent: 8 }));
    // the form draws /ImX from the PAGE's resources (legal in old files); the page itself never names it
    const form = ctx.register(ctx.flateStream('q 20 0 0 20 0 0 cm /ImX Do Q', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 20, 20] }));
    const page = doc.addPage([200, 200]);
    page.node.set(N('Resources'), ctx.obj({ Font: { F1: font.ref }, XObject: { ImX: pic, Fm: form, ImY: other } }));
    page.node.set(N('Contents'), ctx.register(ctx.flateStream('q 1 0 0 1 10 10 cm /Fm Do Q')));
    const bytes = await doc.save({ useObjectStreams: false });
    const result = await sanitize(bytes).catch((e: unknown) => e);
    // the page is left alone entirely: refusal ("none of the chosen kinds") is the safe outcome, not partial removal
    assert.ok(result instanceof Error, 'nothing may be removed from a page whose forms inherit its resources');
    assert.ok(containsBytes(bytes, needle(7)));
  });

  it('handles object streams, malformed content and a page with unreadable contents without damaging the file', async () => {
    const bytes = await build();
    const compact = await (async () => {
      const d = await PDFDocument.load(bytes);
      return d.save({ useObjectStreams: true });
    })();
    const out = (await sanitize(compact)).bytes;
    assert.ok(!containsBytes(out, needle(2)) && !containsBytes(out, needle(3)));
    qpdfCheck(out);
    // page 2 content broken beyond parsing: that page is left alone (its picture stays), the rest is still cleaned
    const d = await PDFDocument.load(bytes);
    const p2 = d.getPages()[1]!;
    p2.node.set(N('Contents'), d.context.register(d.context.flateStream('BT /F1 12 Tf (unterminated string')));
    const odd = await d.save({ useObjectStreams: false });
    const res = (await sanitize(odd)).bytes;
    assert.ok(!containsBytes(res, needle(2)), 'page 1 still cleaned');
    assert.ok(containsBytes(res, needle(3)), 'the unreadable page is left alone');
    qpdfCheck(res, /EOF while reading token/); // only the warning the input already had
  });

  it('shared resource dictionaries are not damaged for the page that uses them', async () => {
    const doc = await PDFDocument.create();
    const ctx = doc.context;
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const pic = ctx.register(ctx.flateStream(pixels(9), { Type: 'XObject', Subtype: 'Image', Width: 32, Height: 32, ColorSpace: 'DeviceRGB', BitsPerComponent: 8 }));
    const shared = ctx.register(ctx.obj({ Font: { F1: font.ref }, XObject: { Im1: pic } }));
    const a = doc.addPage([200, 200]);
    const b = doc.addPage([200, 200]);
    a.node.set(N('Resources'), shared);
    b.node.set(N('Resources'), shared);
    a.node.set(N('Contents'), ctx.register(ctx.flateStream('q 50 0 0 50 10 10 cm /Im1 Do Q')));
    b.node.set(N('Contents'), ctx.register(ctx.flateStream('BT /F1 12 Tf 10 100 Td (B) Tj ET')));
    const bytes = await doc.save({ useObjectStreams: false });
    const before = render(bytes);
    const out = (await sanitize(bytes)).bytes;
    qpdfCheck(out);
    const after = render(out);
    after.forEach((x, i) => assert.ok(x.equals(before[i]!), `page ${i + 1} unchanged`));
    assert.ok(containsBytes(out, needle(9)), 'page A still draws the picture');
  });
});
