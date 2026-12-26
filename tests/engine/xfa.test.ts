/** XFA forms: which kind a file holds, what a change does to an XFA copy, and that a form existing only as XFA is never touched. */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { applyOperation } from '../../src/engine/edit/operations';
import { listFormFields } from '../../src/engine/edit/forms';
import { xfaLevel } from '../../src/engine/edit/xfa';
import { assertValidPdf } from '../support/edit-assertions';
import { XFA_MARK, xfaForm } from '../support/xfa-fixtures';

const level = async (b: Uint8Array): Promise<string> => xfaLevel(await PDFDocument.load(b, { updateMetadata: false }));
const holds = (b: Uint8Array, text: string): boolean => Buffer.from(b).includes(text);

describe('XFA forms', () => {
  it('tells a copy beside ordinary fields from a form that exists only as XFA', async () => {
    assert.equal(await level(await xfaForm('copy')), 'copy');
    assert.equal(await level(await xfaForm('only')), 'only');
    assert.equal(await level(await xfaForm('needs-rendering')), 'only');
    const plain = await PDFDocument.create();
    plain.addPage();
    assert.equal(await level(await plain.save()), 'none');
  });

  it('filling in a field removes the copy that would still show the old value, and says so', async () => {
    const src = await xfaForm('copy');
    assert.ok(holds(src, XFA_MARK));
    const out = await applyOperation(src, { kind: 'fill-form', values: { name: 'New' } });
    assert.equal(await level(out.bytes), 'none');
    assert.equal(holds(out.bytes, XFA_MARK), false, 'nothing of the copy is left in the file');
    assert.equal(listFormFields(await PDFDocument.load(out.bytes)).find((f) => f.name === 'name')?.value, 'New');
    assert.ok(out.warnings.some((w) => w.code === 'xfa-removed'));
    await assertValidPdf(out.bytes, 1, 'xfa filled');
  });

  it('a page change removes the copy too; a change that no page shows keeps it', async () => {
    const src = await xfaForm('copy');
    assert.equal(await level((await applyOperation(src, { kind: 'rotate', pages: [0], degrees: 90 })).bytes), 'none');
    const kept = await applyOperation(src, { kind: 'attachment-add', name: 'a.txt', bytes: new TextEncoder().encode('a') });
    assert.equal(await level(kept.bytes), 'copy');
    assert.equal(kept.warnings.some((w) => w.code === 'xfa-removed'), false);
  });

  it('a form that exists only as XFA is kept by other changes and cannot be changed as a form', async () => {
    for (const kind of ['only', 'needs-rendering'] as const) {
      const src = await xfaForm(kind);
      for (const op of [{ kind: 'flatten-form' }, { kind: 'fill-form', values: { name: 'x' } }] as const) {
        await assert.rejects(applyOperation(src, op), /exists only as an XFA form/);
      }
      assert.equal(await level((await applyOperation(src, { kind: 'rotate', pages: [0], degrees: 90 })).bytes), 'only');
    }
  });
});
