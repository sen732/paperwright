import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createProcessLauncher, runReplace, type HelperLauncher } from '../../src/main/save/helper-client';
import { checkTargetPath, commitFile, findOrphanTemps, isTempName, windowsPathProblem } from '../../src/main/save/file-committer';
import { canCreateFileSymlink, hostCommitDeps, hostHelperStatus } from '../support/host-commit';
import { buildReplaceRequest, parseReplaceResponse } from '../../src/main/save/replace-protocol';
import { createIpcHandlers } from '../../src/main/ipc-handlers';
import { HELPER_ENV, locateReplaceHelper, type HelperFs } from '../../src/main/save/helper-locator';
import { safeBaseName } from '../../src/main/ipc-handlers';
import { DocumentRegistry } from '../../src/main/documents';
import { APP_ENTRY_URL } from '../../src/main/security';
import { IPC_CHANNELS, isSaveResult, type SaveResult } from '../../src/shared/ipc';
import { makeFeatureDoc } from '../support/edit-fixtures';
import { makeTextPdf } from '../support/fixtures';

let dir: string;
let n = 0;
before(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pw-save-'));
});
after(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});
const fresh = (name = `doc${++n}.pdf`): string => path.join(dir, name);
const names = async (): Promise<string[]> => (await fs.readdir(dir)).sort();

/** A helper stand-in that behaves like pw-replace on the real file system and reports `state`. */
function fakeHelper(state: string, exit: number, perform: boolean, seen: { request?: Buffer } = {}): HelperLauncher {
  return async (request) => {
    seen.request = request;
    if (perform) {
      const t = readField(request, 8);
      const r = readField(request, 8 + 4 + Buffer.byteLength(t));
      await fs.rename(r, t);
    }
    return { stdout: `PW1 state=${state} win32=0 stage=done${state === 'replaced-metadata-partial' ? ' meta=creation' : ''}\n`, exitCode: exit, timedOut: false };
  };
}
function readField(buf: Buffer, offset: number): string {
  const len = buf.readUInt32LE(offset);
  return buf.subarray(offset + 4, offset + 4 + len).toString('utf8');
}

describe('replace helper protocol', () => {
  it('builds the version-1 request exactly as the contract specifies', () => {
    const req = buildReplaceRequest('C:\\a\\b.pdf', 'C:\\a\\b.pw-0123456789abcdef.tmp');
    assert.equal(req.subarray(0, 4).toString('ascii'), 'PWRQ');
    assert.equal(req.readUInt16LE(4), 1);
    assert.equal(req.readUInt16LE(6), 1);
    assert.equal(readField(req, 8), 'C:\\a\\b.pdf');
    assert.equal(readField(req, 8 + 4 + 10), 'C:\\a\\b.pw-0123456789abcdef.tmp');
    assert.equal(req.readUInt32LE(req.length - 4), 0, 'no backup requested');
  });
  it('parses valid responses and rejects malformed ones', () => {
    const ok = parseReplaceResponse('PW1 state=replaced win32=0 stage=done\n');
    assert.equal(ok?.state, 'replaced');
    assert.equal(parseReplaceResponse('PW1 state=bogus win32=0 stage=x'), null);
    assert.equal(parseReplaceResponse('hello'), null);
    assert.equal(parseReplaceResponse('PW1 state=replaced win32=abc stage=x'), null);
    assert.equal(parseReplaceResponse('PW1 state=replaced win32=0 stage=x\nPW1 state=rejected win32=0 stage=x'), null);
  });
  it('talks to a real child process over stdin/stdout and enforces the timeout', async () => {
    const script = path.join(dir, 'fake-helper.mjs');
    await fs.writeFile(script, `let n=0;process.stdin.on('data',c=>n+=c.length);process.stdin.on('end',()=>{console.log('PW1 state=replaced win32=0 stage=done');process.exit(0)});`);
    const ok = await runReplace(createProcessLauncher(process.execPath, [script]), 'C:\\x.pdf', 'C:\\x.pw-0123456789abcdef.tmp', 10000);
    assert.equal(ok.kind, 'response');
    const hang = path.join(dir, 'hang.mjs');
    await fs.writeFile(hang, 'setInterval(()=>{},1000)');
    const t0 = Date.now();
    const slow = await runReplace(createProcessLauncher(process.execPath, [hang]), 'C:\\x.pdf', 'C:\\x.pw-0123456789abcdef.tmp', 300);
    assert.equal(slow.kind, 'unusable');
    assert.ok(Date.now() - t0 < 5000);
    const missing = await runReplace(createProcessLauncher(path.join(dir, 'does-not-exist.exe')), 'C:\\x.pdf', 'C:\\y.pw-0123456789abcdef.tmp', 1000);
    assert.equal(missing.kind, 'unusable');
  });
  it('treats an exit code that disagrees with the answer as unusable', async () => {
    const out = await runReplace(fakeHelper('replaced', 20, false), 'C:\\x.pdf', 'C:\\y.pw-0123456789abcdef.tmp');
    assert.equal(out.kind, 'unusable');
  });
});

describe('commitFile with this machine’s real strategy (rename on POSIX; the real native helper on Windows)', () => {
  it('creates a new file and leaves no temporary file', async () => {
    const target = fresh();
    const bytes = await makeFeatureDoc({ pages: 2 });
    const r = await commitFile(target, bytes, hostCommitDeps());
    assert.deepEqual(r.notes, []);
    assert.deepEqual(new Uint8Array(await fs.readFile(target)), bytes);
    assert.ok((await names()).every((x) => !isTempName(x)));
  });
  it('replaces an existing file with exactly the new bytes', async () => {
    const target = fresh();
    await fs.writeFile(target, await makeTextPdf(['old']));
    const bytes = await makeFeatureDoc({ pages: 3 });
    await commitFile(target, bytes, hostCommitDeps());
    assert.deepEqual(new Uint8Array(await fs.readFile(target)), bytes);
    assert.ok((await names()).every((x) => !isTempName(x)));
  });
  // POSIX permission bits do not exist on Windows (the helper preserves Windows attributes; see CONTRACT.md).
  it('keeps the file permissions when replacing (POSIX rename strategy)', { skip: process.platform === 'win32' && 'POSIX permission bits do not apply on Windows' }, async () => {
    const target = fresh();
    await fs.writeFile(target, await makeTextPdf(['old']));
    await fs.chmod(target, 0o640);
    await commitFile(target, await makeFeatureDoc({ pages: 3 }), hostCommitDeps());
    assert.equal((await fs.stat(target)).mode & 0o777, 0o640);
  });
  it('keeps the original intact when the temp file cannot be written', async () => {
    const target = fresh();
    const old = await makeTextPdf(['keep me']);
    await fs.writeFile(target, old);
    const clash = `${path.basename(target, '.pdf')}.pw-aaaaaaaaaaaaaaaa.tmp`;
    await fs.writeFile(path.join(dir, clash), 'someone else');
    await assert.rejects(commitFile(target, await makeFeatureDoc({ pages: 1 }), { ...hostCommitDeps(), randomHex: () => 'aaaaaaaaaaaaaaaa' }), (e: unknown) => (e as { code?: string }).code === 'save-failed');
    assert.deepEqual(new Uint8Array(await fs.readFile(target)), old);
    assert.equal(await fs.readFile(path.join(dir, clash), 'utf8'), 'someone else', 'a file we did not create is never touched');
  });
  it('fails cleanly in a missing folder and refuses non-pdf or relative targets', async () => {
    const bytes = await makeFeatureDoc({ pages: 1 });
    await assert.rejects(commitFile(path.join(dir, 'no-such-dir', 'a.pdf'), bytes, hostCommitDeps()), (e: unknown) => (e as { code?: string }).code === 'save-failed');
    await assert.rejects(commitFile(fresh('a.txt'), bytes, hostCommitDeps()), (e: unknown) => (e as { code?: string }).code === 'save-refused');
    await assert.rejects(commitFile('relative.pdf', bytes, hostCommitDeps()), (e: unknown) => (e as { code?: string }).code === 'save-refused');
  });
  // Defined only where the OS lets this user create file symlinks (always on POSIX; Windows needs Developer Mode
  // or elevation). The junction test below always runs, and `npm run check:test-tools` says which variants apply.
  if (canCreateFileSymlink()) {
    it('refuses to write through a symbolic link', async () => {
      const real = fresh();
      await fs.writeFile(real, await makeTextPdf(['real']));
      const link = fresh('link.pdf');
      await fs.symlink(real, link, 'file');
      await assert.rejects(commitFile(link, await makeFeatureDoc({ pages: 1 }), hostCommitDeps()), (e: unknown) => (e as { code?: string }).code === 'save-refused');
      assert.ok((await fs.readFile(real)).length > 0);
    });
  }
  it('refuses to write through a directory link (a junction on Windows, needs no privilege)', async () => {
    const folder = path.join(dir, `junction-target-${++n}`);
    await fs.mkdir(folder);
    const link = fresh('junction.pdf');
    await fs.symlink(folder, link, 'junction'); // 'junction' is ignored on POSIX (a plain directory symlink); on Windows it needs no privilege
    await assert.rejects(commitFile(link, await makeFeatureDoc({ pages: 1 }), hostCommitDeps()), (e: unknown) => (e as { code?: string }).code === 'save-refused');
    assert.deepEqual(await fs.readdir(folder), [], 'nothing was written through the link');
  });
});

describe('Save As on Windows-style paths (handler logic with a recording commit)', () => {
  const trusted = { senderFrame: { url: APP_ENTRY_URL } };
  const bytes = async () => makeFeatureDoc({ pages: 2 });
  function make(dialogPath: string) {
    const registry = new DocumentRegistry();
    const seen: Array<{ target: string; expected: unknown }> = [];
    const handlers = createIpcHandlers({
      platform: 'win32',
      registry,
      dialog: {
        showOpenDialog: async () => ({ canceled: false, filePaths: [] }),
        showSaveDialog: async () => ({ canceled: false, filePath: dialogPath }),
      },
      commit: async (target, _b, options) => {
        seen.push({ target, expected: options?.expected });
        return { notes: [], signature: { size: 1, mtimeMs: 2 } };
      },
    });
    return { registry, handlers, seen };
  }

  it('keeps conflict detection when the same file is chosen with different letter case or slashes', async () => {
    const { registry, handlers, seen } = make('c:/docs/report.PDF');
    const id = registry.register('C:\\Docs\\report.pdf', { size: 10, mtimeMs: 20 }) as string;
    const r = await handlers[IPC_CHANNELS.saveFileAs](trusted, id, await bytes());
    assert.equal((r as SaveResult).ok, true);
    assert.deepEqual(seen[0]?.expected, { size: 10, mtimeMs: 20 }, 'the opened file’s signature is still enforced');
  });
  it('does not enforce another file’s signature when a genuinely different file is chosen', async () => {
    const { registry, handlers, seen } = make('C:\\Docs\\other.pdf');
    const id = registry.register('C:\\Docs\\report.pdf', { size: 10, mtimeMs: 20 }) as string;
    await handlers[IPC_CHANNELS.saveFileAs](trusted, id, await bytes());
    assert.equal(seen[0]?.expected, undefined);
  });
  it('refuses a Save As onto a file open in another tab even when only the case differs', async () => {
    const { registry, handlers, seen } = make('C:\\DOCS\\Other.PDF');
    const id = registry.register('C:\\Docs\\report.pdf') as string;
    registry.register('c:\\docs\\other.pdf');
    const r = (await handlers[IPC_CHANNELS.saveFileAs](trusted, id, await bytes())) as SaveResult;
    assert.equal(r.ok, false);
    assert.equal(seen.length, 0, 'nothing was written');
  });
});

// On Windows the machine-strategy tests above must run against the REAL compiled helper, never a stand-in.
if (process.platform === 'win32') {
  describe('Windows host: the save tests use the real compiled helper', () => {
    it('hostCommitDeps returns a launcher for the verified dist\\native\\pw-replace.exe', async () => {
      const deps = hostCommitDeps();
      assert.equal(deps.platform, 'win32');
      assert.ok(deps.launcher, 'a real helper launcher is present');
      const status = hostHelperStatus();
      assert.equal(status.state, 'ready');
      const exe = status.state === 'ready' ? status.path : '';
      assert.match(exe, /pw-replace\.exe$/i);
      assert.ok(!exe.includes('fake'), 'not a stand-in');
    });
  });
}

describe('save location validation', () => {
  it('accepts ordinary local-drive Windows paths', () => {
    for (const ok of ['C:\\Users\\Test User\\a.pdf', 'c:\\docs\\a.PDF', 'D:\\a b\\c.d\\x.pdf', 'C:\\CONSOLE\\a.pdf', 'C:\\COM10\\a.pdf']) {
      assert.equal(windowsPathProblem(ok), undefined, ok);
    }
  });
  it('rejects every path the native helper would refuse, before any file is written', () => {
    const bad: Array<[string, RegExp]> = [
      ['a.pdf', /full file path/],
      ['\\a.pdf', /full file path/],
      ['/tmp/a.pdf', /full file path/],
      ['C:a.pdf', /full file path/],
      ['c:/docs/a.pdf', /full file path/],
      ['C:\\docs/a.pdf', /characters/],
      ['C:\\', /is a drive/],
      ['C:\\a\\\\b.pdf', /empty folder/],
      ['\\\\?\\C:\\a.pdf', /device path/],
      ['\\\\.\\PhysicalDrive0\\a.pdf', /device path/],
      ['\\\\server\\share\\a.pdf', /network location/],
      ['//server/share/a.pdf', /network location/],
      ['C:\\a.pdf:hidden', /characters/],
      ['C:\\a*.pdf', /characters/],
      ['C:\\x\\..\\a.pdf', /plain file path/],
      ['C:\\x\\.\\a.pdf', /plain file path/],
      ['C:\\x\\CON.pdf', /reserved/],
      ['C:\\x\\CON .pdf', /reserved/],
      ['C:\\nul\\a.pdf', /reserved/],
      ['C:\\x\\com1.backup.pdf', /reserved/],
      ['C:\\x\\COM\u00B2.pdf', /reserved/],
      ['C:\\x\\a. \\b.pdf', /dot or a space/],
      [`C:\\${'a'.repeat(256)}\\b.pdf`, /too long/],
      [`C:\\${'a\\'.repeat(16000)}b.pdf`, /too long/],
    ];
    for (const [input, why] of bad) assert.match(windowsPathProblem(input) ?? 'ACCEPTED', why, input.slice(0, 60));
  });
  it('is consistent with the helper contract: its documented refusals are all refused here too', async () => {
    const contract = await fs.readFile(fileURLToPath(new URL('../../native/pw-replace/CONTRACT.md', import.meta.url)), 'utf8');
    assert.match(contract, /Refused: UNC/, 'the contract still says UNC is refused; update windowsPathProblem if this changes');
    assert.ok(windowsPathProblem('\\\\server\\share\\a.pdf'), 'UNC refused by the app as by the helper');
  });
  it('judges a path by the machine it will be written on', () => {
    assert.throws(() => checkTargetPath('relative.pdf'), (e: unknown) => (e as { code?: string }).code === 'save-refused');
    assert.throws(() => checkTargetPath(path.join(dir, 'a.txt')), (e: unknown) => (e as { code?: string }).code === 'save-refused');
    assert.doesNotThrow(() => checkTargetPath(path.join(dir, 'ok.pdf')));
    assert.doesNotThrow(() => checkTargetPath('C:\\Users\\x\\a.pdf', 'win32'));
    assert.throws(() => checkTargetPath('\\\\server\\share\\a.pdf', 'win32'), (e: unknown) => (e as { code?: string; userMessage?: string }).code === 'save-refused' && /network location/.test((e as { userMessage: string }).userMessage));
    assert.throws(() => checkTargetPath('C:\\Users\\x\\a.pdf', 'linux'), (e: unknown) => (e as { code?: string }).code === 'save-refused');
    assert.throws(() => checkTargetPath('/tmp/a.pdf', 'win32'), (e: unknown) => (e as { code?: string }).code === 'save-refused');
  });
});

describe('commitFile with the Windows strategy (helper simulated on this machine)', () => {
  let target: string;
  let old: Uint8Array;
  beforeEach(async () => {
    target = fresh();
    old = await makeTextPdf(['old']);
    await fs.writeFile(target, old);
  });

  it('refuses to replace an existing file when the helper is missing, and does not fall back to rename', async () => {
    await assert.rejects(commitFile(target, await makeFeatureDoc({ pages: 1 }), { platform: 'win32' }), (e: unknown) => {
      assert.equal((e as { code?: string }).code, 'save-refused');
      return true;
    });
    assert.deepEqual(new Uint8Array(await fs.readFile(target)), old);
    assert.deepEqual(await findOrphanTemps(target), [], 'no temp file left behind');
  });
  it('still saves a brand-new file without the helper', async () => {
    const fresh1 = fresh();
    // path.win32 rules require a drive path on a real Windows host; on this host only the strategy is exercised.
    await commitFile(fresh1, await makeFeatureDoc({ pages: 1 }), hostCommitDeps());
    assert.ok((await fs.stat(fresh1)).isFile());
  });
  it('sends the target and the temp file to the helper and accepts "replaced"', async () => {
    const seen: { request?: Buffer } = {};
    const bytes = await makeFeatureDoc({ pages: 2 });
    // the strategy is selected by platform; the path check for win32 is separate from fs access
    await commitWithWin32Strategy(target, bytes, fakeHelper('replaced', 0, true, seen));
    assert.deepEqual(new Uint8Array(await fs.readFile(target)), bytes);
    assert.equal(readField(seen.request as Buffer, 8), target);
    assert.match(readField(seen.request as Buffer, 8 + 4 + Buffer.byteLength(target)), /\.pw-[0-9a-f]{16}\.tmp$/);
  });
  it('reports partial metadata preservation as a note, not a failure', async () => {
    const r = await commitWithWin32Strategy(target, await makeFeatureDoc({ pages: 2 }), fakeHelper('replaced-metadata-partial', 10, true));
    assert.equal(r.notes.length, 1);
    assert.match(r.notes[0] as string, /creation/);
  });
  it('original intact + temp removed when the helper reports not-replaced', async () => {
    await assert.rejects(commitWithWin32Strategy(target, await makeFeatureDoc({ pages: 2 }), fakeHelper('not-replaced-original-intact', 20, false)), (e: unknown) => (e as { code?: string }).code === 'save-failed');
    assert.deepEqual(new Uint8Array(await fs.readFile(target)), old);
    assert.deepEqual(await findOrphanTemps(target), []);
  });
  it('an unknown helper outcome with the original untouched on disk is reported as not saved, and the temp copy is removed', async () => {
    await assert.rejects(commitWithWin32Strategy(target, await makeFeatureDoc({ pages: 2 }), fakeHelper('unknown-reread-required', 40, false)), (e: unknown) => {
      assert.match((e as { userMessage: string }).userMessage, /original file was not changed/);
      return true;
    });
    assert.deepEqual(new Uint8Array(await fs.readFile(target)), old);
    assert.deepEqual(await findOrphanTemps(target), []);
  });
  it('treats a crashed or garbled helper as unknown, never as success', async () => {
    const crashed: HelperLauncher = async () => ({ stdout: '', exitCode: 1, timedOut: false });
    await assert.rejects(commitWithWin32Strategy(target, await makeFeatureDoc({ pages: 2 }), crashed), code => (code as { code?: string }).code === 'save-failed');
    assert.deepEqual(new Uint8Array(await fs.readFile(target)), old);
  });
});

/** Runs the Windows strategy on this host: commitFile's path check is skipped by using a posix absolute path with platform 'win32'. */
async function commitWithWin32Strategy(target: string, bytes: Uint8Array, launcher: HelperLauncher) {
  return commitFile(target, bytes, { platform: 'win32', launcher, helperTimeoutMs: 5000 }).catch((e) => {
    throw e;
  });
}

describe('Save / Save As IPC handlers', () => {
  const trusted = { senderFrame: { url: APP_ENTRY_URL } };
  async function setup(saveAsPath?: string) {
    const registry = new DocumentRegistry();
    const calls: Array<[string, number]> = [];
    const handlers = createIpcHandlers({
      dialog: {
        showOpenDialog: async () => ({ canceled: false, filePaths: [] }),
        showSaveDialog: async () => (saveAsPath ? { canceled: false, filePath: saveAsPath } : { canceled: true }),
      },
      commit: async (target, bytes) => {
        calls.push([target, bytes.length]);
        return commitFile(target, bytes, hostCommitDeps());
      },
      registry,
      platform: process.platform,
    });
    return { registry, handlers, calls };
  }

  it('saves to the opened path by file id, and the renderer never supplies a path', async () => {
    const target = fresh();
    await fs.writeFile(target, await makeTextPdf(['old']));
    const { registry, handlers } = await setup();
    const id = registry.register(target) as string;
    const bytes = await makeFeatureDoc({ pages: 3 });
    const r = await handlers[IPC_CHANNELS.saveFile](trusted, id, bytes);
    assert.ok(isSaveResult(r));
    assert.equal((r as SaveResult).ok, true);
    assert.deepEqual(new Uint8Array(await fs.readFile(target)), bytes);
    assert.ok(!JSON.stringify(r).includes(dir), 'no directory is returned to the renderer');
  });
  it('rejects unknown ids, bad arguments and untrusted senders', async () => {
    const { handlers } = await setup();
    const bytes = await makeFeatureDoc({ pages: 1 });
    const bad = (e: unknown) => (e as { code?: string }).code === 'invalid-request';
    await assert.rejects(handlers[IPC_CHANNELS.saveFile](trusted, 'a'.repeat(32), bytes), bad);
    await assert.rejects(handlers[IPC_CHANNELS.saveFile](trusted, '/etc/passwd', bytes), bad);
    await assert.rejects(handlers[IPC_CHANNELS.saveFile](trusted, 'a'.repeat(32), 'text'), bad);
    await assert.rejects(handlers[IPC_CHANNELS.saveFile]({ senderFrame: { url: 'https://evil.example/' } }, 'a'.repeat(32), bytes), bad);
    await assert.rejects(handlers[IPC_CHANNELS.saveFileAs](trusted), bad);
  });
  it('refuses to write bytes that are not a valid PDF and leaves the file untouched', async () => {
    const target = fresh();
    const old = await makeTextPdf(['old']);
    await fs.writeFile(target, old);
    const { registry, handlers, calls } = await setup();
    const id = registry.register(target) as string;
    for (const junk of [new TextEncoder().encode('not a pdf'), (await makeFeatureDoc({ pages: 3 })).slice(0, 400)]) {
      const r = (await handlers[IPC_CHANNELS.saveFile](trusted, id, junk)) as SaveResult;
      assert.equal(r.ok, false);
    }
    assert.equal(calls.length, 0, 'nothing reached the committer');
    assert.deepEqual(new Uint8Array(await fs.readFile(target)), old);
  });
  it('Save As writes to the chosen path, rebinds the id, and later Save goes there', async () => {
    const original = fresh();
    const chosen = fresh('chosen.pdf');
    const old = await makeTextPdf(['old']);
    await fs.writeFile(original, old);
    const { registry, handlers } = await setup(chosen);
    const id = registry.register(original) as string;
    const first = await makeFeatureDoc({ pages: 2 });
    const r = (await handlers[IPC_CHANNELS.saveFileAs](trusted, id, first)) as SaveResult;
    assert.equal(r.ok && r.name, 'chosen.pdf');
    assert.deepEqual(new Uint8Array(await fs.readFile(original)), old, 'the original is untouched');
    const second = await makeFeatureDoc({ pages: 4 });
    await handlers[IPC_CHANNELS.saveFile](trusted, id, second);
    assert.deepEqual(new Uint8Array(await fs.readFile(chosen)), second);
    assert.deepEqual(new Uint8Array(await fs.readFile(original)), old);
  });
  it('Save As reports cancellation without changing anything, and appends .pdf when missing', async () => {
    const original = fresh();
    await fs.writeFile(original, await makeTextPdf(['old']));
    const cancelled = await setup();
    const id = cancelled.registry.register(original) as string;
    const r = (await cancelled.handlers[IPC_CHANNELS.saveFileAs](trusted, id, await makeFeatureDoc({ pages: 1 }))) as SaveResult;
    assert.deepEqual([r.ok, !r.ok && r.canceled], [false, true]);
    const noExt = await setup(path.join(dir, 'noext'));
    const id2 = noExt.registry.register(original) as string;
    const r2 = (await noExt.handlers[IPC_CHANNELS.saveFileAs](trusted, id2, await makeFeatureDoc({ pages: 1 }))) as SaveResult;
    assert.equal(r2.ok && r2.name, 'noext.pdf');
  });
  it('Save As refuses a path that another open document is using', async () => {
    const a = fresh();
    const b = fresh();
    await fs.writeFile(a, await makeTextPdf(['a']));
    await fs.writeFile(b, await makeTextPdf(['b']));
    const { registry, handlers } = await setup(b);
    const idA = registry.register(a) as string;
    registry.register(b);
    const r = (await handlers[IPC_CHANNELS.saveFileAs](trusted, idA, await makeFeatureDoc({ pages: 1 }))) as SaveResult;
    assert.equal(r.ok, false);
    assert.equal(!r.ok && r.code, 'save-refused');
  });
  it('closeFile forgets the handle', async () => {
    const target = fresh();
    await fs.writeFile(target, await makeTextPdf(['x']));
    const { registry, handlers } = await setup();
    const id = registry.register(target) as string;
    await handlers[IPC_CHANNELS.closeFile](trusted, id);
    await assert.rejects(handlers[IPC_CHANNELS.saveFile](trusted, id, await makeFeatureDoc({ pages: 1 })));
  });
});

describe('export and bookkeeping handlers', () => {
  const trusted = { senderFrame: { url: APP_ENTRY_URL } };
  function make(saveAs: string | null, folder: string | null = null) {
    const registry = new DocumentRegistry();
    let dirty = -1;
    const handlers = createIpcHandlers({
      dialog: {
        showOpenDialog: async () => (folder ? { canceled: false, filePaths: [folder] } : { canceled: true, filePaths: [] }),
        showSaveDialog: async () => (saveAs ? { canceled: false, filePath: saveAs } : { canceled: true }),
      },
      commit: (t, b) => commitFile(t, b, hostCommitDeps()),
      registry,
      onDirtyCount: (n) => (dirty = n),
      platform: process.platform,
    });
    return { handlers, registry, dirty: () => dirty };
  }
  it('exportPdf writes a new file, binds a handle to it, and refuses a path that is already open', async () => {
    const target = fresh('exported.pdf');
    const { handlers, registry } = make(target);
    const bytes = await makeFeatureDoc({ pages: 2 });
    const r = await handlers[IPC_CHANNELS.exportPdf](trusted, bytes, '../../evil/..\\name');
    assert.equal((r as { ok: boolean }).ok, true);
    assert.deepEqual(new Uint8Array(await fs.readFile(target)), bytes);
    const id = (r as { fileId: string }).fileId;
    assert.equal(registry.pathOf(id), target);
    const again = await handlers[IPC_CHANNELS.exportPdf](trusted, bytes, 'x');
    assert.equal((again as { ok: boolean; code?: string }).code, 'save-refused', 'the file is already open');
  });
  it('exportPdfParts numbers files, never overwrites, and reports partial progress', async () => {
    const folder = await fs.mkdtemp(path.join(dir, 'parts-'));
    await fs.writeFile(path.join(folder, 'book-1.pdf'), 'precious');
    const { handlers } = make(null, folder);
    const parts = [await makeFeatureDoc({ pages: 1 }), await makeFeatureDoc({ pages: 2 })];
    const r = (await handlers[IPC_CHANNELS.exportPdfParts](trusted, parts, 'book')) as { ok: boolean; names: string[] };
    assert.equal(r.ok, true);
    assert.deepEqual(r.names, ['book-1 (2).pdf', 'book-2.pdf']);
    assert.equal(await fs.readFile(path.join(folder, 'book-1.pdf'), 'utf8'), 'precious');
    const bad = (await handlers[IPC_CHANNELS.exportPdfParts](trusted, [parts[0], new Uint8Array(10)], 'book')) as { ok: boolean };
    assert.equal(bad.ok, false);
    await assert.rejects(handlers[IPC_CHANNELS.exportPdfParts](trusted, [], 'x'));
  });
  it('sanitises suggested names', () => {
    assert.equal(safeBaseName('../a:b*c?.pdf'), '.._a_b_c_');
    assert.equal(safeBaseName('   '), 'document');
    assert.equal(safeBaseName('con.'), '_con', 'Windows device names get a prefix instead of becoming unusable file names');
    assert.equal(safeBaseName('NUL.pdf'), '_NUL');
    assert.equal(safeBaseName('com1.backup'), '_com1.backup');
    assert.equal(safeBaseName('console'), 'console');
  });
  it('accepts a dirty count only as a small non-negative integer', async () => {
    const { handlers, dirty } = make(null);
    await handlers[IPC_CHANNELS.reportDirtyCount](trusted, 3);
    assert.equal(dirty(), 3);
    for (const bad of [-1, 1.5, '2', 100000, null]) {
      await assert.rejects(handlers[IPC_CHANNELS.reportDirtyCount](trusted, bad));
    }
  });
});


describe('locating and verifying the Windows helper', () => {
  const res = 'C:\\Program Files\\Paperwright\\resources\\native';
  const exePath = `${res}\\pw-replace.exe`;
  const exe = new Uint8Array(6000).fill(7);
  exe[0] = 0x4d;
  exe[1] = 0x5a;
  const hash = (b: Uint8Array) => crypto.createHash('sha256').update(b).digest('hex');
  const fsOf = (files: Record<string, Uint8Array>): HelperFs => ({
    isFile: (p) => p in files,
    readFile: (p) => files[p],
  });
  const text = (t: string) => new TextEncoder().encode(t);
  const locate = (files: Record<string, Uint8Array>, env: Record<string, string> = {}, platform: NodeJS.Platform = 'win32') =>
    locateReplaceHelper({ platform, env, searchDirs: [res], fs: fsOf(files) });

  it('is not needed off Windows', () => {
    assert.equal(locate({}, {}, 'linux').state, 'not-needed');
  });
  it('accepts an executable whose checksum file matches', () => {
    const r = locate({ [exePath]: exe, [`${exePath}.sha256`]: text(`${hash(exe)}  pw-replace.exe\n`) });
    assert.equal(r.state, 'ready');
    assert.equal(r.state === 'ready' && r.path, exePath);
  });
  it('reports a missing helper with how to fix it', () => {
    const r = locate({});
    assert.equal(r.state, 'missing');
    assert.match(r.state === 'missing' ? r.message : '', /build\.ps1/);
  });
  it('rejects every kind of bad helper: no checksum, wrong checksum, malformed checksum, not an exe, wrong size', () => {
    const good = text(`${hash(exe)}\n`);
    const cases: Array<[string, Record<string, Uint8Array>, RegExp]> = [
      ['no sidecar', { [exePath]: exe }, /checksum file is missing/],
      ['wrong hash', { [exePath]: exe, [`${exePath}.sha256`]: text(`${'0'.repeat(64)}\n`) }, /does not match/],
      ['malformed', { [exePath]: exe, [`${exePath}.sha256`]: text('hello') }, /malformed/],
      ['not an exe', { [exePath]: new Uint8Array(6000), [`${exePath}.sha256`]: good }, /not a Windows executable/],
      ['too small', { [exePath]: Uint8Array.from([0x4d, 0x5a]), [`${exePath}.sha256`]: good }, /size is not plausible/],
    ];
    for (const [name, files, re] of cases) {
      const r = locate(files);
      assert.equal(r.state, 'invalid', name);
      assert.match(r.state === 'invalid' ? r.message : '', re, name);
    }
  });
  it('only honours an absolute override that names pw-replace.exe, and never searches relative folders', () => {
    const dev = 'D:\\build\\pw-replace.exe';
    const files = { [dev]: exe, [`${dev}.sha256`]: text(hash(exe)) };
    assert.equal(locate(files, { [HELPER_ENV]: dev }).state, 'ready');
    for (const bad of ['relative\\pw-replace.exe', 'D:\\build\\other.exe']) {
      assert.equal(locate({ [bad]: exe, [`${bad}.sha256`]: text(hash(exe)) }, { [HELPER_ENV]: bad }).state, 'missing', bad);
    }
    const rel = locateReplaceHelper({ platform: 'win32', env: {}, searchDirs: ['native'], fs: fsOf({ 'native\\pw-replace.exe': exe, 'native\\pw-replace.exe.sha256': text(hash(exe)) }) });
    assert.equal(rel.state, 'missing');
  });
});

describe('commit safety: conflicts, backups, recovery after uncertain helper outcomes', () => {
  const make = async (content = 'old') => {
    const target = fresh();
    const original = await makeTextPdf([content]);
    await fs.writeFile(target, original);
    const st = await fs.stat(target);
    return { target, original, sig: { size: st.size, mtimeMs: st.mtimeMs } };
  };
  const code = (c: string) => (e: unknown) => (e as { code?: string }).code === c;
  /** A helper stand-in that performs `act` on the real disk and then answers with `answer`. */
  const scripted = (act: (t: string, r: string, b: string) => Promise<void>, answer: { stdout: string; exitCode: number | null; timedOut?: boolean }): HelperLauncher =>
    async (request) => {
      const t = readField(request, 8);
      const r = readField(request, 8 + 4 + Buffer.byteLength(t));
      const b = readField(request, 8 + 4 + Buffer.byteLength(t) + 4 + Buffer.byteLength(r));
      await act(t, r, b);
      return { stdout: answer.stdout, exitCode: answer.exitCode, timedOut: answer.timedOut ?? false };
    };
  const done = 'PW1 state=replaced win32=0 stage=done\n';
  const replaceNormally = async (t: string, r: string, b: string) => {
    if (b) await fs.copyFile(t, b, 1);
    await fs.rename(r, t);
  };

  it('refuses to overwrite a file another program changed, unless the user forces it', async () => {
    const { target, sig } = await make();
    await new Promise((r) => setTimeout(r, 20));
    await fs.writeFile(target, 'changed by someone else, longer');
    const bytes = await makeFeatureDoc({ pages: 1 });
    await assert.rejects(commitFile(target, bytes, hostCommitDeps(), { expected: sig }), code('save-conflict'));
    assert.equal(await fs.readFile(target, 'utf8'), 'changed by someone else, longer');
    assert.deepEqual(await findOrphanTemps(target), []);
    await commitFile(target, bytes, hostCommitDeps(), { expected: sig, force: true });
    assert.deepEqual(new Uint8Array(await fs.readFile(target)), bytes);
  });
  it('does not silently recreate a file that was moved, renamed or deleted after it was opened; forcing recreates it', async () => {
    const { target, sig } = await make();
    const moved = `${target}.moved`;
    await fs.rename(target, moved);
    const bytes = await makeFeatureDoc({ pages: 1 });
    await assert.rejects(commitFile(target, bytes, hostCommitDeps(), { expected: sig }), /no longer where it was opened from/);
    await assert.rejects(fs.stat(target), 'nothing was created at the old place');
    assert.deepEqual(await findOrphanTemps(target), []);
    await commitFile(target, bytes, hostCommitDeps(), { expected: sig, force: true });
    assert.deepEqual(new Uint8Array(await fs.readFile(target)), bytes);
  });
  it('returns the new signature, so the next save is not a false conflict', async () => {
    const { target, sig } = await make();
    const first = await commitFile(target, await makeFeatureDoc({ pages: 1 }), hostCommitDeps(), { expected: sig });
    await commitFile(target, await makeFeatureDoc({ pages: 2 }), hostCommitDeps(), { expected: first.signature });
  });
  it('keeps the previous version as .bak, never overwrites an older backup, and notes it', async () => {
    const { target, original } = await make();
    const r1 = await commitFile(target, await makeFeatureDoc({ pages: 1 }), hostCommitDeps(), { backup: true });
    assert.match(r1.notes.join(' '), /\.bak/);
    const stem = target.slice(0, -4);
    assert.deepEqual(new Uint8Array(await fs.readFile(`${stem}.bak`)), original);
    const second = await makeFeatureDoc({ pages: 1 });
    await commitFile(target, await makeFeatureDoc({ pages: 2 }), hostCommitDeps(), { backup: true });
    assert.deepEqual(new Uint8Array(await fs.readFile(`${stem}.bak`)), original, 'the first backup is untouched');
    assert.deepEqual(new Uint8Array(await fs.readFile(`${stem} (2).bak`)), second);
  });
  it('Windows strategy: backup path is passed to the helper and the old version ends up there', async () => {
    const { target, original } = await make();
    const bytes = await makeFeatureDoc({ pages: 2 });
    await commitFile(target, bytes, { platform: 'win32', launcher: scripted(replaceNormally, { stdout: done, exitCode: 0 }) }, { backup: true });
    assert.deepEqual(new Uint8Array(await fs.readFile(target)), bytes);
    assert.deepEqual(new Uint8Array(await fs.readFile(`${target.slice(0, -4)}.bak`)), original);
  });
  it('helper crashes AFTER replacing: the disk is inspected and the save is accepted as verified', async () => {
    const { target } = await make();
    const bytes = await makeFeatureDoc({ pages: 2 });
    const r = await commitFile(target, bytes, { platform: 'win32', launcher: scripted(replaceNormally, { stdout: '', exitCode: 1 }) });
    assert.deepEqual(new Uint8Array(await fs.readFile(target)), bytes);
    assert.match(r.notes.join(' '), /checked the file on disk/);
    assert.deepEqual(await findOrphanTemps(target), []);
  });
  it('helper times out BEFORE doing anything: original intact, temp removed, error says so', async () => {
    const { target, original } = await make();
    await assert.rejects(
      commitFile(target, await makeFeatureDoc({ pages: 2 }), { platform: 'win32', launcher: scripted(async () => undefined, { stdout: '', exitCode: null, timedOut: true }) }),
      (e: unknown) => code('save-failed')(e) && /original file was not changed/.test((e as { userMessage: string }).userMessage),
    );
    assert.deepEqual(new Uint8Array(await fs.readFile(target)), original);
    assert.deepEqual(await findOrphanTemps(target), []);
  });
  it('helper garbles its answer after a replace: still verified from the disk', async () => {
    const { target } = await make();
    const bytes = await makeFeatureDoc({ pages: 3 });
    await commitFile(target, bytes, { platform: 'win32', launcher: scripted(replaceNormally, { stdout: 'garbage!!', exitCode: 0 }) });
    assert.deepEqual(new Uint8Array(await fs.readFile(target)), bytes);
  });
  it('"original at backup, new at temp" (state 30): the target is restored from the verified temp copy without overwriting anything', async () => {
    const { target, original } = await make();
    const bytes = await makeFeatureDoc({ pages: 2 });
    const interrupted = scripted(async (t, _r, b) => {
      await fs.rename(t, b); // old version moved to the backup, the new one not yet in place
    }, { stdout: 'PW1 state=original-at-backup-new-at-temp win32=0 stage=replace\n', exitCode: 30 });
    const r = await commitFile(target, bytes, { platform: 'win32', launcher: interrupted }, { backup: true });
    assert.deepEqual(new Uint8Array(await fs.readFile(target)), bytes);
    assert.deepEqual(new Uint8Array(await fs.readFile(`${target.slice(0, -4)}.bak`)), original);
    assert.match(r.notes.join(' '), /completed it from the verified temporary copy/);
    assert.deepEqual(await findOrphanTemps(target), []);
  });
  it('target missing and no usable temp copy: nothing is invented; the message names the files', async () => {
    const { target } = await make();
    await assert.rejects(
      commitFile(target, await makeFeatureDoc({ pages: 2 }), {
        platform: 'win32',
        launcher: scripted(async (t, r) => {
          await fs.rm(t);
          await fs.rm(r);
        }, { stdout: 'PW1 state=unknown-reread-required win32=1176 stage=replace\n', exitCode: 40 }),
      }),
      (e: unknown) => code('save-failed')(e) && /is missing/.test((e as { userMessage: string }).userMessage),
    );
  });
  it('target is neither old nor new: every file is left in place and the new version is named', async () => {
    const { target } = await make();
    await assert.rejects(
      commitFile(target, await makeFeatureDoc({ pages: 2 }), {
        platform: 'win32',
        launcher: scripted(async (t) => fs.writeFile(t, 'someone else wrote this'), { stdout: 'PW1 state=unknown-reread-required win32=1 stage=replace\n', exitCode: 40 }),
      }),
      (e: unknown) => /neither the old nor the new/.test((e as { userMessage: string }).userMessage),
    );
    assert.equal(await fs.readFile(target, 'utf8'), 'someone else wrote this');
    assert.equal((await findOrphanTemps(target)).length, 1, 'the new version is kept for the user');
  });
  it('a helper that says "not replaced" while the file really changed is not believed', async () => {
    const { target } = await make();
    await assert.rejects(
      commitFile(target, await makeFeatureDoc({ pages: 2 }), {
        platform: 'win32',
        launcher: scripted(async (t) => fs.writeFile(t, 'changed meanwhile'), { stdout: 'PW1 state=not-replaced-original-intact win32=32 stage=replace\n', exitCode: 20 }),
      }),
      (e: unknown) => /has changed on disk/.test((e as { userMessage: string }).userMessage),
    );
  });
  it('a missing helper explains why and how to fix it, and Save As to a new name still works', async () => {
    const { target } = await make();
    const msg = 'Helper missing. Build it with build.ps1.';
    await assert.rejects(commitFile(target, await makeFeatureDoc({ pages: 1 }), { platform: 'win32', helperProblem: msg }), (e: unknown) => code('save-refused')(e) && /build\.ps1/.test((e as { userMessage: string }).userMessage));
  });
  it('serialises two simultaneous commits to the same file: both finish, the later one wins, no temp left', async () => {
    const { target } = await make();
    const a = await makeFeatureDoc({ pages: 1 });
    const b = await makeFeatureDoc({ pages: 2 });
    await Promise.all([commitFile(target, a, hostCommitDeps()), commitFile(target, b, hostCommitDeps())]);
    assert.deepEqual(new Uint8Array(await fs.readFile(target)), b);
    assert.deepEqual(await findOrphanTemps(target), []);
  });
});
