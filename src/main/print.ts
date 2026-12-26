/**
 * Printing: opens the system's print dialog for the window that asked. The renderer has already laid out the sheets (they are the
 * only thing in the window that shows on paper), so this side only passes on the paper size, number of copies and colour choice.
 */

import { makeError } from '../shared/errors';
import { IPC_CHANNELS, validatePrintArgs, type PrintRequest, type PrintResult } from '../shared/ipc';
import type { IpcHandler } from './ipc-handlers';
import { isTrustedSender } from './security';

/** The part of Electron's `WebContentsPrintOptions` that is used. */
export interface SystemPrintOptions {
  silent: boolean;
  printBackground: boolean;
  color: boolean;
  copies: number;
  collate: boolean;
  landscape: boolean;
  margins: { marginType: 'none' };
  pageSize: { width: number; height: number };
}

/** The part of Electron's `WebContents` that is used. */
export interface PrintableContents {
  print(options: SystemPrintOptions, callback: (success: boolean, failureReason: string) => void): void;
}

const MICRONS_PER_POINT = 25400 / 72;

export function printOptions(request: PrintRequest): SystemPrintOptions {
  const { width, height } = request;
  return {
    silent: false,
    printBackground: true,
    color: !request.grey,
    copies: request.copies,
    collate: true,
    landscape: width > height,
    margins: { marginType: 'none' },
    // the paper itself is described upright; `landscape` turns it
    pageSize: { width: Math.round(Math.min(width, height) * MICRONS_PER_POINT), height: Math.round(Math.max(width, height) * MICRONS_PER_POINT) },
  };
}

/** What Chromium answers when the person closes the system dialog without printing. */
const CANCELLED = /cancel/i;

export function printContents(contents: PrintableContents, request: PrintRequest): Promise<PrintResult> {
  return new Promise((resolve) => {
    contents.print(printOptions(request), (success, reason) => {
      if (success) resolve({ ok: true });
      else if (CANCELLED.test(reason)) resolve({ ok: false, canceled: true, message: 'Printing was cancelled.' });
      else resolve({ ok: false, canceled: false, message: `The document could not be printed${reason ? ` (${reason})` : ''}. Check that a printer is set up on this computer.` });
    });
  });
}

const isPrintable = (value: unknown): value is PrintableContents => typeof value === 'object' && value !== null && typeof (value as { print?: unknown }).print === 'function';

export function createPrintHandlers(): Record<typeof IPC_CHANNELS.print, IpcHandler> {
  return {
    [IPC_CHANNELS.print]: async (event, ...args): Promise<PrintResult> => {
      if (!isTrustedSender(event.senderFrame?.url)) throw makeError('invalid-request');
      if (!validatePrintArgs(args) || !isPrintable(event.sender)) throw makeError('invalid-request');
      return printContents(event.sender, args[0]);
    },
  };
}
