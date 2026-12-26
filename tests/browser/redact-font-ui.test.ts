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
import { testFont } from '../support/font-files';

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
pdfmetrics.registerFont(TTFont('DV', r'${testFont('DejaVuSans.ttf')}'))
c = canvas.Canvas(sys.argv[1], pagesize=(612, 792)); c.setFont('DV', 14)
c.drawString(72, 700, 'Public line about nothing')
c.drawString(72, 650, 'Secret \\u0554\\u0555\\u03a9 code')
c.save()
`;

/** The same document with a second descriptor sharing the font program, which the scrubber must not touch. */
const SHARE = `
import sys, pikepdf
pdf = pikepdf.open(sys.argv[1])
for o in list(pdf.objects):
    if isinstance(o, pikepdf.Dictionary) and o.get('/Type') == '/FontDescriptor' and o.get('/FontFile2') is not None:
        pdf.Root.Extra = pikepdf.Dictionary(D=pdf.make_indirect(pikepdf.Dictionary({k: v for k, v in o.items()})))
        break
pdf.save(sys.argv[2])
`;

describe('redaction and embedded fonts, in the application', () => {
  it('scrubs a supported embedded font without asking and the text is gone after Save', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-rfui-'));
    const made = spawnSync('python3', ['-I', '-c', SCRIPT, path.join(dir, 'f.pdf')], { encoding: 'utf8' });
    assert.equal(made.status, 0, made.stderr);
    const file = writeDoc('redact-font-scrub.pdf', fs.readFileSync(path.join(dir, 'f.pdf')));
    fs.rmSync(dir, { recursive: true, force: true });
    const { app, page, bridge } = await openEditorApp();
    try {
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      if ((await page.getByTestId('comment-bar').count()) === 0) await button(page, 'Comment').click();
      await button(page, 'Mark text…').click();
      await page.getByLabel('Find', { exact: true }).fill('\u0554\u0555\u03a9');
      await button(page, 'Mark all').click();
      await page.waitForFunction(() => document.querySelectorAll('.pw-redact-mark').length === 1);
      await button(page, 'Apply redactions (1)').click();
      await expectDirty(page, true);
      assert.equal(await page.getByRole('button', { name: 'Redact anyway', exact: true }).count(), 0);
      await button(page, 'Save').click();
      await expectDirty(page, false);
      const text = extractedText(await onDisk(file));
      assert.ok(!/\u0554|\u0555|\u03a9/.test(text) && /Secret code/.test(text) && /Public line/.test(text), text);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('Apply redactions asks before leaving font shapes behind (font program shared); declining changes nothing, accepting removes the text', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-rfui-'));
    const made = spawnSync('python3', ['-I', '-c', SCRIPT, path.join(dir, 'f0.pdf')], { encoding: 'utf8' });
    assert.equal(made.status, 0, made.stderr);
    const shared = spawnSync('python3', ['-I', '-c', SHARE, path.join(dir, 'f0.pdf'), path.join(dir, 'f.pdf')], { encoding: 'utf8' });
    assert.equal(shared.status, 0, shared.stderr);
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
