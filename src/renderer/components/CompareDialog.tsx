import { useEffect, useMemo, useRef, useState } from 'react';
import { EXTRA_WORD, GROUP_LABEL, KIND_LABEL, describePair, extraPlace, tone } from '../../engine/compare/report';
import type { Box, Change, ChangeKind, CompareOptions } from '../../engine/compare/types';
import type { Pixels } from '../../engine/compare/visual';
import type { CompareSession, PairDrawing } from '../compare/run-compare';
import { Dialog } from './Dialog';

export interface CompareChoice {
  id: string;
  name: string;
  pageCount: number;
}

type View = 'side' | 'overlay';
const ZOOMS = [0.5, 0.75, 1, 1.5, 2];

function Canvas({ pixels, css }: { pixels: Pixels; css: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const c = ref.current;
    const ctx = c?.getContext('2d');
    if (!c || !ctx) return;
    c.width = pixels.width;
    c.height = pixels.height;
    ctx.putImageData(new ImageData(pixels.data as Uint8ClampedArray<ArrayBuffer>, pixels.width, pixels.height), 0, 0);
  }, [pixels]);
  return <canvas ref={ref} style={{ width: `${css}px`, height: `${(css * pixels.height) / pixels.width}px`, display: 'block' }} />;
}

interface Mark {
  rect: Box;
  tone: 'added' | 'removed' | 'changed' | 'moved' | 'visual';
  id: number | null;
}

function Pane(props: { label: string; testId: string; drawing: { pixels: Pixels; widthPt: number } | null; overlay?: Pixels | null; zoom: number; marks: Mark[]; selected: number | null; onSelect(id: number): void; paneRef: React.RefObject<HTMLDivElement | null>; onScroll(): void; missing: string }) {
  const { drawing, overlay } = props;
  const shown = overlay ?? drawing?.pixels ?? null;
  const widthPt = drawing?.widthPt ?? 0;
  const css = widthPt * props.zoom * (96 / 72);
  const k = props.zoom * (96 / 72);
  return (
    <div className="pw-cmp-pane" data-testid={props.testId}>
      <div className="pw-cmp-panelabel">{props.label}</div>
      <div className="pw-cmp-scroll" ref={props.paneRef} onScroll={props.onScroll}>
        {shown && drawing ? (
          <div className="pw-cmp-page" style={{ width: `${css}px` }}>
            <Canvas pixels={shown} css={overlay ? (shown.width / (drawing.pixels.width || 1)) * css : css} />
            {props.marks.map((m, i) => (
              <div
                key={`${m.id}-${i}`}
                className={`pw-cmp-mark pw-cmp-${m.tone}${m.id !== null && m.id === props.selected ? ' is-selected' : ''}`}
                style={{ left: `${m.rect.x * k}px`, top: `${m.rect.y * k}px`, width: `${Math.max(3, m.rect.width * k)}px`, height: `${Math.max(3, m.rect.height * k)}px` }}
                onClick={() => (m.id !== null ? props.onSelect(m.id) : undefined)}
              />
            ))}
          </div>
        ) : (
          <p className="pw-hint pw-cmp-missing">{props.missing}</p>
        )}
      </div>
    </div>
  );
}

const OPTION_DEFAULTS: Required<Pick<CompareOptions, 'ignoreCase' | 'ignorePunctuation' | 'formatting' | 'graphics' | 'extras' | 'pairing' | 'positionTolerance'>> = { ignoreCase: false, ignorePunctuation: false, formatting: true, graphics: true, extras: true, pairing: 'auto', positionTolerance: 1.5 };

/**
 * Compares the open document with another open document: a list of what changed (words, typefaces, sizes, positions, pictures,
 * drawn shapes, pages), the two pages side by side with the changes marked, and a view of where the pictures of the pages differ.
 * The visual view is separate from the list, because pictures show that something looks different, not what changed.
 */
export function CompareDialog(props: {
  documents: CompareChoice[];
  activeId: string;
  start(otherId: string, options: CompareOptions, signal: AbortSignal, onProgress: (text: string, done: number, total: number) => void): Promise<CompareSession>;
  saveReport(bytes: Uint8Array, name: string): Promise<string[]>;
  onClose(): void;
}) {
  const others = props.documents.filter((d) => d.id !== props.activeId);
  const me = props.documents.find((d) => d.id === props.activeId);
  const [otherId, setOtherId] = useState(others[0]?.id ?? '');
  const [options, setOptions] = useState(OPTION_DEFAULTS);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState('');
  const [error, setError] = useState('');
  const [session, setSession] = useState<CompareSession | null>(null);
  const abort = useRef<AbortController | null>(null);

  const [pair, setPair] = useState(0);
  const [selected, setSelected] = useState<number | null>(null);
  const [view, setView] = useState<View>('side');
  const [zoom, setZoom] = useState(1);
  const [sync, setSync] = useState(true);
  const [onlyDifferent, setOnlyDifferent] = useState(true);
  const [kindFilter, setKindFilter] = useState<'all' | ChangeKind>('all');
  const [showMarks, setShowMarks] = useState(true);
  const [showVisual, setShowVisual] = useState(true);
  const [drawing, setDrawing] = useState<PairDrawing | null>(null);
  const [drawError, setDrawError] = useState('');
  const [format, setFormat] = useState<'pdf' | 'html' | 'json'>('pdf');
  const [saving, setSaving] = useState('');
  const [saved, setSaved] = useState<string[]>([]);
  const refA = useRef<HTMLDivElement>(null);
  const refB = useRef<HTMLDivElement>(null);
  // Where the dialog itself last put each pane (going to a difference places the panes apart on purpose): the scroll event
  // that placement causes is not passed on to the other pane, and nothing else is ignored. A time-based guard here used to
  // drop the user's own scrolling for a moment after each placement, and the panes then stayed out of step (Windows acceptance).
  const placed = useRef(new Map<HTMLDivElement, { top: number; left: number }>());

  useEffect(() => () => abort.current?.abort(), []);
  useEffect(
    () => () => {
      session?.dispose();
    },
    [session],
  );

  const result = session?.result ?? null;
  const pairs = result?.pairs ?? [];

  useEffect(() => {
    if (!session) return;
    let live = true;
    setDrawing(null);
    setDrawError('');
    session
      .drawPair(pair)
      .then((d) => live && setDrawing(d))
      .catch((e: unknown) => live && setDrawError(e instanceof Error ? e.message : 'The pages could not be drawn.'));
    return () => {
      live = false;
    };
  }, [session, pair]);

  const visiblePairs = useMemo(() => pairs.map((p, i) => ({ p, i })).filter(({ p }) => !onlyDifferent || !p.identical || p.kind !== 'same'), [pairs, onlyDifferent]);
  const currentPair = pairs[pair];
  const pairChanges: Change[] = useMemo(() => (result && currentPair ? currentPair.changes.map((id) => result.changes[id] as Change).filter((c) => kindFilter === 'all' || c.kind === kindFilter) : []), [result, currentPair, kindFilter]);
  const orderedChanges = useMemo(() => (result ? pairs.flatMap((p, i) => p.changes.map((id) => ({ id, pair: i }))) : []), [result, pairs]);

  const start = async (): Promise<void> => {
    setError('');
    setBusy(true);
    const controller = new AbortController();
    abort.current = controller;
    try {
      const s = await props.start(otherId, { ...options }, controller.signal, (text, done, total) => setProgress(`${text}${total > 1 ? ` (${done} of ${total})` : ''}…`));
      setSession(s);
      setPair(0);
      const firstDiff = s.result.pairs.findIndex((p) => !p.identical || p.kind !== 'same');
      setPair(firstDiff >= 0 ? firstDiff : 0);
      const firstChange = s.result.pairs.flatMap((p) => p.changes)[0];
      setSelected(firstChange ?? null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The comparison failed.');
    } finally {
      setBusy(false);
      setProgress('');
    }
  };

  const goChange = (step: 1 | -1): void => {
    if (orderedChanges.length === 0) return;
    const at = orderedChanges.findIndex((c) => c.id === selected);
    const next = at < 0 ? (step === 1 ? 0 : orderedChanges.length - 1) : (at + step + orderedChanges.length) % orderedChanges.length;
    const target = orderedChanges[next] as { id: number; pair: number };
    setPair(target.pair);
    setSelected(target.id);
  };

  const scrollTo = (c: Change): void => {
    const k = zoom * (96 / 72);
    const place = (el: HTMLDivElement | null, r: Box | undefined): void => {
      if (!el || !r) return;
      el.scrollTo({ top: Math.max(0, r.y * k - el.clientHeight / 3), left: Math.max(0, r.x * k - el.clientWidth / 4) });
      placed.current.set(el, { top: el.scrollTop, left: el.scrollLeft });
    };
    place(refA.current, c.rectsA[0] ?? c.rectsB[0]);
    place(refB.current, c.rectsB[0] ?? c.rectsA[0]);
  };
  useEffect(() => {
    const c = result && selected !== null ? result.changes[selected] : undefined;
    if (c && drawing) scrollTo(c);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, drawing]);

  const onScroll = (from: 'a' | 'b'): void => {
    const src = from === 'a' ? refA.current : refB.current;
    const dst = from === 'a' ? refB.current : refA.current;
    if (!src || !dst) return;
    const mine = placed.current.get(src);
    placed.current.delete(src);
    if (mine && Math.abs(mine.top - src.scrollTop) < 1 && Math.abs(mine.left - src.scrollLeft) < 1) return;
    if (!sync) return;
    // the other pane's own scroll event then finds both panes level and stops there
    if (Math.abs(dst.scrollTop - src.scrollTop) >= 1) dst.scrollTop = src.scrollTop;
    if (Math.abs(dst.scrollLeft - src.scrollLeft) >= 1) dst.scrollLeft = src.scrollLeft;
  };

  const marksFor = (side: 'a' | 'b'): Mark[] => {
    const out: Mark[] = [];
    if (showMarks && result) {
      for (const c of pairChanges) for (const r of side === 'a' ? c.rectsA : c.rectsB) out.push({ rect: r, tone: tone(c.kind), id: c.id });
    }
    if (showVisual && drawing?.visual) {
      const k = 72 / drawing.dpi;
      for (const r of drawing.visual.regions) if (r.kind === 'change') out.push({ rect: { x: r.x * k, y: r.y * k, width: r.width * k, height: r.height * k }, tone: 'visual', id: null });
    }
    return out;
  };
  const overlayMarks = (): Mark[] => {
    const out: Mark[] = [];
    if (showMarks && result) for (const c of pairChanges) for (const r of [...c.rectsA, ...c.rectsB]) out.push({ rect: r, tone: tone(c.kind), id: c.id });
    return out;
  };

  const save = async (): Promise<void> => {
    if (!session) return;
    const controller = new AbortController();
    abort.current = controller;
    setSaving('Preparing the report…');
    setError('');
    try {
      const r = await session.report(format, controller.signal, (d, t) => setSaving(`Drawing pages into the report (${d} of ${t})…`));
      const base = `comparison-${session.nameA.replace(/\.pdf$/i, '')}-vs-${session.nameB.replace(/\.pdf$/i, '')}`.replace(/[^\w.-]+/g, '_').slice(0, 120);
      const names = await props.saveReport(r.bytes, `${base}.${r.extension}`);
      setSaved(names.length ? [`Saved ${names.join(', ')}.`, ...r.notes] : r.notes);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The report could not be saved.');
    } finally {
      setSaving('');
    }
  };

  // ---------------------------------------------------------------- setup
  if (!session) {
    return (
      <Dialog
        title="Compare documents"
        testId="compare-dialog"
        onCancel={() => {
          abort.current?.abort();
          props.onClose();
        }}
        actions={
          <>
            {busy ? (
              <button type="button" onClick={() => abort.current?.abort()}>
                Cancel
              </button>
            ) : (
              <button type="button" onClick={props.onClose}>
                Close
              </button>
            )}
            <button type="button" data-autofocus disabled={busy || !otherId} onClick={() => void start()}>
              Compare
            </button>
          </>
        }
      >
        <p className="pw-hint">Compares the words, typefaces, sizes, positions, pictures and drawn shapes of two open documents, page by page, and shows where the pages look different. Everything happens on this computer.</p>
        <p>
          <b>First document:</b> {me?.name ?? ''} ({me?.pageCount ?? 0} page{me?.pageCount === 1 ? '' : 's'})
        </p>
        {others.length === 0 ? (
          <p className="pw-error" role="alert">
            Open the document to compare it with in another tab first.
          </p>
        ) : (
          <label>
            Second document
            <select value={otherId} onChange={(e) => setOtherId(e.target.value)} disabled={busy} data-testid="compare-other">
              {others.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name} ({d.pageCount} page{d.pageCount === 1 ? '' : 's'})
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="pw-check">
          <input type="checkbox" checked={options.ignoreCase} disabled={busy} onChange={(e) => setOptions({ ...options, ignoreCase: e.target.checked })} /> Ignore differences in capital letters
        </label>
        <label className="pw-check">
          <input type="checkbox" checked={options.ignorePunctuation} disabled={busy} onChange={(e) => setOptions({ ...options, ignorePunctuation: e.target.checked })} /> Ignore punctuation attached to words
        </label>
        <label className="pw-check">
          <input type="checkbox" checked={options.formatting} disabled={busy} onChange={(e) => setOptions({ ...options, formatting: e.target.checked })} /> Report typeface, size, style and position of text
        </label>
        <label className="pw-check">
          <input type="checkbox" checked={options.graphics} disabled={busy} onChange={(e) => setOptions({ ...options, graphics: e.target.checked })} /> Report pictures and drawn shapes
        </label>
        <label className="pw-check">
          <input type="checkbox" checked={options.extras} disabled={busy} onChange={(e) => setOptions({ ...options, extras: e.target.checked })} /> Report comments, form fields, bookmarks, attached files and document properties
        </label>
        <label>
          Pair pages
          <select value={options.pairing} disabled={busy} onChange={(e) => setOptions({ ...options, pairing: e.target.value as 'auto' | 'number' })}>
            <option value="auto">By content (finds inserted, removed and moved pages)</option>
            <option value="number">By page number</option>
          </select>
        </label>
        <label>
          Ignore text movements smaller than
          <select value={options.positionTolerance} disabled={busy} onChange={(e) => setOptions({ ...options, positionTolerance: Number(e.target.value) })}>
            {[0.5, 1.5, 3, 6].map((n) => (
              <option key={n} value={n}>
                {n} points
              </option>
            ))}
          </select>
        </label>
        {busy && (
          <p role="status" data-testid="compare-progress">
            {progress || 'Working…'}
          </p>
        )}
        {error && (
          <p className="pw-error" role="alert">
            {error}
          </p>
        )}
      </Dialog>
    );
  }

  // ---------------------------------------------------------------- results
  const s = result!.summary;
  const counts = (Object.keys(s.counts) as ChangeKind[]).filter((k) => s.counts[k] > 0);
  const visualCount = drawing?.visual ? drawing.visual.regions.filter((r) => r.kind === 'change').length : null;
  const first = drawing?.a ?? null;
  const second = drawing?.b ?? null;
  return (
    <Dialog
      title="Compare documents"
      wide
      testId="compare-dialog"
      onCancel={props.onClose}
      actions={
        <>
          {saving && <span role="status">{saving}</span>}
          <label>
            Report{' '}
            <select value={format} onChange={(e) => setFormat(e.target.value as 'pdf' | 'html' | 'json')} disabled={!session.structural || saving !== ''} data-testid="compare-format">
              <option value="pdf">PDF</option>
              <option value="html">HTML (all scripts of the world)</option>
              <option value="json">JSON</option>
            </select>
          </label>
          <button type="button" disabled={!session.structural || saving !== ''} onClick={() => void save()} data-testid="compare-save" title={session.structural ? 'Save the differences, the page map and pictures of the changed pages as a report.' : (session.blockedReason ?? '')}>
            Save report…
          </button>
          <button type="button" data-autofocus onClick={props.onClose}>
            Close
          </button>
        </>
      }
    >
      <div className="pw-cmp-head" data-testid="compare-summary">
        <b>{session.nameA}</b> ({s.pagesA}) with <b>{session.nameB}</b> ({s.pagesB}):{' '}
        {session.structural ? (
          <span>
            <b data-testid="compare-total">{s.total}</b> difference{s.total === 1 ? '' : 's'}, {s.identicalPages} of {s.pairedPages} paired pages the same
            {s.pagesAdded + s.pagesRemoved + s.pagesMoved > 0 ? `; ${s.pagesAdded} added, ${s.pagesRemoved} removed, ${s.pagesMoved} moved` : ''}.
          </span>
        ) : (
          <span>pictures of the pages only.</span>
        )}
      </div>
      {result!.warnings.length > 0 && (
        <details className="pw-cmp-warn" open={!session.structural}>
          <summary>
            {result!.warnings.length} note{result!.warnings.length === 1 ? '' : 's'} about this comparison
          </summary>
          <ul>
            {result!.warnings.slice(0, 40).map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        </details>
      )}
      {error && (
        <p className="pw-error" role="alert">
          {error}
        </p>
      )}
      {saved.map((x) => (
        <p key={x} className="pw-hint" role="status">
          {x}
        </p>
      ))}
      {session.structural && options.extras && (
        <details className="pw-cmp-extras" data-testid="compare-extras">
          <summary>
            {result!.extras.length === 0 ? 'No differences' : `${result!.extras.length} difference${result!.extras.length === 1 ? '' : 's'}`} in comments, form fields, bookmarks, attached files and properties
          </summary>
          <ul>
            {result!.extras.slice(0, 1000).map((x) => {
              const at = pairs.findIndex((p) => (x.pageA !== null && p.a === x.pageA - 1) || (x.pageA === null && x.pageB !== null && p.b === x.pageB - 1));
              return (
                <li key={x.id} data-testid="compare-extra" data-group={x.group} data-change={x.change}>
                  <span className={`pw-cmp-tag pw-cmp-${x.change}`}>
                    {GROUP_LABEL[x.group]}: {EXTRA_WORD[x.change].toLowerCase()}
                  </span>{' '}
                  {x.detail}{' '}
                  {at >= 0 && (
                    <button type="button" onClick={() => setPair(at)}>
                      Show {extraPlace(x)}
                    </button>
                  )}
                </li>
              );
            })}
            {result!.extras.length > 1000 && <li>…and {result!.extras.length - 1000} more; a saved HTML or JSON report holds all of them.</li>}
          </ul>
        </details>
      )}
      <div className="pw-cmp">
        <aside className="pw-cmp-side" aria-label="Pages">
          {session.structural && (
            <div className="pw-cmp-counts" data-testid="compare-counts">
              {counts.length === 0 ? <span>No structural differences.</span> : counts.map((k) => <span key={k} className={`pw-cmp-chip pw-cmp-${tone(k)}`}>{KIND_LABEL[k]}: {s.counts[k]}</span>)}
            </div>
          )}
          <label className="pw-check">
            <input type="checkbox" checked={onlyDifferent} onChange={(e) => setOnlyDifferent(e.target.checked)} /> Only pages with differences
          </label>
          <ul className="pw-cmp-pairs" data-testid="compare-pairs">
            {visiblePairs.map(({ p, i }) => (
              <li key={i}>
                <button type="button" className={i === pair ? 'is-current' : ''} data-testid={`compare-pair-${i}`} aria-current={i === pair} onClick={() => setPair(i)}>
                  {describePair(result!, i)}
                  <small>
                    {p.kind === 'added' ? 'added' : p.kind === 'removed' ? 'removed' : p.kind === 'moved' ? 'moved' : ''}
                    {p.changes.length > 0 ? ` ${p.changes.length}` : ''}
                  </small>
                </button>
              </li>
            ))}
          </ul>
        </aside>
        <section className="pw-cmp-main" aria-label="Pages side by side">
          <div className="pw-cmp-bar">
            <button type="button" disabled={pair <= 0} onClick={() => setPair(pair - 1)} data-testid="compare-prev-page">
              ‹ Page
            </button>
            <span data-testid="compare-pair-label">{currentPair ? describePair(result!, pair) : ''}</span>
            <button type="button" disabled={pair >= pairs.length - 1} onClick={() => setPair(pair + 1)} data-testid="compare-next-page">
              Page ›
            </button>
            <span className="pw-cmp-gap" />
            <button type="button" disabled={orderedChanges.length === 0} onClick={() => goChange(-1)} data-testid="compare-prev-diff">
              ‹ Difference
            </button>
            <button type="button" disabled={orderedChanges.length === 0} onClick={() => goChange(1)} data-testid="compare-next-diff">
              Difference ›
            </button>
            <span className="pw-cmp-gap" />
            <label>
              View{' '}
              <select value={view} onChange={(e) => setView(e.target.value as View)} data-testid="compare-view">
                <option value="side">Side by side</option>
                <option value="overlay">Visual differences</option>
              </select>
            </label>
            <label>
              Zoom{' '}
              <select value={zoom} onChange={(e) => setZoom(Number(e.target.value))} data-testid="compare-zoom">
                {ZOOMS.map((z) => (
                  <option key={z} value={z}>
                    {Math.round(z * 100)}%
                  </option>
                ))}
              </select>
            </label>
            <label className="pw-check">
              <input type="checkbox" checked={sync} onChange={(e) => setSync(e.target.checked)} data-testid="compare-sync" /> Scroll together
            </label>
            <label className="pw-check">
              <input type="checkbox" checked={showMarks} onChange={(e) => setShowMarks(e.target.checked)} /> Mark changes
            </label>
            <label className="pw-check">
              <input type="checkbox" checked={showVisual} onChange={(e) => setShowVisual(e.target.checked)} /> Mark visual differences
            </label>
          </div>
          <div className="pw-cmp-visual" data-testid="compare-visual-count">
            {drawError ? <span className="pw-error">{drawError}</span> : visualCount === null ? (drawing ? 'Only one side has this page.' : 'Drawing the pages…') : visualCount === 0 ? 'The pages look the same (differences of about a pixel are ignored).' : `The pages look different in ${visualCount} area${visualCount === 1 ? '' : 's'} (dashed). The list of changes is read from the files; the dashed areas come from comparing pictures and say only that something looks different.`}
          </div>
          <div className={`pw-cmp-panes${view === 'overlay' ? ' is-single' : ''}`}>
            {view === 'side' ? (
              <>
                <Pane label={`First: ${session.nameA}`} testId="compare-pane-a" drawing={first} zoom={zoom} marks={marksFor('a')} selected={selected} onSelect={setSelected} paneRef={refA} onScroll={() => onScroll('a')} missing={drawing ? 'This page is only in the second document.' : 'Drawing the page…'} />
                <Pane label={`Second: ${session.nameB}`} testId="compare-pane-b" drawing={second} zoom={zoom} marks={marksFor('b')} selected={selected} onSelect={setSelected} paneRef={refB} onScroll={() => onScroll('b')} missing={drawing ? 'This page is only in the first document.' : 'Drawing the page…'} />
              </>
            ) : (
              <Pane label="Red: only in the first. Green: only in the second." testId="compare-pane-overlay" drawing={first ?? second} overlay={drawing?.overlay ?? null} zoom={zoom} marks={overlayMarks()} selected={selected} onSelect={setSelected} paneRef={refA} onScroll={() => undefined} missing={drawing ? 'Both documents need this page to show their differences.' : 'Drawing the pages…'} />
            )}
          </div>
        </section>
        <aside className="pw-cmp-changes" aria-label="Differences on this page">
          <label>
            Show{' '}
            <select value={kindFilter} onChange={(e) => setKindFilter(e.target.value as 'all' | ChangeKind)}>
              <option value="all">All kinds</option>
              {counts.map((k) => (
                <option key={k} value={k}>
                  {KIND_LABEL[k]}
                </option>
              ))}
            </select>
          </label>
          <ul data-testid="compare-changes">
            {pairChanges.length === 0 && <li className="pw-hint">{session.structural ? 'No structural differences on this page.' : 'Structure is not compared for these documents.'}</li>}
            {pairChanges.map((c) => (
              <li key={c.id}>
                <button type="button" className={c.id === selected ? 'is-current' : ''} data-testid={`compare-change-${c.id}`} onClick={() => setSelected(c.id)}>
                  <span className={`pw-cmp-tag pw-cmp-${tone(c.kind)}`}>{KIND_LABEL[c.kind]}</span>
                  <span>{c.kind === 'text-modified' ? `“${c.before.slice(0, 60)}” → “${c.after.slice(0, 60)}”` : c.detail}</span>
                  {c.fromOcr && <small> (recognized text)</small>}
                </button>
              </li>
            ))}
          </ul>
        </aside>
      </div>
    </Dialog>
  );
}
