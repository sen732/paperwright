/**
 * Selecting in Remove watermark must not make the selection vanish (owner's report on Windows, 2026-12-13, build 24a47c3: after
 * choosing an object from the overlap list it disappeared from the page, because the removal preview was laid over the page at
 * once). Real Electron on Windows, display scales 1 and 1.5: a page with an ordinary photograph, a smaller picture on it,
 * filled shapes over both and body text. Hover outlines; click; choose each object from the list under the pointer. After
 * choosing, what the reader sees in the object's area is what was there before (a screenshot compared with one taken before
 * entering the mode, inside the object away from its outline), the selection outline is drawn, the document is not marked
 * changed, and the file on disk is byte for byte the same. The preview appears only when the reader asks for it, in the panel
 * (never over the page), and goes when they switch it off. A photograph is not offered as a watermark: the panel says it does not look like one. Leaving the mode without
 * removing leaves the document unchanged.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { PDFDocument, PDFName, StandardFonts } from 'pdf-lib';
import { button, capture, closeApp, launch, openFile, pageSel, sha, suite, waitDirty, type Running } from './windows-support';

const N = PDFName.of;

/** Big photo (noise, 400×300 pt at 100,380), small picture on it (120×120 at 140,420), two filled shapes, body text. */
async function fixture(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const ctx = doc.context;
  let seed = 7;
  const rnd = (): number => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) >>> 16) & 0xff;
  const photo = new Uint8Array(200 * 150 * 3);
  for (let i = 0; i < photo.length; i += 3) {
    const v = rnd();
    photo[i] = 40 + (v >> 1);
    photo[i + 1] = 90 + (v >> 2);
    photo[i + 2] = 160 - (v >> 2);
  }
  const small = new Uint8Array(64 * 64 * 3);
  for (let y = 0; y < 64; y++) for (let x = 0; x < 64; x++) small.set(((x >> 3) + (y >> 3)) % 2 ? [250, 200, 30] : [30, 30, 30], (y * 64 + x) * 3);
  const img = (px: Uint8Array, w: number, h: number) => ctx.register(ctx.flateStream(px, { Type: 'XObject', Subtype: 'Image', Width: w, Height: h, ColorSpace: 'DeviceRGB', BitsPerComponent: 8 } as never));
  const page = doc.addPage([612, 792]);
  page.node.set(N('Resources'), ctx.obj({ Font: { F1: font.ref }, XObject: { Photo: img(photo, 200, 150), Small: img(small, 64, 64) } } as never));
  page.node.set(N('Contents'), ctx.register(ctx.flateStream([
    'BT /F1 14 Tf 72 720 Td (Body text above the photograph stays.) Tj ET',
    'q 400 0 0 300 100 380 cm /Photo Do Q',
    'q 120 0 0 120 140 420 cm /Small Do Q',
    'q 0.2 0.7 0.3 rg 120 400 260 40 re f Q',
    'q 0.9 0.4 0.1 rg 330 600 120 60 re f Q',
    'BT /F1 12 Tf 72 340 Td (Caption under the photograph.) Tj ET',
  ].join('\n'))));
  return doc.save({ useObjectStreams: false });
}

const panel = (r: Running) => r.window.getByTestId('wm-pick-panel');
const layers = (r: Running) => r.window.locator('.pw-page-host:not([hidden]) .pw-wmlayer');
const selectedPolys = (r: Running) => r.window.locator('.pw-page-host:not([hidden]) .pw-wm-selected');
const previewCanvas = (r: Running) => r.window.getByTestId('wm-live-preview');

async function until(r: Running, check: () => Promise<boolean>, what: string, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return;
    await r.window.waitForTimeout(100);
  }
  assert.fail(`timed out waiting for ${what}`);
}

async function pagePoint(r: Running, x: number, y: number): Promise<{ x: number; y: number }> {
  const box = await r.window.locator(pageSel(1)).boundingBox();
  assert.ok(box, 'page 1 is shown');
  const s = box.width / 612;
  return { x: box.x + x * s, y: box.y + (792 - y) * s };
}

/** Screenshot of a page-point rectangle (x0,y0)–(x1,y1), as raw PNG bytes. */
async function shot(r: Running, x0: number, y0: number, x1: number, y1: number): Promise<Buffer> {
  const a = await pagePoint(r, x0, y1);
  const b = await pagePoint(r, x1, y0);
  return r.window.screenshot({ clip: { x: a.x, y: a.y, width: b.x - a.x, height: b.y - a.y } });
}

/**
 * How different two screenshots of the same patch look, robust to a small change of zoom (the panel grows when a hint is shown,
 * and Fit page then draws the page a little larger): the distance between their average colours plus the difference of their
 * texture (standard deviation of brightness), out of 1. An object shown in both scores near 0; an object gone (white page)
 * scores high.
 */
async function changed(r: Running, a: Buffer, b: Buffer): Promise<number> {
  return (await r.window.evaluate(`(async () => {
    const stats = async (b64) => {
      const i = new Image(); i.src = 'data:image/png;base64,' + b64; await i.decode();
      const c = document.createElement('canvas'); c.width = i.width; c.height = i.height;
      const g = c.getContext('2d'); g.drawImage(i, 0, 0);
      const d = g.getImageData(0, 0, c.width, c.height).data;
      let r = 0, gg = 0, bb = 0, l = 0, l2 = 0; const n = d.length / 4;
      for (let k = 0; k < d.length; k += 4) { r += d[k]; gg += d[k + 1]; bb += d[k + 2]; const y = (d[k] + d[k + 1] + d[k + 2]) / 3; l += y; l2 += y * y; }
      return { r: r / n, g: gg / n, b: bb / n, sd: Math.sqrt(Math.max(0, l2 / n - (l / n) ** 2)) };
    };
    const x = await stats('${a.toString('base64')}'), y = await stats('${b.toString('base64')}');
    return (Math.hypot(x.r - y.r, x.g - y.g, x.b - y.b) + Math.abs(x.sd - y.sd)) / 255;
  })()`)) as number;
}

describe('real Electron on Windows: selecting in Remove watermark keeps the object visible and changes nothing', suite, () => {
  let dir: string;
  let run: Running | undefined;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-win-wmvis-'));
  });
  after(async () => {
    await closeApp(run);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  for (const scale of [1, 1.5]) {
    it(`display scale ${scale}: choose the photo, the small picture and a shape from the overlap list; each stays visible, outlined, nothing changed`, async () => {
      const file = path.join(dir, `visible-${scale}.pdf`);
      fs.writeFileSync(file, await fixture());
      const hash = sha(file);
      run = await launch(scale);
      try {
        await capture(run, `wm-visible-${scale}`, async () => {
          const r = run as Running;
          await openFile(r, file, 1);
          await button(r.window, 'Fit page').click();
          await r.window.waitForSelector(`${pageSel(1)} canvas`, { timeout: 30_000 });
          await r.window.waitForTimeout(800);
          // patches well inside each object, away from every outline: photo only, small picture only, green shape only
          const patches: Record<'photo' | 'small' | 'shape', [number, number, number, number]> = { photo: [420, 470, 480, 560], small: [170, 470, 230, 520], shape: [300, 408, 360, 432] };
          const beforeShots = {
            photo: await shot(r, ...patches.photo),
            small: await shot(r, ...patches.small),
            shape: await shot(r, ...patches.shape),
          };

          await button(r.window, 'Remove watermark').click();
          await panel(r).waitFor({ timeout: 10_000 });
          await until(r, async () => (await layers(r).count()) > 0, 'the selection layer');

          // where the photo, the small picture and the green shape overlap
          const p = await pagePoint(r, 200, 420);
          const view = (await r.window.evaluate('({ w: innerWidth, h: innerHeight })')) as { w: number; h: number };
          assert.ok(p.y < view.h - 10, `the point is on screen at scale ${scale}`);
          await r.window.mouse.move(p.x - 30, p.y - 30);
          await r.window.mouse.move(p.x, p.y, { steps: 4 });
          await until(r, async () => (await r.window.locator('.pw-page-host:not([hidden]) .pw-wm-hover').count()) > 0, 'a hover outline');
          await r.window.mouse.click(p.x, p.y);
          const stack = r.window.getByTestId('wm-stack');
          await stack.waitFor({ timeout: 10_000 });
          const items = await stack.getByRole('button').allInnerTexts();
          assert.ok(items.length >= 3, `the list offers the objects under the pointer: ${JSON.stringify(items)}`);

          for (const [label, which] of [[/Picture.*200\s*[×x]\s*150/, 'photo'], [/Picture.*64\s*[×x]\s*64/, 'small'], [/Shape/, 'shape']] as const) {
            await stack.getByRole('button', { name: label }).first().click();
            await until(r, async () => (await selectedPolys(r).count()) > 0, `the ${which} to be selected`);
            await r.window.waitForTimeout(1500); // time for a preview to be worked out and drawn, if one were shown
            assert.equal(await previewCanvas(r).count(), 0, `selecting the ${which} does not lay a preview over the page`);
            const now = await shot(r, ...patches[which]);
            const diff = await changed(r, beforeShots[which], now);
            // the selection outline lays a 10 % red tint over the object (about 0.08 here); an object gone to white page scores above 0.5
            assert.ok(diff < 0.2, `the ${which} is still shown where it was after selecting it (difference ${diff.toFixed(3)})`);
            await waitDirty(r.window, false);
            assert.equal(sha(file), hash, 'the file on disk is unchanged');
            if (which === 'photo') {
              const text = await panel(r).innerText();
              assert.ok(!/marked as a watermark/i.test(text), `an ordinary photograph is not called a watermark: ${text}`);
              const hint = r.window.getByTestId('wm-ordinary');
              await hint.waitFor({ timeout: 5_000 });
              assert.match(await hint.innerText(), /does not look like a watermark \(opaque, upright picture\)/, 'the reader is told the photograph is not watermark-like');
            }
          }

          // the preview, when asked for, shows the result; switched off, the page is the page again
          const box = panel(r).getByRole('checkbox', { name: /Show preview of the result/ });
          await box.check();
          await previewCanvas(r).waitFor({ state: 'attached', timeout: 20_000 });
          assert.equal(await previewCanvas(r).evaluate((c) => !!c.closest('[data-testid="wm-pick-panel"]')), true, 'the preview is drawn in the panel, not over the page');
          const still = await changed(r, beforeShots.shape, await shot(r, ...patches.shape));
          assert.ok(still < 0.2, `with the preview on, the page itself still shows the selected shape (difference ${still.toFixed(3)})`);
          await box.uncheck();
          await until(r, async () => (await previewCanvas(r).count()) === 0, 'the preview to go');

          await button(r.window, 'Done').click();
          await waitDirty(r.window, false);
          assert.equal(sha(file), hash, 'leaving the mode without removing changes nothing');
          assert.deepEqual(r.problems, []);
        });
      } finally {
        await closeApp(run);
        run = undefined;
      }
    });
  }
});
