/**
 * Lists every package in package-lock.json with the licence it declares, whether it is needed at run time, and flags the ones that
 * need a human look (not a plain permissive licence, no licence declared). It reads the lockfile only: no network, nothing installed.
 * Declared licences are what the packages say about themselves, not a legal clearance.
 *
 *   node --import tsx scripts/license-inventory.ts            print the table
 *   node --import tsx scripts/license-inventory.ts --markdown  print it as Markdown (docs/LICENSE-INVENTORY.md)
 */

import fs from 'node:fs';
import path from 'node:path';

interface LockEntry {
  version?: string;
  license?: string;
  dev?: boolean;
  optional?: boolean;
  os?: string[];
  resolved?: string;
}
const lock = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', 'package-lock.json'), 'utf8')) as { packages: Record<string, LockEntry> };
const PERMISSIVE = /^(MIT|ISC|BSD-[23]-Clause|Apache-2\.0|0BSD|BlueOak-1\.0\.0|Zlib|\(MIT AND Zlib\))$/;

const rows = Object.entries(lock.packages)
  .filter(([key]) => key !== '')
  .map(([key, v]) => ({ name: key.split('node_modules/').slice(1).join('/'), version: v.version ?? '?', license: v.license ?? '(none declared)', runtime: v.dev !== true, optional: v.optional === true, os: v.os?.join(',') ?? '' }))
  .sort((a, b) => Number(b.runtime) - Number(a.runtime) || a.name.localeCompare(b.name));
const attention = rows.filter((r) => !PERMISSIVE.test(r.license));
const markdown = process.argv.includes('--markdown');

if (markdown) {
  console.log('| Package | Version | Declared licence | Needed at run time | Notes |\n| --- | --- | --- | --- | --- |');
  for (const r of rows) console.log(`| ${r.name} | ${r.version} | ${r.license} | ${r.runtime ? 'yes' : 'no (build/test only)'} | ${[r.optional ? 'optional' : '', r.os ? `only on ${r.os}` : '', PERMISSIVE.test(r.license) ? '' : 'NEEDS REVIEW'].filter(Boolean).join('; ')} |`);
} else {
  for (const r of rows) console.log(`${r.runtime ? 'run ' : 'dev '} ${r.name.padEnd(42)} ${r.version.padEnd(10)} ${r.license}${r.optional ? '  (optional)' : ''}${PERMISSIVE.test(r.license) ? '' : '  <-- review'}`);
  console.log(`\n${rows.length} packages; ${rows.filter((r) => r.runtime).length} run-time (of which ${rows.filter((r) => r.runtime && r.optional).length} optional platform builds); ${attention.length} need review.`);
}
process.exitCode = 0;
