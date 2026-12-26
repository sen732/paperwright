import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DEFAULT_PREFERENCES, MAX_SAVED_WORKFLOWS, mergePreferences, sanitizePreferences } from '../../src/shared/preferences';

const wf = (name: string, extra: Record<string, unknown> = {}) => ({ name, workflow: 'bates', prefix: 'A-', suffix: '', digits: '6', start: '1', mode: 'continuous', from: '', to: '', ...extra });

describe('saved workflows in the preferences', () => {
  it('keeps valid workflows and drops damaged or duplicate ones', () => {
    const p = sanitizePreferences({
      workflows: [wf('One'), wf('one'), wf(''), wf('Bad id', { workflow: 'Not A Workflow!' }), 7, null, wf('Two', { mode: 'sideways', digits: 'x'.repeat(50) }), { name: 'No workflow' }],
    });
    assert.deepEqual(p.workflows.map((w) => w.name), ['One', 'Two']);
    assert.equal(p.workflows[1]!.mode, 'continuous', 'an unknown mode becomes the default');
    assert.equal(p.workflows[1]!.digits.length, 3, 'long text is cut');
  });

  it('limits the number, strips control characters, and falls back when the value is not a list', () => {
    const many = Array.from({ length: MAX_SAVED_WORKFLOWS + 10 }, (_, i) => wf(`W${i}`));
    assert.equal(sanitizePreferences({ workflows: many }).workflows.length, MAX_SAVED_WORKFLOWS);
    assert.equal(sanitizePreferences({ workflows: [wf('a\u0000b\u0007')] }).workflows[0]!.name, 'ab');
    const base = mergePreferences(DEFAULT_PREFERENCES as never, { workflows: [wf('Keep')] });
    assert.deepEqual(mergePreferences(base, { workflows: 'nope' }).workflows.map((w) => w.name), ['Keep']);
    assert.deepEqual(mergePreferences(base, { theme: 'dark' }).workflows.map((w) => w.name), ['Keep'], 'other changes leave them alone');
    assert.deepEqual(mergePreferences(base, { workflows: [] }).workflows, []);
  });

  it('keeps the steps of a workflow, without damaged ones or control characters', () => {
    const [w, plain] = sanitizePreferences({ workflows: [wf('Steps', { workflow: 'steps', steps: [{ kind: 'redact-text', text: 'one\ntwo\u0000', replacement: 5, matchCase: true, wholeWord: 'yes' }, { kind: 'NOT OK' }, null, 'x', ...Array.from({ length: 40 }, () => ({ kind: 'page-numbers' }))] }), wf('Plain', { steps: 'none' })] }).workflows;
    assert.equal(w!.steps!.length, 20);
    assert.deepEqual(w!.steps![0], { kind: 'redact-text', text: 'one\ntwo', replacement: '', matchCase: true, wholeWord: false });
    assert.equal('steps' in plain!, false);
  });
});
