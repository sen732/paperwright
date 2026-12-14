/**
 * Turns the reader's preferences into what is on screen: the colour scheme, high contrast, the accent colour and the
 * interface scale. `resolveAppearance` is pure (so every rule can be tested); `applyAppearance` writes the result onto
 * the page's root element, where styles.css reads it.
 */

import { contrastRatio, type Preferences } from '../../shared/preferences';

/** What the operating system says right now. */
export interface SystemSettings {
  prefersLight: boolean;
  /** "Increase contrast" or a Windows high contrast theme. */
  prefersMoreContrast: boolean;
}

export interface Appearance {
  scheme: 'light' | 'dark';
  highContrast: boolean;
  /** The accent actually used (the reader's, or the scheme's own). */
  accent: string;
  /** Text colour that stays readable on the accent. */
  onAccent: string;
  /** Colour of focus outlines: the accent when it stands out from the background, otherwise the text colour. */
  focus: string;
  scale: number;
}

/** The backgrounds of each look, used to check an accent colour against them. */
export const BACKGROUNDS = { dark: '#1e2024', light: '#f5f6f8', darkHigh: '#000000', lightHigh: '#ffffff' } as const;
export const DEFAULT_ACCENTS = { dark: '#4c8dff', light: '#0b57d0', darkHigh: '#7ab4ff', lightHigh: '#003c9e' } as const;
const TEXT = { dark: '#e6e8eb', light: '#1b1e23', darkHigh: '#ffffff', lightHigh: '#000000' } as const;

export function resolveAppearance(prefs: Pick<Preferences, 'theme' | 'highContrast' | 'accent' | 'uiScale'>, system: SystemSettings): Appearance {
  const scheme = prefs.theme === 'system' ? (system.prefersLight ? 'light' : 'dark') : prefs.theme;
  const highContrast = prefs.highContrast === 'system' ? system.prefersMoreContrast : prefs.highContrast === 'on';
  const key = highContrast ? (scheme === 'light' ? 'lightHigh' : 'darkHigh') : scheme;
  const accent = prefs.accent !== '' ? prefs.accent : DEFAULT_ACCENTS[key];
  const bg = BACKGROUNDS[key];
  // Pick the text colour with more contrast against the accent.
  const onAccent = contrastRatio('#ffffff', accent) >= contrastRatio('#000000', accent) ? '#ffffff' : '#000000';
  // Focus outlines must be visible (3:1, WCAG 2.2 non-text contrast). A custom accent that is too close to the background
  // is still used for highlights, but outlines then use the text colour.
  const focus = contrastRatio(accent, bg) >= 3 ? accent : TEXT[key];
  return { scheme, highContrast, accent, onAccent, focus, scale: prefs.uiScale };
}

export function readSystemSettings(win: Pick<Window, 'matchMedia'> = window): SystemSettings {
  const q = (query: string): boolean => {
    try {
      return win.matchMedia(query).matches;
    } catch {
      return false;
    }
  };
  return { prefersLight: q('(prefers-color-scheme: light)'), prefersMoreContrast: q('(prefers-contrast: more)') || q('(forced-colors: active)') };
}

export function applyAppearance(root: HTMLElement, a: Appearance): void {
  root.dataset.scheme = a.scheme;
  root.dataset.contrast = a.highContrast ? 'high' : 'normal';
  root.style.setProperty('--accent', a.accent);
  root.style.setProperty('--on-accent', a.onAccent);
  root.style.setProperty('--focus', a.focus);
  root.style.setProperty('--ui-scale', String(a.scale));
  root.style.colorScheme = a.scheme;
}

/** Re-applies the appearance when the operating system's settings change (only matters for the "system" choices). */
export function watchSystemSettings(onChange: () => void, win: Pick<Window, 'matchMedia'> = window): () => void {
  const lists: MediaQueryList[] = [];
  for (const q of ['(prefers-color-scheme: light)', '(prefers-contrast: more)', '(forced-colors: active)']) {
    try {
      const list = win.matchMedia(q);
      list.addEventListener('change', onChange);
      lists.push(list);
    } catch {
      /* not supported: the choice then only changes when the preference does */
    }
  }
  return () => lists.forEach((l) => l.removeEventListener('change', onChange));
}
