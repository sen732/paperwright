import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { defaultEditRunner, type BookmarkInput } from '../../engine/edit';
import type { BookmarkTree } from '../../engine/edit/bookmarks';
import * as T from '../state/bookmark-tree';

const ROW = 26;

export interface BookmarksPanelProps {
  /** The document shown; the list starts afresh (bookmarks open as the file says) when it changes. */
  docId: string;
  /** Changes when the document's content changes (every edit, undo and redo), so the list is read again. */
  documentKey: string;
  getBytes(): Uint8Array | null;
  /** 1-based page shown now. */
  currentPage: number;
  pageCount: number;
  editable: boolean;
  /** Why editing is not possible, when it is not. */
  readOnlyReason: string | null;
  busy: boolean;
  onGoTo(page: number): void;
  /** Applies the edit; resolves false when it did not happen. */
  onCommit(tree: BookmarkInput[]): Promise<boolean>;
}

export function BookmarksPanel(props: BookmarksPanelProps) {
  const [loaded, setLoaded] = useState<{ key: string; tree: BookmarkTree } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<T.Draft[]>([]);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [selected, setSelected] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const pending = useRef<{ title: string; rename: boolean } | null>(null);
  const seenDoc = useRef<string | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const [scroll, setScroll] = useState({ top: 0, height: 400 });

  // Read the bookmarks again whenever the document changes. This runs in the editing worker, so a large outline never
  // freezes the screen.
  useEffect(() => {
    const bytes = props.getBytes();
    if (!bytes) return undefined;
    let live = true;
    setError(null);
    defaultEditRunner()
      .readBookmarks(bytes)
      .then(
        (tree) => {
          if (!live) return;
          setLoaded({ key: props.documentKey, tree });
          const next = T.fromNodes(tree.nodes);
          setDraft(next);
          if (seenDoc.current !== props.docId) {
            seenDoc.current = props.docId;
            setExpanded(T.openKeys(next));
            setSelected(null);
          } else {
            // Keep what the reader had opened, for the bookmarks that are still there.
            const present = new Set(T.allKeys(next));
            setExpanded((old) => new Set([...old].filter((k) => present.has(k))));
          }
          const want = pending.current;
          if (want) {
            pending.current = null;
            const found = findByTitleLast(next, want.title);
            if (found) {
              setSelected(found.key);
              if (want.rename) setRenaming(found.key);
            }
          }
        },
        (e: unknown) => live && setError(e instanceof Error ? e.message : String(e)),
      );
    return () => {
      live = false;
    };
    // `props.getBytes` is read on purpose only when the document changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.documentKey, reloadTick]);

  useEffect(() => {
    const el = scroller.current;
    if (!el) return undefined;
    const measure = (): void => setScroll({ top: el.scrollTop, height: el.clientHeight || 400 });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const rows = useMemo(() => T.visibleRows(draft, expanded), [draft, expanded]);
  const unsafe = loaded?.tree.unsafe ?? null;
  const canEdit = props.editable && !props.busy && !unsafe && !error;

  const commit = useCallback(
    async (next: T.Draft[], select?: { title: string; rename: boolean }) => {
      if (!canEdit) return;
      pending.current = select ?? null;
      setDraft(next);
      const ok = await props.onCommit(T.toInput(next));
      if (!ok) pending.current = null;
      // The outline shown above is a guess made before the edit ran. Whatever happened (applied, refused, or applied and
      // already undone by a later click so the document key came back to a value this panel has already read), the screen
      // is made to match the document itself: read it again from its current bytes. Waiting for a key change alone is not
      // enough, because a rename that is applied and undone between two renders leaves the key unchanged.
      setReloadTick((n) => n + 1);
    },
    [canEdit, props],
  );

  const selectedNode = selected ? T.at(draft, T.find(draft, selected) ?? []) : null;
  const act = {
    add: () => {
      const title = 'New bookmark';
      void commit(T.addAfter(draft, selected, T.newDraft(title, Math.max(0, props.currentPage - 1))), { title, rename: true });
    },
    addChild: () => {
      if (!selected) return;
      const title = 'New bookmark';
      setExpanded(new Set(expanded).add(selected));
      void commit(T.addChild(draft, selected, T.newDraft(title, Math.max(0, props.currentPage - 1))), { title, rename: true });
    },
    // Deleting needs no question: it is one step in the undo list.
    remove: () => {
      if (!selected || !selectedNode) return;
      const index = rows.findIndex((r) => r.node.key === selected);
      const inside = new Set(T.allKeys([selectedNode]));
      const neighbour = rows.slice(index + 1).find((r) => !inside.has(r.node.key)) ?? rows[index - 1];
      void commit(T.remove(draft, selected));
      setSelected(neighbour?.node.key ?? null);
    },
    up: () => selected && void commit(T.moveUp(draft, selected)),
    down: () => selected && void commit(T.moveDown(draft, selected)),
    indent: () => {
      if (!selected || !path || path[path.length - 1] === 0) return;
      const above = T.at(draft, [...path.slice(0, -1), (path[path.length - 1] as number) - 1]);
      if (above) setExpanded(new Set(expanded).add(above.key));
      void commit(T.indent(draft, selected));
    },
    outdent: () => selected && void commit(T.outdent(draft, selected)),
    here: () => selected && void commit(T.setPage(draft, selected, Math.max(0, props.currentPage - 1))),
  };

  const first = Math.max(0, Math.floor(scroll.top / ROW) - 8);
  const last = Math.min(rows.length, Math.ceil((scroll.top + scroll.height) / ROW) + 8);
  const path = selected ? T.find(draft, selected) : null;
  const siblingCount = path ? (path.length === 1 ? draft.length : (T.at(draft, path.slice(0, -1))?.children.length ?? 0)) : 0;
  const index = path ? (path[path.length - 1] as number) : 0;
  const btn = (label: string, onClick: () => void, enabled: boolean, title: string) => (
    <button type="button" disabled={!canEdit || !enabled} onClick={onClick} title={title}>
      {label}
    </button>
  );

  const move = (delta: number): void => {
    const i = rows.findIndex((r) => r.node.key === selected);
    const target = rows[Math.min(rows.length - 1, Math.max(0, (i < 0 ? 0 : i) + delta))];
    if (target) {
      setSelected(target.node.key);
      const el = scroller.current;
      const top = rows.indexOf(target) * ROW;
      if (el && top < el.scrollTop) el.scrollTop = top;
      else if (el && top + ROW > el.scrollTop + el.clientHeight) el.scrollTop = top + ROW - el.clientHeight;
    }
  };

  return (
    <div className="pw-bookmarks" data-testid="bookmarks-panel">
      <div className="pw-bookmarks-tools" role="toolbar" aria-label="Bookmark tools">
        {btn('Add', act.add, true, 'Add a bookmark for the page you are on, after the selected one')}
        {btn('Add inside', act.addChild, selected !== null, 'Add a bookmark inside the selected one')}
        {btn('Rename', () => selected && setRenaming(selected), selected !== null, 'Rename (F2)')}
        {btn('Delete', act.remove, selected !== null, 'Delete the selected bookmark (Delete)')}
        {btn('↑', act.up, selected !== null && index > 0, 'Move up')}
        {btn('↓', act.down, selected !== null && index < siblingCount - 1, 'Move down')}
        {btn('→', act.indent, selected !== null && index > 0, 'Make it part of the bookmark above')}
        {btn('←', act.outdent, path !== null && path.length > 1, 'Move it out of its parent')}
        {btn('This page', act.here, selected !== null, 'Make the selected bookmark open the page you are on')}
      </div>
      {(unsafe || error || props.readOnlyReason) && (
        <p className="pw-hint" role="status">
          {error ? `The bookmarks could not be read: ${error}` : unsafe ? `The bookmarks cannot be edited because ${unsafe}.` : props.readOnlyReason}
        </p>
      )}
      <div
        ref={scroller}
        className="pw-bookmarks-list"
        role="tree"
        aria-label="Bookmarks"
        tabIndex={0}
        onScroll={(e) => setScroll({ top: e.currentTarget.scrollTop, height: e.currentTarget.clientHeight || 400 })}
        onKeyDown={(e) => {
          if (renaming) return;
          const row = rows.find((r) => r.node.key === selected);
          if (e.key === 'ArrowDown') (e.preventDefault(), move(1));
          else if (e.key === 'ArrowUp') (e.preventDefault(), move(-1));
          else if (e.key === 'ArrowRight' && row?.expandable && !row.expanded) (e.preventDefault(), setExpanded(new Set(expanded).add(row.node.key)));
          else if (e.key === 'ArrowLeft' && row?.expanded) (e.preventDefault(), setExpanded(new Set([...expanded].filter((k) => k !== row.node.key))));
          else if (e.key === 'Enter' && row?.node.page != null) (e.preventDefault(), props.onGoTo(row.node.page + 1));
          else if (e.key === 'F2' && canEdit && selected) (e.preventDefault(), setRenaming(selected));
          else if (e.key === 'Delete' && canEdit && selected) (e.preventDefault(), act.remove());
        }}
      >
        {loaded && rows.length === 0 && !unsafe && <p className="pw-hint">This document has no bookmarks. Use Add to make one for the page you are on.</p>}
        <div style={{ height: rows.length * ROW, position: 'relative' }}>
          {rows.slice(first, last).map((row, k) => {
            const key = row.node.key;
            const isSelected = key === selected;
            return (
              <div
                key={key}
                role="treeitem"
                aria-level={row.depth + 1}
                aria-selected={isSelected}
                {...(row.expandable ? { 'aria-expanded': row.expanded } : {})}
                data-testid="bookmark-row"
                className={`pw-bookmark${isSelected ? ' is-selected' : ''}`}
                style={{ position: 'absolute', top: (first + k) * ROW, height: ROW, left: 0, right: 0, paddingLeft: 6 + row.depth * 16 }}
                onClick={() => {
                  setSelected(key);
                  if (row.node.page !== null) props.onGoTo(row.node.page + 1);
                  scroller.current?.focus();
                }}
                onDoubleClick={() => canEdit && setRenaming(key)}
              >
                <span
                  className="pw-bookmark-twisty"
                  aria-hidden="true"
                  onClick={(e) => {
                    if (!row.expandable) return;
                    e.stopPropagation();
                    const next = new Set(expanded);
                    if (row.expanded) next.delete(key);
                    else next.add(key);
                    setExpanded(next);
                  }}
                >
                  {row.expandable ? (row.expanded ? '▾' : '▸') : ''}
                </span>
                {renaming === key ? (
                  <input
                    className="pw-bookmark-input"
                    aria-label="Bookmark name"
                    autoFocus
                    defaultValue={row.node.title}
                    onClick={(e) => e.stopPropagation()}
                    onFocus={(e) => e.currentTarget.select()}
                    onKeyDown={(e) => {
                      e.stopPropagation();
                      if (e.key === 'Escape') setRenaming(null);
                      if (e.key === 'Enter') e.currentTarget.blur();
                    }}
                    onBlur={(e) => {
                      const title = e.currentTarget.value.trim();
                      setRenaming(null);
                      if (title && title !== row.node.title) void commit(T.rename(draft, key, title));
                      scroller.current?.focus();
                    }}
                  />
                ) : (
                  <>
                    <span className="pw-bookmark-title">{row.node.title}</span>
                    <span className="pw-bookmark-page">{row.node.page !== null ? row.node.page + 1 : '—'}</span>
                  </>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

function findByTitleLast(tree: readonly T.Draft[], title: string): T.Draft | null {
  let found: T.Draft | null = null;
  const walk = (list: readonly T.Draft[]): void => {
    for (const d of list) {
      if (d.title === title) found = d;
      walk(d.children);
    }
  };
  walk(tree);
  return found;
}
