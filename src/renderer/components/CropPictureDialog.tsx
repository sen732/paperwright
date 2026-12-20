import { useState } from 'react';
import type { ObjectInfo } from '../../engine/edit';
import { Dialog } from './Dialog';

type Side = 'left' | 'top' | 'right' | 'bottom';
const SIDES: Side[] = ['left', 'top', 'right', 'bottom'];

/** Turns the typed margins (points, as shown) into a crop, or says what is wrong. */
export function parseCrop(text: Record<Side, string>, fullWidth: number, fullHeight: number): { margins: Record<Side, number> } | { error: string } {
  const margins = { left: 0, top: 0, right: 0, bottom: 0 };
  for (const side of SIDES) {
    const raw = text[side].trim();
    const v = raw === '' ? 0 : Number(raw);
    if (!Number.isFinite(v) || v < 0) return { error: `The ${side} margin must be a number of 0 or more.` };
    margins[side] = v;
  }
  if (margins.left + margins.right > fullWidth * 0.99) return { error: 'The left and right margins would leave less than 1% of the picture.' };
  if (margins.top + margins.bottom > fullHeight * 0.99) return { error: 'The top and bottom margins would leave less than 1% of the picture.' };
  return { margins };
}

/** Crop a picture that is already on the page: only the chosen part shows; the picture itself is not changed. */
export function CropPictureDialog(props: { object: ObjectInfo; onConfirm(margins: Record<Side, number>): void; onCancel(): void }) {
  const pic = props.object.picture;
  const [text, setText] = useState<Record<Side, string>>(() => {
    const c = pic?.crop;
    const f = (n: number | undefined): string => (n && n > 0.0005 ? String(Math.round(n * 100) / 100) : '');
    return { left: f(c?.left), top: f(c?.top), right: f(c?.right), bottom: f(c?.bottom) };
  });
  const [problem, setProblem] = useState<string | null>(null);
  if (!pic) return null;
  const parsed = parseCrop(text, pic.fullWidth, pic.fullHeight);
  const visible = 'margins' in parsed ? `${Math.round((pic.fullWidth - parsed.margins.left - parsed.margins.right) * 10) / 10} × ${Math.round((pic.fullHeight - parsed.margins.top - parsed.margins.bottom) * 10) / 10} points` : null;
  return (
    <Dialog
      title="Crop picture"
      testId="crop-picture-dialog"
      onCancel={props.onCancel}
      actions={
        <>
          <button type="button" onClick={props.onCancel}>Cancel</button>
          <button
            type="button"
            data-autofocus
            onClick={() => {
              if ('error' in parsed) setProblem(parsed.error);
              else props.onConfirm(parsed.margins);
            }}
          >
            Apply
          </button>
        </>
      }
    >
      <p className="pw-hint">
        The whole picture is {Math.round(pic.fullWidth * 10) / 10} × {Math.round(pic.fullHeight * 10) / 10} points as shown. Type how much to leave out on each side, in points (the picture is not stretched). The hidden part stays stored in the file; use Redact if it must be removed for good.
      </p>
      {!pic.cropSupported && <p className="pw-error" role="alert">This picture is turned by an angle that is not a multiple of 90 degrees. Rotate it to a multiple of 90 first.</p>}
      {SIDES.map((side) => (
        <label key={side} style={{ display: 'block', margin: '4px 0' }}>
          {side[0]!.toUpperCase() + side.slice(1)}{' '}
          <input aria-label={`Crop ${side}`} inputMode="decimal" value={text[side]} onChange={(e) => { setProblem(null); setText({ ...text, [side]: e.target.value }); }} />
        </label>
      ))}
      {visible && <p className="pw-hint" data-testid="crop-visible">Shown: {visible}</p>}
      {problem && <p className="pw-error" role="alert">{problem}</p>}
      <button type="button" onClick={() => setText({ left: '', top: '', right: '', bottom: '' })}>Show the whole picture</button>
    </Dialog>
  );
}
