import { useEffect, useRef, type ReactNode } from 'react';

export interface DialogProps {
  title: string;
  children: ReactNode;
  /** Buttons, right-aligned. The first `autoFocus` button gets focus. */
  actions: ReactNode;
  onCancel(): void;
  testId?: string;
  /** Fills most of the window (for views of pages). */
  wide?: boolean;
}

/** Everything Tab can reach in `root` that is shown and enabled (hidden file inputs and controls in closed sections are left out). */
function focusables(root: HTMLElement | null): HTMLElement[] {
  return Array.from(
    root?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, a[href], [tabindex]:not([tabindex="-1"])') ?? [],
  ).filter((el) => el.getClientRects().length > 0);
}

/** A modal dialog: Escape cancels, focus stays inside, and the page behind is inert. */
export function Dialog({ title, children, actions, onCancel, testId, wide }: DialogProps) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const el = ref.current;
    // the marked control when it can take focus, else the first one that can, else the dialog itself: focus must start inside
    // (Windows acceptance: Add picture's marked button is disabled until a picture is chosen, so focus stayed in the toolbar
    // behind the dialog and Tab walked the page instead of the dialog)
    const marked = el?.querySelector<HTMLElement>('[data-autofocus]');
    const usable = focusables(el);
    const target = marked && usable.includes(marked) ? marked : (usable[0] ?? el);
    target?.focus();
    return () => previous?.focus?.();
  }, []);
  // When the focused control goes away (a fixed problem's row is removed, a button is disabled while an edit runs), the browser
  // puts focus on the page itself, outside the dialog: Escape then did nothing and Tab walked the page behind (Windows
  // acceptance, Accessibility dialog by keyboard). A key pressed with nothing focused is taken back into the topmost dialog.
  const cancelRef = useRef(onCancel);
  cancelRef.current = onCancel;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const el = ref.current;
      const active = document.activeElement;
      if (!el || (active && active !== document.body && active !== document.documentElement)) return;
      const dialogs = document.querySelectorAll('[role="dialog"]');
      if (dialogs[dialogs.length - 1] !== el) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        cancelRef.current();
      } else if (event.key === 'Tab') {
        event.preventDefault();
        const focusable = focusables(el);
        (event.shiftKey ? focusable[focusable.length - 1] : focusable[0])?.focus();
      } else {
        el.focus();
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, []);
  return (
    <div className="pw-modal-backdrop" role="presentation">
      <div
        ref={ref}
        className={wide ? 'pw-modal pw-modal-wide' : 'pw-modal'}
        role="dialog"
        aria-modal="true"
        tabIndex={-1}
        aria-label={title}
        data-testid={testId}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.stopPropagation();
            onCancel();
          } else if (event.key === 'Tab') {
            // wrapping only to controls that can take focus (Windows acceptance: it wrapped to a hidden file input and focus stuck
            // on Close); from the dialog itself (nothing focused yet), Tab goes to the first control
            const focusable = focusables(ref.current);
            const first = focusable[0];
            const last = focusable[focusable.length - 1];
            if (!focusable.includes(document.activeElement as HTMLElement)) {
              event.preventDefault();
              (event.shiftKey ? last : first)?.focus();
            } else if (event.shiftKey && document.activeElement === first) {
              event.preventDefault();
              last?.focus();
            } else if (!event.shiftKey && document.activeElement === last) {
              event.preventDefault();
              first?.focus();
            }
          }
        }}
      >
        <h2>{title}</h2>
        <div className="pw-modal-body">{children}</div>
        <div className="pw-modal-actions">{actions}</div>
      </div>
    </div>
  );
}
