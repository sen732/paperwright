/**
 * Attachments in the application: list and details, add (undoable), save to disk (one file and several), remove with confirmation,
 * save and reopen. The saved files are read by pikepdf, pypdf and qpdf; extracted bytes are compared with the originals.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { Page } from 'playwright';
import { runPython } from '../support/page-render';
import { button, expectDirty, onDisk, openEditorApp, openOnDisk, useHarness, writeDoc } from './editor-app';
import { startHarness, waitForPageRendered, type Harness } from './harness';

let harness: Harness;
before(async () => {
  harness = await startHarness();
  useHarness(harness);
});
after(async () => harness?.close());

const blob = Buffer.from(Array.from({ length: 3000 }, (_, i) => (i * 13 + 5) & 255));
const sheet = Buffer.from('a,b\n1,2\n'.repeat(100));

function fixture(dir: string): Uint8Array {
  fs.writeFileSync(path.join(dir, 'blob.bin'), blob);
  fs.writeFileSync(path.join(dir, 'sheet.csv'), sheet);
  const out = path.join(dir, 'fixture.pdf');
  const r = runPython(
    `
import pikepdf, sys
d = sys.argv[1]
pdf = pikepdf.new()
pdf.add_blank_page(page_size=(300, 300))
pdf.attachments['blob.bin'] = pikepdf.AttachedFileSpec(pdf, open(d + '/blob.bin', 'rb').read(), mime_type='application/octet-stream', description='Raw data', filename='blob.bin')
pdf.attachments['sheet.csv'] = pikepdf.AttachedFileSpec(pdf, open(d + '/sheet.csv', 'rb').read(), mime_type='text/csv', filename='sheet.csv')
pdf.attachments['run.exe'] = pikepdf.AttachedFileSpec(pdf, b'MZ fake', filename='run.exe')
pdf.save(sys.argv[2])
`,
    dir,
    out,
  );
  assert.equal(r.status, 0, r.stderr);
  return new Uint8Array(fs.readFileSync(out));
}

async function openBar(page: Page): Promise<void> {
  if ((await page.getByTestId('comment-bar').count()) === 0) await button(page, 'Comment').click();
}

const names = (bytes: Uint8Array, dir: string, n: number): string[] => {
  const f = path.join(dir, `chk${n}.pdf`);
  fs.writeFileSync(f, bytes);
  assert.equal(spawnSync('qpdf', ['--check', f]).status, 0);
  const r = runPython("import pikepdf,sys,json\npdf = pikepdf.open(sys.argv[1])\nprint(json.dumps(sorted(pdf.attachments.keys())))", f);
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout) as string[];
};

describe('attachments, in the application', () => {
  it('lists, shows details and warnings, adds (undo/redo), saves out, removes, and a saved file reopens correctly', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-attui-'));
    const file = writeDoc('attach-ui.pdf', fixture(dir));
    const { app, page, bridge } = await openEditorApp();
    try {
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await openBar(page);
      await button(page, 'Attachments…').click();
      const dialog = page.getByTestId('attachments-dialog');
      await dialog.getByTestId('attachments-table').waitFor();
      const rows = dialog.getByTestId('attachment-row');
      assert.equal(await rows.count(), 3);
      // details, and the warning for the program-like name
      await rows.filter({ hasText: 'blob.bin' }).click();
      const detail = dialog.getByTestId('attachment-detail');
      assert.match(await detail.innerText(), /Raw data/);
      assert.match(await detail.innerText(), /3,000 bytes/);
      assert.match(await detail.innerText(), /matches the data/);
      await rows.filter({ hasText: 'run.exe' }).click();
      await dialog.getByTestId('attachment-risky').waitFor();

      // add a file: one undoable edit
      const extra = path.join(dir, 'extra.txt');
      fs.writeFileSync(extra, 'extra attachment text');
      bridge.nextPick = extra;
      await dialog.getByTestId('attachments-add').click();
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="attachment-row"]').length === 4);
      await expectDirty(page, true);
      await dialog.getByRole('button', { name: 'Close' }).click();
      await button(page, 'Undo').click();
      await expectDirty(page, false);
      await button(page, 'Attachments…').click();
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="attachment-row"]').length === 3);
      await dialog.getByRole('button', { name: 'Close' }).click();
      await button(page, 'Redo').click();
      await expectDirty(page, true);

      // save one attachment to disk
      await button(page, 'Attachments…').click();
      await dialog.getByTestId('attachments-table').waitFor();
      await dialog.getByLabel('Select blob.bin').check();
      const outFile = path.join(dir, 'saved-blob.bin');
      bridge.nextSave = outFile;
      await dialog.getByTestId('attachments-save').click();
      await dialog.getByTestId('attachments-messages').getByText(/Saved saved-blob\.bin/).waitFor();
      assert.equal(Buffer.compare(fs.readFileSync(outFile), blob), 0);

      // save two to a folder (the first stays checked)
      await dialog.getByLabel('Select sheet.csv').check();
      const folder = path.join(dir, 'folder');
      fs.mkdirSync(folder);
      fs.writeFileSync(path.join(folder, 'sheet.csv'), 'already here');
      bridge.nextFolder = folder;
      await dialog.getByTestId('attachments-save').click();
      await dialog.getByTestId('attachments-messages').getByText(/sheet \(2\)\.csv/).waitFor();
      assert.equal(fs.readFileSync(path.join(folder, 'sheet.csv'), 'utf8'), 'already here', 'an existing file is never overwritten');
      assert.equal(Buffer.compare(fs.readFileSync(path.join(folder, 'sheet (2).csv')), sheet), 0);
      assert.equal(Buffer.compare(fs.readFileSync(path.join(folder, 'blob.bin')), blob), 0);

      // remove two, with confirmation
      await dialog.getByTestId('attachments-remove').click();
      await dialog.getByTestId('attachments-remove-confirm').click();
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="attachment-row"]').length === 2);
      await dialog.getByRole('button', { name: 'Close' }).click();
      await button(page, 'Save').click();
      await expectDirty(page, false);
      const saved = await onDisk(file);
      assert.deepEqual(names(saved, dir, 1), ['extra.txt', 'run.exe']);
      assert.equal(Buffer.compare(Buffer.from(JSON.parse(runPython("import pikepdf,sys,json\npdf = pikepdf.open(sys.argv[1])\nprint(json.dumps(list(pdf.attachments['extra.txt'].get_file().read_bytes())))", file).stdout) as number[]), Buffer.from('extra attachment text')), 0);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }

    // a fresh start shows the same list
    const second = await openEditorApp();
    try {
      await openOnDisk(second.page, second.bridge, [file], 1);
      await waitForPageRendered(second.page, 1);
      await openBar(second.page);
      await button(second.page, 'Attachments…').click();
      const rows = second.page.getByTestId('attachments-dialog').getByTestId('attachment-row');
      await rows.first().waitFor();
      assert.equal(await rows.count(), 2);
      assert.deepEqual(second.app.problems, []);
    } finally {
      await second.app.close();
    }
  });

  it('a document without attachments says so, and the dialog explains a failed pick', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-attui2-'));
    const empty = path.join(dir, 'empty.pdf');
    runPython("import pikepdf,sys\npdf=pikepdf.new(); pdf.add_blank_page(); pdf.save(sys.argv[1])", empty);
    const file = writeDoc('attach-empty.pdf', new Uint8Array(fs.readFileSync(empty)));
    const { app, page, bridge } = await openEditorApp();
    try {
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await openBar(page);
      await button(page, 'Attachments…').click();
      const dialog = page.getByTestId('attachments-dialog');
      await dialog.getByTestId('attachments-empty').waitFor();
      assert.equal(await dialog.getByTestId('attachments-save').isDisabled(), true);
      bridge.nextPick = path.join(dir, 'does-not-exist.bin');
      await dialog.getByTestId('attachments-add').click();
      await dialog.getByTestId('attachments-messages').waitFor();
      assert.match(await dialog.getByTestId('attachments-messages').innerText(), /does-not-exist\.bin/);
      await expectDirty(page, false);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });
});
