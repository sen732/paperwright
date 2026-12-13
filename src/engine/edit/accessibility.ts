/**
 * Accessibility inspection (MASTER-VISION section 12).
 *
 * `inspectAccessibility` reads the tag tree (logical structure), the document settings that assistive technology uses
 * (language, title, tagged flag), the pages' marked content, annotations and form fields, and reports problems with where
 * they are and how serious they are. Every finding here is AUTOMATED: it comes from the file's structure, never from looking at
 * what the page shows. Things only a person can judge (is the alternative text meaningful, is the reading order right, is the
 * contrast enough) are listed separately as `review`, and the report never states that the file conforms to PDF/UA or WCAG:
 * those need a complete independent validator plus human review, and neither is part of this program.
 *
 * Nothing is changed here; `accessibility-fix.ts` changes things, and only things that can be changed without guessing.
 */

import { PDFArray, PDFDict, PDFName, PDFNumber, PDFRef, PDFStream, type PDFContext, type PDFDocument, type PDFObject } from 'pdf-lib';
import { pageContentStreams, readPageText, type ContentStream } from '../content/text-runs';
import { parseContent, type Op } from '../content/tokenizer';
import { readPageObjects, type PageObject } from '../content/objects';
import { N, arrayOf, currentPages, dictOf, items, nameOf, numberOf, refKey, resolve, textOf } from './pdf-objects';

export type AccessSeverity = 'error' | 'warning' | 'info';
export type AccessFix = 'metadata' | 'alt' | 'retag' | 'reorder' | 'repair' | 'tag' | 'table-headers' | 'language' | 'decorative';

export interface AccessIssue {
  /** Stable for a given problem at a given place: `code` plus where. */
  id: string;
  code: string;
  severity: AccessSeverity;
  category: 'document' | 'structure' | 'content' | 'images' | 'headings' | 'tables' | 'lists' | 'links' | 'forms' | 'reading-order' | 'fonts';
  message: string;
  /** 0-based page, when the problem is on one page. */
  page?: number;
  /** The tag (structure element) concerned: its object key, usable with the remediation operations. */
  element?: string;
  /** The form field concerned. */
  field?: string;
  /** Which kind of remediation can address it, when one can. */
  fix?: AccessFix;
}

export interface TagNode {
  /** Object key ("12 0") when the element is an indirect object; null for a direct one (which cannot be edited). */
  id: string | null;
  /** The type as written in the file (S). */
  role: string;
  /** The standard type it stands for after the role map, or null when none can be found. */
  standard: string | null;
  page?: number;
  /** A few words of the text it contains. */
  text: string;
  alt?: string;
  children: TagNode[];
}

export interface AccessibilityReport {
  pageCount: number;
  tagged: boolean;
  /** MarkInfo /Marked. */
  markedFlag: boolean;
  language: string | null;
  title: string | null;
  displayDocTitle: boolean;
  /** Whether the file's metadata says it claims PDF/UA (pdfuaid:part). That is a claim made by the file, not a result of this check. */
  claimsPdfUa: boolean;
  counts: { headings: number; figures: number; tables: number; lists: number; links: number; formFields: number; elements: number };
  issues: AccessIssue[];
  /** What no automated check can decide: a person must look. */
  review: string[];
  /** The tag tree, trimmed to a size the interface can show. Null when the file is not tagged. */
  outline: TagNode[] | null;
  outlineTruncated: boolean;
  /** What this check could not look at, and why. */
  notes: string[];
  /** Always says what this report is not. */
  statement: string;
}

export const STANDARD_ROLES = new Set([
  'Document', 'DocumentFragment', 'Part', 'Art', 'Sect', 'Div', 'BlockQuote', 'Caption', 'TOC', 'TOCI', 'Index', 'NonStruct', 'Private', 'P',
  'H', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'L', 'LI', 'Lbl', 'LBody', 'Table', 'TR', 'TH', 'TD', 'THead', 'TBody', 'TFoot', 'Span', 'Quote',
  'Note', 'Reference', 'BibEntry', 'Code', 'Link', 'Annot', 'Ruby', 'RB', 'RT', 'RP', 'Warichu', 'WT', 'WP', 'Figure', 'Formula', 'Form',
  'Aside', 'Title', 'FENote', 'Sub', 'Em', 'Strong', 'Artifact',
]);

/** Types that exist only in PDF 2.0; a file written for 1.7 maps them onto older ones on purpose. */
const PDF20_ONLY = new Set(['DocumentFragment', 'Aside', 'Title', 'FENote', 'Sub', 'Em', 'Strong', 'Artifact']);

const STATEMENT =
  'This report comes from automated checks of the file structure. It is not a PDF/UA (ISO 14289) or WCAG conformance result: Paperwright does not include a complete independent validator, and several requirements can only be judged by a person. Do not describe this file as PDF/UA compliant on the strength of this report.';

const REVIEW_ITEMS = [
  'Alternative text says what each picture means in context, not just that it is a picture (automated checks only see that text exists).',
  'The reading order of the tags matches the order a sighted reader would follow, including columns, sidebars, captions and footnotes.',
  'Headings are real headings and their levels reflect the outline of the content.',
  'Tables have header cells that really are headers, and complex tables identify which header belongs to which cell.',
  'Text and graphics have enough colour contrast, and nothing is explained by colour, shape or position alone.',
  'Link text makes sense on its own, and form fields have labels a screen reader user can understand.',
  'Parts of the text in another language are marked with their own language.',
  'The document works with a real screen reader (NVDA, JAWS, VoiceOver) and with keyboard-only navigation.',
];

const LANG = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8})*$/;
const MAX_NODES = 20000;
const MAX_OUTLINE = 600;
const MAX_DEPTH = 80;

export interface RawNode {
  ref: PDFRef | null;
  dict: PDFDict;
  role: string;
  standard: string | null;
  page: PDFRef | null;
  parent: RawNode | null;
  /** Children in file order: elements, marked-content ids (with the page they are on) and referenced objects. */
  kids: Array<{ kind: 'elem'; node: RawNode } | { kind: 'mcid'; mcid: number; page: PDFRef | null; stream: PDFRef | null } | { kind: 'obj'; obj: PDFRef | null; dict: PDFDict | null }>;
}

export interface StructTree {
  root: PDFDict;
  top: RawNode[];
  all: RawNode[];
  roleMap: Map<string, string>;
  truncated: boolean;
  /** Structure elements reached more than once or beyond the depth limit. */
  malformed: string[];
}

/** The role map as a plain map; custom role → what it is written as. */
function readRoleMap(ctx: PDFContext, root: PDFDict): Map<string, string> {
  const map = new Map<string, string>();
  const dict = dictOf(ctx, root.get(N('RoleMap')));
  if (!dict) return map;
  for (const [k, v] of dict.entries()) {
    const to = nameOf(ctx, v)?.decodeText();
    if (to) map.set(k.decodeText(), to);
  }
  return map;
}

export function standardRole(role: string, roleMap: Map<string, string>): string | null {
  let current = role;
  const seen = new Set<string>();
  while (!seen.has(current)) {
    if (STANDARD_ROLES.has(current)) return current;
    seen.add(current);
    const next = roleMap.get(current);
    if (next === undefined) return null;
    current = next;
  }
  return null;
}

/** Reads the whole tag tree. Cycles, repeats and absurd sizes end the reading rather than the program. */
export function readStructTree(doc: PDFDocument): StructTree | null {
  const ctx = doc.context;
  const root = dictOf(ctx, doc.catalog.get(N('StructTreeRoot')));
  if (!root) return null;
  const roleMap = readRoleMap(ctx, root);
  const tree: StructTree = { root, top: [], all: [], roleMap, truncated: false, malformed: [] };
  const seen = new Set<PDFDict>();

  const visit = (value: PDFObject | undefined, parent: RawNode | null, depth: number, out: RawNode['kids']): void => {
    if (value === undefined) return;
    if (tree.all.length >= MAX_NODES) {
      tree.truncated = true;
      return;
    }
    const resolved = resolve(ctx, value);
    if (resolved instanceof PDFNumber) {
      out.push({ kind: 'mcid', mcid: resolved.asNumber(), page: parent?.page ?? null, stream: null });
      return;
    }
    if (resolved instanceof PDFArray) {
      for (const item of items(resolved)) visit(item, parent, depth, out);
      return;
    }
    const dict = resolved instanceof PDFDict ? resolved : undefined;
    if (!dict) return;
    const type = nameOf(ctx, dict.get(N('Type')))?.decodeText();
    const own = dict.get(N('Pg'));
    if (type === 'MCR') {
      const mcid = numberOf(ctx, dict.get(N('MCID')));
      const pg = own instanceof PDFRef ? own : (parent?.page ?? null);
      const stm = dict.get(N('Stm'));
      if (mcid !== undefined) out.push({ kind: 'mcid', mcid, page: pg, stream: stm instanceof PDFRef ? stm : null });
      return;
    }
    if (type === 'OBJR') {
      const obj = dict.get(N('Obj'));
      out.push({ kind: 'obj', obj: obj instanceof PDFRef ? obj : null, dict: dictOf(ctx, obj) ?? null });
      return;
    }
    if (seen.has(dict)) {
      tree.malformed.push('a structure element is used twice in the tag tree');
      return;
    }
    if (depth > MAX_DEPTH) {
      tree.malformed.push('the tag tree is nested more than 80 levels deep');
      tree.truncated = true;
      return;
    }
    seen.add(dict);
    const role = nameOf(ctx, dict.get(N('S')))?.decodeText() ?? '';
    const node: RawNode = {
      ref: value instanceof PDFRef ? value : null,
      dict,
      role,
      standard: role === '' ? null : standardRole(role, roleMap),
      page: own instanceof PDFRef ? own : (parent?.page ?? null),
      parent,
      kids: [],
    };
    tree.all.push(node);
    out.push({ kind: 'elem', node });
    visit(dict.get(N('K')), node, depth + 1, node.kids);
  };

  const topKids: RawNode['kids'] = [];
  visit(root.get(N('K')), null, 0, topKids);
  for (const k of topKids) if (k.kind === 'elem') tree.top.push(k.node);
  return tree;
}

interface McidInfo {
  text: string;
  box: { x0: number; y0: number; x1: number; y1: number } | null;
  hasImage: boolean;
}

interface PageScan {
  mcids: Map<number, McidInfo>;
  /** MCIDs in the order the page content draws them. */
  streamOrder: number[];
  unmarkedText: number;
  unmarkedImages: number;
  artifactImages: number;
  artifactText: number;
  anyText: boolean;
  images: number;
  /** The share of the page that an image covers, for image-only pages. */
  bigImage: boolean;
  badFonts: string[];
  /** Text whose colour is too close to the white page, text on shapes or pictures whose contrast was not worked out. */
  contrast: { low: number; lowest: number; sample: string; unsure: number };
  unembedded: string[];
  forms: boolean;
  failed: string | null;
}

function propertiesOf(ctx: PDFContext, resources: PDFDict | undefined, token: Op['args'][number] | undefined): { mcid?: number; actual?: boolean } {
  if (!token) return {};
  if (token.t === 'dict') {
    for (let i = 0; i + 1 < token.items.length; i += 2) {
      const k = token.items[i];
      const v = token.items[i + 1];
      if (k?.t === 'name' && k.v === 'MCID' && v?.t === 'num') return { mcid: v.v };
    }
    return {};
  }
  if (token.t === 'name') {
    const d = dictOf(ctx, dictOf(ctx, resources?.get(N('Properties')))?.get(N(token.v)));
    const m = d ? numberOf(ctx, d.get(N('MCID'))) : undefined;
    return m !== undefined ? { mcid: m } : {};
  }
  return {};
}

const FONT_FILE_KEYS = ['FontFile', 'FontFile2', 'FontFile3'];
function fontEmbedded(ctx: PDFContext, font: PDFDict | undefined): boolean {
  if (!font) return true;
  const subtype = nameOf(ctx, font.get(N('Subtype')))?.decodeText();
  if (subtype === 'Type3') return true;
  let target = font;
  if (subtype === 'Type0') {
    const d = dictOf(ctx, items(arrayOf(ctx, font.get(N('DescendantFonts'))))[0]);
    if (!d) return true;
    target = d;
  }
  const desc = dictOf(ctx, target.get(N('FontDescriptor')));
  if (!desc) return false;
  return FONT_FILE_KEYS.some((k) => desc.has(N(k)));
}

function scanPage(ctx: PDFContext, page: PDFDict): PageScan {
  const scan: PageScan = {
    mcids: new Map(), streamOrder: [], unmarkedText: 0, unmarkedImages: 0, artifactImages: 0, artifactText: 0, anyText: false, images: 0, bigImage: false,
    badFonts: [], contrast: { low: 0, lowest: 21, sample: '', unsure: 0 }, unembedded: [], forms: false, failed: null,
  };
  const resources = dictOf(ctx, page.get(N('Resources')));
  let streams: ContentStream[];
  try {
    streams = pageContentStreams(ctx, page);
  } catch {
    scan.failed = 'the content of the page could not be read';
    return scan;
  }
  let text;
  const opsPerStream: Op[][] = [];
  try {
    for (const s of streams) opsPerStream.push(parseContent(s.bytes));
    text = readPageText(ctx, page, streams);
  } catch (e) {
    scan.failed = e instanceof Error ? e.message : 'the content of the page could not be read';
    return scan;
  }
  scan.forms = text.hasFormObjects;
  let drawn: PageObject[] = [];
  try {
    drawn = readPageObjects(ctx, page, streams).objects.filter((o) => o.box.x1 - o.box.x0 > 3 && o.box.y1 - o.box.y0 > 3);
  } catch {
    drawn = [];
  }
  const runAt = new Map<string, (typeof text.runs)[number]>();
  for (const r of text.runs) runAt.set(`${r.streamIndex}:${r.opIndex}`, r);

  const xobjects = dictOf(ctx, resources?.get(N('XObject')));
  type Frame = { mcid?: number; artifact: boolean };
  const stack: Frame[] = [];
  const ctmStack: number[][] = [];
  let ctm = [1, 0, 0, 1, 0, 0];
  const mul = (a: number[], b: number[]): number[] => [
    (a[0] as number) * (b[0] as number) + (a[1] as number) * (b[2] as number),
    (a[0] as number) * (b[1] as number) + (a[1] as number) * (b[3] as number),
    (a[2] as number) * (b[0] as number) + (a[3] as number) * (b[2] as number),
    (a[2] as number) * (b[1] as number) + (a[3] as number) * (b[3] as number),
    (a[4] as number) * (b[0] as number) + (a[5] as number) * (b[2] as number) + (b[4] as number),
    (a[4] as number) * (b[1] as number) + (a[5] as number) * (b[3] as number) + (b[5] as number),
  ];
  const media = arrayOf(ctx, page.get(N('MediaBox')));
  const mb = items(media).map((v) => numberOf(ctx, v) ?? 0);
  const pageArea = Math.abs(((mb[2] ?? 612) - (mb[0] ?? 0)) * ((mb[3] ?? 792) - (mb[1] ?? 0)));
  const fontDict = dictOf(ctx, resources?.get(N('Font')));
  const seenFonts = new Set<string>();

  const inContext = (): { mcid?: number; artifact: boolean } => {
    let mcid: number | undefined;
    let artifact = false;
    for (const f of stack) {
      if (f.artifact) artifact = true;
      if (f.mcid !== undefined) mcid = f.mcid;
    }
    return { ...(mcid !== undefined ? { mcid } : {}), artifact };
  };
  const touch = (mcid: number): McidInfo => {
    let info = scan.mcids.get(mcid);
    if (!info) {
      info = { text: '', box: null, hasImage: false };
      scan.mcids.set(mcid, info);
      scan.streamOrder.push(mcid);
    }
    return info;
  };

  opsPerStream.forEach((ops, streamIndex) => {
    ops.forEach((op, opIndex) => {
      switch (op.op) {
        case 'q':
          ctmStack.push(ctm);
          break;
        case 'Q':
          ctm = ctmStack.pop() ?? ctm;
          break;
        case 'cm':
          if (op.args.length === 6 && op.args.every((a) => a.t === 'num')) ctm = mul(op.args.map((a) => (a.t === 'num' ? a.v : 0)), ctm);
          break;
        case 'BMC':
          stack.push({ artifact: op.args[0]?.t === 'name' && op.args[0].v === 'Artifact' });
          break;
        case 'BDC': {
          const tag = op.args[0]?.t === 'name' ? op.args[0].v : '';
          const p = propertiesOf(ctx, resources, op.args[1]);
          stack.push({ artifact: tag === 'Artifact', ...(p.mcid !== undefined ? { mcid: p.mcid } : {}) });
          if (p.mcid !== undefined) touch(p.mcid);
          break;
        }
        case 'EMC':
          stack.pop();
          break;
        case 'Tj':
        case 'TJ':
        case "'":
        case '"': {
          const run = runAt.get(`${streamIndex}:${opIndex}`);
          const shown = run?.text ?? '';
          const visible = shown.replace(/[\s�]/g, '').length > 0 || (run?.codes.length ?? 0) > 0;
          if (!visible) break;
          scan.anyText = true;
          const c = inContext();
          if (c.artifact) scan.artifactText++;
          else if (c.mcid === undefined) scan.unmarkedText++;
          else {
            const info = touch(c.mcid);
            info.text += shown;
            if (run) {
              const b = run.box;
              info.box = info.box ? { x0: Math.min(info.box.x0, b.x0), y0: Math.min(info.box.y0, b.y0), x1: Math.max(info.box.x1, b.x1), y1: Math.max(info.box.y1, b.y1) } : { ...b };
            }
          }
          if (run && run.color && !run.decorative && visible) {
            const m = /^rgb\((\d+),(\d+),(\d+)\)$/.exec(run.color);
            if (m) {
              const cx = (run.box.x0 + run.box.x1) / 2;
              const cy = (run.box.y0 + run.box.y1) / 2;
              const behind = drawn.some((o) => (o.streamIndex < run.streamIndex || (o.streamIndex === run.streamIndex && o.lastOp < run.opIndex)) && cx >= o.box.x0 && cx <= o.box.x1 && cy >= o.box.y0 && cy <= o.box.y1);
              if (behind) scan.contrast.unsure++;
              else {
                const ratio = contrastWithWhite(Number(m[1]), Number(m[2]), Number(m[3]));
                const big = run.fontSize >= 18 || (run.fontSize >= 14 && /bold|black|heavy/i.test(run.font.baseFont));
                if (ratio < (big ? 3 : 4.5)) {
                  scan.contrast.low++;
                  if (ratio < scan.contrast.lowest) {
                    scan.contrast.lowest = ratio;
                    scan.contrast.sample = shown;
                  }
                }
              }
            }
          }
          if (run && !run.font.glyphName && /�/.test(shown)) {
            const key = run.fontResource;
            if (!seenFonts.has(`bad:${key}`)) {
              seenFonts.add(`bad:${key}`);
              scan.badFonts.push(key);
            }
          }
          if (run) {
            const key = `emb:${run.fontResource}`;
            if (!seenFonts.has(key)) {
              seenFonts.add(key);
              if (!fontEmbedded(ctx, dictOf(ctx, fontDict?.get(N(run.fontResource))))) scan.unembedded.push(run.fontResource);
            }
          }
          break;
        }
        case 'Do': {
          const name = op.args[0]?.t === 'name' ? op.args[0].v : '';
          const target = dictOf(ctx, xobjects?.get(N(name)));
          if (nameOf(ctx, target?.get(N('Subtype')))?.decodeText() !== 'Image') break;
          scan.images++;
          const area = Math.abs((ctm[0] as number) * (ctm[3] as number) - (ctm[1] as number) * (ctm[2] as number));
          if (pageArea > 0 && area / pageArea > 0.6) scan.bigImage = true;
          const c = inContext();
          if (c.artifact) scan.artifactImages++;
          else if (c.mcid === undefined) scan.unmarkedImages++;
          else touch(c.mcid).hasImage = true;
          break;
        }
        case 'BI': {
          scan.images++;
          const c = inContext();
          if (c.artifact) scan.artifactImages++;
          else if (c.mcid === undefined) scan.unmarkedImages++;
          else touch(c.mcid).hasImage = true;
          break;
        }
        default:
          break;
      }
    });
  });
  return scan;
}

function contrastWithWhite(r: number, g: number, b: number): number {
  const lin = (v: number): number => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  const lum = 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  return 1.05 / (lum + 0.05);
}

const SCRIPTS: Array<{ name: string; re: RegExp; langs: string[] }> = [
  { name: 'Cyrillic', re: /\p{Script=Cyrillic}/gu, langs: ['ru', 'uk', 'be', 'bg', 'sr', 'mk', 'kk', 'ky', 'mn', 'tg'] },
  { name: 'Greek', re: /\p{Script=Greek}/gu, langs: ['el'] },
  { name: 'Arabic', re: /\p{Script=Arabic}/gu, langs: ['ar', 'fa', 'ur', 'ps', 'ku', 'sd'] },
  { name: 'Hebrew', re: /\p{Script=Hebrew}/gu, langs: ['he', 'yi'] },
  { name: 'Han (Chinese characters)', re: /\p{Script=Han}/gu, langs: ['zh', 'ja'] },
  { name: 'Japanese kana', re: /[\p{Script=Hiragana}\p{Script=Katakana}]/gu, langs: ['ja'] },
  { name: 'Hangul', re: /\p{Script=Hangul}/gu, langs: ['ko'] },
  { name: 'Thai', re: /\p{Script=Thai}/gu, langs: ['th'] },
  { name: 'Devanagari', re: /\p{Script=Devanagari}/gu, langs: ['hi', 'mr', 'ne', 'sa'] },
];

/** The writing system that is not the document language's and makes up most of this text, or null. */
function foreignScript(text: string, documentLanguage: string): string | null {
  const letters = text.match(/\p{L}/gu)?.length ?? 0;
  if (letters < 3) return null;
  const lang = documentLanguage.toLowerCase().split('-')[0] ?? '';
  for (const s of SCRIPTS) {
    if (s.langs.includes(lang)) continue;
    const n = text.match(s.re)?.length ?? 0;
    if (n >= 3 && n >= letters / 2) return s.name;
  }
  return null;
}

const clip = (s: string, n = 60): string => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

function headingLevel(standard: string | null): number | null {
  if (standard === null) return null;
  if (standard === 'H') return 0;
  const m = /^H([1-6])$/.exec(standard);
  return m ? Number(m[1]) : null;
}

export function inspectAccessibility(doc: PDFDocument): AccessibilityReport {
  const ctx = doc.context;
  const pages = currentPages(ctx, doc.catalog);
  const pageIndex = new Map<string, number>();
  pages.forEach((p, i) => pageIndex.set(refKey(p.ref), i));
  const issues: AccessIssue[] = [];
  const notes: string[] = [];
  const add = (issue: Omit<AccessIssue, 'id'> & { id?: string }): void => {
    const where = issue.element ?? issue.field ?? (issue.page !== undefined ? `p${issue.page}` : 'doc');
    issues.push({ ...issue, id: issue.id ?? `${issue.code}:${where}:${issues.length}` });
  };

  // --- document level ---
  const catalog = doc.catalog;
  const markInfo = dictOf(ctx, catalog.get(N('MarkInfo')));
  const markedValue = resolve(ctx, markInfo?.get(N('Marked')));
  const markedFlag = markedValue !== undefined && (markedValue as { value?: boolean }).value === true;
  const language = textOf(ctx, catalog.get(N('Lang')))?.trim() || null;
  const infoRef = ctx.trailerInfo.Info;
  const info = dictOf(ctx, infoRef);
  const title = (textOf(ctx, info?.get(N('Title'))) ?? '').trim() || null;
  const prefs = dictOf(ctx, catalog.get(N('ViewerPreferences')));
  const displayValue = resolve(ctx, prefs?.get(N('DisplayDocTitle')));
  const displayDocTitle = displayValue !== undefined && (displayValue as { value?: boolean }).value === true;
  let claimsPdfUa = false;
  const meta = resolve(ctx, catalog.get(N('Metadata')));
  if (meta instanceof PDFStream) {
    try {
      const raw = (meta as unknown as { getContents(): Uint8Array }).getContents();
      claimsPdfUa = /pdfuaid:part/.test(new TextDecoder('utf-8', { fatal: false }).decode(raw));
    } catch {
      /* unreadable metadata is not a claim */
    }
  }

  const tree = readStructTree(doc);
  const tagged = tree !== null;
  if (!tagged) {
    add({ code: 'not-tagged', severity: 'error', category: 'structure', message: 'The document has no tags (logical structure). Screen readers cannot tell headings, lists, tables or the reading order. Paperwright can create a starting set of tags from the page layout (paragraphs, pictures, links, fields), but a person must check the reading order and add what layout cannot tell: headings, lists, tables and alternative text.', fix: 'tag' });
  } else if (!markedFlag) {
    add({ code: 'mark-info-missing', severity: 'error', category: 'structure', message: 'The file has tags but is not marked as tagged (MarkInfo /Marked is not true), so readers may ignore them.', fix: 'repair' });
  }
  if (!language) {
    add({ code: 'no-language', severity: 'error', category: 'document', message: 'The document language is not set. Screen readers need it to choose the right pronunciation.', fix: 'metadata' });
  } else if (!LANG.test(language)) {
    add({ code: 'invalid-language', severity: 'error', category: 'document', message: `The document language "${language}" is not a valid language tag (for example en, en-US, fil).`, fix: 'metadata' });
  }
  if (!title) add({ code: 'no-title', severity: 'error', category: 'document', message: 'The document has no title in its document properties.', fix: 'metadata' });
  else if (!displayDocTitle) add({ code: 'title-not-shown', severity: 'warning', category: 'document', message: 'The window title bar shows the file name instead of the document title (ViewerPreferences /DisplayDocTitle is not set).', fix: 'metadata' });
  if (pages.length > 20 && dictOf(ctx, catalog.get(N('Outlines'))) === undefined) {
    add({ code: 'no-bookmarks', severity: 'warning', category: 'document', message: `The document has ${pages.length} pages and no bookmarks, which makes it hard to navigate.` });
  }

  // --- page content ---
  const scans = new Map<number, PageScan>();
  pages.forEach((p, i) => scans.set(i, scanPage(ctx, p.node)));
  pages.forEach((_p, i) => {
    const s = scans.get(i) as PageScan;
    if (s.failed) {
      notes.push(`Page ${i + 1}: ${s.failed}; its content was not checked.`);
      return;
    }
    if (s.forms) notes.push(`Page ${i + 1} draws form objects (reusable page parts); marked content inside them was not checked.`);
    if (!s.anyText && s.bigImage) {
      add({ code: 'image-only-page', severity: 'warning', category: 'content', page: i, message: `Page ${i + 1} is a picture with no text. A screen reader finds nothing to read unless the text is recognised (OCR) and tagged. Paperwright does not include OCR yet.` });
    }
    if (s.contrast.low > 0) {
      add({ code: 'low-contrast', severity: 'warning', category: 'content', page: i, message: `Page ${i + 1} has ${s.contrast.low} piece${s.contrast.low === 1 ? '' : 's'} of text with too little contrast against a white page (lowest ${Math.round(s.contrast.lowest * 10) / 10}:1, for example "${clip(s.contrast.sample, 30)}"; WCAG asks for 4.5:1, or 3:1 for large text). Paperwright does not change colours.` });
    }
    if (s.contrast.unsure > 0) notes.push(`Page ${i + 1}: ${s.contrast.unsure} piece${s.contrast.unsure === 1 ? '' : 's'} of text lie over shapes or pictures, so their contrast was not worked out.`);
    if (s.badFonts.length > 0) {
      add({ code: 'text-not-extractable', severity: 'error', category: 'fonts', page: i, message: `Page ${i + 1} uses ${s.badFonts.length === 1 ? 'a font' : 'fonts'} (${s.badFonts.join(', ')}) whose characters cannot be turned into text, so a screen reader may read nonsense or nothing.` });
    }
    if (s.unembedded.length > 0) {
      add({ code: 'font-not-embedded', severity: 'warning', category: 'fonts', page: i, message: `Page ${i + 1} uses ${s.unembedded.length === 1 ? 'a font that is' : 'fonts that are'} not embedded in the file (${s.unembedded.join(', ')}). PDF/UA requires every font to be embedded.` });
    }
    if (tagged) {
      if (s.unmarkedText > 0) add({ code: 'text-untagged', severity: 'error', category: 'content', page: i, message: `Page ${i + 1} has ${s.unmarkedText} piece${s.unmarkedText === 1 ? '' : 's'} of text that is neither tagged nor marked as decoration (artifact), so screen readers skip or misplace it.` });
      if (s.unmarkedImages > 0) add({ code: 'image-untagged', severity: 'error', category: 'images', page: i, message: `Page ${i + 1} has ${s.unmarkedImages} picture${s.unmarkedImages === 1 ? '' : 's'} that ${s.unmarkedImages === 1 ? 'is' : 'are'} neither tagged nor marked as decoration (artifact).` });
      const page = pages[i]?.node as PDFDict;
      if (s.mcids.size > 0 && !page.has(N('StructParents'))) add({ code: 'page-no-struct-parents', severity: 'error', category: 'structure', page: i, message: `Page ${i + 1} has marked content but no StructParents entry, so tags cannot be found from the content.` });
    }
  });

  // --- tags ---
  const counts = { headings: 0, figures: 0, tables: 0, lists: 0, links: 0, formFields: 0, elements: 0 };
  let outline: TagNode[] | null = null;
  let outlineTruncated = false;
  const referencedMcids = new Map<number, Set<number>>();
  const referencedObjects = new Set<string>();

  if (tree) {
    counts.elements = tree.all.length;
    if (tree.truncated) notes.push('The tag tree is very large or deeply nested; only part of it was checked.');
    for (const m of tree.malformed) notes.push(`Tag tree problem: ${m}.`);
    if (!tree.root.has(N('ParentTree'))) {
      add({ code: 'no-parent-tree', severity: 'error', category: 'structure', message: 'The tag tree has no ParentTree, so tags cannot be found from the page content or from annotations.' });
    }
    const textOfNode = (n: RawNode, depth = 0, limit = 200): string => {
      let out = '';
      for (const k of n.kids) {
        if (out.length > limit || depth > 40) break;
        if (k.kind === 'mcid') {
          const pi = k.page ? pageIndex.get(refKey(k.page)) : undefined;
          if (pi !== undefined) out += scans.get(pi)?.mcids.get(k.mcid)?.text ?? '';
        } else if (k.kind === 'elem') out += textOfNode(k.node, depth + 1, limit);
      }
      return out;
    };
    const pageOf = (n: RawNode): number | undefined => {
      if (n.page) return pageIndex.get(refKey(n.page));
      for (const k of n.kids) if (k.kind === 'elem') {
        const p = pageOf(k.node);
        if (p !== undefined) return p;
      }
      return undefined;
    };
    const idOf = (n: RawNode): string | undefined => (n.ref ? refKey(n.ref) : undefined);
    const altOf = (n: RawNode): string | undefined => textOf(ctx, n.dict.get(N('Alt'))) ?? undefined;
    const actualOf = (n: RawNode): string | undefined => textOf(ctx, n.dict.get(N('ActualText'))) ?? undefined;

    // references from the tree into pages
    for (const n of tree.all) {
      for (const k of n.kids) {
        if (k.kind === 'mcid' && k.stream === null) {
          const pi = k.page ? pageIndex.get(refKey(k.page)) : undefined;
          if (pi === undefined) {
            add({ code: 'tag-page-missing', severity: 'error', category: 'structure', element: idOf(n), message: `A tag (${n.role || 'unnamed'}) points at content on a page that is not in the document.` });
            continue;
          }
          let set = referencedMcids.get(pi);
          if (!set) referencedMcids.set(pi, (set = new Set()));
          set.add(k.mcid);
          if (!(scans.get(pi)?.failed) && !scans.get(pi)?.mcids.has(k.mcid) && !scans.get(pi)?.forms) {
            add({ code: 'tag-content-missing', severity: 'error', category: 'structure', page: pi, element: idOf(n), message: `A tag (${n.role || 'unnamed'}) on page ${pi + 1} refers to marked content (MCID ${k.mcid}) that the page does not contain.` });
          }
        } else if (k.kind === 'obj' && k.obj) referencedObjects.add(refKey(k.obj));
      }
    }
    // content the tree never mentions
    pages.forEach((_p, i) => {
      const s = scans.get(i) as PageScan;
      if (s.failed) return;
      const ref = referencedMcids.get(i) ?? new Set<number>();
      const orphan = [...s.mcids.entries()].filter(([id, v]) => !ref.has(id) && (v.text.trim() !== '' || v.hasImage));
      if (orphan.length > 0 && !s.forms) {
        add({ code: 'content-not-in-tree', severity: 'error', category: 'structure', page: i, message: `Page ${i + 1} has ${orphan.length} marked piece${orphan.length === 1 ? '' : 's'} of content that no tag refers to (for example "${clip(orphan[0]?.[1].text ?? '', 40) || 'a picture'}"), so screen readers skip ${orphan.length === 1 ? 'it' : 'them'}.` });
      }
    });

    // roles
    const reportedRoles = new Set<string>();
    for (const n of tree.all) {
      if (n.role === '') {
        add({ code: 'tag-no-type', severity: 'error', category: 'structure', element: idOf(n), message: 'A tag has no type (S).' });
      } else if (n.standard === null && !reportedRoles.has(n.role)) {
        reportedRoles.add(n.role);
        add({ code: 'role-unmapped', severity: 'error', category: 'structure', element: idOf(n), ...(pageOf(n) !== undefined ? { page: pageOf(n) as number } : {}), message: `The tag type "${n.role}" is not a standard type and the role map does not turn it into one, so assistive technology cannot tell what it is.`, fix: 'retag' });
      }
    }
    for (const [from, to] of tree.roleMap) {
      if (STANDARD_ROLES.has(from) && !PDF20_ONLY.has(from) && to !== from) {
        add({ code: 'role-remaps-standard', severity: 'warning', category: 'structure', message: `The role map changes the meaning of the standard type "${from}" to "${to}".` });
      }
      if (standardRole(to, tree.roleMap) === null && !STANDARD_ROLES.has(from)) {
        add({ code: 'role-map-broken', severity: 'error', category: 'structure', message: `The role map sends "${from}" to "${to}", which never reaches a standard type.` });
      }
    }

    // headings
    const headings = tree.all.filter((n) => headingLevel(n.standard) !== null);
    counts.headings = headings.length;
    if (headings.length === 0 && pages.length > 1) {
      add({ code: 'no-headings', severity: 'warning', category: 'headings', message: `The document has ${pages.length} pages and no headings.` });
    }
    const hasPlainH = headings.some((n) => n.standard === 'H');
    const hasNumbered = headings.some((n) => n.standard !== 'H');
    if (hasPlainH && hasNumbered) add({ code: 'heading-mixed', severity: 'error', category: 'headings', message: 'The document mixes unnumbered headings (H) with numbered headings (H1–H6); PDF/UA allows only one of the two.' });
    let previous = 0;
    let first = true;
    for (const n of headings) {
      const level = headingLevel(n.standard) as number;
      if (level === 0) continue;
      const p = pageOf(n);
      if (first && level !== 1) add({ code: 'heading-first', severity: 'warning', category: 'headings', element: idOf(n), ...(p !== undefined ? { page: p } : {}), message: `The first heading is level ${level} ("${clip(textOfNode(n), 40)}"), not level 1.`, fix: 'retag' });
      else if (!first && level > previous + 1) add({ code: 'heading-skip', severity: 'error', category: 'headings', element: idOf(n), ...(p !== undefined ? { page: p } : {}), message: `A heading jumps from level ${previous} to level ${level} ("${clip(textOfNode(n), 40)}"); levels must not be skipped.`, fix: 'retag' });
      first = false;
      previous = level;
    }
    for (const n of headings) {
      if (textOfNode(n).trim() === '' && !actualOf(n)) {
        const p = pageOf(n);
        add({ code: 'heading-empty', severity: 'warning', category: 'headings', element: idOf(n), ...(p !== undefined ? { page: p } : {}), message: 'A heading has no text.' });
      }
    }

    // replacement text that no longer matches what is drawn (for example after the text was edited)
    const norm = (t: string): string => t.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
    for (const n of tree.all) {
      const actual = actualOf(n);
      if (actual === undefined || actual.trim() === '') continue;
      const drawn = textOfNode(n, 0, 5000);
      if (drawn.trim() !== '' && norm(drawn) !== norm(actual)) {
        const p = pageOf(n);
        add({ code: 'actualtext-differs', severity: 'warning', category: 'content', element: idOf(n), ...(p !== undefined ? { page: p } : {}), message: `The replacement text of a ${n.role} tag${p !== undefined ? ` on page ${p + 1}` : ''} ("${clip(actual, 40)}") differs from the text drawn ("${clip(drawn, 40)}"). Screen readers read the replacement text, not the page.` });
      }
    }

    // figures
    for (const n of tree.all) {
      if (n.standard === 'Figure' || n.standard === 'Formula') {
        counts.figures++;
        const alt = altOf(n);
        const actual = actualOf(n);
        const p = pageOf(n);
        const where = p !== undefined ? ` on page ${p + 1}` : '';
        if ((alt === undefined || alt.trim() === '') && (actual === undefined || actual.trim() === '')) {
          add({ code: 'figure-no-alt', severity: 'error', category: 'images', element: idOf(n), ...(p !== undefined ? { page: p } : {}), message: `A ${n.standard === 'Figure' ? 'figure' : 'formula'}${where} has no alternative text.`, fix: 'alt' });
        } else if (alt !== undefined && /^(image|picture|figure|graphic|photo|img)?\s*\d*$/i.test(alt.trim()) || (alt !== undefined && /\.(jpe?g|png|gif|tiff?|bmp|svg)$/i.test(alt.trim()))) {
          add({ code: 'figure-alt-suspect', severity: 'warning', category: 'images', element: idOf(n), ...(p !== undefined ? { page: p } : {}), message: `The alternative text of a figure${where} ("${clip(alt, 40)}") looks like a placeholder or a file name; a person must check that it describes the picture.`, fix: 'alt' });
        }
      }
    }
    // pictures inside tags that are not figures
    pages.forEach((_p, i) => {
      const s = scans.get(i) as PageScan;
      for (const n of tree.all) {
        if (n.standard === 'Figure' || n.standard === 'Formula') continue;
        for (const k of n.kids) {
          if (k.kind !== 'mcid' || !k.page || pageIndex.get(refKey(k.page)) !== i) continue;
          if (s.mcids.get(k.mcid)?.hasImage && !['Artifact', 'Link', 'Form', 'TD', 'TH', 'Span', 'Reference', 'Note'].includes(n.standard ?? '') && s.mcids.get(k.mcid)?.text.trim() === '') {
            add({ code: 'image-not-figure', severity: 'warning', category: 'images', page: i, element: idOf(n), message: `A picture on page ${i + 1} is tagged as ${n.role} instead of Figure, so it cannot have alternative text.`, fix: 'retag' });
          }
        }
      }
    });

    // lists
    for (const n of tree.all) {
      if (n.standard === 'L') {
        counts.lists++;
        const p = pageOf(n);
        for (const k of n.kids) {
          if (k.kind === 'elem' && !['LI', 'L', 'Caption'].includes(k.node.standard ?? '')) {
            add({ code: 'list-bad-child', severity: 'error', category: 'lists', element: idOf(k.node) ?? idOf(n), ...(p !== undefined ? { page: p } : {}), message: `A list contains a ${k.node.role} tag; a list may contain only list items (LI) and a caption.`, fix: 'retag' });
          }
        }
      } else if (n.standard === 'LI') {
        const p = pageOf(n);
        for (const k of n.kids) {
          if (k.kind === 'elem' && !['Lbl', 'LBody'].includes(k.node.standard ?? '')) {
            add({ code: 'listitem-bad-child', severity: 'error', category: 'lists', element: idOf(k.node) ?? idOf(n), ...(p !== undefined ? { page: p } : {}), message: `A list item contains a ${k.node.role} tag; a list item may contain only a label (Lbl) and a body (LBody).`, fix: 'retag' });
          }
        }
      }
    }

    // tables
    for (const n of tree.all) {
      if (n.standard !== 'Table') continue;
      counts.tables++;
      const p = pageOf(n);
      const rows: RawNode[] = [];
      const collect = (parent: RawNode): void => {
        for (const k of parent.kids) {
          if (k.kind !== 'elem') continue;
          const st = k.node.standard;
          if (st === 'TR') rows.push(k.node);
          else if (st === 'THead' || st === 'TBody' || st === 'TFoot') collect(k.node);
          else if (st !== 'Caption') {
            add({ code: 'table-bad-child', severity: 'error', category: 'tables', element: idOf(k.node) ?? idOf(n), ...(p !== undefined ? { page: p } : {}), message: `A table contains a ${k.node.role} tag; a table may contain only rows (TR), row groups and a caption.`, fix: 'retag' });
          }
        }
      };
      collect(n);
      let headerCells = 0;
      const widths: number[] = [];
      for (const row of rows) {
        let width = 0;
        for (const k of row.kids) {
          if (k.kind !== 'elem') continue;
          const st = k.node.standard;
          if (st !== 'TH' && st !== 'TD') {
            add({ code: 'row-bad-child', severity: 'error', category: 'tables', element: idOf(k.node) ?? idOf(n), ...(p !== undefined ? { page: p } : {}), message: `A table row contains a ${k.node.role} tag; a row may contain only header (TH) and data (TD) cells.`, fix: 'retag' });
            continue;
          }
          if (st === 'TH') {
            headerCells++;
            if (!hasAttr(ctx, k.node.dict, 'Scope') && !k.node.dict.has(N('ID'))) {
              add({ code: 'th-no-scope', severity: 'warning', category: 'tables', element: idOf(k.node), ...(p !== undefined ? { page: p } : {}), message: 'A header cell does not say whether it heads a row, a column or both (Scope).', fix: 'retag' });
            }
          }
          const span = attrNumber(ctx, k.node.dict, 'ColSpan') ?? 1;
          width += span;
        }
        widths.push(width);
      }
      if (rows.length > 0 && headerCells === 0) {
        add({ code: 'table-no-header', severity: 'error', category: 'tables', element: idOf(n), ...(p !== undefined ? { page: p } : {}), message: `A table${p !== undefined ? ` on page ${p + 1}` : ''} has no header cells (TH).`, fix: 'retag' });
      }
      if (rows.length > 0 && headerCells > 0) {
        let spans = false;
        let headerOnlyRows = 0;
        let headerInFirst = false;
        let headerLater = false;
        let dataWithout = 0;
        rows.forEach((row, ri) => {
          const cells = row.kids.filter((k): k is Extract<RawNode['kids'][number], { kind: 'elem' }> => k.kind === 'elem' && (k.node.standard === 'TH' || k.node.standard === 'TD'));
          if (cells.length > 0 && cells.every((c) => c.node.standard === 'TH')) headerOnlyRows++;
          for (const c of cells) {
            if ((attrNumber(ctx, c.node.dict, 'ColSpan') ?? 1) > 1 || (attrNumber(ctx, c.node.dict, 'RowSpan') ?? 1) > 1) spans = true;
            if (c.node.standard === 'TH') (ri === 0 ? (headerInFirst = true) : (headerLater = true));
            else if (!hasAttr(ctx, c.node.dict, 'Headers')) dataWithout++;
          }
        });
        if ((spans || headerOnlyRows > 1 || (headerInFirst && headerLater)) && dataWithout > 0) {
          add({ code: 'table-complex-no-headers', severity: 'warning', category: 'tables', element: idOf(n), ...(p !== undefined ? { page: p } : {}), message: `A table${p !== undefined ? ` on page ${p + 1}` : ''} has more than one level of headers, headers on both axes or merged cells, but ${dataWithout} data cell${dataWithout === 1 ? '' : 's'} do${dataWithout === 1 ? 'es' : ''} not say which header cells apply (Headers). Screen readers may announce the wrong headers.`, fix: 'table-headers' });
        }
      }
      if (rows.length === 0) {
        add({ code: 'table-no-rows', severity: 'error', category: 'tables', element: idOf(n), ...(p !== undefined ? { page: p } : {}), message: 'A table has no rows.' });
      } else if (new Set(widths).size > 1 && !rows.some((r) => r.kids.some((k) => k.kind === 'elem' && (attrNumber(ctx, k.node.dict, 'RowSpan') ?? 1) > 1))) {
        add({ code: 'table-irregular', severity: 'warning', category: 'tables', element: idOf(n), ...(p !== undefined ? { page: p } : {}), message: `A table${p !== undefined ? ` on page ${p + 1}` : ''} has rows with different numbers of cells (${[...new Set(widths)].join(', ')}); screen readers may announce wrong headers.` });
      }
    }

    // passages in another writing system than the document language's
    if (language && LANG.test(language)) {
      let reported = 0;
      for (const n of tree.all) {
        if (reported >= 30) break;
        if (!['P', 'H', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'Span', 'Caption', 'LBody', 'TD', 'TH', 'Quote'].includes(n.standard ?? '')) continue;
        if (inheritedStructLang(ctx, n) !== undefined) continue;
        const script = foreignScript(textOfNode(n, 0, 400), language);
        if (!script) continue;
        reported++;
        const pg = pageOf(n);
        add({ code: 'language-script', severity: 'info', category: 'content', element: idOf(n), ...(pg !== undefined ? { page: pg } : {}), message: `A ${n.role} tag${pg !== undefined ? ` on page ${pg + 1}` : ''} holds ${script} text but the document language is ${language} and the tag has no language of its own ("${clip(textOfNode(n, 0, 200), 30)}"). A screen reader will pronounce it in the wrong language. Paperwright does not guess which language it is; choose it.`, fix: 'language' });
      }
    }

    // links
    for (const n of tree.all) if (n.standard === 'Link') counts.links++;

    // reading order, per page, from the tags
    pages.forEach((_p, i) => {
      const s = scans.get(i) as PageScan;
      if (s.failed || s.forms) return;
      const order: number[] = [];
      const walk = (n: RawNode, depth: number): void => {
        if (depth > MAX_DEPTH) return;
        for (const k of n.kids) {
          if (k.kind === 'mcid' && k.page && pageIndex.get(refKey(k.page)) === i) order.push(k.mcid);
          else if (k.kind === 'elem') walk(k.node, depth + 1);
        }
      };
      for (const top of tree.top) walk(top, 0);
      const boxes = order.map((id) => ({ id, info: s.mcids.get(id) })).filter((b) => b.info?.box && b.info.text.trim() !== '');
      let inversions = 0;
      let firstInv: { a: string; b: string } | null = null;
      for (let k = 1; k < boxes.length; k++) {
        const a = (boxes[k - 1] as (typeof boxes)[number]).info as McidInfo;
        const b = (boxes[k] as (typeof boxes)[number]).info as McidInfo;
        const A = a.box as NonNullable<McidInfo['box']>;
        const B = b.box as NonNullable<McidInfo['box']>;
        const overlapX = Math.min(A.x1, B.x1) - Math.max(A.x0, B.x0);
        const same = overlapX > 0.5 * Math.min(A.x1 - A.x0, B.x1 - B.x0);
        // the next block lies wholly above the one before it, in the same column
        if (same && B.y0 > A.y1 + 2) {
          inversions++;
          firstInv ??= { a: clip(a.text, 30), b: clip(b.text, 30) };
        }
      }
      if (inversions > 0 && firstInv) {
        add({ code: 'reading-order-suspect', severity: 'warning', category: 'reading-order', page: i, message: `On page ${i + 1} the tag order reads upward ${inversions} time${inversions === 1 ? '' : 's'} within a column (first: "${firstInv.a}" is followed by "${firstInv.b}", which is above it). A person must check the reading order.`, fix: 'reorder' });
      }
      const sorted = [...order].filter((id) => s.mcids.has(id));
      const stream = s.streamOrder.filter((id) => sorted.includes(id));
      const differs = sorted.some((id, k) => id !== stream[k]);
      if (differs && sorted.length > 1) {
        add({ code: 'order-differs-from-drawing', severity: 'info', category: 'reading-order', page: i, message: `The tag order on page ${i + 1} differs from the order the page draws its content. That is allowed, and often intended; it is listed so it can be checked.` });
      }
    });

    // outline
    let budget = MAX_OUTLINE;
    const toOutline = (n: RawNode, depth: number): TagNode | null => {
      if (budget <= 0) {
        outlineTruncated = true;
        return null;
      }
      budget--;
      const p = pageOf(n);
      const alt = altOf(n);
      const node: TagNode = { id: idOf(n) ?? null, role: n.role, standard: n.standard, ...(p !== undefined ? { page: p } : {}), text: clip(textOfNode(n), 60), ...(alt !== undefined ? { alt } : {}), children: [] };
      if (depth < 12) for (const k of n.kids) if (k.kind === 'elem') {
        const c = toOutline(k.node, depth + 1);
        if (c) node.children.push(c);
      }
      return node;
    };
    outline = [];
    for (const top of tree.top) {
      const o = toOutline(top, 0);
      if (o) outline.push(o);
    }
  }

  // --- annotations and forms ---
  pages.forEach((p, i) => {
    const annots = items(arrayOf(ctx, p.node.get(N('Annots'))));
    let interactive = 0;
    for (const a of annots) {
      const d = dictOf(ctx, a);
      if (!d) continue;
      const subtype = nameOf(ctx, d.get(N('Subtype')))?.decodeText();
      if (subtype === 'Popup') continue;
      const key = a instanceof PDFRef ? refKey(a) : null;
      if (subtype === 'Widget') {
        interactive++;
        counts.formFields++;
        const fieldName = fieldNameOf(ctx, d);
        const tooltip = inheritedText(ctx, d, 'TU');
        if (!tooltip || tooltip.trim() === '') {
          add({ code: 'field-no-label', severity: 'error', category: 'forms', page: i, field: fieldName, message: `The form field "${fieldName}" on page ${i + 1} has no tooltip (TU), so a screen reader cannot tell the user what to enter.` });
        }
        if (tagged && key && !referencedObjects.has(key)) {
          add({ code: 'field-not-tagged', severity: 'error', category: 'forms', page: i, field: fieldName, message: `The form field "${fieldName}" on page ${i + 1} is not in the tag tree (no Form tag refers to it).`, fix: 'tag' });
        }
      } else if (subtype === 'Link') {
        interactive++;
        const contents = textOf(ctx, d.get(N('Contents')));
        if (tagged && key && !referencedObjects.has(key)) {
          add({ code: 'link-not-tagged', severity: 'error', category: 'links', page: i, message: `A link on page ${i + 1} is not in the tag tree (no Link tag refers to it), so a screen reader cannot follow it.`, fix: 'tag' });
        }
        if (!(contents && contents.trim() !== '') && tagged) {
          add({ code: 'link-no-description', severity: 'info', category: 'links', page: i, message: `A link on page ${i + 1} has no description (Contents); the text it covers is used instead, which a person should check.` });
        }
      } else {
        interactive++;
        if (tagged && key && !referencedObjects.has(key) && subtype !== 'Popup') {
          add({ code: 'annotation-not-tagged', severity: 'warning', category: 'structure', page: i, message: `A ${subtype ?? 'unknown'} annotation on page ${i + 1} is not in the tag tree.` });
        }
      }
    }
    if (interactive > 0) {
      const tabs = nameOf(ctx, p.node.get(N('Tabs')))?.decodeText();
      if (tabs !== 'S') {
        add({ code: 'tab-order', severity: 'warning', category: 'forms', page: i, message: `Page ${i + 1} has links, comments or form fields but its tab order does not follow the tag structure (Tabs is ${tabs ?? 'not set'}, not S).`, fix: 'repair' });
      }
    }
  });

  const rank = { error: 0, warning: 1, info: 2 } as const;
  issues.sort((a, b) => rank[a.severity] - rank[b.severity] || (a.page ?? -1) - (b.page ?? -1));
  return {
    pageCount: pages.length,
    tagged,
    markedFlag,
    language,
    title,
    displayDocTitle,
    claimsPdfUa,
    counts,
    issues,
    review: REVIEW_ITEMS,
    outline,
    outlineTruncated,
    notes,
    statement: STATEMENT,
  };
}

function attributeDicts(ctx: PDFContext, dict: PDFDict): PDFDict[] {
  const a = resolve(ctx, dict.get(N('A')));
  const out: PDFDict[] = [];
  if (a instanceof PDFDict) out.push(a);
  else if (a instanceof PDFArray) for (const x of items(a)) {
    const d = dictOf(ctx, x);
    if (d) out.push(d);
  }
  return out;
}
function hasAttr(ctx: PDFContext, dict: PDFDict, key: string): boolean {
  return attributeDicts(ctx, dict).some((d) => d.has(N(key)));
}
function attrNumber(ctx: PDFContext, dict: PDFDict, key: string): number | undefined {
  for (const d of attributeDicts(ctx, dict)) {
    const v = numberOf(ctx, d.get(N(key)));
    if (v !== undefined) return v;
  }
  return undefined;
}

function inheritedStructLang(ctx: PDFContext, node: RawNode): string | undefined {
  for (let n: RawNode | null = node, d = 0; n && d < 80; n = n.parent, d++) {
    const t = textOf(ctx, n.dict.get(N('Lang')));
    if (t !== undefined && t !== '') return t;
  }
  return undefined;
}
function inheritedText(ctx: PDFContext, dict: PDFDict, key: string): string | undefined {
  let d: PDFDict | undefined = dict;
  for (let depth = 0; d && depth < 20; depth++) {
    const t = textOf(ctx, d.get(N(key)));
    if (t !== undefined) return t;
    d = dictOf(ctx, d.get(N('Parent')));
  }
  return undefined;
}
function fieldNameOf(ctx: PDFContext, dict: PDFDict): string {
  const parts: string[] = [];
  let d: PDFDict | undefined = dict;
  for (let depth = 0; d && depth < 20; depth++) {
    const t = textOf(ctx, d.get(N('T')));
    if (t) parts.unshift(t);
    d = dictOf(ctx, d.get(N('Parent')));
  }
  return parts.join('.') || '(unnamed)';
}
