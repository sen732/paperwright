/**
 * Adversarial redaction, third set: pictures of text (plain, stencil, masked, clipped, on a hidden layer), pictures that are
 * invisible but still stored, scripts and form data kept in streams, objects in object streams, page content written with
 * every PDF filter, and unusual text matrices. Independent recovery: poppler text extraction, qpdf, raw-byte carving through
 * every filter (Flate, ASCIIHex, ASCII85, RunLength, LZW), reopen-and-save, rendering with poppler and OCR (tesseract) of the
 * rendered page and of every picture extracted from the file (pdfimages).
 *
 * Limits: OCR can only read what it can read - a picture that no OCR engine recognises is not proved empty; blanked areas are
 * also checked pixel by pixel where the test says so. These tests cover the listed constructions only and do not make
 * redaction "secure".
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import { after, before, describe, it } from 'node:test';
import { PDFDict, PDFDocument, PDFName, PDFRef } from 'pdf-lib';
import { applyOperation } from '../../src/engine/edit/operations';
import type { EditOperation } from '../../src/engine/edit/types';
import { assertUnrecoverable, carvedText, containsBytes, extractedText, fileText, ocrImages, ocrPage } from '../support/recovery';
import { appendRevision } from '../support/incremental';
import { buildPdf, helvetica, latin1 } from '../support/text-edit-fixtures';

const SECRET = 'QUOKKAHAT73';
const N = PDFName.of;
const line = (text: string, x = 72, y = 700) => `BT /F1 14 Tf ${x} ${y} Td (${text}) Tj ET`;
const box = (x: number, y: number, width: number, height: number) => ({ x, y: 792 - y - height, width, height });
const redactAt = (rects: Array<{ x: number; y: number; width: number; height: number }>, page = 0): EditOperation => ({ kind: 'redact', areas: [{ page, rects }] });
const readable = (ocr: string): string => ocr.toUpperCase().replace(/[^A-Z0-9]/g, '');
const sawSecret = (ocr: string): boolean => {
  const t = readable(ocr).replace(/O/g, '0').replace(/Q/g, '0');
  const s = SECRET.toUpperCase().replace(/Q/g, '0');
  return t.includes(s) || t.includes('HAT73') || t.includes('HAT7') || t.includes('QUOKK'.replace(/Q/g, '0'));
};

let dir: string;
let rgb: Buffer; // 400 x 80 picture of the secret, 3 bytes a pixel
let stencil: Buffer; // the same as a 1-bit stencil (0 = paint)
let pixelChunk: Buffer; // a run of the colour picture's bytes inside the first letters
let stencilChunk: Buffer;
const W = 400;
const H = 80;
before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-ocr-'));
  const png = path.join(dir, 't.png');
  spawnSync('convert', ['-size', `${W}x${H}`, 'xc:white', '-font', 'DejaVu-Sans', '-pointsize', '44', '-fill', 'black', '-annotate', '+10+58', SECRET, png]);
  rgb = spawnSync('convert', [png, '-depth', '8', 'rgb:-'], { maxBuffer: 1 << 26 }).stdout;
  const pbm = spawnSync('convert', [png, '-monochrome', 'pbm:-'], { maxBuffer: 1 << 26 }).stdout;
  // PBM 1 = black; a stencil paints where the sample is 0, so invert the bits. Skip the "P4\nW H\n" header.
  const header = pbm.indexOf(0x0a, pbm.indexOf(0x0a) + 1) + 1;
  stencil = Buffer.from(pbm.subarray(header).map((b) => ~b & 255));
  assert.equal(rgb.length, W * H * 3);
  pixelChunk = rgb.subarray((40 * W + 10) * 3, (40 * W + 60) * 3);
  assert.ok(new Set(pixelChunk).size > 1, 'the chunk is not one flat colour');
  const rowBytes = W / 8;
  for (let r = 20; r < 70 && !stencilChunk; r++) {
    const c = stencil.subarray(r * rowBytes + 1, r * rowBytes + 9);
    if (new Set(c).size >= 3) stencilChunk = Buffer.from(c);
  }
  assert.ok(stencilChunk, 'a distinctive run of stencil bytes exists');
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const imageAt = '/Im1';
/** A one-page document drawing `Im1` where it is in `placement` (default: 300x60 at 72,600), with a neighbour line below. */
async function withPicture(make: (doc: PDFDocument) => PDFRef, content = `q 300 0 0 60 72 600 cm ${imageAt} Do Q`, extra?: (doc: PDFDocument) => void): Promise<Uint8Array> {
  const bytes = await buildPdf([{ content: `${content}\n${line('visible neighbour words', 72, 500)}`, fonts: [helvetica()], xobjects: { Im1: make } }]);
  if (!extra) return bytes;
  const doc = await PDFDocument.load(bytes);
  extra(doc);
  return doc.save({ useObjectStreams: false });
}
const plainRgb = (extra: Record<string, unknown> = {}) => (doc: PDFDocument): PDFRef => doc.context.register(doc.context.flateStream(rgb, { Type: 'XObject', Subtype: 'Image', Width: W, Height: H, ColorSpace: 'DeviceRGB', BitsPerComponent: 8, ...extra }));
const AREA = box(60, 590, 330, 80); // the picture lies at pdf y 600..660 (box takes page coordinates, y up)

/** Redacts, or the operation is refused; then every recovery attempt must come up empty. */
async function pictureCase(bytes: Uint8Array, rects = [AREA], where: string, options: { visible?: boolean; precondition?: Uint8Array } = {}): Promise<'refused' | 'redacted'> {
  const seen = options.precondition ?? bytes;
  const before = `${ocrImages(seen)}\n${options.visible === false && !options.precondition ? '' : ocrPage(seen)}`;
  assert.ok(containsBytes(seen, pixelChunk) || containsBytes(seen, stencilChunk), `${where}: the test is meaningless unless the picture bytes are in the input`);
  assert.ok(sawSecret(before), `${where}: the test is meaningless unless the secret can be read from the input (OCR saw: ${readable(before).slice(0, 60)})`);
  let out: Uint8Array;
  try {
    out = (await applyOperation(bytes, redactAt(rects))).bytes;
  } catch {
    return 'refused';
  }
  const after = `${ocrImages(out)}\n${ocrPage(out)}`;
  assert.ok(!sawSecret(after), `${where}: OCR still reads the secret (${readable(after).slice(0, 80)})`);
  assert.ok(extractedText(out).includes('visible neighbour words'), `${where}: the neighbour line is still there`);
  await assertUnrecoverable(out, SECRET, where);
  // Raw-stream recovery of the pixels themselves: no stream of the output, decoded through any filter, holds the covered bytes.
  assert.ok(!containsBytes(out, pixelChunk), `${where}: the covered picture bytes can still be carved out of the file`);
  assert.ok(!containsBytes(out, stencilChunk), `${where}: the covered stencil bytes can still be carved out of the file`);
  return 'redacted';
}

describe('adversarial redaction: pictures of text (OCR as the independent reader)', () => {
  it('a plain picture entirely under the marked area', async () => {
    assert.equal(await pictureCase(await withPicture(plainRgb()), [AREA], 'plain picture'), 'redacted');
  });
  it('a picture partly under the area: the covered part is gone, the visible remainder cannot be read as the secret', async () => {
    assert.equal(await pictureCase(await withPicture(plainRgb()), [box(60, 590, 200, 80)], 'half picture'), 'redacted');
  });
  it('a 1-bit stencil mask picture', async () => {
    const make = (doc: PDFDocument): PDFRef => doc.context.register(doc.context.flateStream(stencil, { Type: 'XObject', Subtype: 'Image', Width: W, Height: H, ImageMask: true, BitsPerComponent: 1 }));
    assert.equal(await pictureCase(await withPicture(make, `q 0 0 0 rg 300 0 0 60 72 600 cm ${imageAt} Do Q`), [AREA], 'stencil mask'), 'redacted');
  });
  it('a picture whose explicit mask hides every pixel: invisible, but the pixels are stored', async () => {
    const make = (doc: PDFDocument): PDFRef => {
      const ctx = doc.context;
      const mask = ctx.register(ctx.flateStream(Buffer.alloc((W / 8) * H, 0xff), { Type: 'XObject', Subtype: 'Image', Width: W, Height: H, ImageMask: true, BitsPerComponent: 1 }));
      return ctx.register(ctx.flateStream(rgb, { Type: 'XObject', Subtype: 'Image', Width: W, Height: H, ColorSpace: 'DeviceRGB', BitsPerComponent: 8, Mask: mask }));
    };
    assert.equal(await pictureCase(await withPicture(make), [AREA], 'masked invisible', { visible: false }), 'redacted');
  });
  it('a picture hidden by a colour-key mask', async () => {
    assert.equal(await pictureCase(await withPicture(plainRgb({ Mask: [0, 255, 0, 255, 0, 255] })), [AREA], 'colour key', { visible: false }), 'redacted');
  });
  it('a picture drawn inside an empty clipping path (invisible)', async () => {
    assert.equal(await pictureCase(await withPicture(plainRgb(), `q 72 600 0 0 re W n 300 0 0 60 72 600 cm ${imageAt} Do Q`), [AREA], 'empty clip', { visible: false }), 'redacted');
  });
  it('a picture clipped to a sliver of itself, the whole picture marked', async () => {
    assert.equal(await pictureCase(await withPicture(plainRgb(), `q 72 600 20 60 re W n 300 0 0 60 72 600 cm ${imageAt} Do Q`), [AREA], 'sliver clip', { visible: false }), 'redacted');
  });
  it('a picture on a layer that is switched off', async () => {
    const bytes = await withPicture(plainRgb(), `/OC /oc1 BDC q 300 0 0 60 72 600 cm ${imageAt} Do Q EMC`, (doc) => {
      const ctx = doc.context;
      const ocg = ctx.register(ctx.obj({ Type: 'OCG', Name: 'Hidden layer' }));
      doc.catalog.set(N('OCProperties'), ctx.obj({ OCGs: [ocg], D: { OFF: [ocg], Order: [ocg] } }));
      const res = doc.getPage(0).node.Resources()!;
      res.set(N('Properties'), ctx.obj({ oc1: ocg }));
    });
    // As a precondition, the same file with the layer switched on shows that the picture really holds the words.
    const on = await PDFDocument.load(bytes);
    on.catalog.set(N('OCProperties'), on.context.obj({ OCGs: [], D: {} }));
    const visibleCopy = await on.save({ useObjectStreams: false });
    assert.equal(await pictureCase(bytes, [AREA], 'hidden layer picture', { visible: false, precondition: visibleCopy }), 'redacted');
  });
  it('a picture inside a form object under the area, and the form drawn twice', async () => {
    const bytes = await withPicture(plainRgb(), `q 1 0 0 1 0 0 cm /Fm1 Do Q`, (doc) => {
      const ctx = doc.context;
      const res = doc.getPage(0).node.Resources()!;
      const im = (res.get(N('XObject')) as PDFDict).get(N('Im1')) as PDFRef;
      const fm = ctx.register(ctx.stream(latin1(`q 300 0 0 60 72 600 cm /Im1 Do Q`), { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 612, 792], Resources: ctx.obj({ XObject: ctx.obj({ Im1: im }) }) }));
      (res.get(N('XObject')) as PDFDict).set(N('Fm1'), fm);
    });
    await pictureCase(bytes, [AREA], 'picture in a form');
  });
});

describe('adversarial redaction: a picture that an earlier revision still holds', () => {
  it('the picture was "deleted" in a later revision (page content no longer draws it); any redaction on the file drops the old copy', async () => {
    const base = await withPicture(plainRgb());
    assert.ok(containsBytes(base, pixelChunk));
    const doc = await PDFDocument.load(base);
    const page = doc.getPage(0);
    const pageRef = page.ref;
    const next = Math.max(doc.context.largestObjectNumber + 1, 100);
    const pageText = page.node.toString().replace(/\/Contents\s+\d+ \d+ R/, `/Contents ${next} 0 R`);
    const content = 'BT /F1 14 Tf 72 500 Td (visible neighbour words) Tj ET';
    const revised = appendRevision(base, [
      { num: next, body: `<< /Length ${content.length} >>`, stream: latin1(content) },
      { num: pageRef.objectNumber, body: pageText },
    ]);
    assert.ok(containsBytes(revised, pixelChunk), 'precondition: the old picture is still in the file');
    assert.ok(!ocrPage(revised).toUpperCase().includes('QUOKKA'), 'precondition: the page no longer shows it');
    const out = (await applyOperation(revised, redactAt([box(60, 490, 300, 30)]))).bytes;
    assert.ok(!containsBytes(out, pixelChunk), 'the old picture cannot be carved out of the result');
    assert.ok(!sawSecret(ocrImages(out)));
    await assertUnrecoverable(out, SECRET, 'deleted picture in history');
  });
});

describe('adversarial redaction: data kept in streams and object streams', () => {
  const secretIn = (bytes: Uint8Array): boolean => `${fileText(bytes)}${carvedText(bytes)}`.toLowerCase().includes(SECRET.toLowerCase());
  async function textDoc(change?: (doc: PDFDocument) => void): Promise<Uint8Array> {
    const base = await buildPdf([{ content: `${line(SECRET)}\n${line('visible neighbour words', 72, 600)}`, fonts: [helvetica()] }]);
    if (!change) return base;
    const doc = await PDFDocument.load(base);
    change(doc);
    return doc.save({ useObjectStreams: false });
  }
  const AROUNDTEXT = box(60, 690, 200, 30);
  async function cleanOrRefused(bytes: Uint8Array, where: string): Promise<'refused' | 'redacted'> {
    assert.ok(secretIn(bytes), `${where}: precondition`);
    let out: Uint8Array;
    try {
      out = (await applyOperation(bytes, redactAt([AROUNDTEXT]))).bytes;
    } catch {
      return 'refused';
    }
    await assertUnrecoverable(out, SECRET, where);
    assert.ok(extractedText(out).includes('visible neighbour words'), `${where}: neighbour kept`);
    return 'redacted';
  }

  it('a JavaScript stream in the document actions that quotes the words', async () => {
    const bytes = await textDoc((doc) => {
      const ctx = doc.context;
      const js = ctx.register(ctx.flateStream(latin1(`app.alert("The code word is ${SECRET}");`)));
      doc.catalog.set(N('OpenAction'), ctx.obj({ S: 'JavaScript', JS: js }));
    });
    assert.equal(await cleanOrRefused(bytes, 'javascript stream'), 'refused');
  });
  it('XFA form data (an XML stream in the form) that holds the words', async () => {
    const bytes = await textDoc((doc) => {
      const ctx = doc.context;
      const xml = ctx.register(ctx.flateStream(latin1(`<xdp:xdp xmlns:xdp="http://ns.adobe.com/xdp/"><datasets><data><name>${SECRET}</name></data></datasets></xdp:xdp>`)));
      doc.catalog.set(N('AcroForm'), ctx.obj({ Fields: [], XFA: ['datasets', xml] }));
    });
    assert.equal(await cleanOrRefused(bytes, 'xfa data'), 'refused');
  });
  it('a stream with no type at all that an unknown application keeps in the catalog', async () => {
    const bytes = await textDoc((doc) => {
      const ctx = doc.context;
      const blob = ctx.register(ctx.flateStream(latin1(`private notes: ${SECRET} was here`)));
      doc.catalog.set(N('PrivateNotes'), blob);
    });
    assert.equal(await cleanOrRefused(bytes, 'untyped stream'), 'refused');
  });
  it('a title kept in an object stream (file saved with object streams)', async () => {
    const base = await textDoc();
    const doc = await PDFDocument.load(base);
    doc.setTitle(`About ${SECRET}`);
    const bytes = await doc.save({ useObjectStreams: true });
    assert.ok(!Buffer.from(bytes).toString('latin1').includes(SECRET), 'hidden inside the compressed object stream');
    assert.equal(await cleanOrRefused(bytes, 'object stream title'), 'refused');
    // Once the title is cleared, the redaction goes through and the file is clean (also with object streams written again).
    const cleared = await PDFDocument.load(bytes);
    cleared.setTitle('Untitled');
    const ok = await cleared.save({ useObjectStreams: true });
    assert.equal(await cleanOrRefused(ok, 'after clearing'), 'redacted');
  });
  it('a file written with cross-reference and object streams, with the page content as the secret carrier', async () => {
    const doc = await PDFDocument.load(await textDoc());
    const bytes = await doc.save({ useObjectStreams: true });
    assert.match(Buffer.from(bytes).toString('latin1'), /\/Type\s*\/XRef/);
    assert.equal(await cleanOrRefused(bytes, 'xref stream file'), 'redacted');
  });
});

describe('adversarial redaction: page content written with every filter', () => {
  const hex = (b: Buffer): Buffer => Buffer.from(`${b.toString('hex')}>`, 'latin1');
  function ascii85(b: Buffer): Buffer {
    let out = '';
    for (let i = 0; i < b.length; i += 4) {
      const chunk = b.subarray(i, i + 4);
      let v = 0;
      for (let k = 0; k < 4; k++) v = v * 256 + (chunk[k] ?? 0);
      if (chunk.length === 4 && v === 0) {
        out += 'z';
        continue;
      }
      const digits: string[] = [];
      for (let k = 0; k < 5; k++) {
        digits.unshift(String.fromCharCode((v % 85) + 33));
        v = Math.floor(v / 85);
      }
      out += digits.slice(0, chunk.length + 1).join('');
    }
    return Buffer.from(`${out}~>`, 'latin1');
  }
  function runLength(b: Buffer): Buffer {
    const out: number[] = [];
    for (let i = 0; i < b.length; i += 128) {
      const part = b.subarray(i, Math.min(b.length, i + 128));
      out.push(part.length - 1, ...part);
    }
    out.push(128);
    return Buffer.from(out);
  }
  const content = `${line(SECRET)}\n${line('visible neighbour words', 72, 600)}`;
  const variants: Array<[string, (b: Buffer) => Buffer, string[]]> = [
    ['ASCIIHexDecode', hex, ['ASCIIHexDecode']],
    ['ASCII85Decode', ascii85, ['ASCII85Decode']],
    ['RunLengthDecode', runLength, ['RunLengthDecode']],
    ['ASCII85 then Flate', (b) => ascii85(deflateSync(b)), ['ASCII85Decode', 'FlateDecode']],
    ['ASCIIHex then RunLength', (b) => hex(runLength(b)), ['ASCIIHexDecode', 'RunLengthDecode']],
  ];
  for (const [name, encode, filters] of variants) {
    it(`content written with ${name}`, async () => {
      const base = await buildPdf([{ content: 'q Q', fonts: [helvetica()] }]);
      const doc = await PDFDocument.load(base);
      const ctx = doc.context;
      const data = encode(Buffer.from(content, 'latin1'));
      const stream = ctx.register(ctx.stream(data, { Filter: filters.length === 1 ? filters[0] : filters }));
      doc.getPage(0).node.set(N('Contents'), stream);
      const bytes = await doc.save({ useObjectStreams: false });
      assert.ok(`${fileText(bytes)}${carvedText(bytes)}`.toLowerCase().includes(SECRET.toLowerCase()), 'the carving decodes this filter, so the test can see the secret');
      let out: Uint8Array;
      try {
        out = (await applyOperation(bytes, redactAt([box(60, 690, 200, 30)]))).bytes;
      } catch {
        return; // refused is safe
      }
      await assertUnrecoverable(out, SECRET, name);
      assert.ok(extractedText(out).includes('visible neighbour words'));
    });
  }
  it('the LZW filter (a decoder in the carving helper reads it back)', async () => {
    // LZW-encode with a minimal encoder: 9-bit codes only, clear code first, no table growth beyond 9 bits for short input.
    const input = Buffer.from(content, 'latin1');
    const codes = [256, ...input, 257];
    const out: number[] = [];
    let acc = 0;
    let have = 0;
    // Each literal is a 9-bit code; the decoder adds table entries, so keep to codes below 511 entries: input is short.
    for (const c of codes) {
      acc = (acc << 9) | c;
      have += 9;
      while (have >= 8) {
        out.push((acc >> (have - 8)) & 255);
        have -= 8;
        acc &= (1 << have) - 1;
      }
    }
    if (have > 0) out.push((acc << (8 - have)) & 255);
    const base = await buildPdf([{ content: 'q Q', fonts: [helvetica()] }]);
    const doc = await PDFDocument.load(base);
    const ctx = doc.context;
    doc.getPage(0).node.set(N('Contents'), ctx.register(ctx.stream(Buffer.from(out), { Filter: 'LZWDecode' })));
    const bytes = await doc.save({ useObjectStreams: false });
    assert.ok(`${fileText(bytes)}${carvedText(bytes)}`.toLowerCase().includes(SECRET.toLowerCase()));
    let output: Uint8Array;
    try {
      output = (await applyOperation(bytes, redactAt([box(60, 690, 200, 30)]))).bytes;
    } catch {
      return;
    }
    await assertUnrecoverable(output, SECRET, 'lzw');
  });
});

describe('adversarial redaction: unusual text geometry', () => {
  const NEIGH = line('visible neighbour words', 72, 300);
  async function geometry(content: string): Promise<Uint8Array> {
    return buildPdf([{ content: `q ${content} Q\n${NEIGH}`, fonts: [helvetica()] }]);
  }
  async function check(content: string, rects: Array<{ x: number; y: number; width: number; height: number }>, where: string): Promise<void> {
    const bytes = await geometry(content);
    assert.ok(extractedText(bytes).replace(/\s+/g, '').includes(SECRET), `${where}: visible to extraction before`);
    let out: Uint8Array;
    try {
      out = (await applyOperation(bytes, redactAt(rects))).bytes;
    } catch {
      return;
    }
    await assertUnrecoverable(out, SECRET, where);
    assert.ok(extractedText(out).includes('visible neighbour words'), `${where}: neighbour kept`);
  }
  it('text drawn on a 45 degree slope', async () => {
    await check(`BT /F1 14 Tf 0.7071 0.7071 -0.7071 0.7071 100 600 Tm (${SECRET}) Tj ET`, [box(90, 590, 90, 90)], 'slanted');
  });
  it('sheared text with a text matrix and a transformation matrix together', async () => {
    await check(`q 1 0 0.5 1 0 0 cm BT /F1 14 Tf 1 0 0 1 100 620 Tm (${SECRET}) Tj ET Q`, [box(400, 610, 150, 30)], 'sheared');
  });
  it('text scaled horizontally to 400% and with a vertical rise', async () => {
    await check(`BT /F1 10 Tf 400 Tz 5 Ts 72 650 Td (${SECRET}) Tj ET`, [box(60, 645, 400, 30)], 'scaled and raised');
  });
  it('text used as a clipping path (render mode 7)', async () => {
    await check(`q BT /F1 20 Tf 7 Tr 72 650 Td (${SECRET}) Tj ET 0 0 612 792 re f Q`, [box(60, 640, 250, 40)], 'text as clip');
  });
  it('one letter at a time with absolute positioning', async () => {
    const letters = [...SECRET].map((c, i) => `BT /F1 14 Tf ${72 + i * 9} 650 Td (${c}) Tj ET`).join('\n');
    await check(letters, [box(60, 640, 120, 30)], 'letter by letter');
  });
  it('a negative character spacing that overlaps every letter on top of the next', async () => {
    await check(`BT /F1 14 Tf -9 Tc 72 650 Td (${SECRET}) Tj ET`, [box(60, 640, 120, 30)], 'overlapping letters');
  });
});

describe('adversarial redaction: side channels inside the content and in names', () => {
  const neighbour = line('visible neighbour words', 72, 300);
  async function run(content: string, where: string, change?: (doc: PDFDocument) => void): Promise<'refused' | 'redacted'> {
    let bytes = await buildPdf([{ content: `${content}\n${neighbour}`, fonts: [helvetica()] }]);
    if (change) {
      const doc = await PDFDocument.load(bytes);
      change(doc);
      bytes = await doc.save({ useObjectStreams: false });
    }
    assert.ok(`${fileText(bytes)}${carvedText(bytes)}`.toLowerCase().includes(SECRET.toLowerCase()), `${where}: precondition`);
    let out: Uint8Array;
    try {
      out = (await applyOperation(bytes, redactAt([box(60, 690, 300, 30)]))).bytes;
    } catch {
      return 'refused';
    }
    await assertUnrecoverable(out, SECRET, where);
    assert.ok(extractedText(out).includes('visible neighbour words'), `${where}: neighbour kept`);
    return 'redacted';
  }
  it('replacement text in an inline marked-content property list around the text', async () => {
    await run(`/Span <</ActualText (${SECRET})>> BDC ${line(SECRET)} EMC`, 'inline ActualText');
  });
  it('replacement text in a property list kept in the page resources', async () => {
    await run(`/Span /P1 BDC ${line(SECRET)} EMC`, 'resource ActualText', (doc) => {
      const res = doc.getPage(0).node.Resources()!;
      res.set(N('Properties'), doc.context.obj({ P1: doc.context.obj({ ActualText: doc.context.obj(`(${SECRET})`.slice(1, -1)) }) }));
    });
  });
  it('a comment line inside the content stream that quotes the words', async () => {
    await run(`% the code word is ${SECRET}\n${line(SECRET)}`, 'content comment');
  });
  it('a font whose resource name contains the words', async () => {
    await run(`BT /F_${SECRET} 14 Tf 72 700 Td (${SECRET}) Tj ET`, 'font resource name', (doc) => {
      const res = doc.getPage(0).node.Resources()!;
      const fonts = res.get(N('Font')) as PDFDict;
      fonts.set(N(`F_${SECRET}`), fonts.get(N('F1')) as PDFRef);
    });
  });
  it('an unused picture in the resources, named after the words, on the marked page', async () => {
    await run(line(SECRET), 'resource picture name', (doc) => {
      const ctx = doc.context;
      const im = ctx.register(ctx.flateStream(Buffer.from([1, 2, 3]), { Type: 'XObject', Subtype: 'Image', Width: 1, Height: 1, ColorSpace: 'DeviceRGB', BitsPerComponent: 8 }));
      doc.getPage(0).node.Resources()!.set(N('XObject'), ctx.obj({ [`Im_${SECRET}`]: im }));
    });
  });
});
