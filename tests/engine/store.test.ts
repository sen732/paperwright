import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createNodePdfEngine } from '../../src/engine/node/node-engine';
import { DocumentStore } from '../../src/renderer/state/document-store';
import { openFiles } from '../../src/renderer/state/open-files';
import {
  makeImagePdf,
  makeMultiPagePdf,
  makeTextPdf,
  plainTextFile,
  truncate,
} from '../support/fixtures';

const engine = createNodePdfEngine();

describe('DocumentStore with real documents (tabs)', () => {
  it('opens several documents, activating the newest, with real metadata', async () => {
    const store = new DocumentStore();
    const outcome = await openFiles(engine, store, [
      { name: 'text.pdf', data: await makeTextPdf(['one']) },
      { name: 'multi.pdf', data: await makeMultiPagePdf(3) },
      { name: 'image.pdf', data: await makeImagePdf() },
    ]);
    assert.deepEqual(outcome.opened, ['text.pdf', 'multi.pdf', 'image.pdf']);
    assert.deepEqual(outcome.failures, []);
    const snap = store.getSnapshot();
    assert.deepEqual(snap.documents.map((d) => d.name), ['text.pdf', 'multi.pdf', 'image.pdf']);
    assert.equal(snap.activeId, snap.documents[2]?.id);
    assert.equal(snap.documents[1]?.info?.pageCount, 3);
    assert.equal(snap.documents[0]?.info?.title, 'Text Fixture');
    assert.equal(new Set(snap.documents.map((d) => d.id)).size, 3, 'unique ids');
    await store.closeAll();
  });

  it('closing a tab destroys its document and activates a neighbour', async () => {
    const store = new DocumentStore();
    await openFiles(engine, store, [
      { name: 'a.pdf', data: await makeTextPdf(['a']) },
      { name: 'b.pdf', data: await makeTextPdf(['b']) },
      { name: 'c.pdf', data: await makeTextPdf(['c']) },
    ]);
    const [a, b, c] = store.getSnapshot().documents;
    assert.ok(a && b && c);
    store.activate(b.id);
    await store.close(b.id);
    assert.equal(b.session.isDestroyed, true, 'closed document released');
    assert.equal(a.session.isDestroyed, false);
    assert.equal(c.session.isDestroyed, false);
    assert.deepEqual(store.getSnapshot().documents.map((d) => d.name), ['a.pdf', 'c.pdf']);
    assert.equal(store.getSnapshot().activeId, c.id, 'next tab becomes active');

    await store.close(c.id);
    assert.equal(store.getSnapshot().activeId, a.id, 'falls back to the previous tab');
    await store.close(a.id);
    assert.equal(store.getSnapshot().activeId, null);
    assert.equal(store.getSnapshot().documents.length, 0);
  });

  it('closing a non-active tab keeps the active tab', async () => {
    const store = new DocumentStore();
    await openFiles(engine, store, [
      { name: 'a.pdf', data: await makeTextPdf(['a']) },
      { name: 'b.pdf', data: await makeTextPdf(['b']) },
    ]);
    const [a, b] = store.getSnapshot().documents;
    assert.ok(a && b);
    await store.close(a.id);
    assert.equal(store.getSnapshot().activeId, b.id);
    await store.closeAll();
  });

  it('closeAll releases every document', async () => {
    const store = new DocumentStore();
    await openFiles(engine, store, [
      { name: 'a.pdf', data: await makeTextPdf(['a']) },
      { name: 'b.pdf', data: await makeTextPdf(['b']) },
    ]);
    const docs = [...store.getSnapshot().documents];
    await store.closeAll();
    assert.ok(docs.every((d) => d.session.isDestroyed));
    assert.equal(store.getSnapshot().documents.length, 0);
  });

  it('ignores activation of unknown ids and closing unknown ids', async () => {
    const store = new DocumentStore();
    await openFiles(engine, store, [{ name: 'a.pdf', data: await makeTextPdf(['a']) }]);
    const before = store.getSnapshot();
    store.activate('nope');
    await store.close('nope');
    assert.equal(store.getSnapshot(), before);
    await store.closeAll();
  });

  it('notifies subscribers on change and stops after unsubscribe', async () => {
    const store = new DocumentStore();
    let calls = 0;
    const unsubscribe = store.subscribe(() => calls++);
    await openFiles(engine, store, [{ name: 'a.pdf', data: await makeTextPdf(['a']) }]);
    assert.ok(calls >= 1);
    const seen = calls;
    unsubscribe();
    store.setNotice('hello');
    assert.equal(calls, seen);
    await store.closeAll();
  });
});

describe('error handling when opening files', () => {
  it('a bad file does not stop good ones; failures are reported with readable messages', async () => {
    const store = new DocumentStore();
    const good = await makeTextPdf(['good']);
    const outcome = await openFiles(engine, store, [
      { name: 'notes.pdf', data: plainTextFile() },
      { name: 'good.pdf', data: good },
      { name: 'broken.pdf', data: truncate(await makeMultiPagePdf(4), 0.4) },
      { name: 'empty.pdf', data: new Uint8Array(0) },
    ]);
    assert.deepEqual(outcome.opened, ['good.pdf']);
    assert.deepEqual(outcome.failures.map((f) => f.name), ['notes.pdf', 'broken.pdf', 'empty.pdf']);
    assert.match(outcome.failures[0]?.message ?? '', /not a PDF/);
    assert.match(outcome.failures[1]?.message ?? '', /could not be read/);
    assert.match(outcome.failures[2]?.message ?? '', /empty/);

    const snap = store.getSnapshot();
    assert.equal(snap.documents.length, 1);
    assert.equal(snap.documents[0]?.name, 'good.pdf');
    assert.ok(snap.notice?.includes('notes.pdf'));
    assert.ok(snap.notice?.includes('broken.pdf'));
    assert.ok(!snap.notice?.includes('good.pdf'));
    await store.closeAll();
  });

  it('a failed open leaves no live session behind and no document in the store', async () => {
    const store = new DocumentStore();
    await openFiles(engine, store, [{ name: 'x.pdf', data: truncate(await makeMultiPagePdf(4), 0.4) }]);
    assert.equal(store.getSnapshot().documents.length, 0);
    assert.equal(store.getSnapshot().activeId, null);
  });

  it('a successful open clears a previous notice', async () => {
    const store = new DocumentStore();
    await openFiles(engine, store, [{ name: 'bad.pdf', data: plainTextFile() }]);
    assert.ok(store.getSnapshot().notice);
    await openFiles(engine, store, [{ name: 'good.pdf', data: await makeTextPdf(['ok']) }]);
    assert.equal(store.getSnapshot().notice, null);
    await store.closeAll();
  });
});
