/** A damaged file opens as a repaired copy: a plain-words notice, unsaved from the start, and the original file is never touched. */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { startHarness, waitForPageRendered, type Harness } from './harness';
import { button, expectDirty, onDisk, openEditorApp, openOnDisk, useHarness, writeDoc } from './editor-app';
import { assertValidPdf } from '../support/edit-assertions';
import { makeFeatureDoc } from '../support/edit-fixtures';

let h: Harness;
before(async () => {
  h = await startHarness();
  useHarness(h);
});
after(async () => {
  await h?.close();
});

function damaged(bytes: Uint8Array): Uint8Array {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-repair-'));
  const input = path.join(dir, 'in.pdf');
  const output = path.join(dir, 'out.pdf');
  fs.writeFileSync(input, bytes);
  execFileSync('qpdf', ['--object-streams=disable', '--stream-data=uncompress', input, output]);
  const text = fs.readFileSync(output, 'latin1');
  const catalog = /\d+ 0 obj\n<<[^>]*\/Type \/Catalog[^>]*>>\nendobj\n/.exec(text)![0];
  const tree = /\d+ 0 obj\n<<[^>]*\/Type \/Pages[^>]*>>\nendobj\n/.exec(text)![0];
  const cut = text.replace(catalog, '').replace(tree, '');
  return new Uint8Array(Buffer.from(cut.slice(0, cut.lastIndexOf('xref')), 'latin1'));
}

describe('repair on open', () => {
  it('opens a file with no page tree as a repaired copy, and saves it only under a new name', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const broken = damaged(await makeFeatureDoc({ pages: 4 }));
      const file = writeDoc('broken.pdf', broken);
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await page.locator('.pw-notice').filter({ hasText: /was damaged/ }).waitFor();
      const notice = (await page.locator('.pw-notice').filter({ hasText: /was damaged/ }).first().textContent()) ?? '';
      assert.match(notice, /4 pages recovered/);
      assert.match(notice, /original file has not been changed/);
      await expectDirty(page, true);
      // Save does not write over the damaged original: it asks where to keep the repaired copy.
      const target = path.join(path.dirname(file), 'repaired.pdf');
      bridge.nextSave = target;
      await button(page, 'Save').click();
      await expectDirty(page, false);
      assert.deepEqual(await onDisk(file), broken, 'the damaged original is exactly as it was');
      await assertValidPdf(await onDisk(target), 4, 'the repaired copy');
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('still reports a file that cannot be repaired, in plain words', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const file = writeDoc('hopeless.pdf', new Uint8Array(Buffer.from('%PDF-1.4\nthis is not really a document\n')));
      bridge.nextOpen = [file];
      await page.getByRole('button', { name: 'Open', exact: true }).click();
      await page.locator('.pw-notice').filter({ hasText: /hopeless\.pdf/ }).first().waitFor();
      assert.equal(await page.locator('.pw-tab').count(), 0);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });
});
