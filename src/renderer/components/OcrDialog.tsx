import { useEffect, useRef, useState } from 'react';
import { parsePageRanges } from '../../engine/edit/operations';
import type { OcrRunOptions, OcrRunResult, PageReport } from '../ocr/run-ocr';
import { DEFAULT_RUN } from '../ocr/run-ocr';
import type { OcrStatus } from '../../shared/ipc';
import { Dialog } from './Dialog';
import { OcrPreview } from './OcrPreview';

export interface BatchOcrFile {
  name: string;
  bytes: Uint8Array;
}
export interface BatchOcrOutcome {
  name: string;
  /** The searchable copy; null when nothing was added or the file failed. */
  bytes: Uint8Array | null;
  summary: string;
}

const STATUS_TEXT: Record<PageReport['status'], string> = {
  recognized: 'Text added',
  'skipped-has-text': 'Already has text',
  blank: 'Blank',
  unreliable: 'Not reliable — no text added',
  failed: 'Failed',
  'no-words': 'No words found',
};
export const reportText = (r: PageReport): string => `Page ${r.page + 1}: ${STATUS_TEXT[r.status]}${r.status === 'recognized' ? ` — ${r.words} words, ${Math.round(r.meanConfidence)}% confidence${r.detail ? `, ${r.detail}` : ''}` : r.detail ? ` — ${r.detail}` : ''}`;

/**
 * Makes scanned pages searchable. Pages are read by a recognition engine on this computer (nothing is sent anywhere); the words are
 * added as invisible text exactly over the picture, so the page looks the same. Pages that already have text are skipped unless
 * asked for, pages that are blank or unreadable get no text, and the whole run is one step that Undo takes back.
 */
export function OcrDialog(props: {
  status(): Promise<OcrStatus>;
  pageCount: number;
  currentPage: number;
  /** Why text cannot be added here (a protected file), or null. */
  blocked: string | null;
  hasTags: boolean;
  recognize(options: OcrRunOptions, signal: AbortSignal, onProgress: (done: number, total: number) => void): Promise<OcrRunResult>;
  apply(result: OcrRunResult): Promise<boolean>;
  /** A picture of a page (0-based), with its size in points. */
  picture(page: number): Promise<{ url: string; width: number; height: number }>;
  removeLayer(pages: number[]): Promise<boolean>;
  batchPick(): Promise<{ files: BatchOcrFile[]; problems: string[] }>;
  batchRun(files: BatchOcrFile[], options: OcrRunOptions, signal: AbortSignal, onProgress: (file: number, total: number, name: string) => void): Promise<BatchOcrOutcome[]>;
  batchSave(items: Array<{ name: string; bytes: Uint8Array }>): Promise<string[]>;
  onClose(): void;
}) {
  const [engine, setEngine] = useState<OcrStatus | null>(null);
  const [langs, setLangs] = useState<string[]>(['eng']);
  const [scope, setScope] = useState<'all' | 'current' | 'range'>('all');
  const [range, setRange] = useState('');
  const [dpi, setDpi] = useState('300');
  const [minConf, setMinConf] = useState('40');
  const [includeText, setIncludeText] = useState(false);
  const [pre, setPre] = useState({ contrast: true, background: true, deskew: true, clearEdges: true, denoise: false, despeckle: false });
  const [orient, setOrient] = useState(true);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState('');
  const [reports, setReports] = useState<PageReport[]>([]);
  const [message, setMessage] = useState('');
  const [files, setFiles] = useState<BatchOcrFile[]>([]);
  const [outcomes, setOutcomes] = useState<BatchOcrOutcome[]>([]);
  /** Look at the words before they go into the document, and the words being looked at. */
  const [check, setCheck] = useState(false);
  const [pending, setPending] = useState<OcrRunResult | null>(null);
  const abort = useRef<AbortController | null>(null);
  useEffect(() => {
    let live = true;
    props.status().then(
      (s) => {
        if (!live) return;
        setEngine(s);
        if (s.available && !s.languages.includes('eng')) setLangs([s.languages[0] as string]);
      },
      () => live && setEngine({ available: false, version: '', languages: [], orientation: false, message: 'The recognition engine could not be checked.' }),
    );
    return () => {
      live = false;
      abort.current?.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const problem = (): string | null => {
    if (langs.length < 1) return 'Choose at least one language.';
    if (langs.length > 6) return 'Choose at most six languages.';
    const d = Number(dpi);
    if (!Number.isInteger(d) || d < 100 || d > 600) return 'The resolution must be 100 to 600 dpi.';
    const c = Number(minConf);
    if (!Number.isFinite(c) || c < 0 || c > 100) return 'The confidence limit must be 0 to 100.';
    if (scope === 'range') {
      try {
        parsePageRanges(range, props.pageCount);
      } catch (e) {
        return e instanceof Error ? e.message : 'The page range is not valid.';
      }
    }
    return null;
  };
  const pages = (): number[] | undefined => (scope === 'all' ? undefined : scope === 'current' ? [props.currentPage - 1] : parsePageRanges(range, props.pageCount));
  const options = (): OcrRunOptions => ({ ...DEFAULT_RUN, languages: langs, dpi: Number(dpi), minWordConfidence: Number(minConf), includeTextPages: includeText, detectOrientation: orient && !!engine?.orientation, tryTurns: orient, preprocess: pre, pages: pages() });
  const err = problem();
  const toggleLang = (l: string): void => setLangs((cur) => (cur.includes(l) ? cur.filter((x) => x !== l) : [...cur, l]));
  const guard = async (task: () => Promise<void>): Promise<void> => {
    setBusy(true);
    setMessage('');
    abort.current = new AbortController();
    try {
      await task();
    } catch (e) {
      setMessage(e instanceof Error ? e.message : 'That did not work.');
    } finally {
      setBusy(false);
      setProgress('');
      abort.current = null;
    }
  };
  const runHere = (): Promise<void> =>
    guard(async () => {
      setReports([]);
      const result = await props.recognize(options(), (abort.current as AbortController).signal, (done, total) => setProgress(`Reading page ${Math.min(done + 1, total)} of ${total}…`));
      setReports(result.reports);
      if (result.payload.length === 0) {
        setMessage('No text was added. See the list for each page.');
        return;
      }
      if (check) setPending(result);
      else await add(result);
    });
  const add = async (result: OcrRunResult): Promise<void> => {
    // a word whose letters were all taken away is left out
    const payload = result.payload.map((p) => ({ ...p, words: p.words.filter((w) => w.text !== '') })).filter((p) => p.words.length > 0);
    setPending(null);
    if (payload.length === 0) return setMessage('No text was added: every word was left out.');
    const ok = await props.apply({ ...result, payload });
    setMessage(ok ? `Text added to ${payload.length} page${payload.length === 1 ? '' : 's'}. Undo takes it back.` : 'The text could not be added.');
  };
  const runBatch = (): Promise<void> =>
    guard(async () => {
      setOutcomes([]);
      const got = await props.batchRun(files, options(), (abort.current as AbortController).signal, (i, total, name) => setProgress(`File ${Math.min(i + 1, total)} of ${total}: ${name}`));
      setOutcomes(got);
    });

  const ready = engine?.available === true;
  if (pending)
    return (
      <Dialog
        title="Check the recognized words"
        testId="ocr-dialog"
        onCancel={() => setPending(null)}
        actions={
          <>
            <button type="button" disabled={busy} onClick={() => setPending(null)}>Discard</button>
            <button type="button" data-autofocus disabled={busy || pending.payload.length === 0} onClick={() => void guard(() => add(pending))}>Add the text</button>
          </>
        }
      >
        <OcrPreview result={pending} picture={props.picture} change={setPending} />
      </Dialog>
    );
  return (
    <Dialog
      title="Recognize text (OCR)"
      testId="ocr-dialog"
      onCancel={() => (busy ? abort.current?.abort() : props.onClose())}
      actions={
        <>
          {busy ? (
            <button type="button" onClick={() => abort.current?.abort()}>
              Stop
            </button>
          ) : (
            <button type="button" onClick={props.onClose}>
              Close
            </button>
          )}
          <button type="button" data-autofocus disabled={busy || !ready || err !== null || props.blocked !== null} onClick={() => void runHere()}>
            Recognize this document
          </button>
        </>
      }
    >
      <div className="pw-modal-body">
        <p style={{ margin: 0, color: 'var(--text-dim)' }}>Reads scanned pages on this computer and adds the words as invisible text, so the pages can be searched, selected and copied. Nothing is sent anywhere, and the pages look the same.</p>
        {engine === null && <p>Checking the recognition engine…</p>}
        {engine && !engine.available && (
          <p role="alert" data-testid="ocr-missing">
            {engine.message}
          </p>
        )}
        {props.blocked && (
          <p role="alert" data-testid="ocr-blocked">
            {props.blocked}
          </p>
        )}
        {props.hasTags && <p>This document has tags. The recognized text is marked as decoration and is not added to the tags, so screen readers will not read it.</p>}
        {ready && (
          <>
            <fieldset className="pw-fieldset" disabled={busy}>
              <legend>Languages (installed on this computer)</legend>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 12px' }}>
                {engine.languages.map((l) => (
                  <label key={l}>
                    <input type="checkbox" checked={langs.includes(l)} onChange={() => toggleLang(l)} aria-label={`Language ${l}`} /> {l}
                  </label>
                ))}
              </div>
            </fieldset>
            <fieldset className="pw-fieldset" disabled={busy}>
              <legend>Pages</legend>
              <label>
                <input type="radio" name="ocr-scope" checked={scope === 'all'} onChange={() => setScope('all')} /> All pages ({props.pageCount})
              </label>
              <label>
                <input type="radio" name="ocr-scope" checked={scope === 'current'} onChange={() => setScope('current')} /> This page ({props.currentPage})
              </label>
              <label>
                <input type="radio" name="ocr-scope" checked={scope === 'range'} onChange={() => setScope('range')} /> Pages <input type="text" aria-label="Page range" value={range} placeholder="1-3, 5" onChange={(e) => { setRange(e.target.value); setScope('range'); }} />
              </label>
              <label>
                <input type="checkbox" checked={includeText} onChange={(e) => setIncludeText(e.target.checked)} /> Also read pages that already have text
              </label>
              <label>
                <input type="checkbox" checked={check} onChange={(e) => setCheck(e.target.checked)} /> Let me check the words before they are added
              </label>
            </fieldset>
            <fieldset className="pw-fieldset" disabled={busy}>
              <legend>Quality</legend>
              <label>
                Resolution (dpi) <input type="text" aria-label="Resolution" value={dpi} onChange={(e) => setDpi(e.target.value)} />
              </label>
              <label>
                Lowest word confidence kept (%) <input type="text" aria-label="Confidence" value={minConf} onChange={(e) => setMinConf(e.target.value)} />
              </label>
              <label>
                <input type="checkbox" checked={orient} onChange={(e) => setOrient(e.target.checked)} /> Turn sideways and upside-down pages upright{engine.orientation ? '' : ' (orientation data is not installed; pages are tried in each direction instead)'}
              </label>
              {(
                [
                  ['deskew', 'Straighten tilted pages'],
                  ['contrast', 'Improve contrast'],
                  ['background', 'Even out the background'],
                  ['clearEdges', 'Ignore dark scanner edges'],
                  ['denoise', 'Smooth noise'],
                  ['despeckle', 'Remove specks'],
                ] as const
              ).map(([k, text]) => (
                <label key={k}>
                  <input type="checkbox" checked={pre[k]} onChange={(e) => setPre({ ...pre, [k]: e.target.checked })} /> {text}
                </label>
              ))}
              <span style={{ color: 'var(--text-dim)', fontSize: 12 }}>These only change the copy that is read; the pages and their pictures are never altered.</span>
            </fieldset>
            <fieldset className="pw-fieldset" disabled={busy}>
              <legend>Several files</legend>
              <button
                type="button"
                onClick={() =>
                  void guard(async () => {
                    const got = await props.batchPick();
                    setFiles((cur) => [...cur, ...got.files.filter((f) => !cur.some((c) => c.name === f.name))]);
                    if (got.problems.length > 0) setMessage(got.problems.join(' '));
                  })
                }
              >
                Add PDFs…
              </button>
              {files.length > 0 && (
                <>
                  <ul data-testid="ocr-batch-files" style={{ margin: 0, paddingLeft: 18 }}>
                    {files.map((f) => (
                      <li key={f.name}>{f.name}</li>
                    ))}
                  </ul>
                  <button type="button" disabled={err !== null} onClick={() => void runBatch()}>
                    Recognize {files.length} file{files.length === 1 ? '' : 's'}
                  </button>
                </>
              )}
              {outcomes.length > 0 && (
                <>
                  <ul data-testid="ocr-batch-results" style={{ margin: 0, paddingLeft: 18 }}>
                    {outcomes.map((o) => (
                      <li key={o.name}>
                        {o.name}: {o.summary}
                      </li>
                    ))}
                  </ul>
                  <button
                    type="button"
                    disabled={busy || !outcomes.some((o) => o.bytes)}
                    onClick={() =>
                      void guard(async () => {
                        const names = await props.batchSave(outcomes.filter((o) => o.bytes).map((o) => ({ name: o.name.replace(/\.pdf$/i, '') + '-searchable.pdf', bytes: o.bytes as Uint8Array })));
                        setMessage(names.length > 0 ? `Saved ${names.join(', ')}. The originals were not changed.` : 'Nothing was saved.');
                      })
                    }
                  >
                    Save searchable copies…
                  </button>
                </>
              )}
            </fieldset>
          </>
        )}
        {err && ready && <p role="alert">{err}</p>}
        {progress && (
          <p role="status" data-testid="ocr-progress">
            {progress}
          </p>
        )}
        {message && (
          <p role="status" data-testid="ocr-message">
            {message}
          </p>
        )}
        {reports.length > 0 && (
          <ul data-testid="ocr-report" style={{ margin: 0, paddingLeft: 18 }}>
            {reports.map((r) => (
              <li key={r.page}>{reportText(r)}</li>
            ))}
          </ul>
        )}
        {ready && (
          <button type="button" disabled={busy || props.blocked !== null} onClick={() => void guard(async () => setMessage((await props.removeLayer(pages() ?? Array.from({ length: props.pageCount }, (_, i) => i))) ? 'The recognized text was removed.' : 'Nothing was removed.'))}>
            Remove recognized text from the chosen pages
          </button>
        )}
      </div>
    </Dialog>
  );
}
