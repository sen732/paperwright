/**
 * Interactive forms (AcroForm). `listFormFields` reads the field tree with each field's type, value, options, flags and where
 * its widgets are on the displayed pages. `fillForm` sets values by field name through pdf-lib's form API, which also draws each
 * field's appearance. `flattenForm` draws the fields into the pages and removes the form. Scripts in a form are never run.
 */

import { StandardFonts, TextAlignment, rgb, PDFHexString, type PDFField, type PDFFont, PDFCheckBox, PDFDict, PDFDocument, PDFDropdown, PDFName, PDFOptionList, PDFRadioGroup, PDFTextField, type PDFContext, type PDFObject, type PDFPage, type PDFArray } from 'pdf-lib';
import { PaperwrightError } from '../../shared/errors';
import { visibleBox } from './page-boxes';
import { N, arrayOf, dictOf, items, nameOf, numberOf, resolve, textOf } from './pdf-objects';
import type { DisplayRect } from './redact';
import { toDisplay } from './text-find';
import type { EditWarning } from './types';
import { applyLogic, calculationOrder, calculateScript, compute, parseNumber, readFieldLogic, writeCalculationOrder, writeFieldLogic, type FieldCalculation, type FieldFormat, type FieldLogic, type FieldValidation, type Shown } from './forms-logic';
export type { FieldCalculation, FieldFormat, FieldLogic, FieldValidation } from './forms-logic';

export type FormValue = string | boolean | string[];
export type FormFieldType = 'text' | 'checkbox' | 'radio' | 'dropdown' | 'list' | 'button' | 'signature';

export interface FormWidgetInfo {
  page: number;
  rect: DisplayRect;
  /** Width of the displayed page in points (to scale the rectangle). */
  pageWidth: number;
  /** For check boxes and radio buttons: the value this widget stands for. */
  onValue?: string;
}
export interface FormFieldInfo {
  name: string;
  type: FormFieldType;
  value: FormValue;
  options: string[];
  readOnly: boolean;
  required: boolean;
  multiline: boolean;
  password: boolean;
  maxLength: number | null;
  /** Format, range check and calculation (the scripts Paperwright understands; others are kept but never run). */
  logic: FieldLogic;
  widgets: FormWidgetInfo[];
}

const fail = (detail: string): PaperwrightError => new PaperwrightError('edit-invalid-selection', detail);
const FF_READONLY = 1;
const FF_REQUIRED = 2;
const FF_MULTILINE = 1 << 12;
const FF_PASSWORD = 1 << 13;
const FF_RADIO = 1 << 15;
const FF_PUSHBUTTON = 1 << 16;
const FF_COMBO = 1 << 17;

interface Inherited {
  ft?: string;
  ff: number;
  v?: PDFObject;
  opt?: PDFObject;
  maxLen?: number;
}

function inherit(ctx: PDFContext, field: PDFDict): Inherited {
  const out: Inherited = { ff: 0 };
  let node: PDFDict | undefined = field;
  let hops = 0;
  while (node && hops++ < 32) {
    if (out.ft === undefined) out.ft = nameOf(ctx, node.get(N('FT')))?.decodeText();
    if (node.has(N('Ff')) && out.ff === 0) out.ff = numberOf(ctx, node.get(N('Ff'))) ?? 0;
    if (out.v === undefined && node.has(N('V'))) out.v = resolve(ctx, node.get(N('V')));
    if (out.opt === undefined && node.has(N('Opt'))) out.opt = resolve(ctx, node.get(N('Opt')));
    if (out.maxLen === undefined) out.maxLen = numberOf(ctx, node.get(N('MaxLen')));
    node = dictOf(ctx, node.get(N('Parent')));
  }
  return out;
}

function fullName(ctx: PDFContext, field: PDFDict): string {
  const parts: string[] = [];
  let node: PDFDict | undefined = field;
  let hops = 0;
  while (node && hops++ < 32) {
    const t = textOf(ctx, node.get(N('T')));
    if (t !== undefined && t !== '') parts.unshift(t);
    node = dictOf(ctx, node.get(N('Parent')));
  }
  return parts.join('.');
}

const optionText = (ctx: PDFContext, o: PDFObject | undefined): { value: string; label: string } | null => {
  const direct = textOf(ctx, o);
  if (direct !== undefined) return { value: direct, label: direct };
  const pair = arrayOf(ctx, o);
  if (pair && pair.size() >= 2) {
    const value = textOf(ctx, pair.get(0));
    const label = textOf(ctx, pair.get(1));
    if (value !== undefined) return { value, label: label ?? value };
  }
  return null;
};

function onValueOf(ctx: PDFContext, widget: PDFDict): string | undefined {
  const normal = dictOf(ctx, dictOf(ctx, widget.get(N('AP')))?.get(N('N')));
  if (!normal) return undefined;
  for (const key of normal.keys()) if (key.decodeText() !== 'Off') return key.decodeText();
  return undefined;
}

/** Every terminal field of the form, in the order of the field tree. */
export function listFormFields(doc: PDFDocument): FormFieldInfo[] {
  const ctx = doc.context;
  const form = dictOf(ctx, doc.catalog.get(N('AcroForm')));
  if (!form) return [];
  // Widgets by the page they are on.
  const pageOf = new Map<PDFDict, number>();
  const pages = doc.getPages();
  pages.forEach((page, index) => {
    for (const entry of items(arrayOf(ctx, page.node.get(N('Annots'))))) {
      const d = dictOf(ctx, entry);
      if (d) pageOf.set(d, index);
    }
  });
  const out: FormFieldInfo[] = [];
  const seen = new Set<PDFDict>();
  const visit = (node: PDFDict, depth: number): void => {
    if (seen.has(node) || depth > 32) return;
    seen.add(node);
    const kids = items(arrayOf(ctx, node.get(N('Kids')))).map((k) => dictOf(ctx, k)).filter((k): k is PDFDict => k !== undefined);
    const childFields = kids.filter((k) => k.has(N('T')) || k.has(N('Kids')));
    if (childFields.length > 0) {
      for (const kid of kids) visit(kid, depth + 1);
      return;
    }
    const meta = inherit(ctx, node);
    if (meta.ft === undefined) return;
    const widgets = kids.length > 0 ? kids : [node];
    const info: FormFieldInfo = {
      name: fullName(ctx, node),
      type: 'text',
      value: '',
      options: [],
      readOnly: (meta.ff & FF_READONLY) !== 0,
      required: (meta.ff & FF_REQUIRED) !== 0,
      multiline: (meta.ff & FF_MULTILINE) !== 0,
      password: (meta.ff & FF_PASSWORD) !== 0,
      maxLength: meta.maxLen ?? null,
      logic: readFieldLogic(ctx, node),
      widgets: [],
    };
    let labelOf = (state: string): string => state;
    const valueText = (): string => {
      const v = meta.v;
      return (v !== undefined ? textOf(ctx, v) ?? nameOf(ctx, v)?.decodeText() : undefined) ?? '';
    };
    switch (meta.ft) {
      case 'Tx':
        info.type = 'text';
        info.value = valueText();
        break;
      case 'Btn':
        if (meta.ff & FF_PUSHBUTTON) info.type = 'button';
        else if (meta.ff & FF_RADIO) info.type = 'radio';
        else info.type = 'checkbox';
        info.value = info.type === 'checkbox' ? valueText() !== '' && valueText() !== 'Off' : valueText() === 'Off' ? '' : valueText();
        if (info.type === 'radio') {
          // With an /Opt array the appearance states are indexes ("0", "1") and the array holds the names the reader sees.
          const labels = items(arrayOf(ctx, meta.opt)).map((o) => textOf(ctx, o) ?? '');
          labelOf = (state) => (labels.length > 0 && /^\d+$/.test(state) ? labels[Number(state)] ?? state : state);
          info.value = labelOf(info.value as string);
        }
        break;
      case 'Ch': {
        info.type = meta.ff & FF_COMBO ? 'dropdown' : 'list';
        const opts = items(arrayOf(ctx, meta.opt)).map((o) => optionText(ctx, o)).filter((o): o is { value: string; label: string } => o !== null);
        info.options = opts.map((o) => o.label);
        const v = arrayOf(ctx, meta.v);
        info.value = info.type === 'list' ? (v ? items(v).map((x) => textOf(ctx, x) ?? '') : valueText() ? [valueText()] : []) : valueText();
        break;
      }
      case 'Sig':
        info.type = 'signature';
        info.value = meta.v !== undefined ? 'signed' : '';
        break;
      default:
        return;
    }
    for (const w of widgets) {
      const pageIndex = pageOf.get(w);
      const rect = arrayOf(ctx, w.get(N('Rect')));
      if (pageIndex === undefined || !rect || rect.size() < 4) continue;
      const nums = [0, 1, 2, 3].map((i) => numberOf(ctx, rect.get(i)) ?? 0);
      const box = { x0: Math.min(nums[0]!, nums[2]!), y0: Math.min(nums[1]!, nums[3]!), x1: Math.max(nums[0]!, nums[2]!), y1: Math.max(nums[1]!, nums[3]!) };
      const leaf = pages[pageIndex]!.node;
      const { crop } = visibleBox(ctx, leaf);
      const rawOn = info.type === 'checkbox' || info.type === 'radio' ? onValueOf(ctx, w) : undefined;
      const onValue = rawOn !== undefined && info.type === 'radio' ? labelOf(rawOn) : rawOn;
      const angle = pages[pageIndex]!.getRotation().angle;
      info.widgets.push({ page: pageIndex, rect: toDisplay(crop, angle, box), pageWidth: angle === 90 || angle === 270 ? crop.y1 - crop.y0 : crop.x1 - crop.x0, ...(onValue !== undefined ? { onValue } : {}) });
    }
    if (info.type === 'radio') info.options = info.widgets.map((w) => w.onValue ?? '').filter((v) => v !== '');
    out.push(info);
  };
  for (const f of items(arrayOf(ctx, form.get(N('Fields'))))) {
    const d = dictOf(ctx, f);
    if (d) visit(d, 0);
  }
  return out;
}

/** Sets values by field name. Unknown names, read-only fields and values the field cannot take are refused with a reason. */
export function fillForm(doc: PDFDocument, values: Record<string, FormValue>, warnings: EditWarning[]): number {
  const form = doc.getForm();
  const known = new Map(listFormFields(doc).map((f) => [f.name, f]));
  let embedded: PDFFont | undefined;
  const font = (): PDFFont => (embedded ??= doc.embedStandardFont(StandardFonts.Helvetica));
  let changed = 0;
  const problems: string[] = [];
  for (const [name, value] of Object.entries(values)) {
    const info = known.get(name);
    if (!info) {
      problems.push(`"${name}" is not a field of this form`);
      continue;
    }
    if (info.readOnly) {
      problems.push(`"${name}" is read-only`);
      continue;
    }
    try {
      const field = form.getField(name);
      if (field instanceof PDFTextField) {
        if (typeof value !== 'string') throw fail('needs text');
        if (info.logic.calculation) throw fail('is calculated from other fields and cannot be typed into');
        if (info.maxLength !== null && value.length > info.maxLength) throw fail(`is limited to ${info.maxLength} characters`);
        const shown = applyLogic(value, info.logic);
        if (value === '') field.setText(undefined);
        else if (shown.text === shown.stored && !shown.red) field.setText(shown.stored);
        else {
          drawShown(field, shown, font());
          changed++;
          continue;
        }
      } else if (field instanceof PDFCheckBox) {
        if (typeof value !== 'boolean') throw fail('needs checked or unchecked');
        if (value) field.check();
        else field.uncheck();
      } else if (field instanceof PDFRadioGroup) {
        if (typeof value !== 'string') throw fail('needs one of its options');
        if (value === '') field.clear();
        else field.select(value);
      } else if (field instanceof PDFDropdown) {
        if (typeof value !== 'string') throw fail('needs one of its options');
        if (value !== '' && !field.isEditable() && !info.options.includes(value)) throw fail('needs one of its options');
        if (value === '') field.clear();
        else field.select(value);
      } else if (field instanceof PDFOptionList) {
        const chosen = Array.isArray(value) ? value : typeof value === 'string' && value !== '' ? [value] : [];
        if (chosen.some((c) => !info.options.includes(c))) throw fail('needs some of its options');
        if (chosen.length === 0) field.clear();
        else field.select(chosen);
      } else throw fail('cannot be filled in');
      if (field instanceof PDFCheckBox || field instanceof PDFRadioGroup) field.updateAppearances();
      else if (field instanceof PDFTextField || field instanceof PDFDropdown || field instanceof PDFOptionList) field.updateAppearances(font());
      changed++;
    } catch (e) {
      problems.push(`"${name}" ${e instanceof Error ? e.message.replace(/^.*?:\s*/, '') : 'could not be set'}`);
    }
  }
  if (changed === 0) throw fail(problems.length > 0 ? problems.join('; ') : 'there is nothing to fill in');
  recalculate(doc, font());
  if (problems.length > 0) warnings.push({ code: 'form-fields-skipped', message: `Some fields were not filled in: ${problems.join('; ')}.` });
  return changed;
}


/** Shows `shown.text` on the page while the field's value stays `shown.stored`. */
function drawShown(field: PDFTextField, shown: Shown, font: PDFFont): void {
  const acro = field.acroField;
  const dict = acro.dict;
  const originalDa = acro.getDefaultAppearance();
  if (shown.red && originalDa !== undefined) {
    // The appearance takes its colour from the default appearance string: use red for this drawing only.
    const red = /(?:[\d.]+ ){1,3}(?:rg|g)\b/.test(originalDa) ? originalDa.replace(/(?:-?[\d.]+ ){1,3}(?:rg|g)\b/, '1 0 0 rg') : `${originalDa} 1 0 0 rg`;
    acro.setDefaultAppearance(red);
  }
  dict.set(N('V'), PDFHexString.fromText(shown.text));
  field.updateAppearances(font);
  dict.set(N('V'), PDFHexString.fromText(shown.stored));
  if (originalDa !== undefined) acro.setDefaultAppearance(originalDa);
}

/** Recomputes every calculated field from the others, in calculation order. Returns how many values changed. */
export function recalculate(doc: PDFDocument, font?: PDFFont): number {
  const infos = listFormFields(doc);
  const byName = new Map(infos.map((i) => [i.name, i]));
  const calcs = new Map<string, FieldCalculation>();
  for (const i of infos) if (i.logic.calculation) calcs.set(i.name, i.logic.calculation);
  if (calcs.size === 0) return 0;
  const form = doc.getForm();
  const f = font ?? doc.embedStandardFont(StandardFonts.Helvetica);
  let changed = 0;
  for (const name of calculationOrder(calcs)) {
    const calc = calcs.get(name) as FieldCalculation;
    const target = form.getFieldMaybe(name);
    if (!(target instanceof PDFTextField)) continue;
    const numbers: number[] = [];
    for (const src of calc.fields) {
      const info = byName.get(src);
      const field = form.getFieldMaybe(src);
      if (!info || !(field instanceof PDFTextField)) continue;
      const text = field.getText() ?? '';
      if (text === '') continue;
      const fmt = info.logic.format;
      const n = parseNumber(text, fmt.kind === 'number' || fmt.kind === 'percent' ? fmt.separator : 'comma-dot');
      if (n !== null) numbers.push(n);
    }
    const result = compute(calc.op, numbers);
    const own = byName.get(name) as FormFieldInfo;
    const raw = String(Number(result.toFixed(10)));
    let shown: Shown;
    try {
      shown = applyLogic(raw, { format: own.logic.format, validation: null });
    } catch {
      shown = { stored: raw, text: raw, red: false };
    }
    if ((target.getText() ?? '') !== shown.stored) changed++;
    drawShown(target, shown, f);
  }
  return changed;
}

/** Draws every form field into its page and removes the form. */
export function flattenForm(doc: PDFDocument): number {
  const form = doc.getForm();
  const count = form.getFields().length;
  if (count === 0) throw fail('this document has no form fields to flatten');
  form.flatten();
  // Drop what flattening left behind: page entries whose object is gone, and the (now empty) form itself.
  const ctx = doc.context;
  for (const page of doc.getPages()) {
    const annots = arrayOf(ctx, page.node.get(N('Annots')));
    if (!annots) continue;
    const keep = items(annots).filter((a) => dictOf(ctx, a) !== undefined);
    if (keep.length === annots.size()) continue;
    if (keep.length > 0) page.node.set(N('Annots'), ctx.obj(keep));
    else page.node.delete(N('Annots'));
  }
  const rest = dictOf(ctx, doc.catalog.get(N('AcroForm')));
  if (rest && items(arrayOf(ctx, rest.get(N('Fields')))).filter((f) => dictOf(ctx, f) !== undefined).length === 0) doc.catalog.delete(N('AcroForm'));
  return count;
}

void PDFName;

// ---------------------------------------------------------------------------
// Creating, changing and removing fields
// ---------------------------------------------------------------------------

export type NewFieldType = 'text' | 'multiline' | 'checkbox' | 'radio' | 'dropdown' | 'list' | 'signature';
export interface NewField {
  type: NewFieldType;
  name: string;
  /** Points on the displayed page from its top-left. */
  rect: { x: number; y: number; width: number; height: number };
  /** Drop-down and list box choices. */
  options?: string[];
  /** For a radio button: the choice this button stands for (buttons with the same name form one group). */
  option?: string;
  required?: boolean;
  readOnly?: boolean;
  fontSize?: number;
  maxLength?: number;
  tooltip?: string;
  /** Text colour, background and border colour (0 to 1). */
  textColor?: { r: number; g: number; b: number };
  backgroundColor?: { r: number; g: number; b: number } | null;
  borderColor?: { r: number; g: number; b: number } | null;
  borderWidth?: number;
  /** Text fields: how the value is shown, its allowed range, and a calculation from other fields. */
  format?: FieldFormat;
  validation?: FieldValidation;
  calculation?: FieldCalculation;
}
export interface FieldChanges {
  name?: string;
  required?: boolean;
  readOnly?: boolean;
  /** null removes the limit. */
  maxLength?: number | null;
  tooltip?: string;
  defaultValue?: string;
  options?: string[];
  fontSize?: number;
  alignment?: 'left' | 'center' | 'right';
  /** { kind: 'none' } removes the format. */
  format?: FieldFormat;
  /** null removes the range check. */
  validation?: FieldValidation | null;
  /** null removes the calculation. */
  calculation?: FieldCalculation | null;
}

const NAME_MAX = 128;
function checkName(name: unknown, dots = false): string {
  if (typeof name !== 'string' || name.trim() === '') throw fail('give the field a name');
  if (name.length > NAME_MAX) throw fail(`the field name is longer than ${NAME_MAX} characters`);
  if (dots ? name.split('.').some((p) => p === '') : name.includes('.')) throw fail(dots ? 'a field name cannot start or end with a full stop or have two in a row' : 'a field name cannot contain a full stop');
  if (/[\u0000-\u001f\u007f]/.test(name)) throw fail('a field name cannot contain control characters');
  return name;
}
function checkOptions(options: unknown): string[] {
  if (!Array.isArray(options) || options.length === 0) throw fail('give at least one choice');
  if (options.length > 500) throw fail('too many choices (500 at most)');
  for (const o of options) if (typeof o !== 'string' || o === '' || o.length > 200 || /[\u0000-\u001f\u007f]/.test(o)) throw fail('a choice is empty, too long or has a control character');
  if (new Set(options).size !== options.length) throw fail('the choices must all be different');
  return options as string[];
}
const colorOf = (c: { r: number; g: number; b: number } | null | undefined) => {
  if (!c) return undefined;
  for (const v of [c.r, c.g, c.b]) if (!(v >= 0 && v <= 1)) throw fail('a colour is not valid');
  return rgb(c.r, c.g, c.b);
};

export function addFormField(doc: PDFDocument, pageIndex: number, spec: NewField, rotation: number): void {
  const name = checkName(spec.name, true);
  const page = doc.getPages()[pageIndex];
  if (!page) throw fail('that page does not exist');
  if (rotation !== 0) throw fail('fields cannot be added to a rotated page yet; rotate the page back first');
  const { crop } = visibleBox(doc.context, page.node);
  const r = spec.rect;
  if (![r.x, r.y, r.width, r.height].every(Number.isFinite) || r.width < 4 || r.height < 4) throw fail('the field is too small');
  if (r.x < 0 || r.y < 0 || r.x + r.width > crop.x1 - crop.x0 + 0.01 || r.y + r.height > crop.y1 - crop.y0 + 0.01) throw fail('the field must lie on the page');
  const form = doc.getForm();
  const existing = form.getFieldMaybe(name);
  if (existing && !(spec.type === 'radio' && existing instanceof PDFRadioGroup)) throw fail(`a field named "${name}" already exists`);
  if (spec.fontSize !== undefined && !(spec.fontSize >= 0 && spec.fontSize <= 200)) throw fail('the font size must be between 0 (automatic) and 200');
  if (spec.maxLength !== undefined && !(Number.isInteger(spec.maxLength) && spec.maxLength > 0 && spec.maxLength <= 100000)) throw fail('the length limit is not valid');
  if (spec.tooltip !== undefined && spec.tooltip.length > 500) throw fail('the tooltip is too long');
  const box = { x: crop.x0 + r.x, y: crop.y1 - r.y - r.height, width: r.width, height: r.height };
  const look = {
    ...box,
    ...(spec.textColor ? { textColor: colorOf(spec.textColor) } : {}),
    backgroundColor: spec.backgroundColor === null ? undefined : colorOf(spec.backgroundColor) ?? rgb(0.93, 0.95, 1),
    borderColor: spec.borderColor === null ? undefined : colorOf(spec.borderColor) ?? rgb(0.2, 0.35, 0.8),
    borderWidth: spec.borderWidth ?? (spec.borderColor === null ? 0 : 1),
  };
  let field: PDFField;
  switch (spec.type) {
    case 'text':
    case 'multiline': {
      const f = form.createTextField(name);
      if (spec.type === 'multiline') f.enableMultiline();
      if (spec.maxLength) f.setMaxLength(spec.maxLength);
      f.addToPage(page, look);
      if (spec.fontSize !== undefined) f.setFontSize(spec.fontSize);
      field = f;
      break;
    }
    case 'checkbox': {
      const f = form.createCheckBox(name);
      f.addToPage(page, look);
      field = f;
      break;
    }
    case 'radio': {
      if (typeof spec.option !== 'string' || spec.option === '' || spec.option.length > 200) throw fail('give the radio button its choice name');
      const group = existing instanceof PDFRadioGroup ? existing : form.createRadioGroup(name);
      if (group.getOptions().includes(spec.option)) throw fail(`"${name}" already has a button for "${spec.option}"`);
      group.addOptionToPage(spec.option, page, look);
      field = group;
      break;
    }
    case 'dropdown': {
      const f = form.createDropdown(name);
      f.addOptions(checkOptions(spec.options));
      f.addToPage(page, look);
      if (spec.fontSize !== undefined) f.setFontSize(spec.fontSize);
      field = f;
      break;
    }
    case 'list': {
      const f = form.createOptionList(name);
      f.addOptions(checkOptions(spec.options));
      f.addToPage(page, look);
      if (spec.fontSize !== undefined) f.setFontSize(spec.fontSize);
      field = f;
      break;
    }
    case 'signature': {
      field = addSignatureField(doc, page, name, box, spec);
      break;
    }
    default:
      throw fail('that kind of field cannot be added');
  }
  if (spec.format !== undefined || spec.validation !== undefined || spec.calculation !== undefined) {
    if (!(field instanceof PDFTextField)) throw fail('only text fields can have a format, a range or a calculation');
    applyLogicChanges(doc, field, name, { format: spec.format, validation: spec.validation, calculation: spec.calculation });
  }
  if (spec.required) field.enableRequired();
  if (spec.readOnly) field.enableReadOnly();
  if (spec.tooltip) field.acroField.dict.set(N('TU'), PDFHexString.fromText(spec.tooltip));
  const font = doc.embedStandardFont(StandardFonts.Helvetica);
  if (field instanceof PDFTextField || field instanceof PDFDropdown || field instanceof PDFOptionList) field.updateAppearances(font);
  if (field instanceof PDFTextField) recalculate(doc, font);
}


type LogicChange = { format?: FieldFormat | undefined; validation?: FieldValidation | null | undefined; calculation?: FieldCalculation | null | undefined };

/** Writes format / range / calculation and keeps /AcroForm /CO in step. Refuses unknown source fields and circles. */
function applyLogicChanges(doc: PDFDocument, field: PDFTextField, name: string, change: LogicChange): void {
  const clean: Parameters<typeof writeFieldLogic>[3] = {};
  if (change.format !== undefined) clean.format = change.format;
  if (change.validation !== undefined) clean.validation = change.validation;
  if (change.calculation !== undefined) clean.calculation = change.calculation;
  if (change.calculation) {
    const known = new Set(listFormFields(doc).map((f) => f.name));
    for (const src of change.calculation.fields) if (!known.has(src)) throw fail(`the calculation reads "${src}", which is not a field of this form`);
    calculateScript(change.calculation);
  }
  const before = field.acroField.dict.get(N('AA'));
  writeFieldLogic(doc, field.acroField.dict, name, clean);
  try {
    syncCalculationOrder(doc);
  } catch (e) {
    // Put back what was there: a refused calculation must not leave half of it behind.
    if (before) field.acroField.dict.set(N('AA'), before);
    else field.acroField.dict.delete(N('AA'));
    throw e;
  }
}

function syncCalculationOrder(doc: PDFDocument): void {
  const infos = listFormFields(doc);
  const calcs = new Map<string, FieldCalculation>();
  for (const i of infos) if (i.logic.calculation) calcs.set(i.name, i.logic.calculation);
  const order = calculationOrder(calcs);
  const form = doc.getForm();
  writeCalculationOrder(doc, order.map((n) => form.getField(n).ref));
}

/** Re-draws a field's current value under its (possibly new) format; a value the new format cannot take is refused. */
function reshow(doc: PDFDocument, field: PDFTextField, font: PDFFont): void {
  const info = listFormFields(doc).find((f) => f.name === field.getName());
  if (!info || info.logic.calculation) return;
  const text = field.getText() ?? '';
  if (text === '') return;
  const shown = applyLogic(text, info.logic);
  drawShown(field, shown, font);
}

const SIG_BORDER = [0.2, 0.35, 0.8];
/** An empty signature field: a widget with a light box that Paperwright (or any reader) can sign later. */
function addSignatureField(doc: PDFDocument, page: PDFPage, name: string, box: { x: number; y: number; width: number; height: number }, spec: NewField): PDFField {
  const ctx = doc.context;
  const form = doc.getForm();
  const [bx, by, bw, bh] = [box.x, box.y, box.width, box.height];
  const bg = colorOf(spec.backgroundColor === null ? undefined : spec.backgroundColor) ?? rgb(0.93, 0.95, 1);
  const stroke = colorOf(spec.borderColor === null ? undefined : spec.borderColor) ?? rgb(SIG_BORDER[0]!, SIG_BORDER[1]!, SIG_BORDER[2]!);
  const content = `q ${bg.red} ${bg.green} ${bg.blue} rg 0 0 ${bw} ${bh} re f ${stroke.red} ${stroke.green} ${stroke.blue} RG 1 w 0.5 0.5 ${bw - 1} ${bh - 1} re S Q`;
  const ap = ctx.register(ctx.stream(content, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, bw, bh] }));
  const widget = ctx.obj({
    Type: 'Annot',
    Subtype: 'Widget',
    FT: 'Sig',
    T: PDFHexString.fromText(name),
    Rect: [bx, by, bx + bw, by + bh],
    F: 4,
    P: page.ref,
    AP: { N: ap },
  }) as unknown as PDFDict;
  const ref = ctx.register(widget);
  const annots = page.node.Annots() ?? ctx.obj([]);
  if (!page.node.has(N('Annots'))) page.node.set(N('Annots'), annots);
  (annots as unknown as { push(r: unknown): void }).push(ref);
  const acro = form.acroForm.dict;
  let fields = arrayOf(ctx, acro.get(N('Fields')));
  if (!fields) {
    fields = ctx.obj([]) as unknown as PDFArray;
    acro.set(N('Fields'), fields);
  }
  fields.push(ref);
  const created = form.getFieldMaybe(name);
  if (!created) throw fail('the signature field could not be created');
  return created;
}

export function editFormField(doc: PDFDocument, name: string, changes: FieldChanges): void {
  const form = doc.getForm();
  const field = form.getFieldMaybe(name);
  if (!field) throw fail(`"${name}" is not a field of this form`);
  const font = doc.embedStandardFont(StandardFonts.Helvetica);
  if (changes.required !== undefined) (changes.required ? field.enableRequired() : field.disableRequired());
  if (changes.readOnly !== undefined) (changes.readOnly ? field.enableReadOnly() : field.disableReadOnly());
  if (changes.tooltip !== undefined) {
    if (changes.tooltip.length > 500) throw fail('the tooltip is too long');
    if (changes.tooltip === '') field.acroField.dict.delete(N('TU'));
    else field.acroField.dict.set(N('TU'), PDFHexString.fromText(changes.tooltip));
  }
  if (changes.maxLength !== undefined) {
    if (!(field instanceof PDFTextField)) throw fail('only text fields have a length limit');
    if (changes.maxLength !== null && !(Number.isInteger(changes.maxLength) && changes.maxLength > 0 && changes.maxLength <= 100000)) throw fail('the length limit is not valid');
    const current = field.getText() ?? '';
    if (changes.maxLength !== null && current.length > changes.maxLength) throw fail(`the current text is longer than ${changes.maxLength} characters`);
    field.setMaxLength(changes.maxLength ?? undefined);
  }
  if (changes.defaultValue !== undefined) {
    if (!(field instanceof PDFTextField || field instanceof PDFDropdown)) throw fail('only text fields and drop-downs have a default value');
    if (changes.defaultValue === '') field.acroField.dict.delete(N('DV'));
    else field.acroField.dict.set(N('DV'), PDFHexString.fromText(changes.defaultValue));
  }
  if (changes.options !== undefined) {
    if (!(field instanceof PDFDropdown || field instanceof PDFOptionList)) throw fail('only drop-downs and list boxes have choices');
    const options = checkOptions(changes.options);
    field.clear();
    field.setOptions(options);
  }
  if (changes.fontSize !== undefined) {
    if (!(changes.fontSize >= 0 && changes.fontSize <= 200)) throw fail('the font size must be between 0 (automatic) and 200');
    if (!(field instanceof PDFTextField || field instanceof PDFDropdown || field instanceof PDFOptionList)) throw fail('this kind of field has no font size');
    field.setFontSize(changes.fontSize);
  }
  if (changes.alignment !== undefined) {
    if (!(field instanceof PDFTextField)) throw fail('only text fields can be aligned');
    field.setAlignment(changes.alignment === 'center' ? TextAlignment.Center : changes.alignment === 'right' ? TextAlignment.Right : TextAlignment.Left);
  }
  if (changes.format !== undefined || changes.validation !== undefined || changes.calculation !== undefined) {
    if (!(field instanceof PDFTextField)) throw fail('only text fields can have a format, a range or a calculation');
    applyLogicChanges(doc, field, name, { format: changes.format, validation: changes.validation, calculation: changes.calculation });
  }
  if (changes.name !== undefined) {
    const next = checkName(changes.name);
    if (next !== name) {
      if (form.getFieldMaybe(next)) throw fail(`a field named "${next}" already exists`);
      field.acroField.setPartialName(next);
    }
  }
  if (field instanceof PDFTextField || field instanceof PDFDropdown || field instanceof PDFOptionList) field.updateAppearances(font);
  if (field instanceof PDFTextField) reshow(doc, field, font);
  recalculate(doc, font);
}

export function removeFormField(doc: PDFDocument, name: string): void {
  const form = doc.getForm();
  const field = form.getFieldMaybe(name);
  if (!field) throw fail(`"${name}" is not a field of this form`);
  form.removeField(field);
}

/** How Tab moves between fields on the pages: row by row, column by column, or in the order of the document structure. */
export function setTabOrder(doc: PDFDocument, pages: number[], order: 'row' | 'column' | 'structure'): void {
  const all = doc.getPages();
  for (const i of pages) {
    const page = all[i];
    if (!page) throw fail('that page does not exist');
    page.node.set(N('Tabs'), PDFName.of(order === 'row' ? 'R' : order === 'column' ? 'C' : 'S'));
  }
}

void PDFName;
