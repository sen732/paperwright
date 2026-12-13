/**
 * Measurement: distances, perimeters and areas drawn on a page and kept in the file as standard annotations (Line, PolyLine and
 * Polygon) with a /Measure dictionary (ISO 32000, "real world" coordinates). The number written on the page is computed here from
 * the points and the scale; it is never taken from the interface. Reading back recomputes every measurement from its own points and
 * its own /Measure dictionary, so a reader can see whether the text still agrees with the geometry (for example after the page was
 * scaled by another program).
 *
 * Scale: `unitsPerPoint` is how many real-world units one point of the page stands for. Without calibration the page is taken at
 * its printed size (1 pt = 1/72 inch, times the page's /UserUnit), so a distance reads as the length on paper.
 */

import { PDFArray, PDFDict, PDFHexString, PDFNumber, PDFRef, PDFString, StandardFonts, type PDFContext, type PDFDocument, type PDFObject } from 'pdf-lib';
import { PaperwrightError } from '../../shared/errors';
import { pdfDate, toUser, uniqueId, userToDisplay } from './annotations';
import { visibleBox } from './page-boxes';
import { N, arrayOf, dictOf, items, nameOf, numberOf, refKey, textOf } from './pdf-objects';

export type MeasureUnit = 'pt' | 'in' | 'ft' | 'yd' | 'mi' | 'mm' | 'cm' | 'm' | 'km';
export type MeasureKind = 'distance' | 'perimeter' | 'area';

/** How many of each unit make one inch. */
export const UNITS_PER_INCH: Readonly<Record<MeasureUnit, number>> = { pt: 72, in: 1, ft: 1 / 12, yd: 1 / 36, mi: 1 / 63360, mm: 25.4, cm: 2.54, m: 0.0254, km: 0.0000254 };
export const MEASURE_UNITS = Object.keys(UNITS_PER_INCH) as MeasureUnit[];
const AREA_LABEL: Record<MeasureUnit, string> = { pt: 'sq pt', in: 'sq in', ft: 'sq ft', yd: 'sq yd', mi: 'sq mi', mm: 'sq mm', cm: 'sq cm', m: 'sq m', km: 'sq km' };

export interface MeasureScale {
  unit: MeasureUnit;
  /** Real-world units (of `unit`) that one point of the page stands for. Ignored (and may be 0) when `paper` is set. */
  unitsPerPoint: number;
  /** Use the page at its printed size: the engine reads the page's /UserUnit and works out `unitsPerPoint` itself. */
  paper?: boolean;
}

type Pt = { x: number; y: number };
type Box = { x0: number; y0: number; x1: number; y1: number };

export interface MeasureSpec {
  kind: MeasureKind;
  /** Points on the page as displayed, from its top-left. */
  points: Pt[];
  scale: MeasureScale;
  /** Digits after the decimal point, 0 to 6. */
  decimals: number;
  color: { r: number; g: number; b: number };
  author: string;
  /** Text size of the written value, 6 to 48 points. */
  fontSize?: number;
}

const fail = (detail: string): PaperwrightError => new PaperwrightError('edit-invalid-selection', `This measurement cannot be added: ${detail}.`);
const num = (n: number): string => (Math.round(n * 10000) / 10000).toString();
const finitePt = (p: Pt | undefined): boolean => !!p && Number.isFinite(p.x) && Number.isFinite(p.y) && Math.abs(p.x) < 1e6 && Math.abs(p.y) < 1e6;

// ---------------------------------------------------------------------------------------------------------------
// Scale and arithmetic
// ---------------------------------------------------------------------------------------------------------------

/** The page at its printed size: one point is 1/72 inch (times the page's /UserUnit). */
export function paperScale(unit: MeasureUnit, userUnit = 1): MeasureScale {
  return { unit, unitsPerPoint: (UNITS_PER_INCH[unit] / 72) * userUnit };
}

/** The scale that makes a drawn length (points on the page) equal a known real length. */
export function calibrate(pageLengthPoints: number, realLength: number, unit: MeasureUnit): MeasureScale {
  if (!(pageLengthPoints > 0) || !Number.isFinite(pageLengthPoints)) throw fail('the calibration line has no length');
  if (!(realLength > 0) || !Number.isFinite(realLength)) throw fail('the real length must be a number above zero');
  return { unit, unitsPerPoint: realLength / pageLengthPoints };
}

export const segmentLength = (a: Pt, b: Pt): number => Math.hypot(b.x - a.x, b.y - a.y);

export function pathLength(points: Pt[], closed: boolean): number {
  let total = 0;
  for (let i = 1; i < points.length; i++) total += segmentLength(points[i - 1] as Pt, points[i] as Pt);
  if (closed && points.length > 2) total += segmentLength(points[points.length - 1] as Pt, points[0] as Pt);
  return total;
}

/** The area of a simple polygon (shoelace formula), always positive. */
export function polygonArea(points: Pt[]): number {
  let s = 0;
  for (let i = 0; i < points.length; i++) {
    const a = points[i] as Pt;
    const b = points[(i + 1) % points.length] as Pt;
    s += a.x * b.y - b.x * a.y;
  }
  return Math.abs(s) / 2;
}

function crosses(p1: Pt, p2: Pt, p3: Pt, p4: Pt): boolean {
  const d = (a: Pt, b: Pt, c: Pt): number => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
  const d1 = d(p3, p4, p1);
  const d2 = d(p3, p4, p2);
  const d3 = d(p1, p2, p3);
  const d4 = d(p1, p2, p4);
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
}

/** True when two sides of the polygon cross each other (its area would then be ambiguous). */
export function selfIntersects(points: Pt[]): boolean {
  const n = points.length;
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      if (Math.abs(i - j) <= 1 || (i === 0 && j === n - 1)) continue;
      if (crosses(points[i] as Pt, points[(i + 1) % n] as Pt, points[j] as Pt, points[(j + 1) % n] as Pt)) return true;
    }
  }
  return false;
}

export interface MeasureResult {
  /** The value in the scale's unit (square units for an area). */
  value: number;
  /** For an area, the length of its outline in the scale's unit. */
  perimeter: number | null;
  text: string;
  unitLabel: string;
}

export function formatValue(value: number, decimals: number): string {
  return value.toFixed(decimals);
}

export function computeMeasure(kind: MeasureKind, points: Pt[], scale: MeasureScale, decimals: number): MeasureResult {
  const k = scale.unitsPerPoint;
  if (kind === 'area') {
    const value = polygonArea(points) * k * k;
    return { value, perimeter: pathLength(points, true) * k, text: `${formatValue(value, decimals)} ${AREA_LABEL[scale.unit]}`, unitLabel: AREA_LABEL[scale.unit] };
  }
  const value = (kind === 'distance' ? segmentLength(points[0] as Pt, points[1] as Pt) : pathLength(points, false)) * k;
  return { value, perimeter: null, text: `${formatValue(value, decimals)} ${scale.unit}`, unitLabel: scale.unit };
}

export function validateMeasure(spec: MeasureSpec): void {
  if (!spec || !['distance', 'perimeter', 'area'].includes(spec.kind)) throw fail('that kind of measurement is not available');
  if (!Array.isArray(spec.points) || !spec.points.every(finitePt)) throw fail('a point is not valid');
  if (!spec.scale || !MEASURE_UNITS.includes(spec.scale.unit) || (spec.scale.paper !== true && !(spec.scale.unitsPerPoint > 1e-9 && spec.scale.unitsPerPoint < 1e9))) throw fail('the scale is not valid');
  if (!Number.isInteger(spec.decimals) || spec.decimals < 0 || spec.decimals > 6) throw fail('the number of decimals must be 0 to 6');
  for (const c of [spec.color?.r, spec.color?.g, spec.color?.b]) if (!(typeof c === 'number' && c >= 0 && c <= 1)) throw fail('the colour is not valid');
  if (typeof spec.author !== 'string' || spec.author.length > 200) throw fail('the author name is too long');
  if (spec.fontSize !== undefined && !(spec.fontSize >= 6 && spec.fontSize <= 48)) throw fail('the text size must be 6 to 48 points');
  const n = spec.points.length;
  if (spec.kind === 'distance') {
    if (n !== 2) throw fail('a distance needs two points');
    if (segmentLength(spec.points[0] as Pt, spec.points[1] as Pt) < 1) throw fail('the distance is too short to measure');
  } else if (spec.kind === 'perimeter') {
    if (n < 2 || n > 2000) throw fail('a perimeter needs 2 to 2000 points');
    if (pathLength(spec.points, false) < 1) throw fail('the path is too short to measure');
  } else {
    if (n < 3 || n > 2000) throw fail('an area needs 3 to 2000 points');
    if (selfIntersects(spec.points)) throw fail('the sides of the shape cross each other, so its area would be ambiguous; draw it again without crossing');
    if (polygonArea(spec.points) < 1) throw fail('the shape has no area');
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------------------------------------------

const ratioText = (scale: MeasureScale): string => {
  const real = scale.unitsPerPoint * 72;
  return `1 in = ${Number(real.toPrecision(6))} ${scale.unit}`;
};

function numberFormat(ctx: PDFContext, unit: string, c: number, decimals: number): PDFObject {
  return ctx.obj({ Type: 'NumberFormat', U: PDFString.of(unit), C: c, F: N('D'), D: 10 ** decimals, FD: true });
}

function measureDict(ctx: PDFContext, spec: MeasureSpec): PDFObject {
  const { scale, decimals } = spec;
  return ctx.obj({
    Type: 'Measure',
    Subtype: 'RL',
    R: PDFString.of(ratioText(scale)),
    // user-space points -> real units; distances and areas then use the value as it is (factor 1)
    X: ctx.obj([numberFormat(ctx, scale.unit, scale.unitsPerPoint, decimals)]),
    D: ctx.obj([numberFormat(ctx, scale.unit, 1, decimals)]),
    A: ctx.obj([numberFormat(ctx, AREA_LABEL[scale.unit], 1, decimals)]),
  });
}

/** Adds one measurement to a page and returns its reference. `rotation` is the page's /Rotate. */
export async function addMeasurement(doc: PDFDocument, leaf: PDFDict, leafRef: PDFRef, rotation: number, spec: MeasureSpec): Promise<PDFRef> {
  validateMeasure(spec);
  const ctx = doc.context;
  if (spec.scale.paper) {
    const userUnit = numberOf(ctx, leaf.get(N('UserUnit')));
    spec = { ...spec, scale: paperScale(spec.scale.unit, userUnit !== undefined && userUnit > 0 ? userUnit : 1) };
  }
  const { crop } = visibleBox(ctx, leaf);
  const landscape = rotation === 90 || rotation === 270;
  const dispH = landscape ? crop.x1 - crop.x0 : crop.y1 - crop.y0;
  const user = (p: Pt): Pt => toUser(crop, rotation, p.x, dispH - p.y);
  const pts = spec.points.map(user);
  const result = computeMeasure(spec.kind, spec.points, spec.scale, spec.decimals);
  const size = spec.fontSize ?? 10;
  const font = await doc.embedFont(StandardFonts.Helvetica, { subset: false });
  const text = result.text;
  const tw = font.widthOfTextAtSize(text, size);
  const th = size * 1.2;
  // where the value is written (in displayed coordinates): the middle of the longest side, or the middle of the shape's box
  let anchor: Pt;
  if (spec.kind === 'area') {
    const xs = spec.points.map((p) => p.x);
    const ys = spec.points.map((p) => p.y);
    anchor = { x: (Math.min(...xs) + Math.max(...xs)) / 2, y: (Math.min(...ys) + Math.max(...ys)) / 2 };
  } else {
    let best = 0;
    let at = 0;
    for (let i = 1; i < spec.points.length; i++) {
      const l = segmentLength(spec.points[i - 1] as Pt, spec.points[i] as Pt);
      if (l > best) (best = l), (at = i);
    }
    const a = spec.points[at - 1] as Pt;
    const b = spec.points[at] as Pt;
    anchor = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 - th * 0.8 };
  }
  // The value is upright as the page is shown: its box is laid out in displayed space, then turned into the page's own space.
  const labelDisplay = [{ x: anchor.x - tw / 2 - 2, y: anchor.y - th / 2 }, { x: anchor.x + tw / 2 + 2, y: anchor.y - th / 2 }, { x: anchor.x + tw / 2 + 2, y: anchor.y + th / 2 }, { x: anchor.x - tw / 2 - 2, y: anchor.y + th / 2 }].map(user);
  const lw = 1.5;
  const all = [...pts, ...labelDisplay];
  const rect: Box = { x0: Math.min(...all.map((p) => p.x)) - lw, y0: Math.min(...all.map((p) => p.y)) - lw, x1: Math.max(...all.map((p) => p.x)) + lw, y1: Math.max(...all.map((p) => p.y)) + lw };
  const colour = `${num(spec.color.r)} ${num(spec.color.g)} ${num(spec.color.b)}`;
  const path = pts.map((p, i) => `${num(p.x)} ${num(p.y)} ${i === 0 ? 'm' : 'l'}`).join(' ') + (spec.kind === 'area' ? ' h' : '');
  // text origin (left end of the baseline) in the page's own space, with the text turned to read upright
  const origin = user({ x: anchor.x - tw / 2, y: anchor.y + th * 0.3 });
  const theta = (rotation * Math.PI) / 180;
  const c = Math.cos(theta);
  const s = Math.sin(theta);
  const body =
    `${colour} RG ${num(lw)} w 1 J 1 j\n${path} S\n` +
    `1 1 1 rg ${labelDisplay.map((p, i) => `${num(p.x)} ${num(p.y)} ${i === 0 ? 'm' : 'l'}`).join(' ')} h f\n` +
    `${colour} rg\nBT\n/Helv ${num(size)} Tf\n${num(c)} ${num(s)} ${num(-s)} ${num(c)} ${num(origin.x)} ${num(origin.y)} Tm\n${font.encodeText(text).toString()} Tj\nET`;
  const resources = ctx.obj({ Font: ctx.obj({ Helv: font.ref }) });
  const ap = ctx.register(ctx.stream(new TextEncoder().encode(`${body}\n`), { Type: 'XObject', Subtype: 'Form', BBox: [rect.x0, rect.y0, rect.x1, rect.y1], Resources: resources } as never));
  const now = pdfDate(new Date());
  const dict = PDFDict.withContext(ctx);
  const set = (k: string, v: PDFObject): void => dict.set(N(k), v);
  const flat = pts.flatMap((p) => [p.x, p.y]);
  set('Type', N('Annot'));
  if (spec.kind === 'distance') {
    set('Subtype', N('Line'));
    set('L', ctx.obj(flat));
    set('IT', N('LineDimension'));
    set('LE', ctx.obj([N('None'), N('None')]));
  } else {
    set('Subtype', N(spec.kind === 'area' ? 'Polygon' : 'PolyLine'));
    set('Vertices', ctx.obj(flat));
    set('IT', N(spec.kind === 'area' ? 'PolygonDimension' : 'PolyLineDimension'));
  }
  set('Rect', ctx.obj([rect.x0, rect.y0, rect.x1, rect.y1]));
  set('F', PDFNumber.of(4));
  set('C', ctx.obj([spec.color.r, spec.color.g, spec.color.b]));
  set('BS', ctx.obj({ W: lw, S: 'S' }));
  set('NM', PDFHexString.fromText(uniqueId()));
  set('T', PDFHexString.fromText(spec.author));
  set('M', PDFString.of(now));
  set('CreationDate', PDFString.of(now));
  set('P', leafRef);
  set('Contents', PDFHexString.fromText(text));
  set('Measure', measureDict(ctx, spec));
  set('AP', ctx.obj({ N: ap }));
  const ref = ctx.register(dict);
  const existing = ctx.lookup(leaf.get(N('Annots')));
  if (existing instanceof PDFArray) existing.push(ref);
  else leaf.set(N('Annots'), ctx.obj([ref]));
  return ref;
}

// ---------------------------------------------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------------------------------------------

export interface MeasurementInfo {
  /** The annotation's id for `delete-annotation`. */
  id: string;
  /** 0-based page. */
  page: number;
  kind: MeasureKind;
  /** Points on the page as displayed, from its top-left. */
  points: Pt[];
  /** Recomputed from the points and the annotation's own scale. */
  value: number;
  perimeter: number | null;
  unit: string;
  /** The value as written on the page (the annotation's contents). */
  written: string;
  /** The recomputed value, formatted like the written one. */
  computed: string;
  /** The written value agrees with the geometry and the scale. */
  consistent: boolean;
  ratio: string;
  /** The scale this measurement was made with (when it uses a unit this tool knows), for continuing in the same scale. */
  scale: MeasureScale | null;
  author: string;
  /** Things that could not be read or were not understood. */
  problems: string[];
}

function readFormat(ctx: PDFContext, value: PDFObject | undefined): { unit: string; c: number; d: number } | null {
  const first = items(arrayOf(ctx, value))[0];
  const dict = dictOf(ctx, first);
  if (!dict) return null;
  const unit = textOf(ctx, dict.get(N('U')));
  const c = numberOf(ctx, dict.get(N('C')));
  if (unit === undefined || unit === null || c === undefined || !(c > 0)) return null;
  const d = numberOf(ctx, dict.get(N('D'))) ?? 100;
  return { unit, c, d };
}

/** Every measurement annotation (Line, PolyLine, Polygon with a /Measure dictionary), recomputed from its own geometry. */
export function listMeasurements(doc: PDFDocument, rotations: number[]): MeasurementInfo[] {
  const ctx = doc.context;
  const out: MeasurementInfo[] = [];
  doc.getPages().forEach((page, index) => {
    const { crop } = visibleBox(ctx, page.node);
    const rotation = rotations[index] ?? 0;
    for (const entry of items(arrayOf(ctx, page.node.get(N('Annots'))))) {
      const annot = dictOf(ctx, entry);
      if (!annot || !(entry instanceof PDFRef)) continue;
      const subtype = nameOf(ctx, annot.get(N('Subtype')))?.decodeText() ?? '';
      if (subtype !== 'Line' && subtype !== 'PolyLine' && subtype !== 'Polygon') continue;
      const measure = dictOf(ctx, annot.get(N('Measure')));
      if (!measure) continue;
      const problems: string[] = [];
      const raw = items(arrayOf(ctx, annot.get(N(subtype === 'Line' ? 'L' : 'Vertices')))).map((v) => numberOf(ctx, v) ?? Number.NaN);
      const user: Pt[] = [];
      for (let i = 0; i + 1 < raw.length; i += 2) user.push({ x: raw[i] as number, y: raw[i + 1] as number });
      if (user.length < 2 || user.some((p) => !finitePt(p))) continue;
      const points = user.map((p) => userToDisplay(crop, rotation, p));
      const kind: MeasureKind = subtype === 'Polygon' ? 'area' : subtype === 'Line' ? 'distance' : 'perimeter';
      const x = readFormat(ctx, measure.get(N('X')));
      const d = readFormat(ctx, measure.get(N('D')));
      const a = readFormat(ctx, measure.get(N('A')));
      const written = textOf(ctx, annot.get(N('Contents'))) ?? '';
      const ratio = textOf(ctx, measure.get(N('R'))) ?? '';
      if (!x) problems.push('The measurement has no readable scale.');
      if (kind === 'area' ? !a : !d) problems.push('The measurement has no readable unit.');
      if (nameOf(ctx, measure.get(N('Subtype')))?.decodeText() !== 'RL') problems.push('Only real-world (RL) measurements are understood.');
      const xc = x?.c ?? Number.NaN;
      const decimals = Math.max(0, Math.round(Math.log10(((kind === 'area' ? a : d)?.d ?? 100) || 100)));
      let value = Number.NaN;
      let perimeter: number | null = null;
      let unit = '';
      if (kind === 'area') {
        value = polygonArea(user) * xc * xc * (a?.c ?? Number.NaN);
        perimeter = pathLength(user, true) * xc;
        unit = a?.unit ?? '';
      } else {
        value = (kind === 'distance' ? segmentLength(user[0] as Pt, user[1] as Pt) : pathLength(user, false)) * xc * (d?.c ?? Number.NaN);
        unit = d?.unit ?? '';
      }
      const computed = Number.isFinite(value) ? `${formatValue(value, decimals)} ${unit}` : '';
      const knownUnit = MEASURE_UNITS.find((u) => u === x?.unit) ?? null;
      out.push({
        id: refKey(entry),
        page: index,
        kind,
        points,
        value,
        perimeter,
        unit,
        written,
        computed,
        consistent: computed !== '' && written === computed,
        ratio,
        scale: knownUnit && x ? { unit: knownUnit, unitsPerPoint: x.c * (kind === 'area' ? 1 : (d?.c ?? 1)) } : null,
        author: textOf(ctx, annot.get(N('T'))) ?? '',
        problems,
      });
    }
  });
  return out;
}

/** The measurements as a CSV file (RFC 4180 quoting; text starting with = + - @ is neutralised so a spreadsheet never runs it). */
export function measurementsCsv(rows: MeasurementInfo[]): string {
  const cell = (v: string | number): string => {
    let t = String(v);
    if (/^[=+\-@\t\r]/.test(t)) t = `'${t}`;
    return /[",\r\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
  };
  const lines = [['Page', 'Type', 'Value', 'Unit', 'Written', 'Outline length', 'Scale', 'Author', 'Consistent'].join(',')];
  for (const m of rows) {
    lines.push([m.page + 1, m.kind, Number.isFinite(m.value) ? m.value : '', m.unit, m.written, m.perimeter ?? '', m.ratio, m.author, m.consistent ? 'yes' : 'no'].map(cell).join(','));
  }
  return `${lines.join('\r\n')}\r\n`;
}
