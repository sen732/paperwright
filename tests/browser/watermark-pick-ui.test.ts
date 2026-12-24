/**
 * Remove watermark by clicking it, in the application, with real pointer events: the mode starts at once (no document search,
 * no "Looking for watermarks…"), hovering outlines the exact shape under the pointer (a turned outline for turned text, and
 * nothing at a point that is only inside its bounding box), clicking selects, Shift+click adds, overlapping objects are offered
 * in a list to choose from, the live preview shows the page without the selection, and removal works for the selection, for
 * matches on the page and in the whole document, for one place or every place a shared drawing group is drawn, through nested
 * forms, on a page shown turned, after zooming, with Undo, Redo, Save and reopening the saved file in a fresh application.
 * Every saved file is checked independently: qpdf, the words gone from the file, and a render compared with a twin document
 * built without the watermark.
 */

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { Page } from 'playwright';
import { PDFDocument, PDFName, type PDFRef, StandardFonts } from 'pdf-lib';
import { assertValidPdf } from '../support/edit-assertions';
import { differingPixels, renderPages } from '../support/page-render';
import { assertUnrecoverable, extractedText, fileText } from '../support/recovery';
import { button, expectDirty, onDisk, openEditorApp, openOnDisk, useHarness, writeDoc } from './editor-app';
import { startHarness, waitForPageRendered, type Harness } from './harness';

let h: Harness;
before(async () => {
  h = await startHarness();
  useHarness(h);
});
after(async () => {
  await h?.close();
});

const N = PDFName.of;
const WM = 'DRAFTCOPY';
const flat = (s: string): string => s.replace(/\s+/g, '');

/** Pages with body text and a red translucent 45° text watermark; `under` draws the watermark first, beneath the body. */
async function plain(marks: boolean[], opts: { under?: boolean; rotate?: number; second?: boolean; scan?: boolean } = {}): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const ctx = doc.context;
  const gs = ctx.register(ctx.obj({ Type: 'ExtGState', ca: 0.3 }));
  const scan = opts.scan ? ctx.register(ctx.flateStream(new Uint8Array(4 * 4 * 3).fill(235), { Type: 'XObject', Subtype: 'Image', Width: 4, Height: 4, ColorSpace: 'DeviceRGB', BitsPerComponent: 8 } as never)) : null;
  marks.forEach((m, i) => {
    const page = doc.addPage([300, 400]);
    if (opts.rotate) page.setRotation({ type: 'degrees', angle: opts.rotate } as never);
    page.node.set(N('Resources'), ctx.obj({ Font: { F1: font.ref }, ExtGState: { GS0: gs }, ...(scan ? { XObject: { Scan: scan } } : {}) } as never));
    const body = opts.under ? 'BT /F1 14 Tf 20 200 Td (Underneath words stay) Tj ET' : `BT /F1 12 Tf 20 200 Td (Body text of page ${i + 1} stays) Tj ET`;
    const wm = m ? (opts.under ? `q /GS0 gs 1 0 0 rg BT /F1 40 Tf 1 0 0 1 20 190 Tm (${WM}) Tj ET Q` : `q /GS0 gs 1 0 0 rg BT /F1 40 Tf 0.7071 0.7071 -0.7071 0.7071 60 80 Tm (${WM}) Tj ET Q`) : '';
    const second = m && opts.second ? 'q /GS0 gs 0 0 1 rg BT /F1 24 Tf 1 0 0 1 40 330 Tm (SECONDMARK) Tj ET Q' : '';
    const parts = [scan ? 'q 300 0 0 400 0 0 cm /Scan Do Q' : '', ...(opts.under ? [wm, body] : [body, wm]), second];
    page.node.set(N('Contents'), ctx.register(ctx.flateStream(parts.filter(Boolean).join('\n'))));
  });
  return doc.save({ useObjectStreams: false });
}

/** Three pages drawing one template form: a letterhead and, one level further down, a footer form with the watermark. */
async function templated(marks: boolean[]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const ctx = doc.context;
  const gs = ctx.register(ctx.obj({ Type: 'ExtGState', ca: 0.3 }));
  const res = { Font: { F1: font.ref }, ExtGState: { GS0: gs } };
  const form = (content: string, resources: Record<string, unknown>): PDFRef => ctx.register(ctx.flateStream(content, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 300, 400], Resources: ctx.obj(resources as never) } as never));
  const make = (m: boolean): PDFRef => {
    const inner = form(`BT /F1 10 Tf 20 20 Td (Inner footer) Tj ET\n${m ? `q /GS0 gs 1 0 0 rg BT /F1 36 Tf 0.7071 0.7071 -0.7071 0.7071 40 60 Tm (${WM}) Tj ET Q` : ''}`, res);
    return form('BT /F1 14 Tf 20 380 Td (Letterhead Company Ltd) Tj ET\nq /In Do Q', { ...res, XObject: { In: inner } });
  };
  const withMark = make(true);
  const without = marks.every(Boolean) ? null : make(false);
  marks.forEach((m, i) => {
    const page = doc.addPage([300, 400]);
    page.node.set(N('Resources'), ctx.obj({ Font: { F1: font.ref }, XObject: { Tpl: m ? withMark : without! } } as never));
    page.node.set(N('Contents'), ctx.register(ctx.flateStream(`BT /F1 12 Tf 20 300 Td (Body of page ${i + 1}) Tj ET\n/Tpl Do`)));
  });
  return doc.save({ useObjectStreams: false });
}

const pageEl = (page: Page, n: number) => page.locator(`.pw-page-host:not([hidden]) .pw-page[data-page="${n}"]`);

/** Screen point of a point in the page's own coordinates (300 × 400 pages; `rotate` 90 shows the page turned). */
async function at(page: Page, n: number, x: number, y: number, rotate = 0): Promise<{ x: number; y: number }> {
  const el = pageEl(page, n);
  await el.scrollIntoViewIfNeeded();
  const where = async (): Promise<{ x: number; y: number }> => {
    const box = (await el.boundingBox())!;
    const [w, dx, dy] = rotate === 90 ? [400, y, x] : [300, x, 400 - y];
    const scale = box.width / w;
    return { x: box.x + dx * scale, y: box.y + dy * scale };
  };
  // pages are shown fit to width, so the point may be below the window: scroll the viewer with the wheel until it shows
  const view = await el.evaluate((node) => {
    for (let e: HTMLElement | null = node.parentElement; e; e = e.parentElement) {
      const style = getComputedStyle(e);
      if (/(auto|scroll)/.test(style.overflowY) && e.scrollHeight > e.clientHeight) {
        const r = e.getBoundingClientRect();
        return { top: r.top, bottom: r.bottom };
      }
    }
    return { top: 0, bottom: window.innerHeight };
  });
  for (let i = 0; i < 8; i++) {
    const p = await where();
    if (p.y > view.top + 30 && p.y < view.bottom - 30) return p;
    await page.mouse.move(p.x, (view.top + view.bottom) / 2);
    await page.mouse.wheel(0, p.y - (view.top + view.bottom) / 2);
    await page.waitForTimeout(250);
  }
  return where();
}
/** A point on the glyphs of the 45° watermark: `u` points along the baseline, `v` up from it, from its origin. */
const onTurned = (ox: number, oy: number, u: number, v: number): [number, number] => [ox + 0.7071 * u - 0.7071 * v, oy + 0.7071 * u + 0.7071 * v];

async function until(page: Page, check: () => Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await page.waitForTimeout(50);
  }
  const notices = await page.locator('.pw-notice').allTextContents().catch(() => []);
  assert.fail(`timed out waiting for ${what}; notices: ${JSON.stringify(notices)}`);
}
const layers = (page: Page) => page.locator('.pw-page-host:not([hidden]) .pw-wmlayer');
const hoverPolys = (page: Page) => page.locator('.pw-page-host:not([hidden]) .pw-wm-hover');
const selectedPolys = (page: Page) => page.locator('.pw-page-host:not([hidden]) .pw-wm-selected');
const panel = (page: Page) => page.getByTestId('wm-pick-panel');
const selectedText = async (page: Page): Promise<string> => ((await panel(page).locator('.pw-wm-selected-list').count()) > 0 ? panel(page).locator('.pw-wm-selected-list').innerText() : '');

/** Reddish pixels (the watermark is red at 30%) in a canvas. */
const pinkIn = (page: Page, selector: string) =>
  page.evaluate((sel) => {
    const c = document.querySelector<HTMLCanvasElement>(sel);
    if (!c || c.width === 0) return -1;
    const d = c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data;
    let n = 0;
    for (let i = 0; i < d.length; i += 4) if (d[i]! > 200 && d[i + 1]! < 215 && d[i + 2]! < 215 && d[i]! - d[i + 1]! > 25) n++;
    return n;
  }, selector);

const sameAs = (a: Uint8Array, b: Uint8Array): void => {
  const x = renderPages(a);
  const y = renderPages(b);
  assert.equal(x.length, y.length);
  x.forEach((p, i) => assert.equal(differingPixels(p, y[i]!), 0, `page ${i + 1} renders like the document that never had the watermark`));
};

const PAGE1_CANVAS = '.pw-page-host:not([hidden]) .pw-page[data-page="1"] canvas.pw-page-canvas';
/** A fingerprint of every pixel of a canvas. */
const canvasPrint = (page: Page, selector: string) =>
  page.evaluate((sel) => {
    const c = document.querySelector<HTMLCanvasElement>(sel)!;
    const d = c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data;
    let h = 0;
    for (let i = 0; i < d.length; i++) h = (Math.imul(h, 31) + d[i]!) | 0;
    return `${c.width}x${c.height}:${h}`;
  }, selector);

async function enterMode(page: Page): Promise<void> {
  await button(page, 'Remove watermark').click();
  await panel(page).waitFor();
  await until(page, async () => (await layers(page).count()) > 0, 'the selection layer');
}

describe('Remove watermark by clicking it', () => {
  it('starts at once, outlines the exact shape, selects by click, previews, removes everywhere it matches, undo/redo/save/reopen', async () => {
    const file = writeDoc('wm-pick.pdf', await plain([true, true, true]));
    const first = await openEditorApp();
    try {
      const { app, page, bridge } = first;
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await enterMode(page);
      assert.equal(await page.getByTestId('remove-watermark-dialog').count(), 0, 'no dialog opens');
      assert.ok(!(await page.locator('body').innerText()).includes('Looking for watermarks'), 'nothing is searched');
      assert.equal(await button(page, 'Find watermarks automatically…').count(), 1, 'the automatic search is offered as an option');

      // zoom in first: outlines are in page units and must follow
      await page.getByTitle('Zoom in (Ctrl++)').click();
      await waitForPageRendered(page, 1);
      await until(page, async () => (await layers(page).count()) > 0, 'the layer after zooming');

      // inside the watermark's bounding box but off its turned outline: nothing is outlined
      const off = await at(page, 1, 220, 100);
      await page.mouse.move(off.x, off.y);
      await page.waitForTimeout(100);
      assert.equal(await hoverPolys(page).count(), 0, 'a point off the turned text is not part of it');

      const [wx, wy] = onTurned(60, 80, 60, 12);
      const p = await at(page, 1, wx, wy);
      await page.mouse.move(p.x, p.y);
      await until(page, async () => (await hoverPolys(page).count()) === 1, 'the hover outline');
      const pts = (await hoverPolys(page).getAttribute('points'))!.split(' ').map((s) => s.split(',').map(Number) as [number, number]);
      assert.equal(pts.length, 4);
      const [a, b] = pts as [[number, number], [number, number]];
      assert.ok(Math.abs(a[0] - b[0]) > 5 && Math.abs(a[1] - b[1]) > 5, `the outline is turned with the text: ${JSON.stringify(pts)}`);

      await page.mouse.click(p.x, p.y);
      await until(page, async () => (await selectedPolys(page).count()) === 1, 'the selection outline');
      const listed = await selectedText(page);
      assert.match(listed, new RegExp(WM));
      assert.match(listed, /turned 45°/);
      assert.match(listed, /30% opaque/);

      // selecting changes nothing: the watermark stays drawn on the page, and no preview is shown until asked for
      assert.equal(await page.getByTestId('wm-live-preview').count(), 0, 'no preview until asked for');
      const before = await pinkIn(page, PAGE1_CANVAS);
      assert.ok(before > 50, `the selected watermark is still drawn on the page (${before} red pixels)`);
      // the preview, on request, is drawn in the panel, not over the page; the watermark's red ink is gone from it
      await panel(page).getByRole('checkbox', { name: 'Show preview of the result' }).check();
      await page.getByTestId('wm-live-preview').waitFor();
      assert.equal(await page.locator('.pw-page [data-testid="wm-live-preview"]').count(), 0, 'the preview is not laid over the page');
      await until(page, async () => (await pinkIn(page, '[data-testid="wm-live-preview"]')) === 0 && (await page.getByTestId('wm-live-preview').evaluate((c) => (c as HTMLCanvasElement).width > 50)), 'the preview to draw');
      assert.equal(await pinkIn(page, PAGE1_CANVAS), before, 'the page itself is unchanged while previewing');
      await expectDirty(page, false);

      await until(page, async () => /Matching in the whole document \(3 on 3 pages\)/.test(await panel(page).innerText()), 'the document-wide count');
      await panel(page).getByRole('radio', { name: /Matching in the whole document/ }).check();
      await button(page, 'Remove matching in document').click();
      await expectDirty(page, true);
      await until(page, async () => (await selectedPolys(page).count()) === 0 && (await page.getByTestId('wm-live-preview').count()) === 0, 'the selection and preview to clear');
      assert.ok(await panel(page).isVisible(), 'the mode stays on for more removals');

      await button(page, 'Undo').click();
      await expectDirty(page, false);
      await button(page, 'Redo').click();
      await expectDirty(page, true);
      await button(page, 'Save').click();
      await expectDirty(page, false);
      const saved = await onDisk(file);
      await assertValidPdf(saved, 3, 'removed by clicking');
      await assertUnrecoverable(saved, WM, 'removed throughout the document by clicking');
      assert.ok(flat(extractedText(saved)).includes('Bodytextofpage3stays'));
      sameAs(saved, await plain([false, false, false]));
      assert.deepEqual(app.problems, []);
    } finally {
      await first.app.close();
    }

    const second = await openEditorApp();
    try {
      const { app, page, bridge } = second;
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await enterMode(page);
      const [wx, wy] = onTurned(60, 80, 60, 12);
      const p = await at(page, 1, wx, wy);
      await page.mouse.click(p.x, p.y);
      await page.waitForTimeout(300);
      assert.ok(!(await selectedText(page)).includes(WM), 'the reopened file has nothing left to select there');
      const body = await at(page, 1, 40, 203);
      await page.mouse.click(body.x, body.y);
      await until(page, async () => /Body text of page 1 stays/.test(await selectedText(page)), 'the body text to be selectable');
      assert.deepEqual(app.problems, []);
    } finally {
      await second.app.close();
    }
  });

  for (const scale of [1, 1.5]) {
    it(`regression (Windows, 24a47c3): selecting a picture or shape among overlapping ones keeps it drawn and the document unchanged (device scale ${scale})`, async () => {
      // a large photo, a smaller picture on it, and three shapes, all overlapping at one point
      const build = async (): Promise<Uint8Array> => {
        const doc = await PDFDocument.create();
        const ctx = doc.context;
        const px = (w: number, h: number, rgb: [number, number, number]): PDFRef => {
          const data = new Uint8Array(w * h * 3);
          for (let i = 0; i < w * h; i++) data.set(rgb, i * 3);
          return ctx.register(ctx.flateStream(data, { Type: 'XObject', Subtype: 'Image', Width: w, Height: h, ColorSpace: 'DeviceRGB', BitsPerComponent: 8 } as never));
        };
        const page = doc.addPage([300, 400]);
        page.node.set(N('Resources'), ctx.obj({ XObject: { Photo: px(60, 34, [40, 120, 200]), Logo: px(25, 24, [220, 40, 40]) } } as never));
        page.node.set(N('Contents'), ctx.register(ctx.flateStream(['q 0.95 0.9 0.6 rg 20 120 260 200 re f Q', 'q 200 0 0 113 50 150 cm /Photo Do Q', 'q 0 0.6 0 RG 3 w 60 160 120 80 re S Q', 'q 80 0 0 77 90 190 cm /Logo Do Q', 'q 0.2 0.2 0.2 rg 100 200 30 30 re f Q'].join('\n'))));
        return doc.save({ useObjectStreams: false });
      };
      const original = await build();
      const file = writeDoc(`wm-pictures-${scale}.pdf`, original);
      const { app, page, bridge } = await openEditorApp({ deviceScaleFactor: scale });
      try {
        await openOnDisk(page, bridge, [file], 1);
        await waitForPageRendered(page, 1);
        await enterMode(page);
        const p = await at(page, 1, 105, 215);
        await page.mouse.move(p.x, p.y);
        await page.waitForTimeout(200);
        const untouched = await canvasPrint(page, PAGE1_CANVAS);
        await page.mouse.click(p.x, p.y);
        const stack = page.getByTestId('wm-stack');
        await stack.waitFor();
        const entries = stack.getByRole('button');
        assert.equal(await entries.count(), 5, await stack.innerText());
        for (let i = 0; i < 5; i++) {
          await entries.nth(i).click();
          await until(page, async () => (await selectedPolys(page).count()) === 1, `outline of choice ${i + 1}`);
          await page.waitForTimeout(400);
          assert.equal(await canvasPrint(page, PAGE1_CANVAS), untouched, `choice ${i + 1} (${await entries.nth(i).innerText()}): the page is drawn exactly as before`);
          assert.equal(await page.locator('.pw-page canvas').count(), 1, 'nothing is laid over the page');
          await expectDirty(page, false);
        }
        // the photo is ordinary content: selected only, and said so
        await stack.getByRole('button', { name: /Picture: picture 60×34/ }).click();
        await page.getByTestId('wm-ordinary').waitFor();
        assert.equal(await page.getByTestId('wm-ordinary').innerText(), 'This does not look like a watermark (opaque, upright picture). It is only selected; nothing changes unless you press Remove.');
        await panel(page).getByRole('checkbox', { name: 'Show preview of the result' }).check();
        await page.getByTestId('wm-live-preview').waitFor();
        await page.waitForTimeout(500);
        assert.equal(await canvasPrint(page, PAGE1_CANVAS), untouched, 'previewing leaves the page as it is');
        await page.keyboard.press('Escape');
        await until(page, async () => (await selectedPolys(page).count()) === 0, 'Esc to clear');
        await expectDirty(page, false);
        await button(page, 'Done').click();
        assert.ok(Buffer.from(await onDisk(file)).equals(Buffer.from(original)), 'the file on disk is untouched');
        assert.deepEqual(app.problems, []);
      } finally {
        await app.close();
      }
    });
  }

  it('overlapping objects: the topmost is picked, and the list under the pointer lets the reader choose the watermark beneath', async () => {
    const file = writeDoc('wm-under.pdf', await plain([true], { under: true }));
    const { app, page, bridge } = await openEditorApp();
    try {
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await enterMode(page);
      const p = await at(page, 1, 40, 203);
      await page.mouse.click(p.x, p.y);
      const stack = page.getByTestId('wm-stack');
      await stack.waitFor();
      assert.match(await stack.innerText(), /2 objects here/);
      assert.match(await selectedText(page), /Underneath words stay/, 'the body text is on top, so it is picked first');
      await stack.getByRole('button', { name: new RegExp(WM) }).click();
      await until(page, async () => (await selectedText(page)).includes(WM) && !(await selectedText(page)).includes('Underneath'), 'the watermark beneath to be chosen');
      await button(page, 'Remove selected').click();
      await expectDirty(page, true);
      await button(page, 'Save').click();
      await expectDirty(page, false);
      const saved = await onDisk(file);
      await assertValidPdf(saved, 1, 'overlap');
      assert.ok(!fileText(saved).includes(WM));
      assert.ok(flat(extractedText(saved)).includes('Underneathwordsstay'));
      sameAs(saved, await plain([false], { under: true }));
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('nested shared form: one place only, then every place; the letterhead and footer stay', async () => {
    const file = writeDoc('wm-nested.pdf', await templated([true, true, true]));
    const { app, page, bridge } = await openEditorApp();
    try {
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await enterMode(page);
      const [wx, wy] = onTurned(40, 60, 60, 10);
      const p = await at(page, 1, wx, wy);
      await page.mouse.click(p.x, p.y);
      await until(page, async () => (await selectedText(page)).includes(WM), 'the watermark inside the forms');
      assert.match(await selectedText(page), /inside a drawing group/);
      assert.match(await page.getByTestId('wm-stack').innerText(), /2 levels down/, 'the list names the groups it is inside');
      await until(page, async () => /drawn in 3 places/.test(await panel(page).innerText()), 'the shared-group choice');
      assert.ok(await panel(page).getByRole('radio', { name: 'Only where I clicked' }).isChecked());
      await button(page, 'Remove selected').click();
      await expectDirty(page, true);
      await button(page, 'Save').click();
      await expectDirty(page, false);
      const once = await onDisk(file);
      await assertValidPdf(once, 3, 'one place');
      sameAs(once, await templated([false, true, true]));

      await pageEl(page, 2).scrollIntoViewIfNeeded();
      await waitForPageRendered(page, 2);
      await until(page, async () => (await page.locator('.pw-page-host:not([hidden]) .pw-wmlayer[data-page="2"]').count()) === 1, 'the layer on page 2');
      const q = await at(page, 2, wx, wy);
      await page.mouse.click(q.x, q.y);
      await until(page, async () => (await selectedText(page)).includes(WM), 'the watermark on page 2');
      await until(page, async () => /drawn in 2 places/.test(await panel(page).innerText()), 'the remaining shared uses');
      await panel(page).getByRole('radio', { name: 'Everywhere it is drawn' }).check();
      await button(page, 'Remove selected').click();
      await expectDirty(page, true);
      await button(page, 'Save').click();
      await expectDirty(page, false);
      const all = await onDisk(file);
      await assertValidPdf(all, 3, 'every place');
      await assertUnrecoverable(all, WM, 'nested shared form');
      const text = flat(extractedText(all));
      assert.ok(text.includes('LetterheadCompanyLtd') && text.includes('Innerfooter'));
      sameAs(all, await templated([false, false, false]));
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('a page shown turned, over a scan: the scan cannot be removed (and says why), Shift+click selects two marks, both go', async () => {
    const file = writeDoc('wm-turned.pdf', await plain([true], { rotate: 90, second: true, scan: true }));
    const { app, page, bridge } = await openEditorApp();
    try {
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await enterMode(page);
      // only the scan is at this point
      const blank = await at(page, 1, 280, 30, 90);
      await page.mouse.click(blank.x, blank.y);
      await until(page, async () => /Cannot be removed: this is one opaque picture/.test(await panel(page).innerText()), 'the scan explanation');
      assert.ok(await button(page, 'Remove selected').isDisabled(), 'the scan cannot be removed');

      const [wx, wy] = onTurned(60, 80, 60, 12);
      // each point is found just before its click: finding one can scroll the page, which moves a point found earlier
      const p1 = await at(page, 1, wx, wy, 90);
      await page.mouse.click(p1.x, p1.y);
      await until(page, async () => (await selectedText(page)).includes(WM), 'the first mark');
      const p2 = await at(page, 1, 80, 338, 90);
      await page.keyboard.down('Shift');
      await page.mouse.click(p2.x, p2.y);
      await page.keyboard.up('Shift');
      await until(page, async () => (await selectedText(page)).includes('SECONDMARK') && (await selectedText(page)).includes(WM), 'both marks');
      assert.equal(await selectedPolys(page).count(), 2);
      await until(page, async () => !(await button(page, 'Remove selected').isDisabled()), 'Remove to be available');
      await button(page, 'Remove selected').click();
      await expectDirty(page, true);
      await button(page, 'Save').click();
      await expectDirty(page, false);
      const saved = await onDisk(file);
      await assertValidPdf(saved, 1, 'turned page');
      const raw = fileText(saved);
      assert.ok(!raw.includes(WM) && !raw.includes('SECONDMARK'));
      sameAs(saved, await plain([false], { rotate: 90, scan: true }));
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });
});
