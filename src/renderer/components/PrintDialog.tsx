import { useEffect, useMemo, useRef, useState } from 'react';
import { parsePageRanges } from '../../engine/edit/operations';
import { isCut, layoutSheets, printOrder, type PagesPerSheet, type PrintOrientation, type PrintPage, type PrintScale, type PrintSheet, type PrintSides } from '../../engine/print/layout';
import { MAX_COPIES, type PrintResult } from '../../shared/ipc';
import { PAPER_SIZES } from '../../shared/units';
import { LOW_QUALITY_DPI, PRINT_DPI, type DrawOptions } from '../print/print-sheets';
import { Dialog } from './Dialog';

/** A quarter of an inch: what nearly every printer needs free at the edge. */
const MARGIN = 18;
const PREVIEW_LONG_SIDE = 900;

/** The standard paper the page was made for; for other sizes, what is usual where the reader lives. */
export function defaultPaper(page: { width: number; height: number }, language: string): string {
  const short = Math.min(page.width, page.height);
  const long = Math.max(page.width, page.height);
  const match = PAPER_SIZES.find((p) => Math.abs(p.width - short) < 3 && Math.abs(p.height - long) < 3);
  return match?.name ?? (/^en-(US|CA|PH)$|^es-MX$|^fr-CA$|^fil/i.test(language) ? 'Letter' : 'A4');
}

export function PrintDialog(props: {
  pageCount: number;
  currentPage: number;
  /** 0-based pages chosen in the thumbnails. */
  selectedPages: number[];
  /** Why this document may not be printed, or null. */
  blocked: string | null;
  /** The document only allows printing at low quality. */
  lowQuality: boolean;
  loadPages(): Promise<PrintPage[]>;
  draw(sheet: PrintSheet, dpi: number, options: DrawOptions): Promise<HTMLCanvasElement>;
  print(sheets: PrintSheet[], dpi: number, options: DrawOptions, copies: number, signal: AbortSignal, onProgress: (done: number) => void): Promise<PrintResult>;
  onClose(): void;
}) {
  const [pages, setPages] = useState<PrintPage[] | null>(null);
  const [scope, setScope] = useState<'all' | 'current' | 'selected' | 'range'>(props.selectedPages.length > 1 ? 'selected' : 'all');
  const [range, setRange] = useState('');
  const [sides, setSides] = useState<PrintSides>('all');
  const [reverse, setReverse] = useState(false);
  const [paper, setPaper] = useState('');
  const [orientation, setOrientation] = useState<PrintOrientation>('auto');
  const [scale, setScale] = useState<PrintScale>('shrink');
  const [percent, setPercent] = useState('100');
  const [perSheet, setPerSheet] = useState<PagesPerSheet>(1);
  const [copies, setCopies] = useState('1');
  const [grey, setGrey] = useState(false);
  const [comments, setComments] = useState(true);
  const [at, setAt] = useState(0);
  const [progress, setProgress] = useState<number | null>(null);
  const [message, setMessage] = useState('');
  const abort = useRef<AbortController | null>(null);
  const paperRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let live = true;
    if (!props.blocked) {
      props.loadPages().then(
        (list) => {
          if (!live) return;
          setPages(list);
          setPaper((p) => p || (list[0] ? defaultPaper(list[0], navigator.language) : 'A4'));
        },
        () => live && setMessage('The pages of this document could not be read.'),
      );
    }
    return () => {
      live = false;
      abort.current?.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const copyCount = Number(copies);
  const percentValue = Number(percent);
  const plan = useMemo((): { sheets: PrintSheet[]; problem: string | null } => {
    if (!pages) return { sheets: [], problem: null };
    let chosen: number[];
    try {
      chosen = scope === 'all' ? pages.map((p) => p.index) : scope === 'current' ? [props.currentPage - 1] : scope === 'selected' ? [...props.selectedPages].sort((a, b) => a - b) : parsePageRanges(range, props.pageCount);
    } catch (e) {
      return { sheets: [], problem: e instanceof Error ? e.message : 'The page range is not valid.' };
    }
    const list = printOrder(chosen, sides, reverse).flatMap((p) => pages[p] ?? []);
    if (list.length === 0) return { sheets: [], problem: 'None of the chosen pages would be printed.' };
    if (scale === 'custom' && !(percentValue >= 10 && percentValue <= 400)) return { sheets: [], problem: 'The size must be 10 to 400 percent.' };
    const size = PAPER_SIZES.find((p) => p.name === paper);
    const sheets = layoutSheets(list, { paper: size ? { width: size.width, height: size.height } : null, orientation, scale, percent: percentValue, margin: MARGIN, pagesPerSheet: perSheet });
    return { sheets, problem: null };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pages, scope, range, sides, reverse, paper, orientation, scale, percentValue, perSheet]);
  const problem = plan.problem ?? (Number.isInteger(copyCount) && copyCount >= 1 && copyCount <= MAX_COPIES ? null : `The number of copies must be 1 to ${MAX_COPIES}.`);
  const shown = Math.min(at, Math.max(0, plan.sheets.length - 1));
  const sheet = plan.sheets[shown];
  const cut = plan.sheets.filter(isCut).length;

  // the newest drawing wins: an older one that finishes later is dropped
  useEffect(() => {
    const host = paperRef.current;
    if (!host) return undefined;
    if (!sheet) {
      host.replaceChildren();
      return undefined;
    }
    let live = true;
    const timer = setTimeout(() => {
      props.draw(sheet, (PREVIEW_LONG_SIDE / Math.max(sheet.width, sheet.height)) * 72, { grey, comments }).then(
        (canvas) => {
          if (!live) return;
          canvas.setAttribute('role', 'img');
          canvas.setAttribute('aria-label', `Preview of sheet ${shown + 1}`);
          canvas.dataset.sheet = String(shown + 1);
          host.replaceChildren(canvas);
        },
        () => live && setMessage('The preview could not be drawn.'),
      );
    }, 80);
    return () => {
      live = false;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sheet, grey, comments]);

  const busy = progress !== null;
  const print = async (): Promise<void> => {
    setMessage('');
    setProgress(0);
    const control = new AbortController();
    abort.current = control;
    try {
      const result = await props.print(plan.sheets, props.lowQuality ? LOW_QUALITY_DPI : PRINT_DPI, { grey, comments }, copyCount, control.signal, setProgress);
      if (result.ok) {
        props.onClose();
        return;
      }
      setMessage(result.message);
    } catch (e) {
      setMessage(control.signal.aborted ? 'Printing was cancelled.' : e instanceof Error ? e.message : 'The document could not be printed.');
    } finally {
      abort.current = null;
      setProgress(null);
    }
  };

  const sheets = plan.sheets.length;
  const waiting = busy && progress === sheets;
  return (
    <Dialog
      title="Print"
      wide
      testId="print-dialog"
      onCancel={() => (busy ? abort.current?.abort() : props.onClose())}
      actions={
        <>
          <button type="button" disabled={waiting} onClick={() => (busy ? abort.current?.abort() : props.onClose())}>
            {busy ? 'Stop' : 'Cancel'}
          </button>
          <button type="button" data-autofocus disabled={busy || props.blocked !== null || problem !== null || sheets === 0} onClick={() => void print()}>
            Print…
          </button>
        </>
      }
    >
      {props.blocked ? (
        <p role="alert">{props.blocked}</p>
      ) : (
        <div className="pw-printdlg">
          <div className="pw-printdlg-options">
            <fieldset className="pw-fieldset" disabled={busy}>
              <legend>Pages</legend>
              <label>
                <input type="radio" name="pr-scope" checked={scope === 'all'} onChange={() => setScope('all')} /> All pages ({props.pageCount})
              </label>
              <label>
                <input type="radio" name="pr-scope" checked={scope === 'current'} onChange={() => setScope('current')} /> This page ({props.currentPage})
              </label>
              {props.selectedPages.length > 0 && (
                <label>
                  <input type="radio" name="pr-scope" checked={scope === 'selected'} onChange={() => setScope('selected')} /> Selected pages ({props.selectedPages.length})
                </label>
              )}
              <label>
                <input type="radio" name="pr-scope" checked={scope === 'range'} onChange={() => setScope('range')} /> Pages{' '}
                <input
                  type="text"
                  className="pw-printdlg-range"
                  aria-label="Page range"
                  value={range}
                  placeholder="1-3, 5"
                  onChange={(e) => {
                    setRange(e.target.value);
                    setScope('range');
                  }}
                />
              </label>
              <label>
                Print{' '}
                <select aria-label="Odd or even pages" value={sides} onChange={(e) => setSides(e.target.value as PrintSides)}>
                  <option value="all">every page of these</option>
                  <option value="odd">odd pages only</option>
                  <option value="even">even pages only</option>
                </select>
              </label>
              <label>
                <input type="checkbox" checked={reverse} onChange={(e) => setReverse(e.target.checked)} /> Last page first
              </label>
            </fieldset>
            <fieldset className="pw-fieldset" disabled={busy}>
              <legend>Paper</legend>
              <label>
                Paper size{' '}
                <select aria-label="Paper size" value={paper} onChange={(e) => setPaper(e.target.value)}>
                  {PAPER_SIZES.map((p) => (
                    <option key={p.name} value={p.name}>
                      {p.name}
                    </option>
                  ))}
                  <option value="page">Same as the first page</option>
                </select>
              </label>
              <label>
                Direction{' '}
                <select aria-label="Direction" value={orientation} onChange={(e) => setOrientation(e.target.value as PrintOrientation)}>
                  <option value="auto">Automatic</option>
                  <option value="portrait">Upright (portrait)</option>
                  <option value="landscape">Sideways (landscape)</option>
                </select>
              </label>
              <label>
                Pages on a sheet{' '}
                <select aria-label="Pages on a sheet" value={perSheet} onChange={(e) => setPerSheet(Number(e.target.value) as PagesPerSheet)}>
                  {[1, 2, 4, 6, 9, 16].map((n) => (
                    <option key={n} value={n}>
                      {n}
                    </option>
                  ))}
                </select>
              </label>
              {perSheet === 1 && (
                <label>
                  Size{' '}
                  <select aria-label="Size" value={scale} onChange={(e) => setScale(e.target.value as PrintScale)}>
                    <option value="shrink">Shrink pages that are too large</option>
                    <option value="fit">Fit to the paper</option>
                    <option value="actual">Actual size</option>
                    <option value="custom">Custom</option>
                  </select>
                </label>
              )}
              {perSheet === 1 && scale === 'custom' && (
                <label>
                  Percent <input type="text" aria-label="Size in percent" inputMode="numeric" value={percent} onChange={(e) => setPercent(e.target.value)} />
                </label>
              )}
            </fieldset>
            <fieldset className="pw-fieldset" disabled={busy}>
              <legend>Output</legend>
              <label>
                Copies <input type="text" aria-label="Copies" inputMode="numeric" value={copies} onChange={(e) => setCopies(e.target.value)} />
              </label>
              <label>
                <input type="checkbox" checked={grey} onChange={(e) => setGrey(e.target.checked)} /> Black and white
              </label>
              <label>
                <input type="checkbox" checked={comments} onChange={(e) => setComments(e.target.checked)} /> Print comments and form fields
              </label>
            </fieldset>
            {props.lowQuality && <p className="pw-cmp-warn">This document only allows printing at low quality ({LOW_QUALITY_DPI} dpi).</p>}
            {cut > 0 && !problem && <p role="status" data-testid="print-cut">{cut === 1 ? 'One sheet is' : `${cut} sheets are`} too small for the page at this size. The edges will be cut off.</p>}
            {problem && <p role="alert">{problem}</p>}
            {message && <p role="alert">{message}</p>}
          </div>
          <div className="pw-printdlg-preview">
            <div className="pw-printdlg-paper" ref={paperRef} data-testid="print-preview" />
            <div>
              <button type="button" aria-label="Previous sheet" disabled={shown <= 0} onClick={() => setAt(shown - 1)}>
                ‹
              </button>{' '}
              <span data-testid="print-sheets" role="status">
                {waiting ? 'Waiting for the print dialog of the system…' : busy ? `Preparing sheet ${Math.min((progress ?? 0) + 1, sheets)} of ${sheets}…` : sheets > 0 ? `Sheet ${shown + 1} of ${sheets}` : pages ? 'Nothing to print' : 'Reading the pages…'}
              </span>{' '}
              <button type="button" aria-label="Next sheet" disabled={shown >= sheets - 1} onClick={() => setAt(shown + 1)}>
                ›
              </button>
            </div>
          </div>
        </div>
      )}
    </Dialog>
  );
}
