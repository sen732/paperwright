import { useCallback, useEffect, useRef, useState } from 'react';
import type { PdfaAction, PdfaFinding, PdfaProfile, PdfaReport } from '../../engine/edit';
import { Dialog } from './Dialog';

const PROFILES: Array<{ id: PdfaProfile; label: string }> = [
  { id: 'pdfa2b', label: 'PDF/A-2b requirements' },
  { id: 'pdfa2u', label: 'PDF/A-2u requirements' },
  { id: 'pdfa3b', label: 'PDF/A-3b requirements' },
  { id: 'pdfa1b', label: 'PDF/A-1b requirements' },
];
const label = (s: PdfaFinding['severity']): string => (s === 'error' ? 'Error' : s === 'warning' ? 'Warning' : 'Note');

const BUTTONS: Record<NonNullable<PdfaFinding['fix']>, { action: PdfaAction; text: string; done: string; hint?: string }> = {
  metadata: { action: { type: 'sync-metadata' }, text: 'Make metadata agree', done: 'The XMP metadata now agrees with the document information.' },
  'file-id': { action: { type: 'file-id' }, text: 'Add file identifier', done: 'File identifier added.' },
  annotations: { action: { type: 'annotations' }, text: 'Fix annotation flags', done: 'Annotation flags fixed.' },
  actions: { action: { type: 'strip-actions' }, text: 'Remove forbidden actions', done: 'Forbidden actions removed.', hint: 'Removes JavaScript, program launches, sound, movies, form reset/import and other actions PDF/A does not allow. Links to pages and web addresses stay.' },
  'output-intent': { action: { type: 'srgb-intent' }, text: 'Add sRGB output intent', done: 'sRGB output intent recorded.', hint: 'For RGB content only. For CMYK, use Preflight to record the profile of your printing condition.' },
  'embedded-files': { action: { type: 'remove-embedded-files' }, text: 'Remove attachments', done: 'Attachments removed.', hint: 'The attached files are removed from the document.' },
};

export function pdfaAsText(r: PdfaReport): string {
  return [
    `Paperwright PDF/A inspection (${PROFILES.find((p) => p.id === r.profile)?.label}) — not a conformance result`,
    `PDF version: ${r.pdfVersion ?? 'unknown'}   The file says it is: ${r.claims ?? 'nothing about PDF/A'}`,
    '',
    ...(r.findings.length === 0 ? ['No findings.'] : r.findings.map((f) => `${label(f.severity)}${f.page !== undefined ? ` (page ${f.page + 1})` : ''}: ${f.message}`)),
    '',
    ...r.notes.map((n) => `Note: ${n}`),
    '',
    r.statement,
  ].join('\n');
}

export function PdfaDialog(props: { inspect(profile: PdfaProfile): Promise<PdfaReport>; apply(action: PdfaAction): Promise<boolean>; onClose(): void }) {
  const [profile, setProfile] = useState<PdfaProfile>('pdfa2b');
  const [report, setReport] = useState<PdfaReport | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const seq = useRef(0);

  const refresh = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const r = await props.inspect(profile);
      if (mine === seq.current) {
        setReport(r);
        setFailed(null);
      }
    } catch (e) {
      if (mine === seq.current) setFailed(e instanceof Error ? e.message : 'The document could not be checked.');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profile]);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  const run = async (actions: Array<{ action: PdfaAction; done: string }>): Promise<void> => {
    setBusy(true);
    setMessage('');
    try {
      let last = '';
      for (const a of actions) {
        const ok = await props.apply(a.action);
        if (!ok) {
          setMessage('That change could not be made. The document was left as it was.');
          await refresh();
          return;
        }
        last = a.done;
      }
      setMessage(last);
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  const fixes = report ? [...new Set(report.findings.filter((f) => f.severity !== 'info' && f.fix).map((f) => f.fix as NonNullable<PdfaFinding['fix']>))] : [];
  const safeFixes = fixes.filter((f) => f === 'metadata' || f === 'file-id' || f === 'annotations');
  const errors = report?.errors ?? 0;

  return (
    <Dialog
      title="PDF/A"
      testId="pdfa-dialog"
      onCancel={props.onClose}
      actions={
        <>
          <button type="button" disabled={!report} onClick={() => report && void navigator.clipboard?.writeText(pdfaAsText(report)).then(() => setMessage('Report copied.'), () => setMessage('The report could not be copied.'))}>
            Copy report
          </button>
          <button type="button" data-autofocus onClick={props.onClose}>Close</button>
        </>
      }
    >
      <div style={{ maxHeight: '68vh', overflow: 'auto' }}>
        <label>
          Check against
          <select aria-label="PDF/A level" value={profile} onChange={(e) => setProfile(e.target.value as PdfaProfile)}>
            {PROFILES.map((p) => (
              <option key={p.id} value={p.id}>{p.label}</option>
            ))}
          </select>
        </label>
        {failed && <p className="pw-hint">{failed}</p>}
        {!report && !failed && <p className="pw-hint">Checking the document…</p>}
        {report && (
          <>
            <p data-testid="pdfa-summary">
              {errors} requirement{errors === 1 ? '' : 's'} not met · {report.findings.filter((f) => f.severity === 'warning').length} warning{report.findings.filter((f) => f.severity === 'warning').length === 1 ? '' : 's'} · PDF {report.pdfVersion ?? '?'}
              {report.claims ? ` · the file says it is ${report.claims}` : ''}
            </p>
            <p className="pw-hint" data-testid="pdfa-statement">{report.statement}</p>
            <div aria-live="polite" className="pw-hint" data-testid="pdfa-message">{message}</div>
            {safeFixes.length > 0 && (
              <p>
                <button type="button" disabled={busy} onClick={() => void run(safeFixes.map((f) => ({ action: BUTTONS[f].action, done: 'Metadata, file identifier and annotation flags prepared.' })))}>
                  Prepare what can be prepared safely
                </button>
                <span className="pw-hint"> Makes the metadata agree, adds a file identifier and fixes annotation flags. Nothing visible changes. It does not make the file PDF/A and never adds the PDF/A identification.</span>
              </p>
            )}
            <h3>Findings</h3>
            {report.findings.length === 0 && <p className="pw-hint">None of the checks Paperwright makes found a problem. That does not make the file PDF/A: validate it with veraPDF.</p>}
            <ul style={{ listStyle: 'none', padding: 0 }}>
              {report.findings.map((f) => (
                <li key={f.id} data-testid="pdfa-finding" data-code={f.code} data-severity={f.severity}>
                  <strong>{label(f.severity)}</strong>
                  {f.page !== undefined && <span className="pw-hint"> · page {f.page + 1}</span>}
                  <div>{f.message}</div>
                  {f.fix && f.severity !== 'info' && (
                    <div>
                      <button type="button" disabled={busy} onClick={() => void run([{ action: BUTTONS[f.fix as NonNullable<PdfaFinding['fix']>].action, done: BUTTONS[f.fix as NonNullable<PdfaFinding['fix']>].done }])}>
                        {BUTTONS[f.fix].text}
                      </button>
                      {BUTTONS[f.fix].hint && <span className="pw-hint"> {BUTTONS[f.fix].hint}</span>}
                    </div>
                  )}
                </li>
              ))}
            </ul>
            <h3>What this does not cover</h3>
            <ul>{report.notes.map((n) => <li key={n}>{n}</li>)}</ul>
          </>
        )}
      </div>
    </Dialog>
  );
}
