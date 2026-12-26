import { useMemo, useState } from 'react';
import { DEFAULT_SHORTCUTS, assignShortcut, comboOf, comboProblem, commandFor, shortcutsOf, type ShortcutChoices } from '../../shared/shortcuts';
import type { Command } from './commands';
import { Dialog } from './Dialog';

/** The list of all commands with their shortcuts, and the place to change them. */
export function ShortcutsDialog(props: { commands: readonly Pick<Command, 'id' | 'label' | 'group'>[]; choices: ShortcutChoices; onChange(choices: Record<string, string>): void; onClose(): void }) {
  const [query, setQuery] = useState('');
  const [onlyAssigned, setOnlyAssigned] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [message, setMessage] = useState('');
  const nameOf = (id: string): string => props.commands.find((c) => c.id === id)?.label ?? id;
  const groups = useMemo(() => {
    const q = query.trim().toLowerCase();
    const out = new Map<string, Array<{ id: string; label: string; combos: string[] }>>();
    for (const c of props.commands) {
      const combos = shortcutsOf(c.id, props.choices);
      if (onlyAssigned && combos.length === 0) continue;
      if (q && !`${c.label} ${c.group} ${combos.join(' ')}`.toLowerCase().includes(q)) continue;
      out.set(c.group, [...(out.get(c.group) ?? []), { id: c.id, label: c.label, combos }]);
    }
    return [...out];
  }, [props.commands, props.choices, query, onlyAssigned]);
  const changed = Object.keys(props.choices).length > 0;

  const give = (id: string, combo: string): void => {
    const holder = commandFor(combo, props.choices);
    props.onChange(assignShortcut(id, combo, props.choices));
    setEditing(null);
    setMessage(holder !== null && holder !== id ? `${combo} now runs ${nameOf(id)}. ${nameOf(holder)} no longer has a shortcut.` : `${combo} now runs ${nameOf(id)}.`);
  };

  return (
    <Dialog
      title="Keyboard shortcuts"
      testId="shortcuts-dialog"
      onCancel={props.onClose}
      actions={
        <>
          <button
            type="button"
            disabled={!changed}
            onClick={() => {
              props.onChange({});
              setMessage('All shortcuts are as they were at first.');
            }}
          >
            Reset all
          </button>
          <button type="button" onClick={props.onClose}>
            Close
          </button>
        </>
      }
    >
      <div className="pw-pref-row">
        <input type="search" aria-label="Find a command" placeholder="Find a command or key" value={query} onChange={(e) => setQuery(e.target.value)} data-autofocus />
        <label className="pw-check">
          <input type="checkbox" checked={onlyAssigned} onChange={(e) => setOnlyAssigned(e.target.checked)} /> Only commands with a shortcut
        </label>
      </div>
      <p role="status" className="pw-hint">
        {message}
      </p>
      <div className="pw-shortcuts" tabIndex={0} role="region" aria-label="Commands">
        {groups.length === 0 && <p>No command matches.</p>}
        {groups.map(([group, list]) => (
          <section key={group} aria-label={group}>
            <h3>{group}</h3>
            {list.map((c) => (
              <div key={c.id} className="pw-shortcut" data-command={c.id}>
                <span>{c.label}</span>
                {editing === c.id ? (
                  <input
                    className="pw-shortcut-key"
                    aria-label={`New shortcut for ${c.label}`}
                    placeholder="Press the keys…"
                    readOnly
                    ref={(el) => el?.focus()}
                    onBlur={() => setEditing((now) => (now === c.id ? null : now))}
                    onKeyDown={(event) => {
                      if (event.key === 'Tab') return;
                      event.preventDefault();
                      event.stopPropagation();
                      if (event.key === 'Escape') {
                        setEditing(null);
                        return;
                      }
                      const combo = comboOf(event.nativeEvent);
                      if (combo === null) {
                        if (!['Control', 'Shift', 'Alt', 'Meta', 'AltGraph'].includes(event.key)) setMessage('This key cannot be used.');
                        return;
                      }
                      const problem = comboProblem(combo);
                      if (problem) setMessage(problem);
                      else give(c.id, combo);
                    }}
                  />
                ) : (
                  <kbd>{c.combos.join('  or  ') || '—'}</kbd>
                )}
                <button
                  type="button"
                  aria-label={`Change the shortcut of ${c.label}`}
                  onClick={() => {
                    setMessage('');
                    setEditing(c.id);
                  }}
                >
                  Change
                </button>
                {c.id in props.choices ? (
                  <button
                    type="button"
                    aria-label={`Reset the shortcut of ${c.label}`}
                    onClick={() => {
                      const { [c.id]: _own, ...rest } = props.choices;
                      const lost = (DEFAULT_SHORTCUTS[c.id] ?? [])[0];
                      const holder = lost === undefined ? undefined : Object.entries(rest).find(([, combo]) => combo === lost)?.[0];
                      props.onChange(rest);
                      setMessage(holder !== undefined ? `${lost} stays with ${nameOf(holder)}.` : `${c.label} is as it was at first.`);
                    }}
                  >
                    Reset
                  </button>
                ) : (
                  <button type="button" aria-label={`Remove the shortcut of ${c.label}`} disabled={c.combos.length === 0} onClick={() => props.onChange(assignShortcut(c.id, '', props.choices))}>
                    Remove
                  </button>
                )}
              </div>
            ))}
          </section>
        ))}
      </div>
    </Dialog>
  );
}
