/**
 * Keyboard shortcuts: which key combination runs which command. The defaults are here; what the reader changes is kept in the
 * preferences as command → combination (an empty text: no shortcut). A combination is written as people read it: `Ctrl+Shift+S`.
 */

/** Shortcuts that work from the start. The first one is shown; the others also work until the reader changes the command. */
export const DEFAULT_SHORTCUTS: Readonly<Record<string, readonly string[]>> = {
  open: ['Ctrl+O'],
  save: ['Ctrl+S'],
  'save-as': ['Ctrl+Shift+S'],
  print: ['Ctrl+P'],
  close: ['Ctrl+W'],
  find: ['Ctrl+F'],
  undo: ['Ctrl+Z'],
  redo: ['Ctrl+Y', 'Ctrl+Shift+Z'],
  'zoom-in': ['Ctrl++', 'Ctrl+='],
  'zoom-out': ['Ctrl+-'],
  shortcuts: ['F1'],
};

export type ShortcutChoices = Readonly<Record<string, string>>;

export const MAX_SHORTCUTS = 200;
const COMMAND_ID = /^[a-z][a-z0-9-]{0,40}$/;
const NAMED_KEYS = ['Delete', 'Insert', 'Home', 'End', 'PageUp', 'PageDown', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Backspace', 'Enter', 'Space'];
const COMBO = new RegExp(`^(Ctrl\\+)?(Alt\\+)?(Shift\\+)?(F[1-9]|F1[0-2]|[A-Z0-9]|[!-/:-@\\[-\`{-~]|${NAMED_KEYS.join('|')})$`);
/** Combinations that belong to text editing or to the system: taking them would break something people rely on. */
const RESERVED = new Set(['Ctrl+C', 'Ctrl+X', 'Ctrl+V', 'Ctrl+A', 'Ctrl+B', 'Ctrl+I', 'Ctrl+U', 'Ctrl+Shift+V', 'Alt+F4', 'Ctrl+Alt+D', 'Ctrl+Alt+Delete', 'Ctrl+Backspace', 'Ctrl+Delete', 'Ctrl+ArrowLeft', 'Ctrl+ArrowRight', 'Ctrl+Shift+ArrowLeft', 'Ctrl+Shift+ArrowRight', 'Ctrl+Home', 'Ctrl+End', 'Alt+Space']);

export interface KeyLike {
  key: string;
  code?: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

/** The combination a key press stands for, or null for a modifier alone and for keys that cannot be used. */
export function comboOf(event: KeyLike): string | null {
  // a digit is meant by its key, whatever sign the keyboard prints with Shift
  const digit = /^Digit([0-9])$/.exec(event.code ?? '')?.[1];
  let key = event.key === ' ' ? 'Space' : event.key;
  if (digit !== undefined && (event.ctrlKey || event.metaKey || event.altKey)) key = digit;
  else if (/^[a-z]$/.test(key)) key = key.toUpperCase();
  else if (event.altKey && /^Key([A-Z])$/.test(event.code ?? '')) key = (event.code as string).slice(3);
  // Shift is part of typing a sign such as "+", not of the shortcut
  const shift = event.shiftKey && !/^[^A-Za-z0-9]$/.test(key);
  const combo = `${event.ctrlKey || event.metaKey ? 'Ctrl+' : ''}${event.altKey ? 'Alt+' : ''}${shift ? 'Shift+' : ''}${key}`;
  return COMBO.test(combo) ? combo : null;
}

/** Why a combination cannot be given to a command, or null when it can. */
export function comboProblem(combo: string): string | null {
  if (!COMBO.test(combo)) return 'This key cannot be used.';
  if (!/^(Ctrl\+|Alt\+)|^(Shift\+)?F\d/.test(combo)) return 'Use Ctrl, Alt or a function key, so that typing text stays possible.';
  if (RESERVED.has(combo)) return `${combo} is needed for editing text or by the system.`;
  return null;
}

/** Keeps only valid entries; for commands sharing a combination the first one wins. */
export function sanitizeShortcuts(input: unknown, fallback: ShortcutChoices): Record<string, string> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return { ...fallback };
  const out: Record<string, string> = {};
  const used = new Set<string>();
  for (const [id, combo] of Object.entries(input).slice(0, MAX_SHORTCUTS)) {
    if (!COMMAND_ID.test(id) || typeof combo !== 'string') continue;
    if (combo !== '' && (comboProblem(combo) !== null || used.has(combo))) continue;
    if (combo !== '') used.add(combo);
    out[id] = combo;
  }
  return out;
}

/** The combinations that run a command now. A default taken by another command's own choice does not count. */
export function shortcutsOf(id: string, choices: ShortcutChoices): string[] {
  const own = choices[id];
  if (own !== undefined) return own === '' ? [] : [own];
  const taken = new Set(Object.values(choices));
  return (DEFAULT_SHORTCUTS[id] ?? []).filter((c) => !taken.has(c));
}

/** The command a combination runs, or null. */
export function commandFor(combo: string, choices: ShortcutChoices): string | null {
  for (const [id, own] of Object.entries(choices)) if (own === combo) return id;
  for (const id of Object.keys(DEFAULT_SHORTCUTS)) if (shortcutsOf(id, choices).includes(combo)) return id;
  return null;
}

/** The choices after giving `combo` to `id` ('' takes the shortcut away). Whatever had the combination before loses it. */
export function assignShortcut(id: string, combo: string, choices: ShortcutChoices): Record<string, string> {
  const next: Record<string, string> = { ...choices };
  const holder = combo === '' ? null : commandFor(combo, choices);
  if (holder !== null && holder !== id) next[holder] = '';
  if (DEFAULT_SHORTCUTS[id]?.[0] === combo) delete next[id];
  else next[id] = combo;
  return next;
}
