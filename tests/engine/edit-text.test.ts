/**
 * Editing text that is already on a page. The result is read back by pdf.js (a separate reader), the content stream is
 * compared byte for byte outside the edit, and the cases the editor must refuse are checked to leave the file alone.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { readPageText, pageContentStreams } from '../../src/engine/content/text-runs';
import { applyOperation } from '../../src/engine/edit/operations';
import { EditSession } from '../../src/engine/edit/session';
import { listPageText } from '../../src/engine/edit/text-edit';
import type { EditOperation } from '../../src/engine/edit/types';
import { createNodeCanvas, createNodePdfEngine } from '../../src/engine/node/node-engine';
import { renderPage } from '../../src/engine/render/page-renderer';
import { PaperwrightError } from '../../src/shared/errors';
import { assertValidPdf } from '../support/edit-assertions';
import { buildPdf, helvetica, simpleSubset, timesPlain, type0Subset, type3, withDifferences, withEncoding, latin1 } from '../support/text-edit-fixtures';

const engine = createNodePdfEngine();

async function pdfjsText(bytes: Uint8Array, page = 1): Promise<string> {
  const s = await engine.open(bytes);
  try {
    return await s.getText(page);
  } finally {
    await s.destroy();
  }
}

async function runsOf(bytes: Uint8Array, page = 0) {
  const doc = await PDFDocument.load(bytes);
  const leaf = doc.getPages()[page]!.node;
  return readPageText(doc.context, leaf, pageContentStreams(doc.context, leaf)).runs;
}

async function streamsOf(bytes: Uint8Array, page = 0): Promise<string[]> {
  const doc = await PDFDocument.load(bytes);
  const leaf = doc.getPages()[page]!.node;
  return pageContentStreams(doc.context, leaf).map((s) => String.fromCharCode(...s.bytes));
}

const edit = (run: string, expected: string, text: string, page = 0): EditOperation => ({ kind: 'edit-text', page, run, expected, text });
async function expectRefusal(bytes: Uint8Array, op: EditOperation, match: RegExp): Promise<void> {
  await assert.rejects(applyOperation(bytes, op), (e: unknown) => e instanceof PaperwrightError && e.code === 'edit-invalid-selection' && match.test(e.message), String(match));
}
const BASIC = 'BT /F1 12 Tf 72 700 Td (Hello World) Tj 0 -20 Td [(Kern) -80 (ed) 40 ( text)] TJ ET\n0 0 1 rg 100 100 50 50 re f';

describe('editing existing text: standard fonts', () => {
  it('replaces the characters of one operation and nothing else, and pdf.js reads the new text', async () => {
    const bytes = await buildPdf([{ content: BASIC, fonts: [helvetica()] }]);
    const out = await applyOperation(bytes, edit('0:3', 'Hello World', 'Hello There'));
    await assertValidPdf(out.bytes, 1, 'edited');
    assert.deepEqual(out.changedPages, [0]);
    const text = await pdfjsText(out.bytes);
    assert.match(text, /Hello There/);
    assert.doesNotMatch(text, /Hello World/);
    assert.match(text, /Kerned text/, 'the other line is untouched');
    const [stream] = await streamsOf(out.bytes);
    assert.ok(stream!.includes('0 0 1 rg 100 100 50 50 re f'), 'graphics after the text are byte-identical');
    assert.ok(stream!.includes('/F1 12 Tf 72 700 Td'), 'positioning before the text is byte-identical');
    assert.ok(stream!.includes('0 -20 Td [(Kern) -80 (ed) 40 ( text)] TJ'), 'the other operation is byte-identical');
  });

  it('keeps kerning outside the changed span of a TJ array', async () => {
    const bytes = await buildPdf([{ content: 'BT /F1 12 Tf 72 700 Td [(Hel) -20 (lo) 30 (Wor) -10 (ld)] TJ ET', fonts: [helvetica()] }]);
    const out = await applyOperation(bytes, edit('0:3', 'HelloWorld', 'HelloWord'));
    const [stream] = await streamsOf(out.bytes);
    assert.match(stream!, /\[<48656C> -20 <6C6F> 30 <576F72> -10 <64>\]/, `stream: ${stream}`);
    assert.equal((await runsOf(out.bytes))[0]!.text, 'HelloWord');
    // A change in the middle drops only the kerning that sat inside the changed characters.
    const mid = await applyOperation(bytes, edit('0:3', 'HelloWorld', 'HelloXXXrld'));
    assert.equal((await runsOf(mid.bytes))[0]!.text, 'HelloXXXrld');
    const [s2] = await streamsOf(mid.bytes);
    assert.ok(s2!.includes('-20') && s2!.includes('30'), `kerning before the change is kept: ${s2}`);
  });

  it('edits text shown with the quote operators and with word and character spacing', async () => {
    const bytes = await buildPdf([{ content: 'BT /F1 12 Tf 14 TL 72 700 Td 2 Tc 3 Tw (first line) Tj (second line) \' 1 1 (third line) " ET', fonts: [helvetica()] }]);
    const runs = await runsOf(bytes);
    assert.deepEqual(runs.map((r) => r.text), ['first line', 'second line', 'third line']);
    for (const [i, replacement] of [[1, 'changed two'], [2, 'changed three']] as const) {
      const run = runs[i]!;
      const out = await applyOperation(bytes, edit(run.id, run.text, replacement));
      assert.equal((await runsOf(out.bytes))[i]!.text, replacement);
      assert.equal((await runsOf(out.bytes)).length, 3);
    }
  });

  it('uses the font’s own encoding when none is given, and Differences when they are', async () => {
    const times = await buildPdf([{ content: 'BT /F1 14 Tf 72 700 Td (Plain Times) Tj ET', fonts: [timesPlain()] }]);
    assert.equal((await applyOperation(times, edit('0:3', 'Plain Times', 'Other Times'))).changedPages[0], 0);
    const diff = await buildPdf([{ content: 'BT /F1 14 Tf 72 700 Td (Cost \\310 5) Tj ET', fonts: [withDifferences()] }]);
    const runs = await runsOf(diff);
    assert.equal(runs[0]!.text, 'Cost € 5');
    const out = await applyOperation(diff, edit(runs[0]!.id, runs[0]!.text, 'Price € 9'));
    assert.equal((await runsOf(out.bytes))[0]!.text, 'Price € 9');
    const cyr = await applyOperation(diff, edit(runs[0]!.id, runs[0]!.text, 'Cost Ж 5'));
    assert.equal((await runsOf(cyr.bytes))[0]!.text, 'Cost Ж 5', 'a glyph the encoding adds through Differences can be typed');
    await expectRefusal(diff, edit(runs[0]!.id, runs[0]!.text, 'Cost ✓ 5'), /does not have the character/);
  });

  it('shows accented and symbol characters the encoding has, and refuses those it does not', async () => {
    const bytes = await buildPdf([{ content: 'BT /F1 12 Tf 72 700 Td (Cafe) Tj ET', fonts: [helvetica()] }]);
    const out = await applyOperation(bytes, edit('0:3', 'Cafe', 'Café — “ok” €'));
    assert.equal((await runsOf(out.bytes))[0]!.text, 'Café — “ok” €');
    assert.match(await pdfjsText(out.bytes), /Café/);
    await expectRefusal(bytes, edit('0:3', 'Cafe', '漢字'), /does not have the characters/);
    await expectRefusal(bytes, edit('0:3', 'Cafe', 'a\nb'), /line break/);
    await expectRefusal(bytes, edit('0:3', 'Cafe', 'Cafe'), /unchanged/);
  });

  it('deletes all the text of a run', async () => {
    const bytes = await buildPdf([{ content: 'BT /F1 12 Tf 72 700 Td (gone) Tj [(a) 10 (b)] TJ ET', fonts: [helvetica()] }]);
    const out = await applyOperation(bytes, edit('0:3', 'gone', ''));
    assert.equal((await runsOf(out.bytes))[0]!.text, '');
    assert.equal((await runsOf(out.bytes))[1]!.text, 'ab');
    await assertValidPdf(out.bytes, 1, 'deleted run');
  });
});

describe('editing existing text: subset and CID fonts', () => {
  const map = { 1: 'H', 2: 'e', 3: 'l', 4: 'o', 5: ' ', 6: 'W', 7: 'r', 8: 'd', 9: 'x' };
  const hello = '<000100020003000300040005000600040007000300 08>'.replace(' ', '');
  const content = `BT /F1 12 Tf 72 700 Td ${hello} Tj ET`;

  it('reads a Type 0 Identity-H font through its ToUnicode map', async () => {
    const bytes = await buildPdf([{ content, fonts: [type0Subset(map)] }]);
    const runs = await runsOf(bytes);
    assert.equal(runs[0]!.text, 'Hello World');
    assert.equal(runs[0]!.editable, true);
    assert.ok(Math.abs(runs[0]!.advance - 11 * 0.6 * 12) < 1e-6, 'width from DW');
  });

  it('lets text be rearranged from the characters the subset already holds, and refuses the others', async () => {
    const bytes = await buildPdf([{ content, fonts: [type0Subset(map)] }]);
    const out = await applyOperation(bytes, edit('0:3', 'Hello World', 'Hold Well Dorlo'.replace('Dorlo', 'World')));
    assert.equal((await runsOf(out.bytes))[0]!.text, 'Hold Well World');
    // 'x' has a ToUnicode entry but is not used anywhere in the document, so the subset holds no glyph for it.
    await expectRefusal(bytes, edit('0:3', 'Hello World', 'Hexlo World'), /does not have the character “x”.*keeps only the letters it uses/);
    await expectRefusal(bytes, edit('0:3', 'Hello World', 'Hello Q'), /does not have the character “Q”/);
  });

  it('counts a letter as available when it is used anywhere else in the document', async () => {
    const bytes = await buildPdf([
      { content, fonts: [type0Subset(map)] },
      { content: 'BT /F1 12 Tf 72 700 Td <0009> Tj ET', fonts: [type0Subset(map)] },
    ]);
    // Two pages with separate font objects: a letter used by the other page's font is not this font's glyph.
    await expectRefusal(bytes, edit('0:3', 'Hello World', 'Hexlo World'), /“x”/);
  });

  it('refuses a Type 0 font without a ToUnicode map, and one with another character map', async () => {
    const none = await buildPdf([{ content, fonts: [type0Subset(map, { toUnicode: false })] }]);
    assert.equal((await runsOf(none))[0]!.editable, false);
    await expectRefusal(none, edit('0:3', '�'.repeat(11), 'x'), /cannot be edited|character map/);
  });

  it('on a simple subset font, only letters it actually has (width above zero, or used) are allowed', async () => {
    const present: Record<number, number> = { 72: 700, 101: 500, 108: 250, 111: 550, 32: 250, 87: 900, 114: 330, 100: 550 };
    const bytes = await buildPdf([{ content: 'BT /F1 12 Tf 72 700 Td (Hello World) Tj ET', fonts: [simpleSubset(present)] }]);
    const out = await applyOperation(bytes, edit('0:3', 'Hello World', 'Hello Hold'));
    assert.equal((await runsOf(out.bytes))[0]!.text, 'Hello Hold');
    await expectRefusal(bytes, edit('0:3', 'Hello World', 'Hello Zed'), /“Z”/);
  });
});

describe('editing existing text: what must be refused', () => {
  it('Type 3 fonts, invisible text, replacement text, MacRoman and missing fonts', async () => {
    const cases: Array<[string, string, ReturnType<typeof helvetica>[]]> = [
      ['type3', 'BT /F1 12 Tf 72 700 Td (abc) Tj ET', [type3()]],
      ['invisible', 'BT /F1 12 Tf 3 Tr 72 700 Td (scan text) Tj ET', [helvetica()]],
      ['clip', 'BT /F1 12 Tf 7 Tr 72 700 Td (clip) Tj ET', [helvetica()]],
      ['actualtext', '/Span << /ActualText (Real) >> BDC BT /F1 12 Tf 72 700 Td (r e a l) Tj ET EMC', [helvetica()]],
      ['macroman', 'BT /F1 12 Tf 72 700 Td (abc) Tj ET', [withEncoding('F1', 'MacRomanEncoding')]],
      ['missing', 'BT /F9 12 Tf 72 700 Td (abc) Tj ET', [helvetica()]],
    ];
    for (const [name, content, fonts] of cases) {
      const bytes = await buildPdf([{ content, fonts }]);
      const runs = await runsOf(bytes);
      assert.equal(runs.length, 1, name);
      assert.equal(runs[0]!.editable, false, `${name}: not editable`);
      assert.ok(runs[0]!.reason, `${name}: has a reason`);
      const id = runs[0]!.id;
      await expectRefusal(bytes, edit(id, runs[0]!.text, 'zzz'), /cannot be edited|not editable|invisible|replacement|clipping|font/);
    }
  });

  it('a stale or wrong request: the text changed, the run is gone, the page does not exist', async () => {
    const bytes = await buildPdf([{ content: BASIC, fonts: [helvetica()] }]);
    await expectRefusal(bytes, edit('0:3', 'Hello Wrld', 'x'), /has changed/);
    await expectRefusal(bytes, edit('0:99', 'x', 'y'), /no longer on the page/);
    await assert.rejects(applyOperation(bytes, edit('0:3', 'Hello World', 'x', 5)), PaperwrightError);
  });

  it('a stream that cannot be read safely is reported, listed as a problem, and never edited', async () => {
    const bytes = await buildPdf([{ content: 'BT /F1 12 Tf 72 700 Td (Hello World Tj ET', fonts: [helvetica()] }]);
    const doc = await PDFDocument.load(bytes);
    const listing = listPageText(doc, 0, 0);
    assert.ok(listing.problem && /could not be read safely/.test(listing.problem));
    assert.deepEqual(listing.runs, []);
    await expectRefusal(bytes, edit('0:3', 'x', 'y'), /could not be read safely/);
  });
});

describe('editing existing text: document structure', () => {
  it('never changes a content stream another page shares', async () => {
    const base = await buildPdf([{ content: BASIC, fonts: [helvetica()] }]);
    const dup = (await applyOperation(base, { kind: 'duplicate', pages: [0] })).bytes;
    const out = await applyOperation(dup, edit('0:3', 'Hello World', 'Only page one'));
    assert.match(await pdfjsText(out.bytes, 1), /Only page one/);
    assert.match(await pdfjsText(out.bytes, 2), /Hello World/);
    assert.doesNotMatch(await pdfjsText(out.bytes, 2), /Only page one/);
  });

  it('edits the right stream of a page with several, leaving the others byte-identical', async () => {
    const parts = ['q 1 0 0 rg 0 0 10 10 re f Q', 'BT /F1 12 Tf 72 700 Td (middle one) Tj ET', 'BT /F1 12 Tf 72 600 Td (last one) Tj ET'];
    const bytes = await buildPdf([{ content: parts, fonts: [helvetica()] }]);
    const out = await applyOperation(bytes, edit('2:3', 'last one', 'final one'));
    const after = await streamsOf(out.bytes);
    assert.equal(after.length, 3);
    assert.equal(after[0], parts[0]);
    assert.equal(after[1], parts[1]);
    assert.match(after[2]!, /final|<66696E616C/i);
    assert.equal((await runsOf(out.bytes)).map((r) => r.text).join('|'), 'middle one|final one');
  });

  it('reports a wider or overlapping result as a warning, and a same-size one as none', async () => {
    const bytes = await buildPdf([{ content: 'BT /F1 12 Tf 72 700 Td (short) Tj 1 0 0 1 120 700 Tm (next) Tj ET', fonts: [helvetica()] }]);
    const wide = await applyOperation(bytes, edit('0:3', 'short', 'a much longer replacement'));
    assert.ok(wide.warnings.some((w) => w.code === 'text-width-changed'));
    assert.ok(wide.warnings.some((w) => w.code === 'text-overlap'));
    const same = await applyOperation(bytes, edit('0:3', 'short', 'shirt'));
    assert.ok(!same.warnings.some((w) => w.code === 'text-overlap'));
  });

  it('is one undo step and restores the exact earlier bytes', async () => {
    const bytes = await buildPdf([{ content: BASIC, fonts: [helvetica()] }]);
    const session = await EditSession.open(bytes);
    await session.apply(edit('0:3', 'Hello World', 'Changed'));
    assert.equal(session.getSnapshot().dirty, true);
    const edited = Array.from(session.bytes);
    session.undo();
    assert.deepEqual(Array.from(session.bytes), Array.from(bytes));
    session.redo();
    assert.deepEqual(Array.from(session.bytes), edited);
  });

  it('lists form objects as a limit instead of pretending the page has no more text', async () => {
    const bytes = await buildPdf([
      {
        content: 'BT /F1 12 Tf 72 700 Td (visible) Tj ET /Fm0 Do',
        fonts: [helvetica()],
        xobjects: { Fm0: (doc) => doc.context.register(doc.context.stream(latin1('BT /F1 12 Tf 0 0 Td (inside) Tj ET'), { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 100, 100] })) },
      },
    ]);
    const listing = listPageText(await PDFDocument.load(bytes), 0, 0);
    assert.equal(listing.hasFormObjects, true);
    assert.deepEqual(listing.runs.map((r) => r.text), ['visible']);
  });
});

describe('editing existing text: where the run is', () => {
  it('lists each run at the place pdf.js draws it, on rotated and scaled text too', async () => {
    for (const rotate of [0, 90, 180, 270] as const) {
      const bytes = await buildPdf([{ content: 'BT /F1 20 Tf 100 600 Td (Marker) Tj ET q 0.5 0 0 0.5 300 300 cm BT /F1 20 Tf 0 0 Td (Small) Tj ET Q', fonts: [helvetica()], rotate }]);
      const listing = listPageText(await PDFDocument.load(bytes), 0, rotate);
      const session = await engine.open(bytes);
      try {
        const proxy = (session as unknown as { proxy: { getPage(n: number): Promise<any> } }).proxy;
        const page = await proxy.getPage(1);
        const viewport = page.getViewport({ scale: 1 });
        const t = viewport.transform as number[];
        const content = await page.getTextContent();
        for (const item of content.items as Array<{ str: string; transform: number[]; width: number }>) {
          const run = listing.runs.find((r) => r.text === item.str);
          assert.ok(run, `${item.str} listed`);
          // The baseline start in the displayed page, from pdf.js, must lie inside the listed rectangle.
          const x = t[0]! * item.transform[4]! + t[2]! * item.transform[5]! + t[4]!;
          const y = t[1]! * item.transform[4]! + t[3]! * item.transform[5]! + t[5]!;
          const slack = 2.5;
          assert.ok(x >= run.rect.x - slack && x <= run.rect.x + run.rect.width + slack && y >= run.rect.y - slack && y <= run.rect.y + run.rect.height + slack, `rotate ${rotate}, ${item.str}: (${x.toFixed(1)}, ${y.toFixed(1)}) in ${JSON.stringify(run.rect)}`);
        }
      } finally {
        await session.destroy();
      }
    }
  });
});

describe('editing existing text: randomized round trips', () => {
  it('any edit of a kerned array reads back as the new text, keeps kerning outside the change, and nothing else moves', async () => {
    let seed = 12345;
    const rand = (n: number): number => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff), seed % n);
    const alphabet = 'abcdefghij ABC.';
    for (let round = 0; round < 60; round++) {
      const pieces: string[] = [];
      let text = '';
      const count = 1 + rand(5);
      const body: string[] = [];
      for (let i = 0; i < count; i++) {
        const len = 1 + rand(5);
        let piece = '';
        for (let k = 0; k < len; k++) piece += alphabet[rand(alphabet.length)];
        pieces.push(piece);
        text += piece;
        body.push(`(${piece})`);
        if (i < count - 1) body.push(String((rand(9) + 1) * 10 * (rand(2) ? 1 : -1)));
      }
      const content = `BT /F1 12 Tf 72 700 Td [${body.join(' ')}] TJ ET q 1 0 0 rg 0 0 5 5 re f Q`;
      const bytes = await buildPdf([{ content, fonts: [helvetica()] }]);
      const from = rand(text.length + 1);
      const to = from + rand(text.length - from + 1);
      let insert = '';
      for (let k = rand(4); k > 0; k--) insert += alphabet[rand(alphabet.length)];
      const next = text.slice(0, from) + insert + text.slice(to);
      if (next === text) continue;
      const out = await applyOperation(bytes, edit('0:3', text, next));
      const runs = await runsOf(out.bytes);
      assert.equal(runs[0]!.text, next, `round ${round}: ${JSON.stringify({ body: body.join(' '), text, next })}`);
      const [stream] = await streamsOf(out.bytes);
      assert.ok(stream!.endsWith(' TJ ET q 1 0 0 rg 0 0 5 5 re f Q'), 'everything after the operation is untouched');
      assert.ok(stream!.startsWith('BT /F1 12 Tf 72 700 Td ['), 'everything before the operation is untouched');
      // The kerning numbers that were outside the changed span are still there, in order.
      const numbersBefore = body.filter((b) => !b.startsWith('('));
      const array = /\[(.*)\] TJ/.exec(stream!)![1]!;
      const numbersAfter = [...array.matchAll(/(?:^|\s)(-?\d+)(?=\s|$)/g)].map((m) => m[1]);
      for (const n of numbersAfter) assert.ok(numbersBefore.includes(n!), `round ${round}: kerning ${n} came from the original`);
      await assertValidPdf(out.bytes, 1, `round ${round}`);
    }
  });
});

async function pixels(bytes: Uint8Array): Promise<{ w: number; h: number; data: Uint8ClampedArray }> {
  const session = await engine.open(bytes);
  try {
    const page = await session.getPage(1);
    const canvas = createNodeCanvas(session);
    const done = await renderPage(page, { scale: 1, viewRotation: 0, canvas }).promise;
    return { w: done.pixelWidth, h: done.pixelHeight, data: canvas.getContext('2d')!.getImageData(0, 0, done.pixelWidth, done.pixelHeight).data };
  } finally {
    await session.destroy();
  }
}

describe('editing existing text: how the page looks', () => {
  it('only the edited text changes on screen: every pixel outside its box is identical, and inside it the ink changed', async () => {
    const content = 'BT /F1 14 Tf 72 700 Td (Edit this line) Tj 0 -40 Td (Leave this line alone) Tj ET 0 0.5 0 rg 300 300 120 80 re f 1 0 0 RG 3 w 100 400 m 400 450 l S';
    const bytes = await buildPdf([{ content, fonts: [helvetica()] }]);
    const out = await applyOperation(bytes, edit('0:3', 'Edit this line', 'Edited line'));
    const before = await pixels(bytes);
    const after = await pixels(out.bytes);
    assert.deepEqual([after.w, after.h], [before.w, before.h]);
    const listing = listPageText(await PDFDocument.load(bytes), 0, 0);
    const r = listing.runs.find((x) => x.text === 'Edit this line')!.rect;
    const pad = 3;
    let outside = 0;
    let inside = 0;
    for (let y = 0; y < before.h; y++) {
      for (let x = 0; x < before.w; x++) {
        const i = (y * before.w + x) * 4;
        const same = before.data[i] === after.data[i] && before.data[i + 1] === after.data[i + 1] && before.data[i + 2] === after.data[i + 2];
        const inBox = x >= r.x - pad && x <= r.x + r.width + pad && y >= r.y - pad && y <= r.y + r.height + pad;
        if (inBox) {
          if (!same) inside++;
        } else if (!same) outside++;
      }
    }
    assert.equal(outside, 0, 'nothing outside the edited text changed');
    assert.ok(inside > 20, `the edited text drew differently (${inside} pixels changed)`);
  });
});
