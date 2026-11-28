import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { createNodePdfEngine } from '../../src/engine/node/node-engine';
import type { PdfDocumentSession } from '../../src/engine/pdf/engine';
import { PaperwrightError } from '../../src/shared/errors';
import {
  A4,
  LETTER,
  makeCropBoxPdf,
  makeImagePdf,
  makeMultiPagePdf,
  makeRotatedPdf,
  makeTextPdf,
} from '../support/fixtures';

const engine = createNodePdfEngine();
const opened: PdfDocumentSession[] = [];

async function open(bytes: Uint8Array): Promise<PdfDocumentSession> {
  const session = await engine.open(bytes);
  opened.push(session);
  return session;
}

after(async () => {
  await Promise.all(opened.map((s) => s.destroy()));
});

describe('loading text-only PDFs', () => {
  it('opens a one-page document and extracts exactly the text drawn', async () => {
    const session = await open(await makeTextPdf(['Hello Paperwright', 'Second line']));
    assert.equal(session.numPages, 1);
    assert.equal(await session.getText(1), 'Hello Paperwright\nSecond line');
  });

  it('preserves Unicode text from standard-font Latin-1 content', async () => {
    const session = await open(await makeTextPdf(['Café résumé naïve']));
    assert.equal(await session.getText(1), 'Café résumé naïve');
  });

  it('reads document metadata', async () => {
    const bytes = await makeTextPdf(['x']);
    const session = await open(bytes);
    const info = await session.getInfo();
    assert.equal(info.title, 'Text Fixture');
    assert.equal(info.author, 'Paperwright Tests');
    assert.equal(info.pageCount, 1);
    assert.equal(info.fileSizeBytes, bytes.length);
    assert.equal(info.pdfVersion, '1.7');
    assert.equal(info.encrypted, false);
    assert.equal(info.hasAcroForm, false);
    assert.equal(info.hasXfa, false);
    assert.deepEqual(info.firstPageSize, { width: LETTER.width, height: LETTER.height });
    assert.match(info.creationDate ?? '', /^\d{4}-\d{2}-\d{2}T/);
  });
});

describe('loading image-containing PDFs', () => {
  it('opens a document with an embedded image', async () => {
    const session = await open(await makeImagePdf());
    assert.equal(session.numPages, 1);
    const page = await session.getPage(1);
    const ops = await page.getOperatorList();
    assert.ok(ops.fnArray.length > 0);
    // The image-paint operators must be present in the page's content.
    const { OPS } = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const paintsImage = ops.fnArray.some(
      (fn) => fn === OPS.paintImageXObject || fn === OPS.paintInlineImageXObject,
    );
    assert.equal(paintsImage, true, 'expected an image paint operator in the page content');
  });
});

describe('loading multi-page documents', () => {
  it('reports the page count and per-page sizes', async () => {
    const session = await open(await makeMultiPagePdf(7));
    assert.equal(session.numPages, 7);
    const geometries = await session.getAllPageGeometries();
    assert.equal(geometries.length, 7);
    geometries.forEach((g, i) => {
      assert.equal(g.pageNumber, i + 1);
      const n = i + 1;
      const expected =
        n % 3 === 1 ? LETTER : n % 3 === 2 ? A4 : { width: 792, height: 612 };
      assert.ok(Math.abs(g.size.width - expected.width) < 0.01, `page ${n} width`);
      assert.ok(Math.abs(g.size.height - expected.height) < 0.01, `page ${n} height`);
    });
  });

  it('extracts the right text from every page', async () => {
    const session = await open(await makeMultiPagePdf(5));
    for (let n = 1; n <= 5; n++) {
      assert.equal(await session.getText(n), `Page ${n} of 5`);
    }
  });

  it('handles a larger document with bounded concurrency', async () => {
    const session = await open(await makeMultiPagePdf(60));
    const geometries = await session.getAllPageGeometries(4);
    assert.equal(geometries.length, 60);
    assert.equal(geometries[59]?.pageNumber, 60);
    assert.equal(await session.getText(60), 'Page 60 of 60');
  });
});

describe('page access validation', () => {
  it('rejects out-of-range and non-integer page numbers with invalid-page', async () => {
    const session = await open(await makeMultiPagePdf(3));
    for (const n of [0, -1, 4, 1.5, Number.NaN]) {
      await assert.rejects(
        session.getPage(n),
        (e: unknown) => e instanceof PaperwrightError && e.code === 'invalid-page',
        `page ${n}`,
      );
    }
  });
});

describe('rotation and crop box handling in loaded geometry', () => {
  it('reports the page /Rotate and swaps the displayed size accordingly', async () => {
    for (const rotate of [0, 90, 180, 270] as const) {
      const session = await open(await makeRotatedPdf(rotate));
      const g = await session.getPageGeometry(1);
      assert.equal(g.rotate, rotate);
      const swapped = rotate === 90 || rotate === 270;
      assert.equal(g.size.width, swapped ? LETTER.height : LETTER.width, `rotate ${rotate}`);
      assert.equal(g.size.height, swapped ? LETTER.width : LETTER.height, `rotate ${rotate}`);
    }
  });

  it('uses the CropBox, not the MediaBox, as the visible area', async () => {
    const session = await open(await makeCropBoxPdf());
    const g = await session.getPageGeometry(1);
    assert.deepEqual(g.view, [100, 100, 400, 500]);
    assert.equal(g.size.width, 300);
    assert.equal(g.size.height, 400);
  });
});
