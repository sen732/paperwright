/** Font files that a computer running the tests has: from the fonts of Linux distributions, or those of Windows and macOS. */

import fs from 'node:fs';
import path from 'node:path';
import { testFont } from './font-files';

const windows = path.join(process.env.WINDIR ?? 'C:\\Windows', 'Fonts');
const first = (what: string, files: string[]): string => {
  const found = files.find((f) => fs.existsSync(f));
  if (!found) throw new Error(`These tests need ${what}: none of ${files.join(', ')} exists`);
  return found;
};

/** A TrueType family with Latin, Greek and Cyrillic letters and the peso sign. */
export const sansFonts = {
  regular: () => first('a sans-serif font', ['/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', path.join(windows, 'segoeui.ttf'), '/System/Library/Fonts/Supplemental/Arial Unicode.ttf']),
  bold: () => first('a bold sans-serif font', ['/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf', path.join(windows, 'segoeuib.ttf'), '/System/Library/Fonts/Supplemental/Arial Bold.ttf']),
};
/** An OpenType font with CFF outlines; Windows has none of its own. */
// On Windows the test run can name a folder that has Inter (PAPERWRIGHT_TEST_FONT_DIRS, as the other font tests use).
export const cffFont = (): string | null => {
  const linux = ['/usr/share/fonts/opentype/inter/Inter-Regular.otf', '/usr/share/texmf/fonts/opentype/public/lm/lmroman10-regular.otf'].find((f) => fs.existsSync(f));
  if (linux) return linux;
  try {
    return testFont('Inter-Regular.otf');
  } catch {
    return null;
  }
};
