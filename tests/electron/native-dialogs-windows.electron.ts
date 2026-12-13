/**
 * Native Windows dialogs of the real application, answered through Windows UI Automation (tests/electron/win-dialog.ps1), not
 * stubbed: closing the window with unsaved changes shows the main process's "Unsaved changes" message box; Cancel keeps the
 * window and the changes; "Discard changes and close" closes it and the file on disk is untouched. Windows only.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { buildPdf, helvetica } from '../support/text-edit-fixtures';
import { answerDialog, capture, closeApp, launch, openFile, sha, suite, waitDirty, type Running } from './windows-support';

const windowsOnly = process.platform === 'win32' ? suite : { skip: 'SKIPPED: native Windows dialogs (Windows only)' };

/** Asks the main process to close the window, as the title bar's X does (the close handler runs; nothing is awaited here). */
function requestClose(run: Running): Promise<unknown> {
  return run.app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]?.close();
  }).catch((e: unknown) => e);
}

describe('real Electron on Windows: the native "Unsaved changes" dialog', windowsOnly, () => {
  let dir: string;
  let run: Running | undefined;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-win-dialogs-'));
  });
  after(async () => {
    await closeApp(run);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it('Cancel keeps the window and the change; "Discard changes and close" closes it and the file is untouched', async () => {
    const file = path.join(dir, 'unsaved.pdf');
    fs.writeFileSync(file, await buildPdf([{ content: 'BT /F1 14 Tf 72 700 Td (A page to rotate) Tj ET', fonts: [helvetica()] }]));
    const before = sha(file);
    run = await launch();
    const pid = run.app.process().pid as number;
    await capture(run, 'unsaved-dialog', async () => {
      const r = run as Running;
      await openFile(r, file, 1);
      await r.window.getByRole('button', { name: /^Rotate/ }).last().click();
      await waitDirty(r.window, true);

      // Close; the main process asks. Cancel.
      const closing = requestClose(r);
      const cancel = await answerDialog(pid, 'Unsaved changes', { button: 'Cancel' });
      assert.equal(cancel.code, 0, `the dialog was found and Cancel pressed: ${JSON.stringify(cancel)}`);
      assert.ok(cancel.texts?.some((t) => /unsaved changes/i.test(t)), `it says there are unsaved changes: ${JSON.stringify(cancel.texts)}`);
      assert.ok(cancel.buttons?.some((b) => b.startsWith('Discard changes and close')), `it offers to discard: ${JSON.stringify(cancel.buttons)}`);
      await closing;
      assert.equal(await r.window.isClosed(), false, 'Cancel keeps the window open');
      await waitDirty(r.window, true);

      // Close again and discard: the application ends and nothing was written.
      const exited = new Promise<void>((resolve) => r.app.process().once('exit', () => resolve()));
      void requestClose(r);
      const discard = await answerDialog(pid, 'Unsaved changes', { button: 'Discard changes and close' });
      assert.equal(discard.code, 0, `Discard pressed: ${JSON.stringify(discard)}`);
      await Promise.race([exited, new Promise((_, reject) => setTimeout(() => reject(new Error('the application did not exit after Discard')), 20_000))]);
    });
    run = undefined;
    assert.equal(sha(file), before, 'the file on disk was not changed');
  });
});
