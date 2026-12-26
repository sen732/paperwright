/**
 * PDFs that Windows asks Paperwright to open: a double-click in Explorer or "Open with" starts the program with the file's path as an
 * argument, and when Paperwright is already running that start is handed to the running one. The paths wait here until the
 * page asks for them. Free of any Electron import so it can be unit-tested.
 */

import path from 'node:path';

/** At most this many files wait at once; a selection of hundreds in Explorer must not flood the window. */
export const MAX_LAUNCH_FILES = 50;

/**
 * The PDF paths among the arguments of a start. Only arguments that name a .pdf count: the program itself, the application entry and
 * switches (Chromium adds its own) are ignored. A relative path is taken from the folder the start came from.
 */
export function pdfPathsFromArguments(args: readonly string[], workingDirectory: string, pathApi: Pick<typeof path, 'resolve' | 'extname'> = path): string[] {
  const found: string[] = [];
  for (const arg of args) {
    if (arg.length === 0 || arg.startsWith('-') || arg.includes('\u0000')) continue;
    if (pathApi.extname(arg).toLowerCase() !== '.pdf') continue;
    const full = pathApi.resolve(workingDirectory, arg);
    if (!found.includes(full)) found.push(full);
  }
  return found;
}

export class LaunchFiles {
  private waiting: string[] = [];

  /** Returns whether anything was added. */
  add(paths: readonly string[]): boolean {
    const before = this.waiting.length;
    for (const p of paths) if (this.waiting.length < MAX_LAUNCH_FILES && !this.waiting.includes(p)) this.waiting.push(p);
    return this.waiting.length > before;
  }

  /** Hands over the waiting paths; each is handed over once. */
  take(): string[] {
    const paths = this.waiting;
    this.waiting = [];
    return paths;
  }
}
