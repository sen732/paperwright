import { useEffect, useRef, useState } from 'react';
import { MEASURE_UNITS, calibrate, type MeasureScale, type MeasureUnit, type MeasurementInfo } from '../../engine/edit';
import type { MeasureTool } from '../viewer/measure-layer';

export interface MeasureConfig {
  unit: MeasureUnit;
  decimals: number;
  /** Set by calibration or by taking over the scale of an existing measurement; null: the page at its printed size. */
  scale: MeasureScale | null;
  scaleLabel: string;
}

export interface MeasurePanelProps {
  tool: MeasureTool;
  onTool(tool: MeasureTool): void;
  config: MeasureConfig;
  onConfig(config: MeasureConfig): void;
  /** Length in page points of the calibration line just drawn, or null. */
  calibration: number | null;
  onCalibrated(): void;
  list(): Promise<MeasurementInfo[]>;
  /** Changes whenever the document does, so the list is read again. */
  documentKey: string;
  busy: boolean;
  note: string | null;
  onGoTo(page: number): void;
  onDelete(info: MeasurementInfo): void;
  onExport(rows: MeasurementInfo[]): void;
  onDone(): void;
}

const TOOLS: Array<{ tool: MeasureTool; label: string; hint: string }> = [
  { tool: 'distance', label: 'Distance', hint: 'Click the two ends.' },
  { tool: 'perimeter', label: 'Perimeter', hint: 'Click each corner; double-click or press Enter to finish.' },
  { tool: 'area', label: 'Area', hint: 'Click each corner; double-click, press Enter or click the first point to close the shape.' },
  { tool: 'calibrate', label: 'Calibrate', hint: 'Click the two ends of something whose real length you know.' },
];

/**
 * The measuring bar: choose what to measure, the unit and the digits, calibrate the page to a known length, and see, go to, delete
 * and export the measurements already in the document. A measurement whose written number no longer agrees with its own points
 * and scale is flagged.
 */
export function MeasurePanel(props: MeasurePanelProps) {
  const [rows, setRows] = useState<MeasurementInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [real, setReal] = useState('');
  const [calUnit, setCalUnit] = useState<MeasureUnit>('ft');
  const seq = useRef(0);
  useEffect(() => {
    const mine = ++seq.current;
    props.list().then(
      (r) => {
        if (mine === seq.current) {
          setRows(r);
          setError(null);
        }
      },
      (e: unknown) => {
        if (mine === seq.current) setError(e instanceof Error ? e.message : 'The measurements could not be read.');
      },
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.documentKey]);
  const hint = TOOLS.find((t) => t.tool === props.tool)?.hint ?? '';
  const realNumber = Number(real.replace(',', '.'));
  const canApply = props.calibration !== null && Number.isFinite(realNumber) && realNumber > 0;
  return (
    <div className="pw-measurebar" role="group" aria-label="Measure" data-testid="measure-panel" style={{ display: 'grid', gap: 6, padding: 8, borderTop: '1px solid var(--border)', maxHeight: 260, overflow: 'auto' }}>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
        {TOOLS.map((t) => (
          <button key={t.tool} type="button" data-testid={`measure-tool-${t.tool}`} aria-pressed={props.tool === t.tool} onClick={() => props.onTool(t.tool)}>
            {t.label}
          </button>
        ))}
        <label>
          Unit{' '}
          <select
            data-testid="measure-unit"
            value={props.config.unit}
            onChange={(e) => {
              const unit = e.target.value as MeasureUnit;
              // changing the unit of a calibrated scale converts it, so the same drawn length still means the same real length
              props.onConfig({ ...props.config, unit, ...(props.config.scale ? { scale: convert(props.config.scale, unit), scaleLabel: props.config.scaleLabel } : {}) });
            }}
          >
            {MEASURE_UNITS.map((u) => (
              <option key={u} value={u}>
                {u}
              </option>
            ))}
          </select>
        </label>
        <label>
          Decimals{' '}
          <select data-testid="measure-decimals" value={props.config.decimals} onChange={(e) => props.onConfig({ ...props.config, decimals: Number(e.target.value) })}>
            {[0, 1, 2, 3, 4].map((d) => (
              <option key={d} value={d}>
                {d}
              </option>
            ))}
          </select>
        </label>
        <span data-testid="measure-scale">Scale: {props.config.scaleLabel}</span>
        {props.config.scale && (
          <button type="button" data-testid="measure-reset-scale" onClick={() => props.onConfig({ ...props.config, scale: null, scaleLabel: 'page at printed size' })}>
            Use printed size
          </button>
        )}
        <button type="button" data-testid="measure-done" onClick={props.onDone}>
          Done
        </button>
      </div>
      <div style={{ fontSize: 12 }} data-testid="measure-hint">{props.note ?? hint}</div>
      {props.calibration !== null && (
        <form
          data-testid="measure-calibrate-form"
          style={{ display: 'flex', gap: 6, alignItems: 'center' }}
          onSubmit={(e) => {
            e.preventDefault();
            if (!canApply || props.calibration === null) return;
            const scale = calibrate(props.calibration, realNumber, calUnit);
            props.onConfig({ ...props.config, unit: calUnit, scale, scaleLabel: `calibrated, 1 in on the page = ${Number((scale.unitsPerPoint * 72).toPrecision(5))} ${calUnit}` });
            setReal('');
            props.onCalibrated();
          }}
        >
          The line you drew is{' '}
          <input data-testid="measure-real" aria-label="Real length" value={real} onChange={(e) => setReal(e.target.value)} size={8} />
          <select data-testid="measure-real-unit" aria-label="Unit of the real length" value={calUnit} onChange={(e) => setCalUnit(e.target.value as MeasureUnit)}>
            {MEASURE_UNITS.map((u) => (
              <option key={u} value={u}>
                {u}
              </option>
            ))}
          </select>
          <button type="submit" data-testid="measure-apply" disabled={!canApply}>
            Set scale
          </button>
        </form>
      )}
      <div data-testid="measure-list">
        {error && <div role="alert">{error}</div>}
        {rows && rows.length === 0 && <div data-testid="measure-empty" style={{ fontSize: 12 }}>No measurements in this document yet.</div>}
        {rows && rows.length > 0 && (
          <>
            <table style={{ width: '100%', fontSize: 12 }}>
              <tbody>
                {rows.map((m) => (
                  <tr key={m.id} data-testid="measure-row">
                    <td>p. {m.page + 1}</td>
                    <td>{m.kind === 'distance' ? 'Distance' : m.kind === 'perimeter' ? 'Perimeter' : 'Area'}</td>
                    <td data-testid="measure-value">{m.written || m.computed}</td>
                    <td>
                      {!m.consistent && (
                        <span data-testid="measure-mismatch" title={m.problems.join(' ') || `The page now gives ${m.computed || 'no value'}.`}>
                          ⚠ does not match its points{m.computed ? ` (${m.computed})` : ''}
                        </span>
                      )}
                      {m.consistent && m.kind === 'area' && m.perimeter !== null && <span>outline {Number(m.perimeter.toFixed(3))} {m.scale?.unit ?? ''}</span>}
                    </td>
                    <td>
                      <button type="button" onClick={() => props.onGoTo(m.page + 1)}>Go to</button>
                      {m.scale && (
                        <button type="button" data-testid="measure-use-scale" title={`Measure in this scale: ${m.ratio}`} onClick={() => m.scale && props.onConfig({ ...props.config, unit: m.scale.unit, scale: m.scale, scaleLabel: m.ratio || 'taken from a measurement' })}>
                          Use scale
                        </button>
                      )}
                      <button type="button" data-testid="measure-delete" aria-label={`Delete the ${m.kind} on page ${m.page + 1}`} disabled={props.busy} onClick={() => props.onDelete(m)}>
                        Delete
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <button type="button" data-testid="measure-export" onClick={() => props.onExport(rows)}>
              Save list as CSV…
            </button>
          </>
        )}
      </div>
    </div>
  );
}

/** The same scale in another unit: one drawn length keeps its real length. */
function convert(scale: MeasureScale, unit: MeasureUnit): MeasureScale {
  return { unit, unitsPerPoint: scale.unitsPerPoint * (UNIT_RATIO[unit] / UNIT_RATIO[scale.unit]) };
}
const UNIT_RATIO: Record<MeasureUnit, number> = { pt: 72, in: 1, ft: 1 / 12, yd: 1 / 36, mi: 1 / 63360, mm: 25.4, cm: 2.54, m: 0.0254, km: 0.0000254 };
