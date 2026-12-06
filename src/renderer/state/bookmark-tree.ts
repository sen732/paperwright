/**
 * The bookmark tree as the panel edits it: plain data and pure functions, so every change (add, rename, move, indent,
 * delete) can be tested without a screen. `toInput` turns the edited tree into the edit the engine applies.
 */

import type { BookmarkInput } from '../../engine/edit';
import type { BookmarkNode } from '../../engine/edit/bookmarks';

export interface Draft {
  /** Unique in the tree: the bookmark's id in the file, or `new:n` for one made here. */
  key: string;
  /** Present for a bookmark that is already in the file. */
  id?: string;
  title: string;
  /** 0-based page, or null when the bookmark opens something that is not a page of this document. */
  page: number | null;
  /** True when the person pointed it at a page; an existing bookmark that was not re-pointed keeps what it does. */
  pageChanged: boolean;
  open: boolean;
  children: Draft[];
}

export function fromNodes(nodes: readonly BookmarkNode[]): Draft[] {
  return nodes.map((n) => ({ key: n.id, id: n.id, title: n.title, page: n.page, pageChanged: false, open: n.open, children: fromNodes(n.children) }));
}

let counter = 0;
export function newDraft(title: string, page: number): Draft {
  counter += 1;
  return { key: `new:${counter}`, title, page, pageChanged: true, open: true, children: [] };
}

export function toInput(tree: readonly Draft[]): BookmarkInput[] {
  return tree.map((d) => {
    const input: BookmarkInput = { title: d.title, open: d.open, children: toInput(d.children) };
    if (d.id !== undefined) input.id = d.id;
    if (d.id === undefined || d.pageChanged) {
      if (d.page !== null) input.page = d.page;
    }
    return input;
  });
}

/** Where a bookmark is: the index at each level from the top. */
export type Path = number[];

export function find(tree: readonly Draft[], key: string, prefix: Path = []): Path | null {
  for (let i = 0; i < tree.length; i++) {
    const node = tree[i] as Draft;
    if (node.key === key) return [...prefix, i];
    const inner = find(node.children, key, [...prefix, i]);
    if (inner) return inner;
  }
  return null;
}

export function at(tree: readonly Draft[], path: Path): Draft | null {
  let list: readonly Draft[] = tree;
  let node: Draft | null = null;
  for (const i of path) {
    node = list[i] ?? null;
    if (!node) return null;
    list = node.children;
  }
  return node;
}

/** A copy of the tree with the sibling list that holds `path` replaced by `change(list, index)`. */
function withSiblings(tree: readonly Draft[], path: Path, change: (list: Draft[], index: number) => Draft[]): Draft[] {
  const [head, ...rest] = path;
  if (head === undefined) return [...tree];
  if (rest.length === 0) return change([...tree], head);
  return tree.map((node, i) => (i === head ? { ...node, children: withSiblings(node.children, rest, change) } : node));
}

function update(tree: readonly Draft[], key: string, change: (d: Draft) => Draft): Draft[] {
  return tree.map((d) => (d.key === key ? change(d) : { ...d, children: update(d.children, key, change) }));
}

export const rename = (tree: readonly Draft[], key: string, title: string): Draft[] => update(tree, key, (d) => ({ ...d, title }));
export const setPage = (tree: readonly Draft[], key: string, page: number): Draft[] => update(tree, key, (d) => ({ ...d, page, pageChanged: true }));

/** Adds `node` after `after` at the same level, or at the end of the top level when there is no selection. */
export function addAfter(tree: readonly Draft[], after: string | null, node: Draft): Draft[] {
  const path = after ? find(tree, after) : null;
  if (!path) return [...tree, node];
  return withSiblings(tree, path, (list, i) => (list.splice(i + 1, 0, node), list));
}

export function addChild(tree: readonly Draft[], parent: string, node: Draft): Draft[] {
  return update(tree, parent, (d) => ({ ...d, open: true, children: [...d.children, node] }));
}

export function remove(tree: readonly Draft[], key: string): Draft[] {
  const path = find(tree, key);
  if (!path) return [...tree];
  return withSiblings(tree, path, (list, i) => (list.splice(i, 1), list));
}

export function moveUp(tree: readonly Draft[], key: string): Draft[] {
  const path = find(tree, key);
  if (!path || path[path.length - 1] === 0) return [...tree];
  return withSiblings(tree, path, (list, i) => {
    [list[i - 1], list[i]] = [list[i] as Draft, list[i - 1] as Draft];
    return list;
  });
}

export function moveDown(tree: readonly Draft[], key: string): Draft[] {
  const path = find(tree, key);
  if (!path) return [...tree];
  return withSiblings(tree, path, (list, i) => {
    if (i >= list.length - 1) return list;
    [list[i + 1], list[i]] = [list[i] as Draft, list[i + 1] as Draft];
    return list;
  });
}

/** Makes the bookmark a child of the one just above it. */
export function indent(tree: readonly Draft[], key: string): Draft[] {
  const path = find(tree, key);
  if (!path || path[path.length - 1] === 0) return [...tree];
  const node = at(tree, path) as Draft;
  const previous = path.slice(0, -1).concat(((path[path.length - 1] as number) - 1));
  const without = remove(tree, key);
  return update(without, (at(without, previous) as Draft).key, (d) => ({ ...d, open: true, children: [...d.children, node] }));
}

/** Moves the bookmark out of its parent, to just after it. */
export function outdent(tree: readonly Draft[], key: string): Draft[] {
  const path = find(tree, key);
  if (!path || path.length < 2) return [...tree];
  const node = at(tree, path) as Draft;
  const parent = at(tree, path.slice(0, -1)) as Draft;
  return addAfter(remove(tree, key), parent.key, node);
}

export interface Row {
  node: Draft;
  depth: number;
  path: Path;
  expandable: boolean;
  expanded: boolean;
}

/** The rows on screen: every bookmark whose parents are all expanded. */
export function visibleRows(tree: readonly Draft[], expanded: ReadonlySet<string>): Row[] {
  const rows: Row[] = [];
  const walk = (list: readonly Draft[], depth: number, prefix: Path): void => {
    list.forEach((node, i) => {
      const isOpen = node.children.length > 0 && expanded.has(node.key);
      rows.push({ node, depth, path: [...prefix, i], expandable: node.children.length > 0, expanded: isOpen });
      if (isOpen) walk(node.children, depth + 1, [...prefix, i]);
    });
  };
  walk(tree, 0, []);
  return rows;
}

export function openKeys(tree: readonly Draft[]): Set<string> {
  const out = new Set<string>();
  const walk = (list: readonly Draft[]): void => {
    for (const d of list) {
      if (d.open) out.add(d.key);
      walk(d.children);
    }
  };
  walk(tree);
  return out;
}

export function allKeys(tree: readonly Draft[]): string[] {
  return tree.flatMap((d) => [d.key, ...allKeys(d.children)]);
}
