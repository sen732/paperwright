import { detectOrientation, engineStatus, recognizePicture } from './tesseract';
import type { OcrPort } from '../ipc-handlers';

const resourcesPath = (): string | undefined => (process as unknown as { resourcesPath?: string }).resourcesPath;

/** The real engine: a local Tesseract executable (see tesseract.ts). */
export function defaultOcrPort(): OcrPort {
  const where = { resourcesPath: resourcesPath() };
  return {
    status: () => engineStatus(where),
    recognize: (png, o) => recognizePicture(png, { ...where, languages: o.languages, psm: o.psm, dpi: o.dpi, signal: o.signal }),
    orientation: (png, signal) => detectOrientation(png, { ...where, signal }).then((r) => (r ? { rotate: r.rotate, confidence: r.confidence } : null)),
  };
}
