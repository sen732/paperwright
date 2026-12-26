/** PDF to a web page and to CSV, read back by independent readers (Python's html.parser and csv modules). */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { exportPdf } from '../../src/engine/convert';
import { csvFromModel } from '../../src/engine/convert/csv';
import { htmlFromModel } from '../../src/engine/convert/html';
import { readModel, type DocumentModel, type RunModel } from '../../src/engine/convert/model';
import type { PictureSet } from '../../src/engine/convert/office-common';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-web-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const has = spawnSync('python3', ['-I', '-c', 'import reportlab']).status === 0;
let pdf: Uint8Array;
const py = (code: string, bytes: Uint8Array): unknown => {
  const f = path.join(dir, 'in');
  fs.writeFileSync(f, bytes);
  const r = spawnSync('python3', ['-I', '-c', code, f], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout);
};
const CSV = 'import csv,sys,json\nprint(json.dumps(list(csv.reader(open(sys.argv[1],encoding="utf-8-sig",newline="")))))';
const HTML = `
import sys,json
from html.parser import HTMLParser
void={'meta','img','br'}
class P(HTMLParser):
    def __init__(s): super().__init__(); s.st=[]; s.out=[]; s.imgs=[]; s.bad=[]
    def handle_starttag(s,t,a):
        if t=='img': s.imgs.append(dict(a)['src'][:22])
        if t not in void: s.st.append(t); s.out.append([t,''])
    def handle_endtag(s,t):
        if not s.st or s.st[-1]!=t: s.bad.append(t)
        else: s.st.pop()
    def handle_data(s,d):
        if s.out: s.out[-1][1]+=d
p=P(); p.feed(open(sys.argv[1],encoding='utf-8').read())
print(json.dumps({'bad':p.bad+p.st,'imgs':p.imgs,'out':[x for x in p.out if x[1].strip()]}))`;

const run = (text: string, x: number, y: number, bold = false): RunModel => ({ text, rect: { x, y, width: text.length * 5, height: 10 }, fontSize: 10, bold, italic: false });
const model = (runs: RunModel[], title = ''): DocumentModel => ({
  title,
  warnings: [],
  pages: [{ index: 0, width: 600, height: 800, lines: [], pictures: [], notes: [], textChars: 9, convertedChars: 9, runs, paras: [] }],
});

describe('PDF to web page and CSV', { skip: has ? false : 'reportlab missing' }, () => {
  before(() => {
    const f = path.join(dir, 'review.pdf');
    const r = spawnSync('python3', ['-I', path.join(import.meta.dirname, '..', 'support', 'convert-fixtures.py'), f, path.join(dir, 'red.png')], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    pdf = new Uint8Array(fs.readFileSync(f));
  });

  it('the web page has the headings, all the text once, the table as a table, and the picture inside it', async () => {
    const m = await readModel(pdf);
    const place = m.pages.flatMap((p) => p.pictures.map((pic) => [p.index, pic.id] as const))[0];
    assert.ok(place);
    const set: PictureSet = new Map([[place[0], new Map([[place[1], { id: place[1], kind: 'png', data: new Uint8Array(fs.readFileSync(path.join(dir, 'red.png'))), width: 10, height: 10 }]])]]);
    const r = await exportPdf(pdf, 'html', { pictures: set });
    assert.equal(r.extension, 'html');
    const got = py(HTML, r.bytes) as { bad: string[]; imgs: string[]; out: Array<[string, string]> };
    assert.deepEqual(got.bad, [], 'every element is closed');
    assert.deepEqual(got.imgs, ['data:image/png;base64,']);
    assert.ok(got.out.some(([t, s]) => t === 'h1' && s.trim() === 'Quarterly review'), JSON.stringify(got.out.slice(0, 6)));
    assert.ok(got.out.filter(([t]) => t === 'td' || t === 'th').length >= 6);
    const plain = (s: string): string => s.replace(/\s+/g, '');
    const html = got.out.filter(([t]) => !['title', 'style'].includes(t)).map(([, s]) => plain(s)).join('');
    const count = (await readModel(pdf)).pages.reduce((n, p) => n + p.textChars, 0);
    assert.equal(html.length, count, 'all the text, and none twice');
    const text = new TextDecoder().decode(r.bytes);
    assert.doesNotMatch(text, /<script|https?:|<link/i);
    // without the picture's data the picture is reported
    assert.match((await exportPdf(pdf, 'html')).warnings.join(), /not carried over/);
  });

  it('text that looks like code stays text in the web page, in the title and the typeface name too', () => {
    const m = model([]);
    m.title = '</title><script>alert(1)</script>';
    const box = { x: 10, y: 10, width: 100, height: 12 };
    (m.pages[0] as DocumentModel['pages'][0]).paras.push({ text: '<img src=x onerror=alert(1)> & "q"', rect: box, fontFamily: `x"><script>'; color: red`, fontSize: 11, bold: true, italic: true, color: '#aa0000', align: 'center', firstLeft: 10, bodyLeft: 10, leading: 13, heading: null, segments: null });
    const s = new TextDecoder().decode(htmlFromModel(m).bytes);
    assert.doesNotMatch(s, /<script|<img/);
    assert.match(s, /<p style="font: italic bold 11pt [^"]*">&lt;img src=x onerror=alert\(1\)&gt; &amp; &quot;q&quot;<\/p>/);
    assert.match(s, /text-align: center; color: #aa0000/);
  });

  it('CSV holds the table as rows and columns and every other line as a row, and a spreadsheet reads the letters right', async () => {
    const r = await exportPdf(pdf, 'csv');
    assert.match(r.summary, /1 table found/);
    const rows = py(CSV, r.bytes) as string[][];
    assert.ok(rows.some((x) => x.length === 1 && x[0] === 'Quarterly review'), JSON.stringify(rows.slice(0, 5)));
    const wide = rows.filter((x) => x.length > 1);
    assert.ok(wide.length >= 2 && new Set(wide.map((x) => x.length)).size === 1, JSON.stringify(wide));
    assert.deepEqual([...r.bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  });

  it('CSV: quotes, commas and numbers are written safely, and nothing in it can run as a formula', () => {
    const cells = [
      ['Name', 'Amount', 'Note'],
      ['a "b", c', '1,234.50', '=HYPERLINK("http://x","y")'],
      ['Zoë', '-12', '+cmd|calc'],
      ['x', '(5)', '-'],
      ['y', '+63 912 555', '@SUM(A1)'],
    ];
    const r = csvFromModel(model(cells.flatMap((row, i) => row.map((t, j) => run(t, 20 + j * 200, 20 + i * 14)))));
    assert.equal(r.tables, 1);
    assert.deepEqual(py(CSV, new TextEncoder().encode(r.text)), [
      ['Name', 'Amount', 'Note'],
      ['a "b", c', '1234.50', `'=HYPERLINK("http://x","y")`],
      ['Zoë', '-12', `'+cmd|calc`],
      ['x', '(5)', '-'],
      ['y', '+63 912 555', `'@SUM(A1)`],
    ]);
    assert.match(r.warnings.join(), /3 cells start like a formula/);
  });
});
