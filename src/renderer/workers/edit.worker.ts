/**
 * The editing worker: runs one engine task at a time off the interface thread. It holds no state between tasks, so a
 * crashed or terminated worker loses nothing but the task it was running.
 */

import { runEditTask } from '../../engine/edit/edit-runner';
import { transferablesOf, type WorkerRequest, type WorkerResponse } from '../../engine/edit/worker-protocol';
import { PaperwrightError } from '../../shared/errors';

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null;
  postMessage(message: WorkerResponse, transfer?: Transferable[]): void;
};

scope.onmessage = (event) => {
  const { id, task } = event.data;
  const post = (response: WorkerResponse, transfer?: ArrayBuffer[]): void => scope.postMessage(response, transfer);
  runEditTask(task, (progress) => post({ id, kind: 'progress', progress })).then(
    (value) => post({ id, kind: 'result', value }, transferablesOf(value)),
    (error: unknown) => {
      if (error instanceof PaperwrightError) {
        post({ id, kind: 'error', code: error.code, userMessage: error.userMessage, message: error.message });
      } else {
        post({ id, kind: 'error', code: 'unknown', userMessage: '', message: error instanceof Error ? error.message : String(error) });
      }
    },
  );
};
