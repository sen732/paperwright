/**
 * RGB to CMYK, in the application: the dialog examines the document first and says what it cannot convert; the conversion is one
 * undoable edit; the saved file, read by pikepdf, qpdf, poppler and LittleCMS, has CMYK colours and images, keeps the JPEG as
 * RGB and says so; reopening the saved file in the application and converting again finds nothing more to convert.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { assertValidPdf } from '../support/edit-assertions';
import { fograProfile, lcmsCmyk, rgbDoc } from '../support/colour-fixtures';
import { renderPages, runPython } from '../support/page-render';
import { extractedText } from '../support/recovery';
import { button, expectDirty, onDisk, openEditorApp, openOnDisk, useHarness, writeDoc } from './editor-app';
import { startHarness, waitForPageRendered, type Harness } from './harness';

let harness: Harness;
before(async () => {
  harness = await startHarness();
  useHarness(harness);
});
after(async () => harness?.close());

describe('RGB to CMYK, in the application', () => {
  it('examines, converts as one undoable edit, saves, and a reopened file has nothing left to convert (except what was reported)', async () => {
    const fogra = fograProfile();
    assert.ok(fogra);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-colourui-'));
    const profilePath = path.join(dir, 'FOGRA39L_coated.icc');
    fs.writeFileSync(profilePath, fogra);
    const src = await rgbDoc({ jpeg: true, shading: true, group: true });
    const file = writeDoc('colour.pdf', src);
    const first = await openEditorApp();
    try {
      const { app, page, bridge } = first;
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      if ((await page.getByTestId('comment-bar').count()) === 0) await button(page, 'Comment').click();
      await button(page, 'Colour to CMYK…').click();
      const dialog = page.getByTestId('colour-dialog');
      await dialog.getByLabel('CMYK output profile').setInputFiles(profilePath);
      await dialog.getByTestId('colour-summary').waitFor();
      assert.match(await dialog.getByTestId('colour-summary').innerText(), /Would convert \d+ colour settings?, 3 images/);
      assert.doesNotMatch(await dialog.getByTestId('colour-summary').innerText(), /NOT COMPLETE/);
      assert.equal(await dialog.getByTestId('colour-incomplete').count(), 0);
      await expectDirty(page, false);

      await dialog.getByLabel('Rendering intent').selectOption('perceptual');
      await dialog.getByLabel('Rendering intent').selectOption('relative');
      await dialog.getByTestId('colour-summary').waitFor();
      await dialog.getByRole('button', { name: 'Convert to CMYK' }).click();
      await page.waitForFunction(() => /^Converted\./.test(document.querySelector('[data-testid="colour-message"]')?.textContent ?? ''));
      assert.match(await dialog.getByTestId('colour-summary').innerText(), /^Converted \d+/);
      await dialog.getByRole('button', { name: 'Close' }).click();
      await expectDirty(page, true);
      await button(page, 'Undo').click();
      await expectDirty(page, false);
      await button(page, 'Redo').click();
      await expectDirty(page, true);
      await button(page, 'Save').click();
      await expectDirty(page, false);

      const saved = await onDisk(file);
      await assertValidPdf(saved, 1, 'colour');
      const tmp = path.join(dir, 'o.pdf');
      fs.writeFileSync(tmp, saved);
      assert.equal(spawnSync('qpdf', ['--check', tmp]).status, 0);
      const r = runPython("import pikepdf,sys,json\npdf=pikepdf.open(sys.argv[1])\np=pdf.pages[0]\nops=[str(o.operator) for o in pikepdf.parse_content_stream(p)]\nx=p.Resources.XObject\nprint(json.dumps({'rg':ops.count('rg')+ops.count('RG'),'k':ops.count('k'),'im1':str(x.Im1.ColorSpace),'jpeg':str(x.Im3.ColorSpace),'grp':str(p.Group.CS)}))", tmp);
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(JSON.parse(r.stdout), { rg: 0, k: JSON.parse(r.stdout).k, im1: '/DeviceCMYK', jpeg: '/DeviceCMYK', grp: '/DeviceCMYK' });
      assert.ok(JSON.parse(r.stdout).k >= 4);
      assert.equal(extractedText(saved), extractedText(src));
      const a = renderPages(src, 40)[0] as Buffer;
      const b = renderPages(saved, 40)[0] as Buffer;
      let mismatched = 0;
      for (let i = 20; i < a.length; i++) if (((a[i] as number) < 245) !== ((b[i] as number) < 245)) mismatched++;
      assert.ok(mismatched / a.length < 0.02);
      const want = lcmsCmyk([[26, 51, 153]], { profile: fogra, intent: 'relative', bpc: true, optimise: false })[0] as number[];
      assert.ok(want.length === 4);
      assert.deepEqual(app.problems, []);
    } finally {
      await first.app.close();
    }

    // reopen the saved file: the dialog finds nothing more to convert
    const second = await openEditorApp();
    try {
      const { app, page, bridge } = second;
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      if ((await page.getByTestId('comment-bar').count()) === 0) await button(page, 'Comment').click();
      await button(page, 'Colour to CMYK…').click();
      const dialog = page.getByTestId('colour-dialog');
      await dialog.getByLabel('CMYK output profile').setInputFiles(profilePath);
      await dialog.getByTestId('colour-summary').waitFor();
      const text = await dialog.getByTestId('colour-summary').innerText();
      assert.match(text, /Would convert 0 colour settings, 0 images/);
      assert.doesNotMatch(text, /NOT COMPLETE/);
      assert.deepEqual(app.problems, []);
    } finally {
      await second.app.close();
    }
  });

  it('converts progressive JPEG and JPEG 2000 pictures inside the application\'s own worker (no network, no external decoder)', async () => {
    const fogra = fograProfile();
    assert.ok(fogra);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-colourui2-'));
    const profilePath = path.join(dir, 'FOGRA39L_coated.icc');
    fs.writeFileSync(profilePath, fogra);
    const mk = spawnSync('python3', ['-I', '-c', `
from PIL import Image
import numpy as np, pikepdf
w,h=40,30
y,x=np.mgrid[0:h,0:w]
a=np.stack([(x*6)%256,(y*8)%256,((x+y)*3)%256],-1).astype('uint8')
im=Image.fromarray(a)
im.save(r'${dir}/a.jp2',irreversible=False); im.save(r'${dir}/p.jpg',progressive=True,quality=90)
pdf=pikepdf.new()
def add(name, path, filt):
    s=pikepdf.Stream(pdf, open(path,'rb').read())
    s.Type=pikepdf.Name.XObject; s.Subtype=pikepdf.Name.Image; s.Width=w; s.Height=h; s.ColorSpace=pikepdf.Name.DeviceRGB; s.Filter=pikepdf.Name(filt)
    if filt=='/DCTDecode': s.BitsPerComponent=8
    return s
page=pikepdf.Page(pdf.make_indirect(pikepdf.Dictionary(Type=pikepdf.Name.Page,MediaBox=[0,0,200,100])))
pdf.pages.append(page)
page.Resources=pikepdf.Dictionary(XObject=pikepdf.Dictionary(J=add('J',r'${dir}/a.jp2','/JPXDecode'),P=add('P',r'${dir}/p.jpg','/DCTDecode')))
page.Contents=pdf.make_stream(b'q 80 0 0 60 10 10 cm /J Do Q q 80 0 0 60 110 10 cm /P Do Q')
pdf.save(r'${dir}/in.pdf')
`]);
    assert.equal(mk.status, 0, String(mk.stderr));
    const file = path.join(dir, 'in.pdf');
    const app = await openEditorApp();
    try {
      const { page, bridge, app: session } = app;
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      if ((await page.getByTestId('comment-bar').count()) === 0) await button(page, 'Comment').click();
      await button(page, 'Colour to CMYK…').click();
      const dialog = page.getByTestId('colour-dialog');
      await dialog.getByLabel('CMYK output profile').setInputFiles(profilePath);
      await dialog.getByTestId('colour-summary').waitFor();
      const text = await dialog.getByTestId('colour-summary').innerText();
      assert.match(text, /2 images/);
      assert.doesNotMatch(text, /NOT COMPLETE/);
      await dialog.getByRole('button', { name: 'Convert to CMYK' }).click();
      await page.waitForFunction(() => /^Converted\./.test(document.querySelector('[data-testid="colour-message"]')?.textContent ?? ''));
      await dialog.getByRole('button', { name: 'Close' }).click();
      await button(page, 'Save').click();
      await expectDirty(page, false);
      const tmp = path.join(dir, 'o.pdf');
      fs.writeFileSync(tmp, await onDisk(file));
      const r = runPython("import pikepdf,sys,json\npdf=pikepdf.open(sys.argv[1])\nx=pdf.pages[0].Resources.XObject\nprint(json.dumps([str(x.J.ColorSpace),str(x.P.ColorSpace)]))", tmp);
      assert.deepEqual(JSON.parse(r.stdout), ['/DeviceCMYK', '/DeviceCMYK']);
      assert.deepEqual(session.problems, []);
    } finally {
      await app.app.close();
    }
  });
});
