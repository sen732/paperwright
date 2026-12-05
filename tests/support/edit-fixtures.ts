/**
 * Feature-rich PDF fixtures for the page-editing tests. Every document is a
 * genuine PDF generated with pdf-lib's public and low-level API: page N says
 * "Page N", and optional features (links, bookmarks, named destinations, form
 * fields, page labels, tags, inherited attributes) all refer to pages in
 * checkable ways, so a test can tell whether a feature still points at the
 * right page after an edit.
 */

import { execFileSync } from 'node:child_process';
import { requireTool, resolveTool } from './tools';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFRef,
  PDFString,
  StandardFonts,
  rgb,
} from 'pdf-lib';

const N = (s: string): PDFName => PDFName.of(s);

export interface FeatureOptions {
  pages: number;
  /** Prefix of the page text, so two documents can be told apart after a merge. */
  label?: string;
  /** Link annotations: "next page" (/Dest), "previous page" (GoTo action), "named" (string destination). */
  links?: boolean;
  /** Two-level bookmarks: odd pages are chapters, even pages are sections of the previous chapter. */
  outlines?: boolean;
  /** Names "dest-N" (legacy /Dests) and "nd-N" (name tree) for each page N. */
  namedDests?: boolean;
  /** One text field per page, named "<label>field-N", with value "value N". */
  forms?: boolean;
  /** Pages 1-2 lower-case roman, 3.. decimal restarting at 1, from page 6 prefix "App-". */
  labels?: boolean;
  /** A minimal logical structure tree. */
  tagged?: boolean;
  /** Put MediaBox, Rotate and Resources on the page-tree root only (inherited). */
  inherited?: boolean;
  /** Initial /Rotate for every page (ignored when `inherited`). */
  rotate?: 0 | 90 | 180 | 270;
}

export function pageText(label: string, n: number): string {
  return `${label}Page ${n}`;
}

export async function makeFeatureDoc(options: FeatureOptions): Promise<Uint8Array> {
  const { pages: count } = options;
  const label = options.label ?? '';
  const doc = await PDFDocument.create({ updateMetadata: false });
  doc.setTitle(`${label}Feature fixture`);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const ctx = doc.context;
  const pages = Array.from({ length: count }, (_, i) => {
    const page = doc.addPage([612, 792]);
    page.drawText(pageText(label, i + 1), { x: 72, y: 700, size: 28, font, color: rgb(0, 0, 0) });
    page.drawRectangle({ x: 0, y: 742, width: 50, height: 50, color: rgb(0, 1, 0) }); // marker, unrotated top-left
    return page;
  });

  if (options.inherited) {
    const root = doc.catalog.Pages();
    root.set(N('MediaBox'), ctx.obj([0, 0, 612, 792]));
    root.set(N('Rotate'), PDFNumber.of(90));
    for (const page of pages) {
      const leaf = page.node;
      const resources = leaf.get(N('Resources'));
      if (resources) root.set(N('Resources'), resources);
      leaf.delete(N('MediaBox'));
      leaf.delete(N('Resources'));
    }
  } else if (options.rotate) {
    for (const page of pages) page.node.set(N('Rotate'), PDFNumber.of(options.rotate));
  }

  const dest = (index: number, name = 'Fit'): PDFArray => ctx.obj([(pages[index] as { ref: PDFRef }).ref, N(name)]) as PDFArray;

  if (options.links) {
    pages.forEach((page, i) => {
      const annots: PDFRef[] = [];
      const link = (rect: number[], extra: Record<string, unknown>): void => {
        const dict = ctx.obj({ Type: 'Annot', Subtype: 'Link', Rect: rect, Border: [0, 0, 0], ...extra });
        annots.push(ctx.register(dict));
      };
      link([72, 600, 200, 620], { Dest: dest((i + 1) % count) });
      const action = ctx.obj({ S: 'GoTo', D: dest((i + count - 1) % count) });
      link([72, 560, 200, 580], { A: action });
      link([72, 520, 200, 540], { Dest: PDFString.of(`target-${((i + 1) % count) + 1}`) });
      page.node.set(N('Annots'), ctx.obj(annots));
    });
  }

  if (options.namedDests || options.links) {
    const legacy = PDFDict.withContext(ctx);
    const nameTreeKids: PDFRef[] = [];
    const leafA = PDFDict.withContext(ctx);
    const leafB = PDFDict.withContext(ctx);
    const namesA = PDFArray.withContext(ctx);
    const namesB = PDFArray.withContext(ctx);
    const keys: string[] = [];
    pages.forEach((_, i) => {
      legacy.set(N(`dest-${i + 1}`), dest(i));
      const key = `nd-${String(i + 1).padStart(3, '0')}`;
      keys.push(key);
      const target = i < Math.ceil(count / 2) ? namesA : namesB;
      target.push(PDFString.of(key));
      target.push(dest(i, 'XYZ'));
      // Link targets referenced by name ("target-N") live in the name tree too.
    });
    pages.forEach((_, i) => {
      const key = `target-${i + 1}`;
      namesB.push(PDFString.of(key));
      namesB.push(dest(i));
    });
    const half = Math.ceil(count / 2);
    leafA.set(N('Names'), namesA);
    leafA.set(N('Limits'), ctx.obj([PDFString.of(keys[0] as string), PDFString.of(keys[half - 1] as string)]));
    // Name-tree leaves must be sorted: "nd-…" keys sort before "target-…" keys.
    const sortedB = sortPairs(ctx, namesB);
    leafB.set(N('Names'), sortedB.array);
    leafB.set(N('Limits'), ctx.obj([PDFString.of(sortedB.first), PDFString.of(sortedB.last)]));
    nameTreeKids.push(ctx.register(leafA), ctx.register(leafB));
    const tree = ctx.obj({ Kids: nameTreeKids });
    if (options.namedDests) doc.catalog.set(N('Dests'), ctx.register(legacy));
    doc.catalog.set(N('Names'), ctx.obj({ Dests: ctx.register(tree) }));
  }

  if (options.outlines) {
    const items: Array<{ ref: PDFRef; dict: PDFDict; page: number; children: number[] }> = [];
    const rootRef = ctx.nextRef();
    pages.forEach((_, i) => {
      const dict = PDFDict.withContext(ctx);
      dict.set(N('Title'), PDFHexString.fromText(`${label}Bookmark ${i + 1}`));
      dict.set(N('Dest'), dest(i));
      items.push({ ref: ctx.register(dict), dict, page: i, children: [] });
    });
    const chapters: number[] = [];
    items.forEach((it, i) => {
      if (i % 2 === 0) chapters.push(i);
      else (items[i - 1] as { children: number[] }).children.push(i);
    });
    const link = (indexes: number[], parent: PDFRef): void => {
      indexes.forEach((idx, k) => {
        const it = items[idx] as { ref: PDFRef; dict: PDFDict };
        it.dict.set(N('Parent'), parent);
        if (k > 0) it.dict.set(N('Prev'), (items[indexes[k - 1] as number] as { ref: PDFRef }).ref);
        if (k < indexes.length - 1) it.dict.set(N('Next'), (items[indexes[k + 1] as number] as { ref: PDFRef }).ref);
      });
    };
    link(chapters, rootRef);
    for (const ch of chapters) {
      const it = items[ch] as { ref: PDFRef; dict: PDFDict; children: number[] };
      if (it.children.length > 0) {
        link(it.children, it.ref);
        it.dict.set(N('First'), (items[it.children[0] as number] as { ref: PDFRef }).ref);
        it.dict.set(N('Last'), (items[it.children[it.children.length - 1] as number] as { ref: PDFRef }).ref);
        it.dict.set(N('Count'), PDFNumber.of(it.children.length));
      }
    }
    const root = ctx.obj({ Type: 'Outlines', Count: chapters.length + chapters.reduce((s, c) => s + (items[c] as { children: number[] }).children.length, 0) });
    (root as PDFDict).set(N('First'), (items[chapters[0] as number] as { ref: PDFRef }).ref);
    (root as PDFDict).set(N('Last'), (items[chapters[chapters.length - 1] as number] as { ref: PDFRef }).ref);
    ctx.assign(rootRef, root);
    doc.catalog.set(N('Outlines'), rootRef);
  }

  if (options.forms) {
    const form = doc.getForm();
    pages.forEach((page, i) => {
      const field = form.createTextField(`${label}field-${i + 1}`);
      field.setText(`value ${i + 1}`);
      field.addToPage(page, { x: 72, y: 400, width: 200, height: 24, font } as never);
    });
    form.updateFieldAppearances(font);
  }

  if (options.labels) {
    const nums = ctx.obj([
      0, ctx.obj({ S: 'r' }),
      2, ctx.obj({ S: 'D' }),
      5, ctx.obj({ S: 'D', P: PDFHexString.fromText('App-') }),
    ]);
    doc.catalog.set(N('PageLabels'), ctx.obj({ Nums: nums }));
  }

  if (options.tagged) {
    const struct = ctx.obj({ Type: 'StructTreeRoot', K: [] });
    doc.catalog.set(N('StructTreeRoot'), ctx.register(struct));
    doc.catalog.set(N('MarkInfo'), ctx.obj({ Marked: true }));
  }

  return doc.save({ useObjectStreams: true, addDefaultPage: false });
}

function sortPairs(ctx: PDFDocument['context'], names: PDFArray): { array: PDFArray; first: string; last: string } {
  const pairs: Array<{ key: string; value: unknown }> = [];
  for (let i = 0; i + 1 < names.size(); i += 2) {
    pairs.push({ key: (names.get(i) as PDFString).decodeText(), value: names.get(i + 1) });
  }
  pairs.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const out = PDFArray.withContext(ctx);
  for (const p of pairs) {
    out.push(PDFString.of(p.key));
    out.push(p.value as never);
  }
  return { array: out, first: (pairs[0] as { key: string }).key, last: (pairs[pairs.length - 1] as { key: string }).key };
}

/** A document that carries a signature dictionary with a /ByteRange (contents are not cryptographically valid). */
export async function makeSignedLookingDoc(): Promise<Uint8Array> {
  const doc = await PDFDocument.create({ updateMetadata: false });
  doc.addPage([300, 300]);
  doc.addPage([300, 300]);
  const ctx = doc.context;
  const sig = ctx.obj({
    Type: 'Sig',
    Filter: 'Adobe.PPKLite',
    SubFilter: 'adbe.pkcs7.detached',
    ByteRange: [0, 10, 20, 30],
    Contents: PDFHexString.of('00'.repeat(32)),
  });
  const field = ctx.obj({ FT: 'Sig', T: PDFString.of('Signature1'), V: ctx.register(sig), Subtype: 'Widget', Rect: [0, 0, 0, 0] });
  const acro = ctx.obj({ Fields: [ctx.register(field)], SigFlags: 3 });
  doc.catalog.set(N('AcroForm'), ctx.register(acro));
  return doc.save({ useObjectStreams: false });
}

/** True when qpdf is installed. Tests must not use this to skip silently: use requireTool / skipIfToolMissingAndAllowed. */
export function haveQpdf(): boolean {
  return resolveTool('qpdf') !== null;
}

/** Encrypts with qpdf (a test-only tool, see THIRD-PARTY.md). */
export function encryptWithQpdf(bytes: Uint8Array): Uint8Array {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-enc-'));
  try {
    const input = path.join(dir, 'in.pdf');
    const output = path.join(dir, 'out.pdf');
    fs.writeFileSync(input, bytes);
    execFileSync(requireTool('qpdf'), ['--encrypt', 'user', 'owner', '256', '--', input, output], { stdio: 'ignore' });
    return new Uint8Array(fs.readFileSync(output));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Linearizes with qpdf. */
export function linearizeWithQpdf(bytes: Uint8Array): Uint8Array {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-lin-'));
  try {
    const input = path.join(dir, 'in.pdf');
    const output = path.join(dir, 'out.pdf');
    fs.writeFileSync(input, bytes);
    execFileSync(requireTool('qpdf'), ['--linearize', input, output], { stdio: 'ignore' });
    return new Uint8Array(fs.readFileSync(output));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Runs `qpdf --check`; returns its exit code (0 = clean, 2 = errors, 3 = warnings only) and output. */
export function qpdfCheck(bytes: Uint8Array): { status: number; output: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-chk-'));
  try {
    const file = path.join(dir, 'x.pdf');
    fs.writeFileSync(file, bytes);
    try {
      const output = execFileSync(requireTool('qpdf'), ['--check', file], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      return { status: 0, output };
    } catch (error) {
      const e = error as { status?: number; stdout?: string; stderr?: string };
      return { status: e.status ?? 1, output: `${e.stdout ?? ''}${e.stderr ?? ''}` };
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Page count according to poppler's pdfinfo (a second, unrelated implementation). */
export function popplerPageCount(bytes: Uint8Array): number {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-info-'));
  try {
    const file = path.join(dir, 'x.pdf');
    fs.writeFileSync(file, bytes);
    const out = execFileSync(requireTool('pdfinfo'), [file], { encoding: 'utf8', windowsHide: true });
    const m = /^Pages:\s+(\d+)/m.exec(out);
    return m ? Number(m[1]) : -1;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
