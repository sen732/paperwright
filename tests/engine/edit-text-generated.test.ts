/**
 * Text that Paperwright's own Watermark / Header & footer / Page numbers tools added, and watermark-like text from other
 * tools (rotated, translucent), must not be editable inline: the edit could not keep its rotation, opacity, colour or
 * fitted placement (found on Windows: a diagonal translucent watermark became huge horizontal text).
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { applyOperation } from '../../src/engine/edit/operations';
import { listPageText } from '../../src/engine/edit/text-edit';
import type { EditOperation, StampSpec } from '../../src/engine/edit/types';
import { PaperwrightError } from '../../src/shared/errors';
import { assertValidPdf } from '../support/edit-assertions';
import { buildPdf, helvetica } from '../support/text-edit-fixtures';

const BODY = 'BT /F1 14 Tf 72 700 Td (Body text) Tj ET';
const spec = (over: Partial<StampSpec>): StampSpec => ({
  text: 'CONFIDENTIAL', font: 'Helvetica', bold: false, italic: false, size: 90, color: { r: 1, g: 0, b: 0 }, opacity: 0.3, rotation: 45,
  anchor: 'center', marginX: 36, marginY: 36, layer: 'over', pageNumberStart: 1, batesDigits: 6, batesStart: 1, batesPrefix: '', batesSuffix: '', date: '2026-12-06', ...over,
} as StampSpec);
const stamp = (specs: StampSpec[]): EditOperation => ({ kind: 'stamp', pages: [0], specs });
const edit = (run: string, expected: string, text: string): EditOperation => ({ kind: 'edit-text', page: 0, run, expected, text });

async function runs(bytes: Uint8Array) {
  return listPageText(await PDFDocument.load(bytes), 0, 0).runs;
}
async function refused(bytes: Uint8Array, text: string, match: RegExp): Promise<void> {
  const run = (await runs(bytes)).find((r) => r.text === text)!;
  assert.ok(run, `run “${text}” exists`);
  assert.equal(run.editable, false, `“${text}” is listed as not editable`);
  assert.match(run.reason ?? '', match);
  await assert.rejects(applyOperation(bytes, edit(run.id, text, `${text}!`)), (e: unknown) => e instanceof PaperwrightError && e.code === 'edit-invalid-selection' && match.test(e.message));
}

describe('inline text editing refuses generated and watermark-like text', () => {
  it('body text next to a watermark still edits; the watermark is refused and the document is unchanged', async () => {
    const base = await buildPdf([{ content: BODY, fonts: [helvetica()] }]);
    const marked = (await applyOperation(base, stamp([spec({})]))).bytes;
    await refused(marked, 'CONFIDENTIAL', /watermark or stamp.*Watermark \/ Header & footer \/ Page numbers tools/);
    const body = (await runs(marked)).find((r) => r.text === 'Body text')!;
    assert.equal(body.editable, true);
    const out = await applyOperation(marked, edit(body.id, 'Body text', 'Body copy'));
    await assertValidPdf(out.bytes, 1, 'body edited beside watermark');
    // The watermark's own stream is identical after the body edit.
    const after = (await runs(out.bytes)).find((r) => r.text === 'CONFIDENTIAL')!;
    assert.equal(after.editable, false);
    assert.deepEqual(after.rect, (await runs(marked)).find((r) => r.text === 'CONFIDENTIAL')!.rect);
  });

  it('header, footer, page-number and Bates text added by the tools is refused too, under or over the page', async () => {
    const base = await buildPdf([{ content: BODY, fonts: [helvetica()] }]);
    const out = (await applyOperation(base, stamp([
      spec({ text: 'Page {page} of {pages}', anchor: 'bottom-center', rotation: 0, opacity: 1, size: 10, color: { r: 0, g: 0, b: 0 } }),
      spec({ text: 'Quarterly report', anchor: 'top-left', rotation: 0, opacity: 1, size: 10, color: { r: 0, g: 0, b: 0 }, layer: 'under' }),
      spec({ text: 'ACME-{bates}', anchor: 'bottom-right', rotation: 0, opacity: 1, size: 9, color: { r: 0, g: 0, b: 0 } }),
    ]))).bytes;
    await refused(out, 'Page 1 of 1', /watermark or stamp/);
    await refused(out, 'Quarterly report', /watermark or stamp/);
    await refused(out, 'ACME-000001', /watermark or stamp/);
  });

  it('refusal changes no byte of the file', async () => {
    const base = await buildPdf([{ content: BODY, fonts: [helvetica()] }]);
    const marked = (await applyOperation(base, stamp([spec({})]))).bytes;
    const run = (await runs(marked)).find((r) => r.text === 'CONFIDENTIAL')!;
    const copy = Uint8Array.from(marked);
    await assert.rejects(applyOperation(marked, edit(run.id, 'CONFIDENTIAL', 'SECRET')));
    assert.deepEqual(marked, copy);
  });

  it('rotated or translucent text from other tools is refused even without Paperwright’s font names', async () => {
    const rotated = await buildPdf([{ content: `${BODY} q 0.7071 0.7071 -0.7071 0.7071 300 300 cm BT /F1 40 Tf 0 0 Td (Slanted) Tj ET Q`, fonts: [helvetica()] }]);
    await refused(rotated, 'Slanted', /rotated, skewed or mirrored/);
    const flipped = await buildPdf([{ content: `${BODY} BT /F1 20 Tf -1 0 0 1 400 300 Tm (Mirrored) Tj ET`, fonts: [helvetica()] }]);
    await refused(flipped, 'Mirrored', /rotated, skewed or mirrored/);

    const doc = await PDFDocument.create();
    const page = doc.addPage();
    const ctx = doc.context;
    const font = ctx.register(ctx.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica', Encoding: 'WinAnsiEncoding' }));
    const gs = ctx.obj({ Type: 'ExtGState', ca: 0.3, CA: 0.3 });
    page.node.set((await import('pdf-lib')).PDFName.of('Resources'), ctx.obj({ Font: { F1: font }, ExtGState: { G1: gs } }));
    page.node.set((await import('pdf-lib')).PDFName.of('Contents'), ctx.register(ctx.flateStream(Uint8Array.from(`${BODY} q /G1 gs BT /F1 30 Tf 100 400 Td (Ghost) Tj ET Q BT /F1 14 Tf 72 600 Td (Solid) Tj ET`, (c) => c.charCodeAt(0)))));
    const translucent = await doc.save({ useObjectStreams: false });
    await refused(translucent, 'Ghost', /translucent, masked or blended/);
    const solid = (await runs(translucent)).find((r) => r.text === 'Solid')!;
    assert.equal(solid.editable, true, 'opacity does not leak past Q');
  });
});
