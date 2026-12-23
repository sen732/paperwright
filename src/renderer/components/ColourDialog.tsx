import { useEffect, useRef, useState } from 'react';
import type { ColourAction, ColourConvertReport } from '../../engine/edit';
import { Dialog } from './Dialog';
import { fileButton } from './file-button';

type Options = Omit<ColourAction, 'type' | 'identifier'>;

export function colourReportAsText(r: ColourConvertReport, profileName: string): string {
  return [`Paperwright RGB to CMYK report (profile: ${profileName})`, ...r.messages].join('\n');
}

export function ColourDialog(props: {
  inspect(options: { profile: Uint8Array; intent: 'perceptual' | 'relative'; blackPointCompensation: boolean; preserveBlackAndWhite: boolean }): Promise<ColourConvertReport>;
  apply(action: ColourAction): Promise<boolean>;
  onClose(): void;
}) {
  const [profile, setProfile] = useState<{ name: string; bytes: Uint8Array } | null>(null);
  const [intent, setIntent] = useState<'perceptual' | 'relative'>('relative');
  const [bpc, setBpc] = useState(true);
  const [keep, setKeep] = useState(true);
  const [outputIntent, setOutputIntent] = useState(false);
  const [report, setReport] = useState<ColourConvertReport | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [result, setResult] = useState<string[] | null>(null);
  const seq = useRef(0);

  useEffect(() => {
    if (!profile) return;
    const mine = ++seq.current;
    setReport(null);
    setFailed(null);
    props
      .inspect({ profile: profile.bytes, intent, blackPointCompensation: bpc, preserveBlackAndWhite: keep })
      .then((r) => mine === seq.current && setReport(r))
      .catch((e: unknown) => mine === seq.current && setFailed(e instanceof Error ? e.message : 'The document could not be examined.'));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profile, intent, bpc, keep]);

  const options: Options | null = profile ? { profile: profile.bytes, intent, blackPointCompensation: intent === 'relative' && bpc, preserveBlackAndWhite: keep, setOutputIntent: outputIntent } : null;

  return (
    <Dialog
      title="Convert RGB to CMYK"
      testId="colour-dialog"
      onCancel={props.onClose}
      actions={
        <>
          <button type="button" disabled={!report} onClick={() => report && profile && void navigator.clipboard?.writeText(colourReportAsText(result ? { ...report, messages: result } : report, profile.name)).then(() => setMessage('Report copied.'), () => setMessage('The report could not be copied.'))}>
            Copy report
          </button>
          <button type="button" data-autofocus onClick={props.onClose}>Close</button>
        </>
      }
    >
      <div style={{ maxHeight: '68vh', overflow: 'auto' }}>
        <p className="pw-hint">Converts the colours of the whole document through an ICC profile you choose (for example the profile of your printer or press). Text, shapes, positions and structure are not changed. Everything that cannot be converted is listed and stays as it is.</p>
        <label className="pw-file-button" {...fileButton()}>
          <span>{profile ? `Profile: ${profile.name}` : 'Choose a CMYK ICC profile…'}</span>
          <input
            type="file"
            aria-label="CMYK output profile"
            accept=".icc,.icm"
            hidden
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = '';
              if (!file) return;
              if (file.size > 16 * 1024 * 1024) return setMessage('That profile is too large.');
              void file.arrayBuffer().then((b) => {
                setResult(null);
                setProfile({ name: file.name, bytes: new Uint8Array(b) });
              });
            }}
          />
        </label>
        <label>
          Rendering intent
          <select aria-label="Rendering intent" value={intent} onChange={(e) => setIntent(e.target.value as 'perceptual' | 'relative')}>
            <option value="relative">Relative colorimetric</option>
            <option value="perceptual">Perceptual</option>
          </select>
        </label>
        <label>
          <input type="checkbox" checked={intent === 'relative' && bpc} disabled={intent !== 'relative'} onChange={(e) => setBpc(e.target.checked)} /> Black point compensation
        </label>
        <label>
          <input type="checkbox" checked={keep} onChange={(e) => setKeep(e.target.checked)} /> Keep pure black as black ink only, and white as no ink
        </label>
        <label>
          <input type="checkbox" checked={outputIntent} onChange={(e) => setOutputIntent(e.target.checked)} /> Also record the profile as the output intent
        </label>
        {failed && <p data-testid="colour-failed">{failed}</p>}
        {profile && !report && !failed && <p className="pw-hint">Examining the document…</p>}
        <div aria-live="polite" className="pw-hint" data-testid="colour-message">{message}</div>
        {report && (
          <>
            <h3>{result ? 'Result' : 'What would be converted'}</h3>
            <ul data-testid="colour-summary" style={{ paddingLeft: '1.2em' }}>
              {(result ?? report.messages).map((m, i) => (
                <li key={i} style={{ whiteSpace: 'pre-wrap', listStyle: 'none', marginLeft: m.startsWith('  ') ? '1em' : 0 }}>{m.trim()}</li>
              ))}
            </ul>
            {!report.complete && (
              <p className="pw-hint" data-testid="colour-incomplete">
                The document will not be completely CMYK afterwards. The remaining RGB content is listed above. Paperwright does not yet convert JPEG 2000 or unusual JPEG pictures, mesh shadings, uncoloured patterns, or compressed inline pictures.
              </p>
            )}
            <button
              type="button"
              disabled={busy || !options}
              onClick={() => {
                if (!options) return;
                setBusy(true);
                setMessage('');
                const action: ColourAction = { type: 'rgb-to-cmyk', ...options, ...(profile ? { identifier: profile.name.replace(/\.(icc|icm)$/i, '') } : {}) };
                void props
                  .apply(action)
                  .then((ok) => {
                    if (!ok) return setMessage('The conversion could not be made. The document was left as it was.');
                    setResult(report.messages.map((m) => m.replace(/^Would convert/, 'Converted')));
                    setMessage(report.complete ? 'Converted. Use Undo to go back.' : 'Converted, but not completely: see the list above. Use Undo to go back.');
                  })
                  .finally(() => setBusy(false));
              }}
            >
              Convert to CMYK
            </button>
          </>
        )}
        <h3>What this does not do</h3>
        <ul>
          <li>It does not make a PDF/X or PDF/A file, and nothing here is a conformance result.</li>
          <li>Baseline and progressive JPEG pictures are decoded and stored losslessly in CMYK (the file gets larger; the picture is not re-compressed with loss). JPEG 2000 and unusual JPEG pictures, mesh and function-based shadings, uncoloured patterns and compressed inline pictures are not converted. They are listed when found.</li>
          <li>Colours are converted as the profile's tables give them; colours outside the printer's range are brought inside it, so strong greens and blues can look duller.</li>
        </ul>
      </div>
    </Dialog>
  );
}
