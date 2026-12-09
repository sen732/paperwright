/**
 * Form data in and out: JSON (field name to value), XFDF (XML) and FDF. Importing only reads text; scripts and actions in the
 * files are ignored, XML entities other than the five standard ones and numeric references are not expanded, and a document-type
 * declaration is skipped, so a hostile file cannot make the reader fetch anything or expand without bound.
 */

import { PaperwrightError } from '../../shared/errors';
import type { FormFieldInfo, FormValue } from './forms';

export type FormDataFormat = 'json' | 'xfdf' | 'fdf';
const fail = (detail: string): PaperwrightError => new PaperwrightError('edit-invalid-selection', detail);
const MAX_TEXT = 8 * 1024 * 1024;

const valuesOf = (fields: FormFieldInfo[]): Array<{ name: string; value: FormValue; type: FormFieldInfo['type'] }> =>
  fields.filter((f) => f.type !== 'button' && f.type !== 'signature').map((f) => ({ name: f.name, value: f.value, type: f.type }));

const stateName = (f: FormFieldInfo): string => f.widgets.find((w) => w.onValue)?.onValue ?? 'Yes';

export function exportFormData(fields: FormFieldInfo[], format: FormDataFormat): string {
  const list = valuesOf(fields);
  if (format === 'json') {
    const out: Record<string, FormValue> = {};
    for (const f of list) out[f.name] = f.value;
    return `${JSON.stringify({ format: 'paperwright-form-data', version: 1, fields: out }, null, 2)}\n`;
  }
  const asText = (f: (typeof list)[number]): string[] => {
    const source = fields.find((x) => x.name === f.name) as FormFieldInfo;
    if (f.type === 'checkbox') return [f.value === true ? stateName(source) : 'Off'];
    if (Array.isArray(f.value)) return f.value;
    return [String(f.value)];
  };
  interface Node {
    children: Map<string, Node>;
    values?: string[];
    name?: boolean;
  }
  const root: Node = { children: new Map() };
  for (const f of list) {
    let node = root;
    for (const part of f.name.split('.')) {
      let next = node.children.get(part);
      if (!next) node.children.set(part, (next = { children: new Map() }));
      node = next;
    }
    node.values = asText(f);
    node.name = f.type === 'checkbox' || (f.type === 'radio' && /^[A-Za-z0-9_]+$/.test(asText(f)[0] ?? ''));
  }
  if (format === 'xfdf') {
    const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
    const emit = (node: Node, indent: string): string =>
      [...node.children].map(([name, child]) => `${indent}<field name="${esc(name)}">${child.values ? child.values.map((v) => `<value>${esc(v)}</value>`).join('') : `\n${emit(child, `${indent}  `)}${indent}`}</field>\n`).join('');
    return `<?xml version="1.0" encoding="UTF-8"?>\n<xfdf xmlns="http://ns.adobe.com/xfdf/" xml:space="preserve">\n<fields>\n${emit(root, '  ')}</fields>\n</xfdf>\n`;
  }
  const str = (s: string): string => {
    const ascii = /^[\x20-\x7e]*$/.test(s);
    if (ascii) return `(${s.replace(/[\\()]/g, '\\$&')})`;
    let hex = 'FEFF';
    for (const ch of s) {
      const cp = ch.codePointAt(0) as number;
      if (cp > 0xffff) {
        const v = cp - 0x10000;
        hex += (0xd800 + (v >> 10)).toString(16).padStart(4, '0') + (0xdc00 + (v & 0x3ff)).toString(16).padStart(4, '0');
      } else hex += cp.toString(16).padStart(4, '0');
    }
    return `<${hex}>`;
  };
  const emit = (node: Node): string =>
    [...node.children]
      .map(([name, child]) => {
        const v = child.values;
        const value = v ? (v.length === 1 ? `/V ${child.name && v[0] ? `/${v[0]}` : str(v[0] as string)}` : `/V [${v.map(str).join(' ')}]`) : `/Kids [${emit(child)}]`;
        return `<< /T ${str(name)} ${value} >>`;
      })
      .join('\n');
  return `%FDF-1.2\n1 0 obj\n<< /FDF << /Fields [\n${emit(root)}\n] >> >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n`;
}

// ------------------------------- reading --------------------------------

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_, e: string) => {
    if (e === 'amp') return '&';
    if (e === 'lt') return '<';
    if (e === 'gt') return '>';
    if (e === 'quot') return '"';
    if (e === 'apos') return "'";
    const cp = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return Number.isFinite(cp) && cp > 8 && cp < 0x110000 && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : '';
  });
}

function parseXfdf(text: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const body = text.replace(/<!--[\s\S]*?-->/g, '').replace(/<!DOCTYPE[^>]*>/gi, '').replace(/<\?[\s\S]*?\?>/g, '');
  const stack: string[] = [];
  const re = /<(\/?)field\b([^>]*?)(\/?)>|<value\b[^>]*>([\s\S]*?)<\/value>/g;
  let m: RegExpExecArray | null;
  let count = 0;
  while ((m = re.exec(body))) {
    if (++count > 200000) throw fail('the form data file is too large');
    if (m[4] !== undefined) {
      if (stack.length > 0) {
        const name = stack.join('.');
        out.set(name, [...(out.get(name) ?? []), decodeEntities(m[4].replace(/<[^>]*>/g, ''))]);
      }
    } else if (m[1] === '/') stack.pop();
    else {
      const name = /\bname\s*=\s*"([^"]*)"/.exec(m[2] as string) ?? /\bname\s*=\s*'([^']*)'/.exec(m[2] as string);
      if (!name) throw fail('a field in the form data file has no name');
      if (m[3] !== '/') stack.push(decodeEntities(name[1] as string));
    }
  }
  return out;
}

function parseFdf(text: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  let i = 0;
  const n = text.length;
  const readString = (): string => {
    // At "(": literal string with escapes and balanced parentheses.
    let depth = 0;
    let s = '';
    for (; i < n; i++) {
      const c = text[i] as string;
      if (c === '\\') {
        const next = text[++i] ?? '';
        const map: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' };
        if (/[0-7]/.test(next)) {
          let oct = next;
          while (oct.length < 3 && /[0-7]/.test(text[i + 1] ?? '')) oct += text[++i];
          s += String.fromCharCode(parseInt(oct, 8) & 0xff);
        } else s += map[next] ?? next;
      } else if (c === '(') {
        if (depth++ > 0) s += c;
      } else if (c === ')') {
        if (--depth === 0) {
          i++;
          break;
        }
        s += c;
      } else s += c;
    }
    return s.charCodeAt(0) === 0xfe && s.charCodeAt(1) === 0xff ? decodeUtf16(Array.from(s.slice(2), (ch) => ch.charCodeAt(0))) : s;
  };
  const decodeUtf16 = (bytes: number[]): string => {
    let o = '';
    for (let k = 0; k + 1 < bytes.length; k += 2) o += String.fromCharCode(((bytes[k] as number) << 8) | (bytes[k + 1] as number));
    return o;
  };
  const readHex = (): string => {
    const end = text.indexOf('>', i);
    const hex = text.slice(i + 1, end < 0 ? n : end).replace(/\s/g, '');
    i = end < 0 ? n : end + 1;
    const even = hex.length % 2 ? `${hex}0` : hex;
    const bytes: number[] = [];
    for (let k = 0; k < even.length; k += 2) bytes.push(parseInt(even.slice(k, k + 2), 16) || 0);
    return bytes[0] === 0xfe && bytes[1] === 0xff ? decodeUtf16(bytes.slice(2)) : bytes.map((b) => String.fromCharCode(b)).join('');
  };
  // A small recursive reader of the /Fields tree: each dictionary has /T, and /V or /Kids.
  interface Frame {
    name?: string;
    values: string[];
    kids: Frame[];
  }
  const readValue = (): string[] => {
    while (/\s/.test(text[i] ?? '')) i++;
    const c = text[i];
    if (c === '(') return [readString()];
    if (c === '<' && text[i + 1] !== '<') return [readHex()];
    if (c === '/') {
      const m = /^\/([^\s<>[\]()/%]*)/.exec(text.slice(i, i + 200));
      i += (m?.[0].length ?? 1);
      return [m?.[1] ?? ''];
    }
    if (c === '[') {
      i++;
      const list: string[] = [];
      for (let guard = 0; guard < 100000 && i < n; guard++) {
        while (/\s/.test(text[i] ?? '')) i++;
        if (text[i] === ']') {
          i++;
          break;
        }
        const v = readValue();
        if (v.length === 0) i++;
        list.push(...v);
      }
      return list;
    }
    return [];
  };
  const readDict = (depth: number): Frame => {
    // At "<<".
    i += 2;
    const frame: Frame = { values: [], kids: [] };
    if (depth > 60) throw fail('the form data file is nested too deeply');
    for (let guard = 0; guard < 1000000 && i < n; guard++) {
      while (/\s/.test(text[i] ?? '')) i++;
      if (text.startsWith('>>', i)) {
        i += 2;
        return frame;
      }
      if (text[i] !== '/') {
        i++;
        continue;
      }
      const m = /^\/([A-Za-z0-9]+)/.exec(text.slice(i, i + 40));
      i += m?.[0].length ?? 1;
      const key = m?.[1];
      while (/\s/.test(text[i] ?? '')) i++;
      if (key === 'Kids' && text[i] === '[') {
        i++;
        for (let g = 0; g < 1000000 && i < n; g++) {
          while (/\s/.test(text[i] ?? '')) i++;
          if (text[i] === ']') {
            i++;
            break;
          }
          if (text.startsWith('<<', i)) frame.kids.push(readDict(depth + 1));
          else i++;
        }
      } else if (key === 'T') frame.name = readValue()[0];
      else if (key === 'V') frame.values = readValue();
      else if (text.startsWith('<<', i)) readDict(depth + 1);
      else readValue();
    }
    return frame;
  };
  const walk = (f: Frame, prefix: string): void => {
    const name = f.name !== undefined ? (prefix ? `${prefix}.${f.name}` : f.name) : prefix;
    if (f.kids.length > 0) for (const k of f.kids) walk(k, name);
    else if (f.name !== undefined) out.set(name, f.values);
  };
  const at = text.search(/\/Fields\s*\[/);
  if (at < 0) throw fail('this is not a form data (FDF) file');
  i = text.indexOf('[', at) + 1;
  for (let guard = 0; guard < 1000000 && i < n; guard++) {
    while (/\s/.test(text[i] ?? '')) i++;
    if (text[i] === ']') break;
    if (text.startsWith('<<', i)) walk(readDict(0), '');
    else i++;
  }
  return out;
}

export interface ImportedFormData {
  values: Record<string, FormValue>;
  /** Names in the file that this form does not have, and values that do not fit. */
  skipped: string[];
}

export function parseFormData(text: string, format: FormDataFormat, fields: FormFieldInfo[]): ImportedFormData {
  if (typeof text !== 'string' || text.length === 0) throw fail('the form data file is empty');
  if (text.length > MAX_TEXT) throw fail('the form data file is too large');
  const raw = new Map<string, string[] | FormValue>();
  if (format === 'json') {
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      throw fail('the form data file is not valid JSON');
    }
    const table = data && typeof data === 'object' && 'fields' in (data as object) ? (data as { fields: unknown }).fields : data;
    if (!table || typeof table !== 'object' || Array.isArray(table)) throw fail('the form data file has no fields');
    for (const [k, v] of Object.entries(table)) if (typeof v === 'string' || typeof v === 'boolean' || (Array.isArray(v) && v.every((x) => typeof x === 'string'))) raw.set(k, v as FormValue);
  } else if (format === 'xfdf') {
    for (const [k, v] of parseXfdf(text)) raw.set(k, v);
  } else {
    for (const [k, v] of parseFdf(text)) raw.set(k, v);
  }
  const values: Record<string, FormValue> = {};
  const skipped: string[] = [];
  const byName = new Map(fields.map((f) => [f.name, f]));
  for (const [name, v] of raw) {
    const field = byName.get(name);
    if (!field || field.type === 'button' || field.type === 'signature') {
      skipped.push(name);
      continue;
    }
    const list = Array.isArray(v) ? v : [v];
    const first = list[0];
    switch (field.type) {
      case 'checkbox':
        values[name] = typeof v === 'boolean' ? v : first !== undefined && first !== '' && first !== 'Off' && first !== 'false' && first !== 'No';
        break;
      case 'list':
        values[name] = list.map(String).filter((x) => x !== '');
        break;
      default:
        values[name] = typeof v === 'boolean' ? String(v) : first === undefined ? '' : String(first);
    }
  }
  return { values, skipped };
}
