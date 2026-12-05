/**
 * Wire format of the native Windows replace helper (pw-replace.exe), contract
 * version 1: see spikes/phase-2.0/native-helper/CONTRACT.md. Pure functions,
 * testable on any platform.
 */

export type ReplaceState =
  | 'replaced'
  | 'replaced-metadata-partial'
  | 'not-replaced-original-intact'
  | 'original-at-backup-new-at-temp'
  | 'unknown-reread-required'
  | 'rejected'
  | 'internal';

const STATES: readonly ReplaceState[] = [
  'replaced',
  'replaced-metadata-partial',
  'not-replaced-original-intact',
  'original-at-backup-new-at-temp',
  'unknown-reread-required',
  'rejected',
  'internal',
];

export interface ReplaceResponse {
  state: ReplaceState;
  win32: number;
  stage: string;
  reason?: string;
  meta?: string;
  exitCode?: number;
}

const MAX_FIELD = 100000;

function field(value: string): Buffer {
  const body = Buffer.from(value, 'utf8');
  if (body.length > MAX_FIELD) throw new RangeError('path too long');
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length);
  return Buffer.concat([head, body]);
}

/** Builds a "replace target with replacement" request. Backups are never requested by Paperwright. */
export function buildReplaceRequest(target: string, replacement: string, backup = ''): Buffer {
  const head = Buffer.alloc(8);
  head.write('PWRQ', 0, 'ascii');
  head.writeUInt16LE(1, 4);
  head.writeUInt16LE(1, 6);
  return Buffer.concat([head, field(target), field(replacement), field(backup)]);
}

/** Parses the helper's single response line. Returns null for anything that is not a well-formed "PW1" line. */
export function parseReplaceResponse(line: string): ReplaceResponse | null {
  const text = line.replace(/\r?\n$/, '');
  if (!text.startsWith('PW1 ') || /[\r\n]/.test(text)) return null;
  const kv = new Map<string, string>();
  for (const part of text.slice(4).split(' ')) {
    const eq = part.indexOf('=');
    if (eq <= 0) return null;
    kv.set(part.slice(0, eq), part.slice(eq + 1));
  }
  const state = kv.get('state') as ReplaceState | undefined;
  if (!state || !STATES.includes(state)) return null;
  const win32 = Number(kv.get('win32'));
  if (!Number.isInteger(win32)) return null;
  return {
    state,
    win32,
    stage: kv.get('stage') ?? '',
    reason: kv.get('reason'),
    meta: kv.get('meta'),
  };
}

const EXIT_FOR_STATE: Record<ReplaceState, number> = {
  replaced: 0,
  'replaced-metadata-partial': 10,
  'not-replaced-original-intact': 20,
  'original-at-backup-new-at-temp': 30,
  'unknown-reread-required': 40,
  rejected: 50,
  internal: 60,
};

/** The helper's exit code must agree with the state it printed; any disagreement is treated as unknown. */
export function exitCodeMatches(response: ReplaceResponse, exitCode: number | null): boolean {
  return exitCode === EXIT_FOR_STATE[response.state];
}
