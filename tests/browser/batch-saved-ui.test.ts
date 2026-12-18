/** Saved batch workflows: saved by name, kept across restarts (they live in the stored preferences), applied, replaced and deleted. */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { Page } from 'playwright';
import { PDFDocument } from 'pdf-lib';
import { button, openEditorApp, openOnDisk, useHarness, writeDoc } from './editor-app';
import { startHarness, type Harness } from './harness';

let harness: Harness;
before(async () => {
  harness = await startHarness();
  useHarness(harness);
});
after(async () => harness?.close());

async function openBatch(page: Page, file: string, bridge: Parameters<typeof openOnDisk>[1]): Promise<ReturnType<Page['getByTestId']>> {
  await openOnDisk(page, bridge, [file], 1);
  if ((await page.getByTestId('comment-bar').count()) === 0) await button(page, 'Comment').click();
  await button(page, 'Batch…').click();
  const dialog = page.getByTestId('batch-dialog');
  await dialog.getByTestId('batch-saved').waitFor();
  return dialog;
}

describe('saved batch workflows', () => {
  it('saves a named workflow, offers it again after a restart, applies its settings, replaces and deletes it', async () => {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-wf-'));
    const doc = await PDFDocument.create();
    doc.addPage([200, 200]);
    const file = writeDoc('wf.pdf', await doc.save());

    const first = await openEditorApp({ userDataDir, instance: 'one' });
    try {
      const dialog = await openBatch(first.page, file, first.bridge);
      assert.deepEqual(await dialog.getByTestId('batch-saved-list').locator('option').allTextContents(), ['None saved yet']);
      assert.equal(await dialog.getByTestId('batch-saved-save').isDisabled(), true, 'a name is needed');
      await dialog.getByTestId('batch-prefix').fill('LAW-');
      await dialog.getByTestId('batch-digits').fill('4');
      await dialog.getByTestId('batch-start').fill('500');
      await dialog.getByTestId('batch-mode').selectOption('restart');
      await dialog.getByTestId('batch-saved-name').fill('Court bundle');
      await dialog.getByTestId('batch-saved-save').click();
      await dialog.getByTestId('batch-notes').getByText('Saved the workflow “Court bundle”.').waitFor();
      assert.deepEqual(first.app.problems, []);
    } finally {
      await first.app.close();
    }
    const stored = JSON.parse(fs.readFileSync(path.join(userDataDir, 'preferences.json'), 'utf8')) as { workflows: Array<Record<string, string>> };
    assert.equal(stored.workflows.length, 1);
    assert.equal(stored.workflows[0]!.prefix, 'LAW-');

    const second = await openEditorApp({ userDataDir, instance: 'two', startup: true });
    try {
      const dialog = await openBatch(second.page, file, second.bridge);
      assert.deepEqual(await dialog.getByTestId('batch-saved-list').locator('option').allTextContents(), ['Choose a saved workflow…', 'Court bundle']);
      await dialog.getByTestId('batch-saved-list').selectOption('Court bundle');
      assert.equal(await dialog.getByTestId('batch-prefix').inputValue(), 'LAW-');
      assert.equal(await dialog.getByTestId('batch-digits').inputValue(), '4');
      assert.equal(await dialog.getByTestId('batch-start').inputValue(), '500');
      assert.equal(await dialog.getByTestId('batch-mode').inputValue(), 'restart');
      // Saving under the same name replaces it instead of adding a second one.
      await dialog.getByTestId('batch-start').fill('900');
      await dialog.getByTestId('batch-saved-save').click();
      await dialog.getByTestId('batch-notes').getByText('Saved the workflow “Court bundle”.').waitFor();
      assert.deepEqual(await dialog.getByTestId('batch-saved-list').locator('option').allTextContents(), ['Choose a saved workflow…', 'Court bundle']);
      // A different simple workflow can be saved too, then deleted.
      await dialog.getByTestId('batch-workflow').selectOption({ index: 1 });
      await dialog.getByTestId('batch-saved-name').fill('Other');
      await dialog.getByTestId('batch-saved-save').click();
      await dialog.getByTestId('batch-saved-list').locator('option', { hasText: 'Other' }).waitFor({ state: 'attached' });
      await dialog.getByTestId('batch-saved-list').selectOption('Other');
      await dialog.getByTestId('batch-saved-delete').click();
      await dialog.getByTestId('batch-notes').getByText('Deleted the workflow “Other”.').waitFor();
      assert.deepEqual(await dialog.getByTestId('batch-saved-list').locator('option').allTextContents(), ['Choose a saved workflow…', 'Court bundle']);
      assert.deepEqual(second.app.problems, []);
    } finally {
      await second.app.close();
    }
    const after = JSON.parse(fs.readFileSync(path.join(userDataDir, 'preferences.json'), 'utf8')) as { workflows: Array<Record<string, string>> };
    assert.deepEqual(after.workflows.map((w) => [w.name, w.start]), [['Court bundle', '900']]);
  });
});
