/**
 * Build-time handling of the Windows native helper. A normal build keeps a verified helper, rebuilds a missing, broken
 * or outdated one when the toolchain is installed, and otherwise reports exactly what to do. Fakes only: the real
 * PowerShell build is run on Windows by the owner.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ensureNativeHelper, helperSourceHash, DEFAULT_TOOL_DIR, STAMP_FILE, type HelperBuildDeps } from '../../scripts/helper-build-lib';

const ROOT = '/repo';
const OUT = path.join(ROOT, 'dist', 'native');
const EXE = path.join(OUT, 'pw-replace.exe');

function exeBytes(seed: number): Uint8Array {
  const b = new Uint8Array(8192).fill(seed);
  b[0] = 0x4d;
  b[1] = 0x5a;
  return b;
}

function setup(options: { platform?: NodeJS.Platform; tools?: boolean; env?: Record<string, string> } = {}) {
  const files = new Map<string, Uint8Array>();
  const put = (f: string, v: string | Uint8Array): void => void files.set(f, typeof v === 'string' ? new TextEncoder().encode(v) : v);
  put(path.join(ROOT, 'native/pw-replace/src/a.c'), 'int a;\n');
  put(path.join(ROOT, 'native/pw-replace/src/b.h'), 'int b;\n');
  put(path.join(ROOT, 'native/pw-replace/build.ps1'), 'build\n');
  if (options.tools) put(path.win32.join(DEFAULT_TOOL_DIR, 'bin', 'gcc.exe'), 'gcc');
  const runs: string[][] = [];
  const logs: string[] = [];
  let produce: (() => void) | null = null;
  const deps: HelperBuildDeps = {
    platform: options.platform ?? 'win32',
    env: options.env ?? {},
    root: ROOT,
    fs: {
      isFile: (f) => files.has(f),
      readFile: (f) => files.get(f),
      exists: (f) => files.has(f),
      list: (dir) => [...files.keys()].filter((f) => path.dirname(f) === dir).map((f) => path.basename(f)),
      write: (f, text) => put(f, text),
    },
    run: (command, args) => {
      runs.push([command, ...args]);
      produce?.();
      return exitCode;
    },
    log: (m) => logs.push(m),
  };
  let exitCode = 0;
  const install = (seed: number, sidecarFor = seed): void => {
    const bytes = exeBytes(seed);
    put(EXE, bytes);
    put(`${EXE}.sha256`, `${crypto.createHash('sha256').update(exeBytes(sidecarFor)).digest('hex')}  pw-replace.exe\n`);
  };
  return {
    deps,
    files,
    runs,
    logs,
    put,
    install,
    whenBuilding: (fn: () => void) => void (produce = fn),
    failBuild: (code: number) => void (exitCode = code),
  };
}

describe('native helper at build time', () => {
  it('does nothing off Windows', () => {
    const t = setup({ platform: 'linux' });
    assert.deepEqual(ensureNativeHelper(t.deps), { state: 'not-needed' });
    assert.equal(t.runs.length, 0);
  });

  it('keeps a verified helper that was built before source stamps existed, and does not rebuild it', () => {
    const t = setup({ tools: true });
    t.install(1);
    const r = ensureNativeHelper(t.deps);
    assert.deepEqual(r, { state: 'ready', rebuilt: false, stale: false });
    assert.equal(t.runs.length, 0);
  });

  it('keeps a helper whose stamp matches the current sources, even if the line endings of the sources changed', () => {
    const t = setup({ tools: true });
    t.install(1);
    t.put(path.join(OUT, STAMP_FILE), `${helperSourceHash(t.deps)}\n`);
    t.put(path.join(ROOT, 'native/pw-replace/src/a.c'), 'int a;\r\n');
    assert.deepEqual(ensureNativeHelper(t.deps), { state: 'ready', rebuilt: false, stale: false });
    assert.equal(t.runs.length, 0);
  });

  it('builds a missing helper with the installed toolchain, then verifies and stamps it', () => {
    const t = setup({ tools: true });
    t.whenBuilding(() => t.install(7));
    const r = ensureNativeHelper(t.deps);
    assert.deepEqual(r, { state: 'ready', rebuilt: true, stale: false });
    assert.equal(t.runs.length, 1);
    assert.deepEqual(t.runs[0]?.slice(0, 5), ['powershell', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File']);
    assert.ok(t.runs[0]?.includes('-ToolDir') && t.runs[0]?.includes(DEFAULT_TOOL_DIR));
    assert.match(new TextDecoder().decode(t.files.get(path.join(OUT, STAMP_FILE))), /^[0-9a-f]{64}\n$/);
  });

  it('uses PW_TOOLDIR when set', () => {
    const t = setup({ env: { PW_TOOLDIR: 'D:\\tools\\w64' } });
    t.put(path.win32.join('D:\\tools\\w64', 'bin', 'gcc.exe'), 'gcc');
    t.whenBuilding(() => t.install(2));
    assert.equal(ensureNativeHelper(t.deps).state, 'ready');
    assert.ok(t.runs[0]?.includes('D:\\tools\\w64'));
  });

  it('reports exactly what to do when the helper is missing and there is no toolchain (and builds nothing)', () => {
    const t = setup();
    const r = ensureNativeHelper(t.deps);
    assert.equal(r.state, 'unavailable');
    assert.match(r.state === 'unavailable' ? r.message : '', /npm run build:helper/);
    assert.equal(t.runs.length, 0);
  });

  it('rebuilds a helper whose checksum does not match, instead of trusting it', () => {
    const t = setup({ tools: true });
    t.install(1, 9);
    t.whenBuilding(() => t.install(5));
    assert.deepEqual(ensureNativeHelper(t.deps), { state: 'ready', rebuilt: true, stale: false });
    assert.equal(t.runs.length, 1);
  });

  it('rebuilds a helper that is older than its sources; without a toolchain it keeps the verified one and says so', () => {
    const withTools = setup({ tools: true });
    withTools.install(1);
    withTools.put(path.join(OUT, STAMP_FILE), `${'0'.repeat(64)}\n`);
    withTools.whenBuilding(() => withTools.install(2));
    assert.deepEqual(ensureNativeHelper(withTools.deps), { state: 'ready', rebuilt: true, stale: false });

    const noTools = setup();
    noTools.install(1);
    noTools.put(path.join(OUT, STAMP_FILE), `${'0'.repeat(64)}\n`);
    assert.deepEqual(ensureNativeHelper(noTools.deps), { state: 'ready', rebuilt: false, stale: true });
    assert.ok(noTools.logs.some((l) => /older than its sources/.test(l)));
  });

  it('reports a failing build and a build whose result does not verify', () => {
    const failing = setup({ tools: true });
    failing.failBuild(3);
    const r1 = ensureNativeHelper(failing.deps);
    assert.equal(r1.state, 'unavailable');
    assert.match(r1.state === 'unavailable' ? r1.message : '', /exit code 3/);

    const bogus = setup({ tools: true });
    bogus.whenBuilding(() => bogus.install(1, 2)); // "built" a helper whose checksum file is wrong
    const r2 = ensureNativeHelper(bogus.deps);
    assert.equal(r2.state, 'unavailable');
    assert.match(r2.state === 'unavailable' ? r2.message : '', /does not verify/);
  });

  it('a source change changes the hash; an unrelated file does not', () => {
    const t = setup();
    const base = helperSourceHash(t.deps);
    t.put(path.join(ROOT, 'native/pw-replace/src/readme.txt'), 'notes');
    assert.equal(helperSourceHash(t.deps), base);
    t.put(path.join(ROOT, 'native/pw-replace/src/a.c'), 'int a2;\n');
    assert.notEqual(helperSourceHash(t.deps), base);
  });
});
