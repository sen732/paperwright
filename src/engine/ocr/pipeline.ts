/**
 * Recognizing one page picture end to end: orientation, preprocessing, recognition, placing the words on the page, and judging
 * whether the result is text worth adding. The parts that depend on where the code runs (turning the picture into a file the
 * engine reads, running the engine) are passed in, so the same code runs in the application and in tests.
 */

import { DEFAULT_PREPROCESS, preprocess, type GrayImage, type PreprocessOptions } from './image';
import { assessPage, parseTsv, placeWords, type OcrWord, type PageAssessment } from './recognize';

export interface PageOcrOptions {
  languages: string[];
  psm: number;
  /** Resolution of the picture that is given. */
  dpi: number;
  /** Words below this confidence (0–100) are not written. */
  minWordConfidence: number;
  /** A page whose words average below this is not given any text. */
  minPageConfidence: number;
  detectOrientation: boolean;
  /** When the orientation cannot be told and the result is poor, try the page turned the other ways and keep the best. */
  tryTurns: boolean;
  preprocess: Partial<Omit<PreprocessOptions, 'quarterTurns' | 'dpi'>>;
}

export const DEFAULT_PAGE_OCR: PageOcrOptions = {
  languages: ['eng'],
  psm: 3,
  dpi: 300,
  minWordConfidence: 40,
  minPageConfidence: 55,
  detectOrientation: true,
  tryTurns: true,
  preprocess: {},
};

export interface PageOcrDeps {
  encodePng(image: GrayImage): Promise<Uint8Array>;
  recognize(png: Uint8Array, o: { languages: string[]; psm: number; dpi: number }): Promise<string>;
  orientation?(png: Uint8Array): Promise<{ rotate: number; confidence: number } | null>;
}

export interface PageOcrResult {
  words: OcrWord[];
  assessment: PageAssessment;
  steps: string[];
  skewDegrees: number;
  /** Clockwise quarter turns applied before recognition (the page was found to be turned). */
  quarterTurns: number;
  dropped: number;
}

export async function ocrPageImage(gray: GrayImage, pagePoints: { width: number; height: number }, o: PageOcrOptions, deps: PageOcrDeps, signal?: AbortSignal): Promise<PageOcrResult> {
  const check = (): void => {
    if (signal?.aborted) throw new Error('Recognition was cancelled.');
  };
  const sx = pagePoints.width / gray.width;
  const sy = pagePoints.height / gray.height;
  const run = async (turns: number): Promise<PageOcrResult> => {
    check();
    const pre = preprocess(gray, { ...DEFAULT_PREPROCESS, ...o.preprocess, quarterTurns: turns, dpi: o.dpi });
    if (pre.blank) return { words: [], assessment: assessPage([], 0, true, o.minPageConfidence), steps: pre.steps, skewDegrees: pre.skewDegrees, quarterTurns: turns, dropped: 0 };
    const png = await deps.encodePng(pre.image);
    check();
    const tsv = await deps.recognize(png, { languages: o.languages, psm: o.psm, dpi: o.dpi });
    const raw = parseTsv(tsv);
    const placed = placeWords(raw, { toOriginal: pre.toOriginal, sx, sy, minConf: o.minWordConfidence });
    return { words: placed.words, assessment: assessPage(placed.words, raw.length, false, o.minPageConfidence), steps: pre.steps, skewDegrees: pre.skewDegrees, quarterTurns: turns, dropped: placed.dropped };
  };

  let turns = 0;
  let oriented = false;
  if (o.detectOrientation && deps.orientation) {
    check();
    const probe = preprocess(gray, { ...DEFAULT_PREPROCESS, deskew: false, clearEdges: true, ...o.preprocess, quarterTurns: 0, dpi: o.dpi } as PreprocessOptions);
    if (!probe.blank) {
      const found = await deps.orientation(await deps.encodePng(probe.image)).catch(() => null);
      if (found && found.confidence >= 1.5) {
        turns = Math.round(found.rotate / 90) % 4;
        oriented = true;
      }
    }
  }
  let best = await run(turns);
  if (best.assessment.quality === 'unreliable' && o.tryTurns && !oriented) {
    // orientation could not be told: the page may be turned; keep whichever way reads best
    for (const t of [1, 3, 2]) {
      const r = await run(t);
      const score = (x: PageOcrResult): number => (x.assessment.quality === 'text' ? x.assessment.meanConfidence * Math.sqrt(x.words.length) : 0);
      if (score(r) > score(best)) best = r;
    }
  }
  return best;
}
