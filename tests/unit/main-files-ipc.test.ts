import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { readPdfFile } from '../../src/main/file-service';
import { MAX_FILES_PER_OPEN, createIpcHandlers } from '../../src/main/ipc-handlers';
import { APP_ENTRY_URL } from '../../src/main/security';
import { IPC_CHANNELS, isOpenPdfFilesResult } from '../../src/shared/ipc';
import { makeTextPdf, plainTextFile } from '../support/fixtures';

let dir: string;
let goodPdf: string;
let textFile: string;
let emptyFile: string;

before(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paperwright-test-'));
  goodPdf = path.join(dir, 'good.pdf');
  textFile = path.join(dir, 'notes.pdf'); // wrong content on purpose
  emptyFile = path.join(dir, 'empty.pdf');
  await fs.writeFile(goodPdf, await makeTextPdf(['hello']));
  await fs.writeFile(textFile, plainTextFile());
  await fs.writeFile(emptyFile, new Uint8Array(0));
});

after(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe('readPdfFile (real file system)', () => {
  it('reads a valid PDF and returns only its base name', async () => {
    const result = await readPdfFile(goodPdf);
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.name, 'good.pdf');
    assert.equal(result.size, result.data.length);
    assert.equal(new TextDecoder().decode(result.data.slice(0, 5)), '%PDF-');
    assert.ok(!JSON.stringify({ ...result, data: undefined }).includes(dir), 'no directory leaked');
  });

  it('reports a non-PDF without throwing', async () => {
    const result = await readPdfFile(textFile);
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.code, 'not-a-pdf');
  });

  it('reports an empty file', async () => {
    const result = await readPdfFile(emptyFile);
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.code, 'empty-file');
  });

  it('reports a missing file and a directory as unreadable', async () => {
    const missing = await readPdfFile(path.join(dir, 'nope.pdf'));
    assert.equal(missing.ok, false);
    if (!missing.ok) assert.equal(missing.code, 'read-failed');
    const directory = await readPdfFile(dir);
    assert.equal(directory.ok, false);
    if (!directory.ok) assert.equal(directory.code, 'read-failed');
  });

  it('refuses files over the size limit without reading them', async () => {
    let read = false;
    const result = await readPdfFile('/virtual/huge.pdf', {
      stat: async () => ({ size: 10 * 1024 * 1024 * 1024, isFile: true }),
      readFile: async () => {
        read = true;
        return new Uint8Array(0);
      },
    });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.code, 'file-too-large');
    assert.equal(read, false);
  });
});

describe('IPC handlers', () => {
  const trusted = { senderFrame: { url: APP_ENTRY_URL } };
  const handlerFor = (filePaths: string[], canceled = false) =>
    createIpcHandlers({
      dialog: { showOpenDialog: async () => ({ canceled, filePaths }), showSaveDialog: async () => ({ canceled: true }) },
      commit: async () => ({ notes: [] }),
    })[IPC_CHANNELS.openPdfFiles];

  it('returns file bytes for a trusted sender and the result passes contract validation', async () => {
    const result = await handlerFor([goodPdf, textFile])(trusted);
    assert.ok(isOpenPdfFilesResult(result));
    if (!isOpenPdfFilesResult(result)) return;
    assert.equal(result.canceled, false);
    assert.equal(result.files.length, 2);
    assert.equal(result.files[0]?.ok, true);
    assert.equal(result.files[1]?.ok, false);
  });

  it('reports cancellation', async () => {
    const result = await handlerFor([], true)(trusted);
    assert.deepEqual(result, { canceled: true, files: [] });
  });

  it('rejects untrusted senders before showing any dialog', async () => {
    let dialogShown = false;
    const handler = createIpcHandlers({
      dialog: {
        showOpenDialog: async () => {
          dialogShown = true;
          return { canceled: true, filePaths: [] };
        },
        showSaveDialog: async () => ({ canceled: true }),
      },
      commit: async () => ({ notes: [] }),
    })[IPC_CHANNELS.openPdfFiles];
    for (const event of [
      { senderFrame: { url: 'https://evil.example/' } },
      { senderFrame: { url: 'file:///tmp/x.html' } },
      { senderFrame: null },
      {},
    ]) {
      await assert.rejects(handler(event), (e: unknown) => (e as { code?: string }).code === 'invalid-request');
    }
    assert.equal(dialogShown, false);
  });

  it('rejects unexpected arguments', async () => {
    await assert.rejects(
      handlerFor([goodPdf])(trusted, '/etc/passwd'),
      (e: unknown) => (e as { code?: string }).code === 'invalid-request',
    );
  });

  it('caps the number of files opened at once', async () => {
    const many = Array.from({ length: MAX_FILES_PER_OPEN + 3 }, () => goodPdf);
    const result = await handlerFor(many)(trusted);
    assert.ok(isOpenPdfFilesResult(result));
    if (!isOpenPdfFilesResult(result)) return;
    assert.equal(result.files.length, many.length);
    assert.equal(result.files.filter((f) => f.ok).length, MAX_FILES_PER_OPEN);
    assert.equal(result.files.filter((f) => !f.ok).length, 3);
  });
});
