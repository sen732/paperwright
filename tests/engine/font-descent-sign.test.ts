/**
 * Found on Windows (2026-12-13): Chrome and Edge print to PDF through Skia, which writes the font descriptor's /Descent as a
 * positive number (for example 216.3 for Times New Roman). Read as signed, the text boxes came out as ascent minus descent:
 * 8.1 pt tall for 12 pt text, so edit boxes and the editor's measured size were far too small for the letters. The descent is
 * always below the baseline, so its sign is ignored.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PDFDocument, PDFName, StandardFonts } from 'pdf-lib';
import { listPageText } from '../../src/engine/edit/text-edit';

async function withDescent(descent: number): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.TimesRoman);
  const page = doc.addPage([612, 792]);
  page.drawText('Descenders: gjpqy sit below the baseline.', { x: 72, y: 700, size: 12, font });
  await doc.flush();
  // A descriptor as Skia writes it, with the descent's sign chosen by the test.
  const descriptor = doc.context.obj({ Type: 'FontDescriptor', FontName: 'Times-Roman', Flags: 34, FontBBox: [-168, -218, 1000, 898], ItalicAngle: 0, Ascent: 891, Descent: descent, CapHeight: 662, StemV: 80 });
  const dict = doc.context.lookup(font.ref) as import('pdf-lib').PDFDict;
  dict.set(PDFName.of('FontDescriptor'), doc.context.register(descriptor));
  return doc.save({ useObjectStreams: false });
}

describe('font descriptor /Descent written as a positive number (Skia, Chrome/Edge print to PDF on Windows)', () => {
  it('gives the same text box as the usual negative descent', async () => {
    const negative = listPageText(await PDFDocument.load(await withDescent(-216)), 0, 0).runs[0]!;
    const positive = listPageText(await PDFDocument.load(await withDescent(216)), 0, 0).runs[0]!;
    assert.ok(Math.abs(negative.rect.height - positive.rect.height) < 1e-6, `${positive.rect.height} vs ${negative.rect.height}`);
    assert.ok(Math.abs(negative.rect.y - positive.rect.y) < 1e-6);
    // Ascent plus descent: (0.891 + 0.216) x 12 pt.
    assert.ok(Math.abs(positive.rect.height - 1.107 * 12) < 0.05, `box height ${positive.rect.height} for 12 pt text`);
  });
});
