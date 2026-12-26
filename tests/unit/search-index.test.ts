/** The stored side of the search index: which files have to be read, what is forgotten, and that text is deleted with its folder. */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { SearchIndex } from '../../src/main/userdata/search-index';
import { validateIndexArgs } from '../../src/shared/ipc';

let root = '';
let data = '';
let docs = '';
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-index-'));
  data = path.join(root, 'data');
  docs = path.join(root, 'My documents');
  fs.mkdirSync(path.join(docs, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(docs, 'a.pdf'), '%PDF-a');
  fs.writeFileSync(path.join(docs, 'sub', 'b.PDF'), '%PDF-b');
  fs.writeFileSync(path.join(docs, 'notes.txt'), 'x');
  fs.writeFileSync(path.join(docs, 'empty.pdf'), '');
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
const texts = (): string[] => fs.readdirSync(data).filter((f) => /^d\d+\.json$/.test(f));
async function readAll(index: SearchIndex): Promise<string[]> {
  const { work } = await index.scan();
  for (const w of work) await index.store(w.id, [`text of ${w.name}`, 'second'], null);
  return work.map((w) => w.name).sort();
}

describe('search index', () => {
  it('stores nothing before a folder is added; then reads each PDF once, and again only when it changed', async () => {
    const index = new SearchIndex(data);
    assert.deepEqual(await index.scan(), { work: [], unreachable: [] });
    assert.equal(fs.existsSync(data), false);
    const s = await index.addFolder(docs);
    assert.deepEqual(s.folders.map((f) => f.name), ['My documents']);
    assert.deepEqual(await readAll(index), ['a.pdf', 'b.PDF']);
    assert.deepEqual(await readAll(index), []);
    assert.equal((await index.status()).documents, 2);
    fs.writeFileSync(path.join(docs, 'a.pdf'), '%PDF-a, longer');
    // after a restart too
    const later = new SearchIndex(data);
    assert.deepEqual(await readAll(later), ['a.pdf']);
    const list = await later.list();
    assert.equal(list.length, 2);
    assert.deepEqual(await later.text(list.find((d) => d.name === 'a.pdf')!.id), ['text of a.pdf', 'second']);
  });

  it('forgets deleted files, keeps those of a folder that cannot be reached, and deletes the text with the folder', async () => {
    const index = new SearchIndex(data);
    const id = (await index.addFolder(docs)).folders[0]!.id;
    await readAll(index);
    fs.rmSync(path.join(docs, 'a.pdf'));
    await index.scan();
    assert.deepEqual((await index.list()).map((d) => d.name), ['b.PDF']);
    assert.equal(texts().length, 1);
    fs.renameSync(docs, `${docs} away`);
    assert.deepEqual(await index.scan(), { work: [], unreachable: ['My documents'] });
    assert.equal((await index.list()).length, 1);
    await index.removeFolder(id);
    assert.equal(texts().length, 0);
    assert.deepEqual((await index.status()).folders, []);
  });

  it('remembers files that cannot be read without trying again, and ignores results for a folder removed meanwhile', async () => {
    const index = new SearchIndex(data);
    const folder = (await index.addFolder(docs)).folders[0]!.id;
    const { work } = await index.scan();
    await index.store(work[0]!.id, [], 'The file is encrypted.');
    assert.deepEqual((await index.scan()).work.length, 1);
    assert.deepEqual((await index.status()).folders[0], { id: folder, name: 'My documents', documents: 0, skipped: 1 });
    await index.removeFolder(folder);
    await index.store(work[1]!.id, ['late'], null);
    assert.deepEqual(await index.list(), []);
    assert.equal(texts().length, 0);
  });

  it('starts empty from a damaged list and gives no path for unknown ids', async () => {
    fs.mkdirSync(data);
    fs.writeFileSync(path.join(data, 'index.json'), '{"version":1,"folders":[{"id":"f1","path":"../x"}],"docs":{"../../etc":{}}}');
    const index = new SearchIndex(data);
    assert.deepEqual(await index.status(), { folders: [], documents: 0 });
    assert.equal(await index.pathOf('d1'), null);
    assert.equal(await index.text('d1'), null);
  });

  it('accepts only well-formed requests', () => {
    for (const ok of [['status', null], ['remove-folder', 'f3'], ['remove-folder', null], ['read', 'd12'], ['store', { id: 'd1', pages: ['a'], reason: null }]]) assert.equal(validateIndexArgs(ok), true, JSON.stringify(ok));
    for (const bad of [[], ['status'], ['status', 'x'], ['read', '/etc/passwd'], ['read', '../d1'], ['store', { id: 'd1', pages: [1], reason: null }], ['store', { id: 'x', pages: [], reason: null }], ['store', { id: 'd1', pages: [], reason: 'r'.repeat(400) }], ['delete', 'd1']]) assert.equal(validateIndexArgs(bad), false, JSON.stringify(bad));
  });
});
