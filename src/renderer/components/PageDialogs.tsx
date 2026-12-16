import { useMemo, useState } from 'react';
import { everyNPages, parsePageRanges } from '../../engine/edit';
import type { OpenDocument } from '../state/document-store';
import type { MergeInput } from '../state/document-controller';
import { Dialog } from './Dialog';

function formatRanges(pages: readonly number[]): string {
  const sorted = [...pages].sort((a, b) => a - b);
  const out: string[] = [];
  for (let i = 0; i < sorted.length; ) {
    let j = i;
    while (j + 1 < sorted.length && (sorted[j + 1] as number) === (sorted[j] as number) + 1) j++;
    out.push(i === j ? String(sorted[i]) : `${sorted[i]}-${sorted[j]}`);
    i = j + 1;
  }
  return out.join(', ');
}

export function ExtractDialog(props: {
  pageCount: number;
  initial: number[];
  onConfirm(pages: number[]): void;
  onCancel(): void;
}) {
  const [text, setText] = useState(formatRanges(props.initial));
  const parsed = useMemo(() => {
    try {
      const zero = parsePageRanges(text, props.pageCount);
      return { pages: Array.from(new Set(zero)).sort((a, b) => a - b), error: null as string | null };
    } catch (error) {
      return { pages: [] as number[], error: error instanceof Error ? error.message : 'Invalid pages' };
    }
  }, [text, props.pageCount]);
  return (
    <Dialog
      title="Extract pages"
      testId="extract-dialog"
      onCancel={props.onCancel}
      actions={
        <>
          <button type="button" onClick={props.onCancel}>Cancel</button>
          <button type="button" disabled={parsed.error !== null} onClick={() => props.onConfirm(parsed.pages)} data-autofocus>
            Extract
          </button>
        </>
      }
    >
      <label>
        Pages to extract (of {props.pageCount})
        <input aria-label="Pages to extract" value={text} onChange={(e) => setText(e.target.value)} />
      </label>
      <p className={parsed.error ? 'pw-error' : 'pw-hint'}>
        {parsed.error ?? `${parsed.pages.length} page${parsed.pages.length === 1 ? '' : 's'} will be saved as a new PDF. The original is not changed.`}
      </p>
    </Dialog>
  );
}

export function SplitDialog(props: { pageCount: number; onConfirm(groups: number[][]): void; onCancel(): void }) {
  const [mode, setMode] = useState<'every' | 'ranges'>('every');
  const [size, setSize] = useState('1');
  const [ranges, setRanges] = useState('');
  const result = useMemo(() => {
    try {
      if (mode === 'every') return { groups: everyNPages(props.pageCount, Number(size)), error: null as string | null };
      const groups = ranges
        .split(';')
        .map((r) => r.trim())
        .filter((r) => r.length > 0)
        .map((r) => parsePageRanges(r, props.pageCount));
      if (groups.length === 0) return { groups: [], error: 'Enter at least one range, separated by semicolons.' };
      return { groups, error: null };
    } catch (error) {
      return { groups: [] as number[][], error: error instanceof Error ? error.message : 'Invalid input' };
    }
  }, [mode, size, ranges, props.pageCount]);
  return (
    <Dialog
      title="Split PDF"
      testId="split-dialog"
      onCancel={props.onCancel}
      actions={
        <>
          <button type="button" onClick={props.onCancel}>Cancel</button>
          <button type="button" disabled={result.error !== null || result.groups.length === 0} onClick={() => props.onConfirm(result.groups)} data-autofocus>
            Split
          </button>
        </>
      }
    >
      <label>
        <input type="radio" name="split-mode" checked={mode === 'every'} onChange={() => setMode('every')} /> Every
        <input aria-label="Pages per file" className="pw-small-input" value={size} onChange={(e) => setSize(e.target.value)} disabled={mode !== 'every'} /> pages
      </label>
      <label>
        <input type="radio" name="split-mode" checked={mode === 'ranges'} onChange={() => setMode('ranges')} /> Custom ranges (one file per range, separated by “;”)
        <input aria-label="Custom ranges" placeholder="1-3; 4-6; 7" value={ranges} onChange={(e) => setRanges(e.target.value)} disabled={mode !== 'ranges'} />
      </label>
      <p className={result.error ? 'pw-error' : 'pw-hint'}>
        {result.error ?? `${result.groups.length} file${result.groups.length === 1 ? '' : 's'} will be created in a folder you choose. Existing files are never overwritten.`}
      </p>
    </Dialog>
  );
}

export interface MergeEntry extends MergeInput {
  key: string;
}

export function MergeDialog(props: {
  openDocuments: readonly OpenDocument[];
  onPick(): Promise<MergeInput | null>;
  onConfirm(inputs: MergeInput[]): void;
  onCancel(): void;
}) {
  const [entries, setEntries] = useState<MergeEntry[]>(() =>
    props.openDocuments.flatMap((d) => (d.edit ? [{ key: `open-${d.id}`, name: d.name, bytes: d.edit.bytes, docId: d.id }] : [])),
  );
  const [counter, setCounter] = useState(0);
  const move = (i: number, d: -1 | 1): void =>
    setEntries((list) => {
      const next = [...list];
      const j = i + d;
      if (j < 0 || j >= next.length) return list;
      [next[i], next[j]] = [next[j] as MergeEntry, next[i] as MergeEntry];
      return next;
    });
  return (
    <Dialog
      title="Merge PDFs"
      testId="merge-dialog"
      onCancel={props.onCancel}
      actions={
        <>
          <button type="button" onClick={props.onCancel}>Cancel</button>
          <button type="button" disabled={entries.length < 2} onClick={() => props.onConfirm(entries.map(({ name, bytes, docId, origin }) => ({ name, bytes, ...(docId ? { docId } : {}), ...(origin ? { origin } : {}) })))} data-autofocus>
            Merge
          </button>
        </>
      }
    >
      <ol className="pw-merge-list" aria-label="Documents to merge, in order">
        {entries.map((e, i) => (
          <li key={e.key}>
            <span className="pw-merge-name">{e.name}</span>
            <button type="button" aria-label={`Move ${e.name} up`} disabled={i === 0} onClick={() => move(i, -1)}>↑</button>
            <button type="button" aria-label={`Move ${e.name} down`} disabled={i === entries.length - 1} onClick={() => move(i, 1)}>↓</button>
            <button type="button" aria-label={`Remove ${e.name}`} onClick={() => setEntries((l) => l.filter((x) => x.key !== e.key))}>×</button>
          </li>
        ))}
      </ol>
      <button
        type="button"
        onClick={async () => {
          const picked = await props.onPick();
          if (picked) {
            setCounter((c) => c + 1);
            setEntries((l) => [...l, { key: `file-${counter}`, ...picked }]);
          }
        }}
      >
        Add file…
      </button>
      <p className="pw-hint">The merged document is saved as a new file. Bookmarks of the first document are kept; bookmarks of the others are not carried over.</p>
    </Dialog>
  );
}

export function ConfirmCloseDialog(props: { name: string; onSave(): void; onDiscard(): void; onCancel(): void }) {
  return (
    <Dialog
      title="Unsaved changes"
      testId="close-dialog"
      onCancel={props.onCancel}
      actions={
        <>
          <button type="button" onClick={props.onCancel}>Cancel</button>
          <button type="button" onClick={props.onDiscard}>Don’t save</button>
          <button type="button" onClick={props.onSave} data-autofocus>Save</button>
        </>
      }
    >
      <p>“{props.name}” has changes that have not been saved. If you close it now they will be lost.</p>
    </Dialog>
  );
}

export function ConflictDialog(props: { name: string; onOverwrite(): void; onSaveAs(): void; onCancel(): void }) {
  return (
    <Dialog
      title="File changed or moved"
      testId="conflict-dialog"
      onCancel={props.onCancel}
      actions={
        <>
          <button type="button" onClick={props.onCancel} data-autofocus>Cancel</button>
          <button type="button" onClick={props.onSaveAs}>Save As…</button>
          <button type="button" onClick={props.onOverwrite}>Overwrite</button>
        </>
      }
    >
      <p>“{props.name}” was changed, moved, renamed or deleted by another program after you opened it. Overwrite replaces the newer version with yours, or creates the file again at its old place if it is gone. Save As lets you keep both, or choose a new place.</p>
    </Dialog>
  );
}
