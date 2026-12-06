/** Messages between the interface thread and the editing worker. Everything here survives structured cloning. */

import type { PaperwrightErrorCode } from '../../shared/errors';
import type { EditProgress } from './types';
import type { EditTask } from './edit-runner';

export interface WorkerRequest {
  id: number;
  task: EditTask;
}

export type WorkerResponse =
  | { id: number; kind: 'progress'; progress: EditProgress }
  | { id: number; kind: 'result'; value: unknown }
  | { id: number; kind: 'error'; code: PaperwrightErrorCode | 'unknown'; userMessage: string; message: string };

/** Every ArrayBuffer inside a result that can be handed over instead of copied. */
export function transferablesOf(value: unknown): ArrayBuffer[] {
  const out = new Set<ArrayBuffer>();
  const visit = (v: unknown, depth: number): void => {
    if (depth > 4 || v === null || typeof v !== 'object') return;
    if (v instanceof Uint8Array) {
      // Only a view that owns its whole buffer can be transferred without taking bytes that belong to someone else.
      if (v.byteOffset === 0 && v.byteLength === v.buffer.byteLength && v.buffer instanceof ArrayBuffer) out.add(v.buffer);
      return;
    }
    if (Array.isArray(v)) {
      for (const item of v) visit(item, depth + 1);
      return;
    }
    for (const item of Object.values(v)) visit(item, depth + 1);
  };
  visit(value, 0);
  return [...out];
}
