/**
 * Measurement tools. The numbers are checked three ways: by hand-computed expectations, by pikepdf/pypdf reading the annotation's
 * own geometry and /Measure dictionary with separate Python arithmetic, and by qpdf --check and a rendered page for the appearance.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { PDFDocument, PDFName } from 'pdf-lib';
import { applyOperation } from '../../src/engine/edit/operations';
import { calibrate, computeMeasure, listMeasurements, measurementsCsv, paperScale, polygonArea, selfIntersects, type MeasureSpec } from '../../src/engine/edit/measure';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-measure-t-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
let n = 0;
const tmp = (bytes: Uint8Array): string => {
  const f = path.join(dir, `m${n++}.pdf`);
  fs.writeFileSync(f, bytes);
  return f;
};
const red = { r: 1, g: 0, b: 0 };
const spec = (o: Partial<MeasureSpec> & Pick<MeasureSpec, 'kind' | 'points'>): MeasureSpec => ({ scale: paperScale('in'), decimals: 2, color: red, author: 'Tester', ...o });

async function blank(opts: { rotate?: number; crop?: [number, number, number, number]; userUnit?: number } = {}): Promise<Uint8Array> {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const p = doc.addPage([612, 792]);
  if (opts.rotate) p.setRotation({ type: 'degrees' as never, angle: opts.rotate } as never);
  if (opts.crop) p.setCropBox(...opts.crop);
  if (opts.userUnit) p.node.set(PDFName.of('UserUnit'), doc.context.obj(opts.userUnit));
  return new Uint8Array(await doc.save());
}

const PY = `
import pikepdf, sys, json, math
pdf = pikepdf.open(sys.argv[1])
out = []
for pi, page in enumerate(pdf.pages):
    for a in page.get('/Annots', []):
        if '/Measure' not in a: continue
        m = a.Measure
        st = str(a.Subtype)
        v = [float(x) for x in (a.L if st == '/Line' else a.Vertices)]
        pts = list(zip(v[0::2], v[1::2]))
        X = float(m.X[0].C); D = float(m.D[0].C); A = float(m.A[0].C)
        def path(closed):
            t = sum(math.dist(pts[i], pts[i+1]) for i in range(len(pts)-1))
            if closed: t += math.dist(pts[-1], pts[0])
            return t
        if st == '/Polygon':
            s = 0
            for i in range(len(pts)):
                x1,y1 = pts[i]; x2,y2 = pts[(i+1)%len(pts)]
                s += x1*y2 - x2*y1
            val = abs(s)/2 * X * X * A; unit = str(m.A[0].U)
            dec = round(math.log10(float(m.A[0].D)))
        else:
            val = path(False) * X * D; unit = str(m.D[0].U)
            dec = round(math.log10(float(m.D[0].D)))
        out.append({'subtype': st, 'it': str(a.IT), 'text': str(a.Contents), 'computed': f'{val:.{dec}f} {unit}', 'ratio': str(m.R), 'type': str(m.Type), 'msub': str(m.Subtype), 'page': pi, 'has_ap': '/AP' in a})
print(json.dumps(out))
`;
const independent = (bytes: Uint8Array): Array<Record<string, unknown>> => {
  const f = tmp(bytes);
  assert.equal(spawnSync('qpdf', ['--check', f]).status, 0);
  const py = path.join(dir, 'read.py');
  fs.writeFileSync(py, PY);
  const r = spawnSync('python3', ['-I', py, f], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout) as Array<Record<string, unknown>>;
};
const inkPixels = (bytes: Uint8Array, page = 1): number => {
  const f = tmp(bytes);
  const base = path.join(dir, `r${n++}`);
  assert.equal(spawnSync('pdftoppm', ['-r', '72', '-f', String(page), '-l', String(page), '-png', '-singlefile', f, base]).status, 0);
  const r = spawnSync('python3', ['-I', '-c', "import sys\nfrom PIL import Image\nim = Image.open(sys.argv[1]).convert('RGB')\nprint(sum(1 for p in im.getdata() if p != (255,255,255)))", `${base}.png`], { encoding: 'utf8' });
  return Number(r.stdout);
};

describe('measurement arithmetic', () => {
  it('distance, perimeter, area, calibration and units', () => {
    const paper = paperScale('in');
    assert.equal(computeMeasure('distance', [{ x: 0, y: 0 }, { x: 72, y: 0 }], paper, 2).text, '1.00 in');
    assert.equal(computeMeasure('distance', [{ x: 0, y: 0 }, { x: 72, y: 0 }], paperScale('mm'), 2).text, '25.40 mm');
    assert.equal(computeMeasure('distance', [{ x: 0, y: 0 }, { x: 3, y: 4 }], paperScale('pt'), 1).text, '5.0 pt');
    assert.equal(computeMeasure('perimeter', [{ x: 0, y: 0 }, { x: 3, y: 4 }, { x: 3, y: 10 }], paperScale('pt'), 0).text, '11 pt');
    // a 200 pt line known to be 10 ft: 1 pt = 0.05 ft
    const cal = calibrate(200, 10, 'ft');
    assert.equal(cal.unitsPerPoint, 0.05);
    assert.equal(computeMeasure('distance', [{ x: 0, y: 0 }, { x: 500, y: 0 }], cal, 2).text, '25.00 ft');
    // 100 x 50 pt rectangle at 0.05 ft/pt: 5 ft x 2.5 ft = 12.5 sq ft; area scales with the square of the scale
    const rect = [{ x: 10, y: 10 }, { x: 110, y: 10 }, { x: 110, y: 60 }, { x: 10, y: 60 }];
    const a = computeMeasure('area', rect, cal, 2);
    assert.equal(a.text, '12.50 sq ft');
    assert.equal(a.perimeter, 15);
    // an L shape and clockwise/anticlockwise give the same positive area
    const L = [{ x: 0, y: 0 }, { x: 20, y: 0 }, { x: 20, y: 10 }, { x: 10, y: 10 }, { x: 10, y: 30 }, { x: 0, y: 30 }];
    assert.equal(polygonArea(L), 400);
    assert.equal(polygonArea([...L].reverse()), 400);
    // paper size with /UserUnit 2: a 72 pt line is 2 in
    assert.equal(computeMeasure('distance', [{ x: 0, y: 0 }, { x: 72, y: 0 }], paperScale('in', 2), 2).text, '2.00 in');
    assert.equal(selfIntersects([{ x: 0, y: 0 }, { x: 10, y: 10 }, { x: 10, y: 0 }, { x: 0, y: 10 }]), true);
    assert.equal(selfIntersects(L), false);
    assert.throws(() => calibrate(0, 5, 'm'), /no length/);
    assert.throws(() => calibrate(10, -1, 'm'), /above zero/);
  });
});

describe('measurements in the file', () => {
  it('the written value reads upright on a page that is shown turned (checked by OCR of the rendered page)', async () => {
    for (const rotate of [90, 180, 270]) {
      const r = await applyOperation(await blank({ rotate }), { kind: 'measure', page: 0, specs: [spec({ kind: 'distance', points: [{ x: 100, y: 200 }, { x: 400, y: 200 }], scale: paperScale('pt'), decimals: 1, fontSize: 24 })] });
      const f = tmp(r.bytes);
      const base = path.join(dir, `o${n++}`);
      assert.equal(spawnSync('pdftoppm', ['-r', '150', '-png', '-singlefile', f, base]).status, 0);
      const t = spawnSync('tesseract', [`${base}.png`, '-', '--psm', '11'], { encoding: 'utf8' });
      assert.match(t.stdout, /300\.0\s*pt/, `page turned ${rotate}: ${t.stdout}`);
    }
  });

  it('distance, perimeter and area are written as standard annotations and read the same by an independent reader', async () => {
    const cal = calibrate(200, 10, 'ft');
    const specs: MeasureSpec[] = [
      spec({ kind: 'distance', points: [{ x: 100, y: 100 }, { x: 400, y: 500 }], scale: cal }),
      spec({ kind: 'perimeter', points: [{ x: 50, y: 600 }, { x: 150, y: 600 }, { x: 150, y: 700 }, { x: 300, y: 700 }], scale: cal, decimals: 3 }),
      spec({ kind: 'area', points: [{ x: 300, y: 100 }, { x: 500, y: 100 }, { x: 500, y: 180 }, { x: 420, y: 180 }, { x: 420, y: 250 }, { x: 300, y: 250 }], scale: cal, decimals: 1 }),
    ];
    const before = await blank();
    const r = await applyOperation(before, { kind: 'measure', page: 0, specs });
    assert.equal(r.description, 'Add 3 measurements');
    const rows = independent(r.bytes);
    assert.equal(rows.length, 3);
    assert.deepEqual(rows.map((x) => [x.subtype, x.it, x.type, x.msub]), [['/Line', '/LineDimension', '/Measure', '/RL'], ['/PolyLine', '/PolyLineDimension', '/Measure', '/RL'], ['/Polygon', '/PolygonDimension', '/Measure', '/RL']]);
    // 500 pt * 0.05 = 25 ft; the path is 100+100+150 = 350 pt = 17.5 ft; the L is 80*150 + ... area computed independently
    assert.equal(rows[0]!.text, '25.00 ft');
    assert.equal(rows[1]!.text, '17.500 ft');
    const area = (200 * 80 + 120 * 70) * 0.05 * 0.05; // 16000+8400 = 24400 pt² -> 61.0 sq ft
    assert.equal(rows[2]!.text, `${area.toFixed(1)} sq ft`);
    for (const row of rows) {
      assert.equal(row.text, row.computed, 'the written number equals the independent recomputation');
      assert.equal(row.ratio, '1 in = 3.6 ft');
      assert.equal(row.has_ap, true);
    }
    assert.ok(inkPixels(r.bytes) > 300, 'the measurements are drawn');
    // read back by the app's own reader: consistent, same points
    const doc = await PDFDocument.load(r.bytes);
    const listed = listMeasurements(doc, [0]);
    assert.deepEqual(listed.map((m) => m.consistent), [true, true, true]);
    assert.deepEqual(listed[0]!.points, specs[0]!.points);
    assert.equal(listed[0]!.scale?.unit, 'ft');
    assert.ok(Math.abs((listed[0]!.scale?.unitsPerPoint ?? 0) - 0.05) < 1e-12);
    assert.equal(listed[2]!.perimeter !== null && Math.abs((listed[2]!.perimeter as number) - (200 + 80 + 80 + 70 + 120 + 150) * 0.05) < 1e-9, true);
    // the document is otherwise unchanged and the page count is the same
    assert.equal(r.pageCount, 1);
  });

  it('rotated pages and a page with an offset crop box keep points and numbers right; the written value reads upright', async () => {
    for (const rotate of [0, 90, 180, 270]) {
      const b = await blank({ rotate, crop: [20, 30, 560, 700] });
      const pts = [{ x: 40, y: 60 }, { x: 240, y: 60 }, { x: 240, y: 160 }];
      const r = await applyOperation(b, { kind: 'measure', page: 0, specs: [spec({ kind: 'perimeter', points: pts, scale: paperScale('pt'), decimals: 1 }), spec({ kind: 'area', points: pts, scale: paperScale('pt'), decimals: 1 })] });
      const doc = await PDFDocument.load(r.bytes);
      const listed = listMeasurements(doc, [rotate]);
      assert.equal(listed.length, 2, `rotation ${rotate}`);
      for (const m of listed) {
        assert.ok(m.points.every((p, i) => Math.abs(p.x - (pts[i] as { x: number }).x) < 1e-6 && Math.abs(p.y - (pts[i] as { y: number }).y) < 1e-6), `points on a page turned ${rotate}`);
        assert.equal(m.consistent, true);
      }
      assert.equal(listed[0]!.written, '300.0 pt');
      assert.equal(listed[1]!.written, '10000.0 sq pt');
      independent(r.bytes);
      assert.ok(inkPixels(r.bytes) > 200, `drawn on a page turned ${rotate}`);
    }
  });

  it('a page with /UserUnit reads at its printed size', async () => {
    const r = await applyOperation(await blank({ userUnit: 2 }), { kind: 'measure', page: 0, specs: [spec({ kind: 'distance', points: [{ x: 0, y: 100 }, { x: 144, y: 100 }], scale: paperScale('in', 2) })] });
    const rows = independent(r.bytes);
    assert.equal(rows[0]!.text, '4.00 in');
  });

  it('"paper" scale is resolved from the page itself', async () => {
    const r = await applyOperation(await blank({ userUnit: 3 }), { kind: 'measure', page: 0, specs: [spec({ kind: 'distance', points: [{ x: 0, y: 100 }, { x: 72, y: 100 }], scale: { unit: 'in', unitsPerPoint: 0, paper: true } })] });
    assert.equal(independent(r.bytes)[0]!.text, '3.00 in');
  });

  it('refuses what cannot be measured, with the reason', async () => {
    const b = await blank();
    const bad = async (s: MeasureSpec): Promise<unknown> => applyOperation(b, { kind: 'measure', page: 0, specs: [s] });
    await assert.rejects(bad(spec({ kind: 'distance', points: [{ x: 5, y: 5 }, { x: 5.2, y: 5 }] })), /too short/);
    await assert.rejects(bad(spec({ kind: 'distance', points: [{ x: 5, y: 5 }] })), /two points/);
    await assert.rejects(bad(spec({ kind: 'area', points: [{ x: 0, y: 0 }, { x: 10, y: 10 }, { x: 10, y: 0 }, { x: 0, y: 10 }] })), /cross each other/);
    await assert.rejects(bad(spec({ kind: 'area', points: [{ x: 0, y: 0 }, { x: 10, y: 10 }] })), /3 to 2000/);
    await assert.rejects(bad(spec({ kind: 'area', points: [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 20, y: 0 }] })), /no area/);
    await assert.rejects(bad(spec({ kind: 'distance', points: [{ x: 0, y: 0 }, { x: 50, y: 0 }], decimals: 9 })), /decimals/);
    await assert.rejects(bad(spec({ kind: 'distance', points: [{ x: 0, y: 0 }, { x: Number.NaN, y: 0 }] })), /not valid/);
    await assert.rejects(bad(spec({ kind: 'distance', points: [{ x: 0, y: 0 }, { x: 50, y: 0 }], scale: { unit: 'ft', unitsPerPoint: 0 } })), /scale is not valid/);
  });

  it('a measurement whose text no longer agrees with its geometry is reported, and Acrobat-style files are read', async () => {
    const r = await applyOperation(await blank(), { kind: 'measure', page: 0, specs: [spec({ kind: 'distance', points: [{ x: 0, y: 100 }, { x: 144, y: 100 }] })] });
    // another program scaled the points but left the text
    const doc = await PDFDocument.load(r.bytes);
    const annots = doc.getPage(0).node.lookup(PDFName.of('Annots')) as unknown as { lookup(i: number): { set(k: PDFName, v: unknown): void; lookup(k: PDFName): unknown } };
    const a = annots.lookup(0);
    a.set(PDFName.of('L'), doc.context.obj([0, 100, 288, 100]));
    const changed = new Uint8Array(await doc.save());
    const listed = listMeasurements(await PDFDocument.load(changed), [0]);
    assert.equal(listed[0]!.consistent, false);
    assert.equal(listed[0]!.written, '2.00 in');
    assert.equal(listed[0]!.computed, '4.00 in');
    // an annotation written by pikepdf in the layout other programs use (different C values and a precision of 3 digits)
    const py = path.join(dir, 'acro.py');
    const out = path.join(dir, 'acro.pdf');
    fs.writeFileSync(py, `
import pikepdf, sys
pdf = pikepdf.new(); pdf.add_blank_page(page_size=(612, 792))
nf = lambda u, c, d: pikepdf.Dictionary(Type=pikepdf.Name.NumberFormat, U=pikepdf.String(u), C=c, F=pikepdf.Name.D, D=d, FD=True)
m = pikepdf.Dictionary(Type=pikepdf.Name.Measure, Subtype=pikepdf.Name.RL, R=pikepdf.String('1 in = 1 m'), X=pikepdf.Array([nf('m', 1/72, 1000)]), D=pikepdf.Array([nf('m', 1, 1000)]), A=pikepdf.Array([nf('sq m', 1, 1000)]))
a = pikepdf.Dictionary(Type=pikepdf.Name.Annot, Subtype=pikepdf.Name.Line, Rect=[0,0,300,300], L=[10, 10, 154, 10], IT=pikepdf.Name.LineDimension, Contents=pikepdf.String('2.000 m'), Measure=m, F=4)
pdf.pages[0].Annots = pikepdf.Array([pdf.make_indirect(a)])
pdf.save(sys.argv[1])
`);
    assert.equal(spawnSync('python3', ['-I', py, out]).status, 0);
    const foreign = listMeasurements(await PDFDocument.load(new Uint8Array(fs.readFileSync(out))), [0]);
    assert.equal(foreign.length, 1);
    assert.equal(foreign[0]!.computed, '2.000 m');
    assert.equal(foreign[0]!.consistent, true);
    assert.equal(foreign[0]!.scale?.unit, 'm');
  });
});

describe('large shapes and the list file', () => {
  it('a 2000-corner outline is validated, written and read back quickly; the exact area of a regular polygon is checked', async () => {
    const N = 2000;
    const R = 250;
    const pts = Array.from({ length: N }, (_, i) => ({ x: 300 + R * Math.cos((2 * Math.PI * i) / N), y: 300 + R * Math.sin((2 * Math.PI * i) / N) }));
    const t0 = performance.now();
    const r = await applyOperation(await blank(), { kind: 'measure', page: 0, specs: [spec({ kind: 'area', points: pts, scale: paperScale('pt'), decimals: 3 })] });
    const listed = listMeasurements(await PDFDocument.load(r.bytes), [0]);
    const ms = performance.now() - t0;
    const exact = (N / 2) * R * R * Math.sin((2 * Math.PI) / N);
    assert.equal(listed[0]!.written, `${exact.toFixed(3)} sq pt`);
    assert.equal(listed[0]!.consistent, true);
    assert.ok(ms < 20_000, `${ms} ms`);
    console.log(`measure: 2000-corner area written and read back in ${ms.toFixed(0)} ms`);
  });

  it('the CSV neutralises text a spreadsheet could run and quotes commas', () => {
    const csv = measurementsCsv([{ id: '1 0', page: 2, kind: 'distance', points: [], value: 1.5, perimeter: null, unit: 'ft', written: '1.50 ft', computed: '1.50 ft', consistent: true, ratio: '1 in = 1, 2 ft', scale: null, author: '=cmd()', problems: [] }]);
    assert.match(csv, /^Page,Type,Value,Unit,Written,Outline length,Scale,Author,Consistent\r\n/);
    assert.ok(csv.includes('"1 in = 1, 2 ft"'));
    assert.ok(csv.includes("'=cmd()"));
    assert.ok(csv.includes('3,distance,1.5,ft,1.50 ft,'));
  });
});
