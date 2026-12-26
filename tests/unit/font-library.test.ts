/** The list of installed typefaces: grouping, what is left out, and that the window can ask only for fonts from the list. */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createFontHandlers, createFontLibrary, fontFolders } from '../../src/main/fonts';
import { IPC_CHANNELS } from '../../src/shared/ipc';
import { sansFonts } from '../support/system-fonts';

let dir = '';
before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-fontlib-'));
  fs.mkdirSync(path.join(dir, 'sub'));
  const regular = fs.readFileSync(sansFonts.regular());
  fs.writeFileSync(path.join(dir, 'a.ttf'), regular);
  fs.copyFileSync(sansFonts.bold(), path.join(dir, 'sub', 'b.TTF'));
  fs.writeFileSync(path.join(dir, 'broken.ttf'), regular.subarray(0, 300));
  fs.writeFileSync(path.join(dir, 'empty.otf'), '');
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'not a font');
  // the same font, but its maker forbids putting it into documents
  const forbidden = Buffer.from(regular);
  for (let i = 0; i < forbidden.readUInt16BE(4); i++) if (forbidden.toString('latin1', 12 + i * 16, 16 + i * 16) === 'OS/2') forbidden.writeUInt16BE(2, forbidden.readUInt32BE(12 + i * 16 + 8) + 8);
  fs.mkdirSync(path.join(dir, 'other'));
  fs.writeFileSync(path.join(dir, 'other', '0-forbidden.ttf'), forbidden);
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const event = (url: string) => ({ senderFrame: { url }, sender: {} }) as never;

describe('installed typefaces', () => {
  it('groups the styles of a family and leaves out what cannot be used', async () => {
    const list = await createFontLibrary([dir, path.join(dir, 'missing')]).list();
    assert.equal(list.length, 1);
    assert.deepEqual(Object.keys(list[0]!.ids).sort(), ['bold', 'regular']);
    assert.match(list[0]!.names.bold as string, /Bold/);
    assert.deepEqual(await createFontLibrary([path.join(dir, 'other')]).list(), []);
  });

  it('gives a font only by an id from the list, and nothing for a file that has gone', async () => {
    const library = createFontLibrary([dir]);
    const handlers = createFontHandlers(library);
    const trusted = event('file:///app/index.html');
    const [family] = await library.list();
    const bytes = await library.read(family!.ids.regular as string);
    assert.equal(Buffer.compare(Buffer.from(bytes as Uint8Array), fs.readFileSync(path.join(dir, 'a.ttf'))), 0);
    assert.equal(await library.read('font-999'), null);
    for (const bad of [[], ['/etc/passwd'], ['font-1', 'x'], ['../a.ttf'], [1]]) await assert.rejects(Promise.resolve(handlers[IPC_CHANNELS.readFont](trusted, ...bad)));
    await assert.rejects(Promise.resolve(handlers[IPC_CHANNELS.listFonts](event('https://example.com/'))));
    await assert.rejects(Promise.resolve(handlers[IPC_CHANNELS.readFont](event('https://example.com/'), family!.ids.regular)));
    fs.rmSync(path.join(dir, 'sub', 'b.TTF'));
    assert.equal(await library.read(family!.ids.bold as string), null);
  });

  it('looks where each system keeps its fonts', () => {
    assert.deepEqual(fontFolders('win32', { WINDIR: 'C:\\Windows', LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local' }, 'C:\\Users\\a').length, 2);
    assert.ok(fontFolders('linux', {}, '/home/a').includes(path.join('/home/a', '.fonts')));
    assert.ok(fontFolders('darwin', {}, '/Users/a').includes('/Library/Fonts'));
  });
});
