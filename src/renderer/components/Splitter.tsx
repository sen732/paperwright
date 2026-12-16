import { useRef } from 'react';
import { PANEL_MAX, PANEL_MIN } from '../../shared/preferences';

export interface SplitterProps {
  label: string;
  width: number;
  /** Interface scale: pointer movement is in screen pixels, widths are in interface pixels. */
  scale: number;
  defaultWidth: number;
  /** The most the panel may take, so the page area always keeps room. */
  max: number;
  /** Called while dragging (not stored). */
  onPreview(width: number): void;
  /** Called when a change is final (stored). */
  onCommit(width: number): void;
}

/** A draggable and keyboard-operable divider that resizes the panel to its left. */
export function Splitter(props: SplitterProps) {
  const drag = useRef<{ startX: number; startWidth: number } | null>(null);
  const max = Math.max(PANEL_MIN, Math.min(PANEL_MAX, props.max));
  const clamp = (w: number): number => Math.round(Math.min(max, Math.max(PANEL_MIN, w)));
  return (
    <div
      className="pw-splitter"
      role="separator"
      aria-orientation="vertical"
      aria-label={props.label}
      aria-valuemin={PANEL_MIN}
      aria-valuemax={max}
      aria-valuenow={props.width}
      tabIndex={0}
      data-testid="splitter"
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { startX: e.clientX, startWidth: props.width };
        e.preventDefault();
      }}
      onPointerMove={(e) => {
        const d = drag.current;
        if (d) props.onPreview(clamp(d.startWidth + (e.clientX - d.startX) / props.scale));
      }}
      onPointerUp={(e) => {
        const d = drag.current;
        drag.current = null;
        if (d) props.onCommit(clamp(d.startWidth + (e.clientX - d.startX) / props.scale));
      }}
      onPointerCancel={() => {
        const d = drag.current;
        drag.current = null;
        if (d) props.onPreview(d.startWidth);
      }}
      onDoubleClick={() => props.onCommit(clamp(props.defaultWidth))}
      onKeyDown={(e) => {
        const step = e.shiftKey ? 48 : 12;
        let next: number | null = null;
        if (e.key === 'ArrowLeft') next = props.width - step;
        else if (e.key === 'ArrowRight') next = props.width + step;
        else if (e.key === 'Home') next = PANEL_MIN;
        else if (e.key === 'End') next = max;
        else if (e.key === 'Enter') next = props.defaultWidth;
        if (next === null) return;
        e.preventDefault();
        props.onCommit(clamp(next));
      }}
    />
  );
}
