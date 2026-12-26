import { useState } from 'react';
import { shortcutsOf, type ShortcutChoices } from '../../shared/shortcuts';
import { commandsOf } from './commands';
import type { BarGroup } from './OverflowBar';

/** Every tool with its name, grouped and searchable, at the right of the page: the calm way to find what the toolbar hides in "More…". */
export function ToolsPanel(props: { groups: readonly BarGroup[]; choices: ShortcutChoices; onClose(): void }) {
  const [query, setQuery] = useState('');
  const q = query.trim().toLowerCase();
  const shown = props.groups
    .map((g) => ({ label: g.label, commands: commandsOf([g]).filter((c) => !q || `${c.label} ${c.group} ${c.hint}`.toLowerCase().includes(q)) }))
    .filter((g) => g.commands.length > 0);
  return (
    <aside className="pw-tools" aria-label="Tools" data-testid="tools-panel">
      <div className="pw-tools-head">
        <h2>Tools</h2>
        <button type="button" aria-label="Close the tools panel" onClick={props.onClose}>
          ×
        </button>
      </div>
      <input type="search" aria-label="Find a tool" placeholder="Find a tool" value={query} onChange={(e) => setQuery(e.target.value)} />
      <div className="pw-tools-list">
        {shown.length === 0 && <p>No tool matches.</p>}
        {shown.map((g) => (
          <details key={`${g.label}|${q === ''}`} open={q !== '' || undefined}>
            <summary>{g.label}</summary>
            {g.commands.map((c) => (
              <button key={c.id} type="button" disabled={c.disabled} aria-pressed={c.pressed ?? undefined} title={c.hint} onClick={c.run}>
                <span>{c.label}</span>
                <kbd>{shortcutsOf(c.id, props.choices)[0] ?? ''}</kbd>
              </button>
            ))}
          </details>
        ))}
      </div>
    </aside>
  );
}
