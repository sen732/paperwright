/**
 * Writes THIRD-PARTY-LICENSES.txt: the full licence texts of everything that is part of Paperwright (MASTER-VISION section 18).
 *
 *   npm run licenses            write the file
 *   npm run licenses -- --check  fail when the file is not what would be written
 *
 * It reads the installed packages and the texts in the repository; no network. Electron and Chromium are named with the place of
 * their texts, because those (about 6 MB) come with the exact Electron build that is packaged.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { npmLicenceTexts } from './package-win-lib';

const RULE = '='.repeat(78);
const lf = (text: string): string => text.replace(/\r\n?/g, '\n').replace(/[ \t]+$/gm, '').trim();

/** The data that comes with pdf.js and ships with its own terms (scripts/build.ts copies these folders; QuickJS is left out there). */
const PDFJS_PARTS: Array<[title: string, files: string[]]> = [
  ['Character maps (Adobe CMap resources), with pdf.js', ['cmaps/LICENSE']],
  ['Foxit fonts, with pdf.js', ['standard_fonts/LICENSE_FOXIT']],
  ['Liberation fonts, with pdf.js', ['standard_fonts/LICENSE_LIBERATION']],
  ['JBIG2 decoder (PDFium), with pdf.js', ['wasm/LICENSE_JBIG2', 'wasm/LICENSE_PDFJS_JBIG2']],
  ['JPEG 2000 decoder (OpenJPEG), with pdf.js', ['wasm/LICENSE_OPENJPEG', 'wasm/LICENSE_PDFJS_OPENJPEG']],
  ['Colour management (qcms), with pdf.js', ['wasm/LICENSE_QCMS', 'wasm/LICENSE_PDFJS_QCMS']],
  ['ICC profile, with pdf.js', ['iccs/LICENSE']],
];

export function thirdPartyLicences(root: string): string {
  const version = (JSON.parse(fs.readFileSync(path.join(root, 'node_modules/electron/package.json'), 'utf8')) as { version: string }).version;
  const section = (title: string, text: string): string => `${RULE}\n${title}\n${RULE}\n\n${lf(text)}\n`;
  const read = (...parts: string[]): string => fs.readFileSync(path.join(root, ...parts), 'utf8');
  const ocr = path.join(root, 'packaging', 'windows', 'ocr-licences');
  const out = [
    lf(`THIRD-PARTY LICENCES

Paperwright itself is free software under the GNU General Public License, version 3 (see LICENSE). It contains, or is distributed
together with, the works below. Each keeps its own licence. This file is made by "npm run licenses"; it is not legal advice.

Contents
  1. Software packages built into the program
  2. Data and decoders that come with pdf.js
  3. Electron, Chromium and Node.js
  4. Text recognition (Tesseract and its libraries, a separate program in the Windows edition)`),
    `${RULE}\n1. SOFTWARE PACKAGES BUILT INTO THE PROGRAM\n${RULE}`,
    lf(npmLicenceTexts(root).split('\n').slice(2).join('\n')),
    `${RULE}\n2. DATA AND DECODERS THAT COME WITH PDF.JS\n${RULE}`,
    ...PDFJS_PARTS.map(([title, files]) => section(title, files.map((f) => read('node_modules/pdfjs-dist', f)).join('\n\n'))),
    `${RULE}\n3. ELECTRON, CHROMIUM AND NODE.JS\n${RULE}`,
    section(`electron ${version} (MIT)`, read('node_modules/electron/LICENSE')),
    lf(`Electron contains Chromium, Node.js, FFmpeg and many other works. Their licences are in the file LICENSES.chromium.html that comes
with Electron; an installed Paperwright has it as LICENSES\\chromium-LICENSES.html.`),
    `${RULE}\n4. TEXT RECOGNITION\n${RULE}`,
    lf(fs.readFileSync(path.join(ocr, 'README.txt'), 'utf8')),
    ...fs
      .readdirSync(ocr)
      .filter((f) => f.endsWith('.txt') && f !== 'README.txt')
      .sort()
      .map((f) => section(f, fs.readFileSync(path.join(ocr, f), 'utf8'))),
  ];
  return `${out.join('\n\n')}\n`;
}

const self = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === self) {
  const root = path.resolve(path.dirname(self), '..');
  const file = path.join(root, 'THIRD-PARTY-LICENSES.txt');
  const text = thirdPartyLicences(root);
  if (process.argv.includes('--check')) {
    if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n') !== text) {
      console.error('THIRD-PARTY-LICENSES.txt is out of date: run "npm run licenses".');
      process.exitCode = 1;
    }
  } else {
    fs.writeFileSync(file, text);
    console.log(`${file}: ${Math.round(text.length / 1024)} KB`);
  }
}
