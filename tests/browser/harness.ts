/** Shared helpers for browser tests: build, serve, launch, and DOM probes. */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { startStaticServer, type StaticServer } from '../support/static-server';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
/** Private build output of this test process, so that test files running at the same time do not rebuild (delete) each other's served files. */
const privateDist = fs.mkdtempSync(path.join(os.tmpdir(), 'paperwright-dist-'));
export const distRenderer = path.join(privateDist, 'renderer');
process.on('exit', () => fs.rmSync(privateDist, { recursive: true, force: true }));

/**
 * Builds dist/ in a child process that is BOUNDED and does not block this process's event loop.
 *
 * It used to be a synchronous call with no limit: if the build ever stalled (antivirus holding a
 * file in dist/ on Windows, a locked directory, a hung child), the whole test process froze with no
 * output and nothing - not a watchdog, not Ctrl+C handling - could run. Now a stall fails this hook
 * after `BUILD_TIMEOUT_MS` with the build's own output attached.
 */
const BUILD_TIMEOUT_MS = 120_000;

export function buildApp(): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      ['--import', 'tsx', path.join(root, 'scripts', 'build.ts')],
      { cwd: root, env: { ...process.env, PAPERWRIGHT_SKIP_HELPER_BUILD: '1', PAPERWRIGHT_DIST: privateDist }, timeout: BUILD_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        if (!error) {
          resolve();
          return;
        }
        const timedOut = 'killed' in error && error.killed === true;
        reject(
          new Error(
            `${timedOut ? `Build timed out after ${BUILD_TIMEOUT_MS / 1000}s` : `Build failed (${error.message})`}.\n` +
              `--- build stdout ---\n${stdout}\n--- build stderr ---\n${stderr}`,
          ),
        );
      },
    );
  });
}

export interface Harness {
  server: StaticServer;
  browser: Browser;
  tmpDir: string;
  newContext(options?: { deviceScaleFactor?: number; viewport?: { width: number; height: number } }): Promise<BrowserContext>;
  writePdf(name: string, bytes: Uint8Array): string;
  close(): Promise<void>;
}

export async function startHarness(): Promise<Harness> {
  await buildApp();
  const server = await startStaticServer(distRenderer);
  let browser: Browser;
  try {
    browser = await chromium.launch({ timeout: 60_000 });
  } catch (error) {
    await server.close();
    throw error;
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paperwright-browser-'));
  return {
    server,
    browser,
    tmpDir,
    newContext: (options = {}) =>
      browser.newContext({
        viewport: options.viewport ?? { width: 1280, height: 800 },
        deviceScaleFactor: options.deviceScaleFactor ?? 1,
        acceptDownloads: false,
      }),
    writePdf: (name, bytes) => {
      const file = path.join(tmpDir, name);
      fs.writeFileSync(file, bytes);
      return file;
    },
    // Every step runs even if an earlier one throws, so a failed browser close can never leave the
    // HTTP server (an event-loop handle) open; the first failure is still reported.
    close: async () => {
      const failures: unknown[] = [];
      try {
        await browser.close();
      } catch (error) {
        failures.push(error);
      }
      try {
        await server.close();
      } catch (error) {
        failures.push(error);
      }
      try {
        // Windows may briefly hold files (antivirus, just-closed browser): retry instead of failing.
        fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      } catch (error) {
        failures.push(error);
      }
      if (failures.length > 0) throw failures[0];
    },
  };
}

export interface AppSession {
  page: Page;
  context: BrowserContext;
  /** Everything that must stay empty for the app to be healthy. */
  problems: string[];
  externalRequests: string[];
  close(): Promise<void>;
}

/** Opens the app in a fresh page, recording console errors, page errors, CSP violations and non-local requests. */
export async function openApp(
  harness: Harness,
  options: { deviceScaleFactor?: number; viewport?: { width: number; height: number } } = {},
): Promise<AppSession> {
  const context = await harness.newContext(options);
  const page = await context.newPage();
  const problems: string[] = [];
  const externalRequests: string[] = [];
  const origin = new URL(harness.server.url).origin;

  page.on('console', (message) => {
    if (message.type() === 'error') problems.push(`console.error: ${message.text()}`);
  });
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));
  page.on('request', (request) => {
    const url = request.url();
    if (!url.startsWith(origin) && !url.startsWith('blob:') && !url.startsWith('data:')) {
      externalRequests.push(url);
    }
  });
  // tsx/esbuild wraps named functions in a __name() helper that does not exist inside the page; callbacks passed to
  // page.evaluate / waitForFunction would otherwise fail with "__name is not defined".
  await page.addInitScript('window.__name = (f) => f;');
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (event) => {
      console.error(
        `CSP violation: ${event.violatedDirective} blocked ${event.blockedURI || 'inline'} (${event.sourceFile}:${event.lineNumber})`,
      );
    });
  });

  await page.goto(`${harness.server.url}/index.html`);
  await page.waitForSelector('.pw-app');
  return {
    page,
    context,
    problems,
    externalRequests,
    close: () => context.close(),
  };
}

// -- DOM probes -----------------------------------------------------------------

export const ACTIVE_HOST = '.pw-page-host:not([hidden])';
export const ACTIVE_SCROLLER = `${ACTIVE_HOST} .pw-scroller`;

export async function openFiles(session: AppSession, files: string[]): Promise<void> {
  await session.page.setInputFiles('[data-testid="file-input"]', files);
}

/**
 * Waits until exactly `expected` document tabs exist.
 *
 * Several files are opened ONE AFTER ANOTHER (open, read info, add the tab, then the next file), so
 * tabs appear one at a time. Waiting for "a tab exists" is satisfied by the first file while the
 * rest are still opening; a count taken right then is too low. (That produced `Expected 2, Actual
 * 1` in the real-Electron test "opens PDFs chosen in the dialog" on Windows.)
 *
 * If an error notice appears before the expected count is reached (a file really failed to open),
 * this fails immediately with the app's own message instead of waiting out the timeout, so
 * "still opening" and "failed" are distinguishable.
 */
export async function waitForTabCount(page: Page, expected: number, timeout = 20_000): Promise<void> {
  const handle = await page.waitForFunction(
    (n) => {
      const count = document.querySelectorAll('.pw-tab').length;
      const alert = document.querySelector('[role="alert"]')?.textContent ?? null;
      return count === n || alert !== null ? { count, alert } : false;
    },
    expected,
    { timeout },
  );
  const result = await handle.jsonValue();
  if (result && result.count !== expected) {
    throw new Error(
      `Expected ${expected} document tab(s) but found ${result.count} when the app reported: ${result.alert ?? '(no message)'}`,
    );
  }
}

/** Activates the tab with exactly this document name and waits until it is the active one. */
export async function activateTab(page: Page, name: string, timeout = 20_000): Promise<void> {
  await page.getByRole('tab', { name, exact: true }).click({ timeout });
  await page.waitForFunction(
    (n) => document.querySelector('.pw-tab.is-active [role="tab"]')?.textContent === n,
    name,
    { timeout },
  );
}

/**
 * Waits until the given 1-based page of the active document has a painted canvas and a text layer
 * that are both CURRENT, i.e. drawn for the page's present on-screen size.
 *
 * The size check matters: after a zoom or rotate the page box is resized immediately, but the old
 * canvas and text layer stay on screen until the re-render finishes (by design). A check that only
 * asked "does the page have pixels and text?" is already true for that stale render, so a test
 * could sample it mid-transition and measure old content against the new layout. (That produced an
 * intermittent failure in "the text layer is aligned with the rendered glyphs" under CPU load; the
 * stale layer showed --total-scale-factor 1.784 while the zoom target was 2.)
 */
export async function waitForPageRendered(page: Page, pageNumber: number, timeout = 20_000): Promise<void> {
  await page.waitForFunction(
    ({ host, n }) => {
      const el = document.querySelector(`${host} .pw-page[data-page="${n}"]`) as HTMLElement | null;
      const canvas = el?.querySelector('canvas') as HTMLCanvasElement | null | undefined;
      const text = el?.querySelector('.textLayer') as HTMLElement | null | undefined;
      if (!el || !canvas || !text || canvas.width === 0 || text.children.length === 0) return false;
      const box = el.getBoundingClientRect();
      const canvasCssWidth = parseFloat(canvas.style.width);
      // The text layer is laid out as the unrotated page and turned to match the drawn page, so its on-screen
      // bounding box (after the transform) must coincide with the page box in BOTH dimensions. A layer that kept the
      // unrotated shape on a rotated page would have its width and height swapped and fail here.
      const layerBox = text.getBoundingClientRect();
      return (
        Math.abs(canvasCssWidth - box.width) <= 2 &&
        Math.abs(layerBox.width - box.width) <= 2 &&
        Math.abs(layerBox.height - box.height) <= 2 &&
        Math.abs(layerBox.left - box.left) <= 2 &&
        Math.abs(layerBox.top - box.top) <= 2
      );
    },
    { host: ACTIVE_HOST, n: pageNumber },
    { timeout },
  );
}

/** As above, for pages without text (image-only): the canvas must be painted and current. */
export async function waitForCanvasPainted(page: Page, pageNumber: number, timeout = 20_000): Promise<void> {
  await page.waitForFunction(
    ({ host, n }) => {
      const el = document.querySelector(`${host} .pw-page[data-page="${n}"]`) as HTMLElement | null;
      const canvas = el?.querySelector('canvas') as HTMLCanvasElement | null | undefined;
      if (!el || !canvas || canvas.width === 0) return false;
      if (Math.abs(parseFloat(canvas.style.width) - el.getBoundingClientRect().width) > 2) return false;
      const ctx = canvas.getContext('2d');
      return !!ctx && ctx.getImageData(0, 0, 1, 1).data[3] === 255;
    },
    { host: ACTIVE_HOST, n: pageNumber },
    { timeout },
  );
}

export interface ColourProbe {
  width: number;
  height: number;
  /** Centroid of "mostly red" / "mostly blue" pixels as fractions of the canvas size, or null. */
  red: { x: number; y: number } | null;
  blue: { x: number; y: number } | null;
  nonWhite: number;
}

/** Scans a page canvas in the browser and summarises where red/blue/non-white pixels are. */
export async function probeCanvas(page: Page, pageNumber: number): Promise<ColourProbe> {
  return page.evaluate(
    ({ host, n }) => {
      const canvas = document.querySelector(`${host} .pw-page[data-page="${n}"] canvas`) as HTMLCanvasElement;
      const ctx = canvas.getContext('2d')!;
      const { width, height } = canvas;
      const data = ctx.getImageData(0, 0, width, height).data;
      let rx = 0, ry = 0, rn = 0, bx = 0, by = 0, bn = 0, nonWhite = 0;
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const i = (y * width + x) * 4;
          const r = data[i]!, g = data[i + 1]!, b = data[i + 2]!;
          if (r < 245 || g < 245 || b < 245) nonWhite++;
          if (r > 200 && g < 60 && b < 60) { rx += x; ry += y; rn++; }
          else if (b > 200 && r < 60 && g < 60) { bx += x; by += y; bn++; }
        }
      }
      return {
        width,
        height,
        red: rn ? { x: rx / rn / width, y: ry / rn / height } : null,
        blue: bn ? { x: bx / bn / width, y: by / bn / height } : null,
        nonWhite,
      };
    },
    { host: ACTIVE_HOST, n: pageNumber },
  );
}

export async function pageInputValue(page: Page): Promise<string> {
  return page.inputValue('input[aria-label="Page number"]');
}

export async function zoomLabel(page: Page): Promise<string> {
  return (await page.textContent('[aria-label="Zoom level"]'))?.trim() ?? '';
}

/** Metrics of the active scroller and a page element, for fit-mode assertions. */
export async function layoutMetrics(page: Page, pageNumber: number) {
  return page.evaluate(
    ({ scroller, host, n }) => {
      const s = document.querySelector(scroller) as HTMLElement;
      const p = document.querySelector(`${host} .pw-page[data-page="${n}"]`) as HTMLElement;
      const rect = p.getBoundingClientRect();
      const sRect = s.getBoundingClientRect();
      return {
        scrollerWidth: s.clientWidth,
        scrollerHeight: s.clientHeight,
        pageWidth: rect.width,
        pageHeight: rect.height,
        pageLeft: rect.left - sRect.left,
        scrollTop: s.scrollTop,
      };
    },
    { scroller: ACTIVE_SCROLLER, host: ACTIVE_HOST, n: pageNumber },
  );
}

export async function renderedPageNumbers(page: Page): Promise<number[]> {
  return page.evaluate((host) => {
    return Array.from(document.querySelectorAll(`${host} .pw-page`))
      .filter((el) => (el.querySelector('canvas') as HTMLCanvasElement).width > 0)
      .map((el) => Number((el as HTMLElement).dataset.page));
  }, ACTIVE_HOST);
}
