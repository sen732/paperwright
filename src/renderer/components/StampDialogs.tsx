import { useMemo, useState } from 'react';
import type { HiddenItem, HiddenKind, StampAnchor, StampSpec } from '../../engine/edit';
import { UNIT_LABELS, parseLength, toPoints, type LengthUnit } from '../../shared/units';
import { Dialog } from './Dialog';
import { ScopeFields, UnitSelect, usePageScope } from './PageSetupDialogs';

type Look = Pick<StampSpec, 'font' | 'bold' | 'italic' | 'size' | 'color' | 'opacity'>;

const hexToColor = (hex: string): { r: number; g: number; b: number } => ({
  r: parseInt(hex.slice(1, 3), 16) / 255,
  g: parseInt(hex.slice(3, 5), 16) / 255,
  b: parseInt(hex.slice(5, 7), 16) / 255,
});

function localDate(): string {
  const d = new Date();
  const two = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}

function LookFields(props: { look: { font: StampSpec['font']; bold: boolean; italic: boolean; size: string; color: string }; set(next: Partial<{ font: StampSpec['font']; bold: boolean; italic: boolean; size: string; color: string }>): void }) {
  const { look, set } = props;
  return (
    <div className="pw-grid2">
      <label>
        Font
        <select aria-label="Font" value={look.font} onChange={(e) => set({ font: e.target.value as StampSpec['font'] })}>
          <option value="Helvetica">Helvetica (sans-serif)</option>
          <option value="Times">Times (serif)</option>
          <option value="Courier">Courier (monospace)</option>
        </select>
      </label>
      <label>
        Size (points)
        <input aria-label="Size" inputMode="decimal" value={look.size} onChange={(e) => set({ size: e.target.value })} />
      </label>
      <label>
        <input type="checkbox" checked={look.bold} onChange={(e) => set({ bold: e.target.checked })} /> Bold
      </label>
      <label>
        <input type="checkbox" checked={look.italic} onChange={(e) => set({ italic: e.target.checked })} /> Italic
      </label>
      <label>
        Colour
        <input aria-label="Colour" type="color" value={look.color} onChange={(e) => set({ color: e.target.value })} />
      </label>
    </div>
  );
}

const SLOTS: Array<{ id: string; label: string; anchor: StampAnchor }> = [
  { id: 'header-left', label: 'Header, left', anchor: 'top-left' },
  { id: 'header-center', label: 'Header, centre', anchor: 'top-center' },
  { id: 'header-right', label: 'Header, right', anchor: 'top-right' },
  { id: 'footer-left', label: 'Footer, left', anchor: 'bottom-left' },
  { id: 'footer-center', label: 'Footer, centre', anchor: 'bottom-center' },
  { id: 'footer-right', label: 'Footer, right', anchor: 'bottom-right' },
];

export const TOKEN_HELP = '{page} page number · {pages} page count · {roman} Roman numeral · {date} today · {bates} Bates number';

export function HeaderFooterDialog(props: {
  pageCount: number;
  selected: readonly number[];
  /** Text to start with, keyed by slot id (for example the page-number preset). */
  initial?: Partial<Record<string, string>>;
  title?: string;
  onConfirm(pages: number[], specs: StampSpec[]): void;
  onCancel(): void;
}) {
  const [texts, setTexts] = useState<Record<string, string>>(() => Object.fromEntries(SLOTS.map((s) => [s.id, props.initial?.[s.id] ?? ''])));
  const [look, setLook] = useState({ font: 'Helvetica' as StampSpec['font'], bold: false, italic: false, size: '10', color: '#000000' });
  const [unit, setUnit] = useState<LengthUnit>('in');
  const [margins, setMargins] = useState({ x: '0.5', y: '0.5' });
  const [first, setFirst] = useState('1');
  const [bates, setBates] = useState({ prefix: '', suffix: '', start: '1', digits: '6' });
  const scope = usePageScope(props.pageCount, props.selected);
  const filled = SLOTS.filter((s) => (texts[s.id] ?? '').trim().length > 0);
  const usesBates = filled.some((s) => (texts[s.id] ?? '').includes('{bates}'));

  const parsed = useMemo(() => {
    const size = parseLength(look.size);
    const mx = parseLength(margins.x);
    const my = parseLength(margins.y);
    const start = Number(first);
    const bs = Number(bates.start);
    const bd = Number(bates.digits);
    return {
      size,
      mx: mx !== null && mx >= 0 ? toPoints(mx, unit) : null,
      my: my !== null && my >= 0 ? toPoints(my, unit) : null,
      start: Number.isInteger(start) ? start : null,
      bs: Number.isInteger(bs) && bs >= 0 ? bs : null,
      bd: Number.isInteger(bd) && bd >= 1 && bd <= 12 ? bd : null,
    };
  }, [look.size, margins, unit, first, bates.start, bates.digits]);

  const error =
    scope.error ??
    (filled.length === 0 ? 'Type text for at least one position.' : null) ??
    null;
  const invalid =
    error ??
    (parsed.size === null || parsed.size < 1 || parsed.size > 500 ? 'The size must be between 1 and 500 points.' : null) ??
    (parsed.mx === null || parsed.my === null ? 'Margins must be numbers of zero or more.' : null) ??
    (parsed.start === null ? 'The first page number must be a whole number.' : null) ??
    (usesBates && (parsed.bs === null || parsed.bd === null) ? 'The Bates start must be a whole number and the length 1 to 12 digits.' : null);

  const confirm = (): void => {
    if (invalid) return;
    const date = localDate();
    props.onConfirm(
      scope.pages,
      filled.map((slot) => ({
        text: (texts[slot.id] ?? '').trim(),
        font: look.font,
        bold: look.bold,
        italic: look.italic,
        size: parsed.size as number,
        color: hexToColor(look.color),
        opacity: 1,
        anchor: slot.anchor,
        marginX: parsed.mx as number,
        marginY: parsed.my as number,
        rotation: 0,
        layer: 'over' as const,
        pageNumberStart: parsed.start as number,
        date,
        batesPrefix: bates.prefix,
        batesSuffix: bates.suffix,
        batesStart: parsed.bs ?? 1,
        batesDigits: parsed.bd ?? 6,
      })),
    );
  };

  return (
    <Dialog
      title={props.title ?? 'Header and footer'}
      testId="header-footer-dialog"
      onCancel={props.onCancel}
      actions={
        <>
          <button type="button" onClick={props.onCancel}>Cancel</button>
          <button type="button" disabled={invalid !== null} data-autofocus onClick={confirm}>Add</button>
        </>
      }
    >
      <div className="pw-grid2">
        {SLOTS.map((slot) => (
          <label key={slot.id}>
            {slot.label}
            <input aria-label={slot.label} value={texts[slot.id] ?? ''} onChange={(e) => setTexts({ ...texts, [slot.id]: e.target.value })} />
          </label>
        ))}
      </div>
      <p className="pw-hint">{TOKEN_HELP}</p>
      <LookFields look={look} set={(n) => setLook({ ...look, ...n })} />
      <UnitSelect unit={unit} onChange={setUnit} />
      <div className="pw-grid2">
        <label>
          Side margin ({unit})
          <input aria-label="Side margin" inputMode="decimal" value={margins.x} onChange={(e) => setMargins({ ...margins, x: e.target.value })} />
        </label>
        <label>
          Top and bottom margin ({unit})
          <input aria-label="Top and bottom margin" inputMode="decimal" value={margins.y} onChange={(e) => setMargins({ ...margins, y: e.target.value })} />
        </label>
        <label>
          First page number
          <input aria-label="First page number" inputMode="numeric" value={first} onChange={(e) => setFirst(e.target.value)} />
        </label>
      </div>
      {usesBates && (
        <div className="pw-grid2">
          <label>
            Bates prefix
            <input aria-label="Bates prefix" value={bates.prefix} onChange={(e) => setBates({ ...bates, prefix: e.target.value })} />
          </label>
          <label>
            Bates suffix
            <input aria-label="Bates suffix" value={bates.suffix} onChange={(e) => setBates({ ...bates, suffix: e.target.value })} />
          </label>
          <label>
            Bates start
            <input aria-label="Bates start" inputMode="numeric" value={bates.start} onChange={(e) => setBates({ ...bates, start: e.target.value })} />
          </label>
          <label>
            Bates digits
            <input aria-label="Bates digits" inputMode="numeric" value={bates.digits} onChange={(e) => setBates({ ...bates, digits: e.target.value })} />
          </label>
        </div>
      )}
      <ScopeFields s={scope} pageCount={props.pageCount} selectedCount={props.selected.length} />
      <p className={invalid ? 'pw-error' : 'pw-hint'}>
        {invalid ?? 'The text is added as real, searchable text on top of the page. The page itself is not changed. Letters outside Western European languages are not available yet.'}
      </p>
    </Dialog>
  );
}

export function WatermarkDialog(props: {
  pageCount: number;
  selected: readonly number[];
  onConfirm(pages: number[], specs: StampSpec[]): void;
  onCancel(): void;
}) {
  const [text, setText] = useState('CONFIDENTIAL');
  const [look, setLook] = useState({ font: 'Helvetica' as StampSpec['font'], bold: true, italic: false, size: '72', color: '#cc0000' });
  const [angle, setAngle] = useState('45');
  const [opacity, setOpacity] = useState('30');
  const [layer, setLayer] = useState<'over' | 'under'>('over');
  const scope = usePageScope(props.pageCount, props.selected);
  const size = parseLength(look.size);
  const rotation = Number(angle);
  const pct = Number(opacity);
  const invalid =
    scope.error ??
    (text.trim().length === 0 ? 'Type the watermark text.' : null) ??
    (size === null || size < 1 || size > 500 ? 'The size must be between 1 and 500 points.' : null) ??
    (!Number.isFinite(rotation) || angle.trim() === '' ? 'The angle must be a number of degrees.' : null) ??
    (!Number.isFinite(pct) || pct <= 0 || pct > 100 ? 'The opacity must be above 0 and at most 100 per cent.' : null);

  return (
    <Dialog
      title="Watermark"
      testId="watermark-dialog"
      onCancel={props.onCancel}
      actions={
        <>
          <button type="button" onClick={props.onCancel}>Cancel</button>
          <button
            type="button"
            disabled={invalid !== null}
            data-autofocus
            onClick={() =>
              props.onConfirm(scope.pages, [
                {
                  text: text.trim(),
                  font: look.font,
                  bold: look.bold,
                  italic: look.italic,
                  size: size as number,
                  color: hexToColor(look.color),
                  opacity: pct / 100,
                  anchor: 'center',
                  marginX: 0,
                  marginY: 0,
                  rotation,
                  layer,
                  pageNumberStart: 1,
                  date: localDate(),
                  batesPrefix: '',
                  batesSuffix: '',
                  batesStart: 1,
                  batesDigits: 6,
                },
              ])
            }
          >
            Add watermark
          </button>
        </>
      }
    >
      <label>
        Text
        <input aria-label="Watermark text" value={text} onChange={(e) => setText(e.target.value)} />
      </label>
      <LookFields look={look} set={(n) => setLook({ ...look, ...n })} />
      <div className="pw-grid2">
        <label>
          Angle (degrees, counter-clockwise)
          <input aria-label="Angle" inputMode="decimal" value={angle} onChange={(e) => setAngle(e.target.value)} />
        </label>
        <label>
          Opacity (%)
          <input aria-label="Opacity" inputMode="decimal" value={opacity} onChange={(e) => setOpacity(e.target.value)} />
        </label>
      </div>
      <fieldset className="pw-fieldset">
        <legend>Position</legend>
        <label>
          <input type="radio" name="layer" checked={layer === 'over'} onChange={() => setLayer('over')} /> In front of the page content
        </label>
        <label>
          <input type="radio" name="layer" checked={layer === 'under'} onChange={() => setLayer('under')} /> Behind the page content (hidden where the page has a solid background)
        </label>
      </fieldset>
      <ScopeFields s={scope} pageCount={props.pageCount} selectedCount={props.selected.length} />
      <p className={invalid ? 'pw-error' : 'pw-hint'}>{invalid ?? 'The watermark is real text, centred on each page. The page itself is not changed.'}</p>
    </Dialog>
  );
}

export function ReplaceTextDialog(props: {
  pageCount: number;
  selected: readonly number[];
  onConfirm(request: { find: string; replace: string; matchCase: boolean; wholeWord: boolean; pages: number[] | undefined }): void;
  onCancel(): void;
}) {
  const [find, setFind] = useState('');
  const [replace, setReplace] = useState('');
  const [matchCase, setMatchCase] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const scope = usePageScope(props.pageCount, props.selected, 'all');
  const invalid =
    scope.error ??
    (find.length === 0 ? 'Type the text to find.' : null) ??
    (/[\u0000-\u001f\u007f]/.test(find + replace) ? 'The text cannot contain a line break.' : null) ??
    (find.length > 200 || replace.length > 2000 ? 'The text is too long.' : null);
  return (
    <Dialog
      title="Replace text"
      testId="replace-text-dialog"
      onCancel={props.onCancel}
      actions={
        <>
          <button type="button" onClick={props.onCancel}>Cancel</button>
          <button
            type="button"
            disabled={invalid !== null}
            data-autofocus
            onClick={() => props.onConfirm({ find, replace, matchCase, wholeWord, pages: props.pageCount === scope.pages.length ? undefined : scope.pages })}
          >
            Replace all
          </button>
        </>
      }
    >
      <label>
        Find
        <input aria-label="Find" value={find} onChange={(e) => setFind(e.target.value)} />
      </label>
      <label>
        Replace with
        <input aria-label="Replace with" value={replace} onChange={(e) => setReplace(e.target.value)} />
      </label>
      <label>
        <input type="checkbox" checked={matchCase} onChange={(e) => setMatchCase(e.target.checked)} /> Match case
      </label>
      <label>
        <input type="checkbox" checked={wholeWord} onChange={(e) => setWholeWord(e.target.checked)} /> Whole words only
      </label>
      <ScopeFields s={scope} pageCount={props.pageCount} selectedCount={props.selected.length} />
      <p className={invalid ? 'pw-error' : 'pw-hint'}>
        {invalid ?? 'Each paragraph that contains the text is rewritten in place, keeping its fonts and colours. Paragraphs that cannot be changed safely are left as they are and listed afterwards.'}
      </p>
    </Dialog>
  );
}

export function MarkTextDialog(props: {
  pageCount: number;
  selected: readonly number[];
  onConfirm(request: { find: string; matchCase: boolean; wholeWord: boolean; pages: number[] | undefined }): void;
  onCancel(): void;
}) {
  const [find, setFind] = useState('');
  const [matchCase, setMatchCase] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const scope = usePageScope(props.pageCount, props.selected, 'all');
  const invalid = scope.error ?? (find.length === 0 ? 'Type the text to find.' : null) ?? (/[\u0000-\u001f\u007f]/.test(find) ? 'The text cannot contain a line break.' : null) ?? (find.length > 200 ? 'The text is too long.' : null);
  return (
    <Dialog
      title="Mark text for redaction"
      testId="mark-text-dialog"
      onCancel={props.onCancel}
      actions={
        <>
          <button type="button" onClick={props.onCancel}>Cancel</button>
          <button type="button" disabled={invalid !== null} data-autofocus onClick={() => props.onConfirm({ find, matchCase, wholeWord, pages: props.pageCount === scope.pages.length ? undefined : scope.pages })}>
            Mark all
          </button>
        </>
      }
    >
      <label>
        Find
        <input aria-label="Find" value={find} onChange={(e) => setFind(e.target.value)} />
      </label>
      <label>
        <input type="checkbox" checked={matchCase} onChange={(e) => setMatchCase(e.target.checked)} /> Match case
      </label>
      <label>
        <input type="checkbox" checked={wholeWord} onChange={(e) => setWholeWord(e.target.checked)} /> Whole words only
      </label>
      <ScopeFields s={scope} pageCount={props.pageCount} selectedCount={props.selected.length} />
      <p className={invalid ? 'pw-error' : 'pw-hint'}>{invalid ?? 'Every match is marked with a box. Nothing is removed until you choose Apply redactions.'}</p>
    </Dialog>
  );
}

export function HiddenDataDialog(props: { items: HiddenItem[] | null; onConfirm(kinds: HiddenKind[]): void; onCancel(): void }) {
  const [chosen, setChosen] = useState<Set<HiddenKind> | null>(null);
  const items = props.items;
  const selected = chosen ?? new Set((items ?? []).map((i) => i.kind));
  return (
    <Dialog
      title="Remove hidden data"
      testId="hidden-data-dialog"
      onCancel={props.onCancel}
      actions={
        <>
          <button type="button" onClick={props.onCancel}>Cancel</button>
          <button type="button" disabled={!items || selected.size === 0} data-autofocus onClick={() => props.onConfirm([...selected])}>
            Remove
          </button>
        </>
      }
    >
      {items === null && <p className="pw-hint">Looking for hidden data…</p>}
      {items !== null && items.length === 0 && <p className="pw-hint">No hidden data was found in this document.</p>}
      {items?.map((item) => (
        <label key={item.kind}>
          <input
            type="checkbox"
            checked={selected.has(item.kind)}
            onChange={(e) => {
              const next = new Set(selected);
              if (e.target.checked) next.add(item.kind);
              else next.delete(item.kind);
              setChosen(next);
            }}
          />{' '}
          {item.label}
        </label>
      ))}
    </Dialog>
  );
}

export { UNIT_LABELS };
