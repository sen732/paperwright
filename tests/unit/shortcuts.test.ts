import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DEFAULT_PREFERENCES, mergePreferences, sanitizePreferences } from '../../src/shared/preferences';
import { DEFAULT_SHORTCUTS, assignShortcut, comboOf, comboProblem, commandFor, sanitizeShortcuts, shortcutsOf, type KeyLike } from '../../src/shared/shortcuts';

const press = (key: string, o: Partial<KeyLike> = {}): string | null => comboOf({ key, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...o });

describe('keyboard shortcuts', () => {
  it('reads key presses the way people write them', () => {
    assert.equal(press('s', { ctrlKey: true }), 'Ctrl+S');
    assert.equal(press('S', { ctrlKey: true, shiftKey: true }), 'Ctrl+Shift+S');
    assert.equal(press('s', { metaKey: true }), 'Ctrl+S', 'Command on a Mac');
    assert.equal(press('+', { ctrlKey: true, shiftKey: true }), 'Ctrl++', 'Shift only types the sign');
    assert.equal(press('!', { ctrlKey: true, shiftKey: true, code: 'Digit1' }), 'Ctrl+Shift+1');
    assert.equal(press('F1'), 'F1');
    assert.equal(press('ä', { altKey: true, code: 'KeyA' }), 'Alt+A');
    assert.equal(press(' ', { ctrlKey: true }), 'Ctrl+Space');
    for (const k of ['Control', 'Shift', 'Dead', 'Tab', 'Escape', 'é']) assert.equal(press(k, { ctrlKey: true }), null, k);
  });

  it('every default is a valid combination and runs its command', () => {
    for (const [id, combos] of Object.entries(DEFAULT_SHORTCUTS)) for (const c of combos) {
      assert.equal(comboProblem(c), null, c);
      assert.equal(commandFor(c, {}), id);
    }
    assert.equal(commandFor('Ctrl+K', {}), null);
  });

  it('refuses keys that typing or the system needs', () => {
    assert.match(comboProblem('A')!, /typing/);
    assert.match(comboProblem('Shift+A')!, /typing/);
    assert.match(comboProblem('Ctrl+C')!, /editing text/);
    assert.ok(comboProblem('Hyper+Q'));
    assert.equal(comboProblem('Shift+F5'), null);
  });

  it('giving a taken combination to a command takes it from the other', () => {
    const c = assignShortcut('rotate-cw', 'Ctrl+S', {});
    assert.equal(commandFor('Ctrl+S', c), 'rotate-cw');
    assert.deepEqual(shortcutsOf('save', c), []);
    const back = assignShortcut('save', 'Ctrl+S', c);
    assert.equal(commandFor('Ctrl+S', back), 'save');
    assert.deepEqual(shortcutsOf('rotate-cw', back), []);
    assert.equal('save' in back, false, 'back at its default');
    assert.deepEqual(shortcutsOf('redo', assignShortcut('crop', 'Ctrl+Shift+Z', {})), [], 'a second default counts as taken too');
    assert.equal(commandFor('Ctrl+Z', assignShortcut('undo', '', {})), null);
  });

  it('stored choices are checked: wrong ids, keys and duplicates are dropped', () => {
    assert.deepEqual(sanitizeShortcuts({ crop: 'Ctrl+K', split: 'Ctrl+K', 'Bad Id': 'Ctrl+J', links: 'A', undo: '', merge: 5 }, {}), { crop: 'Ctrl+K', undo: '' });
    assert.deepEqual(sanitizeShortcuts('x', { crop: 'Ctrl+K' }), { crop: 'Ctrl+K' });
    assert.deepEqual(sanitizePreferences({}).shortcuts, {});
    const p = mergePreferences({ ...DEFAULT_PREFERENCES, shortcuts: { crop: 'Ctrl+K' } }, { toolsPanel: true });
    assert.deepEqual([p.shortcuts, p.toolsPanel], [{ crop: 'Ctrl+K' }, true]);
  });
});
