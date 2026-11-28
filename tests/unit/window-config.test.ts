import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { REQUIRED_SECURITY_FLAGS, buildWebPreferences } from '../../src/main/window-config';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

describe('window security configuration', () => {
  const prefs = buildWebPreferences('/some/preload.cjs');

  it('keeps context isolation on, Node integration off, and the sandbox on', () => {
    assert.equal(prefs.contextIsolation, true);
    assert.equal(prefs.nodeIntegration, false);
    assert.equal(prefs.sandbox, true);
  });

  it('keeps every required security flag at its required value', () => {
    for (const [flag, value] of Object.entries(REQUIRED_SECURITY_FLAGS)) {
      assert.equal((prefs as Record<string, unknown>)[flag], value, `${flag} must be ${String(value)}`);
    }
  });

  it('passes the preload path through unchanged and sets nothing unexpected', () => {
    assert.equal(prefs.preload, '/some/preload.cjs');
    assert.deepEqual(Object.keys(prefs).sort(), [
      'allowRunningInsecureContent',
      'contextIsolation',
      'nodeIntegration',
      'preload',
      'sandbox',
      'spellcheck',
      'webSecurity',
      'webviewTag',
    ]);
  });

  it('has no way to disable a protection through its argument', () => {
    const weird = buildWebPreferences('contextIsolation=false;nodeIntegration=true');
    assert.equal(weird.contextIsolation, true);
    assert.equal(weird.nodeIntegration, false);
  });
});

/**
 * Source-text guard, not a behavioural test: it only detects someone bypassing the tested
 * configuration by inlining or weakening webPreferences in main.ts. Real behaviour is checked
 * by tests/electron/app.electron.ts in real Electron.
 */
describe('main.ts uses the tested window configuration', () => {
  const source = fs.readFileSync(path.join(root, 'src', 'main', 'main.ts'), 'utf8');

  it('builds webPreferences with buildWebPreferences()', () => {
    assert.match(source, /import \{ buildWebPreferences \} from '\.\/window-config'/);
    assert.match(source, /webPreferences:\s*buildWebPreferences\(/);
  });

  it('does not inline or weaken any security flag', () => {
    assert.doesNotMatch(source, /contextIsolation\s*:/);
    assert.doesNotMatch(source, /nodeIntegration\s*:/);
    assert.doesNotMatch(source, /sandbox\s*:/);
    assert.doesNotMatch(source, /webSecurity\s*:/);
    assert.doesNotMatch(source, /--no-sandbox|disable-web-security|allowRunningInsecureContent/);
  });
});
