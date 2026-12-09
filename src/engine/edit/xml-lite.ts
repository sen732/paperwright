/**
 * A small, strict XML reader for data files such as XFDF. It builds a tree of elements (name without prefix, attributes, text,
 * children) and refuses what it does not need and could abuse: document type declarations that define entities, more than a
 * fixed depth or size, and unbalanced markup. Only the five predefined entities and numeric character references are decoded.
 */

import { PaperwrightError } from '../../shared/errors';

export interface XmlNode {
  name: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  /** The text directly inside the element (children's text is not included). */
  text: string;
}

const MAX_CHARS = 16_000_000;
const MAX_DEPTH = 64;
const MAX_NODES = 400_000;
const bad = (detail: string): PaperwrightError => new PaperwrightError('edit-invalid-selection', `This is not a valid data file: ${detail}.`);

export function decodeXml(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_, e: string) => {
    if (e === 'amp') return '&';
    if (e === 'lt') return '<';
    if (e === 'gt') return '>';
    if (e === 'quot') return '"';
    if (e === 'apos') return "'";
    const cp = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return Number.isFinite(cp) && (cp === 9 || cp === 10 || cp === 13 || (cp >= 0x20 && cp < 0x110000)) && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : '';
  });
}
export const escapeXml = (s: string): string =>
  s
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

export function parseXml(input: string): XmlNode {
  if (typeof input !== 'string' || input.length > MAX_CHARS) throw bad('the file is too large');
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  if (/<!ENTITY/i.test(text)) throw bad('it defines entities, which are not supported');
  const root: XmlNode = { name: '#document', attrs: {}, children: [], text: '' };
  const stack: XmlNode[] = [root];
  const re = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[^>[]*(?:\[[^\]]*\])?[^>]*>|<!\[CDATA\[([\s\S]*?)\]\]>|<\/\s*([^\s>]+)\s*>|<([^\s/>!?]+)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
  let nodes = 0;
  let last = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m.index !== last) throw bad('unreadable markup');
    last = re.lastIndex;
    const top = stack[stack.length - 1] as XmlNode;
    if (m[1] !== undefined) top.text += m[1];
    else if (m[2] !== undefined) {
      const name = m[2].replace(/^.*:/, '');
      if (stack.length < 2 || top.name !== name) throw bad('the markup is not balanced');
      stack.pop();
    } else if (m[3] !== undefined) {
      if (++nodes > MAX_NODES) throw bad('it has too many elements');
      const node: XmlNode = { name: m[3].replace(/^.*:/, ''), attrs: {}, children: [], text: '' };
      for (const a of (m[4] ?? '').matchAll(/([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) node.attrs[(a[1] as string).replace(/^.*:/, '')] = decodeXml((a[2] ?? a[3]) as string);
      top.children.push(node);
      if (m[5] !== '/') {
        if (stack.length > MAX_DEPTH) throw bad('it is nested too deeply');
        stack.push(node);
      }
    } else if (m[6] !== undefined) top.text += decodeXml(m[6]);
  }
  if (last !== text.length) throw bad('unreadable markup');
  if (stack.length !== 1) throw bad('the markup is not balanced');
  const first = root.children[0];
  if (root.children.length !== 1 || !first) throw bad('it must have exactly one top-level element');
  return first;
}
