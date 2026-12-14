import type { PicturePlace } from './model';

export interface PictureData {
  /** The picture's id on the page (from `PageModel.pictures`). */
  id: string;
  kind: 'png' | 'jpeg';
  data: Uint8Array;
  width: number;
  height: number;
}
/** Pictures cut out of the pages, by page index then picture id. */
export type PictureSet = Map<number, Map<string, PictureData>>;

export function cssColorHex(css: string | null): string | null {
  if (!css) return null;
  const hex = /^#([0-9a-f]{6})$/i.exec(css.trim());
  if (hex) return (hex[1] as string).toUpperCase();
  const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(css.trim());
  if (short) return `${short[1]}${short[1]}${short[2]}${short[2]}${short[3]}${short[3]}`.toUpperCase();
  const rgb = /^rgba?\(\s*(\d+)[ ,]+(\d+)[ ,]+(\d+)/i.exec(css.trim());
  if (rgb) return [rgb[1], rgb[2], rgb[3]].map((v) => Math.max(0, Math.min(255, Number(v))).toString(16).padStart(2, '0')).join('').toUpperCase();
  return null;
}

/** The first typeface of a CSS font stack. */
export const firstFamily = (stack: string): string => stack.split(',')[0]?.trim().replace(/^["']|["']$/g, '') || 'Arial';

export const EMU = 12700;
export const emu = (pt: number): number => Math.max(1, Math.round(pt * EMU));

export function contentTypesFor(parts: Array<{ name: string; type: string }>, defaults: Array<[string, string]>): string {
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    defaults.map(([e, t]) => `<Default Extension="${e}" ContentType="${t}"/>`).join('') +
    parts.map((p) => `<Override PartName="/${p.name}" ContentType="${p.type}"/>`).join('') +
    '</Types>'
  );
}

export const pictureExt = (k: 'png' | 'jpeg'): string => (k === 'png' ? 'png' : 'jpeg');
export const pictureFor = (set: PictureSet | undefined, page: number, p: PicturePlace): PictureData | null => set?.get(page)?.get(p.id) ?? null;
