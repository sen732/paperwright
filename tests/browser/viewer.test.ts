import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import {
  ACTIVE_HOST,
  ACTIVE_SCROLLER,
  layoutMetrics,
  openApp,
  openFiles,
  pageInputValue,
  probeCanvas,
  renderedPageNumbers,
  startHarness,
  waitForCanvasPainted,
  waitForPageRendered,
  zoomLabel,
  type Harness,
} from './harness';
import {
  makeImagePdf,
  makeMultiPagePdf,
  makeRotatedPdf,
  makeTextPdf,
  plainTextFile,
  truncate,
} from '../support/fixtures';

let h: Harness;
let multi8: string;
let multi120: string;
let textPdf: string;
let imagePdf: string;
let rotated90: string;

before(async () => {
  h = await startHarness();
  multi8 = h.writePdf('multi8.pdf', await makeMultiPagePdf(8));
  multi120 = h.writePdf('multi120.pdf', await makeMultiPagePdf(120));
  textPdf = h.writePdf('text.pdf', await makeTextPdf(['Hello Paperwright', 'Second line here']));
  imagePdf = h.writePdf('image.pdf', await makeImagePdf());
  rotated90 = h.writePdf('rotated90.pdf', await makeRotatedPdf(90));
});

after(async () => {
  await h?.close();
});

describe('application shell (real Chromium, production CSP)', () => {
  it('loads with an empty state, no errors, no CSP violations and no external requests', async () => {
    const app = await openApp(h);
    try {
      assert.ok(await app.page.isVisible('.pw-empty'));
      assert.equal(await app.page.title(), 'Paperwright');
      // Every viewer control is disabled until a document is open (no fake tools).
      for (const label of ['Previous page', 'Next page', 'Zoom out (Ctrl+-)', 'Zoom in (Ctrl++)']) {
        assert.ok(await app.page.locator(`button[title="${label}"]`).isDisabled(), label);
      }
      assert.deepEqual(app.problems, []);
      assert.deepEqual(app.externalRequests, []);
    } finally {
      await app.close();
    }
  });
});

describe('opening, rendering and navigation', () => {
  it('opens a multi-page PDF: tab, page count, painted pages, text layer and no problems', async () => {
    const app = await openApp(h);
    try {
      await openFiles(app, [multi8]);
      await app.page.waitForSelector('[role="tab"]');
      assert.equal(await app.page.textContent('[role="tab"]'), 'multi8.pdf');
      await waitForPageRendered(app.page, 1);
      assert.match((await app.page.textContent('[aria-label="Total pages"]')) ?? '', /\/ 8/);
      assert.equal(await pageInputValue(app.page), '1');
      const probe = await probeCanvas(app.page, 1);
      assert.ok(probe.nonWhite > 300, `page 1 has ink (${probe.nonWhite} px)`);
      assert.equal(
        await app.page.locator(`${ACTIVE_HOST} .pw-page[data-page="1"] .textLayer`).textContent(),
        'Page 1 of 8',
      );
      assert.deepEqual(app.problems, []);
      assert.deepEqual(app.externalRequests, []);
    } finally {
      await app.close();
    }
  });

  it('keeps page sizes from the document (mixed portrait/landscape)', async () => {
    const app = await openApp(h);
    try {
      await openFiles(app, [multi8]);
      await waitForPageRendered(app.page, 1);
      await app.page.click('button:has-text("Fit width")');
      const m1 = await layoutMetrics(app.page, 1);
      const m3 = await layoutMetrics(app.page, 3);
      // Page 3 is landscape 792x612 vs page 1 portrait 612x792: same scale, so
      // width ratio should be 792/612 (within a pixel).
      assert.ok(Math.abs(m3.pageWidth / m1.pageWidth - 792 / 612) < 0.01, `${m3.pageWidth}/${m1.pageWidth}`);
    } finally {
      await app.close();
    }
  });

  it('navigates with next/previous, the page box and thumbnails', async () => {
    const app = await openApp(h);
    try {
      await openFiles(app, [multi8]);
      await waitForPageRendered(app.page, 1);

      await app.page.click('button[title="Next page"]');
      await app.page.waitForFunction(() => (document.querySelector('input[aria-label="Page number"]') as HTMLInputElement).value === '2');
      await waitForPageRendered(app.page, 2);

      await app.page.fill('input[aria-label="Page number"]', '6');
      await app.page.press('input[aria-label="Page number"]', 'Enter');
      await app.page.waitForFunction(() => (document.querySelector('input[aria-label="Page number"]') as HTMLInputElement).value === '6');
      await waitForPageRendered(app.page, 6);
      assert.equal(
        await app.page.locator(`${ACTIVE_HOST} .pw-page[data-page="6"] .textLayer`).textContent(),
        'Page 6 of 8',
      );

      await app.page.click('button[title="Previous page"]');
      await app.page.waitForFunction(() => (document.querySelector('input[aria-label="Page number"]') as HTMLInputElement).value === '5');

      // Out-of-range input is ignored.
      await app.page.fill('input[aria-label="Page number"]', '99');
      await app.page.press('input[aria-label="Page number"]', 'Enter');
      assert.equal((await app.page.locator('.pw-thumb.is-selected').getAttribute('data-page')), '5');
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('scrolling updates the current page', async () => {
    const app = await openApp(h);
    try {
      await openFiles(app, [multi8]);
      await waitForPageRendered(app.page, 1);
      await app.page.evaluate((selector) => {
        const s = document.querySelector(selector) as HTMLElement;
        const target = document.querySelector('.pw-page-host:not([hidden]) .pw-page[data-page="4"]') as HTMLElement;
        s.scrollTop = target.offsetTop;
      }, ACTIVE_SCROLLER);
      await app.page.waitForFunction(() => (document.querySelector('input[aria-label="Page number"]') as HTMLInputElement).value === '4');
      await waitForPageRendered(app.page, 4);
    } finally {
      await app.close();
    }
  });
});

describe('thumbnails', () => {
  it('shows one thumbnail per page, renders visible ones with real content, and selects the current page', async () => {
    const app = await openApp(h);
    try {
      await openFiles(app, [multi8]);
      await waitForPageRendered(app.page, 1);
      assert.equal(await app.page.locator('.pw-thumb-host:not([hidden]) .pw-thumb').count(), 8);
      await app.page.waitForFunction(() => {
        const c = document.querySelector('.pw-thumb-host:not([hidden]) .pw-thumb[data-page="1"] canvas') as HTMLCanvasElement;
        return c && c.width > 0;
      });
      const stats = await app.page.evaluate(() => {
        const c = document.querySelector('.pw-thumb-host:not([hidden]) .pw-thumb[data-page="1"] canvas') as HTMLCanvasElement;
        const d = c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data;
        let ink = 0;
        for (let i = 0; i < d.length; i += 4) if ((d[i] ?? 255) < 140) ink++;
        return { width: c.width, height: c.height, ink };
      });
      assert.equal(stats.width, 120, 'thumbnail is 120 CSS px wide');
      assert.equal(stats.height, 155, 'letter aspect ratio kept (792/612*120)');
      assert.ok(stats.ink > 20, `thumbnail contains rendered text (${stats.ink} dark px)`);
      assert.equal(await app.page.locator('.pw-thumb.is-selected').getAttribute('data-page'), '1');
    } finally {
      await app.close();
    }
  });

  it('clicking a thumbnail jumps to that page', async () => {
    const app = await openApp(h);
    try {
      await openFiles(app, [multi8]);
      await waitForPageRendered(app.page, 1);
      await app.page.click('.pw-thumb-host:not([hidden]) .pw-thumb[data-page="3"]');
      await app.page.waitForFunction(() => (document.querySelector('input[aria-label="Page number"]') as HTMLInputElement).value === '3');
      await waitForPageRendered(app.page, 3);
      assert.equal(await app.page.locator('.pw-thumb.is-selected').getAttribute('data-page'), '3');
    } finally {
      await app.close();
    }
  });

  it('the thumbnail panel can be hidden and shown', async () => {
    const app = await openApp(h);
    try {
      await openFiles(app, [multi8]);
      await waitForPageRendered(app.page, 1);
      assert.ok(await app.page.isVisible('.pw-sidebar'));
      await app.page.click('button:has-text("Thumbnails")');
      assert.ok(!(await app.page.isVisible('.pw-sidebar')));
      await app.page.click('button:has-text("Thumbnails")');
      assert.ok(await app.page.isVisible('.pw-sidebar'));
    } finally {
      await app.close();
    }
  });
});

describe('zoom and fit modes', () => {
  it('zoom in/out change the rendered size by the preset steps and re-render crisply', async () => {
    const app = await openApp(h);
    try {
      await openFiles(app, [multi8]);
      await waitForPageRendered(app.page, 1);
      await app.page.click('button:has-text("Fit width")');
      const fitLabel = await zoomLabel(app.page);
      assert.match(fitLabel, /^\d+%$/);

      await app.page.click('button[title="Zoom in (Ctrl++)"]');
      const inLabel = await zoomLabel(app.page);
      assert.ok(parseInt(inLabel) > parseInt(fitLabel), `${fitLabel} -> ${inLabel}`);
      const presets = [10, 25, 33, 50, 67, 75, 100, 125, 150, 200, 300, 400, 600, 800];
      assert.ok(presets.includes(parseInt(inLabel)), `${inLabel} is a preset`);

      // Set a known zoom: click out until 100%.
      for (let i = 0; i < 30 && (await zoomLabel(app.page)) !== '100%'; i++) {
        if (parseInt(await zoomLabel(app.page)) > 100) await app.page.click('button[title="Zoom out (Ctrl+-)"]');
        else await app.page.click('button[title="Zoom in (Ctrl++)"]');
      }
      assert.equal(await zoomLabel(app.page), '100%');
      await waitForPageRendered(app.page, 1);
      let m = await layoutMetrics(app.page, 1);
      assert.ok(Math.abs(m.pageWidth - 612) < 1, `100% width = ${m.pageWidth}`);
      assert.ok(Math.abs(m.pageHeight - 792) < 1);

      await app.page.click('button[title="Zoom in (Ctrl++)"]');
      assert.equal(await zoomLabel(app.page), '125%');
      m = await layoutMetrics(app.page, 1);
      assert.ok(Math.abs(m.pageWidth - 765) < 1, `125% width = ${m.pageWidth}`);

      // Canvas backing store is re-rendered at the new size (not stretched).
      await app.page.waitForFunction(() => {
        const c = document.querySelector('.pw-page-host:not([hidden]) .pw-page[data-page="1"] canvas') as HTMLCanvasElement;
        return c.width === 765;
      });
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('zoom limits: cannot exceed 800% or go below 10%', async () => {
    const app = await openApp(h);
    try {
      await openFiles(app, [textPdf]);
      await waitForPageRendered(app.page, 1);
      for (let i = 0; i < 20; i++) await app.page.click('button[title="Zoom in (Ctrl++)"]');
      assert.equal(await zoomLabel(app.page), '800%');
      assert.ok(await app.page.locator('button[title="Zoom in (Ctrl++)"]').isEnabled());
      for (let i = 0; i < 25; i++) await app.page.click('button[title="Zoom out (Ctrl+-)"]');
      assert.equal(await zoomLabel(app.page), '10%');
    } finally {
      await app.close();
    }
  });

  it('fit width fills the viewer width; fit page shows the whole page', async () => {
    const app = await openApp(h, { viewport: { width: 1100, height: 700 } });
    try {
      await openFiles(app, [textPdf]);
      await waitForPageRendered(app.page, 1);

      await app.page.click('button:has-text("Fit width")');
      let m = await layoutMetrics(app.page, 1);
      // Page width + 16px padding each side == scroller width (no horizontal overflow).
      assert.ok(Math.abs(m.pageWidth + 32 - m.scrollerWidth) <= 2, `fit width: ${m.pageWidth}+32 vs ${m.scrollerWidth}`);
      assert.equal(await app.page.getAttribute('button:has-text("Fit width")', 'aria-pressed'), 'true');

      await app.page.click('button:has-text("Fit page")');
      m = await layoutMetrics(app.page, 1);
      assert.ok(m.pageHeight + 32 <= m.scrollerHeight + 2, `fit page height: ${m.pageHeight}+32 <= ${m.scrollerHeight}`);
      assert.ok(m.pageWidth + 32 <= m.scrollerWidth + 2);
      // And it is as large as it can be in at least one dimension.
      const limitedByHeight = Math.abs(m.pageHeight + 32 - m.scrollerHeight) <= 2;
      const limitedByWidth = Math.abs(m.pageWidth + 32 - m.scrollerWidth) <= 2;
      assert.ok(limitedByHeight || limitedByWidth, 'fit page is not needlessly small');
      assert.equal(await app.page.getAttribute('button:has-text("Fit page")', 'aria-pressed'), 'true');
    } finally {
      await app.close();
    }
  });

  it('fit width follows window resizes', async () => {
    const app = await openApp(h, { viewport: { width: 1200, height: 800 } });
    try {
      await openFiles(app, [textPdf]);
      await waitForPageRendered(app.page, 1);
      await app.page.click('button:has-text("Fit width")');
      const before = await layoutMetrics(app.page, 1);
      await app.page.setViewportSize({ width: 900, height: 800 });
      await app.page.waitForFunction((w) => {
        const p = document.querySelector('.pw-page-host:not([hidden]) .pw-page[data-page="1"]') as HTMLElement;
        return p.getBoundingClientRect().width < w - 50;
      }, before.pageWidth);
      const after = await layoutMetrics(app.page, 1);
      assert.ok(Math.abs(after.pageWidth + 32 - after.scrollerWidth) <= 2);
    } finally {
      await app.close();
    }
  });

  it('keyboard shortcuts zoom the document', async () => {
    const app = await openApp(h);
    try {
      await openFiles(app, [textPdf]);
      await waitForPageRendered(app.page, 1);
      await app.page.click('button:has-text("Fit page")');
      const start = parseInt(await zoomLabel(app.page));
      await app.page.keyboard.press('Control+=');
      assert.ok(parseInt(await zoomLabel(app.page)) > start);
      await app.page.keyboard.press('Control+-');
      await app.page.keyboard.press('Control+-');
      assert.ok(parseInt(await zoomLabel(app.page)) < start + 1);
    } finally {
      await app.close();
    }
  });
});

describe('view rotation', () => {
  it('rotating clockwise turns the page contents and swaps its dimensions; four turns return to start', async () => {
    const app = await openApp(h);
    try {
      await openFiles(app, [imagePdf]);
      await waitForCanvasPainted(app.page, 1);
      await app.page.waitForFunction(() => {
        const c = document.querySelector('.pw-page-host:not([hidden]) .pw-page[data-page="1"] canvas') as HTMLCanvasElement;
        return c.width > 0;
      });
      let probe = await probeCanvas(app.page, 1);
      assert.ok(probe.height > probe.width, 'portrait');
      // Image: red left half centred (150,292)/(612x792), blue right half (250,292).
      assert.ok(probe.red && probe.blue);
      assert.ok(Math.abs(probe.red.x - 150 / 612) < 0.02 && Math.abs(probe.red.y - 292 / 792) < 0.02, JSON.stringify(probe.red));
      assert.ok(Math.abs(probe.blue.x - 250 / 612) < 0.02 && Math.abs(probe.blue.y - 292 / 792) < 0.02);

      // Rotate 90 clockwise: (x,y) -> (H - y, x); landscape now.
      await app.page.click('button[title="Rotate view clockwise"]');
      await app.page.waitForFunction(() => {
        const c = document.querySelector('.pw-page-host:not([hidden]) .pw-page[data-page="1"] canvas') as HTMLCanvasElement;
        return c.width > c.height;
      });
      probe = await probeCanvas(app.page, 1);
      assert.ok(probe.width > probe.height, 'landscape after rotating');
      assert.ok(probe.red && probe.blue);
      assert.ok(Math.abs(probe.red.x - (792 - 292) / 792) < 0.02, `red x ${probe.red.x}`);
      assert.ok(Math.abs(probe.red.y - 150 / 612) < 0.02, `red y ${probe.red.y}`);
      assert.ok(Math.abs(probe.blue.y - 250 / 612) < 0.02, `blue y ${probe.blue.y}`);
      assert.ok(probe.red.y < probe.blue.y, 'red is above blue after a clockwise turn');

      // Counter-clockwise returns to the original orientation.
      await app.page.click('button[title="Rotate view counter-clockwise"]');
      await app.page.waitForFunction(() => {
        const c = document.querySelector('.pw-page-host:not([hidden]) .pw-page[data-page="1"] canvas') as HTMLCanvasElement;
        return c.height > c.width;
      });
      probe = await probeCanvas(app.page, 1);
      assert.ok(probe.red && Math.abs(probe.red.x - 150 / 612) < 0.02);

      // Four clockwise turns are a full circle.
      for (let i = 0; i < 4; i++) await app.page.click('button[title="Rotate view clockwise"]');
      await app.page.waitForFunction(() => {
        const c = document.querySelector('.pw-page-host:not([hidden]) .pw-page[data-page="1"] canvas') as HTMLCanvasElement;
        return c.height > c.width && c.width > 0;
      });
      probe = await probeCanvas(app.page, 1);
      assert.ok(probe.red && Math.abs(probe.red.x - 150 / 612) < 0.02 && Math.abs(probe.red.y - 292 / 792) < 0.02);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('thumbnails rotate with the view', async () => {
    const app = await openApp(h);
    try {
      await openFiles(app, [imagePdf]);
      await waitForCanvasPainted(app.page, 1);
      await app.page.click('button[title="Rotate view clockwise"]');
      await app.page.waitForFunction(() => {
        const c = document.querySelector('.pw-thumb-host:not([hidden]) .pw-thumb[data-page="1"] canvas') as HTMLCanvasElement;
        return c && c.width > c.height && c.height > 0;
      });
    } finally {
      await app.close();
    }
  });

  it('a page with its own /Rotate 90 displays landscape, and view rotation adds to it', async () => {
    const app = await openApp(h);
    try {
      await openFiles(app, [rotated90]);
      await waitForPageRendered(app.page, 1);
      let probe = await probeCanvas(app.page, 1);
      assert.ok(probe.width > probe.height, 'landscape from /Rotate 90');
      await app.page.click('button[title="Rotate view clockwise"]');
      await app.page.waitForFunction(() => {
        const c = document.querySelector('.pw-page-host:not([hidden]) .pw-page[data-page="1"] canvas') as HTMLCanvasElement;
        return c.height > c.width;
      });
      probe = await probeCanvas(app.page, 1);
      assert.ok(probe.height > probe.width, 'portrait again at 180 total');
    } finally {
      await app.close();
    }
  });
});

describe('text selection and copying', () => {
  it('text layer text can be selected, and selection and clipboard match the page text', async () => {
    const app = await openApp(h);
    try {
      await app.context.grantPermissions(['clipboard-read', 'clipboard-write']);
      await openFiles(app, [textPdf]);
      await waitForPageRendered(app.page, 1);
      const spans = app.page.locator(`${ACTIVE_HOST} .pw-page[data-page="1"] .textLayer span`);
      assert.ok((await spans.count()) >= 2);
      assert.equal((await spans.first().textContent())?.trim(), 'Hello Paperwright');

      // Select the first line by triple-clicking it with the real mouse.
      await spans.first().click({ clickCount: 3 });
      const selected = await app.page.evaluate(() => window.getSelection()?.toString() ?? '');
      assert.ok(selected.includes('Hello Paperwright'), `selected: ${JSON.stringify(selected)}`);

      // Real copy via the keyboard, then read the system clipboard.
      await app.page.keyboard.press('Control+c');
      const clip = await app.page.evaluate(() => navigator.clipboard.readText());
      assert.ok(clip.includes('Hello Paperwright'), `clipboard: ${JSON.stringify(clip)}`);
      assert.ok(!clip.includes('Second line'), 'only the selected line was copied');

      // Select everything on the page.
      await app.page.evaluate(() => {
        const layer = document.querySelector('.pw-page-host:not([hidden]) .pw-page[data-page="1"] .textLayer')!;
        const range = document.createRange();
        range.selectNodeContents(layer);
        const sel = window.getSelection()!;
        sel.removeAllRanges();
        sel.addRange(range);
      });
      await app.page.keyboard.press('Control+c');
      const all = await app.page.evaluate(() => navigator.clipboard.readText());
      assert.ok(all.includes('Hello Paperwright') && all.includes('Second line here'), JSON.stringify(all));
    } finally {
      await app.close();
    }
  });

  it('the text layer is aligned with the rendered glyphs', async () => {
    const app = await openApp(h);
    try {
      await openFiles(app, [textPdf]);
      await waitForPageRendered(app.page, 1);
      await app.page.click('button[title="Zoom in (Ctrl++)"]');
      await waitForPageRendered(app.page, 1);
      const result = await app.page.evaluate(() => {
        const pageEl = document.querySelector('.pw-page-host:not([hidden]) .pw-page[data-page="1"]') as HTMLElement;
        const canvas = pageEl.querySelector('canvas') as HTMLCanvasElement;
        const span = pageEl.querySelector('.textLayer span') as HTMLElement;
        const pageRect = pageEl.getBoundingClientRect();
        const r = span.getBoundingClientRect();
        // Ink bounding box of the first text line in canvas pixels -> CSS px.
        const ctx = canvas.getContext('2d')!;
        const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
        const k = canvas.width / pageRect.width;
        const y0 = Math.floor((r.top - pageRect.top) * k);
        const y1 = Math.ceil((r.bottom - pageRect.top) * k);
        let minX = Infinity, maxX = -Infinity, ink = 0;
        for (let y = Math.max(0, y0); y < Math.min(canvas.height, y1); y++) {
          for (let x = 0; x < canvas.width; x++) {
            const i = (y * canvas.width + x) * 4;
            if ((data[i] ?? 255) < 120) { ink++; minX = Math.min(minX, x); maxX = Math.max(maxX, x); }
          }
        }
        return { ink, inkLeft: minX / k, inkRight: maxX / k, spanLeft: r.left - pageRect.left, spanRight: r.right - pageRect.left };
      });
      assert.ok(result.ink > 100, 'ink found within the span\'s vertical band');
      assert.ok(Math.abs(result.inkLeft - result.spanLeft) < 8, `left edges: ink ${result.inkLeft} span ${result.spanLeft}`);
      assert.ok(Math.abs(result.inkRight - result.spanRight) < 12, `right edges: ink ${result.inkRight} span ${result.spanRight}`);
    } finally {
      await app.close();
    }
  });
});

describe('document information', () => {
  it('shows real metadata for the active document', async () => {
    const app = await openApp(h);
    try {
      await openFiles(app, [textPdf]);
      await waitForPageRendered(app.page, 1);
      await app.page.click('button:has-text("Info")');
      const info = await app.page.locator('.pw-info').innerText();
      assert.match(info, /File name\s*text\.pdf/);
      assert.match(info, /Pages\s*1\b/);
      assert.match(info, /Title\s*Text Fixture/);
      assert.match(info, /Author\s*Paperwright Tests/);
      assert.match(info, /PDF version\s*1\.7/);
      assert.match(info, /612\.0 × 792\.0 pt/);
      assert.match(info, /Encrypted\s*No/);
      await app.page.click('button:has-text("Info")');
      assert.ok(!(await app.page.isVisible('.pw-info')));
    } finally {
      await app.close();
    }
  });
});

describe('multiple document tabs', () => {
  it('opens several documents, switches between them and shows each one\'s own content', async () => {
    const app = await openApp(h);
    try {
      await openFiles(app, [textPdf, multi8, imagePdf]);
      await app.page.waitForFunction(() => document.querySelectorAll('[role="tab"]').length === 3);
      assert.deepEqual(await app.page.locator('[role="tab"]').allTextContents(), ['text.pdf', 'multi8.pdf', 'image.pdf']);
      // The last opened is active.
      assert.equal(await app.page.getAttribute('[role="tab"]:has-text("image.pdf")', 'aria-selected'), 'true');
      await waitForCanvasPainted(app.page, 1);

      await app.page.click('[role="tab"]:has-text("multi8.pdf")');
      await waitForPageRendered(app.page, 1);
      assert.equal(await app.page.locator(`${ACTIVE_HOST} .pw-page[data-page="1"] .textLayer`).textContent(), 'Page 1 of 8');
      assert.match((await app.page.textContent('[aria-label="Total pages"]')) ?? '', /\/ 8/);

      await app.page.click('[role="tab"]:has-text("text.pdf")');
      await waitForPageRendered(app.page, 1);
      assert.match((await app.page.textContent('[aria-label="Total pages"]')) ?? '', /\/ 1$/);
      assert.ok(((await app.page.locator(`${ACTIVE_HOST} .textLayer`).first().textContent()) ?? '').includes('Hello Paperwright'));
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('keeps each tab\'s page position and zoom when switching away and back', async () => {
    const app = await openApp(h);
    try {
      await openFiles(app, [multi8, textPdf]);
      await app.page.waitForFunction(() => document.querySelectorAll('[role="tab"]').length === 2);
      await app.page.click('[role="tab"]:has-text("multi8.pdf")');
      await waitForPageRendered(app.page, 1);
      await app.page.click('.pw-thumb-host:not([hidden]) .pw-thumb[data-page="5"]');
      await app.page.waitForFunction(() => (document.querySelector('input[aria-label="Page number"]') as HTMLInputElement).value === '5');
      await app.page.click('[role="tab"]:has-text("text.pdf")');
      await waitForPageRendered(app.page, 1);
      await app.page.click('[role="tab"]:has-text("multi8.pdf")');
      await app.page.waitForFunction(() => (document.querySelector('input[aria-label="Page number"]') as HTMLInputElement).value === '5');
    } finally {
      await app.close();
    }
  });

  it('closing tabs removes their DOM and activates a neighbour; closing all returns to the empty state', async () => {
    const app = await openApp(h);
    try {
      await openFiles(app, [textPdf, multi8]);
      await app.page.waitForFunction(() => document.querySelectorAll('[role="tab"]').length === 2);
      assert.equal(await app.page.locator('.pw-page-host').count(), 2);
      assert.equal(await app.page.locator('.pw-thumb-host').count(), 2);

      await app.page.click('button[aria-label="Close multi8.pdf"]');
      await app.page.waitForFunction(() => document.querySelectorAll('[role="tab"]').length === 1);
      assert.equal(await app.page.locator('.pw-page-host').count(), 1, 'viewer DOM removed');
      assert.equal(await app.page.locator('.pw-thumb-host').count(), 1, 'thumbnail DOM removed');
      assert.equal(await app.page.getAttribute('[role="tab"]', 'aria-selected'), 'true');

      await app.page.keyboard.press('Control+w');
      await app.page.waitForSelector('.pw-empty');
      assert.equal(await app.page.locator('.pw-page-host').count(), 0);
      assert.equal(await app.page.locator('.pw-page canvas').count(), 0);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });
});

describe('drag and drop', () => {
  it('shows a drop hint on drag-over and opens dropped PDF files', async () => {
    const app = await openApp(h);
    try {
      const bytes = Array.from(await (await import('node:fs/promises')).readFile(textPdf));
      const handle = await app.page.evaluateHandle((data) => {
        const dt = new DataTransfer();
        dt.items.add(new File([new Uint8Array(data)], 'dropped.pdf', { type: 'application/pdf' }));
        return dt;
      }, bytes);
      await app.page.dispatchEvent('.pw-app', 'dragover', { dataTransfer: handle });
      await app.page.waitForSelector('.pw-drop-overlay');
      await app.page.dispatchEvent('.pw-app', 'drop', { dataTransfer: handle });
      await app.page.waitForSelector('[role="tab"]:has-text("dropped.pdf")');
      assert.ok(!(await app.page.isVisible('.pw-drop-overlay')), 'overlay dismissed');
      await waitForPageRendered(app.page, 1);
      assert.ok(((await app.page.locator(`${ACTIVE_HOST} .textLayer`).first().textContent()) ?? '').includes('Hello Paperwright'));
    } finally {
      await app.close();
    }
  });

  it('dropping a non-PDF shows an error and leaves the app usable', async () => {
    const app = await openApp(h);
    try {
      const bytes = Array.from(plainTextFile());
      const handle = await app.page.evaluateHandle((data) => {
        const dt = new DataTransfer();
        dt.items.add(new File([new Uint8Array(data)], 'readme.txt', { type: 'text/plain' }));
        return dt;
      }, bytes);
      await app.page.dispatchEvent('.pw-app', 'drop', { dataTransfer: handle });
      await app.page.waitForSelector('.pw-notice');
      assert.match((await app.page.textContent('.pw-notice')) ?? '', /readme\.txt: This file is not a PDF document/);
      assert.equal(await app.page.locator('[role="tab"]').count(), 0);
    } finally {
      await app.close();
    }
  });
});

describe('error handling', () => {
  it('reports non-PDF, empty and corrupted files, keeps good ones, and can dismiss the message', async () => {
    const app = await openApp(h);
    try {
      const notPdf = h.writePdf('notes.pdf', plainTextFile());
      const empty = h.writePdf('empty.pdf', new Uint8Array(0));
      const broken = h.writePdf('broken.pdf', truncate(await makeMultiPagePdf(4), 0.4));
      await openFiles(app, [notPdf, textPdf, empty, broken]);
      await app.page.waitForSelector('.pw-notice');
      await app.page.waitForSelector('[role="tab"]:has-text("text.pdf")');
      const notice = (await app.page.textContent('.pw-notice')) ?? '';
      assert.match(notice, /notes\.pdf: This file is not a PDF document/);
      assert.match(notice, /empty\.pdf: This file is empty/);
      assert.match(notice, /broken\.pdf: This PDF could not be read/);
      assert.ok(!notice.includes('text.pdf'));
      assert.equal(await app.page.locator('[role="tab"]').count(), 1);

      await waitForPageRendered(app.page, 1);
      await app.page.click('button[aria-label="Dismiss message"]');
      assert.equal(await app.page.locator('.pw-notice').count(), 0);
      assert.deepEqual(app.problems.filter((p) => !p.includes('Failed to load resource')), []);
    } finally {
      await app.close();
    }
  });
});

describe('large documents: lazy rendering and resource release', () => {
  it('renders only pages near the viewport and releases pages scrolled away from', async () => {
    const app = await openApp(h);
    try {
      await openFiles(app, [multi120]);
      await waitForPageRendered(app.page, 1);
      assert.match((await app.page.textContent('[aria-label="Total pages"]')) ?? '', /\/ 120/);
      assert.equal(await app.page.locator(`${ACTIVE_HOST} .pw-page`).count(), 120);

      const initial = await renderedPageNumbers(app.page);
      assert.ok(initial.length >= 1 && initial.length <= 12, `rendered ${initial.length} of 120 initially`);
      assert.ok(initial.includes(1));
      assert.ok(!initial.includes(100));

      // Jump to the end.
      await app.page.fill('input[aria-label="Page number"]', '120');
      await app.page.press('input[aria-label="Page number"]', 'Enter');
      await waitForPageRendered(app.page, 120);
      await app.page.waitForFunction(() => {
        const c = document.querySelector('.pw-page-host:not([hidden]) .pw-page[data-page="1"] canvas') as HTMLCanvasElement;
        return c.width === 0;
      });
      const atEnd = await renderedPageNumbers(app.page);
      assert.ok(atEnd.length <= 12, `rendered ${atEnd.length} of 120 at the end`);
      assert.ok(atEnd.includes(120));
      assert.ok(!atEnd.includes(1), 'page 1 released after scrolling away');
      assert.equal(
        await app.page.locator(`${ACTIVE_HOST} .pw-page[data-page="120"] .textLayer`).textContent(),
        'Page 120 of 120',
      );

      // Memory proxy: total canvas pixels held stays small relative to 120 full pages.
      const pixels = await app.page.evaluate(() =>
        Array.from(document.querySelectorAll('.pw-page canvas')).reduce((sum, c) => sum + (c as HTMLCanvasElement).width * (c as HTMLCanvasElement).height, 0),
      );
      assert.ok(pixels < 12 * 800 * 1100 * 2, `canvas pixels held: ${pixels}`);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('opens and closes documents repeatedly without accumulating DOM, canvases or listeners', async () => {
    const app = await openApp(h);
    try {
      for (let i = 0; i < 6; i++) {
        await openFiles(app, [multi8]);
        await app.page.waitForSelector('[role="tab"]');
        await waitForPageRendered(app.page, 1);
        await app.page.click('button[aria-label="Close multi8.pdf"]');
        await app.page.waitForSelector('.pw-empty');
      }
      const left = await app.page.evaluate(() => ({
        hosts: document.querySelectorAll('.pw-page-host, .pw-thumb-host').length,
        canvases: document.querySelectorAll('.pw-page canvas, .pw-thumb canvas').length,
        pages: document.querySelectorAll('.pw-page').length,
      }));
      assert.deepEqual(left, { hosts: 0, canvases: 0, pages: 0 });
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });
});

describe('high-DPI rendering', () => {
  it('renders with a 2x backing store at devicePixelRatio 2 while keeping CSS size', async () => {
    const app = await openApp(h, { deviceScaleFactor: 2 });
    try {
      await openFiles(app, [textPdf]);
      await waitForPageRendered(app.page, 1);
      for (let i = 0; i < 30 && (await zoomLabel(app.page)) !== '100%'; i++) {
        if (parseInt(await zoomLabel(app.page)) > 100) await app.page.click('button[title="Zoom out (Ctrl+-)"]');
        else await app.page.click('button[title="Zoom in (Ctrl++)"]');
      }
      await app.page.waitForFunction(() => {
        const c = document.querySelector('.pw-page-host:not([hidden]) .pw-page[data-page="1"] canvas') as HTMLCanvasElement;
        return c.width === 1224;
      });
      const css = await app.page.evaluate(() => {
        const c = document.querySelector('.pw-page-host:not([hidden]) .pw-page[data-page="1"] canvas') as HTMLCanvasElement;
        return { cssWidth: c.getBoundingClientRect().width, width: c.width, height: c.height };
      });
      assert.equal(css.width, 1224);
      assert.equal(css.height, 1584);
      assert.ok(Math.abs(css.cssWidth - 612) < 1);
    } finally {
      await app.close();
    }
  });
});
