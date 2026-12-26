/**
 * Shared pieces of the real-Electron Windows acceptance tests: launching the built application with Playwright, answering
 * the native open and save dialogs, measuring the text editor, keeping screenshots and geometry on failure, and the
 * independent tools (qpdf, poppler) that check saved files. Not a test file itself.
 */

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron, type ElectronApplication, type Page } from 'playwright';
import { toolbarControl } from '../support/toolbar';
import { appUnderTest } from './app-under-test';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const mainEntry = path.join(root, 'dist', 'main', 'main.mjs');
export const artifacts = path.join(root, 'test-results', 'windows-electron');
const require = createRequire(import.meta.url);
export const hasElectron = (() => {
  try {
    require.resolve('electron');
    return true;
  } catch {
    return false;
  }
})();
export const helperBuilt = fs.existsSync(path.join(root, 'dist', 'native', 'pw-replace.exe'));
export const skipReason = !hasElectron
  ? 'SKIPPED: the "electron" package is not installed'
  : !fs.existsSync(mainEntry)
    ? 'SKIPPED: dist/ is missing; run "npm run build"'
    : process.platform === 'win32' && !helperBuilt
      ? 'SKIPPED: dist/native/pw-replace.exe is missing; run "npm run build:helper"'
      : false;
if (skipReason) console.warn(`[electron text-edit tests] ${skipReason}`);
export const suite = skipReason ? { skip: skipReason } : {};

export const merged2 = process.env.PAPERWRIGHT_MERGED2 ?? '';
export const merged2Skip = merged2 === '' ? 'SKIPPED: set PAPERWRIGHT_MERGED2 to the owner\'s Merged2.pdf (a personal file that is not in the repository)' : !fs.existsSync(merged2) ? `SKIPPED: PAPERWRIGHT_MERGED2 does not exist: ${merged2}` : false;

// ---------------------------------------------------------------------------------------------------------------------------
// Independent tools

export function findTool(name: string, extra: string[] = []): string | null {
  const exe = process.platform === 'win32' ? `${name}.exe` : name;
  for (const dir of [...(process.env.PATH ?? '').split(path.delimiter), ...extra]) {
    if (dir && fs.existsSync(path.join(dir, exe))) return path.join(dir, exe);
  }
  return null;
}
export const qpdf = process.env.PAPERWRIGHT_QPDF ?? findTool('qpdf', ['C:\\Program Files\\qpdf 12.4.2\\bin']);
export const pdftotext = findTool('pdftotext', ['C:\\Program Files\\Git\\ucrt64\\bin', 'C:\\Program Files\\Git\\mingw64\\bin']);

export function qpdfCheck(file: string): void {
  assert.ok(qpdf, 'qpdf is required to check saved files (docs/WINDOWS-BUILD.md)');
  const r = spawnSync(qpdf, ['--check', file], { encoding: 'utf8' });
  assert.ok(r.status === 0 || r.status === 3, `qpdf --check failed (${r.status}): ${r.stdout}${r.stderr}`);
  assert.match(r.stdout, /No syntax or stream encoding errors/);
}

/** Page text from pdftotext (poppler or xpdf; neither shares code with Paperwright), as it prints it. */
export function textOf(file: string, page: number): string {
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
export function pageHolds(raw: string, text: string): boolean {
  if (wordsInOrder(norm(text), norm(raw))) return true;
  const compact = (t: string): string => norm(t).replace(/\s+/g, '');
  const body = raw.split(/\r?\n/).filter((l) => l.trim().length > 3).join(' ');
  return compact(body).includes(compact(text));
}
export const norm = (s: string): string => s.replace(/[\u2018\u2019`']/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/[\u2013\u2014]/g, '-').replace(/\s+/g, ' ').trim().toUpperCase();

/** True when the words of `needle` appear in `hay` in order (other words, such as watermark letters, may come between). */
export function wordsInOrder(needle: string, hay: string): boolean {
  const words = hay.split(' ');
  let at = 0;
  for (const w of needle.split(' ')) {
    while (at < words.length && words[at] !== w) at++;
    if (at >= words.length) return false;
    at++;
  }
  return true;
}

export const sha = (file: string): string => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

// ---------------------------------------------------------------------------------------------------------------------------
// Driving the application

export interface Running {
  app: ElectronApplication;
  window: Page;
  problems: string[];
}

/** `profile`: a profile folder the caller owns and keeps between launches (restarts, recovery after a crash); not deleted on close. `open`: files to start with. `switches`: extra Chromium switches. */
export async function launch(scale = 1, options: { profile?: string; open?: string[]; switches?: string[] } = {}): Promise<Running> {
  const args = [...appUnderTest.entry];
  if (scale !== 1) args.unshift(`--force-device-scale-factor=${scale}`);
  const asRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  if (process.env.PAPERWRIGHT_ELECTRON_NO_SANDBOX === '1' || asRoot) args.unshift('--no-sandbox');
  // Its own profile folder for every launch: the tests never share settings with, or hold the single-instance lock of, a
  // Paperwright the owner has open on the same PC (a second instance would quit and bring the owner's window forward).
  const owned = options.profile === undefined;
  const profile = options.profile ?? fs.mkdtempSync(path.join(os.tmpdir(), 'pw-electron-profile-'));
  args.unshift(`--user-data-dir=${profile}`);
  // PDFs to start with, as Windows passes a double-clicked file.
  args.unshift(...(options.switches ?? []));
  args.push(...(options.open ?? []));
  const app = await electron.launch({ args, executablePath: appUnderTest.executablePath, timeout: 60_000 });
  if (owned) app.once('close', () => fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const window = await app.firstWindow();
  const problems: string[] = [];
  window.on('console', (m) => {
    if (m.type() === 'error') problems.push(`console.error: ${m.text()}`);
  });
  window.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  await window.waitForSelector('.pw-app', { timeout: 30_000 });
  return { app, window, problems };
}

/**
 * Closes the application. A document with unsaved changes makes the main process ask in a native message box, which Playwright
 * cannot answer (a test that failed half-way leaves one behind); after `waitMs` the process tree is ended instead, so a failure
 * never hangs the run. Returns how it ended.
 */
export async function closeApp(run: Running | undefined, waitMs = 15_000): Promise<'closed' | 'killed' | 'none'> {
  if (!run) return 'none';
  const pid = run.app.process().pid;
  let timer: NodeJS.Timeout | undefined;
  const closed = await Promise.race([
    run.app.close().then(() => true, () => true),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), waitMs);
    }),
  ]);
  clearTimeout(timer);
  if (closed) return 'closed';
  if (pid !== undefined) {
    if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F']);
    else process.kill(pid, 'SIGKILL');
  }
  return 'killed';
}

export const button = (page: Page, name: string) => toolbarControl(page, page.getByRole('button', { name, exact: true }));
export const pageSel = (n: number) => `.pw-page-host:not([hidden]) .pw-page[data-page="${n}"]`;
export const editable = (n: number) => `${pageSel(n)} .pw-editbox:not(.is-locked)`;

export async function openFile(run: Running, file: string, page = 1): Promise<void> {
  await run.app.evaluate(({ dialog }, p: string) => {
    const g = globalThis as { __pwRealOpenDialog?: typeof dialog.showOpenDialog };
    g.__pwRealOpenDialog ??= dialog.showOpenDialog;
    dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [p] })) as typeof dialog.showOpenDialog;
  }, file);
  await button(run.window, 'Open').click();
  await run.window.waitForSelector(`${pageSel(page)} canvas`, { timeout: 30_000 });
}

/** Puts back the real Windows open/folder dialog after `openFile` (or a test) answered it in the main process. */
export async function realOpenDialog(run: Running): Promise<void> {
  await run.app.evaluate(({ dialog }) => {
    const g = globalThis as { __pwRealOpenDialog?: typeof dialog.showOpenDialog };
    if (g.__pwRealOpenDialog) dialog.showOpenDialog = g.__pwRealOpenDialog;
  });
}

/**
 * Runs an action that starts an edit and resolves once that edit has been applied (not for Undo/Redo themselves: they queue and do not turn Undo off). The app turns Undo off while an
 * edit is being applied, and a click that lands in that moment is dropped, as a button that is off ignores it; a test clicking Undo
 * straight after typing a bookmark name could lose its click that way (Windows timing). This waits for Undo to go off and back on.
 */
export async function edited(page: Page, action: () => Promise<void>): Promise<void> {
  // a string, not a function: the test runner's compiler would add helpers the page does not have
  await page.evaluate(`(() => {
    globalThis.__pwEditCycle?.stop();
    const state = { off: false, done: false, stop: () => observer.disconnect() };
    const observer = new MutationObserver(() => {
      const b = [...document.querySelectorAll('button')].find((x) => x.textContent === 'Undo');
      if (!b) return;
      if (b.disabled) state.off = true;
      else if (state.off) { state.done = true; observer.disconnect(); }
    });
    observer.observe(document.body, { subtree: true, attributes: true, attributeFilter: ['disabled'], childList: true });
    globalThis.__pwEditCycle = state;
  })()`);
  await action();
  await page.waitForFunction(() => (globalThis as { __pwEditCycle?: { done: boolean } }).__pwEditCycle?.done === true, undefined, { timeout: 30_000 });
}

export async function waitDirty(page: Page, dirty: boolean): Promise<void> {
  await page.waitForFunction((d) => (document.querySelectorAll('[data-testid="dirty-indicator"]').length > 0) === d, dirty, { timeout: 30_000 });
}

/** Goes to the page and turns Edit text on; resolves when the page's editable boxes are there. */
export async function editTextOn(run: Running, page: number, count: number): Promise<void> {
  await run.window.locator(`.pw-thumb-host:not([hidden]) .pw-thumb[data-page="${page}"]`).click();
  await run.window.waitForSelector(`${pageSel(page)} canvas`, { timeout: 30_000 });
  await button(run.window, 'Edit text').click();
  await run.window.waitForFunction(({ s, c }) => document.querySelectorAll(s).length === c, { s: editable(page), c: count }, { timeout: 30_000 }).catch(async (e) => {
    const n = await run.window.locator(editable(page)).count();
    throw new Error(`expected ${count} editable paragraphs on page ${page}, found ${n}: ${(e as Error).message}`);
  });
}

export interface Box { x: number; y: number; width: number; height: number }
export const iou = (a: Box, b: Box): number => {
  const ix = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
  const iy = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
  const inter = ix * iy;
  return inter / (a.width * a.height + b.width * b.height - inter);
};

export interface EditorView {
  box: Box;
  editor: Box;
  value: string;
  frameTransform: string | null;
  lineHeight: number;
  scrollHeight: number;
  dpr: number;
}

/** Clicks the paragraph's box (at a point on its text) and measures the editor that opens. */
export async function openEditor(run: Running, page: number, index: number, label: string): Promise<EditorView> {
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

export async function failureArtifacts(run: Running | undefined, label: string): Promise<void> {
  if (!run) return;
  fs.mkdirSync(artifacts, { recursive: true });
  const safe = label.replace(/[^\w.-]+/g, '_');
  // Bounded: a native dialog left open by the failure blocks the main process, and nothing here may hang the run.
  const bounded = <T,>(p: Promise<T>, fallback: T): Promise<T> => Promise.race([p.catch(() => fallback), new Promise<T>((r) => setTimeout(() => r(fallback), 10_000))]);
  await bounded(run.window.screenshot({ path: path.join(artifacts, `${safe}.png`), timeout: 10_000 }).then(() => undefined), undefined);
  const hasEditor = await bounded(run.window.locator('textarea.pw-edittext').count(), 0);
  if (hasEditor) {
    await bounded(run.window.keyboard.press('Control+Alt+d'), undefined);
    const geo = await bounded(run.window.evaluate('window.__pwTextGeometry'), null);
    if (geo) fs.writeFileSync(path.join(artifacts, `${safe}.geometry.json`), JSON.stringify(geo, null, 2));
  }
}

/** Runs `body`; on failure keeps a screenshot and the editor geometry before rethrowing. */
export async function capture<T>(run: Running | undefined, label: string, body: () => Promise<T>): Promise<T> {
  try {
    return await body();
  } catch (error) {
    await failureArtifacts(run, label);
    throw error;
  }
}

/** The editor lies on the paragraph and shows its lines: position, size, turn and line count. */
export function assertEditorOnText(v: EditorView, lines: number, turned: boolean, label: string): void {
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
// Native Windows dialogs (Windows UI Automation through win-dialog.ps1)

const dialogScript = path.join(path.dirname(fileURLToPath(import.meta.url)), 'win-dialog.ps1');

export interface DialogReport { found: boolean; texts?: string[]; buttons?: string[]; pressed?: string | null; fileName?: string; error?: string; code: number }

/**
 * Waits for the application's native dialog titled `title` and answers it: presses `button` (a message box), or types `fileName`
 * into a file dialog and presses its Save/Open button. Resolves with what the dialog showed.
 */
export function answerDialog(pid: number, title: string, answer: { button?: string; fileName?: string; timeoutMs?: number }): Promise<DialogReport> {
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', dialogScript, '-ProcessId', String(pid), '-Title', title];
  if (answer.button) args.push('-Button', answer.button);
  if (answer.fileName) args.push('-FileName', answer.fileName);
  if (answer.timeoutMs) args.push('-TimeoutMs', String(answer.timeoutMs));
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', args, { windowsHide: true });
    let out = '';
    let err = '';
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr.on('data', (d: Buffer) => (err += d.toString()));
    child.on('error', reject);
    child.on('close', (code) => {
      const line = out.trim().split(/\r?\n/).pop() ?? '';
      try {
        resolve({ ...(JSON.parse(line) as DialogReport), code: code ?? -1 });
      } catch {
        reject(new Error(`win-dialog.ps1 gave no report (exit ${code}): ${out}${err}`));
      }
    });
  });
}
