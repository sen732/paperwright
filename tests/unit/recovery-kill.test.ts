import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { RecoveryStore } from '../../src/main/userdata/recovery-store';

const here = path.dirname(fileURLToPath(import.meta.url));
const child = path.join(here, '..', 'support', 'recovery-child.ts');

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'pw-kill-'));
}

/** Starts the writer, waits until it has finished `after` copies, then ends it with SIGKILL. Returns the last copy it reported. */
function runAndKill(dir: string, source: string, after: number, extraMs: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ['--import', 'tsx', child, dir, source], { stdio: ['ignore', 'pipe', 'inherit'] });
    let last = 0;
    let killed = false;
    p.stdout.on('data', (d: Buffer) => {
      for (const m of d.toString().matchAll(/WROTE (\d+)/g)) last = Number(m[1]);
      if (!killed && last >= after) {
        killed = true;
        setTimeout(() => p.kill('SIGKILL'), extraMs);
      }
    });
    p.on('exit', (_code, signal) => (signal === 'SIGKILL' ? resolve(last) : reject(new Error(`writer ended by itself (${String(signal)})`))));
    p.on('error', reject);
  });
}

describe('recovery after the process is killed for real', () => {
  it('a process ended by SIGKILL at several different moments leaves a complete, verified copy and an untouched original', async () => {
    for (const [after, extra] of [[2, 0], [3, 7], [4, 23], [3, 41], [5, 3], [2, 13], [6, 1], [3, 29], [4, 5], [2, 61]] as const) {
      const dir = tmp();
      const source = path.join(dir, 'original.pdf');
      fs.writeFileSync(source, Buffer.from('%PDF-1.7\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n'));
      const before = crypto.createHash('sha256').update(fs.readFileSync(source)).digest('hex');
      const lastReported = await runAndKill(path.join(dir, 'userdata'), source, after, extra);
      assert.ok(lastReported >= after, 'the writer made progress before it was killed');

      // A new process (this one) starts up and looks for work lost to the crash.
      const store = new RecoveryStore(path.join(dir, 'userdata'), 'the-next-run');
      const found = await store.list();
      assert.equal(found.length, 1, 'exactly one document has a recovery copy');
      const entry = found[0]!;
      assert.equal(entry.name, 'work.pdf');
      assert.equal(entry.source, 'unchanged', 'the original is still there and unchanged');
      const copy = await store.read(entry.id);
      assert.ok(copy, 'the copy passes its checksum');
      const text = Buffer.from(copy.bytes).toString('latin1');
      const n = Number(/% unsaved revision (\d+)\n/.exec(text)?.[1]);
      assert.ok(n >= lastReported, `the copy (revision ${n}) is at least the last one the writer reported (${lastReported})`);
      assert.equal(copy.bytes.length, 200_000 + n * 1000 + Buffer.from(`\n% unsaved revision ${n}\n`).length + fs.statSync(source).size, 'complete, not truncated');

      // The original was never written to.
      assert.equal(crypto.createHash('sha256').update(fs.readFileSync(source)).digest('hex'), before);

      // Cleanup after recovery removes the copy and every leftover of the interrupted write.
      await store.discardEverything();
      assert.deepEqual(fs.readdirSync(path.join(dir, 'userdata', 'recovery')), []);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
