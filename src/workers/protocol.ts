/** Message protocol between the task runner (parent) and worker threads. */

export interface TaskRequest {
  id: number;
  type: string;
  payload: unknown;
}

export type TaskResponse =
  | { id: number; kind: 'result'; value: unknown }
  | { id: number; kind: 'progress'; value: unknown }
  | { id: number; kind: 'error'; name: string; message: string; code?: string };

export interface TaskContext {
  /** Reports intermediate progress to the caller. */
  progress(value: unknown): void;
}

export type TaskHandler = (payload: any, context: TaskContext) => Promise<unknown> | unknown;

export type TaskHandlers = Record<string, TaskHandler>;
