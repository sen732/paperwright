import { useState } from 'react';
import { AUTOSAVE_CHOICES, DEFAULT_PREFERENCES, SCALE_MAX, SCALE_MIN, contrastRatio, type Preferences } from '../../shared/preferences';
import type { RecentDocument, RecoverableDocument } from '../../shared/ipc';
import { BACKGROUNDS, DEFAULT_ACCENTS, resolveAppearance, type SystemSettings } from '../state/appearance';
import { Dialog } from './Dialog';

export function PreferencesDialog(props: { prefs: Preferences; system: SystemSettings; problem: string | null; onChange(patch: Partial<Preferences>): void; onShortcuts(): void; onClose(): void }) {
  const p = props.prefs;
  const look = resolveAppearance(p, props.system);
  const key = look.highContrast ? (look.scheme === 'light' ? 'lightHigh' : 'darkHigh') : look.scheme;
  const ratio = contrastRatio(look.accent, BACKGROUNDS[key]);
  const [author, setAuthor] = useState(p.author);
  const swatch = p.accent !== '' ? p.accent : DEFAULT_ACCENTS[key];
  const scales = [0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2].filter((s) => s >= SCALE_MIN && s <= SCALE_MAX);
  return (
    <Dialog
      title="Preferences"
      testId="preferences-dialog"
      onCancel={props.onClose}
      actions={
        <button type="button" onClick={props.onClose} data-autofocus>
          Close
        </button>
      }
    >
      <div className="pw-pref-grid">
        <label htmlFor="pref-theme">Colour theme</label>
        <select id="pref-theme" value={p.theme} onChange={(e) => props.onChange({ theme: e.target.value as Preferences['theme'] })}>
          <option value="system">Same as the system</option>
          <option value="light">Light</option>
          <option value="dark">Dark</option>
        </select>

        <label htmlFor="pref-contrast">High contrast</label>
        <select id="pref-contrast" value={p.highContrast} onChange={(e) => props.onChange({ highContrast: e.target.value as Preferences['highContrast'] })}>
          <option value="system">Same as the system</option>
          <option value="on">On</option>
          <option value="off">Off</option>
        </select>

        <label htmlFor="pref-accent">Accent colour</label>
        <div className="pw-pref-row">
          <input id="pref-accent" type="color" value={swatch} onChange={(e) => props.onChange({ accent: e.target.value })} aria-describedby="pref-accent-note" />
          <button type="button" disabled={p.accent === ''} onClick={() => props.onChange({ accent: '' })}>
            Use the theme’s colour
          </button>
        </div>
        <span />
        <div>
          <p className="pw-pref-note" id="pref-accent-note">
            Used for selections, focus outlines and highlights.
          </p>
          {ratio < 3 && <p className="pw-pref-warn" role="status">This colour is close to the background (contrast {ratio.toFixed(1)}:1), so focus outlines use the text colour instead.</p>}
        </div>

        <label htmlFor="pref-scale">Interface size</label>
        <select id="pref-scale" value={String(p.uiScale)} onChange={(e) => props.onChange({ uiScale: Number(e.target.value) })}>
          {scales.map((s) => (
            <option key={s} value={String(s)}>
              {Math.round(s * 100)}%
            </option>
          ))}
          {!scales.includes(p.uiScale) && <option value={String(p.uiScale)}>{Math.round(p.uiScale * 100)}%</option>}
        </select>

        <span className="pw-pref-label">Keyboard</span>
        <div>
          <button type="button" onClick={props.onShortcuts}>
            Keyboard shortcuts…
          </button>
        </div>

        <label htmlFor="pref-autosave">Recovery copies</label>
        <select id="pref-autosave" value={String(p.autosaveSeconds)} onChange={(e) => props.onChange({ autosaveSeconds: Number(e.target.value) })}>
          {AUTOSAVE_CHOICES.map((s) => (
            <option key={s} value={String(s)}>
              {s === 0 ? 'Off' : s < 60 ? `Every ${s} seconds` : `Every ${s / 60} minute${s === 60 ? '' : 's'}`}
            </option>
          ))}
        </select>
        <span />
        <p className="pw-pref-note">
          Unsaved work is copied to Paperwright’s own folder, never over your file, and offered back after a crash. Documents opened with a password are never copied.
        </p>

        <span className="pw-pref-label">At start</span>
        <label className="pw-check">
          <input type="checkbox" checked={p.restoreSession} onChange={(e) => props.onChange({ restoreSession: e.target.checked })} /> Open the documents that were open last time
        </label>

        <span className="pw-pref-label">Saving</span>
        <label className="pw-check">
          <input type="checkbox" checked={p.keepBackup} onChange={(e) => props.onChange({ keepBackup: e.target.checked })} /> Keep the previous version as a .bak file
        </label>

        <label htmlFor="pref-author">Comment author</label>
        <input
          id="pref-author"
          value={author}
          maxLength={80}
          onChange={(e) => setAuthor(e.target.value)}
          onBlur={() => {
            if (author.trim() !== p.author) props.onChange({ author: author.trim() || DEFAULT_PREFERENCES.author });
          }}
        />
      </div>
      {props.problem && <p className="pw-error" role="alert">Your preferences could not be stored: {props.problem}. They apply until Paperwright is closed.</p>}
      <div className="pw-pref-row">
        <button
          type="button"
          onClick={() => props.onChange({ theme: DEFAULT_PREFERENCES.theme, highContrast: DEFAULT_PREFERENCES.highContrast, accent: DEFAULT_PREFERENCES.accent, uiScale: DEFAULT_PREFERENCES.uiScale, thumbsWidth: DEFAULT_PREFERENCES.thumbsWidth, sidebarWidth: DEFAULT_PREFERENCES.sidebarWidth })}
        >
          Reset appearance
        </button>
      </div>
    </Dialog>
  );
}

function when(ms: number): string {
  return new Date(ms).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
}

export function RecentDialog(props: { items: RecentDocument[] | null; onOpen(id: string): void; onLocate(id: string): void; onForget(id: string): void; onClear(): void; onClose(): void }) {
  const items = props.items;
  return (
    <Dialog
      title="Recent documents"
      testId="recent-dialog"
      onCancel={props.onClose}
      actions={
        <>
          <button type="button" disabled={!items || items.length === 0} onClick={props.onClear}>
            Clear list
          </button>
          <button type="button" onClick={props.onClose} data-autofocus>
            Close
          </button>
        </>
      }
    >
      <RecentList items={items} onOpen={props.onOpen} onLocate={props.onLocate} onForget={props.onForget} />
      <p className="pw-pref-note">Clearing the list or removing an entry never deletes a file.</p>
    </Dialog>
  );
}

export function RecentList(props: { items: RecentDocument[] | null; onOpen(id: string): void; onLocate(id: string): void; onForget(id: string): void }) {
  if (!props.items) return <p>Loading…</p>;
  if (props.items.length === 0) return <p>No recent documents yet.</p>;
  return (
    <ul className="pw-list" aria-label="Recent documents">
      {props.items.map((r) => (
        <li key={r.id} className={r.exists ? '' : 'is-missing'} data-testid="recent-item">
          <span className="pw-list-main">
            {r.name}
            <span className="pw-list-sub">{r.exists ? `Opened ${when(r.openedAt)}` : 'Not found. It may have been moved, renamed or deleted.'}</span>
          </span>
          {r.exists ? (
            <button type="button" onClick={() => props.onOpen(r.id)} aria-label={`Open ${r.name}`}>
              Open
            </button>
          ) : (
            <button type="button" onClick={() => props.onLocate(r.id)} aria-label={`Locate ${r.name}`}>
              Locate…
            </button>
          )}
          <button type="button" onClick={() => props.onForget(r.id)} aria-label={`Remove ${r.name} from the list`}>
            Remove
          </button>
        </li>
      ))}
    </ul>
  );
}

const SOURCE_TEXT: Record<RecoverableDocument['source'], string> = {
  unchanged: 'The original file is unchanged. Saving will update it.',
  changed: 'The original file was changed by another program since. This copy can only be saved with Save As, so nothing is overwritten.',
  missing: 'The original file is no longer there. This copy can only be saved with Save As.',
  none: 'This document had never been saved. Use Save As to keep it.',
};

export function RecoveryDialog(props: { items: RecoverableDocument[]; busy: boolean; onRecover(id: string): void; onDiscard(id: string): void; onRecoverAll(): void; onDiscardAll(): void; onClose(): void }) {
  return (
    <Dialog
      title="Recover unsaved work"
      testId="recovery-dialog"
      onCancel={props.onClose}
      actions={
        <>
          <button type="button" disabled={props.busy || props.items.length === 0} onClick={props.onDiscardAll}>
            Discard all
          </button>
          <button type="button" disabled={props.busy || props.items.length === 0} onClick={props.onRecoverAll}>
            Recover all
          </button>
          <button type="button" onClick={props.onClose} data-autofocus>
            Decide later
          </button>
        </>
      }
    >
      <p>Paperwright did not close normally last time. These documents had changes that were not saved. Recovering opens the saved copy as an unsaved edit; your original file is not changed until you save.</p>
      <ul className="pw-list" aria-label="Recoverable documents">
        {props.items.map((r) => (
          <li key={r.id} data-testid="recovery-item">
            <span className="pw-list-main">
              {r.name}
              <span className="pw-list-sub">Copy from {when(r.savedAt)}. {SOURCE_TEXT[r.source]}</span>
            </span>
            <button type="button" disabled={props.busy} onClick={() => props.onRecover(r.id)} aria-label={`Recover ${r.name}`}>
              Recover
            </button>
            <button type="button" disabled={props.busy} onClick={() => props.onDiscard(r.id)} aria-label={`Discard the copy of ${r.name}`}>
              Discard
            </button>
          </li>
        ))}
      </ul>
      {props.items.length === 0 && <p>Nothing left to recover.</p>}
    </Dialog>
  );
}
