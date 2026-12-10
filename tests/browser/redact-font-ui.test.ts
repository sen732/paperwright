/** Redaction in the application when an embedded font would keep the shapes of characters only the removed text used: refusal first, explicit acceptance second. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { extractedText } from '../support/recovery';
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

const SCRIPT = `
from reportlab.pdfgen import canvas
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
import sys
pdfmetrics.registerFont(TTFont('DV', '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf'))
c = canvas.Canvas(sys.argv[1], pagesize=(612, 792)); c.setFont('DV', 14)
c.drawString(72, 700, 'Public line about nothing')
c.drawString(72, 650, 'Secret \\u0554\\u0555\\u03a9 code')
c.save()
`;

describe('redaction and embedded fonts, in the application', () => {
  it('Apply redactions asks before leaving font shapes behind; declining changes nothing, accepting removes the text', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-rfui-'));
    const made = spawnSync('python3', ['-I', '-c', SCRIPT, path.join(dir, 'f.pdf')], { encoding: 'utf8' });
    assert.equal(made.status, 0, made.stderr);
    const file = writeDoc('redact-font.pdf', fs.readFileSync(path.join(dir, 'f.pdf')));
    fs.rmSync(dir, { recursive: true, force: true });
    const { app, page, bridge } = await openEditorApp();
    try {
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      if ((await page.getByTestId('comment-bar').count()) === 0) await button(page, 'Comment').click();
      await button(page, 'Mark text…').click();
      await page.getByLabel('Find', { exact: true }).fill('Secret');
      await button(page, 'Mark all').click();
      await page.waitForFunction(() => document.querySelectorAll('.pw-redact-mark').length === 1);

      await button(page, 'Apply redactions (1)').click();
      const cancel = page.getByRole('button', { name: 'Cancel', exact: true });
      await page.getByRole('button', { name: 'Redact anyway', exact: true }).waitFor();
      await cancel.click();
      await expectDirty(page, false);

      await button(page, 'Apply redactions (1)').click();
      await page.getByRole('button', { name: 'Redact anyway', exact: true }).click();
      await expectDirty(page, true);
      await button(page, 'Save').click();
      await expectDirty(page, false);
      const text = extractedText(await onDisk(file));
      assert.ok(!text.includes('Secret') && /Public line/.test(text), text);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });
});
