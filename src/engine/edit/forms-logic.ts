/**
 * Field formatting, range checks and calculations.
 *
 * They are stored the way Acrobat stores them, as the standard JavaScript calls in the field's additional actions
 * (`/AA`: `/F` format, `/K` keystroke, `/V` validate, `/C` calculate) and `/AcroForm /CO` (calculation order), so other
 * PDF readers understand them. Paperwright never runs JavaScript: it writes and reads only the fixed call shapes below and
 * evaluates them natively. A field with any other script is reported as having a custom script that is not run.
 */

import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFString, type PDFContext, type PDFObject } from 'pdf-lib';
import { PaperwrightError } from '../../shared/errors';
import { N, dictOf, resolve } from './pdf-objects';

export type NumberSeparator = 'comma-dot' | 'none-dot' | 'dot-comma' | 'none-comma';
export type NegativeStyle = 'minus' | 'red' | 'parens' | 'parens-red';
export type FieldFormat =
  | { kind: 'none' }
  | { kind: 'number'; decimals: number; separator: NumberSeparator; negative: NegativeStyle; currency?: string; currencyBefore?: boolean }
  | { kind: 'percent'; decimals: number; separator: NumberSeparator }
  | { kind: 'date'; pattern: DatePattern }
  | { kind: 'time'; pattern: TimePattern };
export const DATE_PATTERNS = ['yyyy-mm-dd', 'dd/mm/yyyy', 'mm/dd/yyyy', 'dd.mm.yyyy', 'd mmm yyyy', 'mmmm d, yyyy'] as const;
export type DatePattern = (typeof DATE_PATTERNS)[number];
export const TIME_PATTERNS = ['HH:MM', 'h:MM tt', 'HH:MM:ss'] as const;
export type TimePattern = (typeof TIME_PATTERNS)[number];
export interface FieldValidation {
  min?: number;
  max?: number;
}
export type CalcOp = 'sum' | 'product' | 'average' | 'min' | 'max';
export interface FieldCalculation {
  op: CalcOp;
  fields: string[];
}
export interface FieldLogic {
  format: FieldFormat;
  validation: FieldValidation | null;
  calculation: FieldCalculation | null;
  /** Another script is present on the field: it is kept but never run. */
  customScript: boolean;
}

const fail = (detail: string): PaperwrightError => new PaperwrightError('edit-invalid-selection', detail);
const SEP: NumberSeparator[] = ['comma-dot', 'none-dot', 'dot-comma', 'none-comma'];
const NEG: NegativeStyle[] = ['minus', 'red', 'parens', 'parens-red'];
const OPS: Record<CalcOp, string> = { sum: 'SUM', product: 'PRD', average: 'AVG', min: 'MIN', max: 'MAX' };
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

// ---------------------------------------------------------------------------
// Script text <-> settings
// ---------------------------------------------------------------------------

const jsString = (s: string): string => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
const unJs = (s: string): string => s.replace(/\\(["\\])/g, '$1');

export function formatScripts(format: FieldFormat): { format: string; keystroke: string } | null {
  switch (format.kind) {
    case 'none':
      return null;
    case 'number': {
      const args = `${format.decimals}, ${SEP.indexOf(format.separator)}, ${NEG.indexOf(format.negative)}, 0, ${jsString(format.currency ?? '')}, ${format.currencyBefore === false ? 'false' : 'true'}`;
      return { format: `AFNumber_Format(${args});`, keystroke: `AFNumber_Keystroke(${args});` };
    }
    case 'percent': {
      const args = `${format.decimals}, ${SEP.indexOf(format.separator)}`;
      return { format: `AFPercent_Format(${args});`, keystroke: `AFPercent_Keystroke(${args});` };
    }
    case 'date':
      return { format: `AFDate_FormatEx(${jsString(format.pattern)});`, keystroke: `AFDate_KeystrokeEx(${jsString(format.pattern)});` };
    case 'time':
      return { format: `AFTime_FormatEx(${jsString(format.pattern)});`, keystroke: `AFTime_KeystrokeEx(${jsString(format.pattern)});` };
  }
}

export function checkFormat(format: FieldFormat): void {
  if (format.kind === 'number' || format.kind === 'percent') {
    if (!Number.isInteger(format.decimals) || format.decimals < 0 || format.decimals > 10) throw fail('the number of decimal places must be between 0 and 10');
    if (!SEP.includes(format.separator)) throw fail('that thousands separator style is not available');
    if (format.kind === 'number') {
      if (!NEG.includes(format.negative)) throw fail('that negative number style is not available');
      if ((format.currency ?? '').length > 8 || /[\u0000-\u001f]/.test(format.currency ?? '')) throw fail('the currency symbol is too long or has a control character');
    }
  } else if (format.kind === 'date') {
    if (!DATE_PATTERNS.includes(format.pattern)) throw fail('that date format is not available');
  } else if (format.kind === 'time') {
    if (!TIME_PATTERNS.includes(format.pattern)) throw fail('that time format is not available');
  } else if (format.kind !== 'none') throw fail('that format is not available');
}

export function validateScript(v: FieldValidation): string {
  const has = (x: number | undefined): x is number => x !== undefined;
  if ((has(v.min) && !Number.isFinite(v.min)) || (has(v.max) && !Number.isFinite(v.max))) throw fail('the limits must be numbers');
  if (has(v.min) && has(v.max) && v.min > v.max) throw fail('the smallest value is larger than the largest');
  return `AFRange_Validate(${has(v.min)}, ${v.min ?? 0}, ${has(v.max)}, ${v.max ?? 0});`;
}

export function calculateScript(c: FieldCalculation): string {
  if (!(c.op in OPS)) throw fail('that calculation is not available');
  if (!Array.isArray(c.fields) || c.fields.length === 0) throw fail('choose at least one field to calculate from');
  if (c.fields.length > 200) throw fail('too many fields in one calculation (200 at most)');
  for (const f of c.fields) if (typeof f !== 'string' || f === '' || f.length > 128 || /[\u0000-\u001f"\\]/.test(f)) throw fail('a field name in the calculation is not valid');
  return `AFSimple_Calculate(${jsString(OPS[c.op])}, new Array (${c.fields.map(jsString).join(', ')}));`;
}

const STR = '"((?:[^"\\\\]|\\\\.)*)"';
function parseFormatScript(js: string): FieldFormat | null {
  const t = js.trim();
  let m = new RegExp(`^AFNumber_Format\\(\\s*(\\d+)\\s*,\\s*(\\d)\\s*,\\s*(\\d)\\s*,\\s*\\d+\\s*,\\s*${STR}\\s*,\\s*(true|false)\\s*\\);?$`).exec(t);
  if (m) {
    const separator = SEP[Number(m[2])];
    const negative = NEG[Number(m[3])];
    if (!separator || !negative) return null;
    const currency = unJs(m[4] as string);
    return { kind: 'number', decimals: Number(m[1]), separator, negative, ...(currency ? { currency } : {}), currencyBefore: m[5] === 'true' };
  }
  m = /^AFPercent_Format\(\s*(\d+)\s*,\s*(\d)\s*\);?$/.exec(t);
  if (m) {
    const separator = SEP[Number(m[2])];
    return separator ? { kind: 'percent', decimals: Number(m[1]), separator } : null;
  }
  m = new RegExp(`^AFDate_FormatEx\\(\\s*${STR}\\s*\\);?$`).exec(t);
  if (m && (DATE_PATTERNS as readonly string[]).includes(unJs(m[1] as string))) return { kind: 'date', pattern: unJs(m[1] as string) as DatePattern };
  m = new RegExp(`^AFTime_FormatEx\\(\\s*${STR}\\s*\\);?$`).exec(t);
  if (m && (TIME_PATTERNS as readonly string[]).includes(unJs(m[1] as string))) return { kind: 'time', pattern: unJs(m[1] as string) as TimePattern };
  return null;
}
function parseValidateScript(js: string): FieldValidation | null {
  const m = /^AFRange_Validate\(\s*(true|false)\s*,\s*(-?[\d.eE+-]+)\s*,\s*(true|false)\s*,\s*(-?[\d.eE+-]+)\s*\);?$/.exec(js.trim());
  if (!m) return null;
  const out: FieldValidation = {};
  if (m[1] === 'true') out.min = Number(m[2]);
  if (m[3] === 'true') out.max = Number(m[4]);
  return out;
}
function parseCalculateScript(js: string): FieldCalculation | null {
  const m = /^AFSimple_Calculate\(\s*"(SUM|PRD|AVG|MIN|MAX)"\s*,\s*new Array\s*\(([\s\S]*)\)\s*\);?$/.exec(js.trim());
  if (!m) return null;
  const names: string[] = [];
  const re = new RegExp(STR, 'g');
  let x: RegExpExecArray | null;
  while ((x = re.exec(m[2] as string))) names.push(unJs(x[1] as string));
  const rest = (m[2] as string).replace(new RegExp(STR, 'g'), '').replace(/[\s,]/g, '');
  if (rest !== '' || names.length === 0) return null;
  const op = (Object.keys(OPS) as CalcOp[]).find((k) => OPS[k] === m[1]);
  return op ? { op, fields: names } : null;
}

function scriptOf(ctx: PDFContext, action: PDFObject | undefined): string | null {
  const dict = dictOf(ctx, action);
  if (!dict) return null;
  const js = resolve(ctx, dict.get(N('JS')));
  if (js instanceof PDFString || js instanceof PDFHexString) return js.decodeText();
  const stream = js as { getContents?: () => Uint8Array } | undefined;
  if (stream && typeof stream.getContents === 'function') return new TextDecoder('latin1').decode(stream.getContents());
  return null;
}

/** What the field's additional actions say, limited to the scripts Paperwright itself understands. */
export function readFieldLogic(ctx: PDFContext, field: PDFDict): FieldLogic {
  const out: FieldLogic = { format: { kind: 'none' }, validation: null, calculation: null, customScript: false };
  let aa: PDFDict | undefined;
  let node: PDFDict | undefined = field;
  for (let hops = 0; node && hops < 32 && !aa; hops++) {
    aa = dictOf(ctx, node.get(N('AA')));
    node = dictOf(ctx, node.get(N('Parent')));
  }
  if (!aa) return out;
  for (const key of ['F', 'K', 'V', 'C']) {
    const js = scriptOf(ctx, aa.get(N(key)));
    if (js === null || js.trim() === '') continue;
    if (key === 'F') {
      const f = parseFormatScript(js);
      if (f) out.format = f;
      else out.customScript = true;
    } else if (key === 'K') {
      if (!/^AF(Number|Percent|Date|Time)\w*_Keystroke(Ex)?\(/.test(js.trim())) out.customScript = true;
    } else if (key === 'V') {
      const v = parseValidateScript(js);
      if (v) out.validation = v;
      else out.customScript = true;
    } else {
      const c = parseCalculateScript(js);
      if (c) out.calculation = c;
      else out.customScript = true;
    }
  }
  return out;
}

function action(ctx: PDFContext, js: string): PDFDict {
  return ctx.obj({ S: 'JavaScript', JS: PDFString.of(js) }) as unknown as PDFDict;
}
function setAction(ctx: PDFContext, aa: PDFDict, key: string, js: string | null): void {
  if (js === null) aa.delete(N(key));
  else aa.set(N(key), ctx.register(action(ctx, js)));
}

/** Writes (or clears, with null / kind 'none') the format, range and calculation of a field. Other scripts are left alone. */
export function writeFieldLogic(doc: PDFDocument, fieldDict: PDFDict, fieldName: string, changes: { format?: FieldFormat; validation?: FieldValidation | null; calculation?: FieldCalculation | null }): void {
  const ctx = doc.context;
  let aa = dictOf(ctx, fieldDict.get(N('AA')));
  if (!aa) {
    aa = ctx.obj({}) as unknown as PDFDict;
    fieldDict.set(N('AA'), aa);
  }
  if (changes.format !== undefined) {
    checkFormat(changes.format);
    const scripts = formatScripts(changes.format);
    setAction(ctx, aa, 'F', scripts?.format ?? null);
    setAction(ctx, aa, 'K', scripts?.keystroke ?? null);
  }
  if (changes.validation !== undefined) setAction(ctx, aa, 'V', changes.validation === null || (changes.validation.min === undefined && changes.validation.max === undefined) ? null : validateScript(changes.validation));
  if (changes.calculation !== undefined) {
    if (changes.calculation !== null && changes.calculation.fields.includes(fieldName)) throw fail('a field cannot be calculated from itself');
    setAction(ctx, aa, 'C', changes.calculation === null ? null : calculateScript(changes.calculation));
  }
  if (aa.keys().length === 0) fieldDict.delete(N('AA'));
}

// ---------------------------------------------------------------------------
// Numbers, dates and times
// ---------------------------------------------------------------------------

const GROUP: Record<NumberSeparator, { group: string; decimal: string }> = {
  'comma-dot': { group: ',', decimal: '.' },
  'none-dot': { group: '', decimal: '.' },
  'dot-comma': { group: '.', decimal: ',' },
  'none-comma': { group: '', decimal: ',' },
};

/** Reads a number typed in the style of the field (the plain form "1234.5" is always accepted). Null when it is not a number. */
export function parseNumber(text: string, separator: NumberSeparator, extra: { percent?: boolean; currency?: string } = {}): number | null {
  let s = text.trim();
  if (s === '') return null;
  if (extra.currency) s = s.split(extra.currency).join('');
  if (extra.percent) s = s.replace(/%\s*$/, '');
  s = s.trim();
  let negative = false;
  if (/^\(.*\)$/.test(s)) {
    negative = true;
    s = s.slice(1, -1).trim();
  }
  if (/^[+-]?\d+(\.\d+)?$/.test(s)) {
    const plain = Number(s);
    return negative ? -plain : plain;
  }
  const { group, decimal } = GROUP[separator];
  if (group) s = s.split(group).join('');
  if (decimal !== '.') s = s.replace(decimal, '.');
  if (!/^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(s)) return null;
  const n = Number(s);
  if (!Number.isFinite(n)) return null;
  return negative ? -n : n;
}

export function formatNumber(n: number, f: { decimals: number; separator: NumberSeparator }): string {
  const { group, decimal } = GROUP[f.separator];
  const fixed = Math.abs(n).toFixed(f.decimals);
  const [whole = '0', frac] = fixed.split('.');
  const grouped = group ? whole.replace(/\B(?=(\d{3})+(?!\d))/g, group) : whole;
  return frac === undefined ? grouped : `${grouped}${decimal}${frac}`;
}

interface Ymd {
  y: number;
  m: number;
  d: number;
}
const pad = (n: number, w = 2): string => String(n).padStart(w, '0');
const daysIn = (y: number, m: number): number => [31, y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1] as number;
const dateOk = ({ y, m, d }: Ymd): boolean => y >= 1 && y <= 9999 && m >= 1 && m <= 12 && d >= 1 && d <= daysIn(y, m);

function dateRegex(pattern: DatePattern): { re: RegExp; order: ('y' | 'm' | 'd')[]; names: boolean } {
  switch (pattern) {
    case 'yyyy-mm-dd':
      return { re: /^(\d{4})-(\d{1,2})-(\d{1,2})$/, order: ['y', 'm', 'd'], names: false };
    case 'dd/mm/yyyy':
      return { re: /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/, order: ['d', 'm', 'y'], names: false };
    case 'mm/dd/yyyy':
      return { re: /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/, order: ['m', 'd', 'y'], names: false };
    case 'dd.mm.yyyy':
      return { re: /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/, order: ['d', 'm', 'y'], names: false };
    case 'd mmm yyyy':
      return { re: /^(\d{1,2}) ([A-Za-z]{3,9}) (\d{4})$/, order: ['d', 'm', 'y'], names: true };
    case 'mmmm d, yyyy':
      return { re: /^([A-Za-z]{3,9}) (\d{1,2}), (\d{4})$/, order: ['m', 'd', 'y'], names: true };
  }
}
export function parseDate(text: string, pattern: DatePattern): Ymd | null {
  const { re, order, names } = dateRegex(pattern);
  const m = re.exec(text.trim());
  if (!m) return null;
  const out: Partial<Ymd> = {};
  order.forEach((k, i) => {
    const raw = m[i + 1] as string;
    if (k === 'm' && names) {
      const idx = MONTHS.findIndex((n) => n.toLowerCase().startsWith(raw.toLowerCase().slice(0, 3)) && n.toLowerCase().startsWith(raw.toLowerCase()));
      out.m = idx + 1;
    } else out[k] = Number(raw);
  });
  const ymd = out as Ymd;
  return dateOk(ymd) ? ymd : null;
}
export function formatDate({ y, m, d }: Ymd, pattern: DatePattern): string {
  const mon = MONTHS[m - 1] as string;
  switch (pattern) {
    case 'yyyy-mm-dd':
      return `${pad(y, 4)}-${pad(m)}-${pad(d)}`;
    case 'dd/mm/yyyy':
      return `${pad(d)}/${pad(m)}/${pad(y, 4)}`;
    case 'mm/dd/yyyy':
      return `${pad(m)}/${pad(d)}/${pad(y, 4)}`;
    case 'dd.mm.yyyy':
      return `${pad(d)}.${pad(m)}.${pad(y, 4)}`;
    case 'd mmm yyyy':
      return `${d} ${mon.slice(0, 3)} ${y}`;
    case 'mmmm d, yyyy':
      return `${mon} ${d}, ${y}`;
  }
}
function parseTime(text: string): { h: number; m: number; s: number } | null {
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(am|pm)?$/i.exec(text.trim());
  if (!m) return null;
  let h = Number(m[1]);
  const min = Number(m[2]);
  const s = m[3] ? Number(m[3]) : 0;
  if (m[4]) {
    if (h < 1 || h > 12) return null;
    h = (h % 12) + (m[4].toLowerCase() === 'pm' ? 12 : 0);
  }
  return h > 23 || min > 59 || s > 59 ? null : { h, m: min, s };
}
function formatTime(t: { h: number; m: number; s: number }, pattern: TimePattern): string {
  if (pattern === 'HH:MM') return `${pad(t.h)}:${pad(t.m)}`;
  if (pattern === 'HH:MM:ss') return `${pad(t.h)}:${pad(t.m)}:${pad(t.s)}`;
  return `${t.h % 12 === 0 ? 12 : t.h % 12}:${pad(t.m)} ${t.h < 12 ? 'am' : 'pm'}`;
}

export interface Shown {
  /** What goes into /V. */
  stored: string;
  /** What the page shows. */
  text: string;
  /** Draw in red (negative number, red style). */
  red: boolean;
}

/** Applies the field's format and range to typed text. Throws with the reason when the value is not acceptable. */
export function applyLogic(text: string, logic: Pick<FieldLogic, 'format' | 'validation'>): Shown {
  const { format, validation } = logic;
  if (text === '') return { stored: '', text: '', red: false };
  const f = format;
  let stored = text;
  let shown = text;
  let red = false;
  let value: number | null = null;
  if (f.kind === 'number' || f.kind === 'percent') {
    const n = parseNumber(text, f.separator, f.kind === 'percent' ? { percent: true } : { currency: f.currency });
    if (n === null) throw fail(`"${text}" is not a number`);
    value = n;
    stored = String(f.kind === 'percent' && /%\s*$/.test(text) ? n / 100 : n);
    if (f.kind === 'percent') {
      const pct = (/%\s*$/.test(text) ? n : n * 100) * 1;
      shown = `${formatNumber(pct, f)}%`;
      if (pct < 0) shown = `-${shown}`;
    } else {
      const body = formatNumber(n, f);
      const neg = n < 0 && Number(Math.abs(n).toFixed(f.decimals)) !== 0;
      const withCur = f.currency ? (f.currencyBefore === false ? `${body}${f.currency}` : `${f.currency}${body}`) : body;
      shown = !neg ? withCur : f.negative === 'parens' || f.negative === 'parens-red' ? `(${withCur})` : `-${withCur}`;
      red = neg && (f.negative === 'red' || f.negative === 'parens-red');
    }
  } else if (f.kind === 'date') {
    const d = parseDate(text, f.pattern);
    if (!d) throw fail(`"${text}" is not a date in the form ${f.pattern}`);
    stored = shown = formatDate(d, f.pattern);
  } else if (f.kind === 'time') {
    const t = parseTime(text);
    if (!t) throw fail(`"${text}" is not a time in the form ${f.pattern}`);
    stored = shown = formatTime(t, f.pattern);
  }
  if (validation && (validation.min !== undefined || validation.max !== undefined)) {
    const n = value ?? Number(text);
    if (!Number.isFinite(n)) throw fail(`"${text}" is not a number`);
    const check = f.kind === 'percent' ? Number(stored) : n;
    if (validation.min !== undefined && check < validation.min) throw fail(`must be at least ${validation.min}`);
    if (validation.max !== undefined && check > validation.max) throw fail(`must be at most ${validation.max}`);
  }
  return { stored, text: shown, red };
}

// ---------------------------------------------------------------------------
// Calculation
// ---------------------------------------------------------------------------

export function compute(op: CalcOp, values: number[]): number {
  if (values.length === 0) return 0;
  switch (op) {
    case 'sum':
      return values.reduce((a, b) => a + b, 0);
    case 'product':
      return values.reduce((a, b) => a * b, 1);
    case 'average':
      return values.reduce((a, b) => a + b, 0) / values.length;
    case 'min':
      return Math.min(...values);
    case 'max':
      return Math.max(...values);
  }
}

/** Orders calculated fields so each comes after the ones it reads. Throws on a circle. */
export function calculationOrder(calcs: Map<string, FieldCalculation>): string[] {
  const order: string[] = [];
  const state = new Map<string, 1 | 2>();
  const visit = (name: string, trail: string[]): void => {
    if (state.get(name) === 2) return;
    if (state.get(name) === 1) throw fail(`the calculations form a circle (${[...trail, name].join(' → ')})`);
    state.set(name, 1);
    for (const dep of calcs.get(name)?.fields ?? []) if (calcs.has(dep)) visit(dep, [...trail, name]);
    state.set(name, 2);
    order.push(name);
  };
  for (const name of calcs.keys()) visit(name, []);
  return order;
}

/** Rewrites /AcroForm /CO to the given field order (as references). */
export function writeCalculationOrder(doc: PDFDocument, refs: PDFObject[]): void {
  const acro = dictOf(doc.context, doc.catalog.get(N('AcroForm')));
  if (!acro) return;
  if (refs.length === 0) acro.delete(N('CO'));
  else acro.set(N('CO'), doc.context.obj(refs as never) as unknown as PDFArray);
}

