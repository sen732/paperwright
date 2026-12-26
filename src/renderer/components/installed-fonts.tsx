/** The typefaces installed on this computer, for the lists in the window; font files are fetched when text is set in them. */

import { useEffect, useState } from 'react';
import type { FontFiles, StampSpec } from '../../engine/edit';
import type { InstalledFontFamily } from '../../shared/ipc';

let families: Promise<InstalledFontFamily[]> | null = null;
/** The last few families used, so that setting several pieces of text does not read the files again. */
const recent = new Map<string, FontFiles>();

export function installedFonts(): Promise<InstalledFontFamily[]> {
  const bridge = window.paperwright;
  if (!bridge) return Promise.resolve([]);
  families ??= bridge.listFonts().catch(() => {
    families = null;
    return [];
  });
  return families ?? Promise.resolve([]);
}

export function useInstalledFonts(): InstalledFontFamily[] {
  const [list, setList] = useState<InstalledFontFamily[]>([]);
  useEffect(() => {
    let live = true;
    void installedFonts().then((l) => live && setList(l));
    return () => {
      live = false;
    };
  }, []);
  return list;
}

export async function familyFiles(name: string): Promise<FontFiles | null> {
  const known = recent.get(name);
  if (known) return known;
  const entry = (await installedFonts()).find((f) => f.family === name);
  if (!entry) return null;
  const files: FontFiles = {};
  for (const key of ['regular', 'bold', 'italic', 'boldItalic'] as const) {
    const id = entry.ids[key];
    const bytes = id ? await window.paperwright?.readFont(id) : null;
    if (bytes) files[key] = bytes;
  }
  if (Object.keys(files).length === 0) return null;
  recent.set(name, files);
  while (recent.size > 3) recent.delete(recent.keys().next().value as string);
  return files;
}

/** The installed family a font of the document belongs to, by the font's own name, or null. */
export async function familyOfFont(baseFont: string): Promise<string | null> {
  const name = baseFont.replace(/^[A-Z]{6}\+/, '');
  return (await installedFonts()).find((f) => Object.values(f.names).includes(name))?.family ?? null;
}

/** Letters that the built-in typefaces have (the Windows Western set). */
const BUILT_IN = /^[\u0020-\u007e\u00a0-\u00ff€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ]*$/;
/** Typefaces with many letters, the likeliest first; the second list has the large East Asian ones. */
const WIDE = ['Arial', 'Segoe UI', 'Liberation Sans', 'DejaVu Sans', 'Noto Sans', 'Segoe UI Symbol'];
const EAST_ASIAN = ['Microsoft YaHei', 'Yu Gothic', 'MS Gothic', 'Malgun Gothic', 'Noto Sans CJK JP'];

/** Font files to look in when text has letters that the built-in typefaces lack; none when they have them all. */
export async function fallbackFonts(text: string): Promise<Uint8Array[]> {
  if (BUILT_IN.test(text)) return [];
  const list = await installedFonts();
  const names = /[\u2e80-\u{1ffff}]/u.test(text) ? [...EAST_ASIAN, ...WIDE] : WIDE;
  const out: Uint8Array[] = [];
  for (const name of names) {
    const id = list.find((f) => f.family === name)?.ids.regular;
    const bytes = id ? await window.paperwright?.readFont(id) : null;
    if (bytes) out.push(bytes);
    if (out.length === 3) break;
  }
  return out;
}

/** Reads the font files that pieces of text need: those of the typeface chosen, or of others for letters that the built-in ones lack. */
export async function stampWithFonts(specs: ReadonlyArray<StampSpec & { installed?: string }>): Promise<StampSpec[]> {
  const out: StampSpec[] = [];
  for (const { installed, ...spec } of specs) {
    const fontFiles = installed === undefined ? null : await familyFiles(installed);
    const fontFallbacks = fontFiles ? [] : await fallbackFonts(`${spec.text}${spec.batesPrefix}${spec.batesSuffix}`);
    out.push({ ...spec, ...(fontFiles ? { fontFiles } : {}), ...(fontFallbacks.length > 0 ? { fontFallbacks } : {}) });
  }
  return out;
}
