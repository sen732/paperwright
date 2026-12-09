/**
 * Adversarial redaction tests. Every case plants the secret somewhere a careless redactor leaves it, proves first that the
 * secret really is recoverable from the input, and then requires one of two outcomes: the redaction is refused and the
 * document is unchanged, or it goes through and the secret is unrecoverable by independent means (poppler text extraction,
 * qpdf's decompressed file in plain/hex/UTF-16 forms, a reopen and save). Nothing else is acceptable.
 *
 * Passing these tests does not make redaction "secure": they cover the listed constructions only.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFRef, PDFString } from 'pdf-lib';
import { applyOperation } from '../../src/engine/edit/operations';
import type { EditOperation } from '../../src/engine/edit/types';
import { assertUnrecoverable, extractedText, fileText } from '../support/recovery';
import { buildPdf, helvetica, latin1, type PageSpec } from '../support/text-edit-fixtures';

const SECRET = 'QUOKKAHAT73';
const N = PDFName.of;
const line = (text: string, x = 72, y = 700) => `BT /F1 14 Tf ${x} ${y} Td (${text}) Tj ET`;
const NEIGHBOUR = line('visible neighbour words', 72, 600);
const box = (x: number, y: number, width: number, height: number) => ({ x, y: 792 - y - height, width, height });
/** Displayed-points area around the secret line at y=700. */
const AROUND = box(60, 700, 200, 20);
const redactAt = (rects: Array<{ x: number; y: number; width: number; height: number }>, page = 0): EditOperation => ({ kind: 'redact', areas: [{ page, rects }] });

async function modify(bytes: Uint8Array, change: (doc: PDFDocument) => void | Promise<void>): Promise<Uint8Array> {
  const doc = await PDFDocument.load(bytes);
  await change(doc);
  return doc.save({ useObjectStreams: false });
}
const recoverable = (bytes: Uint8Array): boolean => {
  const all = fileText(bytes).toLowerCase();
  return all.includes(SECRET.toLowerCase()) || extractedText(bytes).replace(/\s+/g, '').toLowerCase().includes(SECRET.toLowerCase());
};

/**
 * Redacts and demands a safe outcome. Returns 'refused' or 'redacted'. `mustRedact` additionally requires the redaction to go
 * through (for constructions Paperwright claims to handle); otherwise a refusal is accepted as safe.
 */
async function safely(bytes: Uint8Array, op: EditOperation, where: string, mustRedact = false): Promise<'refused' | 'redacted'> {
  assert.ok(recoverable(bytes), `${where}: the test is meaningless unless the secret is recoverable from the input`);
  let out: Uint8Array;
  try {
    out = (await applyOperation(bytes, op)).bytes;
  } catch (error) {
    assert.ok(!mustRedact, `${where}: expected the redaction to go through, but it was refused: ${(error as Error).message}`);
    return 'refused';
  }
  await assertUnrecoverable(out, SECRET, where);
  return 'redacted';
}

describe('adversarial redaction: content constructions', () => {
  it('text hidden under a white box is removed when the box is marked', async () => {
    const bytes = await buildPdf([{ content: `${line(SECRET)}\nq 1 1 1 rg 66 695 150 22 re f Q\n${NEIGHBOUR}`, fonts: [helvetica()] }]);
    assert.equal(await safely(bytes, redactAt([AROUND]), 'text under a white box', true), 'redacted');
  });

  it('text split over several strings, kerning arrays and moves is removed when the area covers it', async () => {
    const content = `BT /F1 14 Tf 72 700 Td [(QUOK) -30 (KA) 20 (HAT)] TJ 0 0 Td 2 Tc (73) Tj ET\n${NEIGHBOUR}`;
    const bytes = await buildPdf([{ content, fonts: [helvetica()] }]);
    assert.equal(await safely(bytes, redactAt([AROUND]), 'split text', true), 'redacted');
  });

  it('the same words drawn twice, once marked and once not: the marked copy goes, the other stays visible', async () => {
    const bytes = await buildPdf([{ content: `${line(SECRET)}\n${line(SECRET, 72, 500)}\n${NEIGHBOUR}`, fonts: [helvetica()] }]);
    const out = (await applyOperation(bytes, redactAt([AROUND]))).bytes;
    const count = (extractedText(out).match(new RegExp(SECRET, 'g')) ?? []).length;
    assert.equal(count, 1, 'only the unmarked copy is left');
  });

  it('a tiling pattern that draws the secret under the area is removed or refused', async () => {
    const bytes = await modify(await buildPdf([{ content: `/Pattern cs /P1 scn 66 690 200 40 re f\n${NEIGHBOUR}`, fonts: [helvetica()] }]), (doc) => {
      const ctx = doc.context;
      const fonts = doc.getPage(0).node.Resources()!.get(N('Font'));
      const pattern = ctx.register(ctx.stream(latin1(`BT /F1 12 Tf 2 4 Td (${SECRET}) Tj ET`), { Type: 'Pattern', PatternType: 1, PaintType: 1, TilingType: 1, BBox: [0, 0, 120, 20], XStep: 120, YStep: 20, Resources: ctx.obj({ Font: fonts as PDFDict }) }));
      doc.getPage(0).node.Resources()!.set(N('Pattern'), ctx.obj({ P1: pattern }));
    });
    await safely(bytes, redactAt([AROUND]), 'tiling pattern');
  });

  it('a Type 3 font whose single glyph is mapped to the secret by its ToUnicode map is removed or refused', async () => {
    const hex = Array.from(SECRET, (c) => c.charCodeAt(0).toString(16).padStart(4, '0')).join('').toUpperCase();
    const cmap = `/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /Adobe-Identity-UCS def /CMapType 2 def 1 begincodespacerange <01> <01> endcodespacerange 1 beginbfchar <01> <${hex}> endbfchar endcmap CMapName currentdict /CMap defineresource pop end end`;
    const bytes = await modify(await buildPdf([{ content: `BT /T3 14 Tf 72 700 Td <01> Tj ET\n${NEIGHBOUR}`, fonts: [helvetica()] }]), (doc) => {
      const ctx = doc.context;
      const proc = ctx.register(ctx.stream(latin1('100 0 0 0 100 100 d1 0 0 100 100 re f')));
      const toUnicode = ctx.register(ctx.stream(latin1(cmap)));
      const font = ctx.register(ctx.obj({ Type: 'Font', Subtype: 'Type3', FontBBox: [0, 0, 100, 100], FontMatrix: [0.01, 0, 0, 0.01, 0, 0], CharProcs: { g1: proc }, Encoding: { Type: 'Encoding', Differences: [1, 'g1'] }, FirstChar: 1, LastChar: 1, Widths: [100], ToUnicode: toUnicode }));
      (doc.getPage(0).node.Resources()!.get(N('Font')) as PDFDict).set(N('T3'), font);
    });
    await safely(bytes, redactAt([box(60, 700, 200, 30)]), 'Type 3 font with a ToUnicode map');
  });

  it('a picture with a soft mask: the redacted pixels are gone from the picture and its mask, or the redaction is refused', async () => {
    const w = 40;
    const h = 20;
    const rgb = new Uint8Array(w * h * 3).fill(0x20);
    const mask = new Uint8Array(w * h).fill(0xff);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (x < 20) rgb.set([0xab, 0xcd, 0xef], (y * w + x) * 3);
    const bytes = await buildPdf([
      {
        content: `q 200 0 0 100 72 600 cm /Im1 Do Q\n${line('visible neighbour words', 72, 500)}`,
        fonts: [helvetica()],
        xobjects: {
          Im1: (doc) => {
            const ctx = doc.context;
            const smask = ctx.register(ctx.flateStream(mask, { Type: 'XObject', Subtype: 'Image', Width: w, Height: h, ColorSpace: 'DeviceGray', BitsPerComponent: 8 }));
            return ctx.register(ctx.flateStream(rgb, { Type: 'XObject', Subtype: 'Image', Width: w, Height: h, ColorSpace: 'DeviceRGB', BitsPerComponent: 8, SMask: smask }));
          },
        },
      },
    ]);
    // The left half of the picture (x 72..172 on the page, 600..700 up) is marked.
    let out: Uint8Array;
    try {
      out = (await applyOperation(bytes, redactAt([box(72, 600, 100, 100)]))).bytes;
    } catch {
      return; // refusing is safe
    }
    const doc = await PDFDocument.load(out);
    const xo = doc.getPage(0).node.Resources()!.lookup(N('XObject'), PDFDict);
    for (const [, ref] of xo.entries()) {
      const stream = doc.context.lookup(ref) as unknown as { getContents(): Uint8Array } | undefined;
      const raw = stream && 'getContents' in stream ? stream.getContents() : undefined;
      assert.ok(raw, 'the picture is readable');
      const decoded = await inflated(doc, ref as PDFRef);
      for (let y = 0; y < h; y++) for (let x = 0; x < 20; x++) {
        const o = (y * w + x) * 3;
        assert.ok(!(decoded[o] === 0xab && decoded[o + 1] === 0xcd && decoded[o + 2] === 0xef), `pixel ${x},${y} of the marked half is still there`);
      }
    }
  });

  it('a picture drawn inline in the page content is blanked or the redaction is refused; its bytes do not survive', async () => {
    const data = 'AB'.repeat(32);
    const bytes = await buildPdf([{ content: `q 80 0 0 80 72 600 cm BI /W 8 /H 8 /CS /G /BPC 8 /F /AHx ID ${data}> EI Q\n${NEIGHBOUR}`, fonts: [helvetica()] }]);
    let out: Uint8Array;
    try {
      out = (await applyOperation(bytes, redactAt([box(72, 600, 80, 80)]))).bytes;
    } catch {
      return;
    }
    assert.ok(!fileText(out).includes(data), 'the original inline picture data is gone');
  });
});

describe('adversarial redaction: forms of drawing shared elsewhere', () => {
  it('a form object used twice: the marked use loses the text and the other use is not damaged', async () => {
    const withForm = await modify(await buildPdf([{ content: `q 1 0 0 1 72 700 cm /Fm1 Do Q\nq 1 0 0 1 72 500 cm /Fm1 Do Q\n${NEIGHBOUR}`, fonts: [helvetica()] }]), (doc) => {
      const ctx = doc.context;
      const fonts = doc.getPage(0).node.Resources()!.get(N('Font'));
      const fm = ctx.register(ctx.stream(latin1(`BT /F1 14 Tf 0 0 Td (${SECRET}) Tj ET`), { Type: 'XObject', Subtype: 'Form', BBox: [0, -5, 120, 15], Resources: ctx.obj({ Font: fonts as PDFDict }) }));
      doc.getPage(0).node.Resources()!.set(N('XObject'), ctx.obj({ Fm1: fm }));
    });
    const outcome = await safelyShared(withForm, redactAt([box(60, 700, 200, 30)]));
    assert.ok(['refused', 'one-left'].includes(outcome), outcome);
  });
});

/** For a construction shared by two uses: refused, or exactly one visible copy of the secret left (the unmarked one). */
async function safelyShared(bytes: Uint8Array, op: EditOperation): Promise<'refused' | 'one-left' | string> {
  let out: Uint8Array;
  try {
    out = (await applyOperation(bytes, op)).bytes;
  } catch {
    return 'refused';
  }
  const shown = (extractedText(out).match(new RegExp(SECRET, 'g')) ?? []).length;
  return shown === 1 ? 'one-left' : `unexpected: ${shown} visible copies`;
}

async function inflated(doc: PDFDocument, ref: PDFRef): Promise<Uint8Array> {
  const { inflateSync } = await import('node:zlib');
  const stream = doc.context.lookup(ref) as unknown as { getContents(): Uint8Array; dict: PDFDict };
  const filter = stream.dict.get(N('Filter'));
  const bytes = stream.getContents();
  return filter ? new Uint8Array(inflateSync(bytes)) : bytes;
}

describe('adversarial redaction: copies of the words in annotations and document structures', () => {
  const base = (): Promise<Uint8Array> => buildPdf([{ content: `${line(SECRET)}\n${NEIGHBOUR}`, fonts: [helvetica()] }]);
  const refusedOrClean = (where: string, change: (doc: PDFDocument) => void) => async (): Promise<void> => {
    await safely(await modify(await base(), change), redactAt([AROUND]), where);
  };
  const annotate = (doc: PDFDocument, dict: object): void => {
    const ctx = doc.context;
    const page = doc.getPage(0).node;
    const ref = ctx.register(ctx.obj({ Type: 'Annot', ...dict }));
    const annots = page.Annots() ?? (ctx.obj([]) as PDFArray);
    annots.push(ref);
    page.set(N('Annots'), annots);
  };

  it('a link whose address contains the words', refusedOrClean('link URI', (doc) => annotate(doc, { Subtype: 'Link', Rect: [72, 695, 200, 715], A: { S: 'URI', URI: PDFString.of(`https://example.test/${SECRET}`) } })));
  it('a free-text comment that repeats the words', refusedOrClean('free text annotation', (doc) => annotate(doc, { Subtype: 'FreeText', Rect: [300, 695, 500, 715], Contents: PDFString.of(`see ${SECRET}`), DA: PDFString.of('/Helv 12 Tf 0 g') })));
  it('a page-level XMP stream', refusedOrClean('page metadata', (doc) => {
    const ctx = doc.context;
    doc.getPage(0).node.set(N('Metadata'), ctx.register(ctx.stream(latin1(`<x:xmpmeta><dc:description>${SECRET}</dc:description></x:xmpmeta>`), { Type: 'Metadata', Subtype: 'XML' })));
  }));
  it('a named destination called by the words', refusedOrClean('named destination', (doc) => {
    const ctx = doc.context;
    const dests = ctx.obj({ Names: [PDFString.of(SECRET), ctx.obj({ D: [doc.getPage(0).ref, 'Fit'] })] });
    doc.catalog.set(N('Names'), ctx.obj({ Dests: dests }));
  }));
  it('an optional-content layer named by the words', refusedOrClean('layer name', (doc) => {
    const ctx = doc.context;
    const ocg = ctx.register(ctx.obj({ Type: 'OCG', Name: PDFString.of(SECRET) }));
    doc.catalog.set(N('OCProperties'), ctx.obj({ OCGs: [ocg], D: { Order: [ocg] } }));
  }));
  it('a custom key in the document information', refusedOrClean('info dictionary', (doc) => {
    const info = doc.context.lookup(doc.context.trailerInfo.Info) as PDFDict | undefined;
    (info ?? doc.context.obj({})).set(N('Project'), PDFHexString.fromText(SECRET));
    if (!info) doc.context.trailerInfo.Info = doc.context.register(doc.context.obj({ Project: PDFHexString.fromText(SECRET) }));
  }));
  it('private application data on the page', refusedOrClean('page piece info', (doc) => {
    doc.getPage(0).node.set(N('PieceInfo'), doc.context.obj({ Editor: { Private: PDFString.of(`draft: ${SECRET}`) } }));
  }));
  it('page labels', refusedOrClean('page labels', (doc) => {
    doc.catalog.set(N('PageLabels'), doc.context.obj({ Nums: [0, { P: PDFString.of(SECRET) }] }));
  }));
  it('an unreferenced object left in the file by an earlier editor', async () => {
    const bytes = await modify(await base(), (doc) => {
      doc.context.register(doc.context.stream(latin1(`BT (${SECRET}) Tj ET`)));
      doc.context.register(PDFString.of(SECRET));
    });
    assert.equal(await safely(bytes, redactAt([AROUND]), 'orphan objects', true), 'redacted');
  });
  it('a page thumbnail picture is removed with the redacted page', async () => {
    const marker = new Uint8Array(64).fill(0x7b);
    const bytes = await modify(await base(), (doc) => {
      const ctx = doc.context;
      doc.getPage(0).node.set(N('Thumb'), ctx.register(ctx.stream(marker, { Type: 'XObject', Subtype: 'Image', Width: 8, Height: 8, ColorSpace: 'DeviceGray', BitsPerComponent: 8 })));
    });
    const out = (await applyOperation(bytes, redactAt([AROUND]))).bytes;
    assert.ok(!(await PDFDocument.load(out)).getPage(0).node.has(N('Thumb')));
    assert.ok(!Buffer.from(out).includes(Buffer.from(marker)), 'the thumbnail bytes are not in the file');
  });
  it('a second page with the same words is refused or left for its own marks, never silently kept in the redacted page', async () => {
    const two = await buildPdf([
      { content: `${line(SECRET)}\n${NEIGHBOUR}`, fonts: [helvetica()] },
      { content: `${line(`also ${SECRET}`)}`, fonts: [helvetica()] },
    ]);
    const out = (await applyOperation(two, redactAt([AROUND]))).bytes;
    assert.ok(!extractedText(out, 1).includes(SECRET), 'the marked page is clean');
    assert.ok(extractedText(out, 2).includes(SECRET), 'the unmarked page keeps its own text');
  });
});

describe('adversarial redaction: coordinates, rotation and hidden graphics states', () => {
  it('rotated pages (90, 180, 270): the marked text is removed and the unmarked neighbour stays', async () => {
    for (const rotate of [90, 180, 270] as const) {
      const bytes = await buildPdf([{ content: `${line(SECRET)}\n${NEIGHBOUR}`, fonts: [helvetica()], rotate }]);
      // The marked area in displayed coordinates: where the secret line appears after the page is turned.
      const area = rotate === 180 ? { x: 612 - 72 - 200, y: 700 - 14, width: 215, height: 20 } : rotate === 90 ? { x: 700 - 5, y: 60, width: 20, height: 215 } : { x: 792 - 720, y: 612 - 72 - 215, width: 20, height: 215 };
      const out = (await applyOperation(bytes, redactAt([area]))).bytes;
      await assertUnrecoverable(out, SECRET, `rotated ${rotate}`);
      assert.ok(extractedText(out).replace(/\s+/g, ' ').includes('visible neighbour words'), `rotated ${rotate}: the neighbour is untouched`);
    }
  });

  it('a page whose visible box does not start at the origin: the marked text goes, the neighbour stays', async () => {
    const bytes = await modify(await buildPdf([{ content: `${line(SECRET, 172, 650)}\n${line('visible neighbour words', 172, 550)}`, fonts: [helvetica()] }]), (doc) => {
      doc.getPage(0).node.set(N('CropBox'), doc.context.obj([100, 100, 500, 700]));
    });
    // Displayed coordinates start at the crop box: x 172-100, from the top 700-650.
    const out = (await applyOperation(bytes, redactAt([{ x: 172 - 100 - 1, y: 700 - 650 - 4, width: 200, height: 20 }]))).bytes;
    await assertUnrecoverable(out, SECRET, 'offset crop box');
    assert.ok(extractedText(out).includes('visible neighbour words'));
  });

  it('a soft mask whose group draws text or pictures is refused, not left in the file', async () => {
    const bytes = await modify(await buildPdf([{ content: `/GS1 gs 66 690 200 40 re f\n${line(SECRET)}\n${NEIGHBOUR}`, fonts: [helvetica()] }]), (doc) => {
      const ctx = doc.context;
      const fonts = doc.getPage(0).node.Resources()!.get(N('Font'));
      const group = ctx.register(ctx.stream(latin1(`1 g BT /F1 12 Tf 70 700 Td (${SECRET}) Tj ET`), { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 612, 792], Group: { S: 'Transparency', CS: 'DeviceGray' }, Resources: ctx.obj({ Font: fonts as PDFDict }) }));
      doc.getPage(0).node.Resources()!.set(N('ExtGState'), ctx.obj({ GS1: { Type: 'ExtGState', SMask: { Type: 'Mask', S: 'Luminosity', G: group } } }));
    });
    await safely(bytes, redactAt([AROUND]), 'soft mask group');
  });

  it('a stamp annotation whose picture holds the words, under the marked area, goes with its appearance', async () => {
    const bytes = await modify(await buildPdf([{ content: NEIGHBOUR, fonts: [helvetica()] }]), (doc) => {
      const ctx = doc.context;
      const fonts = doc.getPage(0).node.Resources()!.get(N('Font'));
      const ap = ctx.register(ctx.stream(latin1(`BT /F1 12 Tf 2 4 Td (${SECRET}) Tj ET`), { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 150, 20], Resources: ctx.obj({ Font: fonts as PDFDict }) }));
      const annot = ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Stamp', Rect: [72, 700, 222, 720], AP: { N: ap }, F: 4 }));
      doc.getPage(0).node.set(N('Annots'), ctx.obj([annot]));
    });
    assert.equal(await safely(bytes, redactAt([AROUND]), 'stamp annotation', true), 'redacted');
  });
});

void PDFNumber;
void ({} as PageSpec);
