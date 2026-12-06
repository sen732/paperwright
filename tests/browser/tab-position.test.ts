/**
 * A document keeps the reader's place when its tab is hidden and shown again. A hidden tab's viewer has no size; the
 * browser may reset its scroll offset and deliver scroll or resize events for it, and those must never be taken for the
 * reader moving. (Regression: switching back could land on a different page, and reliably did under CPU load.)
 */

import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import os from 'node:os';
import { after, before, describe, it } from 'node:test';
import type { Page } from 'playwright';
import { openApp, openFiles, startHarness, waitForPageRendered, type Harness } from './harness';
import { makeMultiPagePdf, makeTextPdf } from '../support/fixtures';

let h: Harness;
let multi: string;
let other: string;
before(async () => {
  h = await startHarness();
  multi = h.writePdf('position-multi.pdf', await makeMultiPagePdf(12));
  other = h.writePdf('position-other.pdf', await makeTextPdf(['other']));
});
after(async () => {
  await h?.close();
});

const tab = (page: Page, name: string) => page.click(`[role="tab"]:has-text("${name}")`);
const pageInput = (page: Page) => page.evaluate(() => (document.querySelector('input[aria-label="Page number"]') as HTMLInputElement).value);
const scrollTop = (page: Page) => page.evaluate(() => (document.querySelector('.pw-page-host:not([hidden]) .pw-scroller') as HTMLElement).scrollTop);

async function openAtPage5() {
  const app = await openApp(h);
  await openFiles(app, [multi, other]);
  await app.page.waitForFunction(() => document.querySelectorAll('[role="tab"]').length === 2);
  await tab(app.page, 'position-multi.pdf');
  await waitForPageRendered(app.page, 1);
  await app.page.click('.pw-thumb-host:not([hidden]) .pw-thumb[data-page="5"]');
  await app.page.waitForFunction(() => (document.querySelector('input[aria-label="Page number"]') as HTMLInputElement).value === '5');
  await app.page.waitForTimeout(300);
  return app;
}

describe('the reader keeps their place across tab switches', () => {
  it('returns to the same page and the same scroll offset', async () => {
    const app = await openAtPage5();
    try {
      const before = await scrollTop(app.page);
      for (let i = 0; i < 4; i++) {
        await tab(app.page, 'position-other.pdf');
        await app.page.waitForTimeout(150);
        await tab(app.page, 'position-multi.pdf');
        await app.page.waitForTimeout(400);
        assert.equal(await pageInput(app.page), '5', `page after switch ${i + 1}`);
        assert.ok(Math.abs((await scrollTop(app.page)) - before) <= 2, `scroll offset after switch ${i + 1}: ${await scrollTop(app.page)} vs ${before}`);
      }
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('a scroll event delivered to the hidden tab (the browser resetting it) does not move the reader', async () => {
    const app = await openAtPage5();
    try {
      const before = await scrollTop(app.page);
      await app.page.evaluate(() => ((window as unknown as { __hidden: Element }).__hidden = document.querySelector('.pw-page-host:not([hidden]) .pw-scroller') as Element));
      await tab(app.page, 'position-other.pdf');
      await app.page.evaluate(() => {
        const s = (window as unknown as { __hidden: HTMLElement }).__hidden;
        s.scrollTop = 0;
        s.dispatchEvent(new Event('scroll'));
      });
      await app.page.waitForTimeout(300);
      await tab(app.page, 'position-multi.pdf');
      await app.page.waitForTimeout(600);
      assert.equal(await pageInput(app.page), '5');
      assert.ok(Math.abs((await scrollTop(app.page)) - before) <= 2, `offset ${await scrollTop(app.page)} vs ${before}`);
    } finally {
      await app.close();
    }
  });

  it('a zoom level set before leaving is still there on return, with the same page', async () => {
    const app = await openAtPage5();
    try {
      await app.page.click('button[title="Zoom in (Ctrl++)"]');
      await app.page.waitForTimeout(400);
      const zoom = await app.page.textContent('[aria-label="Zoom level"]');
      const page5 = await pageInput(app.page);
      await tab(app.page, 'position-other.pdf');
      await tab(app.page, 'position-multi.pdf');
      await app.page.waitForTimeout(500);
      assert.equal(await app.page.textContent('[aria-label="Zoom level"]'), zoom);
      assert.equal(await pageInput(app.page), page5);
    } finally {
      await app.close();
    }
  });

  it('survives heavy CPU load while switching repeatedly', async () => {
    const burners: ChildProcess[] = [];
    const app = await openAtPage5();
    try {
      const before = await scrollTop(app.page);
      for (let i = 0; i < Math.max(2, os.cpus().length * 2); i++) burners.push(spawn(process.execPath, ['-e', 'while(true){}'], { stdio: 'ignore' }));
      for (let i = 0; i < 6; i++) {
        await tab(app.page, 'position-other.pdf');
        await tab(app.page, 'position-multi.pdf');
        await app.page.waitForFunction(() => (document.querySelector('input[aria-label="Page number"]') as HTMLInputElement).value === '5', undefined, { timeout: 15_000 });
      }
      await app.page.waitForTimeout(500);
      assert.equal(await pageInput(app.page), '5');
      assert.ok(Math.abs((await scrollTop(app.page)) - before) <= 2, `offset ${await scrollTop(app.page)} vs ${before}`);
    } finally {
      for (const b of burners) b.kill('SIGKILL');
      await app.close();
    }
  });
});
