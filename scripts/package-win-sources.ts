/** Where a packaging run on this PC takes the icon, the recognition engine and the toolchain's licence files from. */

import fs from 'node:fs';
import path from 'node:path';
import type { PackageInput } from './package-win-lib';

/**
 * PAPERWRIGHT_TESSERACT_DIR: the Tesseract folder (default: Program Files\Tesseract-OCR).
 * TESSDATA_PREFIX: a folder with further language data, looked in first.
 * PAPERWRIGHT_NO_OCR=1: package without text recognition.
 */
export function packageSources(root: string, env: NodeJS.ProcessEnv = process.env): Pick<PackageInput, 'icon' | 'ocr' | 'toolchainDir'> {
  const toolchain = env.PW_TOOLDIR ?? 'C:\\pw-experiment\\tools\\w64devkit';
  const sources: Pick<PackageInput, 'icon' | 'ocr' | 'toolchainDir'> = {
    icon: path.join(root, 'packaging', 'windows', 'paperwright.ico'),
    toolchainDir: fs.existsSync(toolchain) ? toolchain : undefined,
  };
  if (env.PAPERWRIGHT_NO_OCR === '1') return sources;
  const tesseractDir = env.PAPERWRIGHT_TESSERACT_DIR ?? path.join(env.ProgramFiles ?? 'C:\\Program Files', 'Tesseract-OCR');
  if (!fs.existsSync(path.join(tesseractDir, 'tesseract.exe'))) {
    throw new Error(`Tesseract was not found in ${tesseractDir}. Set PAPERWRIGHT_TESSERACT_DIR, or PAPERWRIGHT_NO_OCR=1 to package without text recognition.`);
  }
  return { ...sources, ocr: { tesseractDir, tessdataDirs: [...(env.TESSDATA_PREFIX ? [env.TESSDATA_PREFIX] : []), path.join(tesseractDir, 'tessdata')] } };
}
