/**
 * The helper is looked up again while the app runs: building it (or fixing it) takes effect on the next save without a
 * restart, and a replaced or corrupted file is noticed. Uses an in-memory file system; the verification itself is the
 * real locator (size, MZ header, SHA-256 against the sidecar).
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createHelperProvider, type ProviderFs } from '../../src/main/save/helper-provider';

const DIR = '/app/native';
const EXE = `${DIR}/pw-replace.exe`;

function exeBytes(seed: number): Uint8Array {
  const b = new Uint8Array(8192).fill(seed);
  b[0] = 0x4d;
  b[1] = 0x5a;
  return b;
}
const sha = (b: Uint8Array): string => crypto.createHash('sha256').update(b).digest('hex');

class MemFs implements ProviderFs {
  files = new Map<string, { bytes: Uint8Array; mtime: number }>();
  reads = 0;
  clock = 1;
  put(file: string, bytes: Uint8Array | string): void {
    this.files.set(file, { bytes: typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes, mtime: this.clock++ });
  }
  install(seed: number): void {
    const bytes = exeBytes(seed);
    this.put(EXE, bytes);
    this.put(`${EXE}.sha256`, `${sha(bytes)}  pw-replace.exe\n`);
  }
  isFile = (f: string): boolean => this.files.has(f);
  readFile = (f: string): Uint8Array | undefined => {
    this.reads++;
    return this.files.get(f)?.bytes;
  };
  signature = (f: string) => {
    const e = this.files.get(f);
    return e ? { size: e.bytes.length, mtimeMs: e.mtime } : undefined;
  };
}

const make = (fs: MemFs) => createHelperProvider({ platform: 'win32', env: {}, searchDirs: [DIR], fs, pathApi: path.posix as never });

describe('helper provider', () => {
  it('reports missing, then ready as soon as the helper is built, without a restart', () => {
    const fs = new MemFs();
    const provider = make(fs);
    assert.equal(provider.current().state, 'missing');
    assert.equal(provider.current().state, 'missing');
    fs.install(1);
    const status = provider.current();
    assert.equal(status.state, 'ready');
    assert.equal(status.state === 'ready' && status.path, EXE);
  });

  it('does not re-read and re-hash a helper that has not changed', () => {
    const fs = new MemFs();
    fs.install(1);
    const provider = make(fs);
    assert.equal(provider.current().state, 'ready');
    const reads = fs.reads;
    for (let i = 0; i < 50; i++) assert.equal(provider.current().state, 'ready');
    assert.equal(fs.reads, reads, 'a verified, unchanged helper is not read again');
  });

  it('notices a helper that is replaced by a different valid build, and one that is corrupted afterwards', () => {
    const fs = new MemFs();
    fs.install(1);
    const provider = make(fs);
    const first = provider.current();
    fs.install(2);
    const second = provider.current();
    assert.equal(second.state, 'ready');
    assert.notEqual(second.state === 'ready' && second.sha256, first.state === 'ready' && first.sha256);
    const bad = exeBytes(3);
    fs.put(EXE, bad); // the file changes but the checksum file still describes the old one
    assert.equal(provider.current().state, 'invalid');
    fs.install(4);
    assert.equal(provider.current().state, 'ready', 'and recovers once a good helper is back');
  });

  it('notices a helper that is deleted while running', () => {
    const fs = new MemFs();
    fs.install(1);
    const provider = make(fs);
    assert.equal(provider.current().state, 'ready');
    fs.files.delete(EXE);
    assert.equal(provider.current().state, 'missing');
  });

  it('never asks for a helper on other platforms', () => {
    const provider = createHelperProvider({ platform: 'linux', env: {}, searchDirs: [DIR], fs: new MemFs() });
    assert.equal(provider.current().state, 'not-needed');
  });
});
