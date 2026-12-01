// Phase 2.0 spike (owner-runnable, no dependencies): how does "write temp, flush, replace original" behave
// on THIS filesystem? Usage: node atomic-save-probe.mjs [directory-to-test]   (default: a temp dir)
// Try it on: C: (local), another drive, a network share (\\server\share\dir), OneDrive/Dropbox folder, a USB stick.
// It only creates and deletes files inside a new sub-folder it makes. It prints facts; it claims no guarantee.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const base = process.argv[2] ?? fs.mkdtempSync(path.join(os.tmpdir(), 'pw-probe-'));
const root = path.join(base, `pw-atomic-probe-${process.pid}`);
fs.mkdirSync(root, { recursive: true });
const out = [];
const rec = (name, result, note = '') => { out.push({ name, result, note }); console.log(`${result.padEnd(10)} ${name}${note ? '  -- ' + note : ''}`); };
const code = (e) => `${e.code ?? 'ERR'}`;
const read = (p) => fs.readFileSync(p, 'utf8');

function atomicReplace(target, content) {
  const tmp = `${target}.pw-tmp-${process.pid}`;
  const fd = fs.openSync(tmp, 'w');
  try { fs.writeSync(fd, content); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  try { fs.renameSync(tmp, target); } catch (e) { try { fs.unlinkSync(tmp); } catch {} throw e; }
}

console.log(`platform=${process.platform} node=${process.version} dir=${root}`);

// 1. plain replace of an existing file
{ const t = path.join(root, 'a.pdf'); fs.writeFileSync(t, 'old'); try { atomicReplace(t, 'new'); rec('rename-over existing file', read(t) === 'new' ? 'OK' : 'WRONG'); } catch (e) { rec('rename-over existing file', 'FAIL', code(e)); } }

// 2. target held open by another handle (a viewer, antivirus, indexer)
{ const t = path.join(root, 'open.pdf'); fs.writeFileSync(t, 'old'); const h = fs.openSync(t, 'r');
  try { atomicReplace(t, 'new'); rec('replace while another handle is open', 'OK', 'replace succeeded; ' + (read(t) === 'new' ? 'content is new' : 'content NOT new')); }
  catch (e) { rec('replace while another handle is open', 'REJECTED', code(e) + ' (original must stay intact: ' + (read(t) === 'old') + ')'); }
  finally { fs.closeSync(h); } }

// 3. read-only target
{ const t = path.join(root, 'ro.pdf'); fs.writeFileSync(t, 'old'); fs.chmodSync(t, 0o444);
  try { atomicReplace(t, 'new'); rec('replace read-only file', 'OK', 'replaced a read-only file: the app must check the attribute itself and ask first'); }
  catch (e) { rec('replace read-only file', 'REJECTED', code(e) + ' (original intact: ' + (read(t) === 'old') + ')'); }
  try { fs.chmodSync(t, 0o666); } catch {} }

// 4. Unicode, spaces, trailing-dot-sensitive names
for (const n of ['résumé 日本語 ✓.pdf', 'name with  spaces.pdf', 'emoji 😀.pdf']) {
  const t = path.join(root, n); try { fs.writeFileSync(t, 'old'); atomicReplace(t, 'new'); rec(`unicode name "${n}"`, read(t) === 'new' ? 'OK' : 'WRONG'); } catch (e) { rec(`unicode name "${n}"`, 'FAIL', code(e)); } }

// 5. long path (> 260 chars total)
{ let d = root; while (d.length < 300) d = path.join(d, 'long-directory-segment-' + 'x'.repeat(20));
  try { fs.mkdirSync(d, { recursive: true }); const t = path.join(d, 'deep.pdf'); fs.writeFileSync(t, 'old'); atomicReplace(t, 'new'); rec(`long path (${t.length} chars)`, read(t) === 'new' ? 'OK' : 'WRONG'); }
  catch (e) { rec('long path (>260 chars)', 'FAIL', code(e) + (process.platform === 'win32' ? ' (Windows long-path support disabled or manifest missing?)' : '')); } }

// 6. temp file created next to the target (same volume) vs OS temp dir (maybe different volume)
{ const t = path.join(root, 'xv.pdf'); fs.writeFileSync(t, 'old'); const tmp = path.join(os.tmpdir(), `pw-xv-${process.pid}`); fs.writeFileSync(tmp, 'new');
  try { fs.renameSync(tmp, t); rec('rename from OS temp dir into target dir', 'OK', 'same volume here'); } catch (e) { rec('rename from OS temp dir into target dir', code(e) === 'EXDEV' ? 'EXDEV' : 'FAIL', code(e) + ': temp file must live in the TARGET directory, never os.tmpdir()'); try { fs.unlinkSync(tmp); } catch {} } }

// 7. Windows only: .NET File.Replace (ReplaceFile) keeps ACLs/attributes/streams and can make a backup
if (process.platform === 'win32') {
  const t = path.join(root, 'rep.pdf'), n = path.join(root, 'rep.new'), b = path.join(root, 'rep.bak');
  fs.writeFileSync(t, 'old'); fs.writeFileSync(n, 'new');
  const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', `[System.IO.File]::Replace('${n.replace(/'/g, "''")}','${t.replace(/'/g, "''")}','${b.replace(/'/g, "''")}')`], { encoding: 'utf8' });
  rec('.NET File.Replace with backup', r.status === 0 && read(t) === 'new' && read(b) === 'old' ? 'OK' : 'FAIL', (r.stderr || '').trim().split('\n')[0] ?? '');
} else rec('.NET File.Replace', 'SKIPPED', 'Windows only (not run on this OS: this is not a Windows result)');

// 8. does the original survive a crash between temp write and rename? (simulated by killing a child)
{ const t = path.join(root, 'crash.pdf'); fs.writeFileSync(t, 'old');
  const child = spawnSync(process.execPath, ['-e', `const fs=require('fs');fs.writeFileSync(${JSON.stringify(t + '.pw-tmp-x')},'partial');process.exit(9)`]);
  rec('simulated crash before rename', read(t) === 'old' ? 'OK' : 'WRONG', `original intact; leftover temp file exists=${fs.existsSync(t + '.pw-tmp-x')} (must be cleaned on next launch)`); }

fs.rmSync(root, { recursive: true, force: true, maxRetries: 10 });
fs.writeFileSync(path.join(process.cwd(), 'atomic-save-probe-result.json'), JSON.stringify({ platform: process.platform, node: process.version, tested: base, results: out }, null, 1));
console.log('\nResult file written: atomic-save-probe-result.json (send it back; it contains only these lines).');
