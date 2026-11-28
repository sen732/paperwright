/**
 * PDF engine: opens documents with pdf.js and exposes a small, typed session
 * API. The pdf.js module is injected, so the same engine runs in the browser
 * renderer (standard build) and in Node (legacy build) for tests and workers.
 */

import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import { assertPdfBytes } from '../../shared/pdf-bytes';
import { classifyPdfError, makeError } from '../../shared/errors';
import { parsePdfDate } from '../../shared/pdf-date';
import { type PdfBox, type Size } from '../../shared/geometry';

type GetDocument = typeof import('pdfjs-dist').getDocument;

/** The only part of pdf.js the engine needs; satisfied by both pdf.js builds. */
export interface PdfJsLib {
  getDocument: GetDocument;
}

export interface PdfAssetUrls {
  /** Each URL must end with "/" (a URL in the browser, a directory path in Node). */
  cMapUrl?: string;
  standardFontDataUrl?: string;
  wasmUrl?: string;
  iccUrl?: string;
}

export interface PdfEngineOptions {
  pdfjs: PdfJsLib;
  assets?: PdfAssetUrls;
}

export interface OpenOptions {
  password?: string;
}

export interface PdfDocumentInfo {
  title: string | null;
  author: string | null;
  subject: string | null;
  keywords: string | null;
  creator: string | null;
  producer: string | null;
  /** ISO-8601, or null if absent or unparseable. */
  creationDate: string | null;
  modificationDate: string | null;
  pdfVersion: string | null;
  pageCount: number;
  fileSizeBytes: number;
  linearized: boolean;
  hasAcroForm: boolean;
  hasXfa: boolean;
  encrypted: boolean;
  /** Size of page 1 in PDF points as displayed (honours the page's own /Rotate). */
  firstPageSize: Size;
}

export interface PageGeometry {
  pageNumber: number;
  /** Size in PDF points as displayed (after the page's own /Rotate). */
  size: Size;
  /** The page's own /Rotate entry, normalized to 0/90/180/270. */
  rotate: number;
  /** The visible box [x0, y0, x1, y1] in user space (CropBox intersected with MediaBox). */
  view: PdfBox;
}

let nextSessionId = 1;

export class PdfEngine {
  private readonly pdfjs: PdfJsLib;
  private readonly assets: PdfAssetUrls;

  constructor(options: PdfEngineOptions) {
    this.pdfjs = options.pdfjs;
    this.assets = options.assets ?? {};
  }

  /**
   * Opens a PDF from bytes. The input is copied, because pdf.js transfers (and
   * detaches) the buffer it is given and the caller may want to retry.
   */
  async open(data: Uint8Array, options: OpenOptions = {}): Promise<PdfDocumentSession> {
    assertPdfBytes(data);
    const copy = data.slice();
    const loadingTask = this.pdfjs.getDocument({
      data: copy,
      password: options.password,
      cMapUrl: this.assets.cMapUrl,
      cMapPacked: true,
      standardFontDataUrl: this.assets.standardFontDataUrl,
      wasmUrl: this.assets.wasmUrl,
      iccUrl: this.assets.iccUrl,
      // Security: never render XFA content (it can embed scripts). pdf.js 6 has
      // no eval-based font path, so the old `isEvalSupported` option is gone.
      enableXfa: false,
      verbosity: 0,
    });
    try {
      const doc = await loadingTask.promise;
      return new PdfDocumentSession(`doc-${nextSessionId++}`, doc, data.length, () =>
        loadingTask.destroy(),
      );
    } catch (error) {
      await loadingTask.destroy().catch(() => undefined);
      throw classifyPdfError(error);
    }
  }
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function toBox(view: number[]): PdfBox {
  return [view[0] ?? 0, view[1] ?? 0, view[2] ?? 0, view[3] ?? 0];
}

export class PdfDocumentSession {
  readonly id: string;
  readonly numPages: number;
  private destroyed = false;
  private readonly doc: PDFDocumentProxy;
  private readonly fileSize: number;
  private readonly release: () => Promise<void>;
  private readonly disposers = new Set<() => void>();

  constructor(id: string, doc: PDFDocumentProxy, fileSize: number, release: () => Promise<void>) {
    this.id = id;
    this.doc = doc;
    this.numPages = doc.numPages;
    this.fileSize = fileSize;
    this.release = release;
  }

  get isDestroyed(): boolean {
    return this.destroyed;
  }

  private assertAlive(): void {
    if (this.destroyed) throw makeError('document-destroyed');
  }

  private assertPage(pageNumber: number): void {
    if (!Number.isInteger(pageNumber) || pageNumber < 1 || pageNumber > this.numPages) {
      throw makeError('invalid-page');
    }
  }

  /** Registers cleanup (such as cancelling a render) to run when the session is destroyed. */
  onDestroy(disposer: () => void): () => void {
    this.disposers.add(disposer);
    return () => this.disposers.delete(disposer);
  }

  async getPage(pageNumber: number): Promise<PDFPageProxy> {
    this.assertAlive();
    this.assertPage(pageNumber);
    try {
      const page = await this.doc.getPage(pageNumber);
      this.assertAlive();
      return page;
    } catch (error) {
      throw classifyPdfError(error);
    }
  }

  async getPageGeometry(pageNumber: number): Promise<PageGeometry> {
    const page = await this.getPage(pageNumber);
    const viewport = page.getViewport({ scale: 1 });
    return {
      pageNumber,
      size: { width: viewport.width, height: viewport.height },
      rotate: ((page.rotate % 360) + 360) % 360,
      view: toBox(page.view),
    };
  }

  /** Loads every page's geometry with bounded concurrency. */
  async getAllPageGeometries(concurrency = 8): Promise<PageGeometry[]> {
    this.assertAlive();
    const results: PageGeometry[] = new Array<PageGeometry>(this.numPages);
    let next = 1;
    const worker = async (): Promise<void> => {
      while (next <= this.numPages) {
        const pageNumber = next++;
        results[pageNumber - 1] = await this.getPageGeometry(pageNumber);
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, this.numPages) }, worker));
    return results;
  }

  /** Plain text of a page, in content-stream order, with line breaks where pdf.js reports them. */
  async getText(pageNumber: number): Promise<string> {
    const page = await this.getPage(pageNumber);
    try {
      const content = await page.getTextContent();
      let text = '';
      for (const item of content.items) {
        if ('str' in item) {
          text += item.str;
          if (item.hasEOL) text += '\n';
        }
      }
      return text;
    } catch (error) {
      throw classifyPdfError(error);
    }
  }

  async getInfo(): Promise<PdfDocumentInfo> {
    this.assertAlive();
    try {
      const meta = await this.doc.getMetadata();
      const info = (meta.info ?? {}) as Record<string, unknown>;
      const first = await this.getPageGeometry(1);
      return {
        title: asString(info.Title),
        author: asString(info.Author),
        subject: asString(info.Subject),
        keywords: asString(info.Keywords),
        creator: asString(info.Creator),
        producer: asString(info.Producer),
        creationDate: parsePdfDate(asString(info.CreationDate)),
        modificationDate: parsePdfDate(asString(info.ModDate)),
        pdfVersion: asString(info.PDFFormatVersion),
        pageCount: this.numPages,
        fileSizeBytes: this.fileSize,
        linearized: info.IsLinearized === true,
        hasAcroForm: info.IsAcroFormPresent === true,
        hasXfa: info.IsXFAPresent === true,
        encrypted: typeof info.EncryptFilterName === 'string',
        firstPageSize: first.size,
      };
    } catch (error) {
      throw classifyPdfError(error);
    }
  }

  /** The underlying pdf.js document, for engine-internal modules only. */
  get proxy(): PDFDocumentProxy {
    this.assertAlive();
    return this.doc;
  }

  /** Releases the document and worker resources. Idempotent. */
  async destroy(): Promise<void> {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const disposer of this.disposers) {
      try {
        disposer();
      } catch {
        // A failing disposer must not prevent the rest of the cleanup.
      }
    }
    this.disposers.clear();
    await this.release().catch(() => undefined);
  }
}
