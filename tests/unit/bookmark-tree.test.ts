import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as T from '../../src/renderer/state/bookmark-tree';

const mk = (id: string, title: string, children: T.Draft[] = [], page: number | null = 0): T.Draft => ({ key: id, id, title, page, pageChanged: false, open: true, children });
const sample = (): T.Draft[] => [mk('a', 'A', [mk('a1', 'A1'), mk('a2', 'A2')]), mk('b', 'B'), mk('c', 'C', [mk('c1', 'C1')])];
const shape = (t: readonly T.Draft[]): string => t.map((d) => (d.children.length ? `${d.title}(${shape(d.children)})` : d.title)).join(',');

describe('bookmark tree edits', () => {
  it('adds after the selected bookmark, or at the end', () => {
    assert.equal(shape(T.addAfter(sample(), 'b', T.newDraft('N', 2))), 'A(A1,A2),B,N,C(C1)');
    assert.equal(shape(T.addAfter(sample(), 'a1', T.newDraft('N', 2))), 'A(A1,N,A2),B,C(C1)');
    assert.equal(shape(T.addAfter(sample(), null, T.newDraft('N', 2))), 'A(A1,A2),B,C(C1),N');
    assert.equal(shape(T.addChild(sample(), 'b', T.newDraft('N', 2))), 'A(A1,A2),B(N),C(C1)');
  });
  it('removes a bookmark with everything inside it', () => {
    assert.equal(shape(T.remove(sample(), 'a')), 'B,C(C1)');
    assert.equal(shape(T.remove(sample(), 'a2')), 'A(A1),B,C(C1)');
    assert.equal(shape(T.remove(sample(), 'missing')), shape(sample()));
  });
  it('moves within the same level and stops at the ends', () => {
    assert.equal(shape(T.moveDown(sample(), 'a')), 'B,A(A1,A2),C(C1)');
    assert.equal(shape(T.moveUp(sample(), 'c')), 'A(A1,A2),C(C1),B');
    assert.equal(shape(T.moveUp(sample(), 'a')), shape(sample()));
    assert.equal(shape(T.moveDown(sample(), 'c')), shape(sample()));
    assert.equal(shape(T.moveDown(sample(), 'a1')), 'A(A2,A1),B,C(C1)');
  });
  it('indents into the bookmark above and outdents to after the parent', () => {
    assert.equal(shape(T.indent(sample(), 'b')), 'A(A1,A2,B),C(C1)');
    assert.equal(shape(T.indent(sample(), 'a')), shape(sample()), 'the first one cannot be indented');
    assert.equal(shape(T.outdent(sample(), 'a2')), 'A(A1),A2,B,C(C1)');
    assert.equal(shape(T.outdent(sample(), 'b')), shape(sample()), 'a top-level bookmark cannot be outdented');
  });
  it('renames and re-points without touching the others', () => {
    const t = T.setPage(T.rename(sample(), 'b', 'Beta'), 'b', 4);
    assert.equal(shape(t), 'A(A1,A2),Beta,C(C1)');
    const b = T.at(t, [1])!;
    assert.deepEqual([b.page, b.pageChanged], [4, true]);
    assert.equal(T.at(t, [0])!.pageChanged, false);
  });
  it('does not change the tree it was given', () => {
    const before = sample();
    const snapshot = JSON.stringify(before);
    T.remove(before, 'a');
    T.moveDown(before, 'a');
    T.indent(before, 'b');
    T.outdent(before, 'a1');
    T.rename(before, 'a', 'x');
    T.addAfter(before, 'a', T.newDraft('N', 0));
    assert.equal(JSON.stringify(before), snapshot);
  });
  it('sends existing bookmarks by id, with a page only when it was changed, and new ones with a page', () => {
    const t = T.addAfter(T.setPage(sample(), 'b', 3), 'a', T.newDraft('New', 5));
    const input = T.toInput(t);
    assert.equal(input[0]!.id, 'a');
    assert.equal('page' in input[0]!, false);
    assert.equal(input[1]!.id, undefined);
    assert.equal(input[1]!.page, 5);
    assert.equal(input[2]!.page, 3);
  });
  it('lists only rows whose parents are expanded, with their depth', () => {
    const rows = T.visibleRows(sample(), new Set(['a']));
    assert.deepEqual(rows.map((r) => `${r.depth}:${r.node.title}`), ['0:A', '1:A1', '1:A2', '0:B', '0:C']);
    assert.deepEqual(T.visibleRows(sample(), new Set()).map((r) => r.node.title), ['A', 'B', 'C']);
  });
});
