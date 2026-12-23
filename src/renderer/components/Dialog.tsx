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

/** A modal dialog: Escape cancels, focus stays inside, and the page behind is inert. */
export function Dialog({ title, children, actions, onCancel, testId, wide }: DialogProps) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const el = ref.current;
    const target = el?.querySelector<HTMLElement>('[data-autofocus]') ?? el?.querySelector<HTMLElement>('input, button, select');
    target?.focus();
    return () => previous?.focus?.();
  }, []);
  return (
    <div className="pw-modal-backdrop" role="presentation">
      <div
        ref={ref}
        className={wide ? 'pw-modal pw-modal-wide' : 'pw-modal'}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        data-testid={testId}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.stopPropagation();
            onCancel();
          } else if (event.key === 'Tab') {
            // everything Tab can reach that is shown: hidden inputs (file choosers) and controls in closed sections are left out,
            // so wrapping around never lands on an element that cannot take focus (Windows acceptance: focus stuck on Close)
            const focusable = Array.from(
              ref.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, a[href], [tabindex]:not([tabindex="-1"])') ?? [],
            ).filter((el) => el.getClientRects().length > 0);
            const first = focusable[0];
            const last = focusable[focusable.length - 1];
            if (event.shiftKey && document.activeElement === first) {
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
