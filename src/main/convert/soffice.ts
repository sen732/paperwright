/**
 * Office documents to PDF through a LibreOffice installed on this computer (no network, nothing uploaded). It is run as a separate
 * process in "headless" mode with a private, throw-away profile that turns macros off and stops linked content from being fetched,
 * on a copy of the document placed in a private temporary folder that is deleted afterwards. The program is found, in this order, at
 * PAPERWRIGHT_SOFFICE, `<resources>/libreoffice/program/soffice(.exe)`, on the PATH, and in the usual install folders.
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const OFFICE_EXTENSIONS = ['doc', 'docx', 'dot', 'dotx', 'odt', 'ott', 'rtf', 'txt', 'html', 'htm', 'xls', 'xlsx', 'ods', 'csv', 'ppt', 'pptx', 'pps', 'ppsx', 'odp', 'odg', 'vsd', 'vsdx', 'pub'] as const;
export interface OfficeStatus {
  available: boolean;
  version: string;
  path: string;
  message: string;
}
export interface LocateOptions {
  env?: NodeJS.ProcessEnv;
  resourcesPath?: string;
  platform?: NodeJS.Platform;
}

const exe = (platform: NodeJS.Platform): string => (platform === 'win32' ? 'soffice.exe' : 'soffice');

export function locateSoffice(o: LocateOptions = {}): string | null {
  const env = o.env ?? process.env;
  const platform = o.platform ?? process.platform;
  const c: string[] = [];
  if (env.PAPERWRIGHT_SOFFICE) c.push(env.PAPERWRIGHT_SOFFICE);
  if (o.resourcesPath) c.push(path.join(o.resourcesPath, 'libreoffice', 'program', exe(platform)));
  for (const dir of (env.PATH ?? '').split(platform === 'win32' ? ';' : ':')) if (dir) c.push(path.join(dir, exe(platform)));
  if (platform === 'win32') {
    for (const base of [env.ProgramFiles, env['ProgramFiles(x86)']]) if (base) c.push(path.join(base, 'LibreOffice', 'program', 'soffice.exe'));
  } else if (platform === 'darwin') {
    c.push('/Applications/LibreOffice.app/Contents/MacOS/soffice');
  } else {
    c.push('/usr/bin/soffice', '/usr/local/bin/soffice', '/opt/libreoffice/program/soffice');
  }
  for (const f of c) {
    try {
      if (fs.statSync(f).isFile()) return f;
    } catch {
      /* not there */
    }
  }
  return null;
}

/**
 * Settings written into the throw-away profile: no macros, no updating of linked content, no start-up dialogs, and every web request
 * sent to a proxy that does not exist (port 9 on this computer, nothing listens), with no host exempted. LibreOffice reads its proxy
 * from org.openoffice.Inet/Settings; the Office.Common/Internet entries alone were not used, and on Windows converting an HTML file
 * fetched its linked style sheet from any host, this computer's own network address included (Windows acceptance, LibreOffice 26.8).
 */
export const profileSettings = (proxyPort = 9): string => `<?xml version="1.0" encoding="UTF-8"?>
<oor:items xmlns:oor="http://openoffice.org/2001/registry" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
<item oor:path="/org.openoffice.Office.Common/Security/Scripting"><prop oor:name="MacroSecurityLevel" oor:op="fuse"><value>3</value></prop></item>
<item oor:path="/org.openoffice.Office.Common/Security/Scripting"><prop oor:name="DisableMacrosExecution" oor:op="fuse"><value>true</value></prop></item>
<item oor:path="/org.openoffice.Office.Common/Misc"><prop oor:name="ShowTipOfTheDay" oor:op="fuse"><value>false</value></prop></item>
<item oor:path="/org.openoffice.Office.Common/Load"><prop oor:name="UpdateDocMode" oor:op="fuse"><value>0</value></prop></item>
<item oor:path="/org.openoffice.Office.Writer/Content/Update"><prop oor:name="Link" oor:op="fuse"><value>2</value></prop></item>
<item oor:path="/org.openoffice.Office.Calc/Content/Update"><prop oor:name="Link" oor:op="fuse"><value>2</value></prop></item>
<item oor:path="/org.openoffice.Office.Common/Internet"><prop oor:name="ProxyType" oor:op="fuse"><value>1</value></prop></item>
<item oor:path="/org.openoffice.Office.Common/Internet"><prop oor:name="ooInetHTTPProxyName" oor:op="fuse"><value>127.0.0.1</value></prop></item>
<item oor:path="/org.openoffice.Office.Common/Internet"><prop oor:name="ooInetHTTPProxyPort" oor:op="fuse"><value>${proxyPort}</value></prop></item>
<item oor:path="/org.openoffice.Office.Common/Internet"><prop oor:name="ooInetHTTPSProxyName" oor:op="fuse"><value>127.0.0.1</value></prop></item>
<item oor:path="/org.openoffice.Office.Common/Internet"><prop oor:name="ooInetHTTPSProxyPort" oor:op="fuse"><value>${proxyPort}</value></prop></item>
<item oor:path="/org.openoffice.Inet/Settings"><prop oor:name="ooInetProxyType" oor:op="fuse"><value>1</value></prop></item>
<item oor:path="/org.openoffice.Inet/Settings"><prop oor:name="ooInetNoProxy" oor:op="fuse"><value></value></prop></item>
<item oor:path="/org.openoffice.Inet/Settings"><prop oor:name="ooInetHTTPProxyName" oor:op="fuse"><value>127.0.0.1</value></prop></item>
<item oor:path="/org.openoffice.Inet/Settings"><prop oor:name="ooInetHTTPProxyPort" oor:op="fuse"><value>${proxyPort}</value></prop></item>
<item oor:path="/org.openoffice.Inet/Settings"><prop oor:name="ooInetHTTPSProxyName" oor:op="fuse"><value>127.0.0.1</value></prop></item>
<item oor:path="/org.openoffice.Inet/Settings"><prop oor:name="ooInetHTTPSProxyPort" oor:op="fuse"><value>${proxyPort}</value></prop></item>
</oor:items>
`;

/** Stops the program and every program it started (LibreOffice's launcher starts the real program as a child). */
function killTree(child: ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined) return;
  try {
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, shell: false });
    else process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      /* already gone */
    }
  }
}

function run(binary: string, args: string[], o: { signal?: AbortSignal; timeoutMs: number; env?: NodeJS.ProcessEnv; cwd?: string }): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    if (o.signal?.aborted) return reject(new Error('The conversion was cancelled.'));
    let child: ChildProcess;
    try {
      child = spawn(binary, args, { shell: false, windowsHide: true, detached: process.platform !== 'win32', env: o.env ?? process.env, cwd: o.cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      return reject(e instanceof Error ? e : new Error('The converter could not be started.'));
    }
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const timer = setTimeout(() => {
      killTree(child);
      reject(new Error('The conversion took too long and was stopped.'));
    }, o.timeoutMs);
    const onAbort = (): void => {
      killTree(child);
      clearTimeout(timer);
      reject(new Error('The conversion was cancelled.'));
    };
    o.signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout?.on('data', (b: Buffer) => out.length < 1000 && out.push(b));
    child.stderr?.on('data', (b: Buffer) => err.length < 1000 && err.push(b));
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

/**
 * The program that answers "--version". On Windows soffice.exe is a window program: asked for its version it opens a console window
 * that waits for Enter, so the check never finished and an installed LibreOffice was reported as not starting (Windows acceptance,
 * LibreOffice 26.8). Its console twin soffice.com, installed next to it, prints the version and exits.
 */
export function versionProgram(binary: string, platform: NodeJS.Platform = process.platform, exists: (file: string) => boolean = isFile): string {
  if (platform !== 'win32' || !/\.exe$/i.test(binary)) return binary;
  const twin = binary.replace(/\.exe$/i, '.com');
  return exists(twin) ? twin : binary;
}

function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

export async function officeStatus(o: LocateOptions = {}): Promise<OfficeStatus> {
  const binary = locateSoffice(o);
  if (!binary) return { available: false, version: '', path: '', message: 'No office converter was found. Install LibreOffice (free) to convert Word, Excel, PowerPoint and similar files, or place it in the "libreoffice" folder of the application, then reopen this window.' };
  try {
    const v = await run(versionProgram(binary, o.platform ?? process.platform), ['--version'], { timeoutMs: 60_000 });
    return { available: true, version: /LibreOffice\s+([\d.]+)/i.exec(v.stdout)?.[1] ?? '', path: binary, message: '' };
  } catch (e) {
    return { available: false, version: '', path: binary, message: `The office converter could not be started: ${e instanceof Error ? e.message : 'unknown error'}` };
  }
}

export async function officeToPdf(bytes: Uint8Array, extension: string, o: LocateOptions & { signal?: AbortSignal; timeoutMs?: number; /** Test hook: where the dead-end proxy lives. */ proxyPort?: number } = {}): Promise<Uint8Array> {
  const ext = extension.toLowerCase().replace(/^\./, '');
  if (!(OFFICE_EXTENSIONS as readonly string[]).includes(ext)) throw new Error(`Files of type .${ext.slice(0, 10)} are not converted.`);
  if (bytes.length === 0 || bytes.length > 200 * 1024 * 1024) throw new Error('The file is empty or too large.');
  const binary = locateSoffice(o);
  if (!binary) throw new Error((await officeStatus(o)).message);
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'paperwright-office-'));
  try {
    const profile = path.join(dir, 'profile');
    await fs.promises.mkdir(path.join(profile, 'user'), { recursive: true });
    await fs.promises.writeFile(path.join(profile, 'user', 'registrymodifications.xcu'), profileSettings(o.proxyPort));
    const input = path.join(dir, `input.${ext}`);
    await fs.promises.writeFile(input, bytes);
    const outDir = path.join(dir, 'out');
    await fs.promises.mkdir(outDir);
    const r = await run(binary, ['--headless', '--norestore', '--nologo', '--nolockcheck', '--nodefault', '--nofirststartwizard', `-env:UserInstallation=${pathToFileURL(profile).href}`, '--convert-to', 'pdf', '--outdir', outDir, input], { signal: o.signal, timeoutMs: o.timeoutMs ?? 240_000, cwd: dir });
    const made = path.join(outDir, 'input.pdf');
    let data: Buffer;
    try {
      data = await fs.promises.readFile(made);
    } catch {
      throw new Error(`The converter could not read this file${r.code ? ` (code ${r.code})` : ''}. It may be damaged, password protected or in a format it does not support.`);
    }
    if (data.length < 8 || data.subarray(0, 5).toString('latin1') !== '%PDF-') throw new Error('The converter did not produce a PDF.');
    return new Uint8Array(data);
  } finally {
    // On Windows a process that was just stopped (Cancel, time limit) can hold its files for a moment: retry, and never let a
    // leftover temporary folder replace the real outcome (a cancelled conversion was reported as "EBUSY ... unlink").
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => undefined);
  }
}
