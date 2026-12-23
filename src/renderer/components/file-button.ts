/**
 * Keyboard access for the "Choose a file…" labels that wrap a hidden file input. A label is clickable but not focusable, so
 * without these props Tab skipped every such control and a keyboard user could not choose a profile, a picture or a comments file
 * (found on Windows). Spread onto the <label className="pw-file-button">: it becomes a focusable button that opens the file
 * chooser on Enter or Space, and reports when it is unavailable.
 */
import type { KeyboardEvent } from 'react';

export function fileButton(disabled = false): {
  role: 'button';
  tabIndex: number;
  'aria-disabled'?: true;
  onKeyDown(e: KeyboardEvent<HTMLElement>): void;
} {
  return {
    role: 'button',
    tabIndex: 0,
    ...(disabled ? { 'aria-disabled': true as const } : {}),
    onKeyDown(e) {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      e.stopPropagation();
      const input = e.currentTarget.querySelector('input[type="file"]') as HTMLInputElement | null;
      if (input && !input.disabled) input.click();
    },
  };
}
