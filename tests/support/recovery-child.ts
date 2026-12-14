/**
 * A separate process that behaves like the running application: it writes recovery copies of an unsaved document over and
 * over. The test kills it with SIGKILL (no handlers run, no cleanup is possible) at an arbitrary moment.
 * Usage: node --import tsx recovery-child.ts <userDataDir> <sourcePdf>
 */
import fs from 'node:fs';
import { RecoveryStore } from '../../src/main/userdata/recovery-store';

const [dir, source] = process.argv.slice(2) as [string, string];
const store = new RecoveryStore(dir, 'child-process');
const original = fs.readFileSync(source);
const st = fs.statSync(source);

function revision(n: number): Uint8Array {
  // A valid-looking file whose size and content change with every revision, large enough that a write takes a while.
  const tail = Buffer.alloc(200_000 + n * 1000, n % 251);
  return Buffer.concat([original, Buffer.from(`\n% unsaved revision ${n}\n`), tail]);
}

(async () => {
  for (let n = 1; ; n++) {
    const bytes = revision(n);
    await store.write('doc-1', { name: 'work.pdf', sourcePath: source, sourceSignature: { size: st.size, mtimeMs: st.mtimeMs }, revision: n }, bytes);
    process.stdout.write(`WROTE ${n}\n`);
  }
})();
