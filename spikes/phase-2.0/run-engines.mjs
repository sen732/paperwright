// Phase 2.0 spike: runs write operations through several engines, then measures preservation
// with the INDEPENDENT comparator (lib/compare.py). Usage: node run-engines.mjs <corpusDir> <outDir>
import { createRequire } from 'node:module';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
// Isolation note: resolves pdf-lib from the spike's own node_modules if installed, otherwise from the root
// workspace copy (this sandbox has no network). Nothing in src/ imports from here.
const req = createRequire(fs.existsSync(path.join(here, 'node_modules/pdf-lib')) ? path.join(here, 'package.json') : path.join(here, '../../package.json'));
const { PDFDocument, StandardFonts, degrees } = req('pdf-lib');

const [corpus, outDir] = process.argv.slice(2);
fs.mkdirSync(outDir, { recursive: true });
const PW = { 'encrypted-aes256.pdf': 'user' };
const files = fs.readdirSync(corpus).filter((f) => f.endsWith('.pdf')).sort();
const OPS = ['noop', 'rotate', 'delete', 'reorder', 'merge', 'metadata', 'addtext'];
const SINGLE_PAGE = new Set(['signed.pdf', 'chromium-tagged.pdf', 'libreoffice-text.pdf']); // delete/reorder are meaningless on one page: recorded as N/A, not as a failure

async function pdflib(op, src, dst, pw) {
  const bytes = fs.readFileSync(src);
  let doc;
  try { doc = await PDFDocument.load(bytes); }
  catch (e) { if (/encrypted/i.test(String(e.message))) throw new Error('REFUSED: pdf-lib rejects encrypted input (' + e.message.slice(0, 60) + ')'); throw e; }
  if (op === 'rotate') doc.getPage(0).setRotation(degrees((doc.getPage(0).getRotation().angle + 90) % 360));
  else if (op === 'delete') doc.removePage(1);
  else if (op === 'reorder') { const n = doc.getPageCount(); const pages = doc.getPages().reverse(); for (let i = n - 1; i >= 0; i--) doc.removePage(i); pages.forEach((p) => doc.addPage(p)); }
  else if (op === 'merge') { const o = await PDFDocument.load(bytes); (await doc.copyPages(o, o.getPageIndices())).forEach((p) => doc.addPage(p)); }
  else if (op === 'metadata') doc.setTitle('Edited title');
  else if (op === 'addtext') { const f = await doc.embedFont(StandardFonts.Helvetica); doc.getPage(0).drawText('Added by Paperwright spike', { x: 72, y: 100, size: 14, font: f }); }
  fs.writeFileSync(dst, await doc.save({ useObjectStreams: false }));
}
function qpdfCli(op, src, dst, pw) {
  const pwa = pw ? [`--password=${pw}`] : [];
  const enc = pw ? ['--decrypt'] : []; // explicit: qpdf drops encryption unless told to keep it
  const sel = { noop: [], rotate: ['--rotate=+90:1'], metadata: [] }[op];
  let args;
  if (op === 'delete') args = [src, '--pages', '.', `1,3-z`, '--'];
  else if (op === 'reorder') args = [src, '--pages', '.', `z-1`, '--'];
  else if (op === 'merge') args = [src, '--pages', '.', '1-z', src, '1-z', '--'];
  else if (op === 'addtext' || op === 'metadata') throw new Error('UNSUPPORTED: qpdf CLI cannot add content / edit Info (use pikepdf/library)');
  else args = [src, ...sel];
  const r = spawnSync('qpdf', [...pwa, ...(pw ? ['--decrypt'] : []), ...args, dst], { encoding: 'utf8' });
  if (r.status !== 0 && r.status !== 3) throw new Error('qpdf failed: ' + (r.stderr || r.stdout).slice(0, 120));
}
function py(engine, op, src, dst, pw) {
  const r = spawnSync('python3', [path.join(here, 'lib/ops.py'), engine, op, src, dst, pw || ''], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(((r.stderr || '').trim().split('\n').pop() || 'failed').slice(0, 140));
}
const ENGINES = {
  'pdf-lib': pdflib,
  'qpdf-cli': async (...a) => qpdfCli(...a),
  'pikepdf(qpdf lib)': async (op, s, d, pw) => py('pikepdf', op, s, d, pw),
  'pypdf-incremental': async (op, s, d, pw) => py('pypdf-incremental', op, s, d, pw),
};
const results = [];
for (const f of files) {
  for (const [engine, fn] of Object.entries(ENGINES)) {
    for (const op of OPS) {
      const src = path.join(corpus, f);
      const dst = path.join(outDir, `${f.replace('.pdf', '')}__${engine.replace(/\W+/g, '_')}__${op}.pdf`);
      const rec = { file: f, engine, op };
      if (SINGLE_PAGE.has(f) && (op === 'delete' || op === 'reorder')) { rec.outcome = 'N/A'; rec.detail = 'one-page file'; results.push(rec); continue; }
      try {
        await fn(op, src, dst, PW[f] || '');
        const pageMap = op === 'delete' ? '0,2,3' : op === 'reorder' ? '3,2,1,0' : null;
        const args = [path.join(here, 'lib/compare.py'), src, dst, '--pw', PW[f] || '', '--pw-b', engine === 'qpdf-cli' ? '' : PW[f] || ''];
        if (pageMap) args.push('--page-map', pageMap);
        const c = spawnSync('python3', args, { encoding: 'utf8', maxBuffer: 1 << 26 });
        if (c.status !== 0) { rec.outcome = 'COMPARE-ERROR'; rec.detail = c.stderr.trim().split('\n').pop(); }
        else {
          const j = JSON.parse(c.stdout);
          rec.outcome = 'WROTE';
          rec.qpdf_check = j.structural.qpdf_check_output.ok;
          rec.byte_identical = j.byte.identical; rec.prefix_kept = j.byte.original_is_exact_prefix_of_output;
          rec.facts_changed = j.structural.facts_changed ?? null;
          rec.semantic_changed = j.semantic ? Object.keys(j.semantic.changed) : null;
          rec.visual = j.visual ? j.visual.per_page_diff_pct : null;
          rec.sig_in = j.signatures_a.map((s) => s.verified); rec.sig_out = j.signatures_b.map((s) => s.verified);
          rec.open_err = j.open_errors.b;
          rec.encrypted_out = j.structural.facts_b ? j.structural.facts_b.encrypted : null;
        }
      } catch (e) { rec.outcome = /^REFUSED|^UNSUPPORTED/.test(e.message) ? e.message.split(':')[0] : 'ERROR'; rec.detail = e.message.slice(0, 160); }
      results.push(rec);
    }
  }
}
fs.writeFileSync(path.join(outDir, 'matrix.json'), JSON.stringify(results, null, 1));
const tally = {};
for (const r of results) { const k = `${r.engine} :: ${r.outcome}`; tally[k] = (tally[k] || 0) + 1; }
console.log(tally);
