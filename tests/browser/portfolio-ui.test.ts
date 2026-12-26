/** A PDF portfolio in the Attachments dialog: the portfolio notice, its columns and values, and select-all + save. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { button, openEditorApp, openOnDisk, useHarness, writeDoc } from './editor-app';
import { startHarness, type Harness } from './harness';

let harness: Harness;
before(async () => {
  harness = await startHarness();
  useHarness(harness);
});
after(async () => harness?.close());

const SCRIPT = `
import pikepdf, sys
from pikepdf import Name, Dictionary, String
pdf = pikepdf.new()
pdf.add_blank_page(page_size=(200, 200))
for name, client, pages in (('one.txt', 'ACME', 3), ('two.txt', 'Globex', 9)):
    spec = pikepdf.AttachedFileSpec(pdf, name.encode() * 10, mime_type='text/plain', filename=name)
    spec.obj.CI = Dictionary(Type=Name.CollectionItem, Client=String(client), Pages=pages)
    pdf.attachments[name] = spec
schema = Dictionary(Type=Name.CollectionSchema,
    Client=Dictionary(Type=Name.CollectionField, Subtype=Name.S, N=String('Client'), O=2),
    Pages=Dictionary(Type=Name.CollectionField, Subtype=Name.N, N=String('Page count'), O=3))
pdf.Root.Collection = Dictionary(Type=Name.Collection, Schema=schema, View=Name.D, D=String('two.txt'))
pdf.save(sys.argv[1])
`;

describe('portfolio in the interface', () => {
  it('shows the portfolio notice with its columns, and saves every file after Select all', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-pf-ui-'));
    const out = path.join(dir, 'pf.pdf');
    const r = spawnSync('python3', ['-I', '-c', SCRIPT, out], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const { app, page, bridge } = await openEditorApp();
    try {
      const file = writeDoc('portfolio.pdf', new Uint8Array(fs.readFileSync(out)));
      await openOnDisk(page, bridge, [file], 1);
      if ((await page.getByTestId('comment-bar').count()) === 0) await button(page, 'Comment').click();
      await button(page, 'Attachments…').click();
      const dialog = page.getByTestId('attachments-dialog');
      await dialog.getByTestId('attachments-portfolio').waitFor();
      assert.match((await dialog.getByTestId('attachments-portfolio').textContent()) ?? '', /portfolio.*opens “two\.txt” first/s);
      assert.deepEqual(await dialog.getByTestId('portfolio-column').allTextContents(), ['Client', 'Page count']);
      const cells = await dialog.getByTestId('attachment-row').first().locator('td').allTextContents();
      assert.deepEqual(cells.slice(-2), ['ACME', '3']);
      await dialog.getByTestId('attachments-select-all').click();
      assert.equal(await dialog.getByTestId('attachments-save').textContent(), 'Save 2 files…');
      await dialog.getByTestId('portfolio-end').click();
      await dialog.getByTestId('attachments-portfolio').waitFor({ state: 'detached' });
      await dialog.getByText('no longer a portfolio').waitFor();
      await dialog.getByTestId('portfolio-tile').click();
      await dialog.getByTestId('attachments-portfolio').getByText(/shows them as tiles/).waitFor();
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });
});
