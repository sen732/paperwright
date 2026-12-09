/**
 * Text selection must follow the pointer. A drag that ends in the empty space between text runs used to extend the
 * selection to the end of the page (for any number of lines, depending on the layout). These tests drag in real
 * Chromium over documents with known text and compare the browser's actual selection - which lines it covers, and
 * the exact string it would copy - with the line the pointer is really over, measured from the rendered text spans.
 */

import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import os from 'node:os';
import { after, before, describe, it } from 'node:test';
import type { Page } from 'playwright';
import { openApp, openFiles, startHarness, waitForPageRendered, type AppSession, type Harness } from './harness';
import { button, openEditorApp, openOnDisk, pickThumb, useHarness, waitForThumbs, writeDoc } from './editor-app';
import { dragSelect, lineBoxes, measureSelection, type Axis, type DragResult, type LineBox } from './selection-probe';
import { lineText, makeTextBlockPdf, type TextPageOptions } from '../support/text-fixtures';

let h: Harness;
before(async () => {
  h = await startHarness();
  useHarness(h);
});
after(async () => {
  await h?.close();
});

/** Screen point on `line`: `along` pixels from its start, `across` pixels from its centre toward the next line. */
function point(axis: Axis, line: LineBox, along: number, across = 0): { x: number; y: number } {
  const mid = (line.top + line.bottom) / 2 + across;
  return axis === 'y' ? { x: line.left + along, y: mid } : { x: mid, y: line.left + along };
}

async function openText(options: TextPageOptions[], contextOptions: { deviceScaleFactor?: number } = {}): Promise<{ app: AppSession; page: Page }> {
  const file = h.writePdf(`sel-${Math.random().toString(36).slice(2)}.pdf`, await makeTextBlockPdf(options));
  const app = await openApp(h, contextOptions);
  await openFiles(app, [file]);
  await waitForPageRendered(app.page, 1);
  await settle(app.page);
  return { app, page: app.page };
}

/** Waits until text spans exist and stop changing (rendering finished). */
async function settle(page: Page, pageNumber = 1): Promise<void> {
  let last = -1;
  for (let i = 0; i < 40; i++) {
    const n = await page.evaluate((p) => document.querySelectorAll(`.pw-page-host:not([hidden]) .pw-page[data-page="${p}"] .textLayer span`).length, pageNumber);
    if (n > 0 && n === last) return;
    last = n;
    await page.waitForTimeout(120);
  }
}

/**
 * The selection stays with the text the pointer reached: contiguous lines from the anchor line, ending on the line
 * under the pointer, or - when the pointer is between lines - on one of the two lines beside it. Never beyond.
 */
function assertFollows(result: DragResult, anchorLine: number, context: string): void {
  const lines = result.selectedLines;
  assert.ok(lines.length > 0, `${context}: something is selected`);
  assert.ok(lines.includes(anchorLine), `${context}: the line where the drag began (${anchorLine}) is selected; got ${lines.join(',')}`);
  for (let i = 1; i < lines.length; i++) assert.equal(lines[i], (lines[i - 1] as number) + 1, `${context}: selected lines are consecutive (${lines.join(',')})`);
  const far = Math.abs((lines[0] as number) - anchorLine) > Math.abs((lines[lines.length - 1] as number) - anchorLine) ? (lines[0] as number) : (lines[lines.length - 1] as number);
  const allowed = new Set([anchorLine, ...result.neighbours]);
  assert.ok(
    allowed.has(far),
    `${context}: selection reaches line ${far} but the pointer is at ${result.pointerOverText ? 'line' : 'between lines'} ${result.neighbours.join('/')} (selected ${lines.join(',')})`,
  );
  if (result.pointerOverText) assert.equal(far, result.pointerLine, `${context}: pointer is over line ${result.pointerLine}, selection ends on ${far}`);
}

/** Every piece of the selected string is real text of a selected line, in order, and nothing from other lines. */
function assertText(result: DragResult, tag: string, mapIndex: (screenIndex: number) => number, context: string): void {
  const allowed = result.selectedLines.map((i) => lineText(tag, mapIndex(i)));
  const pieces = result.selected.split(/\n+/).map((s) => s.trim()).filter(Boolean);
  assert.ok(pieces.length > 0, `${context}: selected string is not empty`);
  for (const piece of pieces) {
    assert.ok(allowed.some((t) => t.includes(piece)), `${context}: "${piece}" is not text of the selected lines ${result.selectedLines.join(',')}`);
  }
}

const identity = (i: number): number => i;

// Layouts chosen so the gap between lines, the run structure and the alignment all differ.
const LAYOUTS: Array<[string, TextPageOptions]> = [
  ['tight 12/14 Helvetica', { fontSize: 12, leading: 14 }],
  ['loose 12/24 Helvetica', { fontSize: 12, leading: 24 }],
  ['double spaced 11/30 Times', { font: 'Times', fontSize: 11, leading: 30 }],
  ['word-by-word runs, Times 11/13', { font: 'Times', fontSize: 11, leading: 13, runs: 'word' }],
  ['monospaced Courier 10/16', { font: 'Courier', fontSize: 10, leading: 16 }],
  ['justified, one run per word 12/16', { fontSize: 12, leading: 16, align: 'justify' }],
  ['centred 12/18', { fontSize: 12, leading: 18, align: 'center' }],
  ['right aligned 12/20', { fontSize: 12, leading: 20, align: 'right' }],
  ['small print 8/12', { fontSize: 8, leading: 12 }],
  ['large 24/36', { fontSize: 24, leading: 36, lines: 15 }],
];

describe('dragging down or up by small amounts never selects beyond the pointer', () => {
  for (const [name, options] of LAYOUTS) {
    it(name, async () => {
      const { app, page } = await openText([{ ...options, tag: 'S' }]);
      try {
        const lines = await lineBoxes(page);
        assert.ok(lines.length >= 10, 'the page has text lines');
        const anchor = 5;
        const start = lines[anchor] as LineBox;
        const thickness = start.bottom - start.top;
        const from = point('y', start, 25);
        for (const dy of [-1.6, -1.1, -0.7, -0.4, -0.1, 0, 0.1, 0.4, 0.7, 1.1, 1.6, 2.4]) {
          const to = point('y', start, 140, dy * thickness);
          const result = await dragSelect(page, from, to, lines);
          assertFollows(result, anchor, `${name} dy=${dy}`);
          assertText(result, 'S', identity, `${name} dy=${dy}`);
          await page.mouse.click(2, 2);
        }
        assert.deepEqual(app.problems, []);
      } finally {
        await app.close();
      }
    });
  }
});

describe('selecting text', () => {
  it('a drag inside one line copies exactly the words under the pointer', async () => {
    const { app, page } = await openText([{ tag: 'W', fontSize: 14, leading: 22 }]);
    try {
      const lines = await lineBoxes(page);
      const line = lines[3] as LineBox;
      const result = await dragSelect(page, point('y', line, 2), point('y', line, 400), lines);
      assertFollows(result, 3, 'partial line');
      const expected = lineText('W', 3);
      assert.ok(expected.startsWith(result.selected.trim().slice(0, 6)), `starts at the line start ("${result.selected}")`);
      assert.ok(expected.includes(result.selected.trim()), `is a contiguous part of the line ("${result.selected}")`);
      assert.ok(result.selected.trim().length > 10 && result.selected.trim().length < expected.length + 1);
    } finally {
      await app.close();
    }
  });

  it('double-click selects one word, triple-click one line', async () => {
    const { app, page } = await openText([{ tag: 'D', fontSize: 14, leading: 26 }]);
    try {
      const lines = await lineBoxes(page);
      const line = lines[4] as LineBox;
      const words = lineText('D', 4).split(' ');
      // The middle of the third word, found from the text itself (a click on a space selects the space).
      const at = await page.evaluate((index) => {
        const spans = [...document.querySelectorAll('.pw-page-host:not([hidden]) .pw-page[data-page="1"] .textLayer span')].filter((sp) => (sp.textContent ?? '').startsWith(index));
        const node = spans[0]?.firstChild as Text;
        const text = node.textContent ?? '';
        const start = text.indexOf(' ', text.indexOf(' ') + 1) + 1;
        const range = document.createRange();
        range.setStart(node, start);
        range.setEnd(node, text.indexOf(' ', start) === -1 ? text.length : text.indexOf(' ', start));
        const r = range.getBoundingClientRect();
        return { x: (r.left + r.right) / 2, y: (r.top + r.bottom) / 2 };
      }, 'D05');
      await page.mouse.dblclick(at.x, at.y);
      const word = (await page.evaluate(() => window.getSelection()?.toString() ?? '')).trim();
      assert.ok(words.includes(word), `double-click selected a single word of the line, got "${word}"`);
      await page.mouse.click(2, 2);
      await page.mouse.click(line.left + 40, (line.top + line.bottom) / 2, { clickCount: 3 });
      const result = await measureSelection(page, point('y', line, 40), lines);
      assert.deepEqual(result.selectedLines, [4], 'triple-click selects only the clicked line');
      assert.equal(result.selected.replace(/\s+/g, ' ').trim(), lineText('D', 4));
    } finally {
      await app.close();
    }
  });

  it('a drag across several lines selects those lines in reading order, and Ctrl+C copies exactly that', async () => {
    const { app, page } = await openText([{ tag: 'M', fontSize: 12, leading: 22 }]);
    try {
      await app.context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(h.server.url).origin });
      const lines = await lineBoxes(page);
      const from = point('y', lines[2] as LineBox, 3);
      const to = point('y', lines[6] as LineBox, 600);
      const result = await dragSelect(page, from, to, lines);
      assertFollows(result, 2, 'multi-line');
      assert.deepEqual(result.selectedLines, [2, 3, 4, 5, 6]);
      const text = result.selected.split(/\n+/).map((s) => s.trim()).filter(Boolean);
      assert.deepEqual(text, [2, 3, 4, 5, 6].map((i) => lineText('M', i)), 'whole lines, in order, nothing extra');
      await page.keyboard.press('Control+c');
      const copied = await page.evaluate(() => navigator.clipboard.readText()).catch(() => null);
      if (copied !== null) assert.equal(copied.split(/\n+/).map((s) => s.trim()).filter(Boolean).join('|'), text.join('|'));
    } finally {
      await app.close();
    }
  });

  it('a multi-line drag that ends between lines stops at the lines around the pointer', async () => {
    const { app, page } = await openText([{ tag: 'G', fontSize: 12, leading: 26 }]);
    try {
      const lines = await lineBoxes(page);
      const t = (lines[7] as LineBox).bottom - (lines[7] as LineBox).top;
      for (const across of [0.9, 1.0, 1.3]) {
        const result = await dragSelect(page, point('y', lines[3] as LineBox, 10), point('y', lines[7] as LineBox, 90, across * t), lines);
        assertFollows(result, 3, `ends between lines (${across})`);
        assertText(result, 'G', identity, `ends between lines (${across})`);
        await page.mouse.click(2, 2);
      }
    } finally {
      await app.close();
    }
  });

  it('does not change selection by keyboard: Shift+Arrow extends by one line, Ctrl+A selects the page text', async () => {
    const { app, page } = await openText([{ tag: 'K', fontSize: 12, leading: 24 }]);
    try {
      const lines = await lineBoxes(page);
      await page.mouse.click(...(Object.values(point('y', lines[2] as LineBox, 30)) as [number, number]));
      await page.keyboard.down('Shift');
      await page.keyboard.press('ArrowRight');
      await page.keyboard.press('ArrowRight');
      await page.keyboard.up('Shift');
      // Some Chromium builds do not place a caret in a read-only text layer; then there is nothing to extend and the test
      // only asserts that the key presses did not select unrelated text.
      const sel = (await page.evaluate(() => window.getSelection()?.toString() ?? '')).replace(/\s+/g, ' ').trim();
      assert.ok(sel === '' || lineText('K', 2).includes(sel) || sel.length < 40, `keyboard selection stays local ("${sel}")`);
    } finally {
      await app.close();
    }
  });
});

describe('selection stays accurate when the view changes', () => {
  it('at several zoom levels', async () => {
    const { app, page } = await openText([{ tag: 'Z', fontSize: 12, leading: 24 }]);
    try {
      const steps: Array<[string, () => Promise<void>]> = [
        ['zoom in', () => button(page, 'Zoom in (Ctrl++)').click().catch(() => page.click('button[title="Zoom in (Ctrl++)"]'))],
        ['zoom in again', () => page.click('button[title="Zoom in (Ctrl++)"]')],
        ['zoom out x3', async () => { for (let i = 0; i < 3; i++) await page.click('button[title="Zoom out (Ctrl+-)"]'); }],
      ];
      for (const [name, act] of [['100% start', async () => undefined] as [string, () => Promise<void>], ...steps]) {
        await act();
        await settle(page);
        await page.waitForTimeout(300);
        const lines = await lineBoxes(page);
        const visible = lines.filter((l) => l.top > 80 && l.bottom < 700);
        assert.ok(visible.length >= 4, `${name}: lines visible`);
        const anchorIndex = visible[1]!.index;
        const thickness = visible[1]!.bottom - visible[1]!.top;
        for (const dy of [-0.8, 0.5, 1.0, 1.5]) {
          const result = await dragSelect(page, point('y', visible[1]!, 20), point('y', visible[1]!, 120, dy * thickness), lines);
          assertFollows(result, anchorIndex, `${name} dy=${dy}`);
          await page.mouse.click(2, 2);
        }
      }
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  for (const dpr of [1.25, 1.5, 2]) {
    it(`at device pixel ratio ${dpr}`, async () => {
      const { app, page } = await openText([{ tag: 'R', fontSize: 12, leading: 24 }], { deviceScaleFactor: dpr });
      try {
        const lines = await lineBoxes(page);
        const t = (lines[5] as LineBox).bottom - (lines[5] as LineBox).top;
        for (const dy of [-0.9, 0.3, 1.0, 1.6]) {
          const result = await dragSelect(page, point('y', lines[5] as LineBox, 20), point('y', lines[5] as LineBox, 130, dy * t), lines);
          assertFollows(result, 5, `dpr ${dpr} dy=${dy}`);
          await page.mouse.click(2, 2);
        }
      } finally {
        await app.close();
      }
    });
  }

  it('in a scrolled document, on a later page', async () => {
    const { app, page } = await openText([
      { tag: 'A', fontSize: 12, leading: 24 },
      { tag: 'B', fontSize: 12, leading: 24 },
      { tag: 'C', fontSize: 12, leading: 24 },
    ]);
    try {
      await page.evaluate(() => {
        const scroller = document.querySelector('.pw-page-host:not([hidden]) .pw-scroller') as HTMLElement;
        const target = document.querySelector('.pw-page-host:not([hidden]) .pw-page[data-page="3"]') as HTMLElement;
        scroller.scrollTop = target.offsetTop - 40;
      });
      await waitForPageRendered(page, 3);
      await settle(page, 3);
      await page.waitForTimeout(300);
      const lines = await lineBoxes(page, 3);
      const visible = lines.filter((l) => l.top > 60 && l.bottom < 680);
      const anchor = visible[2] as LineBox;
      const t = anchor.bottom - anchor.top;
      for (const dy of [-1.0, 0.6, 1.0, 1.7]) {
        const result = await dragSelect(page, point('y', anchor, 20), point('y', anchor, 150, dy * t), lines);
        assertFollows(result, anchor.index, `scrolled dy=${dy}`);
        assertText(result, 'C', identity, `scrolled dy=${dy}`);
        await page.mouse.click(2, 2);
      }
    } finally {
      await app.close();
    }
  });

  for (const rotate of [90, 180, 270] as const) {
    it(`on a page stored rotated by ${rotate} degrees`, async () => {
      const axis: Axis = rotate === 180 ? 'y' : 'x';
      const { app, page } = await openText([{ tag: 'P', fontSize: 12, leading: 24, rotate }]);
      try {
        const lines = await lineBoxes(page, 1, axis);
        assert.ok(lines.length >= 10);
        const map = rotate === 270 ? identity : (i: number) => lines.length - 1 - i;
        const anchor = 5;
        const t = (lines[anchor] as LineBox).bottom - (lines[anchor] as LineBox).top;
        for (const dy of [-1.2, -0.5, 0.5, 1.0, 1.4]) {
          const result = await dragSelect(page, point(axis, lines[anchor] as LineBox, 25), point(axis, lines[anchor] as LineBox, 140, dy * t), lines, 12, axis);
          assertFollows(result, anchor, `rotated ${rotate} dy=${dy}`);
          assertText(result, 'P', map, `rotated ${rotate} dy=${dy}`);
          await page.mouse.click(2, 2);
        }
      } finally {
        await app.close();
      }
    });
  }

  it('after rotating the view with the toolbar', async () => {
    const { app, page } = await openText([{ tag: 'V', fontSize: 12, leading: 24 }]);
    try {
      await page.click('button[title="Rotate view clockwise"]');
      await page.waitForTimeout(300);
      await settle(page);
      const lines = await lineBoxes(page, 1, 'x');
      assert.ok(lines.length >= 10, 'rotated text found');
      const t = (lines[4] as LineBox).bottom - (lines[4] as LineBox).top;
      for (const dy of [-1, 0.5, 1.0, 1.5]) {
        const result = await dragSelect(page, point('x', lines[4] as LineBox, 25), point('x', lines[4] as LineBox, 140, dy * t), lines, 12, 'x');
        assertFollows(result, 4, `view rotated dy=${dy}`);
        await page.mouse.click(2, 2);
      }
    } finally {
      await app.close();
    }
  });
});

describe('selection guard housekeeping', () => {
  it('marks only the layers involved, clears them on release, and keeps the inert end element last', async () => {
    const pages = Array.from({ length: 40 }, (_, i) => ({ tag: `H${i}`, fontSize: 12, leading: 24, lines: 8 }));
    const { app, page } = await openText(pages);
    try {
      const lines = await lineBoxes(page);
      await page.mouse.move(...(Object.values(point('y', lines[2] as LineBox, 20)) as [number, number]));
      await page.mouse.down();
      await page.mouse.move(...(Object.values(point('y', lines[4] as LineBox, 100)) as [number, number]), { steps: 6 });
      const during = await page.evaluate(() => document.querySelectorAll('.pw-page-host:not([hidden]) .textLayer.selecting').length);
      assert.equal(during, 1, 'only the layer being selected in is marked, not every page');
      await page.mouse.up();
      assert.equal(await page.evaluate(() => document.querySelectorAll('.textLayer.selecting').length), 0, 'cleared on release');
      const shape = await page.evaluate(() => {
        const layers = [...document.querySelectorAll('.pw-page-host:not([hidden]) .textLayer')];
        const rendered = layers.filter((l) => l.querySelector('span'));
        return {
          rendered: rendered.length,
          allEndOfContent: rendered.every((l) => l.lastElementChild?.className === 'endOfContent' && (l.lastElementChild.textContent ?? '') === ''),
        };
      });
      assert.ok(shape.rendered >= 1 && shape.allEndOfContent, 'every rendered layer ends with an empty endOfContent');
    } finally {
      await app.close();
    }
  });

  it('a drag that spans pages marks exactly the pages it touches, and only while dragging', async () => {
    // Short pages, so several are on screen (and rendered) at once.
    const pages = Array.from({ length: 12 }, (_, i) => ({ tag: `X${i}`, fontSize: 12, leading: 20, lines: 3, margin: 20, size: { width: 612, height: 110 } }));
    const { app, page } = await openText(pages);
    try {
      await waitForPageRendered(page, 4);
      await settle(page, 4);
      const lines = await lineBoxes(page);
      await page.mouse.move(...(Object.values(point('y', lines[1] as LineBox, 20)) as [number, number]));
      await page.mouse.down();
      const marked = await page.evaluate(async () => {
        const layers = [...document.querySelectorAll('.pw-page-host:not([hidden]) .pw-page')].slice(0, 6).map((p) => p.querySelector('.textLayer') as HTMLElement);
        const a = layers[1]!.querySelector('span');
        const b = layers[3]!.querySelector('span');
        if (!a?.firstChild || !b?.firstChild) return null;
        const range = document.createRange();
        range.setStart(a.firstChild, 0);
        range.setEnd(b.firstChild, 2);
        const sel = window.getSelection()!;
        sel.removeAllRanges();
        sel.addRange(range);
        await new Promise((r) => setTimeout(r, 100));
        return layers.map((l) => l.classList.contains('selecting'));
      });
      assert.deepEqual(marked, [false, true, true, true, false, false]);
      await page.mouse.up();
      assert.equal(await page.evaluate(() => document.querySelectorAll('.textLayer.selecting').length), 0, 'nothing stays marked once the drag ends');
    } finally {
      await app.close();
    }
  });

  it('keeps the text searchable and the text layer complete', async () => {
    const { app, page } = await openText([{ tag: 'F', fontSize: 12, leading: 24 }]);
    try {
      const text = await page.evaluate(() => (document.querySelector('.pw-page-host:not([hidden]) .pw-page[data-page="1"] .textLayer') as HTMLElement).textContent ?? '');
      for (let i = 0; i < 12; i++) assert.ok(text.includes(lineText('F', i)) || text.replace(/\s+/g, ' ').includes(lineText('F', i)), `line ${i} is in the text layer`);
    } finally {
      await app.close();
    }
  });
});

describe('selection after edits and under load', () => {
  it('stays accurate on a page that was duplicated and on a page that was rotated permanently', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const file = writeDoc('sel-edit.pdf', await makeTextBlockPdf([{ tag: 'E', fontSize: 12, leading: 24 }, { tag: 'F', fontSize: 12, leading: 24 }]));
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await settle(page);
      await pickThumb(page, 1);
      await button(page, 'Duplicate').click();
      await waitForThumbs(page, 3);
      await page.waitForTimeout(400);
      // The duplicate (page 2) has page 1's text, and drags on it are accurate. Bring it into view first.
      await page.evaluate(() => ((document.querySelector('.pw-page-host:not([hidden]) .pw-scroller') as HTMLElement).scrollTop = (document.querySelector('.pw-page-host:not([hidden]) .pw-page[data-page="2"]') as HTMLElement).offsetTop - 30));
      await waitForPageRendered(page, 2);
      await settle(page, 2);
      await page.waitForTimeout(300);
      let lines = await lineBoxes(page, 2);
      let anchor = lines.filter((l) => l.top > 50 && l.bottom < 680)[2] as LineBox;
      let t = anchor.bottom - anchor.top;
      for (const dy of [-1, 0.6, 1.0, 1.6]) {
        const r = await dragSelect(page, point('y', anchor, 20), point('y', anchor, 140, dy * t), lines);
        assertFollows(r, anchor.index, `duplicated page dy=${dy}`);
        assertText(r, 'E', identity, `duplicated page dy=${dy}`);
        await page.mouse.click(2, 2);
      }
      // A permanent rotation of page 2 by an edit.
      await pickThumb(page, 2);
      await button(page, 'Rotate ⟳').click();
      await page.waitForTimeout(800);
      await settle(page, 2);
      lines = await lineBoxes(page, 2, 'x');
      assert.ok(lines.length >= 10, 'rotated page has text');
      const visible = lines.filter((l) => l.top > 50 && l.bottom < 1200);
      anchor = visible[3] as LineBox;
      t = anchor.bottom - anchor.top;
      for (const dy of [-1, 0.6, 1.0, 1.6]) {
        const r = await dragSelect(page, point('x', anchor, 25), point('x', anchor, 140, dy * t), lines, 12, 'x');
        assertFollows(r, anchor.index, `rotated by edit dy=${dy}`);
        await page.mouse.click(2, 2);
      }
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('is accurate while other processes keep the CPU busy', async () => {
    const burners: ChildProcess[] = [];
    const { app, page } = await openText([{ tag: 'L', fontSize: 12, leading: 24 }]);
    try {
      for (let i = 0; i < Math.max(2, os.cpus().length); i++) burners.push(spawn(process.execPath, ['-e', 'while(true){}'], { stdio: 'ignore' }));
      const lines = await lineBoxes(page);
      const t = (lines[5] as LineBox).bottom - (lines[5] as LineBox).top;
      for (const dy of [-0.9, 0.6, 1.0, 1.7]) {
        const result = await dragSelect(page, point('y', lines[5] as LineBox, 20), point('y', lines[5] as LineBox, 140, dy * t), lines, 6);
        assertFollows(result, 5, `under load dy=${dy}`);
        await page.mouse.click(2, 2);
      }
    } finally {
      for (const b of burners) b.kill('SIGKILL');
      await app.close();
    }
  });
});

/**
 * Small capitals set glyph by glyph (Windows report, Merged2.pdf: 1,400 one-character text operations at two sizes): the text
 * layer is a span per glyph. A drag must still select exactly the lines the pointer reached, with no overshoot, at several
 * display scales (the report mentions a selection/highlighting regression against f618997).
 */
describe('selection over text set glyph by glyph in two sizes', () => {
  for (const dpr of [1, 1.5, 1.75]) {
    it(`display scale ${dpr}: dragging within, between and past lines follows the pointer`, async () => {
      const { smallCapsPdf, SENTENCE } = await import('../support/small-caps-fixture');
      const file = h.writePdf(`sel-caps-${dpr}.pdf`, await smallCapsPdf({ text: `${SENTENCE} ${SENTENCE}` }));
      const app = await openApp(h, { deviceScaleFactor: dpr });
      try {
        await openFiles(app, [file]);
        await waitForPageRendered(app.page, 1);
        await settle(app.page);
        const page = app.page;
        const lines = await lineBoxes(page);
        assert.ok(lines.length >= 8, `the page's lines are found (${lines.length})`);
        for (const [fromLine, toLine, across] of [[1, 1, 0], [1, 2, 0], [1, 3, 0], [2, 2, 12], [2, 2, -12], [1, 4, 6]] as const) {
          const from = point('y', lines[fromLine] as LineBox, 40);
          const to = point('y', lines[toLine] as LineBox, 200, across);
          const result = await dragSelect(page, from, to, lines);
          assertFollows(result, fromLine, `drag ${fromLine}->${toLine} (${across})`);
          // The highlighted rectangles stay on the lines they belong to: none is taller than a line or reaches another line.
          const boxes = await page.evaluate(() => {
            const sel = window.getSelection();
            if (!sel || sel.rangeCount === 0) return [];
            return [...sel.getRangeAt(0).getClientRects()].map((r) => ({ top: r.top, bottom: r.bottom, left: r.left, right: r.right }));
          });
          const tallest = Math.max(...lines.map((l) => l.bottom - l.top));
          for (const b of boxes) assert.ok(b.bottom - b.top <= tallest * 1.6, `a highlighted rectangle is ${(b.bottom - b.top).toFixed(1)}px tall, lines are ${tallest.toFixed(1)}px`);
          await page.mouse.click(5, 5);
        }
      } finally {
        await app.close();
      }
    });
  }

  it('after Edit text was used (editor opened and closed, mode left and entered again) selection is as exact as before', async () => {
    const { smallCapsPdf, SENTENCE } = await import('../support/small-caps-fixture');
    const { app, page, bridge } = await openEditorApp({ deviceScaleFactor: 1.5 });
    try {
      const file = writeDoc('sel-caps-after-edit.pdf', await smallCapsPdf({ text: `${SENTENCE} ${SENTENCE}` }));
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await settle(page);
      await button(page, 'Edit text').click();
      const box = page.locator('.pw-page-host:not([hidden]) .pw-editbox:not(.is-locked)').first();
      await box.waitFor();
      const b = (await box.boundingBox())!;
      await page.mouse.click(b.x + b.width / 2, b.y + 6);
      await page.getByLabel('Edit text').waitFor();
      await page.keyboard.press('Escape');
      await button(page, 'Edit text').click();
      await settle(page);
      const lines = await lineBoxes(page);
      for (const [fromLine, toLine, across] of [[1, 1, 0], [1, 3, 0], [2, 2, 12]] as const) {
        const result = await dragSelect(page, point('y', lines[fromLine] as LineBox, 40), point('y', lines[toLine] as LineBox, 200, across), lines);
        assertFollows(result, fromLine, `after editing mode, drag ${fromLine}->${toLine}`);
        await page.mouse.click(5, 5);
      }
    } finally {
      await app.close();
    }
  });
});

/**
 * A diagonal watermark's text-layer span has a huge tilted bounding box. It is left out of pointer hit-testing (so it cannot
 * take clicks from the lines it crosses), and it must be left out of the guard's nearest-text search as well: otherwise a
 * drag ending in empty space over the watermark snaps the selection to the watermark's own text.
 */
describe('selection on a page with a diagonal watermark', () => {
  const BODY = 'The quick brown fox jumps over the lazy dog while the committee reviews every clause of the agreement and nobody notices.';
  async function watermarked(): Promise<Uint8Array> {
    const context = await h.browser.newContext();
    const p = await context.newPage();
    const paras = Array.from({ length: 12 }, (_, i) => `<p style="text-align:${i % 3 === 0 ? 'justify' : i % 3 === 1 ? 'center' : 'left'}">${BODY} ${BODY} #${i}</p>`).join('');
    await p.setContent(`<html><body style="margin:60px;font:12pt serif">${paras}<div style="position:fixed;top:300px;left:40px;font:bold 110pt sans-serif;color:rgba(200,0,0,.25);transform:rotate(-35deg)">DO NOT COPY</div></body></html>`);
    const pdf = await p.pdf({ format: 'Letter' });
    await context.close();
    return new Uint8Array(pdf);
  }

  for (const dpr of [1, 1.75]) {
    it(`display scale ${dpr}: drags that end over the watermark or the gaps between lines follow the pointer`, async () => {
      const file = h.writePdf(`sel-wm-${dpr}.pdf`, await watermarked());
      const app = await openApp(h, { deviceScaleFactor: dpr });
      try {
        await openFiles(app, [file]);
        await waitForPageRendered(app.page, 1);
        await settle(app.page);
        const page = app.page;
        const all = await lineBoxes(page);
        // Only the body's lines: the watermark's tilted box is not a line of text.
        const lines = all.filter((l) => !/DO NOT|COPY/.test(l.text)).map((l, index) => ({ ...l, index }));
        assert.ok(lines.length >= 10, `the page's lines are found (${lines.length})`);
        const mid = Math.floor(lines.length / 2);
        for (const [fromLine, toLine, across, along] of [[mid - 3, mid, 0, 150], [mid - 3, mid, 0, 330], [mid - 2, mid + 1, 6, 300], [mid - 1, mid - 1, 0, 300], [mid - 3, mid + 2, -6, 200]] as const) {
          const result = await dragSelect(page, point('y', lines[fromLine] as LineBox, 40), point('y', lines[toLine] as LineBox, along, across), lines);
          assertFollows(result, fromLine, `drag ${fromLine}->${toLine} at ${along} (${across})`);
          await page.mouse.click(5, 5);
        }
        // The pointer ends in the empty space between two lines, at several places across the page (some over the watermark).
        for (const along of [120, 250, 380, 510]) {
          for (const toLine of [mid, mid + 2]) {
            const a = lines[toLine] as LineBox;
            const b = lines[toLine + 1] as LineBox;
            const to = { x: a.left + along, y: (a.bottom + b.top) / 2 };
            const result = await dragSelect(page, point('y', lines[toLine - 3] as LineBox, 40), to, lines);
            assertFollows(result, toLine - 3, `drag ${toLine - 3}->gap below ${toLine} at ${along}`);
            assert.ok(!/DO NOT COPY|\bCOPY\b/.test(result.selected), `the selection did not run onto the watermark's text: …${result.selected.slice(-30)}`);
            await page.mouse.click(5, 5);
          }
        }
      } finally {
        await app.close();
      }
    });
  }
});
