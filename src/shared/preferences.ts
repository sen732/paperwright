/**
 * The reader's preferences: one plain, validated record. The same rules run in the main process (which stores them) and
 * in the window (which shows them), so a value that was edited by hand in the file or damaged on disk can never put the
 * interface into a broken state: anything out of range or of the wrong type falls back to its default.
 */

import { sanitizeShortcuts } from './shortcuts';

export const THEMES = ['system', 'light', 'dark'] as const;
export type ThemeChoice = (typeof THEMES)[number];

export const CONTRAST = ['system', 'on', 'off'] as const;
export type ContrastChoice = (typeof CONTRAST)[number];

export const AUTOSAVE_CHOICES = [0, 5, 10, 30, 60, 120, 300] as const;

export const SCALE_MIN = 0.75;
export const SCALE_MAX = 2;
export const PANEL_MIN = 120;
export const PANEL_MAX = 640;

/** A batch workflow the reader saved under a name: which workflow, and the numbering form's values when it is Bates numbering. */
export interface SavedWorkflow {
  name: string;
  /** `bates` or the id of a simple workflow. An id this version does not know is kept but cannot be run. */
  workflow: string;
  prefix: string;
  suffix: string;
  digits: string;
  start: string;
  mode: 'continuous' | 'restart';
  from: string;
  to: string;
  /** The steps, for a workflow of several (`steps`) or one that needs words. */
  steps?: SavedStep[];
}

export interface SavedStep {
  kind: string;
  text: string;
  replacement: string;
  matchCase: boolean;
  wholeWord: boolean;
}

export const MAX_STEPS = 20;

export const MAX_SAVED_WORKFLOWS = 30;

export interface Preferences {
  theme: ThemeChoice;
  /** Higher contrast colours and stronger outlines. `system` follows the operating system's setting. */
  highContrast: ContrastChoice;
  /** `#rrggbb`, or empty for the theme's own accent. */
  accent: string;
  /** Interface size (not the document's zoom). 1 is normal. */
  uiScale: number;
  /** Width of the side panel while it shows page thumbnails, in interface pixels. */
  thumbsWidth: number;
  /** Width of the side panel while it shows bookmarks, comments or search. */
  sidebarWidth: number;
  /** The side panel is hidden. */
  sidebarHidden: boolean;
  /** Seconds between automatic recovery copies of unsaved work; 0 turns the recovery copies off. */
  autosaveSeconds: number;
  /** Open the documents that were open when Paperwright was closed. */
  restoreSession: boolean;
  /** Keep the previous file as `<name>.bak` when saving. */
  keepBackup: boolean;
  /** Name attached to comments. */
  author: string;
  /** Batch workflows saved by name. */
  workflows: SavedWorkflow[];
  /** Keyboard shortcuts the reader changed: command → combination, empty for none (see `shortcuts.ts`). */
  shortcuts: Record<string, string>;
  /** The panel with all tools is shown at the right of the page. */
  toolsPanel: boolean;
}

export const DEFAULT_PREFERENCES: Readonly<Preferences> = {
  theme: 'system',
  highContrast: 'system',
  accent: '',
  uiScale: 1,
  thumbsWidth: 156,
  sidebarWidth: 300,
  sidebarHidden: false,
  autosaveSeconds: 30,
  restoreSession: false,
  keepBackup: false,
  author: 'Reviewer',
  workflows: [],
  shortcuts: {},
  toolsPanel: false,
};

const HEX = /^#[0-9a-fA-F]{6}$/;

function clamp(n: unknown, min: number, max: number, fallback: number): number {
  return typeof n === 'number' && Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

function sanitizeWorkflows(input: unknown, fallback: SavedWorkflow[]): SavedWorkflow[] {
  if (!Array.isArray(input)) return fallback;
  const text = (v: unknown, max: number): string => (typeof v === 'string' ? v.replace(/[\u0000-\u001f]/g, '').slice(0, max) : '');
  const out: SavedWorkflow[] = [];
  const seen = new Set<string>();
  for (const item of input) {
    if (out.length >= MAX_SAVED_WORKFLOWS) break;
    if (typeof item !== 'object' || item === null) continue;
    const o = item as Record<string, unknown>;
    const name = text(o.name, 60).trim();
    const workflow = typeof o.workflow === 'string' && /^[a-z][a-z0-9-]{0,40}$/.test(o.workflow) ? o.workflow : '';
    if (name === '' || workflow === '' || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    const steps = Array.isArray(o.steps)
      ? o.steps
          .filter((s): s is Record<string, unknown> => typeof s === 'object' && s !== null && typeof (s as { kind?: unknown }).kind === 'string' && /^[a-z][a-z0-9-]{0,40}$/.test((s as { kind: string }).kind))
          .slice(0, MAX_STEPS)
          .map((s) => ({ kind: s.kind as string, text: typeof s.text === 'string' ? s.text.replace(/[\u0000-\u0009\u000b-\u001f]/g, '').slice(0, 10_000) : '', replacement: text(s.replacement, 2000), matchCase: s.matchCase === true, wholeWord: s.wholeWord === true }))
      : [];
    out.push({ ...(steps.length > 0 ? { steps } : {}), name, workflow, prefix: text(o.prefix, 40), suffix: text(o.suffix, 40), digits: text(o.digits, 3), start: text(o.start, 12), mode: o.mode === 'restart' ? 'restart' : 'continuous', from: text(o.from, 9), to: text(o.to, 9) });
  }
  return out;
}

/** Takes anything (a parsed file, a request from the window) and returns a complete, valid record. Unknown keys are dropped. */
export function sanitizePreferences(input: unknown, base: Readonly<Preferences> = DEFAULT_PREFERENCES): Preferences {
  const o = typeof input === 'object' && input !== null && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
  const pick = <T extends string>(v: unknown, allowed: readonly T[], fallback: T): T => (typeof v === 'string' && (allowed as readonly string[]).includes(v) ? (v as T) : fallback);
  const bool = (v: unknown, fallback: boolean): boolean => (typeof v === 'boolean' ? v : fallback);
  const author = typeof o.author === 'string' ? o.author.replace(/[\u0000-\u001f]/g, '').trim().slice(0, 80) : '';
  return {
    theme: pick(o.theme, THEMES, base.theme),
    highContrast: pick(o.highContrast, CONTRAST, base.highContrast),
    accent: typeof o.accent === 'string' && (o.accent === '' || HEX.test(o.accent)) ? o.accent.toLowerCase() : base.accent,
    uiScale: Math.round(clamp(o.uiScale, SCALE_MIN, SCALE_MAX, base.uiScale) * 100) / 100,
    thumbsWidth: Math.round(clamp(o.thumbsWidth, PANEL_MIN, PANEL_MAX, base.thumbsWidth)),
    sidebarWidth: Math.round(clamp(o.sidebarWidth, PANEL_MIN, PANEL_MAX, base.sidebarWidth)),
    sidebarHidden: bool(o.sidebarHidden, base.sidebarHidden),
    autosaveSeconds: typeof o.autosaveSeconds === 'number' && (AUTOSAVE_CHOICES as readonly number[]).includes(o.autosaveSeconds) ? o.autosaveSeconds : base.autosaveSeconds,
    restoreSession: bool(o.restoreSession, base.restoreSession),
    keepBackup: bool(o.keepBackup, base.keepBackup),
    author: author || base.author,
    workflows: 'workflows' in o ? sanitizeWorkflows(o.workflows, base.workflows) : base.workflows,
    shortcuts: sanitizeShortcuts(o.shortcuts, base.shortcuts),
    toolsPanel: bool(o.toolsPanel, base.toolsPanel),
  };
}

/** Applies a partial change on top of the current record, validating each field. */
export function mergePreferences(current: Preferences, patch: unknown): Preferences {
  const p = typeof patch === 'object' && patch !== null && !Array.isArray(patch) ? (patch as Record<string, unknown>) : {};
  return sanitizePreferences({ ...current, ...p }, current);
}

/** Relative luminance of #rrggbb (WCAG), used to pick readable text on the accent colour. */
export function luminance(hex: string): number {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * (c[0] as number) + 0.7152 * (c[1] as number) + 0.0722 * (c[2] as number);
}

export function contrastRatio(a: string, b: string): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}
