/**
 * Real-Electron acceptance tests of Edit text, written and first run on Windows (2026-12-13) against the owner's Merged2.pdf
 * report. They drive the real window with Playwright's mouse and keyboard: open a file, turn Edit text on, click the paragraph,
 * compare the editor with the text it covers, type, apply, save over the file (through the native replace helper on Windows),
 * close the application, start it again, reopen the file, and check the saved file with tools that share no code with
 * Paperwright (qpdf, and the xpdf or poppler pdftotext).
 *
 * Only the native open/save dialogs are answered by the test (they cannot be driven through Playwright).
 *
 * Fixtures:
 *  - always: `htmlSmallCapsPdf` (tests/support/html-small-caps-fixture.ts), the structure of Merged2.pdf page 2: HTML-style small
 *    capitals with varying line spacing, a /Rotate 180 page with upright content, a translucent diagonal watermark.
 *  - the owner's own Merged2.pdf when PAPERWRIGHT_MERGED2 names it. It is never opened in place: it is copied to a temporary
 *    folder first and its SHA-256 is checked before and after. Without the variable those tests are SKIPPED with a reason.
 *
 * On failure a screenshot and the editor geometry (the Ctrl+Alt+D report) are written to test-results/windows-electron/.
 * Display scale: each geometry check runs at Chromium device scale factors 1, 1.25 and 1.5 (`--force-device-scale-factor`),
 * which emulates Windows display scaling for the renderer; the Windows setting itself is not changed.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { _electron as electron, type ElectronApplication, type Page } from 'playwright';
import { PDFDocument } from 'pdf-lib';
import { listPageText } from '../../src/engine/edit/text-edit';
import { htmlParagraphText, htmlSmallCapsPdf, HTML_PARAGRAPHS } from '../support/html-small-caps-fixture';
import { dragSelect, lineBoxes } from '../browser/selection-probe';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const mainEntry = path.join(root, 'dist', 'main', 'main.mjs');
const artifacts = path.join(root, 'test-results', 'windows-electron');
const require = createRequire(import.meta.url);
const hasElectron = (() => {
  try {
    require.resolve('electron');
    return true;
  } catch {
    return false;
  }
})();
const helperBuilt = fs.existsSync(path.join(root, 'dist', 'native', 'pw-replace.exe'));
const skipReason = !hasElectron
  ? 'SKIPPED: the "electron" package is not installed'
  : !fs.existsSync(mainEntry)
    ? 'SKIPPED: dist/ is missing; run "npm run build"'
    : process.platform === 'win32' && !helperBuilt
      ? 'SKIPPED: dist/native/pw-replace.exe is missing; run "npm run build:helper"'
      : false;
if (skipReason) console.warn(`[electron text-edit tests] ${skipReason}`);
const suite = skipReason ? { skip: skipReason } : {};

const merged2 = process.env.PAPERWRIGHT_MERGED2 ?? '';
const merged2Skip = merged2 === '' ? 'SKIPPED: set PAPERWRIGHT_MERGED2 to the owner\'s Merged2.pdf (a personal file that is not in the repository)' : !fs.existsSync(merged2) ? `SKIPPED: PAPERWRIGHT_MERGED2 does not exist: ${merged2}` : false;

// ---------------------------------------------------------------------------------------------------------------------------
// Independent tools

function findTool(name: string, extra: string[] = []): string | null {
  const exe = process.platform === 'win32' ? `${name}.exe` : name;
  for (const dir of [...(process.env.PATH ?? '').split(path.delimiter), ...extra]) {
    if (dir && fs.existsSync(path.join(dir, exe))) return path.join(dir, exe);
  }
  return null;
}
const qpdf = process.env.PAPERWRIGHT_QPDF ?? findTool('qpdf', ['C:\\Program Files\\qpdf 12.4.2\\bin']);
const pdftotext = findTool('pdftotext', ['C:\\Program Files\\Git\\ucrt64\\bin', 'C:\\Program Files\\Git\\mingw64\\bin']);

function qpdfCheck(file: string): void {
  assert.ok(qpdf, 'qpdf is required to check saved files (docs/WINDOWS-BUILD.md)');
  const r = spawnSync(qpdf, ['--check', file], { encoding: 'utf8' });
  assert.ok(r.status === 0 || r.status === 3, `qpdf --check failed (${r.status}): ${r.stdout}${r.stderr}`);
  assert.match(r.stdout, /No syntax or stream encoding errors/);
}

/** Page text from pdftotext (poppler or xpdf; neither shares code with Paperwright), as it prints it. */
function textOf(file: string, page: number): string {
  assert.ok(pdftotext, 'pdftotext is required (poppler, docs/WINDOWS-BUILD.md; Git for Windows also ships the xpdf one)');
  const r = spawnSync(pdftotext, ['-f', String(page), '-l', String(page), file, '-'], { encoding: 'utf8' });
  assert.equal(r.status, 0, `pdftotext failed: ${r.stderr}`);
  return r.stdout;
}

/**
 * True when pdftotext's page text holds `text`: its words in order (watermark letters may come between them), or, because
 * pdftotext guesses word gaps from distances and may join two words across a narrow small-capitals space, the same characters
 * in one stretch once whitespace and the watermark's one-letter lines are left out.
 */
function pageHolds(raw: string, text: string): boolean {
  if (wordsInOrder(norm(text), norm(raw))) return true;
  const compact = (t: string): string => norm(t).replace(/\s+/g, '');
  const body = raw.split(/\r?\n/).filter((l) => l.trim().length > 3).join(' ');
  return compact(body).includes(compact(text));
}
const norm = (s: string): string => s.replace(/[\u2018\u2019`']/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/[\u2013\u2014]/g, '-').replace(/\s+/g, ' ').trim().toUpperCase();

/** True when the words of `needle` appear in `hay` in order (other words, such as watermark letters, may come between). */
function wordsInOrder(needle: string, hay: string): boolean {
  const words = hay.split(' ');
  let at = 0;
  for (const w of needle.split(' ')) {
    while (at < words.length && words[at] !== w) at++;
    if (at >= words.length) return false;
    at++;
  }
  return true;
}

const sha = (file: string): string => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

// ---------------------------------------------------------------------------------------------------------------------------
// Driving the application

interface Running {
  app: ElectronApplication;
  window: Page;
  problems: string[];
}

async function launch(scale = 1): Promise<Running> {
  const args = [mainEntry];
  if (scale !== 1) args.unshift(`--force-device-scale-factor=${scale}`);
  const asRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  if (process.env.PAPERWRIGHT_ELECTRON_NO_SANDBOX === '1' || asRoot) args.unshift('--no-sandbox');
  const app = await electron.launch({ args, timeout: 60_000 });
  const window = await app.firstWindow();
  const problems: string[] = [];
  window.on('console', (m) => {
    if (m.type() === 'error') problems.push(`console.error: ${m.text()}`);
  });
  window.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  await window.waitForSelector('.pw-app', { timeout: 30_000 });
  return { app, window, problems };
}

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const pageSel = (n: number) => `.pw-page-host:not([hidden]) .pw-page[data-page="${n}"]`;
const editable = (n: number) => `${pageSel(n)} .pw-editbox:not(.is-locked)`;

async function openFile(run: Running, file: string, page = 1): Promise<void> {
  await run.app.evaluate(({ dialog }, p: string) => {
    dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [p] })) as typeof dialog.showOpenDialog;
  }, file);
  await button(run.window, 'Open').click();
  await run.window.waitForSelector(`${pageSel(page)} canvas`, { timeout: 30_000 });
}

async function waitDirty(page: Page, dirty: boolean): Promise<void> {
  await page.waitForFunction((d) => (document.querySelectorAll('[data-testid="dirty-indicator"]').length > 0) === d, dirty, { timeout: 30_000 });
}

/** Goes to the page and turns Edit text on; resolves when the page's editable boxes are there. */
async function editTextOn(run: Running, page: number, count: number): Promise<void> {
  await run.window.locator(`.pw-thumb-host:not([hidden]) .pw-thumb[data-page="${page}"]`).click();
  await run.window.waitForSelector(`${pageSel(page)} canvas`, { timeout: 30_000 });
  await button(run.window, 'Edit text').click();
  await run.window.waitForFunction(({ s, c }) => document.querySelectorAll(s).length === c, { s: editable(page), c: count }, { timeout: 30_000 }).catch(async (e) => {
    const n = await run.window.locator(editable(page)).count();
    throw new Error(`expected ${count} editable paragraphs on page ${page}, found ${n}: ${(e as Error).message}`);
  });
}

interface Box { x: number; y: number; width: number; height: number }
const iou = (a: Box, b: Box): number => {
  const ix = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
  const iy = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
  const inter = ix * iy;
  return inter / (a.width * a.height + b.width * b.height - inter);
};

interface EditorView {
  box: Box;
  editor: Box;
  value: string;
  frameTransform: string | null;
  lineHeight: number;
  scrollHeight: number;
  dpr: number;
}

/** Clicks the paragraph's box (at a point on its text) and measures the editor that opens. */
async function openEditor(run: Running, page: number, index: number, label: string): Promise<EditorView> {
  const box = run.window.locator(editable(page)).nth(index);
  await box.scrollIntoViewIfNeeded();
  const b = (await box.boundingBox()) as Box;
  assert.ok(b, `${label}: the paragraph box is on screen`);
  await run.window.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
  const area = run.window.locator('textarea.pw-edittext');
  await area.waitFor({ state: 'attached', timeout: 10_000 });
  await run.window.waitForTimeout(150);
  // Measured in the page itself (getBoundingClientRect includes the turned frame).
  const view = (await run.window.evaluate(`(() => {
    const a = document.querySelector('textarea.pw-edittext');
    const r = a.getBoundingClientRect();
    const f = a.closest('.pw-editframe');
    const cs = getComputedStyle(a);
    return { editor: { x: r.left, y: r.top, width: r.width, height: r.height }, value: a.value, frameTransform: f ? getComputedStyle(f).transform : null, lineHeight: parseFloat(cs.lineHeight), scrollHeight: a.scrollHeight, dpr: devicePixelRatio };
  })()`)) as Omit<EditorView, 'box'>;
  // Measured again now that the editor is open: the click may have scrolled the page.
  const now = (await box.boundingBox()) as Box;
  return { box: now, ...view };
}

async function failureArtifacts(run: Running | undefined, label: string): Promise<void> {
  if (!run) return;
  fs.mkdirSync(artifacts, { recursive: true });
  const safe = label.replace(/[^\w.-]+/g, '_');
  await run.window.screenshot({ path: path.join(artifacts, `${safe}.png`) }).catch(() => undefined);
  const hasEditor = await run.window.locator('textarea.pw-edittext').count().catch(() => 0);
  if (hasEditor) {
    await run.window.keyboard.press('Control+Alt+d').catch(() => undefined);
    const geo = await run.window.evaluate('window.__pwTextGeometry').catch(() => null);
    if (geo) fs.writeFileSync(path.join(artifacts, `${safe}.geometry.json`), JSON.stringify(geo, null, 2));
  }
}

/** Runs `body`; on failure keeps a screenshot and the editor geometry before rethrowing. */
async function capture<T>(run: Running | undefined, label: string, body: () => Promise<T>): Promise<T> {
  try {
    return await body();
  } catch (error) {
    await failureArtifacts(run, label);
    throw error;
  }
}

/** The editor lies on the paragraph and shows its lines: position, size, turn and line count. */
function assertEditorOnText(v: EditorView, lines: number, turned: boolean, label: string): void {
  const overlap = iou(v.box, v.editor);
  const detail = `${label}: box ${JSON.stringify(v.box)} editor ${JSON.stringify(v.editor)} dpr ${v.dpr}`;
  assert.ok(overlap >= 0.8, `the editor covers the paragraph (overlap ${overlap.toFixed(3)} < 0.8). ${detail}`);
  // The paragraph's box runs from the top of the first line's letters to the bottom of the last line's; the editor holds whole
  // line boxes (lines x line height), so it is taller by the gap between lines (less than half a line) and centred on the text.
  assert.ok(v.editor.height >= v.box.height - 3 && v.editor.height - v.box.height <= 0.5 * v.lineHeight + 3, `editor height matches the paragraph's lines (line height ${v.lineHeight}). ${detail}`);
  const centre = (b: Box): number => b.y + b.height / 2;
  assert.ok(Math.abs(centre(v.editor) - centre(v.box)) <= 0.25 * v.lineHeight + 2, `the editor is centred on the paragraph's lines. ${detail}`);
  assert.ok(Math.abs(v.editor.width - v.box.width) <= Math.max(6, 0.05 * v.box.width), `editor width matches the paragraph. ${detail}`);
  const rendered = Math.round(v.scrollHeight / v.lineHeight);
  assert.equal(rendered, lines, `the editor breaks the text into the paragraph's ${lines} lines. ${detail}`);
  if (turned) assert.match(v.frameTransform ?? '', /^matrix\(-1, 0, 0, -1,/, `the editor is turned half a turn with the page. ${detail}`);
  else assert.equal(v.frameTransform, null, `no turned frame on an unturned page. ${detail}`);
}

// ---------------------------------------------------------------------------------------------------------------------------

describe('real Electron on Windows: Edit text on small capitals on a page turned 180 degrees (Merged2.pdf structure)', suite, () => {
  let dir: string;
  let run: Running | undefined;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-win-textedit-'));
  });
  after(async () => {
    await run?.app.close().catch(() => undefined);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  for (const scale of [1, 1.25, 1.5]) {
    it(`the editor opens on the paragraph, turned with the page, with the page's lines and text (device scale ${scale})`, async () => {
      const file = path.join(dir, `geometry-${scale}.pdf`);
      fs.writeFileSync(file, await htmlSmallCapsPdf({ rotate180: true, watermark: true }));
      run = await launch(scale);
      try {
        await capture(run, `fixture-geometry-scale-${scale}`, async () => {
          const r = run as Running;
          await openFile(r, file);
          await button(r.window, 'Fit width').click();
          await editTextOn(r, 1, HTML_PARAGRAPHS.length);
          for (let i = 0; i < HTML_PARAGRAPHS.length; i++) {
            const v = await openEditor(r, 1, i, `paragraph ${i + 1}`);
            assert.ok(Math.abs(v.dpr - scale) < 0.01, `device scale factor ${v.dpr}`);
            // The DOM order of the boxes is the page's order; on a turned page the first paragraph is the lower box.
            const expected = htmlParagraphText(i);
            assert.equal(v.value, expected, 'the editor holds the paragraph as typed');
            assert.ok(pageHolds(textOf(file, 1), expected), 'the editor text is the text pdftotext reads from the page');
            assertEditorOnText(v, (HTML_PARAGRAPHS[i] as string[]).length, true, `paragraph ${i + 1}`);
            await r.window.keyboard.press('Escape');
            await r.window.locator('textarea.pw-edittext').waitFor({ state: 'detached' });
          }
          // Zoom in twice: the editor follows the page.
          await button(r.window, '+').click();
          await button(r.window, '+').click();
          await r.window.waitForTimeout(800);
          const z = await openEditor(r, 1, 0, 'zoomed');
          assertEditorOnText(z, (HTML_PARAGRAPHS[0] as string[]).length, true, 'zoomed in');
          await r.window.keyboard.press('Escape');
          assert.deepEqual(r.problems, []);
        });
      } finally {
        await run.app.close();
        run = undefined;
      }
    });
  }

  it('types at the start of the paragraph, applies, saves over the file, reopens after a restart; checked independently', async () => {
    const file = path.join(dir, 'edit-save.pdf');
    fs.writeFileSync(file, await htmlSmallCapsPdf({ rotate180: true, watermark: true }));
    const typed = 'So it is. ';
    run = await launch();
    await capture(run, 'fixture-edit-save', async () => {
      const r = run as Running;
      await openFile(r, file);
      await button(r.window, 'Fit width').click();
      await editTextOn(r, 1, HTML_PARAGRAPHS.length);
      await openEditor(r, 1, 0, 'paragraph 1');
      await r.window.keyboard.press('Control+Home');
      await r.window.keyboard.type(typed, { delay: 15 });
      await r.window.keyboard.press('Enter');
      await waitDirty(r.window, true);
      await button(r.window, 'Save').click();
      await waitDirty(r.window, false);
      assert.deepEqual(r.problems, []);
    });
    await run.app.close();
    run = undefined;

    // Independent checks of the file on disk.
    qpdfCheck(file);
    const text = textOf(file, 1);
    assert.ok(pageHolds(text, typed + htmlParagraphText(0)), `pdftotext reads the edited paragraph: ${norm(text).slice(0, 160)}`);
    assert.ok(pageHolds(text, htmlParagraphText(1)), 'the other paragraph is still there');
    assert.ok(!/\.PW-[0-9A-F]{16}\.TMP/i.test(fs.readdirSync(dir).join(' ')), 'no temporary file was left');
    const saved = await PDFDocument.load(fs.readFileSync(file));
    assert.equal(saved.getPages()[0]!.getRotation().angle, 180, 'the page is still turned');
    const listing = listPageText(saved, 0, 180);
    assert.equal(listing.blocks.length, HTML_PARAGRAPHS.length);
    assert.equal(listing.blocks[0]!.text, typed + htmlParagraphText(0));
    assert.ok(listing.blocks[0]!.smallCaps);

    // Restart the application and reopen: the editor shows the saved text on the paragraph.
    run = await launch();
    await capture(run, 'fixture-reopen', async () => {
      const r = run as Running;
      await openFile(r, file);
      await button(r.window, 'Fit width').click();
      await editTextOn(r, 1, HTML_PARAGRAPHS.length);
      const v = await openEditor(r, 1, 0, 'reopened');
      assert.equal(v.value, typed + htmlParagraphText(0));
      assert.ok(iou(v.box, v.editor) >= 0.8, `the reopened editor covers its paragraph: ${JSON.stringify(v)}`);
      await r.window.keyboard.press('Escape');
      assert.deepEqual(r.problems, []);
    });
    await run.app.close();
    run = undefined;
  });
});

describe('real Electron on Windows: the owner\'s Merged2.pdf (a temporary copy)', { ...suite, ...(merged2Skip && !skipReason ? { skip: merged2Skip } : {}) }, () => {
  let dir: string;
  let originalHash = '';
  let run: Running | undefined;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-win-merged2-'));
    originalHash = sha(merged2);
  });
  after(async () => {
    await run?.app.close().catch(() => undefined);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    assert.equal(sha(merged2), originalHash, 'the original Merged2.pdf was not changed');
  });
  const copy = (name: string): string => {
    const file = path.join(dir, name);
    fs.copyFileSync(merged2, file);
    return file;
  };

  it('page 2 (small capitals, /Rotate 180): three paragraphs, each editor on its text with the text pdftotext reads', async () => {
    const file = copy('m2-page2.pdf');
    const expectLines = listPageText(await PDFDocument.load(fs.readFileSync(file)), 1, 180).blocks.map((b) => b.lines.length);
    assert.deepEqual(expectLines, [8, 12, 8], 'paragraphs of 8, 12 and 8 lines (each ends with its centred short line)');
    run = await launch();
    try {
      await capture(run, 'merged2-page2', async () => {
        const r = run as Running;
        await openFile(r, file, 1);
        await button(r.window, 'Fit width').click();
        await editTextOn(r, 2, 3);
        const pageText = textOf(file, 2);
        for (let i = 0; i < 3; i++) {
          const v = await openEditor(r, 2, i, `Merged2 page 2 paragraph ${i + 1}`);
          assert.ok(pageHolds(pageText, v.value), `paragraph ${i + 1}: the editor's text is the page's text: ${v.value.slice(0, 80)}`);
          assertEditorOnText(v, expectLines[i] as number, true, `Merged2 page 2 paragraph ${i + 1}`);
          await r.window.keyboard.press('Escape');
          await r.window.locator('textarea.pw-edittext').waitFor({ state: 'detached' });
        }
        assert.deepEqual(r.problems, []);
      });
    } finally {
      await run.app.close();
      run = undefined;
    }
  });

  it('page 3 (upright, watermark across the body): editors on their text; drag selection stays on its lines and off the watermark', async () => {
    const file = copy('m2-page3.pdf');
    const blocks = listPageText(await PDFDocument.load(fs.readFileSync(file)), 2, 0).blocks;
    run = await launch();
    try {
      await capture(run, 'merged2-page3', async () => {
        const r = run as Running;
        await openFile(r, file, 1);
        await button(r.window, 'Fit width').click();
        await r.window.locator('.pw-thumb-host:not([hidden]) .pw-thumb[data-page="3"]').click();
        await r.window.waitForSelector(`${pageSel(3)} .textLayer span`, { timeout: 30_000 });
        await r.window.waitForTimeout(600);
        // Drag selection inside each of the first lines of the page, then from a line to the gap below it.
        const lines = (await lineBoxes(r.window, 3)).filter((l) => !/CONFIDENTIAL|^[A-Z]{1,4}$/.test(l.text.trim()) && l.right - l.left > 200);
        assert.ok(lines.length >= 10, `text lines found on page 3: ${lines.length}`);
        for (const l of lines.slice(0, 10)) {
          if (l.top < 0 || l.bottom > 740) continue;
          const mid = (l.top + l.bottom) / 2;
          const res = await dragSelect(r.window, { x: l.left + 15, y: mid }, { x: l.right - 15, y: mid }, lines);
          assert.ok(!/CONFIDENTIAL/i.test(res.selected), `selection on "${l.text.slice(0, 30)}" picked up the watermark`);
          assert.deepEqual(res.selectedLines, [l.index], `a drag along one line selects only that line ("${l.text.slice(0, 30)}"): lines ${res.selectedLines}`);
        }
        await button(r.window, 'Edit text').click();
        await r.window.waitForFunction((s) => document.querySelectorAll(s).length > 0, editable(3), { timeout: 30_000 });
        const count = await r.window.locator(editable(3)).count();
        assert.equal(count, blocks.length);
        for (let i = 0; i < Math.min(count, 4); i++) {
          const v = await openEditor(r, 3, i, `Merged2 page 3 paragraph ${i + 1}`);
          assert.equal(v.value, blocks[i]!.text);
          assertEditorOnText(v, blocks[i]!.lines.length, false, `Merged2 page 3 paragraph ${i + 1}`);
          await r.window.keyboard.press('Escape');
          await r.window.locator('textarea.pw-edittext').waitFor({ state: 'detached' });
        }
        assert.deepEqual(r.problems, []);
      });
    } finally {
      await run.app.close();
      run = undefined;
    }
  });

  it('edits the first small-capitals paragraph of page 2, saves, restarts, reopens; checked independently', async () => {
    const file = copy('m2-edit.pdf');
    const typed = 'So it is. ';
    const before = listPageText(await PDFDocument.load(fs.readFileSync(file)), 1, 180).blocks[0]!.text;
    run = await launch();
    await capture(run, 'merged2-edit-save', async () => {
      const r = run as Running;
      await openFile(r, file, 1);
      await button(r.window, 'Fit width').click();
      await editTextOn(r, 2, 3);
      await openEditor(r, 2, 0, 'Merged2 page 2 paragraph 1');
      await r.window.keyboard.press('Control+Home');
      await r.window.keyboard.type(typed, { delay: 15 });
      await r.window.keyboard.press('Enter');
      await waitDirty(r.window, true);
      await button(r.window, 'Save').click();
      await waitDirty(r.window, false);
      assert.deepEqual(r.problems, []);
    });
    await run.app.close();
    run = undefined;
    qpdfCheck(file);
    assert.ok(pageHolds(textOf(file, 2), typed + before), 'pdftotext reads the edited paragraph on page 2');
    const saved = await PDFDocument.load(fs.readFileSync(file));
    assert.equal(saved.getPageCount(), 5);
    const after2 = listPageText(saved, 1, 180).blocks;
    assert.deepEqual(after2.map((b) => b.lines.length).slice(1), [12, 8], 'the other paragraphs are unchanged');
    assert.equal(after2[0]!.text, typed + before);
    run = await launch();
    await capture(run, 'merged2-reopen', async () => {
      const r = run as Running;
      await openFile(r, file, 1);
      await button(r.window, 'Fit width').click();
      await editTextOn(r, 2, 3);
      const v = await openEditor(r, 2, 0, 'reopened');
      assert.equal(v.value, typed + before);
      assertEditorOnText(v, after2[0]!.lines.length, true, 'reopened Merged2 page 2 paragraph 1');
      await r.window.keyboard.press('Escape');
    });
    await run.app.close();
    run = undefined;
  });
});
