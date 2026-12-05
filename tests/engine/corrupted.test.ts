import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { requireTool, skipIfToolMissingAndAllowed } from '../support/tools';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createNodePdfEngine } from '../../src/engine/node/node-engine';
import { PaperwrightError } from '../../src/shared/errors';
import {
  garbageAfterHeader,
  headerOnlyPdf,
  makeMultiPagePdf,
  makeTextPdf,
  plainTextFile,
  truncate,
} from '../support/fixtures';

const engine = createNodePdfEngine();

async function expectCode(bytes: Uint8Array, code: string, label: string): Promise<void> {
  await assert.rejects(
    engine.open(bytes),
    (e: unknown) => {
      assert.ok(e instanceof PaperwrightError, `${label}: expected PaperwrightError, got ${String(e)}`);
      assert.equal(e.code, code, `${label}: code`);
      assert.ok(e.userMessage.length > 0);
      return true;
    },
    label,
  );
}

describe('input that is not a PDF', () => {
  it('rejects an empty file', async () => {
    await expectCode(new Uint8Array(0), 'empty-file', 'empty');
  });

  it('rejects plain text and arbitrary binary data by header', async () => {
    await expectCode(plainTextFile(), 'not-a-pdf', 'text');
    await expectCode(new Uint8Array(4096).fill(0x41), 'not-a-pdf', 'binary');
  });
});

describe('PDF-looking input with broken structure', () => {
  it('rejects a header with no body', async () => {
    await expectCode(headerOnlyPdf(), 'invalid-pdf', 'header only');
  });

  it('rejects garbage after a valid header', async () => {
    await expectCode(garbageAfterHeader(), 'invalid-pdf', 'garbage');
  });

  it('rejects truncated files', async () => {
    const full = await makeMultiPagePdf(4);
    await expectCode(truncate(full, 0.4), 'invalid-pdf', 'truncated 40%');
    await expectCode(truncate(full, 0.9), 'invalid-pdf', 'truncated 90%');
    await expectCode(full.slice(0, 20), 'invalid-pdf', 'truncated to 20 bytes');
  });

  it('does not mutate or detach the caller\'s buffer, so the same bytes can be retried', async () => {
    const bytes = await makeTextPdf(['retry me']);
    const before = bytes.slice();
    const session = await engine.open(bytes);
    await session.destroy();
    assert.equal(bytes.byteLength, before.byteLength, 'buffer not detached');
    assert.deepEqual(bytes, before);
    const again = await engine.open(bytes);
    assert.equal(await again.getText(1), 'retry me');
    await again.destroy();
  });
});

describe('damaged cross-reference data', () => {
  it('either recovers the document with correct content or fails with a classified error', async () => {
    const original = await makeMultiPagePdf(3);
    const text = new TextDecoder('latin1').decode(original);
    const marker = text.lastIndexOf('startxref');
    assert.ok(marker > 0, 'fixture has a startxref');
    // Point startxref at a wrong offset.
    const damaged = new TextEncoder().encode(
      text.slice(0, marker) + 'startxref\n999999\n%%EOF\n',
    );
    try {
      const session = await engine.open(damaged);
      try {
        assert.equal(session.numPages, 3);
        assert.equal(await session.getText(2), 'Page 2 of 3');
      } finally {
        await session.destroy();
      }
    } catch (e) {
      assert.ok(e instanceof PaperwrightError && e.code === 'invalid-pdf', `unclassified: ${String(e)}`);
    }
  });
});

describe('randomised corruption (deterministic seed)', () => {
  it('never hangs, crashes or throws an unclassified error', async () => {
    const original = await makeMultiPagePdf(5);
    let seed = 0x2545f491;
    const rand = (): number => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return (seed >>> 0) / 0xffffffff;
    };

    let opened = 0;
    let rejected = 0;
    for (let i = 0; i < 40; i++) {
      const mutated = original.slice();
      const flips = 1 + Math.floor(rand() * 20);
      for (let j = 0; j < flips; j++) {
        // Keep the header intact so the file reaches the parser.
        const at = 16 + Math.floor(rand() * (mutated.length - 16));
        mutated[at] = Math.floor(rand() * 256);
      }
      try {
        const session = await engine.open(mutated);
        opened++;
        try {
          // Touching pages must also fail cleanly if the structure is damaged.
          for (let n = 1; n <= session.numPages; n++) await session.getPageGeometry(n);
        } catch (e) {
          assert.ok(e instanceof PaperwrightError, `iteration ${i}: unclassified ${String(e)}`);
        } finally {
          await session.destroy();
        }
      } catch (e) {
        rejected++;
        assert.ok(e instanceof PaperwrightError, `iteration ${i}: unclassified ${String(e)}`);
        assert.ok(['invalid-pdf', 'unknown'].includes(e.code), `iteration ${i}: code ${e.code}`);
      }
    }
    assert.equal(opened + rejected, 40);
  });
});

describe('encrypted PDFs (generated with qpdf)', () => {
  // A missing qpdf FAILS these tests (with setup instructions); only an explicit opt-out skips them.
  const skip = skipIfToolMissingAndAllowed('qpdf');
  let dir = '';
  let encrypted = new Uint8Array(0);

  before(async () => {
    if (skip) return;
    const qpdf = requireTool('qpdf');
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paperwright-enc-'));
    const plain = path.join(dir, 'plain.pdf');
    const out = path.join(dir, 'enc.pdf');
    fs.writeFileSync(plain, await makeTextPdf(['Secret contents']));
    execFileSync(qpdf, ['--encrypt', 'userpw', 'ownerpw', '256', '--', plain, out], { windowsHide: true });
    encrypted = new Uint8Array(fs.readFileSync(out));
  });

  after(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('reports password-required when no password is supplied', { skip }, async () => {
    await expectCode(encrypted, 'password-required', 'no password');
  });

  it('reports incorrect-password for a wrong password', { skip }, async () => {
    await assert.rejects(
      engine.open(encrypted, { password: 'wrong' }),
      (e: unknown) => e instanceof PaperwrightError && e.code === 'incorrect-password',
    );
  });

  it('opens with the correct password and reads the protected text', { skip }, async () => {
    const session = await engine.open(encrypted, { password: 'userpw' });
    try {
      assert.equal(await session.getText(1), 'Secret contents');
      assert.equal((await session.getInfo()).encrypted, true);
    } finally {
      await session.destroy();
    }
  });
});
