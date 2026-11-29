/**
 * Bounded, diagnosable test runner (used by `npm test` and the test:* scripts).
 *
 * Runs every test file in its own `node --test` process, one at a time, exactly as before, but:
 *  - each file has a wall-clock bound; on expiry the whole process TREE is killed (taskkill /T on
 *    Windows, so a stuck browser does not outlive the run) and the file is reported as TIMED OUT
 *    with the in-progress test and the kinds of handle that were alive;
 *  - the output of every file is shown as it runs, then a per-file summary table is printed;
 *  - the exit code is non-zero if ANY file failed, timed out, cancelled tests, or skipped tests.
 * Nothing is skipped or filtered, and no assertion or per-test behaviour is changed.
 *
 * Usage: node --import tsx scripts/run-tests.ts [dir-or-file ...]   (default: browser, engine, unit)
 * Env:   PAPERWRIGHT_FILE_TIMEOUT_S  per-file bound in seconds (default 300 for browser, 180 otherwise)
 */

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const diagnostics = path.join(root, 'tests', 'support', 'diagnostics.ts');

function findTests(target: string): string[] {
  const full = path.resolve(root, target);
  const stat = fs.statSync(full);
  if (stat.isFile()) return [full];
  const found: string[] = [];
  for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
    const child = path.join(full, entry.name);
    if (entry.isDirectory()) found.push(...findTests(path.relative(root, child)));
    else if (entry.name.endsWith('.test.ts')) found.push(child);
  }
  return found.sort();
}

function killTree(pid: number): void {
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }
}

interface FileResult {
  file: string;
  seconds: number;
  tests: number;
  pass: number;
  fail: number;
  cancelled: number;
  skipped: number;
  timedOut: boolean;
  exitCode: number | null;
}

function boundSeconds(file: string): number {
  const override = Number(process.env.PAPERWRIGHT_FILE_TIMEOUT_S);
  if (Number.isFinite(override) && override > 0) return override;
  return file.includes(`${path.sep}browser${path.sep}`) ? 300 : 180;
}

function count(output: string, label: string): number {
  const match = new RegExp(`^(?:ℹ|#) ${label} (\\d+)`, 'm').exec(output);
  return match ? Number(match[1]) : 0;
}

function runFile(file: string): Promise<FileResult> {
  const rel = path.relative(root, file);
  const boundMs = boundSeconds(file) * 1000;
  const started = Date.now();
  process.stdout.write(`\n=== ${rel} (bound ${boundMs / 1000}s) ===\n`);
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', '--import', diagnostics, '--test', '--test-reporter=spec', file],
      {
        cwd: root,
        detached: process.platform !== 'win32',
        env: { ...process.env, PAPERWRIGHT_TEST_DEADLINE_MS: String(boundMs) },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let output = '';
    let timedOut = false;
    const take = (chunk: Buffer, sink: NodeJS.WriteStream): void => {
      const text = chunk.toString();
      output += text;
      sink.write(text);
    };
    child.stdout.on('data', (c: Buffer) => take(c, process.stdout));
    child.stderr.on('data', (c: Buffer) => take(c, process.stderr));
    const timer = setTimeout(() => {
      timedOut = true;
      process.stderr.write(`\n[run-tests] ${rel} exceeded ${boundMs / 1000}s: killing its process tree.\n`);
      if (child.pid !== undefined) killTree(child.pid);
    }, boundMs);
    const finish = (exitCode: number | null): void => {
      clearTimeout(timer);
      if (child.pid !== undefined && process.platform !== 'win32') killTree(child.pid); // stray children
      resolve({
        file: rel,
        seconds: (Date.now() - started) / 1000,
        tests: count(output, 'tests'),
        pass: count(output, 'pass'),
        fail: count(output, 'fail'),
        cancelled: count(output, 'cancelled'),
        skipped: count(output, 'skipped'),
        timedOut,
        exitCode,
      });
    };
    child.on('error', (error) => {
      process.stderr.write(`[run-tests] could not start ${rel}: ${error.message}\n`);
      finish(1);
    });
    child.on('close', (code) => finish(code));
  });
}

let interrupted = false;
process.on('SIGINT', () => {
  interrupted = true;
  process.stderr.write(
    '\n[run-tests] Interrupted (Ctrl+C). Any "Promise resolution is still pending but the event loop has already\n' +
      '[run-tests] resolved" lines that follow are Node reporting tests that were cancelled by the interrupt, NOT\n' +
      '[run-tests] separate failures. Look at the file that was running when you pressed Ctrl+C.\n',
  );
});

const targets = process.argv.slice(2);
const files = (targets.length > 0 ? targets : ['tests/browser', 'tests/engine', 'tests/unit']).flatMap(findTests);
if (files.length === 0) {
  process.stderr.write('[run-tests] no test files found\n');
  process.exit(1);
}

const results: FileResult[] = [];
for (const file of files) {
  if (interrupted) break;
  results.push(await runFile(file));
}

const bad = (r: FileResult): boolean =>
  r.timedOut || r.exitCode !== 0 || r.fail > 0 || r.cancelled > 0 || r.skipped > 0 || r.tests === 0;
process.stdout.write('\n=== Summary ===\n');
for (const r of results) {
  const status = r.timedOut ? 'TIMED OUT' : bad(r) ? 'FAILED' : 'ok';
  process.stdout.write(
    `${status.padEnd(9)} ${r.file}  tests ${r.tests}, pass ${r.pass}, fail ${r.fail}, cancelled ${r.cancelled}, skipped ${r.skipped}, ${r.seconds.toFixed(1)}s\n`,
  );
}
const total = (key: 'tests' | 'pass' | 'fail' | 'cancelled' | 'skipped'): number => results.reduce((n, r) => n + r[key], 0);
process.stdout.write(
  `TOTAL: tests ${total('tests')}, pass ${total('pass')}, fail ${total('fail')}, cancelled ${total('cancelled')}, skipped ${total('skipped')}` +
    `${interrupted ? ' (INTERRUPTED: not all files ran)' : ''}\n`,
);
const unfinished = interrupted || results.length < files.length;
const failed = results.some(bad) || unfinished;
if (!failed) process.stdout.write('RESULT: ALL FILES COMPLETED AND PASSED\n');
process.exit(failed ? 1 : 0);
