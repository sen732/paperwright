/**
 * Runs the native replace helper: one request on stdin, one line on stdout,
 * hard timeout, no shell. The process launcher is injected for tests.
 */

import { spawn } from 'node:child_process';
import { buildReplaceRequest, exitCodeMatches, parseReplaceResponse, type ReplaceResponse } from './replace-protocol';

export interface HelperRun {
  stdout: string;
  exitCode: number | null;
  timedOut: boolean;
  spawnError?: string;
}

export type HelperLauncher = (request: Buffer, timeoutMs: number) => Promise<HelperRun>;

/** Launches `command` with no arguments. */
export function createProcessLauncher(command: string, args: readonly string[] = []): HelperLauncher {
  return (request, timeoutMs) =>
    new Promise<HelperRun>((resolve) => {
      let stdout = '';
      let settled = false;
      let timedOut = false;
      const finish = (run: HelperRun): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(run);
      };
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(command, [...args], { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
      } catch (error) {
        resolve({ stdout: '', exitCode: null, timedOut: false, spawnError: String(error) });
        return;
      }
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill();
        finish({ stdout, exitCode: null, timedOut: true });
      }, timeoutMs);
      child.on('error', (error) => finish({ stdout, exitCode: null, timedOut, spawnError: String(error) }));
      child.stdout?.on('data', (chunk: Buffer) => {
        if (stdout.length < 4096) stdout += chunk.toString('latin1');
      });
      child.stdin?.on('error', () => undefined);
      child.on('close', (code) => finish({ stdout, exitCode: code, timedOut }));
      child.stdin?.end(request);
    });
}

export type ReplaceOutcome =
  | { kind: 'response'; response: ReplaceResponse }
  | { kind: 'unusable'; detail: string };

/** One replace request. Anything that is not a clean, self-consistent response is "unusable", which callers must treat as unknown. */
export async function runReplace(
  launcher: HelperLauncher,
  target: string,
  replacement: string,
  timeoutMs = 30000,
  backup = '',
): Promise<ReplaceOutcome> {
  const run = await launcher(buildReplaceRequest(target, replacement, backup), timeoutMs);
  if (run.spawnError) return { kind: 'unusable', detail: 'the helper could not be started' };
  if (run.timedOut) return { kind: 'unusable', detail: 'the helper did not answer in time' };
  const response = parseReplaceResponse(run.stdout);
  if (!response) return { kind: 'unusable', detail: 'the helper gave an unreadable answer' };
  if (!exitCodeMatches(response, run.exitCode)) return { kind: 'unusable', detail: 'the helper exit code disagreed with its answer' };
  return { kind: 'response', response };
}
