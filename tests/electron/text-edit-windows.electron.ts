/**
 * Real-Electron acceptance tests of Edit text, written and first run on Windows (2026-12-13) against the owner's Merged2.pdf
 * report. They drive the real window with Playwright's mouse and keyboard: open a file, turn Edit text on, click the paragraph,
 * compare the editor with the text it covers, type, apply, save over the file (through the native replace helper on Windows),
 * close the application, start it again, reopen the file, and check the saved file with tools that share no code with
 * Paperwright (qpdf, and the xpdf or poppler pdftotext).
 *
 * Only the native open/save dialogs are answered by the test (they cannot be driven through Playwright).
 *
 * Fixtures:
 *  - always: `htmlSmallCapsPdf` (tests/support/html-small-caps-fixture.ts), the structure of Merged2.pdf page 2: HTML-style small
 *    capitals with varying line spacing, a /Rotate 180 page with upright content, a translucent diagonal watermark.
 *  - the owner's own Merged2.pdf when PAPERWRIGHT_MERGED2 names it. It is never opened in place: it is copied to a temporary
 *    folder first and its SHA-256 is checked before and after. Without the variable those tests are SKIPPED with a reason.
 *
 * On failure a screenshot and the editor geometry (the Ctrl+Alt+D report) are written to test-results/windows-electron/.
 * Display scale: each geometry check runs at Chromium device scale factors 1, 1.25 and 1.5 (`--force-device-scale-factor`),
 * which emulates Windows display scaling for the renderer; the Windows setting itself is not changed.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { listPageText } from '../../src/engine/edit/text-edit';
import { htmlParagraphText, htmlSmallCapsPdf, HTML_PARAGRAPHS } from '../support/html-small-caps-fixture';
import { dragSelect, lineBoxes } from '../browser/selection-probe';
import {
  root, mainEntry, artifacts, hasElectron, helperBuilt, skipReason, suite, merged2, merged2Skip, findTool, qpdf, pdftotext, qpdfCheck, textOf, pageHolds, norm, wordsInOrder, sha, type Running, launch, closeApp, button, pageSel, editable, openFile, waitDirty, editTextOn, type Box, iou, type EditorView, openEditor, failureArtifacts, capture, assertEditorOnText,
} from './windows-support';

// ---------------------------------------------------------------------------------------------------------------------------

describe('real Electron on Windows: Edit text on small capitals on a page turned 180 degrees (Merged2.pdf structure)', suite, () => {
  let dir: string;
  let run: Running | undefined;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-win-textedit-'));
  });
  after(async () => {
    await closeApp(run);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  for (const scale of [1, 1.25, 1.5]) {
    it(`the editor opens on the paragraph, turned with the page, with the page's lines and text (device scale ${scale})`, async () => {
      const file = path.join(dir, `geometry-${scale}.pdf`);
      fs.writeFileSync(file, await htmlSmallCapsPdf({ rotate180: true, watermark: true }));
      run = await launch(scale);
      try {
        await capture(run, `fixture-geometry-scale-${scale}`, async () => {
          const r = run as Running;
          await openFile(r, file);
          await button(r.window, 'Fit width').click();
          await editTextOn(r, 1, HTML_PARAGRAPHS.length);
          for (let i = 0; i < HTML_PARAGRAPHS.length; i++) {
            const v = await openEditor(r, 1, i, `paragraph ${i + 1}`);
            assert.ok(Math.abs(v.dpr - scale) < 0.01, `device scale factor ${v.dpr}`);
            // The DOM order of the boxes is the page's order; on a turned page the first paragraph is the lower box.
            const expected = htmlParagraphText(i);
            assert.equal(v.value, expected, 'the editor holds the paragraph as typed');
            assert.ok(pageHolds(textOf(file, 1), expected), 'the editor text is the text pdftotext reads from the page');
            assertEditorOnText(v, (HTML_PARAGRAPHS[i] as string[]).length, true, `paragraph ${i + 1}`);
            await r.window.keyboard.press('Escape');
            await r.window.locator('textarea.pw-edittext').waitFor({ state: 'detached' });
          }
          // Zoom in twice: the editor follows the page.
          await button(r.window, '+').click();
          await button(r.window, '+').click();
          await r.window.waitForTimeout(800);
          const z = await openEditor(r, 1, 0, 'zoomed');
          assertEditorOnText(z, (HTML_PARAGRAPHS[0] as string[]).length, true, 'zoomed in');
          await r.window.keyboard.press('Escape');
          assert.deepEqual(r.problems, []);
        });
      } finally {
        await closeApp(run);
        run = undefined;
      }
    });
  }

  it('types at the start of the paragraph, applies, saves over the file, reopens after a restart; checked independently', async () => {
    const file = path.join(dir, 'edit-save.pdf');
    fs.writeFileSync(file, await htmlSmallCapsPdf({ rotate180: true, watermark: true }));
    const typed = 'So it is. ';
    run = await launch();
    await capture(run, 'fixture-edit-save', async () => {
      const r = run as Running;
      await openFile(r, file);
      await button(r.window, 'Fit width').click();
      await editTextOn(r, 1, HTML_PARAGRAPHS.length);
      await openEditor(r, 1, 0, 'paragraph 1');
      await r.window.keyboard.press('Control+Home');
      await r.window.keyboard.type(typed, { delay: 15 });
      await r.window.keyboard.press('Enter');
      await waitDirty(r.window, true);
      await button(r.window, 'Save').click();
      await waitDirty(r.window, false);
      assert.deepEqual(r.problems, []);
    });
    await closeApp(run);
    run = undefined;

    // Independent checks of the file on disk.
    qpdfCheck(file);
    const text = textOf(file, 1);
    assert.ok(pageHolds(text, typed + htmlParagraphText(0)), `pdftotext reads the edited paragraph: ${norm(text).slice(0, 160)}`);
    assert.ok(pageHolds(text, htmlParagraphText(1)), 'the other paragraph is still there');
    assert.ok(!/\.PW-[0-9A-F]{16}\.TMP/i.test(fs.readdirSync(dir).join(' ')), 'no temporary file was left');
    const saved = await PDFDocument.load(fs.readFileSync(file));
    assert.equal(saved.getPages()[0]!.getRotation().angle, 180, 'the page is still turned');
    const listing = listPageText(saved, 0, 180);
    assert.equal(listing.blocks.length, HTML_PARAGRAPHS.length);
    assert.equal(listing.blocks[0]!.text, typed + htmlParagraphText(0));
    assert.ok(listing.blocks[0]!.smallCaps);

    // Restart the application and reopen: the editor shows the saved text on the paragraph.
    run = await launch();
    await capture(run, 'fixture-reopen', async () => {
      const r = run as Running;
      await openFile(r, file);
      await button(r.window, 'Fit width').click();
      await editTextOn(r, 1, HTML_PARAGRAPHS.length);
      const v = await openEditor(r, 1, 0, 'reopened');
      assert.equal(v.value, typed + htmlParagraphText(0));
      assert.ok(iou(v.box, v.editor) >= 0.8, `the reopened editor covers its paragraph: ${JSON.stringify(v)}`);
      await r.window.keyboard.press('Escape');
      assert.deepEqual(r.problems, []);
    });
    await closeApp(run);
    run = undefined;
  });
});

describe('real Electron on Windows: the owner\'s Merged2.pdf (a temporary copy)', { ...suite, ...(merged2Skip && !skipReason ? { skip: merged2Skip } : {}) }, () => {
  let dir: string;
  let originalHash = '';
  let run: Running | undefined;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-win-merged2-'));
    originalHash = sha(merged2);
  });
  after(async () => {
    await closeApp(run);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    assert.equal(sha(merged2), originalHash, 'the original Merged2.pdf was not changed');
  });
  const copy = (name: string): string => {
    const file = path.join(dir, name);
    fs.copyFileSync(merged2, file);
    return file;
  };

  it('page 2 (small capitals, /Rotate 180): three paragraphs, each editor on its text with the text pdftotext reads', async () => {
    const file = copy('m2-page2.pdf');
    const expectLines = listPageText(await PDFDocument.load(fs.readFileSync(file)), 1, 180).blocks.map((b) => b.lines.length);
    assert.deepEqual(expectLines, [8, 12, 8], 'paragraphs of 8, 12 and 8 lines (each ends with its centred short line)');
    run = await launch();
    try {
      await capture(run, 'merged2-page2', async () => {
        const r = run as Running;
        await openFile(r, file, 1);
        await button(r.window, 'Fit width').click();
        await editTextOn(r, 2, 3);
        const pageText = textOf(file, 2);
        for (let i = 0; i < 3; i++) {
          const v = await openEditor(r, 2, i, `Merged2 page 2 paragraph ${i + 1}`);
          assert.ok(pageHolds(pageText, v.value), `paragraph ${i + 1}: the editor's text is the page's text: ${v.value.slice(0, 80)}`);
          assertEditorOnText(v, expectLines[i] as number, true, `Merged2 page 2 paragraph ${i + 1}`);
          await r.window.keyboard.press('Escape');
          await r.window.locator('textarea.pw-edittext').waitFor({ state: 'detached' });
        }
        assert.deepEqual(r.problems, []);
      });
    } finally {
      await closeApp(run);
      run = undefined;
    }
  });

  it('page 3 (upright, watermark across the body): editors on their text; drag selection stays on its lines and off the watermark', async () => {
    const file = copy('m2-page3.pdf');
    const blocks = listPageText(await PDFDocument.load(fs.readFileSync(file)), 2, 0).blocks;
    run = await launch();
    try {
      await capture(run, 'merged2-page3', async () => {
        const r = run as Running;
        await openFile(r, file, 1);
        await button(r.window, 'Fit width').click();
        await r.window.locator('.pw-thumb-host:not([hidden]) .pw-thumb[data-page="3"]').click();
        await r.window.waitForSelector(`${pageSel(3)} .textLayer span`, { timeout: 30_000 });
        await r.window.waitForTimeout(600);
        // Drag selection inside each of the first lines of the page, then from a line to the gap below it.
        const lines = (await lineBoxes(r.window, 3)).filter((l) => !/CONFIDENTIAL|^[A-Z]{1,4}$/.test(l.text.trim()) && l.right - l.left > 200);
        assert.ok(lines.length >= 10, `text lines found on page 3: ${lines.length}`);
        for (const l of lines.slice(0, 10)) {
          if (l.top < 0 || l.bottom > 740) continue;
          const mid = (l.top + l.bottom) / 2;
          const res = await dragSelect(r.window, { x: l.left + 15, y: mid }, { x: l.right - 15, y: mid }, lines);
          assert.ok(!/CONFIDENTIAL/i.test(res.selected), `selection on "${l.text.slice(0, 30)}" picked up the watermark`);
          assert.deepEqual(res.selectedLines, [l.index], `a drag along one line selects only that line ("${l.text.slice(0, 30)}"): lines ${res.selectedLines}`);
        }
        await button(r.window, 'Edit text').click();
        await r.window.waitForFunction((s) => document.querySelectorAll(s).length > 0, editable(3), { timeout: 30_000 });
        const count = await r.window.locator(editable(3)).count();
        assert.equal(count, blocks.length);
        for (let i = 0; i < Math.min(count, 4); i++) {
          const v = await openEditor(r, 3, i, `Merged2 page 3 paragraph ${i + 1}`);
          assert.equal(v.value, blocks[i]!.text);
          assertEditorOnText(v, blocks[i]!.lines.length, false, `Merged2 page 3 paragraph ${i + 1}`);
          await r.window.keyboard.press('Escape');
          await r.window.locator('textarea.pw-edittext').waitFor({ state: 'detached' });
        }
        assert.deepEqual(r.problems, []);
      });
    } finally {
      await closeApp(run);
      run = undefined;
    }
  });

  it('edits the first small-capitals paragraph of page 2, saves, restarts, reopens; checked independently', async () => {
    const file = copy('m2-edit.pdf');
    const typed = 'So it is. ';
    const before = listPageText(await PDFDocument.load(fs.readFileSync(file)), 1, 180).blocks[0]!.text;
    run = await launch();
    await capture(run, 'merged2-edit-save', async () => {
      const r = run as Running;
      await openFile(r, file, 1);
      await button(r.window, 'Fit width').click();
      await editTextOn(r, 2, 3);
      await openEditor(r, 2, 0, 'Merged2 page 2 paragraph 1');
      await r.window.keyboard.press('Control+Home');
      await r.window.keyboard.type(typed, { delay: 15 });
      await r.window.keyboard.press('Enter');
      await waitDirty(r.window, true);
      await button(r.window, 'Save').click();
      await waitDirty(r.window, false);
      assert.deepEqual(r.problems, []);
    });
    await closeApp(run);
    run = undefined;
    qpdfCheck(file);
    assert.ok(pageHolds(textOf(file, 2), typed + before), 'pdftotext reads the edited paragraph on page 2');
    const saved = await PDFDocument.load(fs.readFileSync(file));
    assert.equal(saved.getPageCount(), 5);
    const after2 = listPageText(saved, 1, 180).blocks;
    assert.deepEqual(after2.map((b) => b.lines.length).slice(1), [12, 8], 'the other paragraphs are unchanged');
    assert.equal(after2[0]!.text, typed + before);
    run = await launch();
    await capture(run, 'merged2-reopen', async () => {
      const r = run as Running;
      await openFile(r, file, 1);
      await button(r.window, 'Fit width').click();
      await editTextOn(r, 2, 3);
      const v = await openEditor(r, 2, 0, 'reopened');
      assert.equal(v.value, typed + before);
      assertEditorOnText(v, after2[0]!.lines.length, true, 'reopened Merged2 page 2 paragraph 1');
      await r.window.keyboard.press('Escape');
    });
    await closeApp(run);
    run = undefined;
  });
});
