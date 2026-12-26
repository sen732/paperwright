import type { OpenDocument } from '../state/document-store';

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDate(iso: string | null): string {
  if (!iso) return '—';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString();
}

export function InfoPanel({ document }: { document: OpenDocument }) {
  const info = document.info;
  const rows: Array<[string, string]> = info
    ? [
        ['File name', document.name],
        ['File size', formatBytes(info.fileSizeBytes)],
        ['Pages', String(info.pageCount)],
        ['Page 1 size', `${info.firstPageSize.width.toFixed(1)} × ${info.firstPageSize.height.toFixed(1)} pt`],
        ['Title', info.title ?? '—'],
        ['Author', info.author ?? '—'],
        ['Subject', info.subject ?? '—'],
        ['Keywords', info.keywords ?? '—'],
        ['Creator', info.creator ?? '—'],
        ['Producer', info.producer ?? '—'],
        ['Created', formatDate(info.creationDate)],
        ['Modified', formatDate(info.modificationDate)],
        ['PDF version', info.pdfVersion ?? '—'],
        ['Linearized', info.linearized ? 'Yes' : 'No'],
        ['Encrypted', info.encrypted ? 'Yes' : 'No'],
        ['Form fields (AcroForm)', info.hasAcroForm ? 'Present' : 'None'],
        ['XFA form', info.hasXfa ? (info.hasAcroForm ? 'Present beside the form fields (the form fields are used)' : 'The form exists only as XFA (not supported)') : 'None'],
      ]
    : [['File name', document.name]];

  return (
    <aside className="pw-info" aria-label="Document information">
      <h2>Document information</h2>
      <dl>
        {rows.map(([label, value]) => (
          <div key={label} className="pw-info-row">
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </aside>
  );
}
