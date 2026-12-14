/**
 * The reader's preferences: one plain, validated record. The same rules run in the main process (which stores them) and
 * in the window (which shows them), so a value that was edited by hand in the file or damaged on disk can never put the
 * interface into a broken state: anything out of range or of the wrong type falls back to its default.
 */

export const THEMES = ['system', 'light', 'dark'] as const;
export type ThemeChoice = (typeof THEMES)[number];

export const CONTRAST = ['system', 'on', 'off'] as const;
export type ContrastChoice = (typeof CONTRAST)[number];

export const AUTOSAVE_CHOICES = [0, 10, 30, 60, 120, 300] as const;

export const SCALE_MIN = 0.75;
export const SCALE_MAX = 2;
export const PANEL_MIN = 120;
export const PANEL_MAX = 640;

export interface Preferences {
  theme: ThemeChoice;
  /** Higher contrast colours and stronger outlines. `system` follows the operating system's setting. */
  highContrast: ContrastChoice;
  /** `#rrggbb`, or empty for the theme's own accent. */
  accent: string;
  /** Interface size (not the document's zoom). 1 is normal. */
  uiScale: number;
  /** Width of the left panel (page thumbnails) in CSS pixels. */
  leftPanelWidth: number;
  /** Width of the right panel (bookmarks, comments, and so on). */
  rightPanelWidth: number;
  leftPanelHidden: boolean;
  rightPanelHidden: boolean;
  /** Seconds between automatic recovery copies of unsaved work; 0 turns the recovery copies off. */
  autosaveSeconds: number;
  /** Open the documents that were open when Paperwright was closed. */
  restoreSession: boolean;
  /** Keep the previous file as `<name>.bak` when saving. */
  keepBackup: boolean;
  /** Name attached to comments. */
  author: string;
}

export const DEFAULT_PREFERENCES: Readonly<Preferences> = {
  theme: 'system',
  highContrast: 'system',
  accent: '',
  uiScale: 1,
  leftPanelWidth: 156,
  rightPanelWidth: 300,
  leftPanelHidden: false,
  rightPanelHidden: false,
  autosaveSeconds: 30,
  restoreSession: false,
  keepBackup: false,
  author: 'Reviewer',
};

const HEX = /^#[0-9a-fA-F]{6}$/;

function clamp(n: unknown, min: number, max: number, fallback: number): number {
  return typeof n === 'number' && Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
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
    leftPanelWidth: Math.round(clamp(o.leftPanelWidth, PANEL_MIN, PANEL_MAX, base.leftPanelWidth)),
    rightPanelWidth: Math.round(clamp(o.rightPanelWidth, PANEL_MIN, PANEL_MAX, base.rightPanelWidth)),
    leftPanelHidden: bool(o.leftPanelHidden, base.leftPanelHidden),
    rightPanelHidden: bool(o.rightPanelHidden, base.rightPanelHidden),
    autosaveSeconds: typeof o.autosaveSeconds === 'number' && (AUTOSAVE_CHOICES as readonly number[]).includes(o.autosaveSeconds) ? o.autosaveSeconds : base.autosaveSeconds,
    restoreSession: bool(o.restoreSession, base.restoreSession),
    keepBackup: bool(o.keepBackup, base.keepBackup),
    author: author || base.author,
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
