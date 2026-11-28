/**
 * Background worker: inspects PDFs off the main thread. Real work (opens the
 * file with the Node PDF engine), used as the first concrete worker task.
 */

import { createNodePdfEngine } from '../engine/node/node-engine';
import { registerTaskHandlers } from './worker-entry';

const engine = createNodePdfEngine();

registerTaskHandlers({
  /** Returns document info for the given PDF bytes. */
  inspect: async (payload: { data: Uint8Array; password?: string }) => {
    const session = await engine.open(payload.data, { password: payload.password });
    try {
      return await session.getInfo();
    } finally {
      await session.destroy();
    }
  },

  /** Extracts the text of every page, reporting progress after each page. */
  extractText: async (payload: { data: Uint8Array }, context) => {
    const session = await engine.open(payload.data);
    try {
      const pages: string[] = [];
      for (let page = 1; page <= session.numPages; page++) {
        pages.push(await session.getText(page));
        context.progress({ page, total: session.numPages });
      }
      return pages;
    } finally {
      await session.destroy();
    }
  },
});
