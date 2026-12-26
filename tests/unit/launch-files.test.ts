import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createIpcHandlers } from '../../src/main/ipc-handlers';
import { LaunchFiles, MAX_LAUNCH_FILES, pdfPathsFromArguments } from '../../src/main/launch-files';
import { APP_ENTRY_URL } from '../../src/main/security';
import { IPC_CHANNELS, isLaunchFiles, type LaunchFile, type OpenPdfFilesResult } from '../../src/shared/ipc';
import { makeTextPdf } from '../support/fixtures';

const win = (args: string[], cwd = 'C:\\Users\\Sen') => pdfPathsFromArguments(args, cwd, path.win32);

describe('PDFs opened from Windows', () => {
  it('finds the PDF among the arguments, whatever else is there', () => {
    assert.deepEqual(win(['C:\\Docs\\Ma\u00f1ana report (2).PDF']), ['C:\\Docs\\Ma\u00f1ana report (2).PDF']);
    assert.deepEqual(win(['--force-device-scale-factor=1.5', '--allow-file-access-from-files', 'D:\\app\\main.mjs', '.', '', 'D:\\a.pdf']), ['D:\\a.pdf']);
    assert.deepEqual(win(['a.pdf', '..\\b.pdf']), ['C:\\Users\\Sen\\a.pdf', 'C:\\Users\\b.pdf'], 'relative to where it was started');
    assert.deepEqual(win(['\\\\server\\share\\a.pdf']), ['\\\\server\\share\\a.pdf']);
    assert.deepEqual(win(['D:\\a.pdf', 'D:\\a.pdf', '--x=C:\\b.pdf', 'C:\\notes.txt', 'C:\\bad\u0000.pdf']), ['D:\\a.pdf']);
  });

  it('hands each path over once and never holds more than the limit', () => {
    const q = new LaunchFiles();
    assert.equal(q.add([]), false);
    assert.equal(q.add(['a', 'b']), true);
    assert.equal(q.add(['b']), false);
    assert.deepEqual(q.take(), ['a', 'b']);
    assert.deepEqual(q.take(), []);
    q.add(Array.from({ length: 200 }, (_, i) => String(i)));
    assert.equal(q.take().length, MAX_LAUNCH_FILES);
  });

  it('reads the files for the page only, reports a missing one, and names the handles already open for the same file', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-launch-'));
    try {
      const file = path.join(dir, 'doc.pdf');
      fs.writeFileSync(file, await makeTextPdf(['one']));
      const queue = new LaunchFiles();
      const handlers = createIpcHandlers({
        takeLaunchFiles: () => queue.take(),
        commit: async () => assert.fail('nothing is written'),
        dialog: { showSaveDialog: async () => ({ canceled: true }), showOpenDialog: async () => ({ canceled: false, filePaths: [file] }) },
      });
      const page = { senderFrame: { url: APP_ENTRY_URL } };
      const take = () => handlers[IPC_CHANNELS.takeLaunchFiles](page) as Promise<LaunchFile[]>;
      queue.add([file, path.join(dir, 'gone.pdf')]);
      await assert.rejects(Promise.resolve(handlers[IPC_CHANNELS.takeLaunchFiles]({ senderFrame: { url: 'https://example.com/' } })));
      await assert.rejects(Promise.resolve(handlers[IPC_CHANNELS.takeLaunchFiles](page, 'x')));
      const first = await take();
      assert.ok(isLaunchFiles(first));
      assert.deepEqual(first.map((f) => [f.file.ok, f.file.name, f.sameFileIds.length]), [[true, 'doc.pdf', 0], [false, 'gone.pdf', 0]]);
      assert.deepEqual(await take(), []);
      const viaDialog = (await handlers[IPC_CHANNELS.openPdfFiles](page)) as OpenPdfFilesResult;
      queue.add([file]);
      const again = await take();
      const ids = [first[0]!.file, viaDialog.files[0]!].map((f) => (f.ok ? f.fileId : assert.fail('opened')));
      assert.deepEqual([...again[0]!.sameFileIds].sort(), ids.sort());
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
