import { useMemo, useState } from 'react';
import { parsePageRanges, pictureSize, type AddImageSpec, type BackgroundSpec, type PictureInput } from '../../engine/edit';
import { Dialog } from './Dialog';
import { fileButton } from './file-button';

interface Chosen {
  name: string;
  input: PictureInput;
  width: number;
  height: number;
}

/** Reads a picture file the person chose; resolves to the picture or to a sentence saying why it cannot be used. */
async function readPicture(file: File): Promise<Chosen | string> {
  if (file.size > 40 * 1024 * 1024) return 'That file is larger than 40 MB.';
  const bytes = new Uint8Array(await file.arrayBuffer());
  for (const format of ['png', 'jpeg'] as const) {
    try {
      const size = pictureSize({ format, bytes });
      return { name: file.name, input: { format, bytes }, ...size };
    } catch {
      /* try the other format */
    }
  }
  return 'Only PNG and JPEG pictures can be used.';
}

function PictureButton(props: { label: string; chosen: Chosen | null; onChosen(c: Chosen): void; onProblem(text: string): void }) {
  return (
    <label className="pw-file-button" {...fileButton()}>
      <span>{props.chosen ? `Picture: ${props.chosen.name} (${props.chosen.width} × ${props.chosen.height})` : 'Choose a PNG or JPEG picture…'}</span>
      <input
        type="file"
        aria-label={props.label}
        accept="image/png,image/jpeg"
        hidden
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = '';
          if (!file) return;
          void readPicture(file).then((r) => (typeof r === 'string' ? props.onProblem(r) : props.onChosen(r)));
        }}
      />
    </label>
  );
}

const number = (text: string): number => (text.trim() === '' ? NaN : Number(text));

export function AddPictureDialog(props: {
  /** 1-based page the picture goes on. */
  page: number;
  pageSize: { width: number; height: number } | null;
  onConfirm(page: number, spec: AddImageSpec): void;
  onCancel(): void;
}) {
  const [chosen, setChosen] = useState<Chosen | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [x, setX] = useState('72');
  const [y, setY] = useState('72');
  const [width, setWidth] = useState('200');
  const [height, setHeight] = useState('150');
  const [keepShape, setKeepShape] = useState(true);
  const [rotation, setRotation] = useState('0');
  const [opacity, setOpacity] = useState('100');
  const [layer, setLayer] = useState<'over' | 'under'>('over');

  const fitTo = (c: Chosen): void => {
    const maxW = props.pageSize ? props.pageSize.width / 2 : 300;
    const scale = Math.min(1, maxW / c.width);
    setWidth(String(Math.round(c.width * scale * 10) / 10));
    setHeight(String(Math.round(c.height * scale * 10) / 10));
  };
  const setW = (text: string): void => {
    setWidth(text);
    const w = number(text);
    if (keepShape && chosen && Number.isFinite(w)) setHeight(String(Math.round(((w * chosen.height) / chosen.width) * 10) / 10));
  };
  const setH = (text: string): void => {
    setHeight(text);
    const h = number(text);
    if (keepShape && chosen && Number.isFinite(h)) setWidth(String(Math.round(((h * chosen.width) / chosen.height) * 10) / 10));
  };
  const check = useMemo((): { spec: AddImageSpec } | { error: string } => {
    if (!chosen) return { error: 'Choose a picture.' };
    const [nx, ny, nw, nh, nr, no] = [number(x), number(y), number(width), number(height), number(rotation), number(opacity)];
    if (![nx, ny, nw, nh].every(Number.isFinite)) return { error: 'The position and size must be numbers.' };
    if (nw! < 1 || nh! < 1) return { error: 'The width and height must be at least 1 point.' };
    if (!Number.isFinite(nr)) return { error: 'The rotation must be a number of degrees.' };
    if (!Number.isFinite(no) || no! < 1 || no! > 100) return { error: 'The opacity must be from 1 to 100 percent.' };
    return { spec: { image: chosen.input, x: nx!, y: ny!, width: nw!, height: nh!, rotation: nr!, opacity: no! / 100, layer } };
  }, [chosen, x, y, width, height, rotation, opacity, layer]);

  return (
    <Dialog
      title={`Add a picture to page ${props.page}`}
      testId="add-picture-dialog"
      onCancel={props.onCancel}
      actions={
        <>
          <button type="button" onClick={props.onCancel}>Cancel</button>
          <button type="button" disabled={'error' in check} onClick={() => 'spec' in check && props.onConfirm(props.page - 1, check.spec)} data-autofocus>
            Add picture
          </button>
        </>
      }
    >
      <PictureButton label="Picture file" chosen={chosen} onProblem={setProblem} onChosen={(c) => (setProblem(null), setChosen(c), fitTo(c))} />
      <p className="pw-hint">Position is measured in points from the top-left corner of the page{props.pageSize ? ` (this page is ${Math.round(props.pageSize.width * 100) / 100} × ${Math.round(props.pageSize.height * 100) / 100})` : ''}.</p>
      <label>Left<input aria-label="Picture left" inputMode="decimal" value={x} onChange={(e) => setX(e.target.value)} /></label>
      <label>Top<input aria-label="Picture top" inputMode="decimal" value={y} onChange={(e) => setY(e.target.value)} /></label>
      <label>Width<input aria-label="Picture width" inputMode="decimal" value={width} onChange={(e) => setW(e.target.value)} /></label>
      <label>Height<input aria-label="Picture height" inputMode="decimal" value={height} onChange={(e) => setH(e.target.value)} /></label>
      <label><input type="checkbox" aria-label="Keep the picture's shape" checked={keepShape} onChange={(e) => setKeepShape(e.target.checked)} /> Keep the picture's shape</label>
      <label>Turn clockwise (degrees)<input aria-label="Picture rotation" inputMode="decimal" value={rotation} onChange={(e) => setRotation(e.target.value)} /></label>
      <label>Opacity (%)<input aria-label="Picture opacity" inputMode="numeric" value={opacity} onChange={(e) => setOpacity(e.target.value)} /></label>
      <label>
        Place it
        <select aria-label="Picture layer" value={layer} onChange={(e) => setLayer(e.target.value as 'over' | 'under')}>
          <option value="over">Over the page’s content</option>
          <option value="under">Under the page’s content</option>
        </select>
      </label>
      {problem && <p className="pw-error" role="alert">{problem}</p>}
      {!problem && 'error' in check && <p className="pw-hint">{check.error}</p>}
    </Dialog>
  );
}

const hexToColour = (hex: string): { r: number; g: number; b: number } => ({ r: parseInt(hex.slice(1, 3), 16) / 255, g: parseInt(hex.slice(3, 5), 16) / 255, b: parseInt(hex.slice(5, 7), 16) / 255 });

export function BackgroundDialog(props: {
  pageCount: number;
  /** 0-based pages that are selected, or an empty list. */
  selected: number[];
  currentPage: number;
  onConfirm(pages: number[], spec: BackgroundSpec): void;
  onCancel(): void;
}) {
  const [useColour, setUseColour] = useState(true);
  const [colour, setColour] = useState('#fff3cd');
  const [chosen, setChosen] = useState<Chosen | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [fit, setFit] = useState<'cover' | 'contain' | 'stretch'>('cover');
  const [opacity, setOpacity] = useState('100');
  const [scope, setScope] = useState<'current' | 'selected' | 'all' | 'range'>(props.selected.length > 1 ? 'selected' : 'all');
  const [range, setRange] = useState(`1-${props.pageCount}`);

  const outcome = useMemo((): { pages: number[]; spec: BackgroundSpec } | { error: string } => {
    if (!useColour && !chosen) return { error: 'Choose a colour, a picture, or both.' };
    const o = number(opacity);
    if (!Number.isFinite(o) || o < 1 || o > 100) return { error: 'The opacity must be from 1 to 100 percent.' };
    let pages: number[];
    if (scope === 'all') pages = Array.from({ length: props.pageCount }, (_, i) => i);
    else if (scope === 'current') pages = [props.currentPage - 1];
    else if (scope === 'selected') pages = props.selected;
    else {
      try {
        pages = Array.from(new Set(parsePageRanges(range, props.pageCount))).sort((a, b) => a - b);
      } catch (e) {
        return { error: e instanceof Error ? e.message : 'The pages are not valid.' };
      }
    }
    if (pages.length === 0) return { error: 'Choose the pages.' };
    return { pages, spec: { ...(useColour ? { color: hexToColour(colour) } : {}), ...(chosen ? { image: chosen.input, fit } : {}), opacity: o / 100 } };
  }, [useColour, colour, chosen, fit, opacity, scope, range, props.pageCount, props.currentPage, props.selected]);

  return (
    <Dialog
      title="Page background"
      testId="background-dialog"
      onCancel={props.onCancel}
      actions={
        <>
          <button type="button" onClick={props.onCancel}>Cancel</button>
          <button type="button" disabled={'error' in outcome} onClick={() => 'spec' in outcome && props.onConfirm(outcome.pages, outcome.spec)} data-autofocus>
            Apply background
          </button>
        </>
      }
    >
      <p className="pw-hint">The background is drawn under the page’s content. Pages that already paint their whole area (a full-page picture or a white box) hide it.</p>
      <label><input type="checkbox" aria-label="Use a colour" checked={useColour} onChange={(e) => setUseColour(e.target.checked)} /> Colour</label>
      <input type="color" aria-label="Background colour" value={colour} disabled={!useColour} onChange={(e) => setColour(e.target.value)} />
      <PictureButton label="Background picture" chosen={chosen} onProblem={setProblem} onChosen={(c) => (setProblem(null), setChosen(c))} />
      {chosen && (
        <label>
          Picture fit
          <select aria-label="Picture fit" value={fit} onChange={(e) => setFit(e.target.value as typeof fit)}>
            <option value="cover">Fill the page (crop the overflow)</option>
            <option value="contain">Show the whole picture</option>
            <option value="stretch">Stretch to the page</option>
          </select>
        </label>
      )}
      <label>Opacity (%)<input aria-label="Background opacity" inputMode="numeric" value={opacity} onChange={(e) => setOpacity(e.target.value)} /></label>
      <label>
        Pages
        <select aria-label="Background pages" value={scope} onChange={(e) => setScope(e.target.value as typeof scope)}>
          <option value="all">All pages</option>
          <option value="current">Current page</option>
          {props.selected.length > 1 && <option value="selected">Selected pages</option>}
          <option value="range">A range…</option>
        </select>
      </label>
      {scope === 'range' && <label>Range<input aria-label="Background page range" value={range} onChange={(e) => setRange(e.target.value)} /></label>}
      {problem && <p className="pw-error" role="alert">{problem}</p>}
      {!problem && 'error' in outcome && <p className="pw-hint">{outcome.error}</p>}
    </Dialog>
  );
}
