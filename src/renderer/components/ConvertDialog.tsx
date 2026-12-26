import { useEffect, useRef, useState } from 'react';
import { parsePageRanges } from '../../engine/edit/operations';
import type { ConvertStatus } from '../../shared/ipc';
import { Dialog } from './Dialog';

export type ExportKind = 'docx' | 'xlsx' | 'pptx' | 'txt' | 'html' | 'csv' | 'png' | 'jpeg' | 'tiff';
export interface ConvertedFile {
  name: string;
  bytes: Uint8Array;
}
export interface ConvertReport {
  files: ConvertedFile[];
  summary: string;
  warnings: string[];
}
export interface ImportReport {
  outputs: Array<ConvertedFile & { warnings: string[]; route: 'picture' | 'text' | 'office' }>;
  failures: Array<{ name: string; message: string }>;
}
export interface PickedForConvert {
  files: Array<{ name: string; data: Uint8Array }>;
  problems: string[];
}

const KINDS: Array<{ id: ExportKind; label: string }> = [
  { id: 'docx', label: 'Word document (.docx)' },
  { id: 'xlsx', label: 'Excel workbook (.xlsx)' },
  { id: 'pptx', label: 'PowerPoint presentation (.pptx)' },
  { id: 'txt', label: 'Plain text (.txt)' },
  { id: 'html', label: 'Web page (.html)' },
  { id: 'csv', label: 'Table data (.csv)' },
  { id: 'png', label: 'Pictures, one per page (PNG)' },
  { id: 'jpeg', label: 'Pictures, one per page (JPEG)' },
  { id: 'tiff', label: 'One picture file with all pages (TIFF)' },
];

/**
 * Converts between PDF and other formats, with the engines on this computer. PDF to Word/Excel/PowerPoint/text/pictures is done by
 * Paperwright itself; pictures and text to PDF too; office documents to PDF need LibreOffice. Warnings say what did not carry over.
 */
export function ConvertDialog(props: {
  status(): Promise<ConvertStatus>;
  pageCount: number;
  currentPage: number;
  /** Why this document may not be converted (its permissions do not allow copying content out), or null. */
  blocked: string | null;
  exportPdf(kind: ExportKind, pages: number[] | undefined, options: { dpi: number; quality: number }, signal: AbortSignal, onProgress: (done: number, total: number) => void): Promise<ConvertReport>;
  saveFiles(files: ConvertedFile[]): Promise<string[]>;
  pick(): Promise<PickedForConvert>;
  importFiles(files: Array<{ name: string; data: Uint8Array }>, options: { pageSize: 'fit' | 'a4' | 'letter'; combine: boolean; fontSize: number; monospace: boolean }, signal: AbortSignal, onProgress: (done: number, total: number, name: string) => void): Promise<ImportReport>;
  openAsTabs(files: ConvertedFile[]): Promise<void>;
  onClose(): void;
}) {
  const [office, setOffice] = useState<ConvertStatus | null>(null);
  const [kind, setKind] = useState<ExportKind>('docx');
  const [scope, setScope] = useState<'all' | 'current' | 'range'>('all');
  const [range, setRange] = useState('');
  const [dpi, setDpi] = useState('150');
  const [quality, setQuality] = useState('90');
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState('');
  const [message, setMessage] = useState('');
  const [warnings, setWarnings] = useState<string[]>([]);
  const [files, setFiles] = useState<Array<{ name: string; data: Uint8Array }>>([]);
  const [pageSize, setPageSize] = useState<'fit' | 'a4' | 'letter'>('a4');
  const [combine, setCombine] = useState(true);
  const [fontSize, setFontSize] = useState('11');
  const [mono, setMono] = useState(false);
  const [result, setResult] = useState<ImportReport | null>(null);
  const abort = useRef<AbortController | null>(null);
  useEffect(() => {
    let live = true;
    props.status().then(
      (s) => live && setOffice(s),
      () => live && setOffice({ available: false, version: '', extensions: [], message: 'The converter could not be checked.' }),
    );
    return () => {
      live = false;
      abort.current?.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const guard = async (task: () => Promise<void>): Promise<void> => {
    setBusy(true);
    setMessage('');
    setWarnings([]);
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
  const pagesProblem = (): string | null => {
    if (scope !== 'range') return null;
    try {
      parsePageRanges(range, props.pageCount);
      return null;
    } catch (e) {
      return e instanceof Error ? e.message : 'The page range is not valid.';
    }
  };
  const isPicture = kind === 'png' || kind === 'jpeg' || kind === 'tiff';
  const dpiProblem = isPicture ? (Number.isInteger(Number(dpi)) && Number(dpi) >= 36 && Number(dpi) <= 600 ? null : 'The resolution must be 36 to 600 dpi.') : null;
  const fontProblem = Number.isFinite(Number(fontSize)) && Number(fontSize) >= 6 && Number(fontSize) <= 72 ? null : 'The text size must be 6 to 72 points.';
  const qualityProblem = kind !== 'jpeg' || (Number.isInteger(Number(quality)) && Number(quality) >= 1 && Number(quality) <= 100) ? null : 'The quality must be 1 to 100.';
  const problem = pagesProblem() ?? dpiProblem ?? qualityProblem;
  const pages = (): number[] | undefined => (scope === 'all' ? undefined : scope === 'current' ? [props.currentPage - 1] : parsePageRanges(range, props.pageCount));

  return (
    <Dialog
      title="Convert"
      testId="convert-dialog"
      onCancel={() => (busy ? abort.current?.abort() : props.onClose())}
      actions={
        busy ? (
          <button type="button" onClick={() => abort.current?.abort()}>
            Stop
          </button>
        ) : (
          <button type="button" data-autofocus onClick={props.onClose}>
            Close
          </button>
        )
      }
    >
      <div className="pw-modal-body">
        <p style={{ margin: 0, color: 'var(--text-dim)' }}>Everything is converted on this computer; nothing is uploaded. Results are saved as new files; the PDF is not changed.</p>
        <fieldset className="pw-fieldset" disabled={busy}>
          <legend>This PDF to…</legend>
          <label>
            Format{' '}
            <select aria-label="Format" value={kind} onChange={(e) => setKind(e.target.value as ExportKind)}>
              {KINDS.map((k) => (
                <option key={k.id} value={k.id}>
                  {k.label}
                </option>
              ))}
            </select>
          </label>
          <label>
            <input type="radio" name="cv-scope" checked={scope === 'all'} onChange={() => setScope('all')} /> All pages ({props.pageCount})
          </label>
          <label>
            <input type="radio" name="cv-scope" checked={scope === 'current'} onChange={() => setScope('current')} /> This page ({props.currentPage})
          </label>
          <label>
            <input type="radio" name="cv-scope" checked={scope === 'range'} onChange={() => setScope('range')} /> Pages <input type="text" aria-label="Page range" value={range} placeholder="1-3, 5" onChange={(e) => { setRange(e.target.value); setScope('range'); }} />
          </label>
          {isPicture && (
            <label>
              Resolution (dpi) <input type="text" aria-label="Picture resolution" value={dpi} onChange={(e) => setDpi(e.target.value)} />
            </label>
          )}
          {kind === 'jpeg' && (
            <label>
              Quality (1 to 100, higher is better and larger) <input type="text" aria-label="JPEG quality" value={quality} onChange={(e) => setQuality(e.target.value)} />
            </label>
          )}
          {!isPicture && (
            <span style={{ color: 'var(--text-dim)', fontSize: 12 }}>
              {kind === 'csv'
                ? 'Tables found on the pages become rows and columns; all other text is a row with one cell, so nothing is left out.'
                : 'Text is carried over with its typeface, size, weight and place; tables become table cells.'}{' '}
              Pages with only pictures need text recognition (OCR) first.
            </span>
          )}
          {problem && <p role="alert">{problem}</p>}
          {props.blocked && (
            <p role="alert" data-testid="convert-blocked">
              {props.blocked}
            </p>
          )}
          <button
            type="button"
            disabled={busy || problem !== null || props.blocked !== null}
            onClick={() =>
              void guard(async () => {
                setProgress('Converting…');
                const r = await props.exportPdf(kind, pages(), { dpi: Number(dpi), quality: Number(quality) }, (abort.current as AbortController).signal, (done, total) => setProgress(`Page ${done + 1} of ${total}`));
                setWarnings(r.warnings);
                setProgress('');
                const names = await props.saveFiles(r.files);
                setMessage(names.length > 0 ? `${r.summary}. Saved ${names.join(', ')}.` : `${r.summary}. Nothing was saved.`);
              })
            }
          >
            Convert and save…
          </button>
        </fieldset>
        <fieldset className="pw-fieldset" disabled={busy}>
          <legend>Pictures, text and office documents to PDF</legend>
          {office && !office.available && (
            <p data-testid="convert-no-office" style={{ margin: 0 }}>
              Pictures and plain text are converted by Paperwright. For Word, Excel, PowerPoint and similar files: {office.message}
            </p>
          )}
          <button
            type="button"
            onClick={() =>
              void guard(async () => {
                const got = await props.pick();
                setFiles((cur) => [...cur, ...got.files.filter((f) => !cur.some((c) => c.name === f.name))]);
                setResult(null);
                if (got.problems.length > 0) setMessage(got.problems.join(' '));
              })
            }
          >
            Add files…
          </button>
          {files.length > 0 && (
            <>
              <ul data-testid="convert-files" style={{ margin: 0, paddingLeft: 18 }}>
                {files.map((f) => (
                  <li key={f.name}>{f.name}</li>
                ))}
              </ul>
              <label>
                Picture page size{' '}
                <select aria-label="Picture page size" value={pageSize} onChange={(e) => setPageSize(e.target.value as 'fit' | 'a4' | 'letter')}>
                  <option value="a4">A4</option>
                  <option value="letter">Letter</option>
                  <option value="fit">Same as the picture</option>
                </select>
              </label>
              <label>
                <input type="checkbox" checked={combine} onChange={(e) => setCombine(e.target.checked)} /> Put all pictures in one PDF
              </label>
              <label>
                Text size (plain text files) <input type="text" aria-label="Text size" value={fontSize} onChange={(e) => setFontSize(e.target.value)} />
              </label>
              <label>
                <input type="checkbox" checked={mono} onChange={(e) => setMono(e.target.checked)} /> Fixed-width letters for plain text
              </label>
              {fontProblem && <p role="alert">{fontProblem}</p>}
              <button
                type="button"
                disabled={busy || fontProblem !== null}
                onClick={() =>
                  void guard(async () => {
                    const r = await props.importFiles(files, { pageSize, combine, fontSize: Number(fontSize), monospace: mono }, (abort.current as AbortController).signal, (done, total, name) => setProgress(`File ${Math.min(done + 1, total)} of ${total}: ${name}`));
                    setResult(r);
                    setWarnings(r.outputs.flatMap((o) => o.warnings.map((w) => `${o.name}: ${w}`)));
                    setMessage(`${r.outputs.length} PDF${r.outputs.length === 1 ? '' : 's'} made${r.failures.length > 0 ? `, ${r.failures.length} file${r.failures.length === 1 ? '' : 's'} failed` : ''}.`);
                  })
                }
              >
                Make PDFs
              </button>
            </>
          )}
          {result && (
            <>
              <ul data-testid="convert-results" style={{ margin: 0, paddingLeft: 18 }}>
                {result.outputs.map((o) => (
                  <li key={o.name}>
                    {o.name} ({o.route === 'picture' ? 'from pictures' : o.route === 'text' ? 'from text' : 'by the office converter'})
                  </li>
                ))}
                {result.failures.map((f) => (
                  <li key={`f-${f.name}`}>
                    {f.name}: {f.message}
                  </li>
                ))}
              </ul>
              {result.outputs.length > 0 && (
                <div style={{ display: 'flex', gap: 8 }}>
                  <button type="button" onClick={() => void guard(async () => (await props.openAsTabs(result.outputs), setMessage('Opened in new tabs.')))}>
                    Open in new tabs
                  </button>
                  <button type="button" onClick={() => void guard(async () => setMessage(`Saved ${(await props.saveFiles(result.outputs)).join(', ') || 'nothing'}.`))}>
                    Save PDFs…
                  </button>
                </div>
              )}
            </>
          )}
        </fieldset>
        {progress && (
          <p role="status" data-testid="convert-progress">
            {progress}
          </p>
        )}
        {message && (
          <p role="status" data-testid="convert-message">
            {message}
          </p>
        )}
        {warnings.length > 0 && (
          <ul data-testid="convert-warnings" style={{ margin: 0, paddingLeft: 18 }}>
            {warnings.map((w, i) => (
              <li key={i}>{w}</li>
            ))}
          </ul>
        )}
      </div>
    </Dialog>
  );
}
