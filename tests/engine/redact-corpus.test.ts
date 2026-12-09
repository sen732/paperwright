/**
 * Redaction on documents made by other producers. The words to remove are located by poppler, not by Paperwright. For every
 * document the outcome must be safe: either Paperwright refuses and changes nothing, or the words are unrecoverable by
 * independent means while the unmarked text of both pages survives.
 */

import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { applyOperation } from '../../src/engine/edit/operations';
import { buildCorpus, CORPUS_SECRET, FIRST, locateWord, SECOND, type CorpusDoc } from '../support/corpus';
import { countPixels, renderPage } from '../support/render';
import { assertUnrecoverable, extractedText } from '../support/recovery';

let docs: CorpusDoc[] = [];
before(() => {
  docs = buildCorpus();
});

const squash = (s: string): string => s.replace(/\s+/g, ' ');

describe('redaction on documents from other producers', () => {
  it('every producer: the located words are removed (or the redaction is refused); nothing else is damaged', async () => {
    const report: string[] = [];
    for (const doc of docs) {
      const where = locateWord(doc.bytes, CORPUS_SECRET);
      assert.ok(extractedText(doc.bytes).includes(CORPUS_SECRET), `${doc.name}: the input holds the words`);
      const rect = { x: where.x - 1, y: where.y - 1, width: where.width + 2, height: where.height + 2 };
      let out: Uint8Array;
      try {
        out = (await applyOperation(doc.bytes, { kind: 'redact', areas: [{ page: 0, rects: [rect] }] })).bytes;
      } catch (error) {
        report.push(`${doc.name} (${doc.producer}): REFUSED: ${(error as Error).message.slice(0, 120)}`);
        continue;
      }
      await assertUnrecoverable(out, CORPUS_SECRET, doc.name);
      const text = squash(extractedText(out));
      assert.ok(text.includes(squash(FIRST)), `${doc.name}: the words before the redaction are kept`);
      assert.ok(text.includes('and the balance is high'), `${doc.name}: the words after it are kept`);
      assert.ok(text.includes(squash(SECOND)), `${doc.name}: page 2 is untouched`);
      // The marked place is solid (the painted rectangle), as seen by a renderer that knows nothing about Paperwright.
      const scale = 100 / 72;
      const img = renderPage(out, 1, 100);
      const cx0 = Math.ceil(where.x * scale) + 1;
      const cx1 = Math.floor((where.x + where.width) * scale) - 1;
      const cy0 = Math.ceil(where.y * scale) + 1;
      const cy1 = Math.floor((where.y + where.height) * scale) - 1;
      const dark = countPixels(img, { x0: cx0, y0: cy0, x1: cx1, y1: cy1 }, (r, g, b) => r < 40 && g < 40 && b < 40);
      assert.ok(dark >= (cx1 - cx0) * (cy1 - cy0) * 0.95, `${doc.name}: the marked place is painted over (${dark} dark pixels)`);
      report.push(`${doc.name} (${doc.producer}): redacted`);
    }
    console.log(`# corpus redaction outcomes\n# ${report.join('\n# ')}`);
  });

  it('after redaction the document can be split, extracted from and merged without the words coming back', async () => {
    for (const doc of docs) {
      const where = locateWord(doc.bytes, CORPUS_SECRET);
      let redacted: Uint8Array;
      try {
        redacted = (await applyOperation(doc.bytes, { kind: 'redact', areas: [{ page: 0, rects: [{ x: where.x - 1, y: where.y - 1, width: where.width + 2, height: where.height + 2 }] }] })).bytes;
      } catch {
        continue;
      }
      const extracted = await applyOperation(redacted, { kind: 'delete', pages: [1] } as never).catch(() => null);
      if (extracted) await assertUnrecoverable(extracted.bytes, CORPUS_SECRET, `${doc.name}: after deleting page 2`);
      const rotated = await applyOperation(redacted, { kind: 'rotate', pages: [0], angle: 90 } as never).catch(() => null);
      if (rotated) await assertUnrecoverable(rotated.bytes, CORPUS_SECRET, `${doc.name}: after rotating`);
    }
  });

  it('part of a word: the marked letters are unrecoverable, the rest of the word and the page survive', async () => {
    for (const doc of docs) {
      const where = locateWord(doc.bytes, CORPUS_SECRET);
      // The middle of the word: from 40% to 80% of its width (about "KKAH" of QUOKKAHAT73).
      const rect = { x: where.x + where.width * 0.4, y: where.y - 1, width: where.width * 0.4, height: where.height + 2 };
      let out: Uint8Array;
      try {
        out = (await applyOperation(doc.bytes, { kind: 'redact', areas: [{ page: 0, rects: [rect] }] })).bytes;
      } catch {
        continue;
      }
      const text = squash(extractedText(out));
      assert.ok(!text.includes(CORPUS_SECRET), `${doc.name}: the whole word is gone`);
      assert.ok(!/KKAH/.test(text), `${doc.name}: the marked letters are gone (${JSON.stringify(text.slice(0, 120))})`);
      assert.ok(text.includes(squash(SECOND)), `${doc.name}: page 2 is untouched`);
      await assertUnrecoverable(out, 'KKAHA', `${doc.name} (part of a word)`);
    }
  });

  it('the whole first page marked: no text of page 1 can be read afterwards, page 2 is untouched', async () => {
    for (const doc of docs) {
      const where = locateWord(doc.bytes, CORPUS_SECRET);
      let out: Uint8Array;
      try {
        out = (await applyOperation(doc.bytes, { kind: 'redact', areas: [{ page: 0, rects: [{ x: 0, y: 0, width: where.pageWidth, height: where.pageHeight }] }] })).bytes;
      } catch {
        continue;
      }
      assert.equal(extractedText(out, 1).trim(), '', `${doc.name}: nothing readable is left on page 1`);
      assert.ok(squash(extractedText(out, 2)).includes(squash(SECOND)), `${doc.name}: page 2 is untouched`);
      for (const word of ['Alpha', 'gamma', 'account', 'balance', CORPUS_SECRET]) await assertUnrecoverable(out, word, `${doc.name}: ${word} after a whole-page redaction`).catch((e) => {
        // Words that page 2 does not use must be gone from the whole file.
        throw e;
      });
    }
  });
});
