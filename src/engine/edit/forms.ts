/**
 * Interactive forms (AcroForm). `listFormFields` reads the field tree with each field's type, value, options, flags and where
 * its widgets are on the displayed pages. `fillForm` sets values by field name through pdf-lib's form API, which also draws each
 * field's appearance. `flattenForm` draws the fields into the pages and removes the form. Scripts in a form are never run.
 */

import { StandardFonts, type PDFFont, PDFCheckBox, PDFDict, PDFDocument, PDFDropdown, PDFName, PDFOptionList, PDFRadioGroup, PDFTextField, type PDFContext, type PDFObject } from 'pdf-lib';
import { PaperwrightError } from '../../shared/errors';
import { visibleBox } from './page-boxes';
import { N, arrayOf, dictOf, items, nameOf, numberOf, resolve, textOf } from './pdf-objects';
import type { DisplayRect } from './redact';
import { toDisplay } from './text-find';
import type { EditWarning } from './types';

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
        if (info.maxLength !== null && value.length > info.maxLength) throw fail(`is limited to ${info.maxLength} characters`);
        if (value === '') field.setText(undefined);
        else field.setText(value);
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
  if (problems.length > 0) warnings.push({ code: 'form-fields-skipped', message: `Some fields were not filled in: ${problems.join('; ')}.` });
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
