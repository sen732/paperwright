/**
 * A toolbar that always stays one row high. Its items keep their order; those that do not fit the window move, in order, into a
 * "More…" panel at the end of the row (a disclosure: the button says whether it is open, Escape closes it and returns focus to the
 * button, choosing a command closes it). Nothing is removed: every control keeps its name, state, tooltip and shortcut, it is only
 * shown in the row or in the panel. Put the most used items first.
 */
import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';

export interface BarItem {
  key: string;
  node: ReactNode;
}
export interface BarGroup {
  label: string;
  items: BarItem[];
}

function itemsWidth(row: HTMLElement): number {
  return Array.from(row.querySelectorAll('[data-bar-item]')).reduce((sum, e) => sum + e.getBoundingClientRect().width, 0);
}

export function OverflowBar(props: { label: string; className?: string; testId?: string; groups: BarGroup[] }) {
  const barRef = useRef<HTMLDivElement>(null);
  const rowRef = useRef<HTMLDivElement>(null);
  const moreRef = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set());
  const [measuring, setMeasuring] = useState(true);
  const [open, setOpen] = useState(false);
  const [width, setWidth] = useState(0);
  const measured = useRef('');
  /** Total width of the items shown in the row: now (observed), and as it was right after the last measurement. */
  const [, setShownWidth] = useState(0);
  const settledWidth = useRef<number | null>(null);
  const keys = props.groups.flatMap((g) => g.items.map((i) => i.key));

  // Something that changes how wide the items are (the window, the interface size, a label such as "Signatures (2)…") starts a
  // new measurement. The measuring render shows every item in the row, still in one row (the rest is clipped), before the
  // browser paints, so nothing flickers.
  useLayoutEffect(() => {
    const bar = barRef.current;
    if (!bar) return;
    const text = Array.from(bar.querySelectorAll<HTMLElement>('[data-bar-item]'))
      .map((e) => `${e.dataset.barItem}:${e.textContent}`)
      .sort()
      .join('|');
    const signature = `${width}|${getComputedStyle(document.documentElement).getPropertyValue('--ui-scale')}|${keys.join(',')}|${text}`;
    if (!measuring) {
      // Anything else that makes the shown items wider or narrower (thicker borders in a contrast theme, another font) counts too.
      const now = rowRef.current ? itemsWidth(rowRef.current) : 0;
      settledWidth.current ??= now;
      if (signature !== measured.current || Math.abs(now - settledWidth.current) > 0.5) setMeasuring(true);
      return;
    }
    const row = rowRef.current;
    if (!row) return;
    const items = Array.from(row.querySelectorAll<HTMLElement>('[data-bar-item]'));
    const limit = (reserve: number): Set<string> => {
      const right = row.getBoundingClientRect().right - reserve;
      const over = new Set<string>();
      for (const e of items) if (over.size > 0 || e.getBoundingClientRect().right > right + 0.5) over.add(e.dataset.barItem as string);
      return over;
    };
    let over = limit(0);
    if (over.size > 0) {
      // room for the "More…" button, measured from a copy of its label in the row's font
      const probe = document.createElement('button');
      probe.type = 'button';
      probe.textContent = 'More…';
      probe.style.position = 'absolute';
      probe.style.visibility = 'hidden';
      row.appendChild(probe);
      const reserve = probe.getBoundingClientRect().width + parseFloat(getComputedStyle(bar).columnGap || '8');
      probe.remove();
      over = limit(reserve);
    }
    measured.current = signature;
    settledWidth.current = null;
    setHidden(over);
    setMeasuring(false);
  });

  useEffect(() => {
    const bar = barRef.current;
    if (!bar || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => setWidth(Math.round(bar.clientWidth)));
    ro.observe(bar);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const row = rowRef.current;
    if (!row || measuring || typeof ResizeObserver === 'undefined') return;
    // Setting the same width again does not render, so the first call of a new observer is harmless.
    const ro = new ResizeObserver(() => setShownWidth(itemsWidth(row)));
    for (const e of row.querySelectorAll('[data-bar-item]')) ro.observe(e, { box: 'border-box' });
    return () => ro.disconnect();
  }, [measuring, hidden]);

  const close = useCallback((focusButton: boolean) => {
    setOpen(false);
    if (focusButton) moreRef.current?.focus();
  }, []);
  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent) => {
      const t = e.target as Node | null;
      if (t && !barRef.current?.contains(t)) setOpen(false);
    };
    document.addEventListener('mousedown', down, true);
    return () => document.removeEventListener('mousedown', down, true);
  }, [open]);

  const inRow = (key: string) => measuring || !hidden.has(key);
  const overflow = measuring ? [] : props.groups.map((g) => ({ ...g, items: g.items.filter((i) => hidden.has(i.key)) })).filter((g) => g.items.length > 0);
  if (!measuring && overflow.length === 0 && open) queueMicrotask(() => setOpen(false));

  return (
    <div ref={barRef} className={`pw-toolbar pw-onerow ${props.className ?? ''}`} role="toolbar" aria-label={props.label} data-testid={props.testId}>
      <div ref={rowRef} className="pw-onerow-items">
        {props.groups.map((g) => {
          const shown = g.items.filter((i) => inRow(i.key));
          if (shown.length === 0) return null;
          return (
            <div key={g.label} className="pw-group" role="group" aria-label={g.label}>
              {shown.map((i) => (
                <span key={i.key} className="pw-bar-item" data-bar-item={i.key}>
                  {i.node}
                </span>
              ))}
            </div>
          );
        })}
      </div>
      {overflow.length > 0 && (
        <div className="pw-more">
          <button
            ref={moreRef}
            type="button"
            className="pw-more-button"
            aria-expanded={open}
            aria-controls={panelId}
            title="Show the commands that do not fit in this row"
            onClick={() => setOpen((o) => !o)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && open) {
                e.preventDefault();
                e.stopPropagation();
                close(true);
              }
            }}
          >
            More…
          </button>
          <div
            id={panelId}
            className="pw-more-panel"
            role="group"
            aria-label={`More: ${props.label}`}
            hidden={!open}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                close(true);
              }
            }}
            onClick={(e) => {
              // a command was chosen: the panel closes (check boxes and lists stay open to be set)
              const b = (e.target as HTMLElement).closest('button');
              if (b && !b.disabled) close(false);
            }}
          >
            {overflow.map((g) => (
              <Fragment key={g.label}>
                <div className="pw-more-heading" aria-hidden="true">
                  {g.label}
                </div>
                <div className="pw-group pw-more-group" role="group" aria-label={g.label}>
                  {g.items.map((i) => (
                    <span key={i.key} className="pw-bar-item" data-bar-item={i.key}>
                      {i.node}
                    </span>
                  ))}
                </div>
              </Fragment>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
