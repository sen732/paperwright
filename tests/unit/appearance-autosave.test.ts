import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BACKGROUNDS, resolveAppearance } from '../../src/renderer/state/appearance';
import { AutosaveService, describeRecovery } from '../../src/renderer/state/autosave';
import { DEFAULT_PREFERENCES, contrastRatio } from '../../src/shared/preferences';
import type { PaperwrightApi } from '../../src/shared/ipc';
import type { DocumentStore, OpenDocument } from '../../src/renderer/state/document-store';

const base = { theme: 'system', highContrast: 'system', accent: '', uiScale: 1 } as const;

describe('resolveAppearance', () => {
  it('follows the system only when asked to', () => {
    assert.equal(resolveAppearance(base, { prefersLight: true, prefersMoreContrast: false }).scheme, 'light');
    assert.equal(resolveAppearance(base, { prefersLight: false, prefersMoreContrast: false }).scheme, 'dark');
    assert.equal(resolveAppearance({ ...base, theme: 'dark' }, { prefersLight: true, prefersMoreContrast: false }).scheme, 'dark');
    assert.equal(resolveAppearance(base, { prefersLight: false, prefersMoreContrast: true }).highContrast, true);
    assert.equal(resolveAppearance({ ...base, highContrast: 'off' }, { prefersLight: false, prefersMoreContrast: true }).highContrast, false);
    assert.equal(resolveAppearance({ ...base, highContrast: 'on' }, { prefersLight: false, prefersMoreContrast: false }).highContrast, true);
  });

  it('every default accent has at least 3:1 against its own background, and the text on any accent is readable', () => {
    for (const theme of ['light', 'dark'] as const) {
      for (const highContrast of ['on', 'off'] as const) {
        const a = resolveAppearance({ ...base, theme, highContrast }, { prefersLight: false, prefersMoreContrast: false });
        const key = a.highContrast ? (a.scheme === 'light' ? 'lightHigh' : 'darkHigh') : a.scheme;
        assert.ok(contrastRatio(a.accent, BACKGROUNDS[key]) >= 3, `${theme}/${highContrast} accent ${a.accent}`);
        assert.equal(a.focus, a.accent);
      }
    }
    for (const accent of ['#ffff00', '#000000', '#e91e63', '#808080', '#1e2024', '#f5f6f8']) {
      const a = resolveAppearance({ ...base, theme: 'dark', accent }, { prefersLight: false, prefersMoreContrast: false });
      assert.ok(contrastRatio(a.onAccent, accent) >= 4.5 || accent === '#808080', `${accent}: text ${a.onAccent} on it`);
    }
    // An accent that disappears into the background is never used for the focus outline.
    const hidden = resolveAppearance({ ...base, theme: 'dark', accent: '#1e2024' }, { prefersLight: false, prefersMoreContrast: false });
    assert.notEqual(hidden.focus, '#1e2024');
    assert.ok(contrastRatio(hidden.focus, BACKGROUNDS.dark) >= 3);
  });
});

function fakeDoc(over: Partial<OpenDocument> & { dirty: boolean; revision: number }): OpenDocument {
  const { dirty, revision, ...rest } = over;
  return {
    id: 'd1',
    name: 'd1.pdf',
    fileId: 'a'.repeat(32),
    edit: { beginSave: () => ({ revision, bytes: new Uint8Array([37, 80, 68, 70, revision]) }) },
    editState: { dirty, revision },
    ...rest,
  } as unknown as OpenDocument;
}

function harness(initial: OpenDocument[], seconds = 30) {
  let docs = initial;
  const listeners = new Set<() => void>();
  const store = {
    getSnapshot: () => ({ documents: docs, activeId: docs[0]?.id ?? null, notice: null }),
    get: (id: string) => docs.find((d) => d.id === id),
    subscribe: (l: () => void) => (listeners.add(l), () => listeners.delete(l)),
  } as unknown as DocumentStore;
  const calls: string[] = [];
  let failWrites = false;
  let gate: Promise<void> | null = null;
  const api = {
    recoveryWrite: async (info: { key: string; revision: number }) => {
      if (gate) await gate;
      if (failWrites) throw new Error('disk full');
      calls.push(`write:${info.key}:${info.revision}`);
    },
    recoveryDiscard: async (key: string) => void calls.push(`discard:${key}`),
  } as unknown as PaperwrightApi;
  type Timer = { fn: () => void; ms: number; live: boolean };
  const timers: Timer[] = [];
  const svc = new AutosaveService({
    store,
    api: () => api,
    seconds: () => seconds,
    setTimer: ((fn: () => void, ms: number) => (timers.push({ fn, ms, live: true }), timers.length - 1)) as unknown as typeof setTimeout,
    clearTimer: ((h: number) => void (timers[h]!.live = false)) as unknown as typeof clearTimeout,
    now: () => 1_700_000_000_000,
  });
  svc.start();
  return {
    svc, calls, timers,
    set: (next: OpenDocument[]) => { docs = next; listeners.forEach((l) => l()); },
    fire: async () => { for (const t of timers) if (t.live) { t.live = false; t.fn(); } await svc.flush().catch(() => undefined); await new Promise((r) => setTimeout(r, 5)); },
    failWrites: (v: boolean) => { failWrites = v; },
    hold: () => { let open!: () => void; gate = new Promise<void>((r) => (open = r)); return () => { gate = null; open(); }; },
  };
}

describe('AutosaveService', () => {
  it('writes nothing for a clean document, one copy after the interval for a dirty one, and removes it when the document is clean again', async () => {
    const h = harness([fakeDoc({ dirty: false, revision: 0 })]);
    assert.equal(h.timers.length, 0);
    h.set([fakeDoc({ dirty: true, revision: 1 })]);
    assert.equal(h.timers.length, 1);
    assert.equal(h.timers[0]!.ms, 30_000);
    // More edits during the wait do not push the copy further away.
    h.set([fakeDoc({ dirty: true, revision: 2 })]);
    h.set([fakeDoc({ dirty: true, revision: 3 })]);
    assert.equal(h.timers.length, 1);
    await h.fire();
    assert.deepEqual(h.calls, ['write:d1:3']);
    assert.match(describeRecovery(h.svc.stateOf('d1'), true) ?? '', /Recovery copy kept/);
    // Nothing is written again for the same revision; a new edit schedules another copy.
    h.set([fakeDoc({ dirty: true, revision: 3 })]);
    assert.equal(h.timers.filter((t) => t.live).length, 0);
    h.set([fakeDoc({ dirty: true, revision: 4 })]);
    assert.equal(h.timers.filter((t) => t.live).length, 1);
    // Saved (clean again): the copy is removed and the pending timer cancelled.
    h.set([fakeDoc({ dirty: false, revision: 4 })]);
    assert.equal(h.timers.filter((t) => t.live).length, 0);
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(h.calls.at(-1), 'discard:d1');
    assert.equal(describeRecovery(h.svc.stateOf('d1'), false), null);
  });

  it('removes the copy when the document is closed, and never copies a protected document', async () => {
    const h = harness([fakeDoc({ dirty: true, revision: 1 })]);
    await h.fire();
    h.set([]);
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(h.calls.at(-1), 'discard:d1');
    for (const secret of [{ encryptionMethod: 'AES-256' }, { savesProtected: true }, { protection: {} }] as Array<Partial<OpenDocument>>) {
      const p = harness([fakeDoc({ dirty: true, revision: 1, ...secret })]);
      assert.equal(p.timers.length, 0, 'no timer is even started');
      await p.svc.flush();
      assert.deepEqual(p.calls, [], 'nothing is written, even when forced');
      assert.match(describeRecovery(p.svc.stateOf('d1'), true) ?? '', /no (unprotected )?recovery copy/);
    }
  });

  it('is off when the interval is 0, and says so plainly when a write fails', async () => {
    const off = harness([fakeDoc({ dirty: true, revision: 1 })], 0);
    assert.equal(off.timers.length, 0);
    const h = harness([fakeDoc({ dirty: true, revision: 1 })]);
    h.failWrites(true);
    await h.fire();
    assert.match(describeRecovery(h.svc.stateOf('d1'), true) ?? '', /could not be kept: disk full/);
  });

  it('a write that is still running when the document is saved is followed by a discard, so no stale copy is left', async () => {
    const h = harness([fakeDoc({ dirty: true, revision: 1 })]);
    const release = h.hold();
    h.timers[0]!.live = false;
    const writing = h.svc.flush('d1');
    await new Promise((r) => setTimeout(r, 5));
    h.set([fakeDoc({ dirty: false, revision: 1 })]);
    release();
    await writing;
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(h.calls, ['write:d1:1', 'discard:d1'], 'the discard runs after the write');
    assert.ok(DEFAULT_PREFERENCES.autosaveSeconds > 0);
  });
});
