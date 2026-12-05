import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { EditSession } from '../../src/engine/edit';
import { makeFeatureDoc, makeSignedLookingDoc } from '../support/edit-fixtures';
import { assertValidPdf } from '../support/edit-assertions';
import { inspect, pageNumbers } from '../support/edit-inspect';

const numbersOf = async (bytes: Uint8Array) => pageNumbers(await inspect(bytes));

describe('EditSession: undo, redo and unsaved changes', () => {
  it('starts clean, becomes dirty on edit, and is clean again after undo back to the saved state', async () => {
    const s = await EditSession.open(await makeFeatureDoc({ pages: 4 }));
    assert.equal(s.getSnapshot().dirty, false);
    assert.equal(s.getSnapshot().canUndo, false);
    await s.apply({ kind: 'delete', pages: [0] });
    let snap = s.getSnapshot();
    assert.equal(snap.dirty, true);
    assert.equal(snap.pageCount, 3);
    assert.equal(snap.canUndo, true);
    assert.ok(snap.undoLabel && snap.undoLabel.length > 0);
    assert.equal(s.undo(), true);
    snap = s.getSnapshot();
    assert.equal(snap.dirty, false, 'undoing back to the opened state is not an unsaved change');
    assert.equal(snap.pageCount, 4);
    assert.equal(snap.canRedo, true);
    assert.equal(s.redo(), true);
    assert.equal(s.getSnapshot().dirty, true);
    assert.equal(s.redo(), false);
  });

  it('undo and redo restore exactly the pages of each state', async () => {
    const s = await EditSession.open(await makeFeatureDoc({ pages: 4 }));
    const states: number[][] = [[1, 2, 3, 4]];
    await s.apply({ kind: 'move', pages: [3], before: 0 });
    states.push([4, 1, 2, 3]);
    await s.apply({ kind: 'delete', pages: [1] });
    states.push([4, 2, 3]);
    await s.apply({ kind: 'duplicate', pages: [0] });
    states.push([4, 4, 2, 3]);
    const at = async () => numbersOf(s.beginSave().bytes);
    assert.deepEqual(await at(), states[3]);
    for (let i = 2; i >= 0; i--) {
      assert.ok(s.undo());
      assert.deepEqual(await at(), states[i]);
    }
    assert.equal(s.undo(), false);
    for (let i = 1; i <= 3; i++) {
      assert.ok(s.redo());
      assert.deepEqual(await at(), states[i]);
    }
  });

  it('a new edit after undo discards the redo branch', async () => {
    const s = await EditSession.open(await makeFeatureDoc({ pages: 3 }));
    await s.apply({ kind: 'delete', pages: [0] });
    s.undo();
    await s.apply({ kind: 'rotate', pages: [0], degrees: 90 });
    assert.equal(s.getSnapshot().canRedo, false);
    assert.equal(s.getSnapshot().pageCount, 3);
  });

  it('a failed edit changes nothing and leaves undo history intact', async () => {
    const s = await EditSession.open(await makeFeatureDoc({ pages: 3 }));
    await s.apply({ kind: 'rotate', pages: [0], degrees: 90 });
    const before = s.getSnapshot();
    await assert.rejects(s.apply({ kind: 'delete', pages: [9] }));
    const after = s.getSnapshot();
    assert.equal(after.revision, before.revision);
    assert.equal(after.pageCount, 3);
    assert.equal(after.canUndo, true);
    assert.equal(after.busy, false);
    await s.apply({ kind: 'delete', pages: [2] });
    assert.equal(s.getSnapshot().pageCount, 2, 'the session keeps working after a failure');
  });

  it('serializes edits issued back to back, in order', async () => {
    const s = await EditSession.open(await makeFeatureDoc({ pages: 5 }));
    const all = [s.apply({ kind: 'delete', pages: [0] }), s.apply({ kind: 'delete', pages: [0] }), s.apply({ kind: 'move', pages: [2], before: 0 })];
    await Promise.all(all);
    assert.deepEqual(await numbersOf(s.beginSave().bytes), [5, 3, 4]);
  });

  it('keeps the document dirty when it was edited while a save was in flight', async () => {
    const s = await EditSession.open(await makeFeatureDoc({ pages: 4 }));
    await s.apply({ kind: 'delete', pages: [0] });
    const save = s.beginSave();
    await s.apply({ kind: 'delete', pages: [0] });
    s.completeSave(save.revision);
    assert.equal(s.getSnapshot().dirty, true, 'the second edit is not on disk');
    assert.equal((await inspect(save.bytes)).numPages, 3, 'the bytes handed to the save are the state at beginSave');
    const save2 = s.beginSave();
    s.completeSave(save2.revision);
    assert.equal(s.getSnapshot().dirty, false);
    s.undo();
    assert.equal(s.getSnapshot().dirty, true, 'undoing past the saved state is a change');
  });

  it('notifies subscribers and stops after unsubscribe', async () => {
    const s = await EditSession.open(await makeFeatureDoc({ pages: 3 }));
    let calls = 0;
    const off = s.subscribe(() => calls++);
    await s.apply({ kind: 'rotate', pages: [0], degrees: 90 });
    assert.ok(calls >= 2, 'busy and result notifications');
    off();
    const seen = calls;
    s.undo();
    assert.equal(calls, seen);
  });

  it('trims history by depth and reports it, never losing the current state', async () => {
    const s = await EditSession.open(await makeFeatureDoc({ pages: 3 }), { maxHistoryDepth: 3 });
    for (let i = 0; i < 6; i++) await s.apply({ kind: 'rotate', pages: [0], degrees: 90 });
    const snap = s.getSnapshot();
    assert.equal(snap.historyTrimmed, true);
    let undone = 0;
    while (s.undo()) undone++;
    assert.ok(undone <= 3, `only ${3} steps are kept, undid ${undone}`);
    assert.ok(undone >= 1);
    await assertValidPdf(s.beginSave().bytes, 3);
  });

  it('opens a signed document read-only with the reason, and refuses edits', async () => {
    const s = await EditSession.open(await makeSignedLookingDoc());
    const snap = s.getSnapshot();
    assert.equal(snap.editable, false);
    assert.equal(snap.refusals[0]?.code, 'edit-refused-signed');
    await assert.rejects(s.apply({ kind: 'rotate', pages: [0], degrees: 90 }), /signed|signature/i);
    assert.equal(snap.dirty, false);
  });
});
