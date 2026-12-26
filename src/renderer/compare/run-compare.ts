/**
 * The parts of comparison that need a browser: drawing pages (to compare their pictures and to show them), and putting pictures into
 * the report. Everything that reads the PDFs' content is in the engine (`src/engine/compare`).
 */

import { compareExtracts } from '../../engine/compare/compare';
import { extractDocument } from '../../engine/compare/extract';
import { pairByNumber } from '../../engine/compare/match';
import { reportHtml, reportJson, reportPdf, type ReportVisual } from '../../engine/compare/report';
import { type CompareOptions, type CompareResult, type DocumentExtract } from '../../engine/compare/types';
import { composeOverlay, diffPixels, signatureOf, type Pixels, type VisualResult } from '../../engine/compare/visual';
import type { PdfDocumentSession, PdfEngine } from '../../engine/pdf/engine';
import { summarize } from '../../engine/compare/compare';

const MAX_PIXELS = 12_000_000;
export const COMPARE_DPI = 110;

export interface PageDrawing {
  pixels: Pixels;
  dpi: number;
  /** Size of the page in points as shown. */
  widthPt: number;
  heightPt: number;
}

export interface PairDrawing {
  a: PageDrawing | null;
  b: PageDrawing | null;
  visual: VisualResult | null;
  overlay: Pixels | null;
  dpi: number;
}

async function pixelsToPng(p: Pixels): Promise<Uint8Array> {
  const canvas = document.createElement('canvas');
  canvas.width = p.width;
  canvas.height = p.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('A picture could not be made.');
  ctx.putImageData(new ImageData(new Uint8ClampedArray(p.data), p.width, p.height), 0, 0);
  const blob: Blob | null = await new Promise((r) => canvas.toBlob(r, 'image/png'));
  canvas.width = 0;
  if (!blob) throw new Error('A picture could not be made.');
  return new Uint8Array(await blob.arrayBuffer());
}

class Renderer {
  private constructor(private readonly session: PdfDocumentSession) {}
  static async open(engine: PdfEngine, bytes: Uint8Array): Promise<Renderer> {
    return new Renderer(await engine.open(bytes));
  }
  get pageCount(): number {
    return this.session.numPages;
  }
  async size(pageIndex: number): Promise<{ width: number; height: number }> {
    const page = await this.session.getPage(pageIndex + 1);
    const v = page.getViewport({ scale: 1 });
    return { width: v.width, height: v.height };
  }
  async draw(pageIndex: number, dpi: number): Promise<PageDrawing> {
    const page = await this.session.getPage(pageIndex + 1);
    const natural = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: dpi / 72 });
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.floor(viewport.width));
    canvas.height = Math.max(1, Math.floor(viewport.height));
    await page.render({ canvas, viewport, background: 'rgb(255, 255, 255)', annotationMode: 1 }).promise;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('A page could not be drawn.');
    const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
    canvas.width = 0;
    return { pixels: { data: image.data, width: image.width, height: image.height }, dpi, widthPt: natural.width, heightPt: natural.height };
  }
  close(): void {
    void this.session.destroy();
  }
}

export interface StartInput {
  engine: PdfEngine;
  bytesA: Uint8Array;
  bytesB: Uint8Array;
  nameA: string;
  nameB: string;
  options: CompareOptions;
  /** Why the words and structure of A / B may not be read (permissions), or null. */
  blockedA: string | null;
  blockedB: string | null;
  signal: AbortSignal;
  onProgress(text: string, done: number, total: number): void;
}

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

export class CompareSession {
  private cache = new Map<number, Promise<PairDrawing>>();
  private constructor(
    readonly result: CompareResult,
    /** False when a document's permissions kept its words and structure out of the comparison: only the pictures of the pages are compared. */
    readonly structural: boolean,
    readonly blockedReason: string | null,
    readonly nameA: string,
    readonly nameB: string,
    private readonly ra: Renderer,
    private readonly rb: Renderer,
  ) {}

  static async start(input: StartInput): Promise<CompareSession> {
    const { signal } = input;
    const cancelled = (): Error => new Error('The comparison was cancelled.');
    const ra = await Renderer.open(input.engine, input.bytesA);
    const rb = await Renderer.open(input.engine, input.bytesB);
    try {
      const blocked = input.blockedA ?? input.blockedB;
      let result: CompareResult;
      if (blocked === null) {
        input.onProgress('Reading the first document', 0, 1);
        const A: DocumentExtract = await extractDocument(input.bytesA, async (d, t) => {
          if (signal.aborted) throw cancelled();
          input.onProgress('Reading the first document', d, t);
          await tick();
        });
        const B: DocumentExtract = await extractDocument(input.bytesB, async (d, t) => {
          if (signal.aborted) throw cancelled();
          input.onProgress('Reading the second document', d, t);
          await tick();
        });
        // pages with nothing to read are paired by how they look
        const signaturesA = new Map<number, Uint8Array>();
        const signaturesB = new Map<number, Uint8Array>();
        const blank = (e: DocumentExtract): number[] => e.pages.filter((p) => p.words.length === 0).map((p) => p.index);
        const need = [...blank(A).map((i) => ['a', i] as const), ...blank(B).map((i) => ['b', i] as const)];
        let k = 0;
        for (const [side, i] of need.slice(0, 600)) {
          if (signal.aborted) throw cancelled();
          input.onProgress('Looking at pages without text', k++, Math.min(600, need.length));
          const d = await (side === 'a' ? ra : rb).draw(i, 24);
          (side === 'a' ? signaturesA : signaturesB).set(i, signatureOf(d.pixels));
          if (k % 5 === 0) await tick();
        }
        input.onProgress('Comparing', 1, 1);
        await tick();
        result = compareExtracts(A, B, { ...input.options, signaturesA, signaturesB });
        return new CompareSession(result, true, null, input.nameA, input.nameB, ra, rb);
      }
      // Words and structure are off limits: pair pages by number and compare pictures only.
      const pairs = pairByNumber(
        Array.from({ length: ra.pageCount }, (_, i) => ({ index: i, width: 0, height: 0, rotation: 0, words: [], pictures: [], shapes: [], textKind: 'none' as const, notes: [] })),
        Array.from({ length: rb.pageCount }, (_, i) => ({ index: i, width: 0, height: 0, rotation: 0, words: [], pictures: [], shapes: [], textKind: 'none' as const, notes: [] })),
      );
      for (const p of pairs) p.identical = false;
      const empty = compareExtractsOptions(input.options);
      result = { pairs, changes: [], extras: [], summary: summarize(pairs, [], pairs.filter((p) => p.a !== null).length, pairs.filter((p) => p.b !== null).length), warnings: [blocked], options: empty };
      return new CompareSession(result, false, blocked, input.nameA, input.nameB, ra, rb);
    } catch (error) {
      ra.close();
      rb.close();
      throw error;
    }
  }

  /** The two pages of a pair drawn at the same resolution, and where their pictures differ. */
  drawPair(index: number, dpi = COMPARE_DPI): Promise<PairDrawing> {
    let p = this.cache.get(index);
    if (!p) {
      p = this.drawPairNow(index, dpi);
      this.cache.set(index, p);
      if (this.cache.size > 24) this.cache.delete(this.cache.keys().next().value as number);
    }
    return p;
  }

  private async drawPairNow(index: number, dpi: number): Promise<PairDrawing> {
    const pair = this.result.pairs[index];
    if (!pair) throw new Error('That page does not exist.');
    const sizes: Array<{ width: number; height: number }> = [];
    if (pair.a !== null) sizes.push(await this.ra.size(pair.a));
    if (pair.b !== null) sizes.push(await this.rb.size(pair.b));
    let use = dpi;
    for (const s of sizes) {
      const pixels = ((s.width * use) / 72) * ((s.height * use) / 72);
      if (pixels > MAX_PIXELS) use = Math.max(36, Math.floor(use * Math.sqrt(MAX_PIXELS / pixels)));
    }
    const a = pair.a !== null ? await this.ra.draw(pair.a, use) : null;
    const b = pair.b !== null ? await this.rb.draw(pair.b, use) : null;
    if (!a || !b) return { a, b, visual: null, overlay: null, dpi: use };
    const visual = diffPixels(a.pixels, b.pixels);
    return { a, b, visual, overlay: composeOverlay(a.pixels, b.pixels, visual), dpi: use };
  }

  /** The report, in the chosen format. Pages with differences are drawn into it (up to `limit` of them). */
  async report(format: 'pdf' | 'html' | 'json', signal: AbortSignal, onProgress: (done: number, total: number) => void, limit = 40): Promise<{ bytes: Uint8Array; extension: string; notes: string[] }> {
    if (!this.structural) throw new Error(this.blockedReason ?? 'This comparison cannot be saved as a report.');
    const when = new Date().toLocaleString();
    const visuals = new Map<number, ReportVisual>();
    const notes: string[] = [];
    let visualNote: string | undefined;
    if (format !== 'json') {
      const want = this.result.pairs.map((p, i) => ({ p, i })).filter(({ p }) => p.changes.length > 0 || p.kind === 'added' || p.kind === 'removed');
      const use = want.slice(0, limit);
      if (want.length > limit) {
        visualNote = `Pictures of the pages are included for the first ${limit} of ${want.length} pages with differences; the list of differences is complete.`;
        notes.push(visualNote);
      }
      let n = 0;
      for (const { i } of use) {
        if (signal.aborted) throw new Error('The report was cancelled.');
        onProgress(n++, use.length);
        const d = await this.drawPairNow(i, 90);
        const v: ReportVisual = { regions: d.visual?.regions ?? [], changedPixels: d.visual?.changedPixels ?? 0, ratio: d.visual?.ratio ?? 0 };
        if (d.a) v.a = await pixelsToPng(d.a.pixels);
        if (d.b) v.b = await pixelsToPng(d.b.pixels);
        if (d.overlay) v.overlay = await pixelsToPng(d.overlay);
        if (d.a && d.b) {
          v.width = d.a.pixels.width;
          v.height = d.a.pixels.height;
        }
        visuals.set(i, v);
      }
      onProgress(use.length, use.length);
    }
    const input = { result: this.result, nameA: this.nameA, nameB: this.nameB, when, visuals, ...(visualNote ? { visualNote } : {}) };
    if (format === 'json') return { bytes: new TextEncoder().encode(reportJson(input)), extension: 'json', notes };
    if (format === 'html') return { bytes: new TextEncoder().encode(reportHtml(input)), extension: 'html', notes };
    const r = await reportPdf(input);
    if (r.replacedCharacters > 0) notes.push(`${r.replacedCharacters} characters outside the Latin alphabets are shown as "?" in the PDF report. The HTML report has them all.`);
    return { bytes: r.bytes, extension: 'pdf', notes };
  }

  dispose(): void {
    this.ra.close();
    this.rb.close();
    this.cache.clear();
  }
}

function compareExtractsOptions(o: CompareOptions): CompareResult['options'] {
  return { ignoreCase: o.ignoreCase ?? false, ignorePunctuation: o.ignorePunctuation ?? false, formatting: o.formatting ?? true, graphics: o.graphics ?? true, extras: o.extras ?? true, pairing: o.pairing ?? 'auto', positionTolerance: o.positionTolerance ?? 1.5, sizeTolerance: o.sizeTolerance ?? 0.3, pairThreshold: o.pairThreshold ?? 0.5 };
}
