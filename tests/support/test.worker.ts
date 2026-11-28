/** Worker used only by tests, with handlers that exercise failure modes. */

import { registerTaskHandlers } from '../../src/workers/worker-entry';

registerTaskHandlers({
  echo: (payload: unknown) => payload,
  sleep: async (payload: { ms: number }) => {
    await new Promise((resolve) => setTimeout(resolve, payload.ms));
    return 'slept';
  },
  /** Blocks the worker thread forever, so only termination can stop it. */
  spin: () => {
    for (;;) {
      // busy loop
    }
  },
  /** Ends the worker thread abruptly. */
  crash: () => {
    process.exit(3);
  },
  fail: () => {
    throw Object.assign(new Error('handler failed on purpose'), { code: 'invalid-pdf' });
  },
  progressive: async (payload: { steps: number }, context) => {
    for (let i = 1; i <= payload.steps; i++) context.progress(i);
    return 'done';
  },
  threadId: async () => (await import('node:worker_threads')).threadId,
});
