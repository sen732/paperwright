/**
 * Regression tests for the bounded test runner's child-process arguments.
 *
 * Windows failure being pinned (owner-reported, Node v26.13.1): every test file failed at once with
 * `ERR_UNSUPPORTED_ESM_URL_SCHEME ... Received protocol 'c:'`, because an absolute Windows path was
 * given to `node --import`, which takes a module specifier (a URL or package name), not a path.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { childArgs, toImportSpecifier } from '../../scripts/test-runner-args';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const WIN_PATHS = [
  'C:\\Users\\Test User\\paperwright\\tests\\support\\diagnostics.ts',
  'C:\\Users\\Test User\\Документы\\файл é #1 %20.ts',
  'D:\\dev\\paperwright\\tests\\support\\diagnostics.ts',
];

function importValues(args: string[]): string[] {
  return args.flatMap((arg, i) => (args[i - 1] === '--import' ? [arg] : []));
}

describe('test runner child arguments', () => {
  it('passes Windows filesystem paths to --import as file: URLs that round-trip', () => {
    for (const winPath of WIN_PATHS) {
      const specifier = toImportSpecifier(winPath, true);
      const url = new URL(specifier);
      assert.equal(url.protocol, 'file:', `${winPath} -> ${specifier}`);
      assert.equal(
        fileURLToPath(url, { windows: true }),
        winPath,
        `round-trips through the URL (spaces, non-ASCII, # and % are escaped)`,
      );
      assert.ok(!specifier.includes(' ') && !specifier.includes('\\'), 'no raw space or backslash');
    }
  });

  it('handles UNC paths and POSIX paths with spaces', () => {
    assert.equal(toImportSpecifier('\\\\server\\share\\My Tests\\d.ts', true), 'file://server/share/My%20Tests/d.ts');
    assert.equal(toImportSpecifier('/home/test user/paperwright/d.ts', false), 'file:///home/test%20user/paperwright/d.ts');
  });

  it('never gives --import a raw absolute path, but keeps the test file a plain path', () => {
    for (const winPath of WIN_PATHS) {
      const testFile = 'C:\\Users\\Test User\\paperwright\\tests\\unit\\a b.test.ts';
      const args = childArgs(testFile, winPath, true);
      const specifiers = importValues(args);
      assert.equal(specifiers.length, 2);
      assert.equal(specifiers[0], 'tsx', 'package specifier is left alone');
      assert.ok(specifiers[1]?.startsWith('file:///'), 'path specifier is a file URL');
      for (const s of specifiers) assert.ok(!/^[A-Za-z]:[\\/]/.test(s), `raw drive path in --import: ${s}`);
      assert.equal(args[args.length - 1], testFile, 'the --test argument stays a filesystem path');
      assert.ok(!args[args.length - 1]!.startsWith('file:'), 'not converted to a URL');
    }
  });

  it('shows the contract against real Node: a raw Windows path is rejected, the file URL is accepted', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw runner é '));
    try {
      const preload = path.join(dir, 'pre load.mjs');
      fs.writeFileSync(preload, "console.log('PRELOAD-RAN');\n");

      const raw = spawnSync(process.execPath, ['--import', 'C:\\Users\\Test User\\pre.mjs', '-e', '0'], { encoding: 'utf8' });
      assert.notEqual(raw.status, 0);
      assert.match(raw.stderr, /ERR_UNSUPPORTED_ESM_URL_SCHEME/);
      assert.match(raw.stderr, /Received protocol 'c:'/);

      const ok = spawnSync(process.execPath, ['--import', toImportSpecifier(preload), '-e', '0'], { encoding: 'utf8' });
      assert.equal(ok.status, 0, ok.stderr);
      assert.match(ok.stdout, /PRELOAD-RAN/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});

describe('the runner end to end, from a directory whose path has spaces and non-ASCII characters', () => {
  function runRunner(target: string): { status: number | null; out: string } {
    // This test itself runs under node:test, which marks its environment; a nested `node --test`
    // would otherwise refuse to run ("run() is being called recursively").
    const env: NodeJS.ProcessEnv = { ...process.env, PAPERWRIGHT_FILE_TIMEOUT_S: '60' };
    delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, ['--import', 'tsx', path.join(root, 'scripts', 'run-tests.ts'), target], {
      cwd: root,
      encoding: 'utf8',
      timeout: 120_000,
      env,
    });
    return { status: result.status, out: `${result.stdout}\n${result.stderr}` };
  }

  function withTests(files: Record<string, string>, body: (dir: string) => void): void {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw runner é dir '));
    try {
      for (const [name, source] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), source);
      body(dir);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }

  const PASS = "import { it } from 'node:test'; it('passes', () => {});\n";
  const FAIL = "import { it } from 'node:test'; it('fails', () => { throw new Error('deliberate'); });\n";
  const SKIP = "import { it } from 'node:test'; it('skipped', { skip: true }, () => {}); it('p', () => {});\n";

  it('runs a passing file and exits 0', () => {
    withTests({ 'a b.test.ts': PASS }, (dir) => {
      const { status, out } = runRunner(dir);
      assert.equal(status, 0, out);
      assert.match(out, /RESULT: ALL FILES COMPLETED AND PASSED/);
      assert.match(out, /tests 1, pass 1, fail 0, cancelled 0, skipped 0/);
    });
  });

  it('reports a genuinely failing test as FAILED with exit code 1', () => {
    withTests({ 'good.test.ts': PASS, 'bad one.test.ts': FAIL }, (dir) => {
      const { status, out } = runRunner(dir);
      assert.equal(status, 1);
      assert.match(out, /FAILED\s+.*bad one\.test\.ts/);
      assert.match(out, /^ok\s+.*good\.test\.ts/m);
      assert.doesNotMatch(out, /ALL FILES COMPLETED AND PASSED/);
      assert.doesNotMatch(out, /ERR_UNSUPPORTED_ESM_URL_SCHEME/);
    });
  });

  it('never treats a skipped test as a pass', () => {
    withTests({ 'skips.test.ts': SKIP }, (dir) => {
      const { status, out } = runRunner(dir);
      assert.equal(status, 1);
      assert.match(out, /skipped 1/);
    });
  });
});
