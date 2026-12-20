import { useRef, useState } from 'react';
import { SIMPLE_WORKFLOWS, type BatchFile, type BatchProgress, type BatchResult, type BatesBatchParams, type BatesIndexRow, type SimpleWorkflow } from '../../engine/edit';
import { MAX_SAVED_WORKFLOWS, type SavedWorkflow } from '../../shared/preferences';
import { Dialog } from './Dialog';

export type BatchChoice = { workflow: 'bates'; params: BatesBatchParams } | { workflow: SimpleWorkflow };

export interface BatchRun {
  results: BatchResult[];
  index: BatesIndexRow[];
  csv: string | null;
}

const size = (n: number): string => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

/**
 * Applies one workflow to many PDFs. Files come from the open dialog and stay in memory; the originals are never changed — results are
 * saved as new files in a folder the reader chooses, never over existing files. A file that fails is reported and the rest go on.
 */
export function BatchDialog(props: {
  pick(): Promise<{ files: BatchFile[]; problems: string[] }>;
  run(files: BatchFile[], choice: BatchChoice, signal: AbortSignal, onProgress: (p: BatchProgress) => void): Promise<BatchRun>;
  /** Saves the results; `index` (Bates) is written next to them naming each result as it was really saved. */
  save(items: Array<{ name: string; bytes: Uint8Array }>, index: BatesIndexRow[] | null): Promise<string[]>;
  /** Workflows saved by name, and the way to store a new list of them. */
  saved: SavedWorkflow[];
  onChangeSaved(list: SavedWorkflow[]): Promise<void>;
  onClose(): void;
}) {
  const [files, setFiles] = useState<BatchFile[]>([]);
  const [workflow, setWorkflow] = useState<'bates' | SimpleWorkflow>('bates');
  const [prefix, setPrefix] = useState('DOC-');
  const [suffix, setSuffix] = useState('');
  const [digits, setDigits] = useState('6');
  const [start, setStart] = useState('1');
  const [mode, setMode] = useState<'continuous' | 'restart'>('continuous');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<BatchProgress | null>(null);
  const [run, setRun] = useState<BatchRun | null>(null);
  const [notes, setNotes] = useState<string[]>([]);
  const abort = useRef<AbortController | null>(null);
  const [workflowName, setWorkflowName] = useState('');
  const [chosenSaved, setChosenSaved] = useState('');

  const num = (t: string): number | undefined => (t.trim() === '' ? undefined : Number(t));
  const batesError = (): string | null => {
    const d = Number(digits);
    const s = Number(start);
    if (!Number.isInteger(d) || d < 1 || d > 12) return 'The number length must be 1 to 12 digits.';
    if (!Number.isInteger(s) || s < 0) return 'The first number must be a whole number, 0 or more.';
    for (const [label, t] of [['From', from], ['To', to]] as const) if (t.trim() !== '' && (!Number.isInteger(Number(t)) || Number(t) < 1)) return `${label} must be a page number.`;
    if (from.trim() !== '' && to.trim() !== '' && Number(from) > Number(to)) return 'The first page of the range is after the last.';
    return null;
  };
  const problem = workflow === 'bates' ? batesError() : null;

  const add = async (): Promise<void> => {
    setBusy(true);
    try {
      const got = await props.pick();
      setNotes(got.problems);
      setFiles((cur) => {
        const seen = new Set(cur.map((f) => f.name));
        return [...cur, ...got.files.filter((f) => !seen.has(f.name))];
      });
      setRun(null);
    } catch (e) {
      setNotes([e instanceof Error ? e.message : 'The files could not be added.']);
    } finally {
      setBusy(false);
    }
  };
  const move = (i: number, d: number): void =>
    setFiles((cur) => {
      const j = i + d;
      if (j < 0 || j >= cur.length) return cur;
      const next = cur.slice();
      [next[i], next[j]] = [next[j] as BatchFile, next[i] as BatchFile];
      return next;
    });

  const start_ = async (): Promise<void> => {
    const ac = new AbortController();
    abort.current = ac;
    setBusy(true);
    setRun(null);
    setNotes([]);
    const choice: BatchChoice =
      workflow === 'bates'
        ? {
            workflow: 'bates',
            params: {
              prefix,
              suffix,
              digits: Number(digits),
              start: Number(start),
              mode,
              from: num(from),
              to: num(to),
              stamp: { font: 'Helvetica', bold: false, italic: false, size: 10, color: { r: 0, g: 0, b: 0 }, opacity: 1, anchor: 'bottom-right', marginX: 36, marginY: 24 },
              nameSuffix: '_bates',
            },
          }
        : { workflow };
    try {
      setRun(await props.run(files, choice, ac.signal, setProgress));
    } catch (e) {
      setNotes([e instanceof Error ? e.message : 'The batch could not run.']);
    } finally {
      setBusy(false);
      setProgress(null);
      abort.current = null;
    }
  };

  const known = (id: string): boolean => id === 'bates' || id in SIMPLE_WORKFLOWS;
  const snapshot = (name: string): SavedWorkflow => ({ name, workflow, prefix, suffix, digits, start, mode, from, to });
  const saveCurrent = async (): Promise<void> => {
    const name = workflowName.trim();
    if (name === '' || problem !== null) return;
    const others = props.saved.filter((w) => w.name.toLowerCase() !== name.toLowerCase());
    if (others.length >= MAX_SAVED_WORKFLOWS) return setNotes([`At most ${MAX_SAVED_WORKFLOWS} workflows can be saved. Delete one first.`]);
    try {
      await props.onChangeSaved([...others, snapshot(name)]);
      setChosenSaved(name);
      setNotes([`Saved the workflow “${name}”.`]);
    } catch (e) {
      setNotes([e instanceof Error ? e.message : 'The workflow could not be saved.']);
    }
  };
  const useSaved = (name: string): void => {
    setChosenSaved(name);
    const w = props.saved.find((s) => s.name === name);
    if (!w) return;
    if (!known(w.workflow)) return setNotes([`“${w.name}” uses a workflow this version of Paperwright does not have, so it cannot be run.`]);
    setWorkflow(w.workflow as 'bates' | SimpleWorkflow);
    setPrefix(w.prefix);
    setSuffix(w.suffix);
    setDigits(w.digits);
    setStart(w.start);
    setMode(w.mode);
    setFrom(w.from);
    setTo(w.to);
    setWorkflowName(w.name);
    setRun(null);
    setNotes([]);
  };
  const deleteSaved = async (): Promise<void> => {
    if (chosenSaved === '') return;
    try {
      await props.onChangeSaved(props.saved.filter((w) => w.name !== chosenSaved));
      setNotes([`Deleted the workflow “${chosenSaved}”.`]);
      setChosenSaved('');
    } catch (e) {
      setNotes([e instanceof Error ? e.message : 'The workflow could not be deleted.']);
    }
  };

  const done = run?.results.filter((r) => r.outcome === 'done') ?? [];
  const save = async (): Promise<void> => {
    if (!run) return;
    setBusy(true);
    try {
      const items = done.map((r) => ({ name: r.outputName, bytes: r.bytes as Uint8Array }));
      setNotes(await props.save(items, run.csv ? run.index : null));
    } catch (e) {
      setNotes([e instanceof Error ? e.message : 'The files could not be saved.']);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      title="Batch"
      testId="batch-dialog"
      onCancel={() => (busy && abort.current ? abort.current.abort() : props.onClose())}
      actions={
        <>
          {busy && abort.current ? (
            <button type="button" data-testid="batch-cancel" onClick={() => abort.current?.abort()}>
              Cancel batch
            </button>
          ) : (
            <>
              <button type="button" data-testid="batch-run" disabled={busy || files.length === 0 || problem !== null} onClick={() => void start_()}>
                Run on {files.length} file{files.length === 1 ? '' : 's'}
              </button>
              <button type="button" data-testid="batch-save" disabled={busy || done.length === 0} onClick={() => void save()}>
                Save {done.length} result{done.length === 1 ? '' : 's'} to a folder…
              </button>
              <button type="button" data-testid="batch-close" onClick={props.onClose}>
                Close
              </button>
            </>
          )}
        </>
      }
    >
      <div style={{ display: 'grid', gap: 8, minWidth: 560 }}>
        <div>
          <button type="button" data-testid="batch-add" disabled={busy} onClick={() => void add()}>
            Add PDFs…
          </button>{' '}
          <button type="button" data-testid="batch-clear" disabled={busy || files.length === 0} onClick={() => { setFiles([]); setRun(null); }}>
            Clear list
          </button>
        </div>
        <table data-testid="batch-files" style={{ width: '100%', fontSize: 13 }}>
          <tbody>
            {files.length === 0 && (
              <tr>
                <td data-testid="batch-empty">No files yet. Add the PDFs in the order they should be processed.</td>
              </tr>
            )}
            {files.map((f, i) => {
              const r = run?.results[i];
              return (
                <tr key={f.name} data-testid="batch-file">
                  <td>{i + 1}</td>
                  <td>{f.name}</td>
                  <td>{size(f.bytes.length)}</td>
                  <td data-testid="batch-outcome">
                    {r ? (r.outcome === 'done' ? `Done${r.bates ? ` — ${r.bates.first} to ${r.bates.last}` : ''}` : `${r.outcome[0]?.toUpperCase()}${r.outcome.slice(1)}: ${r.reason ?? ''}`) : ''}
                  </td>
                  <td>
                    <button type="button" aria-label={`Move ${f.name} up`} disabled={busy || i === 0} onClick={() => move(i, -1)}>↑</button>
                    <button type="button" aria-label={`Move ${f.name} down`} disabled={busy || i === files.length - 1} onClick={() => move(i, 1)}>↓</button>
                    <button type="button" aria-label={`Remove ${f.name}`} disabled={busy} onClick={() => { setFiles((c) => c.filter((_, j) => j !== i)); setRun(null); }}>✕</button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        <label>
          Workflow{' '}
          <select data-testid="batch-workflow" value={workflow} disabled={busy} onChange={(e) => setWorkflow(e.target.value as 'bates' | SimpleWorkflow)}>
            <option value="bates">Bates numbering</option>
            {(Object.keys(SIMPLE_WORKFLOWS) as SimpleWorkflow[]).map((k) => (
              <option key={k} value={k}>
                {SIMPLE_WORKFLOWS[k].label}
              </option>
            ))}
          </select>
        </label>
        {workflow === 'bates' && (
          <fieldset disabled={busy} style={{ display: 'grid', gridTemplateColumns: 'repeat(4, auto)', gap: 6, alignItems: 'center' }}>
            <label>Prefix <input data-testid="batch-prefix" value={prefix} onChange={(e) => setPrefix(e.target.value)} size={10} /></label>
            <label>Suffix <input data-testid="batch-suffix" value={suffix} onChange={(e) => setSuffix(e.target.value)} size={10} /></label>
            <label>Digits <input data-testid="batch-digits" value={digits} onChange={(e) => setDigits(e.target.value)} size={3} /></label>
            <label>First number <input data-testid="batch-start" value={start} onChange={(e) => setStart(e.target.value)} size={8} /></label>
            <label>From page <input data-testid="batch-from" value={from} placeholder="1" onChange={(e) => setFrom(e.target.value)} size={4} /></label>
            <label>To page <input data-testid="batch-to" value={to} placeholder="last" onChange={(e) => setTo(e.target.value)} size={4} /></label>
            <label style={{ gridColumn: 'span 2' }}>
              <select data-testid="batch-mode" value={mode} onChange={(e) => setMode(e.target.value as 'continuous' | 'restart')}>
                <option value="continuous">Continue the numbers from file to file</option>
                <option value="restart">Start again in every file</option>
              </select>
            </label>
          </fieldset>
        )}
        <fieldset disabled={busy} data-testid="batch-saved" style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
          <legend>Saved workflows</legend>
          <select aria-label="Saved workflows" data-testid="batch-saved-list" value={chosenSaved} onChange={(e) => useSaved(e.target.value)}>
            <option value="">{props.saved.length === 0 ? 'None saved yet' : 'Choose a saved workflow…'}</option>
            {props.saved.map((w) => (
              <option key={w.name} value={w.name}>{w.name}</option>
            ))}
          </select>
          <button type="button" data-testid="batch-saved-delete" disabled={chosenSaved === ''} onClick={() => void deleteSaved()}>Delete</button>
          <input aria-label="Name for this workflow" data-testid="batch-saved-name" value={workflowName} placeholder="Name" maxLength={60} onChange={(e) => setWorkflowName(e.target.value)} />
          <button type="button" data-testid="batch-saved-save" disabled={workflowName.trim() === '' || problem !== null} onClick={() => void saveCurrent()}>Save current settings</button>
        </fieldset>
        {problem && <div role="alert" data-testid="batch-problem">{problem}</div>}
        {progress && (
          <div data-testid="batch-progress" aria-live="polite">
            {progress.current ? `Working on ${progress.current} (${progress.done + 1} of ${progress.total})…` : 'Finishing…'}
          </div>
        )}
        {run && (
          <div data-testid="batch-summary" aria-live="polite">
            {done.length} of {run.results.length} file{run.results.length === 1 ? '' : 's'} done
            {run.results.some((r) => r.outcome === 'failed') && `, ${run.results.filter((r) => r.outcome === 'failed').length} failed`}
            {run.results.some((r) => r.outcome === 'cancelled') && `, ${run.results.filter((r) => r.outcome === 'cancelled').length} cancelled`}
            {run.results.some((r) => r.outcome === 'skipped') && `, ${run.results.filter((r) => r.outcome === 'skipped').length} skipped`}. Your original files were not changed.
            {run.csv && ' A production index (bates-index.csv) is saved with the results; every numbered page was read back and checked.'}
          </div>
        )}
        <div data-testid="batch-notes" aria-live="polite">
          {notes.map((n) => (
            <div key={n}>{n}</div>
          ))}
        </div>
      </div>
    </Dialog>
  );
}
