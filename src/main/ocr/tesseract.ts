/**
 * The local recognition engine: a Tesseract executable on this computer, run as a separate process with fixed arguments (never
 * through a shell), on pictures written to a private temporary folder that is removed afterwards. Nothing leaves the computer and
 * no network is used. The executable is looked for in this order: the path in PAPERWRIGHT_TESSERACT, a copy shipped with the
 * application (`<resources>/ocr`), the PATH, then the usual install places. Languages are the ones whose data files are installed
 * next to it (its `tessdata` folder, or TESSDATA_PREFIX).
 */

import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface EngineStatus {
  available: boolean;
  version: string;
  path: string;
  languages: string[];
  /** Orientation and script detection data (`osd`) is installed. */
  orientation: boolean;
  message: string;
}

export interface LocateOptions {
  env?: NodeJS.ProcessEnv;
  /** The application's resources folder (a copy shipped with the application is `<resourcesPath>/ocr`). */
  resourcesPath?: string;
  platform?: NodeJS.Platform;
}

const exe = (platform: NodeJS.Platform): string => (platform === 'win32' ? 'tesseract.exe' : 'tesseract');

export function locateTesseract(o: LocateOptions = {}): string | null {
  const env = o.env ?? process.env;
  const platform = o.platform ?? process.platform;
  const candidates: string[] = [];
  if (env.PAPERWRIGHT_TESSERACT) candidates.push(env.PAPERWRIGHT_TESSERACT);
  if (o.resourcesPath) candidates.push(path.join(o.resourcesPath, 'ocr', exe(platform)));
  for (const dir of (env.PATH ?? '').split(platform === 'win32' ? ';' : ':')) if (dir) candidates.push(path.join(dir, exe(platform)));
  if (platform === 'win32') {
    for (const base of [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs')]) if (base) candidates.push(path.join(base, 'Tesseract-OCR', 'tesseract.exe'));
  } else {
    candidates.push('/usr/bin/tesseract', '/usr/local/bin/tesseract', '/opt/homebrew/bin/tesseract');
  }
  for (const c of candidates) {
    try {
      if (fs.statSync(c).isFile()) return c;
    } catch {
      /* not there */
    }
  }
  return null;
}

/** The environment for a run: a `tessdata` folder next to the executable is used unless the user set one. */
function runEnv(binary: string, base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, OMP_THREAD_LIMIT: '1' };
  if (!base.TESSDATA_PREFIX) {
    const local = path.join(path.dirname(binary), 'tessdata');
    if (fs.existsSync(local)) env.TESSDATA_PREFIX = local;
  }
  return env;
}

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function run(binary: string, args: string[], o: { env: NodeJS.ProcessEnv; signal?: AbortSignal; timeoutMs: number; cwd?: string }): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    if (o.signal?.aborted) return reject(new Error('Recognition was cancelled.'));
    let child: ChildProcess;
    try {
      child = spawn(binary, args, { shell: false, windowsHide: true, env: o.env, cwd: o.cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      return reject(e instanceof Error ? e : new Error('The recognition engine could not be started.'));
    }
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let size = 0;
    const kill = (): void => {
      child.kill('SIGKILL');
    };
    const timer = setTimeout(() => {
      kill();
      reject(new Error('Recognition of the page took too long and was stopped.'));
    }, o.timeoutMs);
    const onAbort = (): void => {
      kill();
      clearTimeout(timer);
      reject(new Error('Recognition was cancelled.'));
    };
    o.signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout?.on('data', (b: Buffer) => {
      size += b.length;
      if (size > 200 * 1024 * 1024) kill();
      else out.push(b);
    });
    child.stderr?.on('data', (b: Buffer) => err.push(b));
    child.on('error', (e) => {
      clearTimeout(timer);
      o.signal?.removeEventListener('abort', onAbort);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      o.signal?.removeEventListener('abort', onAbort);
      resolve({ code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') });
    });
  });
}

export async function engineStatus(o: LocateOptions = {}): Promise<EngineStatus> {
  const binary = locateTesseract(o);
  const none = (message: string): EngineStatus => ({ available: false, version: '', path: '', languages: [], orientation: false, message });
  if (!binary) {
    return none('No recognition engine was found. Install Tesseract (it is free and runs offline) or place it in the "ocr" folder of the application, then reopen this window.');
  }
  const env = runEnv(binary, o.env ?? process.env);
  try {
    const v = await run(binary, ['--version'], { env, timeoutMs: 15000 });
    const l = await run(binary, ['--list-langs'], { env, timeoutMs: 15000 });
    const version = /tesseract\s+v?([\d.]+(?:[-\w.]*)?)/i.exec(v.stdout + v.stderr)?.[1] ?? '';
    const all = l.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => /^[A-Za-z0-9_]{2,30}$/.test(s) && !/^(List|of)$/i.test(s));
    const languages = all.filter((x) => x !== 'osd');
    if (languages.length === 0) return { ...none('The recognition engine has no language data installed.'), path: binary, version };
    return { available: true, version, path: binary, languages, orientation: all.includes('osd'), message: '' };
  } catch (e) {
    return none(`The recognition engine could not be started: ${e instanceof Error ? e.message : 'unknown error'}`);
  }
}

export interface RecognizeOptions extends LocateOptions {
  languages: string[];
  /** Page segmentation: 3 automatic, 4 a single column, 6 a single block, 11 sparse text. */
  psm: number;
  dpi: number;
  signal?: AbortSignal;
  timeoutMs?: number;
}

const ALLOWED_PSM = new Set([1, 3, 4, 6, 11, 12]);

async function withPicture<T>(png: Uint8Array, use: (file: string, dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'paperwright-ocr-'));
  try {
    const file = path.join(dir, 'page.png');
    await fs.promises.writeFile(file, png);
    return await use(file, dir);
  } finally {
    // On Windows a process that was just stopped (Cancel, time limit) can hold its files for a moment: retry, and never let a
    // leftover temporary folder replace the real outcome (a cancelled conversion was reported as "EBUSY ... unlink").
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => undefined);
  }
}

export function checkLanguages(languages: string[], installed: string[]): string {
  if (!Array.isArray(languages) || languages.length === 0 || languages.length > 6) throw new Error('Choose between one and six languages.');
  for (const l of languages) {
    if (!/^[A-Za-z0-9_]{2,30}$/.test(l) || !installed.includes(l)) throw new Error(`The language "${String(l).slice(0, 30)}" is not installed.`);
  }
  return [...new Set(languages)].join('+');
}

/** Recognizes one picture and returns Tesseract's TSV (every word with its box and confidence). */
export async function recognizePicture(png: Uint8Array, o: RecognizeOptions): Promise<string> {
  const status = await engineStatus(o);
  if (!status.available) throw new Error(status.message);
  const langs = checkLanguages(o.languages, status.languages);
  if (!ALLOWED_PSM.has(o.psm)) throw new Error('That page layout mode is not available.');
  if (!Number.isInteger(o.dpi) || o.dpi < 70 || o.dpi > 1200) throw new Error('The resolution must be 70 to 1200 dpi.');
  if (png.length === 0 || png.length > 200 * 1024 * 1024) throw new Error('The picture is empty or too large.');
  const env = runEnv(status.path, o.env ?? process.env);
  return withPicture(png, async (file, dir) => {
    // The word table is asked for with -c, not with the `tsv` config file: a language folder without a `configs` folder (language
    // files downloaded on their own and named by TESSDATA_PREFIX) made Tesseract print plain text instead, which then read as
    // "no words found" (Windows acceptance).
    const args = [file, 'stdout', '-l', langs, '--psm', String(o.psm), '--dpi', String(o.dpi), '-c', 'tessedit_create_tsv=1', '-c', 'tessedit_create_txt=0'];
    const r = await run(status.path, args, { env, signal: o.signal, timeoutMs: o.timeoutMs ?? 180000, cwd: dir });
    if (r.code !== 0) throw new Error(`The recognition engine failed (code ${r.code}): ${r.stderr.trim().split('\n').pop() ?? ''}`.slice(0, 300));
    if (!/^level\tpage_num\t/.test(r.stdout)) throw new Error('The recognition engine did not return word positions, so no text was added. Check the Tesseract installation.');
    return r.stdout;
  });
}

export interface Orientation {
  /** Clockwise turns of 90° that make the page upright: 0, 90, 180 or 270. */
  rotate: number;
  confidence: number;
  script: string;
}

/** Orientation and script of a picture (needs the `osd` data). `null` when it cannot be told (little text). */
export async function detectOrientation(png: Uint8Array, o: LocateOptions & { signal?: AbortSignal; timeoutMs?: number }): Promise<Orientation | null> {
  const status = await engineStatus(o);
  if (!status.available || !status.orientation) return null;
  const env = runEnv(status.path, o.env ?? process.env);
  return withPicture(png, async (file, dir) => {
    const r = await run(status.path, [file, 'stdout', '--psm', '0', '-l', 'osd'], { env, signal: o.signal, timeoutMs: o.timeoutMs ?? 60000, cwd: dir });
    const text = r.stdout + r.stderr;
    const rotate = /Rotate:\s*(\d+)/.exec(text)?.[1];
    const conf = /Orientation confidence:\s*([\d.]+)/.exec(text)?.[1];
    if (rotate === undefined || conf === undefined || r.code !== 0) return null;
    return { rotate: Number(rotate), confidence: Number(conf), script: /Script:\s*(\w+)/.exec(text)?.[1] ?? '' };
  });
}
