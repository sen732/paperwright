/**
 * Hidden data in the application: unused pictures and fonts anywhere in the document are listed, removed on request, can be
 * undone and redone, and the saved file, reopened in a fresh application, no longer holds them while pages look the same.
 * Independent checks: raw-byte carving through every filter (tests/support/recovery), poppler renders, qpdf.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { PDFDocument, PDFName, StandardFonts } from 'pdf-lib';
import { assertValidPdf } from '../support/edit-assertions';
import { containsBytes } from '../support/recovery';
import { button, expectDirty, onDisk, openEditorApp, openOnDisk, useHarness, writeDoc } from './editor-app';
import { startHarness, waitForPageRendered, type Harness } from './harness';

let h: Harness;
before(async () => {
  h = await startHarness();
  useHarness(h);
});
after(async () => {
  await h?.close();
});

const N = PDFName.of;
function pixels(seed: number): Uint8Array {
  const out = new Uint8Array(32 * 32 * 3);
  for (let i = 0; i < out.length; i++) out[i] = (i * 37 + seed * 101 + ((i >> 5) ^ seed)) & 0xff;
  return out;
}
const needle = (seed: number): Uint8Array => pixels(seed).slice(300, 380);

/** Two pages: page 1 draws picture 1 and lists picture 2; page 2 lists picture 3 and draws nothing from it. */
async function fixture(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const ctx = doc.context;
  const picture = (seed: number) => ctx.register(ctx.flateStream(pixels(seed), { Type: 'XObject', Subtype: 'Image', Width: 32, Height: 32, ColorSpace: 'DeviceRGB', BitsPerComponent: 8 }));
  const p1 = doc.addPage([300, 300]);
  p1.node.set(N('Resources'), ctx.obj({ Font: { F1: font.ref }, XObject: { Im1: picture(1), Im2: picture(2) } }));
  p1.node.set(N('Contents'), ctx.register(ctx.flateStream('BT /F1 12 Tf 20 250 Td (First page) Tj ET q 80 0 0 80 20 120 cm /Im1 Do Q')));
  const p2 = doc.addPage([300, 300]);
  p2.node.set(N('Resources'), ctx.obj({ Font: { F1: font.ref }, XObject: { Im3: picture(3) } }));
  p2.node.set(N('Contents'), ctx.register(ctx.flateStream('BT /F1 12 Tf 20 250 Td (Second page) Tj ET')));
  return doc.save({ useObjectStreams: false });
}

function renders(bytes: Uint8Array): Buffer[] {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-urui-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.pdf'), bytes);
    const r = spawnSync('pdftoppm', ['-r', '40', '-gray', path.join(dir, 'a.pdf'), path.join(dir, 'p')]);
    assert.equal(r.status, 0, String(r.stderr));
    return fs.readdirSync(dir).filter((f) => f.startsWith('p-')).sort().map((f) => fs.readFileSync(path.join(dir, f)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('Hidden data: unused pictures and resources, in the application', () => {
  it('lists them, removes them, undo and redo work, and the saved file reopened has none of the unused pixels', async () => {
    const original = await fixture();
    const file = writeDoc('unused.pdf', original);
    const first = await openEditorApp();
    try {
      const { app, page, bridge } = first;
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      if ((await page.getByTestId('comment-bar').count()) === 0) await button(page, 'Comment').click();
      await button(page, 'Hidden data…').click();
      const dialog = page.getByTestId('hidden-data-dialog');
      const item = dialog.getByText(/unused picture/);
      await item.waitFor();
      assert.ok(await dialog.getByRole('checkbox').first().isChecked(), 'offered and selected');
      await button(page, 'Remove').click();
      await expectDirty(page, true);

      await button(page, 'Undo').click();
      await expectDirty(page, false);
      await button(page, 'Redo').click();
      await expectDirty(page, true);

      await button(page, 'Save').click();
      await expectDirty(page, false);
      const saved = await onDisk(file);
      await assertValidPdf(saved, 2, 'cleaned');
      for (const seed of [2, 3]) assert.ok(!containsBytes(saved, needle(seed)), `unused picture ${seed} gone`);
      assert.ok(containsBytes(saved, needle(1)), 'the drawn picture stays');
      const before = renders(original);
      const after = renders(saved);
      after.forEach((b, i) => assert.ok(b.equals(before[i]!), `page ${i + 1} looks the same`));
      assert.deepEqual(app.problems, []);
    } finally {
      await first.app.close();
    }
    // reopen in a fresh application: no unused resource is offered any more (other kinds, such as document information, may still be)
    const second = await openEditorApp();
    try {
      const { app, page, bridge } = second;
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      if ((await page.getByTestId('comment-bar').count()) === 0) await button(page, 'Comment').click();
      await button(page, 'Hidden data…').click();
      const dialog = page.getByTestId('hidden-data-dialog');
      await dialog.getByText(/Looking for hidden data/).waitFor({ state: 'detached' });
      assert.ok(!/unused/.test(await dialog.innerText()), await dialog.innerText());
      assert.deepEqual(app.problems, []);
    } finally {
      await second.app.close();
    }
  });
});
