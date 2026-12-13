/**
 * Creating tags: the part of accessibility remediation that adds structure.
 *
 *  - tag-untagged: gives an untagged document a tag tree from what is drawn. Text objects become paragraphs (neighbouring lines
 *    close together are joined into one paragraph; with `headings`, clearly larger text becomes H1–H4), pictures become Figures
 *    (without alternative text: the person writes it), vector drawings become artifacts, links and form fields get Link and Form
 *    tags that refer to the annotation. The page's drawing instructions are not changed: only marked-content brackets are put
 *    around them, so the page looks exactly as before. This is a starting point built from layout, not a judgement of meaning:
 *    lists, tables, columns and the true reading order are not recognised, and the result says so.
 *  - tag-annotations: Link and Form tags for the links and fields of an already tagged document that lack them.
 *  - table-headers: Headers/ID associations between data cells and their header cells for tables with irregular header layouts.
 *  - set-language: the language of one tag (a passage in another language).
 *  - mark-decorative: turns a picture's tag into an artifact, so that screen readers skip it.
 */

import { PDFArray, PDFDict, PDFHexString, PDFName, PDFNumber, PDFRef, type PDFContext, type PDFDocument, type PDFObject } from 'pdf-lib';
import { PaperwrightError } from '../../shared/errors';
import { pageContentStreams, readPageText, type ContentStream, type TextRun } from '../content/text-runs';
import { parseContent, replaceRanges, type Op } from '../content/tokenizer';
import { readStructTree, standardRole, type RawNode } from './accessibility';
import { rebuildParentTree } from './accessibility-fix';
import { writeContentStreams } from './content-write';
import { N, arrayOf, currentPages, dictOf, items, nameOf, numberOf, refKey, resolve } from './pdf-objects';

const refuse = (why: string): PaperwrightError => new PaperwrightError('edit-refused-unsupported', why);
const bad = (why: string): PaperwrightError => new PaperwrightError('edit-invalid-selection', why);
const LANG = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8})*$/;

export type TagAction =
  | { type: 'tag-untagged'; headings?: boolean; vectorArtifacts?: boolean; language?: string }
  | { type: 'tag-annotations' }
  | { type: 'table-headers'; element: string }
  | { type: 'set-language'; element: string; language: string }
  | { type: 'mark-decorative'; element: string };

export function applyTagAction(doc: PDFDocument, action: TagAction): string[] {
  switch (action.type) {
    case 'tag-untagged':
      return tagUntagged(doc, action);
    case 'tag-annotations':
      return tagAnnotations(doc);
    case 'table-headers':
      return tableHeaders(doc, action.element);
    case 'set-language':
      return setLanguage(doc, action.element, action.language);
    case 'mark-decorative':
      return markDecorative(doc, action.element);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// tag-untagged

interface Piece {
  kind: 'text' | 'figure' | 'form' | 'artifact';
  stream: number;
  s: number;
  endStream: number;
  e: number;
  /** Op index range of the text object (text pieces), in its stream. */
  first: number;
  last: number;
}

const PATH_OPS = new Set(['m', 'l', 'c', 'v', 'y', 'h', 're', 'W', 'W*']);
const PAINT_OPS = new Set(['S', 's', 'f', 'F', 'f*', 'B', 'B*', 'b', 'b*', 'n']);

interface PagePlan {
  edits: Map<number, Array<{ s: number; e: number; text: string }>>;
  /** Structure elements in order: what they are and which marked content they hold. */
  elements: Array<{ role: string; mcids: number[] }>;
  texts: number;
  figures: number;
  artifacts: number;
  forms: number;
  problem: string | null;
}

interface Block {
  piece: Piece;
  size: number;
  text: string;
  y: number;
  decorative: boolean;
}

function planPage(ctx: PDFContext, page: PDFDict, streams: ContentStream[], options: { headings: boolean; vectorArtifacts: boolean }, sizes: { heading: (size: number) => string | null }): PagePlan {
  const plan: PagePlan = { edits: new Map(), elements: [], texts: 0, figures: 0, artifacts: 0, forms: 0, problem: null };
  const resources = dictOf(ctx, page.get(N('Resources')));
  const xobjects = dictOf(ctx, resources?.get(N('XObject')));
  const opsPer = streams.map((s) => parseContent(s.bytes));
  const text = readPageText(ctx, page, streams);
  const pieces: Piece[] = [];
  let mc = 0;
  const qs: number[] = [];
  let q = 0;
  let textStart: { stream: number; s: number; index: number; mc: number; q: number } | null = null;
  let path: { stream: number; s: number } | null = null;
  for (let si = 0; si < opsPer.length; si++) {
    const ops = opsPer[si] as Op[];
    for (let oi = 0; oi < ops.length; oi++) {
      const op = ops[oi] as Op;
      switch (op.op) {
        case 'q':
          q++;
          path = null;
          break;
        case 'Q':
          q--;
          path = null;
          break;
        case 'BDC':
        case 'BMC':
          mc++;
          break;
        case 'EMC':
          mc--;
          break;
        case 'BT':
          textStart = { stream: si, s: op.s, index: oi, mc, q };
          path = null;
          break;
        case 'ET':
          if (textStart) {
            if (textStart.mc === mc && textStart.q === q) pieces.push({ kind: 'text', stream: textStart.stream, s: textStart.s, endStream: si, e: op.e, first: textStart.index, last: oi });
            else plan.problem = 'marked content or saved states cross a text object';
            textStart = null;
          }
          break;
        case 'Do': {
          if (textStart) break;
          const name = op.args[0]?.t === 'name' ? op.args[0].v : '';
          const xo = dictOf(ctx, xobjects?.get(N(name)));
          const sub = nameOf(ctx, xo?.get(N('Subtype')))?.decodeText();
          if (sub === 'Image') pieces.push({ kind: 'figure', stream: si, s: op.s, endStream: si, e: op.e, first: oi, last: oi });
          else if (sub === 'Form') pieces.push({ kind: 'form', stream: si, s: op.s, endStream: si, e: op.e, first: oi, last: oi });
          break;
        }
        case 'BI':
          if (!textStart) pieces.push({ kind: 'figure', stream: si, s: op.s, endStream: si, e: op.e, first: oi, last: oi });
          break;
        case 'sh':
          if (!textStart && options.vectorArtifacts) pieces.push({ kind: 'artifact', stream: si, s: op.s, endStream: si, e: op.e, first: oi, last: oi });
          break;
        default:
          if (!textStart && PATH_OPS.has(op.op)) {
            if (!path && (op.op === 'm' || op.op === 're')) path = { stream: si, s: op.s };
          } else if (!textStart && PAINT_OPS.has(op.op)) {
            if (path && path.stream === si && options.vectorArtifacts && !(op.op === 'n' && false)) pieces.push({ kind: 'artifact', stream: si, s: path.s, endStream: si, e: op.e, first: oi, last: oi });
            path = null;
          } else if (!textStart && !['w', 'J', 'j', 'M', 'd', 'ri', 'i', 'gs', 'g', 'G', 'rg', 'RG', 'k', 'K', 'cs', 'CS', 'sc', 'SC', 'scn', 'SCN'].includes(op.op)) {
            path = null;
          }
      }
    }
  }
  if (mc !== 0 || q !== 0) {
    plan.problem = 'marked content or saved states are not balanced on the page';
    return plan;
  }
  // Text blocks with their size, text and baseline.
  const blocks: Block[] = [];
  const runsBy = new Map<string, TextRun[]>();
  for (const r of text.runs) {
    const key = `${r.streamIndex}`;
    (runsBy.get(key) ?? runsBy.set(key, []).get(key) as TextRun[]).push(r);
  }
  const ordered = [...pieces].sort((a, b) => a.stream - b.stream || a.s - b.s);
  for (const p of ordered) {
    if (p.kind !== 'text') continue;
    const runs = (runsBy.get(String(p.stream)) ?? []).filter((r) => r.opIndex >= p.first && r.opIndex <= p.last);
    const size = runs.reduce((m, r) => Math.max(m, Math.abs(r.fontSize * Math.hypot(r.matrix[0], r.matrix[1]))), 0);
    blocks.push({ piece: p, size, text: runs.map((r) => r.text).join(''), y: runs[0]?.matrix[5] ?? 0, decorative: runs.some((r) => r.decorative) });
  }
  const blockOf = new Map<Piece, Block>(blocks.map((b) => [b.piece, b]));

  let mcid = 0;
  const add = (p: Piece, role: string): number => {
    const id = mcid++;
    const list = plan.edits.get(p.stream) ?? plan.edits.set(p.stream, []).get(p.stream) as Array<{ s: number; e: number; text: string }>;
    const endList = plan.edits.get(p.endStream) ?? plan.edits.set(p.endStream, []).get(p.endStream) as Array<{ s: number; e: number; text: string }>;
    if (role === 'Artifact') {
      list.push({ s: p.s, e: p.s, text: '/Artifact BMC\n' });
    } else list.push({ s: p.s, e: p.s, text: `/${role} <</MCID ${id}>> BDC\n` });
    endList.push({ s: p.e, e: p.e, text: '\nEMC' });
    return id;
  };
  let current: { role: string; mcids: number[]; lastBlock: Block } | null = null;
  const flush = (): void => {
    if (current) plan.elements.push({ role: current.role, mcids: current.mcids });
    current = null;
  };
  for (const p of ordered) {
    if (p.kind === 'text') {
      const b = blockOf.get(p) as Block;
      if (b.text.trim() === '') {
        // nothing readable (for example only spaces): decoration
        add(p, 'Artifact');
        plan.artifacts++;
        continue;
      }
      if (b.decorative) {
        add(p, 'Artifact');
        plan.artifacts++;
        continue;
      }
      const heading = options.headings ? sizes.heading(b.size) : null;
      const role = heading ?? 'P';
      const joins = current !== null && (current as { role: string }).role === 'P' && role === 'P' && Math.abs(b.size - (current as { lastBlock: Block }).lastBlock.size) <= Math.max(0.5, b.size * 0.1) && (current as { lastBlock: Block }).lastBlock.y - b.y > 0 && (current as { lastBlock: Block }).lastBlock.y - b.y <= 1.7 * Math.max(b.size, 1);
      if (!joins) flush();
      const id = add(p, role);
      plan.texts++;
      if (current) {
        (current as { mcids: number[] }).mcids.push(id);
        (current as { lastBlock: Block }).lastBlock = b;
      } else current = { role, mcids: [id], lastBlock: b };
      if (heading) flush();
    } else if (p.kind === 'figure' || p.kind === 'form') {
      flush();
      const id = add(p, p.kind === 'figure' ? 'Figure' : 'P');
      plan.elements.push({ role: p.kind === 'figure' ? 'Figure' : 'P', mcids: [id] });
      if (p.kind === 'figure') plan.figures++;
      else plan.forms++;
    } else {
      add(p, 'Artifact');
      plan.artifacts++;
    }
  }
  flush();
  return plan;
}

function tagUntagged(doc: PDFDocument, a: Extract<TagAction, { type: 'tag-untagged' }>): string[] {
  const ctx = doc.context;
  if (doc.catalog.has(N('StructTreeRoot'))) throw refuse('The document already has tags. Paperwright only creates tags for a document that has none; use the other tools to correct existing tags.');
  const language = a.language?.trim();
  if (language && !LANG.test(language)) throw bad('The language is not a valid language tag (for example en, en-US, fil).');
  const pages = currentPages(ctx, doc.catalog);
  if (pages.length === 0) throw refuse('The document has no pages.');
  if (pages.length > 2000) throw refuse('The document is too long to tag in one step.');
  // Existing marked content with identifiers means a partly tagged file: leave it alone.
  const parsed = pages.map((p) => {
    const streams = pageContentStreams(ctx, p.node);
    return { streams, ops: streams.map((s) => parseContent(s.bytes)) };
  });
  for (const pp of parsed) for (const ops of pp.ops) for (const op of ops) if (op.op === 'BDC' && op.args[1]?.t === 'dict' && op.args[1].items.some((t) => t.t === 'name' && t.v === 'MCID')) throw refuse('Some content is already marked with tag identifiers, but the document has no tag tree. Paperwright will not guess what that marking means.');

  // Sizes: the common (body) size decides what counts as a heading.
  const weights = new Map<number, number>();
  for (const [i, p] of pages.entries()) {
    const t = readPageText(ctx, p.node, (parsed[i] as { streams: ContentStream[] }).streams);
    for (const r of t.runs) {
      if (r.decorative) continue;
      const size = Math.round(Math.abs(r.fontSize * Math.hypot(r.matrix[0], r.matrix[1])) * 2) / 2;
      weights.set(size, (weights.get(size) ?? 0) + r.text.length);
    }
  }
  let body = 0;
  let best = -1;
  for (const [size, w] of weights) if (w > best) ((best = w), (body = size));
  const larger = [...weights.keys()].filter((s) => body > 0 && s >= body * 1.25 && s >= body + 1.5).sort((x, y) => y - x);
  const levelOf = (size: number): string | null => {
    const r = Math.round(size * 2) / 2;
    const i = larger.indexOf(r);
    return i < 0 ? null : `H${Math.min(i + 1, 4)}`;
  };

  const plans: PagePlan[] = [];
  const skipped: number[] = [];
  for (const [i, p] of pages.entries()) {
    const pp = parsed[i] as { streams: ContentStream[] };
    let plan: PagePlan;
    try {
      plan = planPage(ctx, p.node, pp.streams, { headings: a.headings === true, vectorArtifacts: a.vectorArtifacts !== false }, { heading: levelOf });
    } catch (e) {
      throw refuse(`Page ${i + 1} could not be read safely (${e instanceof Error ? e.message : 'unreadable content'}); nothing was changed.`);
    }
    if (plan.problem) throw refuse(`Page ${i + 1}: ${plan.problem}. Tagging it would risk changing how the page is drawn, so nothing was changed.`);
    plans.push(plan);
    void skipped;
  }

  // Write the page content with the brackets.
  for (const [i, p] of pages.entries()) {
    const plan = plans[i] as PagePlan;
    if (plan.edits.size === 0) continue;
    const pp = parsed[i] as { streams: ContentStream[] };
    const changed = new Map<number, Uint8Array>();
    for (const [si, edits] of plan.edits) changed.set(si, replaceRanges((pp.streams[si] as ContentStream).bytes, edits));
    writeContentStreams(ctx, p.node, pp.streams, changed);
  }

  // The structure.
  const rootRef = ctx.nextRef();
  const docRef = ctx.nextRef();
  const kids: PDFRef[] = [];
  const annotCounts = { links: 0, fields: 0 };
  for (const [i, p] of pages.entries()) {
    const plan = plans[i] as PagePlan;
    for (const el of plan.elements) {
      const dict = ctx.obj({ Type: 'StructElem', S: el.role, P: docRef, Pg: p.ref, K: el.mcids.length === 1 ? PDFNumber.of(el.mcids[0] as number) : ctx.obj(el.mcids) });
      kids.push(ctx.register(dict));
    }
    for (const annot of items(arrayOf(ctx, p.node.get(N('Annots'))))) {
      const d = dictOf(ctx, annot);
      if (!d || !(annot instanceof PDFRef)) continue;
      const sub = nameOf(ctx, d.get(N('Subtype')))?.decodeText();
      if (sub !== 'Link' && sub !== 'Widget') continue;
      const el = ctx.obj({ Type: 'StructElem', S: sub === 'Link' ? 'Link' : 'Form', P: docRef, Pg: p.ref, K: ctx.obj({ Type: 'OBJR', Obj: annot, Pg: p.ref }) });
      const tu = sub === 'Widget' ? fieldLabel(ctx, d) : undefined;
      const contents = sub === 'Link' ? (d.get(N('Contents')) ?? undefined) : undefined;
      if (tu) (el as PDFDict).set(N('Alt'), PDFHexString.fromText(tu));
      else if (contents) (el as PDFDict).set(N('Alt'), contents);
      kids.push(ctx.register(el));
      sub === 'Link' ? annotCounts.links++ : annotCounts.fields++;
    }
    if (p.node.has(N('Annots'))) p.node.set(N('Tabs'), PDFName.of('S'));
  }
  const docElem = ctx.obj({ Type: 'StructElem', S: 'Document', P: rootRef, K: kids });
  ctx.assign(docRef, docElem);
  const root = ctx.obj({ Type: 'StructTreeRoot', K: docRef });
  ctx.assign(rootRef, root);
  doc.catalog.set(N('StructTreeRoot'), rootRef);
  doc.catalog.set(N('MarkInfo'), ctx.obj({ Marked: true }));
  if (language && !doc.catalog.has(N('Lang'))) doc.catalog.set(N('Lang'), PDFHexString.fromText(language));
  rebuildParentTree(doc);

  const total = plans.reduce((n, p) => ({ texts: n.texts + p.texts, figures: n.figures + p.figures, artifacts: n.artifacts + p.artifacts, forms: n.forms + p.forms }), { texts: 0, figures: 0, artifacts: 0, forms: 0 });
  const out = [
    `Tagged ${pages.length} page${pages.length === 1 ? '' : 's'}: ${total.texts} text block${total.texts === 1 ? '' : 's'}, ${total.figures} picture${total.figures === 1 ? '' : 's'}, ${annotCounts.links} link${annotCounts.links === 1 ? '' : 's'}, ${annotCounts.fields} form field${annotCounts.fields === 1 ? '' : 's'}; ${total.artifacts} decorative drawing${total.artifacts === 1 ? '' : 's'} marked as artifacts.`,
    'These tags come from the layout, not from understanding the document: check the reading order, and add what the tags cannot know (lists, tables, headings, alternative text for pictures).',
  ];
  if (total.forms > 0) out.push(`${total.forms} reusable page part${total.forms === 1 ? '' : 's'} (form objects) ${total.forms === 1 ? 'was' : 'were'} tagged as one paragraph; the text inside them is not separated.`);
  if (a.headings === true) out.push(larger.length > 0 ? `Headings were guessed from type size (body text about ${body} pt); check each one.` : 'No text is clearly larger than the body text, so no headings were made.');
  return out;
}

function fieldLabel(ctx: PDFContext, d: PDFDict): string | undefined {
  let cur: PDFDict | undefined = d;
  for (let i = 0; cur && i < 20; i++) {
    const tu = resolve(ctx, cur.get(N('TU')));
    if (tu && 'decodeText' in tu) return (tu as PDFHexString).decodeText();
    cur = dictOf(ctx, cur.get(N('Parent')));
  }
  return undefined;
}

// ---------------------------------------------------------------------------------------------------------------------
// tag-annotations

function tagAnnotations(doc: PDFDocument): string[] {
  const ctx = doc.context;
  const tree = readStructTree(doc);
  if (!tree) throw refuse('The document has no tags; tag it first.');
  if (tree.truncated || tree.malformed.length > 0) throw refuse('The tag tree is damaged or too large to extend safely.');
  const tagged = new Set<string>();
  for (const n of tree.all) for (const k of n.kids) if (k.kind === 'obj' && k.obj) tagged.add(refKey(k.obj));
  const top = tree.top.length === 1 ? (tree.top[0] as RawNode) : null;
  const parentRef = top?.ref ?? null;
  if (!top || !parentRef) throw refuse('The tag tree does not have a single top element to add the tags to.');
  const pages = currentPages(ctx, doc.catalog);
  const added: PDFRef[] = [];
  let links = 0;
  let fields = 0;
  for (const p of pages) {
    for (const annot of items(arrayOf(ctx, p.node.get(N('Annots'))))) {
      const d = dictOf(ctx, annot);
      if (!d || !(annot instanceof PDFRef) || tagged.has(refKey(annot))) continue;
      const sub = nameOf(ctx, d.get(N('Subtype')))?.decodeText();
      if (sub !== 'Link' && sub !== 'Widget') continue;
      const el = ctx.obj({ Type: 'StructElem', S: sub === 'Link' ? 'Link' : 'Form', P: parentRef, Pg: p.ref, K: ctx.obj({ Type: 'OBJR', Obj: annot, Pg: p.ref }) }) as PDFDict;
      const label = sub === 'Widget' ? fieldLabel(ctx, d) : undefined;
      if (label) el.set(N('Alt'), PDFHexString.fromText(label));
      else if (sub === 'Link' && d.get(N('Contents'))) el.set(N('Alt'), d.get(N('Contents')) as PDFObject);
      added.push(ctx.register(el));
      sub === 'Link' ? links++ : fields++;
    }
  }
  if (added.length === 0) return ['Every link and form field already has a tag.'];
  const existing = top.dict.get(N('K'));
  const list: PDFObject[] = [];
  const cur = resolve(ctx, existing);
  if (cur instanceof PDFArray) list.push(...items(cur));
  else if (existing !== undefined) list.push(existing);
  list.push(...added);
  top.dict.set(N('K'), ctx.obj(list));
  rebuildParentTree(doc);
  for (const p of pages) if (p.node.has(N('Annots')) && !p.node.has(N('Tabs'))) p.node.set(N('Tabs'), PDFName.of('S'));
  return [`Added ${links} link tag${links === 1 ? '' : 's'} and ${fields} form field tag${fields === 1 ? '' : 's'}${links > 0 ? '. Links are not joined to the words they cover, so check that the link text is read sensibly' : ''}.`];
}

// ---------------------------------------------------------------------------------------------------------------------
// table-headers

interface Cell {
  node: RawNode;
  row: number;
  col: number;
  rowSpan: number;
  colSpan: number;
  header: boolean;
  scope: string | undefined;
}

function attrNumber(ctx: PDFContext, node: RawNode, key: string): number {
  const v = resolve(ctx, node.dict.get(N('A')));
  const list = v instanceof PDFArray ? items(v) : v ? [v] : [];
  for (const entry of list) {
    const d = dictOf(ctx, entry);
    const n = d ? numberOf(ctx, d.get(N(key))) : undefined;
    if (n !== undefined) return Math.max(1, Math.min(1000, Math.floor(n)));
  }
  return 1;
}

function attrDict(ctx: PDFContext, node: RawNode): PDFDict | undefined {
  const v = resolve(ctx, node.dict.get(N('A')));
  const list = v instanceof PDFArray ? items(v) : v ? [v] : [];
  for (const entry of list) {
    const d = dictOf(ctx, entry);
    if (d && nameOf(ctx, d.get(N('O')))?.decodeText() === 'Table') return d;
  }
  return undefined;
}

function tableHeaders(doc: PDFDocument, id: string): string[] {
  const ctx = doc.context;
  const tree = readStructTree(doc);
  if (!tree) throw refuse('The document has no tags.');
  const table = tree.all.find((n) => n.ref && refKey(n.ref) === id);
  if (!table || table.standard !== 'Table') throw bad('Choose a table.');
  const rows: RawNode[] = [];
  const collect = (n: RawNode): void => {
    for (const k of n.kids) {
      if (k.kind !== 'elem') continue;
      if (k.node.standard === 'TR') rows.push(k.node);
      else if (['THead', 'TBody', 'TFoot'].includes(k.node.standard ?? '')) collect(k.node);
    }
  };
  collect(table);
  if (rows.length === 0) throw refuse('The table has no rows.');
  const occupied = new Set<string>();
  const cells: Cell[] = [];
  for (const [r, row] of rows.entries()) {
    let c = 0;
    for (const k of row.kids) {
      if (k.kind !== 'elem') continue;
      const std = k.node.standard;
      if (std !== 'TH' && std !== 'TD') throw refuse('A row holds something other than header and data cells.');
      while (occupied.has(`${r}:${c}`)) c++;
      const rowSpan = attrNumber(ctx, k.node, 'RowSpan');
      const colSpan = attrNumber(ctx, k.node, 'ColSpan');
      const scopeName = nameOf(ctx, attrDict(ctx, k.node)?.get(N('Scope')))?.decodeText();
      cells.push({ node: k.node, row: r, col: c, rowSpan, colSpan, header: std === 'TH', scope: scopeName });
      for (let i = 0; i < rowSpan; i++) for (let j = 0; j < colSpan; j++) occupied.add(`${r + i}:${c + j}`);
      c += colSpan;
    }
  }
  const headers = cells.filter((c) => c.header);
  if (headers.length === 0) throw refuse('The table has no header cells (TH); give it some first.');
  if (cells.some((c) => !c.node.ref)) throw refuse('A cell is not an indirect object, so it cannot get an identifier.');
  // identifiers for header cells, kept unique across the whole tag tree
  const used = new Set<string>();
  for (const n of tree.all) {
    const v = resolve(ctx, n.dict.get(N('ID')));
    if (v && 'decodeText' in v) used.add((v as PDFHexString).decodeText());
  }
  const idOfCell = new Map<Cell, string>();
  let counter = 0;
  for (const h of headers) {
    const existing = resolve(ctx, h.node.dict.get(N('ID')));
    let name = existing && 'decodeText' in existing ? (existing as PDFHexString).decodeText() : '';
    if (!name) {
      do name = `pw-th-${++counter}`;
      while (used.has(name));
      used.add(name);
      h.node.dict.set(N('ID'), PDFHexString.fromText(name));
    }
    idOfCell.set(h, name);
  }
  // a data cell is headed by the header cells above it in its columns (scope Column, Both or not stated) and by those to its left in
  // its rows (scope Row, Both or not stated)
  let associated = 0;
  const overlap = (a0: number, a1: number, b0: number, b1: number): boolean => a0 < b1 && b0 < a1;
  for (const cell of cells) {
    if (cell.header) continue;
    const refs: string[] = [];
    for (const h of headers) {
      const above = h.row + h.rowSpan <= cell.row && overlap(h.col, h.col + h.colSpan, cell.col, cell.col + cell.colSpan);
      const left = h.col + h.colSpan <= cell.col && overlap(h.row, h.row + h.rowSpan, cell.row, cell.row + cell.rowSpan);
      const colScope = h.scope === undefined || h.scope === 'Column' || h.scope === 'Both';
      const rowScope = h.scope === undefined || h.scope === 'Row' || h.scope === 'Both';
      if ((above && colScope) || (left && rowScope)) refs.push(idOfCell.get(h) as string);
    }
    if (refs.length === 0) continue;
    let attrs = attrDict(ctx, cell.node);
    if (!attrs) {
      attrs = ctx.obj({ O: 'Table' }) as PDFDict;
      const cur = resolve(ctx, cell.node.dict.get(N('A')));
      if (cur instanceof PDFArray) cur.push(attrs);
      else if (cur) cell.node.dict.set(N('A'), ctx.obj([cell.node.dict.get(N('A')) as PDFObject, attrs]));
      else cell.node.dict.set(N('A'), attrs);
    }
    attrs.set(N('Headers'), ctx.obj(refs.map((s) => PDFHexString.fromText(s))));
    associated++;
  }
  // IDTree
  const entries: Array<[string, PDFRef]> = [];
  const old = dictOf(ctx, tree.root.get(N('IDTree')));
  const oldNames = arrayOf(ctx, old?.get(N('Names')));
  if (old && old.has(N('Kids'))) throw refuse('The document already has a nested identifier tree; Paperwright does not rewrite those.');
  if (oldNames) {
    const l = items(oldNames);
    for (let i = 0; i + 1 < l.length; i += 2) {
      const k = resolve(ctx, l[i]);
      if (k && 'decodeText' in k && l[i + 1] instanceof PDFRef) entries.push([(k as PDFHexString).decodeText(), l[i + 1] as PDFRef]);
    }
  }
  for (const [h, name] of idOfCell) if (!entries.some((e) => e[0] === name)) entries.push([name, h.node.ref as PDFRef]);
  entries.sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0));
  tree.root.set(N('IDTree'), ctx.obj({ Names: entries.flatMap(([k, v]) => [PDFHexString.fromText(k), v]) }));
  return [`Linked ${associated} cell${associated === 1 ? '' : 's'} to their header cells (${headers.length} header cell${headers.length === 1 ? '' : 's'} identified).`];
}

// ---------------------------------------------------------------------------------------------------------------------
function setLanguage(doc: PDFDocument, id: string, language: string): string[] {
  const tree = readStructTree(doc);
  if (!tree) throw refuse('The document has no tags.');
  const node = tree.all.find((n) => n.ref && refKey(n.ref) === id);
  if (!node) throw bad('that tag is no longer in the document');
  const lang = language.trim();
  if (lang === '') {
    node.dict.delete(N('Lang'));
    return ['Removed the language of this tag; it follows the document language again.'];
  }
  if (!LANG.test(lang)) throw bad('The language is not a valid language tag (for example en, en-US, fr, ar, zh-Hans).');
  node.dict.set(N('Lang'), PDFHexString.fromText(lang));
  return [`Language of this ${node.role || 'tag'} set to ${lang}.`];
}

// ---------------------------------------------------------------------------------------------------------------------
function markDecorative(doc: PDFDocument, id: string): string[] {
  const ctx = doc.context;
  const tree = readStructTree(doc);
  if (!tree) throw refuse('The document has no tags.');
  if (tree.truncated || tree.malformed.length > 0) throw refuse('The tag tree is damaged or too large to change safely.');
  const node = tree.all.find((n) => n.ref && refKey(n.ref) === id);
  if (!node || !node.ref || !node.parent) throw bad('Choose a picture tag.');
  if (node.standard !== 'Figure' && node.standard !== 'Formula') throw refuse('Only pictures (Figure) can be marked as decoration.');
  if (node.kids.some((k) => k.kind !== 'mcid')) throw refuse('This tag holds other tags or annotations; it is not a plain picture.');
  const mcids = node.kids.filter((k): k is Extract<RawNode['kids'][number], { kind: 'mcid' }> => k.kind === 'mcid');
  if (mcids.length === 0) throw refuse('This tag holds no content.');
  if (mcids.some((k) => k.stream)) throw refuse('The picture is drawn inside a reusable page part (form object); Paperwright does not change those.');
  const pages = currentPages(ctx, doc.catalog);
  const pageIdx = new Map(pages.map((p, i) => [refKey(p.ref), i]));
  const byPage = new Map<number, Set<number>>();
  for (const k of mcids) {
    const pi = k.page ? pageIdx.get(refKey(k.page)) : undefined;
    if (pi === undefined) throw refuse('The picture points at a page that is not in the document.');
    (byPage.get(pi) ?? byPage.set(pi, new Set()).get(pi) as Set<number>).add(k.mcid);
  }
  for (const [pi, set] of byPage) {
    const page = (pages[pi] as { node: PDFDict }).node;
    const streams = pageContentStreams(ctx, page);
    const changed = new Map<number, Uint8Array>();
    const found = new Set<number>();
    streams.forEach((s, si) => {
      const edits: Array<{ s: number; e: number; text: string }> = [];
      for (const op of parseContent(s.bytes)) {
        if (op.op !== 'BDC' || op.args[1]?.t !== 'dict') continue;
        const d = op.args[1];
        for (let i = 0; i + 1 < d.items.length; i += 2) {
          const key = d.items[i];
          const val = d.items[i + 1];
          if (key?.t === 'name' && key.v === 'MCID' && val?.t === 'num' && set.has(val.v)) {
            edits.push({ s: op.s, e: op.e, text: '/Artifact BMC' });
            found.add(val.v);
          }
        }
      }
      if (edits.length > 0) changed.set(si, replaceRanges(s.bytes, edits));
    });
    if (found.size !== set.size) throw refuse('The picture\'s content could not be found on its page; nothing was changed.');
    writeContentStreams(ctx, page, streams, changed);
  }
  // take the tag out of its parent
  const parent = node.parent.dict;
  const kids = resolve(ctx, parent.get(N('K')));
  const list = kids instanceof PDFArray ? items(kids) : kids ? [parent.get(N('K')) as PDFObject] : [];
  const keep = list.filter((k) => !(k instanceof PDFRef && refKey(k) === id));
  if (keep.length === list.length) throw refuse('The tag could not be found in its parent; nothing was changed.');
  if (keep.length === 0) {
    // an empty parent would be a tag with no content; only allowed to disappear when it is a plain leaf container
    parent.delete(N('K'));
  } else parent.set(N('K'), ctx.obj(keep));
  rebuildParentTree(doc);
  return ['The picture is now marked as decoration (artifact) and screen readers skip it.'];
}

void standardRole;
