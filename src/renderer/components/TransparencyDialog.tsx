import { useEffect, useRef, useState } from 'react';
import type { TransparencyReport } from '../../engine/edit';
import { Dialog } from './Dialog';

export function TransparencyDialog(props: {
  pageCount: number;
  currentPage: number;
  inspect(pages: number[] | null, dpi: number): Promise<TransparencyReport>;
  apply(pages: number[] | null, dpi: number, progress: (done: number, total: number) => void): Promise<{ ok: boolean; messages: string[] }>;
  onClose(): void;
}) {
  const [scope, setScope] = useState<'all' | 'current'>('all');
  const [dpi, setDpi] = useState(300);
  const [report, setReport] = useState<TransparencyReport | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState('');
  const [result, setResult] = useState<string[] | null>(null);
  const seq = useRef(0);
  const pages = scope === 'all' ? null : [props.currentPage - 1];
  useEffect(() => {
    const mine = ++seq.current;
    setReport(null);
    setFailed(null);
    props
      .inspect(pages, dpi)
      .then((r) => mine === seq.current && setReport(r))
      .catch((e: unknown) => mine === seq.current && setFailed(e instanceof Error ? e.message : 'The document could not be examined.'));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope, dpi]);
  const affected = report?.pages.filter((p) => p.paints.length > 0 && !p.refusal) ?? [];
  const regions = affected.reduce((n, p) => n + p.regions.length, 0);
  return (
    <Dialog title="Flatten transparency" testId="transparency-dialog" onCancel={props.onClose} actions={<button type="button" data-autofocus onClick={props.onClose}>Close</button>}>
      <div style={{ maxHeight: '68vh', overflow: 'auto' }}>
        <p className="pw-hint">
          Replaces transparent painting (opacity below 100 %, blend modes, soft masks, pictures with soft masks) by a picture of how the page looks there. Text and shapes that are not transparent stay as they are, and translucent text stays findable as invisible text.
        </p>
        <label>
          Pages{' '}
          <select aria-label="Pages to flatten" value={scope} onChange={(e) => setScope(e.target.value as 'all' | 'current')}>
            <option value="all">All pages that use transparency</option>
            <option value="current">Current page ({props.currentPage}) only</option>
          </select>
        </label>
        <label>
          Resolution of the pictures{' '}
          <select aria-label="Resolution" value={dpi} onChange={(e) => setDpi(Number(e.target.value))}>
            <option value={150}>150 dpi (small)</option>
            <option value={300}>300 dpi</option>
            <option value={600}>600 dpi (large)</option>
          </select>
        </label>
        {failed && <p data-testid="transparency-failed">{failed}</p>}
        {!report && !failed && <p className="pw-hint">Examining the pages…</p>}
        {report && (
          <>
            <h3>{result ? 'Result' : 'What was found'}</h3>
            <ul data-testid="transparency-summary" style={{ paddingLeft: '1.2em' }}>
              {(result ?? report.messages).map((m, i) => (
                <li key={i} style={{ whiteSpace: 'pre-wrap', listStyle: 'none' }}>{m}</li>
              ))}
              {!result &&
                affected.map((p) => (
                  <li key={p.page} style={{ listStyle: 'none' }}>
                    Page {p.page + 1}: {p.paints.length} object{p.paints.length === 1 ? '' : 's'} ({[...new Set(p.paints.flatMap((q) => q.reasons))].join(', ')}) → {p.regions.length} picture{p.regions.length === 1 ? '' : 's'} ({p.regions.map((r) => `${r.width}×${r.height} px at ${r.dpi} dpi`).join(', ')}).
                  </li>
                ))}
            </ul>
            <button
              type="button"
              data-testid="transparency-apply"
              disabled={busy || regions === 0}
              onClick={() => {
                setBusy(true);
                setProgress('');
                void props
                  .apply(pages, dpi, (done, total) => setProgress(`Drawing picture ${done} of ${total}…`))
                  .then((r) => {
                    setResult(r.ok ? r.messages : ['Flattening could not be completed. The document was left as it was.']);
                    setProgress('');
                  })
                  .catch((e: unknown) => setProgress(e instanceof Error ? e.message : 'Flattening failed. The document was left as it was.'))
                  .finally(() => setBusy(false));
              }}
            >
              Flatten transparency
            </button>
            <div aria-live="polite" className="pw-hint" data-testid="transparency-progress">{progress}</div>
          </>
        )}
        <h3>What this changes</h3>
        <ul>
          <li>Where transparency was used, everything painted so far in that area becomes a picture at the resolution you choose; the vector originals stay underneath, covered by it.</li>
          <li>A transparent drawing group loses its searchable text; colours in the pictures are device RGB (use Colour to CMYK first if the result must be CMYK, then flatten).</li>
          <li>Annotations (comments, stamps) that are transparent are not flattened; they are counted above. Use Undo to go back.</li>
          <li>This is not a PDF/A or PDF/X conformance step, and nothing here is a conformance result.</li>
        </ul>
      </div>
    </Dialog>
  );
}
