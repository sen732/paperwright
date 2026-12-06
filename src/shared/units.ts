/** Lengths for page setup dialogs. PDF measures in points (1/72 inch); people think in inches or millimetres. */

export type LengthUnit = 'pt' | 'in' | 'mm';

const POINTS_PER: Record<LengthUnit, number> = { pt: 1, in: 72, mm: 72 / 25.4 };

export const UNIT_LABELS: Record<LengthUnit, string> = { pt: 'points', in: 'inches', mm: 'millimetres' };

export function toPoints(value: number, unit: LengthUnit): number {
  return value * POINTS_PER[unit];
}

export function fromPoints(points: number, unit: LengthUnit): number {
  return points / POINTS_PER[unit];
}

/** A length typed by a person: a plain number (a decimal comma is accepted). null if it is not one. */
export function parseLength(text: string): number | null {
  const cleaned = text.trim().replace(',', '.');
  if (!/^[+-]?(\d+\.?\d*|\.\d+)$/.test(cleaned)) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

/** A length for showing: at most 2 decimals for points and millimetres, 3 for inches, no trailing zeros. */
export function formatLength(points: number, unit: LengthUnit): string {
  const v = fromPoints(points, unit);
  const places = unit === 'in' ? 3 : 2;
  return String(Number(v.toFixed(places)));
}

export interface PaperSize {
  name: string;
  /** Portrait, in points. */
  width: number;
  height: number;
}

export const PAPER_SIZES: readonly PaperSize[] = [
  { name: 'Letter', width: 612, height: 792 },
  { name: 'Legal', width: 612, height: 1008 },
  { name: 'Tabloid', width: 792, height: 1224 },
  { name: 'A3', width: 841.89, height: 1190.55 },
  { name: 'A4', width: 595.28, height: 841.89 },
  { name: 'A5', width: 419.53, height: 595.28 },
  { name: 'B5', width: 498.9, height: 708.66 },
];
