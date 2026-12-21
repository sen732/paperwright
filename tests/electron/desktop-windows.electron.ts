/**
 * Real Electron on Windows: the desktop features of Section 15 that only a real process on a real disk can show.
 * - A recovery copy is kept while a document has unsaved changes; the app is then killed (taskkill /F /T, no chance to clean up),
 *   restarted on the same profile folder, offers the copy, recovers it as an unsaved edit and saves it over the original. The
 *   original is untouched until that save, and nothing of the copy is left in the profile afterwards.
 * - Recent documents: a file in a folder with spaces and non-ASCII letters is listed after a restart and opens from the list; once
 *   moved away it is listed as not found and is found again through the REAL Windows "Locate the PDF" dialog.
 * - Preferences are kept between launches (the profile's own files, nothing written outside it).
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { buildPdf, helvetica } from '../support/text-edit-fixtures';
import { runPython } from '../support/page-render';
import { answerDialog, button, capture, closeApp, launch, openFile, realOpenDialog, sha, suite, waitDirty, type Running } from './windows-support';

const rotations = (file: string): number[] => {
  const r = runPython('import sys\nfrom pypdf import PdfReader\nprint(",".join(str(p.rotation) for p in PdfReader(sys.argv[1]).pages))', file);
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim().split(',').map(Number);
};

/** Every file under `dir`, with its first bytes. */
function filesUnder(dir: string): Array<{ file: string; head: string }> {
  const out: Array<{ file: string; head: string }> = [];
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) {
        let head = '';
        try {
          const fd = fs.openSync(p, 'r');
          const b = Buffer.alloc(5);
          fs.readSync(fd, b, 0, 5, 0);
          fs.closeSync(fd);
          head = b.toString('latin1');
        } catch {
          head = '(locked)';
        }
        out.push({ file: p, head });
      }
    }
  };
  walk(dir);
  return out;
}

describe('real Electron on Windows: recovery after a crash, recent documents, preferences', suite, () => {
  let dir = '';
  let profile = '';
  let run: Running | undefined;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw desktop Ärende '));
    profile = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-electron-keep-'));
  });
  after(async () => {
    await closeApp(run);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it('keeps a recovery copy, survives a killed process, recovers, saves; recent list and Locate through the Windows dialog', async () => {
    const file = path.join(dir, 'Prüfung 1.pdf');
    fs.writeFileSync(file, await buildPdf([1, 2, 3].map((n) => ({ content: `BT /F1 14 Tf 72 700 Td (Recovery page ${n}) Tj ET`, fonts: [helvetica()] }))));
    const original = sha(file);

    // 1. preferences: recovery copies every 5 s; an edit; the copy is kept; then the whole process tree is killed
    run = await launch(1, { profile });
    await capture(run, 'desktop-crash', async () => {
      const r = run as Running;
      await button(r.window, 'Preferences…').click();
      await r.window.locator('#pref-autosave').selectOption('5');
      await r.window.keyboard.press('Escape');
      await openFile(r, file, 1);
      await button(r.window, 'Rotate ⟳').click();
      await waitDirty(r.window, true);
      await r.window.getByTestId('recovery-status').getByText(/Recovery copy kept/).waitFor({ timeout: 30_000 });
    });
    const pid = run.app.process().pid as number;
    const killed = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { encoding: 'utf8' });
    assert.equal(killed.status, 0, killed.stderr);
    await new Promise((res) => setTimeout(res, 1500));
    run = undefined;
    assert.equal(sha(file), original, 'the killed app did not change the original');
    const copies = filesUnder(path.join(profile, 'recovery')).filter((f) => f.head.startsWith('%PDF'));
    assert.ok(copies.length >= 1, `a recovery copy is on disk: ${JSON.stringify(filesUnder(profile).map((f) => path.relative(profile, f.file)))}`);

    // 2. restart on the same profile: the copy is offered, recovered as an unsaved edit, saved over the original
    run = await launch(1, { profile });
    await capture(run, 'desktop-recover', async () => {
      const r = run as Running;
      const dialog = r.window.getByTestId('recovery-dialog');
      await dialog.waitFor({ timeout: 30_000 });
      const items = dialog.getByTestId('recovery-item');
      assert.equal(await items.count(), 1);
      assert.match(await items.first().innerText(), /Prüfung 1\.pdf[\s\S]*original file is unchanged/);
      await dialog.getByRole('button', { name: 'Recover Prüfung 1.pdf' }).click();
      await r.window.waitForSelector('.pw-page-host:not([hidden]) .pw-page[data-page="1"] canvas', { timeout: 30_000 });
      await waitDirty(r.window, true);
      assert.equal(sha(file), original, 'recovering alone does not write the original');
      if (await dialog.isVisible()) await dialog.getByRole('button', { name: 'Decide later' }).click();
      await r.window.keyboard.press('Control+s');
      await waitDirty(r.window, false);
      // the autosave preference was kept from the first launch
      await button(r.window, 'Preferences…').click();
      assert.equal(await r.window.locator('#pref-autosave').inputValue(), '5');
      await r.window.keyboard.press('Escape');
    });
    assert.equal(await closeApp(run), 'closed');
    run = undefined;
    assert.deepEqual(rotations(file), [90, 0, 0], 'the recovered rotation was saved into the original');
    const left = filesUnder(path.join(profile, 'recovery')).filter((f) => f.head.startsWith('%PDF'));
    assert.deepEqual(left, [], 'no recovery copy is left once the work was saved');

    // 3. restart: nothing to recover; the file is in the recent list and opens from it
    run = await launch(1, { profile });
    await capture(run, 'desktop-recent', async () => {
      const r = run as Running;
      await r.window.waitForTimeout(2000);
      assert.equal(await r.window.getByTestId('recovery-dialog').count(), 0, 'nothing is offered after a clean close');
      await button(r.window, 'Recent…').click();
      const recent = r.window.getByTestId('recent-dialog');
      await recent.getByTestId('recent-item').filter({ hasText: 'Prüfung 1.pdf' }).waitFor();
      await recent.getByRole('button', { name: 'Open Prüfung 1.pdf' }).click();
      await r.window.waitForSelector('.pw-page-host:not([hidden]) .pw-page[data-page="3"]', { timeout: 30_000 });
    });
    assert.equal(await closeApp(run), 'closed');
    run = undefined;

    // 4. the file moves while the app is closed: listed as not found, found again through the real Windows dialog
    const moved = path.join(dir, 'verschoben Ä', 'Prüfung 1 (moved).pdf');
    fs.mkdirSync(path.dirname(moved));
    fs.renameSync(file, moved);
    run = await launch(1, { profile });
    await capture(run, 'desktop-locate', async () => {
      const r = run as Running;
      await realOpenDialog(r);
      await button(r.window, 'Recent…').click();
      const recent = r.window.getByTestId('recent-dialog');
      const item = recent.getByTestId('recent-item').filter({ hasText: 'Prüfung 1.pdf' });
      await item.getByText(/Not found/).waitFor({ timeout: 15_000 });
      const answering = answerDialog(r.app.process().pid as number, 'Locate the PDF', { fileName: moved, timeoutMs: 30_000 });
      await recent.getByRole('button', { name: 'Locate Prüfung 1.pdf' }).click();
      const report = await answering;
      assert.equal(report.code, 0, `the Windows dialog was answered: ${JSON.stringify(report)}`);
      await r.window.waitForSelector('.pw-page-host:not([hidden]) .pw-page[data-page="3"]', { timeout: 30_000 });
    });
    assert.equal(await closeApp(run), 'closed');
    run = undefined;
    assert.deepEqual(rotations(moved), [90, 0, 0], 'the moved file was opened, not changed');

    // nothing of the documents is kept in the profile apart from the lists (no PDF bytes)
    const pdfs = filesUnder(profile).filter((f) => f.head.startsWith('%PDF'));
    assert.deepEqual(pdfs.map((f) => path.relative(profile, f.file)), [], 'no copy of a document is left in the profile');
  });
});
