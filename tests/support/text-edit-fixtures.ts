/**
 * Hand-built PDFs for text-editing tests: the content stream and the font objects are written explicitly, so each test
 * says exactly what it is editing. No generator is involved between the test and the bytes.
 */

import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFRef, PDFString } from 'pdf-lib';

export const latin1 = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0));

export interface BuiltFont {
  /** Name used in the content stream (`/F1`). */
  name: string;
  /** Builds the font dictionary (and anything it points at) in the document. */
  build(doc: PDFDocument): PDFRef | PDFDict;
}

const N = PDFName.of;

export const helvetica = (name = 'F1'): BuiltFont => ({
  name,
  build: (doc) => doc.context.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica', Encoding: 'WinAnsiEncoding' }) as PDFDict,
});

/** No /Encoding: the font's own (Standard) encoding. */
export const timesPlain = (name = 'F1'): BuiltFont => ({
  name,
  build: (doc) => doc.context.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Times-Roman' }) as PDFDict,
});

export const withEncoding = (name: string, encoding: string, subtype = 'Type1', base = 'Helvetica'): BuiltFont => ({
  name,
  build: (doc) => doc.context.obj({ Type: 'Font', Subtype: subtype, BaseFont: base, Encoding: encoding }) as PDFDict,
});

/** Helvetica with code 200 drawn as the glyph "Euro" and code 201 as "uni0416" (Ж). */
export const withDifferences = (name = 'F1'): BuiltFont => ({
  name,
  build: (doc) =>
    doc.context.obj({
      Type: 'Font',
      Subtype: 'Type1',
      BaseFont: 'Helvetica',
      Encoding: { Type: 'Encoding', BaseEncoding: 'WinAnsiEncoding', Differences: [200, 'Euro', 'uni0416'] },
    }) as PDFDict,
});

export const type3 = (name = 'F1'): BuiltFont => ({
  name,
  build: (doc) => doc.context.obj({ Type: 'Font', Subtype: 'Type3', FontBBox: [0, 0, 1, 1], FontMatrix: [1, 0, 0, 1, 0, 0], CharProcs: {}, Encodings: {}, FirstChar: 0, LastChar: 0, Widths: [0] }) as PDFDict,
});

/**
 * An embedded, subset Type 0 font (Identity-H). `map` is code -> text, the ToUnicode map; every code has `width`.
 * The font program itself is a placeholder: the editor never reads it, and these files are not rendered.
 */
export function type0Subset(map: Record<number, string>, opts: { name?: string; base?: string; width?: number; widths?: Record<number, number>; toUnicode?: boolean } = {}): BuiltFont {
  return {
    name: opts.name ?? 'F1',
    build: (doc) => {
      const ctx = doc.context;
      const hex = (s: string): string => [...s].map((c) => c.charCodeAt(0).toString(16).padStart(4, '0')).join('');
      const entries = Object.entries(map).map(([code, text]) => `<${Number(code).toString(16).padStart(4, '0')}> <${hex(text)}>`);
      const cmap = `/CIDInit /ProcSet findresource begin 12 dict begin begincmap\n1 begincodespacerange <0000> <FFFF> endcodespacerange\n${entries.length} beginbfchar\n${entries.join('\n')}\nendbfchar\nendcmap end end`;
      const file = ctx.register(ctx.flateStream(latin1('placeholder font program')));
      const descriptor = ctx.register(ctx.obj({ Type: 'FontDescriptor', FontName: opts.base ?? 'ABCDEF+Sample', Flags: 4, FontBBox: [0, -200, 1000, 800], ItalicAngle: 0, Ascent: 800, Descent: -200, CapHeight: 700, StemV: 80, FontFile2: file }));
      const w: Array<number | number[]> = [];
      for (const [code, width] of Object.entries(opts.widths ?? {})) w.push(Number(code), [width]);
      const cid = ctx.register(
        ctx.obj({ Type: 'Font', Subtype: 'CIDFontType2', BaseFont: opts.base ?? 'ABCDEF+Sample', CIDSystemInfo: { Registry: PDFString.of('Adobe'), Ordering: PDFString.of('Identity'), Supplement: 0 }, FontDescriptor: descriptor, DW: opts.width ?? 600, W: w, CIDToGIDMap: 'Identity' }),
      );
      const dict: Record<string, unknown> = { Type: 'Font', Subtype: 'Type0', BaseFont: opts.base ?? 'ABCDEF+Sample', Encoding: 'Identity-H', DescendantFonts: [cid] };
      if (opts.toUnicode !== false) dict.ToUnicode = ctx.register(ctx.flateStream(latin1(cmap)));
      return ctx.obj(dict as never) as unknown as PDFDict;
    },
  };
}

/** An embedded subset simple (TrueType) font with WinAnsi encoding: only `present` codes have a width. */
export function simpleSubset(present: Record<number, number>, name = 'F1', base = 'ABCDEF+Arial'): BuiltFont {
  return {
    name,
    build: (doc) => {
      const ctx = doc.context;
      const file = ctx.register(ctx.flateStream(latin1('placeholder font program')));
      const descriptor = ctx.register(ctx.obj({ Type: 'FontDescriptor', FontName: base, Flags: 32, FontBBox: [0, -200, 1000, 800], ItalicAngle: 0, Ascent: 900, Descent: -200, CapHeight: 700, StemV: 80, FontFile2: file }));
      const widths = Array.from({ length: 224 }, (_, i) => present[i + 32] ?? 0);
      return ctx.obj({ Type: 'Font', Subtype: 'TrueType', BaseFont: base, Encoding: 'WinAnsiEncoding', FirstChar: 32, LastChar: 255, Widths: widths, FontDescriptor: descriptor }) as PDFDict;
    },
  };
}

export interface PageSpec {
  /** Content stream text (one stream) or several streams. */
  content: string | string[];
  fonts: BuiltFont[];
  rotate?: 0 | 90 | 180 | 270;
  size?: [number, number];
  /** Extra page resources, written as-is. */
  xobjects?: Record<string, (doc: PDFDocument) => PDFRef>;
}

export async function buildPdf(pages: PageSpec[]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const ctx = doc.context;
  for (const spec of pages) {
    const page = doc.addPage(spec.size ?? [612, 792]);
    if (spec.rotate) page.node.set(N('Rotate'), PDFNumber.of(spec.rotate));
    const fonts = ctx.obj({}) as PDFDict;
    for (const font of spec.fonts) {
      const built = font.build(doc);
      fonts.set(N(font.name), built instanceof PDFDict ? ctx.register(built) : built);
    }
    const resources = ctx.obj({ Font: fonts }) as PDFDict;
    if (spec.xobjects) {
      const xo = ctx.obj({}) as PDFDict;
      for (const [k, make] of Object.entries(spec.xobjects)) xo.set(N(k), make(doc));
      resources.set(N('XObject'), xo);
    }
    page.node.set(N('Resources'), resources);
    const streams = (Array.isArray(spec.content) ? spec.content : [spec.content]).map((c) => ctx.register(ctx.flateStream(latin1(c))));
    page.node.set(N('Contents'), streams.length === 1 ? (streams[0] as PDFRef) : (ctx.obj(streams) as PDFArray));
  }
  return doc.save({ useObjectStreams: false });
}

export { PDFHexString };
