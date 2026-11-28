/**
 * Worker-side helper: wires a set of named task handlers to the worker's
 * parent port using the protocol in ./protocol.
 */

import { parentPort } from 'node:worker_threads';
import type { TaskHandlers, TaskRequest, TaskResponse } from './protocol';

export function registerTaskHandlers(handlers: TaskHandlers): void {
  const port = parentPort;
  if (!port) throw new Error('registerTaskHandlers must run inside a worker thread');

  port.on('message', (request: TaskRequest) => {
    const send = (response: TaskResponse): void => port.postMessage(response);
    const handler = handlers[request.type];
    if (!handler) {
      send({
        id: request.id,
        kind: 'error',
        name: 'UnknownTask',
        message: `No handler registered for task type "${request.type}"`,
      });
      return;
    }
    Promise.resolve()
      .then(() =>
        handler(request.payload, {
          progress: (value) => send({ id: request.id, kind: 'progress', value }),
        }),
      )
      .then(
        (value) => send({ id: request.id, kind: 'result', value }),
        (error: unknown) => {
          const e = (typeof error === 'object' && error !== null ? error : {}) as {
            name?: unknown;
            message?: unknown;
            code?: unknown;
          };
          send({
            id: request.id,
            kind: 'error',
            name: typeof e.name === 'string' ? e.name : 'Error',
            message: typeof e.message === 'string' ? e.message : String(error),
            code: typeof e.code === 'string' ? e.code : undefined,
          });
        },
      );
  });
}
