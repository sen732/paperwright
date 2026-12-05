import { Component, type ReactNode } from 'react';

interface State {
  failed: boolean;
}

/**
 * If the interface itself throws, show a message instead of a blank window.
 * Documents on disk are never touched by the interface crashing; unsaved
 * edits in memory are lost, which the message says plainly.
 */
export class ErrorBoundary extends Component<{ children: ReactNode }, State> {
  override state: State = { failed: false };

  static getDerivedStateFromError(): State {
    return { failed: true };
  }

  override componentDidCatch(error: unknown): void {
    console.error('Paperwright interface error:', error);
  }

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="pw-empty" role="alert" data-testid="ui-crashed">
        <h1>Something went wrong</h1>
        <p>The Paperwright window hit an unexpected error. Files on disk were not changed. Unsaved edits in this window may be lost.</p>
        <button type="button" onClick={() => window.location.reload()}>
          Restart the window
        </button>
      </div>
    );
  }
}
