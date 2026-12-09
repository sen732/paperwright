import { useEffect, useMemo, useState } from 'react';
import { parsePageRanges } from '../../engine/edit';
import type { CropMargins } from '../../engine/edit';
import { PAPER_SIZES, UNIT_LABELS, formatLength, parseLength, toPoints, type LengthUnit } from '../../shared/units';
import { Dialog } from './Dialog';

type Scope = 'selected' | 'all' | 'range';

/** Which pages a page-setup change applies to. Returns 0-based pages, or an explanation of what is wrong. */
export function usePageScope(pageCount: number, selected: readonly number[], initial: Scope = 'selected') {
  const [scope, setScope] = useState<Scope>(initial);
  const [range, setRange] = useState('');
  const result = useMemo((): { pages: number[]; error: string | null } => {
    if (scope === 'all') return { pages: Array.from({ length: pageCount }, (_, i) => i), error: null };
    if (scope === 'selected') {
      const pages = selected.map((p) => p - 1).filter((p) => p >= 0 && p < pageCount);
      return pages.length > 0 ? { pages: Array.from(new Set(pages)).sort((a, b) => a - b), error: null } : { pages: [], error: 'No page is selected.' };
    }
    try {
      return { pages: Array.from(new Set(parsePageRanges(range, pageCount))).sort((a, b) => a - b), error: null };
    } catch (error) {
      return { pages: [], error: error instanceof Error ? error.message : 'Invalid pages' };
    }
  }, [scope, range, pageCount, selected]);
  return { scope, setScope, range, setRange, ...result };
}

export function ScopeFields(props: { s: ReturnType<typeof usePageScope>; pageCount: number; selectedCount: number }) {
  const { s } = props;
  return (
    <fieldset className="pw-fieldset">
      <legend>Apply to</legend>
      <label>
        <input type="radio" name="scope" checked={s.scope === 'selected'} onChange={() => s.setScope('selected')} /> Selected pages ({props.selectedCount})
      </label>
      <label>
        <input type="radio" name="scope" checked={s.scope === 'all'} onChange={() => s.setScope('all')} /> All {props.pageCount} pages
      </label>
      <label>
        <input type="radio" name="scope" checked={s.scope === 'range'} onChange={() => s.setScope('range')} /> Pages
        <input aria-label="Page range" value={s.range} placeholder="e.g. 1-3, 7" onFocus={() => s.setScope('range')} onChange={(e) => s.setRange(e.target.value)} />
      </label>
    </fieldset>
  );
}

export function UnitSelect(props: { unit: LengthUnit; onChange(unit: LengthUnit): void }) {
  return (
    <label>
      Units
      <select aria-label="Units" value={props.unit} onChange={(e) => props.onChange(e.target.value as LengthUnit)}>
        {(Object.keys(UNIT_LABELS) as LengthUnit[]).map((u) => (
          <option key={u} value={u}>{UNIT_LABELS[u]}</option>
        ))}
      </select>
    </label>
  );
}

export function CropDialog(props: {
  pageCount: number;
  selected: readonly number[];
  /** Displayed size (points) of a page, for showing what will be left. */
  getSize(page: number): Promise<{ width: number; height: number } | null>;
  onConfirm(pages: number[], margins: CropMargins | null): void;
  onCancel(): void;
}) {
  const [unit, setUnit] = useState<LengthUnit>('in');
  const [values, setValues] = useState({ top: '0', right: '0', bottom: '0', left: '0' });
  const [remove, setRemove] = useState(false);
  const scope = usePageScope(props.pageCount, props.selected);
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const first = scope.pages[0];
  useEffect(() => {
    let live = true;
    if (first === undefined) return undefined;
    void props.getSize(first + 1).then((s) => live && setSize(s));
    return () => {
      live = false;
    };
  }, [first, props]);

  const parsed = useMemo(() => {
    const out: Record<keyof CropMargins, number | null> = { top: null, right: null, bottom: null, left: null };
    for (const key of Object.keys(out) as Array<keyof CropMargins>) {
      const n = parseLength(values[key]);
      out[key] = n !== null && n >= 0 ? toPoints(n, unit) : null;
    }
    return out;
  }, [values, unit]);
  const valid = parsed.top !== null && parsed.right !== null && parsed.bottom !== null && parsed.left !== null;
  const left = size && valid ? { w: size.width - (parsed.left as number) - (parsed.right as number), h: size.height - (parsed.top as number) - (parsed.bottom as number) } : null;
  const tooSmall = left !== null && (left.w < 3 || left.h < 3);
  const error = scope.error ?? (!remove && !valid ? 'Margins must be numbers of zero or more.' : !remove && tooSmall ? 'Those margins leave no page.' : null);
  const field = (key: keyof CropMargins, label: string) => (
    <label>
      {label}
      <input aria-label={`${label} margin`} inputMode="decimal" disabled={remove} value={values[key]} onChange={(e) => setValues({ ...values, [key]: e.target.value })} />
    </label>
  );
  return (
    <Dialog
      title="Crop pages"
      testId="crop-dialog"
      onCancel={props.onCancel}
      actions={
        <>
          <button type="button" onClick={props.onCancel}>Cancel</button>
          <button
            type="button"
            disabled={error !== null}
            data-autofocus
            onClick={() => props.onConfirm(scope.pages, remove ? null : { top: parsed.top as number, right: parsed.right as number, bottom: parsed.bottom as number, left: parsed.left as number })}
          >
            {remove ? 'Remove crop' : 'Crop'}
          </button>
        </>
      }
    >
      <UnitSelect unit={unit} onChange={setUnit} />
      <div className="pw-grid2">
        {field('top', 'Top')}
        {field('bottom', 'Bottom')}
        {field('left', 'Left')}
        {field('right', 'Right')}
      </div>
      <label>
        <input type="checkbox" checked={remove} onChange={(e) => setRemove(e.target.checked)} /> Remove the crop (show the whole page again)
      </label>
      <ScopeFields s={scope} pageCount={props.pageCount} selectedCount={props.selected.length} />
      <p className={error ? 'pw-error' : 'pw-hint'}>
        {error ??
          (remove
            ? 'The full page is shown again. Nothing is deleted from the file.'
            : left && size
              ? `The page will show ${formatLength(left.w, unit)} × ${formatLength(left.h, unit)} ${unit} (now ${formatLength(size.width, unit)} × ${formatLength(size.height, unit)}). Margins are measured from the edges of the page as displayed. The cropped content stays in the file; use Remove the crop to show it again.`
              : 'Margins are measured from the edges of the page as displayed.')}
      </p>
    </Dialog>
  );
}

export function ResizeDialog(props: {
  pageCount: number;
  selected: readonly number[];
  getSize(page: number): Promise<{ width: number; height: number } | null>;
  onConfirm(pages: number[], size: { width: number; height: number; scaleContent: boolean }): void;
  onCancel(): void;
}) {
  const [unit, setUnit] = useState<LengthUnit>('in');
  const [preset, setPreset] = useState('A4');
  const [landscape, setLandscape] = useState(false);
  const [custom, setCustom] = useState({ width: '8.5', height: '11' });
  const [scaleContent, setScaleContent] = useState(true);
  const scope = usePageScope(props.pageCount, props.selected);
  const [current, setCurrent] = useState<{ width: number; height: number } | null>(null);
  const first = scope.pages[0];
  useEffect(() => {
    let live = true;
    if (first === undefined) return undefined;
    void props.getSize(first + 1).then((s) => live && setCurrent(s));
    return () => {
      live = false;
    };
  }, [first, props]);

  const size = useMemo((): { width: number; height: number } | null => {
    if (preset === 'custom') {
      const w = parseLength(custom.width);
      const h = parseLength(custom.height);
      return w !== null && h !== null && w > 0 && h > 0 ? { width: toPoints(w, unit), height: toPoints(h, unit) } : null;
    }
    const p = PAPER_SIZES.find((s) => s.name === preset);
    if (!p) return null;
    return landscape ? { width: p.height, height: p.width } : { width: p.width, height: p.height };
  }, [preset, landscape, custom, unit]);
  const outOfRange = size !== null && (size.width < 3 || size.height < 3 || size.width > 14400 || size.height > 14400);
  const error = scope.error ?? (size === null ? 'Enter a width and a height greater than zero.' : outOfRange ? 'The size must be between 3 and 14400 points on each side.' : null);
  return (
    <Dialog
      title="Resize pages"
      testId="resize-dialog"
      onCancel={props.onCancel}
      actions={
        <>
          <button type="button" onClick={props.onCancel}>Cancel</button>
          <button type="button" disabled={error !== null} data-autofocus onClick={() => size && props.onConfirm(scope.pages, { ...size, scaleContent })}>
            Resize
          </button>
        </>
      }
    >
      <label>
        Page size
        <select aria-label="Page size" value={preset} onChange={(e) => setPreset(e.target.value)}>
          {PAPER_SIZES.map((s) => (
            <option key={s.name} value={s.name}>{s.name}</option>
          ))}
          <option value="custom">Custom</option>
        </select>
      </label>
      {preset === 'custom' ? (
        <>
          <UnitSelect unit={unit} onChange={setUnit} />
          <div className="pw-grid2">
            <label>
              Width
              <input aria-label="Width" inputMode="decimal" value={custom.width} onChange={(e) => setCustom({ ...custom, width: e.target.value })} />
            </label>
            <label>
              Height
              <input aria-label="Height" inputMode="decimal" value={custom.height} onChange={(e) => setCustom({ ...custom, height: e.target.value })} />
            </label>
          </div>
        </>
      ) : (
        <label>
          <input type="checkbox" checked={landscape} onChange={(e) => setLandscape(e.target.checked)} /> Landscape
        </label>
      )}
      <label>
        <input type="checkbox" checked={scaleContent} onChange={(e) => setScaleContent(e.target.checked)} /> Scale the content to fit the new size
      </label>
      <ScopeFields s={scope} pageCount={props.pageCount} selectedCount={props.selected.length} />
      <p className={error ? 'pw-error' : 'pw-hint'}>
        {error ??
          `${current ? `Now ${formatLength(current.width, unit)} × ${formatLength(current.height, unit)} ${unit}. ` : ''}${
            scaleContent
              ? 'The content is scaled evenly to fit and centred; annotations and links move with it.'
              : 'The content keeps its size and is centred on the new page; anything beyond the page edge is hidden but stays in the file.'
          } The size is for the page as displayed.`}
      </p>
    </Dialog>
  );
}
