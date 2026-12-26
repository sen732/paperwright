import { useCallback, useEffect, useRef, useState } from 'react';
import type { PreflightFinding, PreflightProfile, PreflightReport } from '../../engine/edit';
import type { PrintAction } from '../../engine/edit/print';
import { Dialog } from './Dialog';
import { fileButton } from './file-button';

const PT = 72 / 25.4;
const mm = (pt: number): string => String(Math.round((pt / PT) * 100) / 100);
const PROFILES: Array<{ id: PreflightProfile; label: string }> = [
  { id: 'print', label: 'General print' },
  { id: 'pdfx1a', label: 'PDF/X-1a requirements' },
  { id: 'pdfx3', label: 'PDF/X-3 requirements' },
  { id: 'pdfx4', label: 'PDF/X-4 requirements' },
];
/** The tool that deals with a finding, named next to it. */
const TOOL: Record<string, string> = {
  'rgb-colour': '“Colour to CMYK…” converts RGB colours.',
  'transparency': '“Flatten transparency…” removes it.',
  'form-fields': '“Flatten form” draws the fields into the pages.',
  'annotations-print': '“Flatten comments” draws them into the pages.',
  'no-output-intent': 'Record one under “Output intent” below.',
  'no-pdfx-intent': 'Record one under “Output intent” below.',
};
/** What "Prepare for PDF/X" takes care of. */
const PREPARED = new Set(['no-title', 'trapped-unset', 'no-trim-box', 'no-file-id', 'javascript', 'embedded-files']);
const label = (s: PreflightFinding['severity']): string => (s === 'error' ? 'Error' : s === 'warning' ? 'Warning' : 'Note');

export function preflightAsText(r: PreflightReport): string {
  const lines = [
    `Paperwright preflight report (${PROFILES.find((p) => p.id === r.profile)?.label}) — inspection only`,
    `Pages: ${r.pageCount}   PDF version: ${r.pdfVersion ?? 'unknown'}   Identifies itself as: ${r.claimsPdfX ?? 'nothing'}`,
    '',
    ...(r.findings.length === 0 ? ['No findings.'] : r.findings.map((f) => `${label(f.severity)}${f.page !== undefined ? ` (page ${f.page + 1})` : ''}: ${f.message}`)),
    '',
    'Fonts:',
    ...r.inventory.fonts.map((f) => `- ${f.name} (${f.subtype}) ${f.embedded ? 'embedded' : 'NOT embedded'}${f.subset ? ', subset' : ''}`),
    '',
    'Colour: ' + (r.inventory.colourFamilies.map((c) => c.family).join(', ') || 'none found'),
    'Spot colours: ' + (r.inventory.spotColours.map((s) => s.name).join(', ') || 'none'),
    'Output intents: ' + (r.inventory.outputIntents.map((i) => `${i.subtype} ${i.identifier}`).join('; ') || 'none'),
    ...r.notes.map((n) => `Note: ${n}`),
    '',
    r.statement,
  ];
  return lines.join('\n');
}

export function PreflightDialog(props: {
  inspect(profile: PreflightProfile, minDpi: number, maxInk: number): Promise<PreflightReport>;
  apply(action: PrintAction): Promise<boolean>;
  /** Everything that preparing for PDF/X can do without changing how a page looks, as one step. */
  prepare(options: { title: string; trapped: 'True' | 'False' }): Promise<boolean>;
  documentName: string;
  onClose(): void;
}) {
  const [profile, setProfile] = useState<PreflightProfile>('print');
  const [minDpi, setMinDpi] = useState(150);
  const [maxInk, setMaxInk] = useState(300);
  const [report, setReport] = useState<PreflightReport | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [trimInset, setTrimInset] = useState({ left: '0', bottom: '0', right: '0', top: '0' });
  const [bleedMm, setBleedMm] = useState('3');
  const [bleedMode, setBleedMode] = useState<'boxes' | 'enlarge'>('enlarge');
  const [trimMarks, setTrimMarks] = useState(true);
  const [registration, setRegistration] = useState(true);
  const [bars, setBars] = useState(false);
  const [markColour, setMarkColour] = useState<'registration' | 'black'>('registration');
  const [intent, setIntent] = useState<{ name: string; bytes: Uint8Array } | null>(null);
  const [intentStandard, setIntentStandard] = useState<'GTS_PDFX' | 'GTS_PDFA1' | 'ISO_PDFE1'>('GTS_PDFX');
  const [intentId, setIntentId] = useState('');
  const [intentInfo, setIntentInfo] = useState('');
  const [trapped, setTrapped] = useState<'True' | 'False' | 'Unknown'>('False');
  const [title, setTitle] = useState(props.documentName.replace(/\.pdf$/i, ''));
  const seq = useRef(0);

  const refresh = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const r = await props.inspect(profile, minDpi, maxInk);
      if (mine === seq.current) {
        setReport(r);
        setFailed(null);
      }
    } catch (e) {
      if (mine === seq.current) setFailed(e instanceof Error ? e.message : 'The document could not be checked.');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profile, minDpi, maxInk]);
  useEffect(() => {
    const t = setTimeout(() => void refresh(), 150);
    return () => clearTimeout(t);
  }, [refresh]);

  const run = async (action: PrintAction | 'prepare', done: string): Promise<void> => {
    setBusy(true);
    setMessage('');
    try {
      const ok = await (action === 'prepare' ? props.prepare({ title: title.trim(), trapped: trapped === 'True' ? 'True' : 'False' }) : props.apply(action));
      setMessage(ok ? done : 'That change could not be made. The document was left as it was.');
      await refresh();
    } finally {
      setBusy(false);
    }
  };
  const num = (s: string): number => Number(s.replace(',', '.'));
  const page1 = report?.pages[0];
  const errors = report?.findings.filter((f) => f.severity === 'error').length ?? 0;
  const has = (code: string): boolean => report?.findings.some((f) => f.code === code) ?? false;
  const preparable = profile !== 'print' && (report?.findings.some((f) => PREPARED.has(f.code)) ?? false);
  const warnings = report?.findings.filter((f) => f.severity === 'warning').length ?? 0;

  return (
    <Dialog
      title="Preflight and print production"
      testId="preflight-dialog"
      onCancel={props.onClose}
      actions={
        <>
          <button type="button" disabled={!report} onClick={() => report && void navigator.clipboard?.writeText(preflightAsText(report)).then(() => setMessage('Report copied.'), () => setMessage('The report could not be copied.'))}>
            Copy report
          </button>
          <button type="button" data-autofocus onClick={props.onClose}>Close</button>
        </>
      }
    >
      <div style={{ maxHeight: '68vh', overflow: 'auto' }} data-testid="pf-body">
        <div className="pw-grid2">
          <label>
            Check against
            <select aria-label="Preflight profile" value={profile} onChange={(e) => setProfile(e.target.value as PreflightProfile)}>
              {PROFILES.map((p) => (
                <option key={p.id} value={p.id}>{p.label}</option>
              ))}
            </select>
          </label>
          <label>
            Minimum picture resolution (ppi)
            <input type="number" aria-label="Minimum resolution" min={36} max={1200} value={minDpi} onChange={(e) => setMinDpi(Math.max(36, Math.min(1200, Number(e.target.value) || 150)))} />
          </label>
          <label>
            Maximum total ink (%)
            <input type="number" aria-label="Maximum ink" min={100} max={400} value={maxInk} onChange={(e) => setMaxInk(Math.max(100, Math.min(400, Number(e.target.value) || 300)))} />
          </label>
        </div>
        {failed && <p className="pw-hint">{failed}</p>}
        {!report && !failed && <p className="pw-hint">Checking the document…</p>}
        {report && (
          <>
            <p data-testid="pf-summary">
              {errors} error{errors === 1 ? '' : 's'} · {warnings} warning{warnings === 1 ? '' : 's'} · {report.pageCount} page{report.pageCount === 1 ? '' : 's'} · PDF {report.pdfVersion ?? '?'}
              {report.claimsPdfX ? ` · the file says it is ${report.claimsPdfX}` : ''}
            </p>
            <p className="pw-hint" data-testid="pf-statement">{report.statement}</p>
            <div aria-live="polite" className="pw-hint" data-testid="pf-message">{message}</div>

            {preparable && (
              <div data-testid="pf-prepare">
                {has('no-title') && (
                  <label>
                    Document title
                    <input aria-label="Document title" value={title} maxLength={300} onChange={(e) => setTitle(e.target.value)} />
                  </label>
                )}
                <button type="button" disabled={busy || (has('no-title') && title.trim() === '')} onClick={() => void run('prepare', 'Title, trapped flag, trim boxes, file identifier and metadata are prepared. The findings below are what is left.')}>
                  Prepare for PDF/X
                </button>
                <span className="pw-hint"> Sets what is missing: title, trapped flag, trim box (the visible page), file identifier, metadata.{has('embedded-files') || has('javascript') ? ' Removes the attachments, scripts and other actions, which print files may not have.' : ''} The pages look the same. It does not make the file PDF/X and never adds the PDF/X identification.</span>
              </div>
            )}
            <h3>Findings</h3>
            {report.findings.length === 0 && <p className="pw-hint">Nothing was found by these checks. That does not make the file ready for print: ask your printer for their requirements.</p>}
            <ul style={{ listStyle: 'none', padding: 0 }}>
              {report.findings.map((f) => (
                <li key={f.id} data-testid="pf-finding" data-code={f.code} data-severity={f.severity}>
                  <strong>{label(f.severity)}</strong>
                  {f.page !== undefined && <span className="pw-hint"> · page {f.page + 1}</span>}
                  <div>{f.message}</div>
                  {profile !== 'print' && TOOL[f.code] && <div className="pw-hint">{TOOL[f.code]}</div>}
                </li>
              ))}
            </ul>

            <h3>Prepare for print</h3>
            <details data-testid="pf-bleed">
              <summary>Trim and bleed</summary>
              {page1 && <p className="pw-hint">Page 1: page {mm(page1.media.x1 - page1.media.x0)} × {mm(page1.media.y1 - page1.media.y0)} mm{page1.trim ? `, trim ${mm(page1.trim.x1 - page1.trim.x0)} × ${mm(page1.trim.y1 - page1.trim.y0)} mm` : ', no trim box'}{page1.bleedAmounts ? `, bleed ${mm(Math.min(page1.bleedAmounts.left, page1.bleedAmounts.bottom, page1.bleedAmounts.right, page1.bleedAmounts.top))} mm` : ', no bleed box'}.</p>}
              <div className="pw-grid2">
                {(['left', 'bottom', 'right', 'top'] as const).map((side) => (
                  <label key={side}>
                    Trim inset, {side} (mm)
                    <input aria-label={`Trim inset ${side}`} value={trimInset[side]} onChange={(e) => setTrimInset({ ...trimInset, [side]: e.target.value })} />
                  </label>
                ))}
              </div>
              <button
                type="button"
                disabled={busy || !page1 || ![trimInset.left, trimInset.bottom, trimInset.right, trimInset.top].every((v) => Number.isFinite(num(v)) && num(v) >= 0)}
                onClick={() =>
                  page1 &&
                  void run(
                    { type: 'set-boxes', pages: 'all', boxes: { trim: { x0: page1.media.x0 + num(trimInset.left) * PT, y0: page1.media.y0 + num(trimInset.bottom) * PT, x1: page1.media.x1 - num(trimInset.right) * PT, y1: page1.media.y1 - num(trimInset.top) * PT } } },
                    'Trim box set on every page.',
                  )
                }
              >
                Set trim box
              </button>
              <div className="pw-grid2">
                <label>
                  Bleed (mm)
                  <input aria-label="Bleed" value={bleedMm} onChange={(e) => setBleedMm(e.target.value)} />
                </label>
                <label>
                  How
                  <select aria-label="Bleed method" value={bleedMode} onChange={(e) => setBleedMode(e.target.value as 'boxes' | 'enlarge')}>
                    <option value="enlarge">Make the page larger around the trim</option>
                    <option value="boxes">Set the bleed box only (the page already has room)</option>
                  </select>
                </label>
              </div>
              <p className="pw-hint">Paperwright sets the boxes; it cannot draw artwork beyond the trim. Extend backgrounds and pictures to the bleed in the source application.</p>
              <button type="button" disabled={busy || !(num(bleedMm) > 0)} onClick={() => void run({ type: 'set-bleed', pages: 'all', amount: num(bleedMm) * PT, mode: bleedMode }, 'Bleed defined.')}>
                Define bleed
              </button>
            </details>
            <details data-testid="pf-marks">
              <summary>Printer marks</summary>
              <label><input type="checkbox" checked={trimMarks} onChange={(e) => setTrimMarks(e.target.checked)} /> Trim marks</label>
              <label><input type="checkbox" checked={registration} onChange={(e) => setRegistration(e.target.checked)} /> Registration marks</label>
              <label><input type="checkbox" checked={bars} onChange={(e) => setBars(e.target.checked)} /> Colour bars</label>
              <label>
                Colour of marks
                <select aria-label="Mark colour" value={markColour} onChange={(e) => setMarkColour(e.target.value as 'registration' | 'black')}>
                  <option value="registration">Registration (prints on every plate)</option>
                  <option value="black">Black only</option>
                </select>
              </label>
              <p className="pw-hint">The marks are drawn outside the bleed. The page is enlarged to hold them if it has no room; its own content is not changed.</p>
              <button type="button" disabled={busy || !(trimMarks || registration || bars)} onClick={() => void run({ type: 'add-marks', pages: 'all', trimMarks, registration, colourBars: bars, colour: markColour }, 'Printer marks added.')}>
                Add marks
              </button>
            </details>
            <details data-testid="pf-intent">
              <summary>Output intent (printing condition)</summary>
              <label className="pw-file-button" {...fileButton()}>
                <span>{intent ? `Profile: ${intent.name}` : 'Choose an ICC profile…'}</span>
                <input
                  type="file"
                  aria-label="ICC profile"
                  accept=".icc,.icm"
                  hidden
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = '';
                    if (!file) return;
                    if (file.size > 16 * 1024 * 1024) return setMessage('That profile is too large.');
                    void file.arrayBuffer().then((b) => {
                      setIntent({ name: file.name, bytes: new Uint8Array(b) });
                      if (!intentId) setIntentId(file.name.replace(/\.(icc|icm)$/i, ''));
                    });
                  }}
                />
              </label>
              <label>
                Standard
                <select aria-label="Output intent type" value={intentStandard} onChange={(e) => setIntentStandard(e.target.value as typeof intentStandard)}>
                  <option value="GTS_PDFX">Print (GTS_PDFX)</option>
                  <option value="GTS_PDFA1">Archive (GTS_PDFA1)</option>
                  <option value="ISO_PDFE1">Engineering (ISO_PDFE1)</option>
                </select>
              </label>
              <label>
                Condition identifier
                <input aria-label="Output condition identifier" placeholder="FOGRA39" value={intentId} onChange={(e) => setIntentId(e.target.value)} />
              </label>
              <label>
                Description
                <input aria-label="Output condition description" value={intentInfo} onChange={(e) => setIntentInfo(e.target.value)} />
              </label>
              <p className="pw-hint">This records which printing condition the file was prepared for. It does not convert any colour, and it does not make the file PDF/X.</p>
              <button type="button" disabled={busy || !intent || intentId.trim() === ''} onClick={() => intent && void run({ type: 'set-output-intent', standard: intentStandard, profile: intent.bytes, identifier: intentId.trim(), ...(intentInfo.trim() ? { info: intentInfo.trim() } : {}) }, 'Output intent recorded.')}>
                Record output intent
              </button>
              {report.inventory.outputIntents.length > 0 && (
                <button type="button" disabled={busy} onClick={() => void run({ type: 'remove-output-intents' }, 'Output intents removed.')}>
                  Remove output intents
                </button>
              )}
            </details>
            <details data-testid="pf-trapped">
              <summary>Trapping flag</summary>
              <label>
                Trapped
                <select aria-label="Trapped" value={trapped} onChange={(e) => setTrapped(e.target.value as typeof trapped)}>
                  <option value="False">False (not trapped)</option>
                  <option value="True">True (trapped)</option>
                  <option value="Unknown">Unknown</option>
                </select>
              </label>
              <p className="pw-hint">This only records whether trapping was done elsewhere; Paperwright applies no trapping.</p>
              <button type="button" disabled={busy} onClick={() => void run({ type: 'set-trapped', value: trapped }, 'Trapped flag set.')}>
                Set
              </button>
            </details>

            <h3>What the file contains</h3>
            <details data-testid="pf-fonts" open>
              <summary>Fonts ({report.inventory.fonts.length})</summary>
              <ul>
                {report.inventory.fonts.map((f) => (
                  <li key={f.name + f.pages.join()}>
                    {f.name} — {f.subtype}, {f.embedded ? (f.subset ? 'embedded subset' : 'embedded') : 'not embedded'}{f.restricted ? ', embedding restricted' : ''} · pages {f.pages.map((p) => p + 1).join(', ')}
                  </li>
                ))}
                {report.inventory.fonts.length === 0 && <li className="pw-hint">No text found.</li>}
              </ul>
            </details>
            <details data-testid="pf-colour">
              <summary>Colour</summary>
              <ul>
                {report.inventory.colourFamilies.map((c) => (
                  <li key={c.family}>{c.family} · pages {c.pages.map((p) => p + 1).join(', ')}</li>
                ))}
                {report.inventory.spotColours.map((s) => (
                  <li key={s.name}>Spot colour {s.name} (alternate {s.alternate})</li>
                ))}
                {report.inventory.iccProfiles.map((p, i) => (
                  <li key={i}>ICC profile ({p.use}): {p.description || p.space} — {p.valid ? `${p.profileClass}, ${p.space}` : `not usable: ${p.problem}`}</li>
                ))}
                {report.inventory.maxInkPercent !== null && <li>Highest total ink found: {report.inventory.maxInkPercent} %</li>}
              </ul>
            </details>
            <details data-testid="pf-pages">
              <summary>Page boxes</summary>
              <table>
                <thead>
                  <tr><th>Page</th><th>Page size (mm)</th><th>Trim (mm)</th><th>Bleed (mm)</th></tr>
                </thead>
                <tbody>
                  {report.pages.slice(0, 200).map((g) => (
                    <tr key={g.page}>
                      <td>{g.page + 1}</td>
                      <td>{mm(g.media.x1 - g.media.x0)} × {mm(g.media.y1 - g.media.y0)}</td>
                      <td>{g.trim ? `${mm(g.trim.x1 - g.trim.x0)} × ${mm(g.trim.y1 - g.trim.y0)}` : '—'}</td>
                      <td>{g.bleedAmounts ? `${mm(g.bleedAmounts.left)} / ${mm(g.bleedAmounts.bottom)} / ${mm(g.bleedAmounts.right)} / ${mm(g.bleedAmounts.top)}` : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </details>
            {report.notes.length > 0 && (
              <>
                <h3>Not checked</h3>
                <ul>{report.notes.map((n) => <li key={n}>{n}</li>)}</ul>
              </>
            )}
          </>
        )}
      </div>
    </Dialog>
  );
}
