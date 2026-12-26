/** THIRD-PARTY-LICENSES.txt is what the installed packages say today, and names everything that ships. */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { thirdPartyLicences } from '../../scripts/third-party-licenses';

const root = path.resolve(import.meta.dirname, '../..');

describe('licence texts', () => {
  it('are up to date and complete', () => {
    const saved = fs.readFileSync(path.join(root, 'THIRD-PARTY-LICENSES.txt'), 'utf8').replace(/\r\n/g, '\n');
    assert.ok(saved === thirdPartyLicences(root), 'run "npm run licenses" after a dependency changed');
    const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8')) as { packages: Record<string, { version?: string; dev?: boolean; optional?: boolean; devOptional?: boolean }> };
    for (const [where, p] of Object.entries(lock.packages)) {
      if (where && !p.dev && !p.optional && !p.devOptional) assert.ok(saved.includes(`${where.replace(/^.*node_modules\//, '')} ${p.version} (`), where);
    }
    // every licence file pdf.js brings along, except QuickJS, which is not part of the build
    const pdfjs = path.join(root, 'node_modules/pdfjs-dist');
    for (const dir of ['cmaps', 'standard_fonts', 'wasm', 'iccs']) {
      for (const f of fs.readdirSync(path.join(pdfjs, dir)).filter((n) => n.startsWith('LICENSE') && !n.includes('QUICKJS'))) {
        const text = fs.readFileSync(path.join(pdfjs, dir, f), 'utf8').replace(/\r\n/g, '\n').replace(/[ \t]+$/gm, '').trim();
        assert.ok(saved.includes(text), `${dir}/${f}`);
      }
    }
  });
});
