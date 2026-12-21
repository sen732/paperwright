/**
 * Real Electron on Windows: comparing two open revisions. The dialog finds the seven known differences, steps to the changed word
 * and marks it where poppler places that word on the page (both panes), keeps the two panes in step when one is scrolled with the
 * mouse wheel, shows the overlay, and saves PDF, HTML and JSON reports through the REAL Windows "Save file" dialog, read back by
 * qpdf, pdftotext, Python's HTML parser and JSON.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { runPython } from '../support/page-render';
import { answerDialog, button, capture, closeApp, launch, openFile, qpdfCheck, suite, type Running } from './windows-support';

describe('real Electron on Windows: document comparison', suite, () => {
  let dir = '';
  let run: Running | undefined;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw compare Ü '));
  });
  after(async () => {
    await closeApp(run);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  for (const scale of [1, 1.5]) {
    it(`device scale ${scale}: differences, marks where the words are, panes in step, reports through the Windows save dialog`, async (t) => {
      const fx = runPython(fs.readFileSync(path.join(import.meta.dirname, '..', 'support', 'compare-fixtures.py'), 'utf8'), dir);
      if (fx.status !== 0) return t.skip(`compare fixtures need reportlab and PIL: ${fx.stderr.slice(0, 200)}`);
      const a = path.join(dir, `Basis ${scale}.pdf`);
      const b = path.join(dir, `Geändert ${scale}.pdf`);
      fs.copyFileSync(path.join(dir, 'base.pdf'), a);
      fs.copyFileSync(path.join(dir, 'edited.pdf'), b);

      run = await launch(scale);
      const pid = run.app.process().pid as number;
      await capture(run, `compare-${scale}`, async () => {
        const r = run as Running;
        await r.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.maximize());
        await openFile(r, a, 1);
        await openFile(r, b, 1);
        // openFile returns once a page is drawn, which the first tab already is: wait for the second tab itself
        await r.window.waitForFunction(() => document.querySelectorAll('.pw-tab').length === 2 && (document.querySelector('.pw-tab.is-active')?.textContent ?? '').includes('Geändert'), undefined, { timeout: 30_000 });
        // the first revision is the active tab: it is the one compared against the other
        await r.window.locator('.pw-tab', { hasText: `Basis ${scale}.pdf` }).click();
        await r.window.waitForFunction((name) => document.querySelector('.pw-tab.is-active')?.textContent?.includes(name), `Basis ${scale}.pdf`, { timeout: 15_000 });
        if ((await r.window.getByTestId('comment-bar').count()) === 0) await button(r.window, 'Comment').click();
        await button(r.window, 'Compare…').click();
        const dialog = r.window.getByTestId('compare-dialog');
        await dialog.getByTestId('compare-other').waitFor({ timeout: 30_000 });
        await dialog.getByRole('button', { name: 'Compare', exact: true }).click();
        await dialog.getByTestId('compare-summary').waitFor({ timeout: 60_000 });
        assert.match(await dialog.getByTestId('compare-summary').innerText(), new RegExp(`Basis ${scale}\\.pdf.*Geändert ${scale}\\.pdf`, 's'));
        const total = Number(await dialog.getByTestId('compare-total').innerText());
        assert.equal(total, 7, 'a changed word, a removed and an added passage, a typeface, a size, a replaced picture and a moved shape');
        await dialog.getByTestId('compare-pane-a').locator('canvas').waitFor({ timeout: 30_000 });

        // the changed word, marked in both panes where poppler has it
        await dialog.getByTestId('compare-next-diff').click();
        await dialog.getByTestId('compare-changes').getByText('“fourteen” → “thirty”').waitFor({ timeout: 30_000 });
        for (const [pane, file, word] of [['compare-pane-a', a, 'fourteen'], ['compare-pane-b', b, 'thirty']] as const) {
          const mark = dialog.getByTestId(pane).locator('.pw-cmp-mark.is-selected').first();
          await mark.waitFor({ timeout: 30_000 });
          const geo = await mark.evaluate((m) => {
            const page = (m.closest('.pw-cmp-page') ?? m.parentElement) as HTMLElement;
            const canvas = page.querySelector('canvas') as HTMLCanvasElement | null;
            const p = (canvas ?? page).getBoundingClientRect();
            const b = m.getBoundingClientRect();
            return { x0: b.left - p.left, y0: b.top - p.top, x1: b.right - p.left, y1: b.bottom - p.top, width: p.width };
          });
          const pageNo = Number((await dialog.getByTestId('compare-pair-label').innerText()).match(/page (\d+)/)?.[1] ?? '2');
          const raw = spawnSync('pdftotext', ['-bbox', '-f', String(pageNo), '-l', String(pageNo), file, '-'], { encoding: 'utf8' }).stdout;
          const pageWidth = Number(raw.match(/<page width="([\d.]+)"/)?.[1] ?? '612');
          const k = geo.width / pageWidth;
          const w = [...raw.matchAll(/<word xMin="([\d.]+)" yMin="([\d.]+)" xMax="([\d.]+)" yMax="([\d.]+)">([^<]*)<\/word>/g)].map((m) => ({ text: m[5]!, x0: +m[1]!, y0: +m[2]!, x1: +m[3]!, y1: +m[4]! })).find((x) => x.text.replace(/[^\p{L}]/gu, '') === word);
          assert.ok(w, `poppler finds "${word}" on page ${pageNo}`);
          const got = { x0: geo.x0 / k, y0: geo.y0 / k, x1: geo.x1 / k, y1: geo.y1 / k };
          assert.ok(got.x0 < w.x1 && got.x1 > w.x0 && got.y0 < w.y1 && got.y1 > w.y0, `${pane}: the mark ${JSON.stringify(got)} covers "${word}" ${JSON.stringify(w)}`);
          assert.ok(Math.abs(got.x0 - w.x0) < 6 && Math.abs(got.x1 - w.x1) < 6, `${pane}: the mark is the word's width ${JSON.stringify(got)} vs ${JSON.stringify(w)}`);
        }

        // panes in step: scroll one with the real mouse wheel
        await dialog.getByTestId('compare-zoom').selectOption('2');
        const scrollA = dialog.getByTestId('compare-pane-a').locator('.pw-cmp-scroll');
        const box = (await scrollA.boundingBox())!;
        await r.window.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await r.window.mouse.wheel(0, 300);
        await r.window.waitForTimeout(800);
        const tops = await r.window.evaluate(() => Array.from(document.querySelectorAll('[data-testid^="compare-pane-"] .pw-cmp-scroll')).map((e) => Math.round((e as HTMLElement).scrollTop)));
        assert.ok(tops.length === 2 && tops[0]! > 0 && Math.abs(tops[0]! - tops[1]!) < 3, `the panes scroll together: ${JSON.stringify(tops)}`);

        await dialog.getByTestId('compare-view').selectOption('overlay');
        await dialog.getByTestId('compare-pane-overlay').locator('canvas').waitFor({ timeout: 30_000 });
        await dialog.getByTestId('compare-view').selectOption('side');

        // reports through the Windows save dialog
        for (const [fmt, ext] of [['pdf', 'pdf'], ['html', 'html'], ['json', 'json']] as const) {
          await dialog.getByTestId('compare-format').selectOption(fmt);
          const out = path.join(dir, `Vergleich ${scale}.${ext}`);
          const saving = answerDialog(pid, 'Save file', { fileName: out, timeoutMs: 60_000 });
          await dialog.getByTestId('compare-save').click();
          const rep = await saving;
          assert.equal(rep.code, 0, `the Windows save dialog was answered: ${JSON.stringify(rep)}`);
          await dialog.getByText(new RegExp(`Saved .*\\.${ext}`)).waitFor({ timeout: 90_000 });
          assert.ok(fs.statSync(out).size > 500);
        }
        const pdf = path.join(dir, `Vergleich ${scale}.pdf`);
        qpdfCheck(pdf);
        const text = spawnSync('pdftotext', ['-layout', pdf, '-'], { encoding: 'utf8' }).stdout;
        assert.match(text, /Document comparison/);
        assert.match(text, /fourteen/);
        assert.match(text, /thirty/);
        assert.match(text, new RegExp(`${total} differences found`));
        assert.equal(JSON.parse(fs.readFileSync(path.join(dir, `Vergleich ${scale}.json`), 'utf8')).summary.total, total);
        const html = runPython('import sys\nfrom html.parser import HTMLParser\nclass P(HTMLParser):\n    def __init__(s):\n        super().__init__(); s.scripts=0; s.text=[]\n    def handle_starttag(s,t,a):\n        s.scripts += t=="script"\n    def handle_data(s,d):\n        s.text.append(d)\np=P(); p.feed(open(sys.argv[1],encoding="utf-8").read())\nprint(p.scripts, "thirty" in "".join(p.text))', path.join(dir, `Vergleich ${scale}.html`));
        assert.equal(html.stdout.trim(), '0 True', 'the HTML report has the change and no script');
      });
      await closeApp(run);
      run = undefined;
    });
  }
});
