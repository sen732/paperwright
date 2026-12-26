/**
 * Opening PDFs the way Windows does: the program is started with the file's path, and started again while it is already running.
 * Works against dist/ and against a packaged or installed copy (PAPERWRIGHT_APP_EXE).
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { Page } from 'playwright';
import { waitForTabCount } from '../browser/harness';
import { makeTextPdf } from '../support/fixtures';
import { appUnderTest, programPath } from './app-under-test';
import { closeApp, launch, suite } from './windows-support';

let dir: string;
before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-open-'));
});
after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

const selected = async (page: Page): Promise<string> => (await page.locator('.pw-tab [role="tab"][aria-selected="true"]').innerText()).trim();

describe('opening a PDF from Windows', suite, () => {
  it('starts with the file, takes more while running, shows one that is already open, and stays one program', async () => {
    const profile = path.join(dir, 'profile');
    const make = async (name: string): Promise<string> => {
      const file = path.join(dir, name);
      fs.writeFileSync(file, await makeTextPdf([`Text of ${name}`]));
      return file;
    };
    const first = await make('Ma\u00f1ana r\u00e9sum\u00e9 (2).pdf');
    const second = await make('second file.PDF');
    const third = await make('third.pdf');
    /** A further start with the same profile, as Explorer does; it must hand its file over and end by itself. */
    const startAgain = (file: string, cwd = os.tmpdir()): Promise<number | null> =>
      new Promise((resolve, reject) => {
        const env = { ...process.env };
        delete env.ELECTRON_RUN_AS_NODE;
        const noSandbox = typeof process.getuid === 'function' && process.getuid() === 0 ? ['--no-sandbox'] : [];
        const child = spawn(programPath(), [...noSandbox, `--user-data-dir=${profile}`, ...appUnderTest.entry, file], { cwd, env, stdio: 'ignore' });
        const timer = setTimeout(() => {
          child.kill();
          reject(new Error('the second start did not end: two copies of Paperwright are running'));
        }, 30_000);
        child.once('error', reject);
        child.once('exit', (code) => {
          clearTimeout(timer);
          resolve(code);
        });
      });

    const running = await launch(1, { profile, open: [first] });
    try {
      const page = running.window;
      await waitForTabCount(page, 1);
      assert.equal(await selected(page), path.basename(first));
      assert.equal(await startAgain(second), 0);
      await waitForTabCount(page, 2);
      assert.equal(await selected(page), path.basename(second));
      // A relative path counts from the folder of the second start, not from the running program's.
      assert.equal(await startAgain('third.pdf', dir), 0);
      await waitForTabCount(page, 3);
      assert.equal(await selected(page), path.basename(third));
      assert.equal(await startAgain(first), 0);
      await page.waitForFunction((name) => document.querySelector('.pw-tab [role="tab"][aria-selected="true"]')?.textContent?.trim() === name, path.basename(first), { timeout: 15_000 });
      assert.equal(await page.locator('.pw-tab').count(), 3, 'a file that is open gets no second tab');
      assert.deepEqual(running.problems, []);
    } finally {
      await closeApp(running);
    }
  });
});
