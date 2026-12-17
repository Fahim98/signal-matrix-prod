import { Component } from 'react';
import type { ErrorInfo, ReactNode } from 'react';

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
}

/**
 * Last-resort guard so a rendering crash (for example from a corrupted shared level) shows a
 * recovery screen instead of a blank page. "Back to today's puzzle" drops the `?c=` / `?level=`
 * query that may have caused the crash.
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { hasError: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('Signal Matrix crashed while rendering:', error, info.componentStack);
  }

  render() {
    if (!this.state.hasError) return this.props.children;

    return (
      <div className="app-shell">
        <div className="modal-card" role="alert" style={{ margin: '48px auto', maxWidth: 440 }}>
          <h2 style={{ margin: 0 }}>Something went wrong</h2>
          <p className="modal-lead">
            This board couldn&apos;t be displayed. Your saved Daily progress is safe.
          </p>
          <button
            type="button"
            className="primary-btn full-width"
            onClick={() => window.location.assign('/')}
          >
            Back to today&apos;s puzzle
          </button>
        </div>
      </div>
    );
  }
}
