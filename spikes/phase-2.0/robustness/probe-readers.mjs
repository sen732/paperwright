// Runs every reader on every file under a hard timeout and records outcome class. Independent readers disagree: that IS the data.
// Usage: node probe-readers.mjs <dir> [ROOT_NODE_MODULES_PARENT]
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs'; import path from 'node:path'; import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
const dir = process.argv[2];
const req = createRequire(path.join(here, '../../../package.json'));
const pdfjs = await import(req.resolve('pdfjs-dist/legacy/build/pdf.mjs'));
const run = (cmd, args, t = 20000) => { const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: t }); return r.error?.code === 'ETIMEDOUT' ? 'TIMEOUT' : r.status; };
const cls = (c) => c === 'TIMEOUT' ? 'TIMEOUT' : c === 0 ? 'ok' : c === 3 ? 'ok+warn' : 'REJECT';
const rows = [];
for (const f of fs.readdirSync(dir).sort()) {
  const p = path.join(dir, f), rec = { file: f };
  rec['qpdf --check'] = cls(run('qpdf', ['--check', p]));
  // exit 0 = opened; exit 7 = a PARSER exception (the library says the file is bad); anything else = HARNESS error (our script, not the PDF)
  const py = (code) => { const r = spawnSync('python3', ['-c', code, p], { timeout: 20000, encoding: 'utf8' }); return r.error?.code === 'ETIMEDOUT' ? 'TIMEOUT' : r.status === 0 ? 'ok' : r.status === 7 ? 'REJECT' : 'HARNESS-ERROR'; };
  rec['pikepdf'] = py('import pikepdf,sys\ntry:\n  p=pikepdf.open(sys.argv[1]);len(p.pages)\nexcept (pikepdf.PdfError,RecursionError,ValueError,IndexError):\n  sys.exit(7)');
  rec['pypdf'] = py('import pypdf,sys\nfrom pypdf.errors import PyPdfError\ntry:\n  r=pypdf.PdfReader(sys.argv[1]);len(r.pages);r.pages[0].extract_text()\nexcept (PyPdfError,RecursionError,ValueError,IndexError,KeyError):\n  sys.exit(7)');
  rec['pdftoppm'] = cls(run('pdftoppm', ['-r', '20', '-png', '-f', '1', '-l', '1', p, '/dev/null']));
  try {
    const task = pdfjs.getDocument({ data: new Uint8Array(fs.readFileSync(p)), verbosity: 0, isEvalSupported: false });
    let timer; const to = new Promise((_, rj) => { timer = setTimeout(() => rj(new Error('TIMEOUT')), 20000); });
    const doc = await Promise.race([task.promise, to]);
    await Promise.race([doc.getPage(1), to]); clearTimeout(timer); rec['pdf.js'] = 'ok'; await task.destroy();
  } catch (e) { const parserErr = /Exception$/.test(e.name) || e.message.includes('call stack'); rec['pdf.js'] = e.message === 'TIMEOUT' ? 'TIMEOUT' : parserErr ? 'REJECT' : 'HARNESS-ERROR'; rec['pdf.js detail'] = `${e.name}: ${e.message}`.slice(0, 80); }
  rows.push(rec);
}
// Sanity control: files named *-valid.pdf MUST open everywhere, and nothing may be HARNESS-ERROR. Otherwise the run is invalid.
const bad = rows.flatMap((r) => Object.entries(r).filter(([k, v]) => k !== 'file' && k !== 'pdf.js detail' && (v === 'HARNESS-ERROR' || (r.file.endsWith('-valid.pdf') && v !== 'ok'))).map(([k, v]) => `${r.file}/${k}=${v}`));
if (bad.length) { console.error('HARNESS CHECK FAILED (not a PDF finding):', bad.join(', ')); process.exit(2); }
const cols = ['qpdf --check', 'pikepdf', 'pypdf', 'pdftoppm', 'pdf.js'];
console.log('file'.padEnd(32) + cols.map((c) => c.padEnd(14)).join(''));
for (const r of rows) console.log(r.file.padEnd(32) + cols.map((c) => r[c].padEnd(14)).join(''));
fs.writeFileSync(path.join(here, '../results/robustness.json'), JSON.stringify(rows, null, 1));
