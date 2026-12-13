/**
 * Found on Windows with qpdf 12.4.2 (2026-12-13): extracting 5 pages of a 977-page book kept object numbers up to 8985 for a
 * 4.9 KB file. qpdf 12 reports that as a damaged file ("impossibly large id", "xref not found") and reconstructs it. The edited
 * document's objects are now numbered 1..n again when the numbering is sparse. These checks do not depend on the qpdf version.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { applyOperation } from '../../src/engine/edit/operations';
import { makeFeatureDoc } from '../support/edit-fixtures';
import { assertValidPdf } from '../support/edit-assertions';

async function numbering(bytes: Uint8Array): Promise<{ count: number; largest: number }> {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  const refs = doc.context.enumerateIndirectObjects().map(([ref]) => ref.objectNumber);
  return { count: refs.length, largest: Math.max(...refs) };
}

describe('object numbers after removing most of a document', () => {
  it('extracting 2 of 200 pages numbers the objects 1..n, and the file is valid', async () => {
    const source = await makeFeatureDoc({ pages: 200, links: true, outlines: true, labels: true, forms: true });
    const before = await numbering(source);
    assert.ok(before.largest > 400, `the source has many objects (${before.largest})`);
    const r = await applyOperation(source, { kind: 'extract', pages: [5, 6] });
    const after = await numbering(r.bytes);
    // pdf-lib adds the cross-reference and object streams on save; nothing else may leave gaps.
    assert.ok(after.largest <= after.count + 4, `objects numbered densely: largest ${after.largest} for ${after.count} objects`);
    const ins = await assertValidPdf(r.bytes, 2, 'extract of 2 pages');
    assert.deepEqual(ins.fieldNames.filter((f) => f.startsWith('field-')), ['field-6', 'field-7']);
  });

  it('an edit that removes nothing keeps the numbering it had', async () => {
    const source = await makeFeatureDoc({ pages: 3 });
    const r = await applyOperation(source, { kind: 'rotate', pages: [1], degrees: 90 });
    const a = await numbering(source);
    const b = await numbering(r.bytes);
    assert.ok(b.largest <= a.largest + 8, `${b.largest} vs ${a.largest}`);
  });
});
