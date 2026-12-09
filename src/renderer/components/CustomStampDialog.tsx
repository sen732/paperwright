import { useState } from 'react';
import { Dialog } from './Dialog';

const WINANSI = /^[ -~ -ÿ‘’“”–—•…€]*$/;
const two = (n: number): string => String(n).padStart(2, '0');
/** "2026-12-10 14:30", the reader's local time. */
export const stampTimestamp = (d: Date = new Date()): string => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;

/** The wording of a stamp of the reader's own: a title, an optional second line, and optionally their name and the date. */
export function CustomStampDialog(props: { author: string; onConfirm(lines: string[]): void; onCancel(): void }) {
  const [title, setTitle] = useState('');
  const [second, setSecond] = useState('');
  const [signed, setSigned] = useState(true);
  const lines = [title.trim(), second.trim(), ...(signed ? [`by ${props.author || 'Reviewer'}`, stampTimestamp()] : [])].filter((l) => l !== '');
  const problem =
    title.trim() === ''
      ? 'Type the wording of the stamp.'
      : lines.some((l) => l.length > 100)
        ? 'Each line can have at most 100 characters.'
        : lines.some((l) => !WINANSI.test(l))
          ? 'The stamp can only show Western European letters, digits and common punctuation.'
          : lines.length > 4
            ? 'A stamp has at most four lines.'
            : null;
  return (
    <Dialog
      title="Custom stamp"
      testId="custom-stamp-dialog"
      onCancel={props.onCancel}
      actions={
        <>
          <button type="button" onClick={props.onCancel}>
            Cancel
          </button>
          <button type="button" disabled={problem !== null} onClick={() => props.onConfirm(lines)}>
            Use this stamp
          </button>
        </>
      }
    >
      <label>
        Wording
        <input aria-label="Stamp wording" data-autofocus value={title} maxLength={100} onChange={(e) => setTitle(e.target.value)} placeholder="REVIEWED" />
      </label>
      <label>
        Second line (optional)
        <input aria-label="Stamp second line" value={second} maxLength={100} onChange={(e) => setSecond(e.target.value)} />
      </label>
      <label>
        <input type="checkbox" checked={signed} onChange={(e) => setSigned(e.target.checked)} /> Add my name and the date and time
      </label>
      <p className="pw-hint">The date and time are fixed when you place the stamp; they do not change afterwards.</p>
      <pre aria-label="Preview of the stamp wording">{lines.join('\n')}</pre>
      {problem && <p className="pw-error">{problem}</p>}
    </Dialog>
  );
}
