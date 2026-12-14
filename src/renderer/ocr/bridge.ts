import type { PaperwrightApi } from '../../shared/ipc';
import type { OcrApi } from './run-ocr';

/** The recognition calls the application makes, over the preload bridge. */
export function ocrBridge(api: PaperwrightApi): OcrApi {
  return {
    recognize: (png, o, id) => api.ocrRecognize({ id, png, languages: o.languages, psm: o.psm, dpi: o.dpi, orientation: false }),
    orientation: async (png, id) => {
      const r = await api.ocrRecognize({ id, png, languages: ['eng'], psm: 3, dpi: 300, orientation: true });
      return r.ok && r.rotate !== null ? { rotate: r.rotate, confidence: r.rotateConfidence } : null;
    },
    cancel: (id) => api.ocrCancel(id),
  };
}
