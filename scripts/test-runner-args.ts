/**
 * Builds the argument list for one test-file child process.
 *
 * The two kinds of path in it have DIFFERENT contracts, and conflating them caused the first
 * Windows failure (ERR_UNSUPPORTED_ESM_URL_SCHEME, "Received protocol 'c:'", every file):
 *
 *  - `--import <specifier>` takes a MODULE SPECIFIER, resolved like `import()`. An absolute Windows
 *    path (`C:\...`) is parsed as a URL whose scheme is `c:`, which the ESM loader rejects. A
 *    filesystem path must therefore be passed as a `file:` URL here. (`tsx` is a bare package
 *    specifier and stays as is. Absolute POSIX paths happen to work, which is why Linux never
 *    showed the defect.)
 *  - `--test <file>` takes FILESYSTEM PATHS (or globs). They must stay plain paths: a `file:` URL
 *    there would not be found.
 */

import { pathToFileURL } from 'node:url';

/** `windows` forces Windows path rules (used by tests to exercise them on any OS). */
export function toImportSpecifier(filesystemPath: string, windows: boolean = process.platform === 'win32'): string {
  return pathToFileURL(filesystemPath, { windows }).href;
}

export function childArgs(testFile: string, diagnosticsPath: string, windows: boolean = process.platform === 'win32'): string[] {
  return [
    '--import',
    'tsx',
    '--import',
    toImportSpecifier(diagnosticsPath, windows),
    '--test',
    '--test-reporter=spec',
    testFile,
  ];
}
