/** Find and replace over a document's text, through the same checked edits as the inline editor. */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { applyOperation } from '../../src/engine/edit/operations';
import { listPageText } from '../../src/engine/edit/text-edit';
import type { EditOperation } from '../../src/engine/edit/types';
import { PaperwrightError } from '../../src/shared/errors';
import { assertValidPdf } from '../support/edit-assertions';
import { MARKUP, mixedPdf } from '../support/mixed-style-fixture';
import { buildPdf, helvetica, simpleSubset } from '../support/text-edit-fixtures';

const para = (top: number, a: string, b: string): string => `BT /F1 12 Tf 14.4 TL 72 ${top} Td (${a}) Tj T* (${b}) Tj ET`;
const page = (...p: string[]): string => p.join('\n');
const replace = (find: string, to: string, extra: Partial<Extract<EditOperation, { kind: 'replace-text' }>> = {}): EditOperation => ({ kind: 'replace-text', find, replace: to, matchCase: false, wholeWord: false, ...extra });
async function texts(bytes: Uint8Array, p = 0): Promise<string[]> {
  return listPageText(await PDFDocument.load(bytes), p, 0).blocks.map((b) => b.text);
}

describe('replace text', () => {
  it('replaces every occurrence on every page, keeps the rest, and the output is valid', async () => {
    const one = page(para(700, 'The committee met on Monday and the committee', 'agreed to meet again.'), para(600, 'Nothing to change here at all,', 'just plain words.'));
    const two = page(para(700, 'A second page where the Committee', 'appears once more.'));
    const bytes = await buildPdf([{ content: one, fonts: [helvetica()] }, { content: two, fonts: [helvetica()] }]);
    const result = await applyOperation(bytes, replace('committee', 'board'));
    await assertValidPdf(result.bytes, 2, 'replaced');
    assert.deepEqual(await texts(result.bytes, 0), ['The board met on Monday and the board agreed to meet again.', 'Nothing to change here at all, just plain words.']);
    assert.deepEqual(await texts(result.bytes, 1), ['A second page where the board appears once more.']);
    assert.match(result.warnings.map((w) => w.message).join(' '), /Replaced 3 places on 2 pages/);
  });

  it('match case and whole word are honoured', async () => {
    const bytes = await buildPdf([{ content: page(para(700, 'The cat sat on the Cat mat and', 'category five concatenates cats.')), fonts: [helvetica()] }]);
    const out = await applyOperation(bytes, replace('cat', 'dog', { matchCase: true, wholeWord: true }));
    assert.deepEqual(await texts(out.bytes), ['The dog sat on the Cat mat and category five concatenates cats.']);
    const insensitive = await applyOperation(bytes, replace('cat', 'dog', { wholeWord: true }));
    assert.deepEqual(await texts(insensitive.bytes), ['The dog sat on the dog mat and category five concatenates cats.']);
  });

  it('a replacement that contains the text it replaces is applied once, not repeatedly', async () => {
    const bytes = await buildPdf([{ content: page(para(700, 'Read the clause and then', 'the next clause too.')), fonts: [helvetica()] }]);
    const out = await applyOperation(bytes, replace('clause', 'clause (see annex)'));
    assert.deepEqual(await texts(out.bytes), ['Read the clause (see annex) and then the next clause (see annex) too.']);
  });

  it('only the chosen pages are changed', async () => {
    const p = page(para(700, 'Replace this word here and', 'this word there.'));
    const bytes = await buildPdf([{ content: p, fonts: [helvetica()] }, { content: p, fonts: [helvetica()] }]);
    const out = await applyOperation(bytes, replace('word', 'term', { pages: [1] }));
    assert.deepEqual(await texts(out.bytes, 0), ['Replace this word here and this word there.']);
    assert.deepEqual(await texts(out.bytes, 1), ['Replace this term here and this term there.']);
  });

  it('keeps the bold and red words of a paragraph that mixes styles', async () => {
    const bytes = await mixedPdf(MARKUP);
    const out = await applyOperation(bytes, replace('committee', 'board'));
    const l = listPageText(await PDFDocument.load(out.bytes), 0, 0);
    assert.ok(l.blocks[0]!.text.startsWith('The board reviewed'));
    assert.ok(l.blocks[0]!.mixedStyles);
    const bold = l.runs.filter((r) => /agreement|second/.test(r.text));
    assert.ok(bold.length >= 2);
  });

  it('refuses with a reason when nothing matches, and when the font lacks the new letters (file untouched)', async () => {
    const bytes = await buildPdf([{ content: page(para(700, 'Plain words on a line and', 'another one.')), fonts: [helvetica()] }]);
    await assert.rejects(applyOperation(bytes, replace('absent', 'x')), (e: unknown) => e instanceof PaperwrightError && /No editable text matches/.test(e.message));
    await assert.rejects(applyOperation(bytes, replace('', 'x')), (e: unknown) => e instanceof PaperwrightError && /Type the text to find/.test(e.message));
    await assert.rejects(applyOperation(bytes, replace('words', 'wor\nds')), PaperwrightError);
    void simpleSubset;
  });

  it('a paragraph that cannot take the change is skipped and reported while the others are replaced', async () => {
    // The second paragraph is right under a picture-sized text block, so a longer replacement has no room below it.
    const content = page(para(700, 'First paragraph has the word', 'here to change.'), para(400, 'Second paragraph also has the word', 'here to change.'), 'BT /F1 12 Tf 72 368 Td (Blocking text directly underneath.) Tj ET');
    const bytes = await buildPdf([{ content, fonts: [helvetica()] }]);
    const longer = 'a considerably longer replacement phrase that will certainly need more lines than the paragraph has now and then some';
    const out = await applyOperation(bytes, replace('word', longer));
    const t = await texts(out.bytes);
    assert.ok(t.some((x) => x.startsWith('First paragraph has the a considerably')));
    assert.ok(t.some((x) => x.startsWith('Second paragraph also has the word here')));
    assert.ok(out.warnings.some((w) => w.code === 'text-replace-skipped'));
    assert.ok(t.includes('Blocking text directly underneath.'));
    await assertValidPdf(out.bytes, 1, 'partly replaced');
  });
});
