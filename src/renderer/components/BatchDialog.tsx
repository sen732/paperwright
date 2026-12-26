import { useRef, useState } from 'react';
import { STEP_KINDS, newStep, stepProblem, type BatchFile, type BatchProgress, type BatchResult, type BatesBatchParams, type BatesIndexRow, type BatchStep, type StepKind } from '../../engine/edit';
import { MAX_SAVED_WORKFLOWS, MAX_STEPS, type SavedWorkflow } from '../../shared/preferences';
import { Dialog } from './Dialog';

export type BatchChoice = { workflow: 'bates'; params: BatesBatchParams } | { workflow: 'steps'; steps: BatchStep[] };

type Workflow = 'bates' | 'steps' | StepKind;

/** Files and what to do with them, waiting for their turn or done. */
interface QueueJob {
  id: number;
  label: string;
  files: BatchFile[];
  choice: BatchChoice;
  state: 'waiting' | 'working' | 'finished';
  run: BatchRun | null;
  error: string | null;
}

const count = (n: number, what: string): string => `${n} ${what}${n === 1 ? '' : 's'}`;
const tally = (results: BatchResult[]): string =>
  `${results.filter((r) => r.outcome === 'done').length} of ${count(results.length, 'file')} done` + (['failed', 'cancelled', 'skipped'] as const).map((o) => [results.filter((r) => r.outcome === o).length, o] as const).filter(([n]) => n > 0).map(([n, o]) => `, ${n} ${o}`).join('');

/** The boxes a step needs: its words, what replaces them, and how they are compared. */
function StepFields(props: { step: BatchStep; label: string; set(next: Partial<BatchStep>): void }) {
  const { step, set, label } = props;
  const compare = (
    <>
      <label><input type="checkbox" checked={step.matchCase} onChange={(e) => set({ matchCase: e.target.checked })} /> Match case</label>{' '}
      <label><input type="checkbox" checked={step.wholeWord} onChange={(e) => set({ wholeWord: e.target.checked })} /> Whole words</label>
    </>
  );
  if (step.kind === 'redact-text')
    return (
      <div>
        <textarea aria-label={`${label}: words to redact`} rows={3} style={{ width: '100%' }} placeholder="One word or phrase on each line" value={step.text} onChange={(e) => set({ text: e.target.value })} />
        {compare}
        <div className="pw-hint">Words inside pictures and scans are not found. Names in the file details stay unless a step removes hidden data. Look through the results before you share them.</div>
      </div>
    );
  if (step.kind === 'replace-text')
    return (
      <div>
        <input aria-label={`${label}: text to find`} placeholder="Find" value={step.text} onChange={(e) => set({ text: e.target.value })} />{' '}
        <input aria-label={`${label}: replace with`} placeholder="Replace with" value={step.replacement} onChange={(e) => set({ replacement: e.target.value })} /> {compare}
      </div>
    );
  if (step.kind === 'remove-watermarks')
    return <input aria-label={`${label}: words in the watermark`} style={{ width: '100%' }} placeholder="Words in the watermark (leave empty to remove only what is certainly a watermark)" value={step.text} onChange={(e) => set({ text: e.target.value })} />;
  if (step.kind === 'add-watermark') return <input aria-label={`${label}: watermark text`} style={{ width: '100%' }} placeholder="Watermark text, for example DRAFT" value={step.text} onChange={(e) => set({ text: e.target.value })} />;
  return null;
}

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
  const [workflow, setWorkflow] = useState<Workflow>('bates');
  const [steps, setSteps] = useState<BatchStep[]>([]);
  const [queue, setQueue] = useState<QueueJob[]>([]);
  const nextJob = useRef(1);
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
  const problem = workflow === 'bates' ? batesError() : steps.length === 0 ? 'Add at least one step.' : (steps.map(stepProblem).find((p) => p !== null) ?? null);
  const choose = (w: Workflow): void => {
    if (w === 'steps') setSteps((cur) => (workflow === 'bates' ? [] : cur));
    else if (w !== 'bates') setSteps([newStep(w)]);
    setWorkflow(w);
  };
  const setStep = (i: number, next: Partial<BatchStep>): void => setSteps((cur) => cur.map((s, j) => (j === i ? { ...s, ...next } : s)));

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

  const currentChoice = (): BatchChoice =>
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
        : { workflow: 'steps', steps };

  const start_ = async (): Promise<void> => {
    const ac = new AbortController();
    abort.current = ac;
    setBusy(true);
    setRun(null);
    setNotes([]);
    try {
      setRun(await props.run(files, currentChoice(), ac.signal, setProgress));
    } catch (e) {
      setNotes([e instanceof Error ? e.message : 'The batch could not run.']);
    } finally {
      setBusy(false);
      setProgress(null);
      abort.current = null;
    }
  };

  const label = (): string => (workflow === 'bates' ? 'Bates numbering' : steps.map((s) => STEP_KINDS[s.kind].label).join(', then '));
  const enqueue = (): void => {
    setQueue((cur) => [...cur, { id: nextJob.current++, label: label(), files, choice: currentChoice(), state: 'waiting', run: null, error: null }]);
    setFiles([]);
    setRun(null);
    setNotes([]);
  };
  const runQueue = async (): Promise<void> => {
    const ac = new AbortController();
    abort.current = ac;
    setBusy(true);
    setNotes([]);
    const change = (id: number, next: Partial<QueueJob>): void => setQueue((cur) => cur.map((j) => (j.id === id ? { ...j, ...next } : j)));
    for (const job of queue.filter((j) => j.state === 'waiting')) {
      if (ac.signal.aborted) break;
      change(job.id, { state: 'working' });
      try {
        change(job.id, { state: 'finished', run: await props.run(job.files, job.choice, ac.signal, setProgress) });
      } catch (e) {
        change(job.id, { state: 'finished', error: e instanceof Error ? e.message : 'The batch could not run.' });
      }
    }
    setBusy(false);
    setProgress(null);
    abort.current = null;
  };

  const known = (id: string): boolean => id === 'bates' || id === 'steps' || Object.hasOwn(STEP_KINDS, id);
  const snapshot = (name: string): SavedWorkflow => ({ ...(workflow === 'bates' ? {} : { steps }), name, workflow, prefix, suffix, digits, start, mode, from, to });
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
    const plan = w.steps ?? (w.workflow === 'bates' ? [] : [{ ...newStep('sanitize'), kind: w.workflow }]);
    if (!known(w.workflow) || !plan.every((p) => Object.hasOwn(STEP_KINDS, p.kind))) return setNotes([`“${w.name}” uses a workflow this version of Paperwright does not have, so it cannot be run.`]);
    setWorkflow(w.workflow as Workflow);
    setSteps(plan as BatchStep[]);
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
  const queued = queue.flatMap((j) => (j.run ? j.run.results.filter((r) => r.outcome === 'done') : []));
  const waiting = queue.filter((j) => j.state === 'waiting').length;
  const saveRuns = async (runs: BatchRun[]): Promise<void> => {
    setBusy(true);
    try {
      // two jobs may have made a result of the same name: each keeps its own file, and the index names the right one
      const taken = new Set<string>();
      const items: Array<{ name: string; bytes: Uint8Array }> = [];
      const index: BatesIndexRow[] = [];
      for (const one of runs) {
        const names = new Map<string, string>();
        for (const r of one.results) {
          if (r.outcome !== 'done') continue;
          let name = r.outputName;
          for (let k = 2; taken.has(name.toLowerCase()); k++) name = r.outputName.replace(/(\.pdf)?$/i, ` (${k}).pdf`);
          taken.add(name.toLowerCase());
          names.set(r.outputName, name);
          items.push({ name, bytes: r.bytes as Uint8Array });
        }
        if (one.csv) index.push(...one.index.map((row) => ({ ...row, output: names.get(row.output) ?? row.output })));
      }
      setNotes(await props.save(items, index.length > 0 ? index : null));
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
              <button type="button" data-testid="batch-enqueue" title="Keeps these files and settings, to run after others" disabled={busy || files.length === 0 || problem !== null} onClick={enqueue}>
                Add to queue
              </button>
              <button type="button" data-testid="batch-save" disabled={busy || done.length === 0} onClick={() => void (run && saveRuns([run]))}>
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
                    {r ? (r.outcome === 'done' ? `Done${r.bates ? ` — ${r.bates.first} to ${r.bates.last}` : ''}${r.messages.length > 0 && !r.bates ? `: ${r.messages.join(' ')}` : ''}` : `${r.outcome[0]?.toUpperCase()}${r.outcome.slice(1)}: ${r.reason ?? ''}`) : ''}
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
          <select data-testid="batch-workflow" value={workflow} disabled={busy} onChange={(e) => choose(e.target.value as Workflow)}>
            <option value="bates">Bates numbering</option>
            {(Object.keys(STEP_KINDS) as StepKind[]).map((k) => (
              <option key={k} value={k}>
                {STEP_KINDS[k].label}
              </option>
            ))}
            <option value="steps">Several steps…</option>
          </select>
        </label>
        {workflow !== 'bates' && workflow !== 'steps' && steps[0] && (
          <fieldset disabled={busy} style={{ border: 0, padding: 0, margin: 0 }}>
            <StepFields step={steps[0]} label="Workflow" set={(next) => setStep(0, next)} />
          </fieldset>
        )}
        {workflow === 'steps' && (
          <fieldset disabled={busy} data-testid="batch-steps">
            <legend>Steps, in order</legend>
            <ol style={{ margin: 0, paddingLeft: 20, display: 'grid', gap: 6 }}>
              {steps.map((s, i) => (
                <li key={i} data-testid="batch-step">
                  {STEP_KINDS[s.kind].label}{' '}
                  <button type="button" aria-label={`Move step ${i + 1} up`} disabled={i === 0} onClick={() => setSteps((cur) => cur.map((x, j) => (j === i - 1 ? (cur[i] as BatchStep) : j === i ? (cur[i - 1] as BatchStep) : x)))}>↑</button>
                  <button type="button" aria-label={`Remove step ${i + 1}`} onClick={() => setSteps((cur) => cur.filter((_, j) => j !== i))}>✕</button>
                  <StepFields step={s} label={`Step ${i + 1}`} set={(next) => setStep(i, next)} />
                </li>
              ))}
            </ol>
            <select aria-label="Add a step" data-testid="batch-add-step" value="" disabled={steps.length >= MAX_STEPS} onChange={(e) => setSteps((cur) => [...cur, newStep(e.target.value as StepKind)])}>
              <option value="">Add a step…</option>
              {(Object.keys(STEP_KINDS) as StepKind[]).map((k) => (
                <option key={k} value={k}>{STEP_KINDS[k].label}</option>
              ))}
            </select>
          </fieldset>
        )}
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
        {queue.length > 0 && (
          <fieldset data-testid="batch-queue">
            <legend>Queue</legend>
            <ol style={{ margin: 0, paddingLeft: 20 }}>
              {queue.map((j) => (
                <li key={j.id} data-testid="batch-job">
                  {j.label}: {count(j.files.length, 'file')}. {j.state === 'waiting' ? 'Waiting' : j.state === 'working' ? 'Working…' : (j.error ?? (j.run ? `Finished: ${tally(j.run.results)}` : ''))}{' '}
                  <button type="button" aria-label={`Remove job ${j.id} from the queue`} disabled={busy} onClick={() => setQueue((cur) => cur.filter((x) => x.id !== j.id))}>✕</button>
                  {j.run?.results.filter((r) => r.outcome !== 'done').map((r) => <div key={r.index} className="pw-hint">{r.name}: {r.reason}</div>)}
                </li>
              ))}
            </ol>
            <button type="button" data-testid="batch-run-queue" disabled={busy || waiting === 0} onClick={() => void runQueue()}>Run the queue ({waiting} waiting)</button>{' '}
            <button type="button" data-testid="batch-save-queue" disabled={busy || queued.length === 0} onClick={() => void saveRuns(queue.flatMap((j) => (j.run ? [j.run] : [])))}>Save {count(queued.length, 'result')} of the queue to a folder…</button>
          </fieldset>
        )}
        {problem && files.length > 0 && <div role="alert" data-testid="batch-problem">{problem}</div>}
        {progress && (
          <div data-testid="batch-progress" aria-live="polite">
            {progress.current ? `Working on ${progress.current} (${progress.done + 1} of ${progress.total})…` : 'Finishing…'}
          </div>
        )}
        {run && (
          <div data-testid="batch-summary" aria-live="polite">
            {tally(run.results)}. Your original files were not changed.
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
