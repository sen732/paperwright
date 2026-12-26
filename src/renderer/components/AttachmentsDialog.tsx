import { useCallback, useEffect, useRef, useState } from 'react';
import type { AttachmentInfo, PortfolioInfo } from '../../engine/edit';
import { Dialog } from './Dialog';

const size = (n: number | null): string => (n === null ? '—' : n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

function shownDate(pdfDate: string | null): string {
  if (!pdfDate) return '—';
  const m = /^D:(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?/.exec(pdfDate);
  return m ? `${m[1]}-${m[2] ?? '01'}-${m[3] ?? '01'}${m[4] ? ` ${m[4]}:${m[5] ?? '00'}` : ''}` : pdfDate;
}

/**
 * The attached files of a document: list, details, add, save to disk and remove. Attachments are shown as data only; nothing is
 * opened or run, and files that look like programs say so before they are saved.
 */
export function AttachmentsDialog(props: {
  list(): Promise<AttachmentInfo[]>;
  /** Reads how the file presents itself as a portfolio, when it does. */
  portfolio?(): Promise<PortfolioInfo>;
  add(): Promise<string[]>;
  extract(ids: string[]): Promise<string[]>;
  remove(ids: string[]): Promise<boolean>;
  /** Presents the attached files as a portfolio (one of them first), or stops doing so. */
  setPortfolio(on: boolean, view: 'details' | 'tile', initial: string | null): Promise<boolean>;
  onClose(): void;
}) {
  const [items, setItems] = useState<AttachmentInfo[] | null>(null);
  const [portfolio, setPortfolio] = useState<PortfolioInfo | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [focus, setFocus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [messages, setMessages] = useState<string[]>([]);
  const [confirming, setConfirming] = useState(false);
  const seq = useRef(0);
  const refresh = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const l = await props.list();
      const p = props.portfolio ? await props.portfolio().catch(() => null) : null;
      if (mine !== seq.current) return;
      setItems(l);
      setPortfolio(p?.isPortfolio ? p : null);
      setFailed(null);
      setPicked((p) => new Set([...p].filter((id) => l.some((a) => a.id === id))));
      setFocus((f) => (f && l.some((a) => a.id === f) ? f : null));
    } catch (e) {
      if (mine === seq.current) setFailed(e instanceof Error ? e.message : 'The attachments could not be read.');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    void refresh();
  }, [refresh]);
  const run = async (task: () => Promise<string[]>): Promise<void> => {
    setBusy(true);
    setConfirming(false);
    try {
      setMessages(await task());
    } catch (e) {
      setMessages([e instanceof Error ? e.message : 'That did not work.']);
    } finally {
      setBusy(false);
      await refresh();
    }
  };
  const columns = (portfolio?.fields ?? []).filter((f) => f.visible && !['F', 'Desc', 'Size', 'CreationDate', 'ModDate', 'CompressedSize'].includes(f.key));
  const chosen = (items ?? []).filter((a) => picked.has(a.id));
  const detail = (items ?? []).find((a) => a.id === focus) ?? null;
  const toggle = (id: string): void =>
    setPicked((p) => {
      const n = new Set(p);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  return (
    <Dialog title="Attachments" testId="attachments-dialog" onCancel={props.onClose} actions={<button type="button" data-autofocus onClick={props.onClose}>Close</button>}>
      <div style={{ maxHeight: '70vh', overflow: 'auto', minWidth: '34em' }}>
        {portfolio && (
          <p data-testid="attachments-portfolio" role="note">
            This PDF is a <strong>portfolio</strong>: its content is the files below{portfolio.view === 'tile' ? ' (a portfolio reader shows them as tiles)' : portfolio.view === 'hidden' ? ' (a portfolio reader hides the list)' : ''}.
            {portfolio.initial ? ` A portfolio reader opens “${portfolio.initial}” first.` : ''} Paperwright lists the files with their columns and saves them.
          </p>
        )}
        <p className="pw-hint">Files stored inside this PDF. Paperwright never opens or runs them; “Save…” writes the bytes to a place you choose.</p>
        {failed && <p data-testid="attachments-failed">{failed}</p>}
        {!items && !failed && <p className="pw-hint">Reading the attachments…</p>}
        {items && items.length === 0 && <p data-testid="attachments-empty">This document has no attachments.</p>}
        {items && items.length > 0 && (
          <table data-testid="attachments-table" style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead>
              <tr>
                <th scope="col"><span className="pw-sr-only">Select</span></th>
                <th scope="col" style={{ textAlign: 'left' }}>Name</th>
                <th scope="col" style={{ textAlign: 'right' }}>Size</th>
                <th scope="col" style={{ textAlign: 'left' }}>Where</th>
                <th scope="col" style={{ textAlign: 'left' }}>Modified</th>
                {columns.map((f) => (
                  <th key={f.key} scope="col" style={{ textAlign: 'left' }} data-testid="portfolio-column">{f.name}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {items.map((a) => (
                <tr key={a.id} data-testid="attachment-row" aria-selected={focus === a.id} style={{ background: focus === a.id ? 'rgba(80,120,200,0.18)' : undefined, cursor: 'pointer' }} onClick={() => setFocus(a.id)}>
                  <td>
                    <input type="checkbox" aria-label={`Select ${a.fileName}`} checked={picked.has(a.id)} onClick={(e) => e.stopPropagation()} onChange={() => toggle(a.id)} />
                  </td>
                  <td>
                    {a.fileName}
                    {a.risky && <span title="This looks like a program or macro file" aria-label="warning: looks like a program"> ⚠</span>}
                    {a.problem && <span title={a.problem} aria-label="problem"> ✖</span>}
                  </td>
                  <td style={{ textAlign: 'right' }}>{size(a.actualSize ?? a.declaredSize)}</td>
                  <td>{a.source === 'document' ? 'Document' : `Page ${a.page}`}</td>
                  <td>{shownDate(a.modified)}</td>
                  {columns.map((f) => (
                    <td key={f.key}>{portfolio?.values[a.id]?.[f.key] ?? ''}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {detail && (
          <dl data-testid="attachment-detail" style={{ marginTop: '0.8em' }}>
            <dt>File name</dt><dd>{detail.fileName}</dd>
            {detail.description && (<><dt>Description</dt><dd>{detail.description}</dd></>)}
            <dt>Type</dt><dd>{detail.mime || 'not stated'}</dd>
            <dt>Size</dt><dd>{detail.actualSize === null ? 'unknown' : `${detail.actualSize.toLocaleString('en-US')} bytes`}{detail.declaredSize !== null && detail.actualSize !== null && detail.declaredSize !== detail.actualSize ? ` (the file claims ${detail.declaredSize.toLocaleString('en-US')})` : ''}</dd>
            <dt>Created</dt><dd>{shownDate(detail.created)}</dd>
            <dt>Checksum</dt><dd>{detail.checksum ? `${detail.checksum} — ${detail.checksumMatches === true ? 'matches the data' : detail.checksumMatches === false ? 'DOES NOT MATCH the data' : 'not checked'}` : 'none stored'}</dd>
            {detail.relationship && (<><dt>Relationship</dt><dd>{detail.relationship}</dd></>)}
            <dt>Location in the document</dt><dd>{detail.source === 'document' ? 'document attachment list' : `file-attachment note on page ${detail.page}`}</dd>
            {detail.external && <dd role="note">This entry only points to a file elsewhere; no data is stored in the PDF.</dd>}
            {detail.problem && !detail.external && <dd role="alert">{detail.problem}.</dd>}
            {detail.risky && <dd role="note" data-testid="attachment-risky">The name looks like a program or macro file. Do not open it unless you trust where this PDF came from.</dd>}
            {detail.checksumMatches === false && <dd role="alert" data-testid="attachment-badsum">The stored checksum does not match the data: the file may be damaged or changed.</dd>}
          </dl>
        )}
        <div style={{ display: 'flex', gap: '0.5em', marginTop: '0.8em', flexWrap: 'wrap' }}>
          <button type="button" disabled={busy} data-testid="attachments-add" onClick={() => void run(props.add)}>Add file…</button>
          {items && items.length > 1 && (
            <button type="button" disabled={busy} data-testid="attachments-select-all" onClick={() => setPicked(picked.size === items.length ? new Set() : new Set(items.map((a) => a.id)))}>
              {picked.size === items.length ? 'Select none' : 'Select all'}
            </button>
          )}
          <button type="button" disabled={busy || chosen.length === 0} data-testid="attachments-save" onClick={() => void run(() => props.extract(chosen.map((a) => a.id)))}>
            Save{chosen.length > 1 ? ` ${chosen.length} files` : ''}…
          </button>
          {!confirming && (
            <button type="button" disabled={busy || chosen.length === 0} data-testid="attachments-remove" onClick={() => setConfirming(true)}>
              Remove{chosen.length > 1 ? ` ${chosen.length} files` : ''}
            </button>
          )}
          {confirming && (
            <>
              <span role="alert">Remove {chosen.length} attachment{chosen.length === 1 ? '' : 's'} from the document? Undo brings them back until the file is saved.</span>
              <button type="button" data-testid="attachments-remove-confirm" onClick={() => void run(async () => ((await props.remove(chosen.map((a) => a.id))) ? [`Removed ${chosen.length} attachment${chosen.length === 1 ? '' : 's'}. Use Undo to bring ${chosen.length === 1 ? 'it' : 'them'} back.`] : []))}>Yes, remove</button>
              <button type="button" onClick={() => setConfirming(false)}>No</button>
            </>
          )}
        </div>
        {items && items.some((a) => a.source === 'document') && (
          <fieldset disabled={busy} style={{ marginTop: '0.8em' }}>
            <legend>Portfolio</legend>
            <p className="pw-hint">A portfolio opens as a list of its files in programs that support it; other programs show the pages of this document. To have one file open first, select it alone before you choose.</p>
            {(['details', 'tile'] as const).map((view) => (
              <button key={view} type="button" data-testid={`portfolio-${view}`} onClick={() => void run(async () => ((await props.setPortfolio(true, view, chosen.length === 1 && chosen[0]?.source === 'document' ? chosen[0].id : null)) ? ['This document is now a portfolio of its attached files.'] : []))}>
                {portfolio ? 'Show' : 'Make a portfolio, shown'} as {view === 'tile' ? 'tiles' : 'a list'}
              </button>
            ))}
            {portfolio && (
              <button type="button" data-testid="portfolio-end" onClick={() => void run(async () => ((await props.setPortfolio(false, 'details', null)) ? ['This document is no longer a portfolio. The files are still attached.'] : []))}>
                Stop being a portfolio
              </button>
            )}
          </fieldset>
        )}
        {busy && <p className="pw-hint">Working…</p>}
        {messages.length > 0 && (
          <ul data-testid="attachments-messages" aria-live="polite" style={{ paddingLeft: 0 }}>
            {messages.map((m, i) => (
              <li key={i} style={{ listStyle: 'none', whiteSpace: 'pre-wrap' }}>{m}</li>
            ))}
          </ul>
        )}
      </div>
    </Dialog>
  );
}
