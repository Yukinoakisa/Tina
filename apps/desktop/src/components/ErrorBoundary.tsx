import { Component, type ErrorInfo, type ReactNode } from 'react';

interface AppErrorBoundaryProps {
  children: ReactNode;
}

interface AppErrorBoundaryState {
  error: Error | null;
}

/**
 * Top-level React ErrorBoundary so unexpected renderer exceptions display a
 * clear diagnostic and recovery action instead of failing silently to a blank canvas.
 */
export class AppErrorBoundary extends Component<
  AppErrorBoundaryProps,
  AppErrorBoundaryState
> {
  override state: AppErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): AppErrorBoundaryState {
    return { error };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[tina-desktop] Unhandled renderer error:', error, info.componentStack);
  }

  private readonly handleReload = (): void => {
    window.location.reload();
  };

  override render() {
    if (this.state.error) {
      return (
        <div
          data-testid="app-error-boundary"
          className="flex h-screen w-screen items-center justify-center bg-canvas p-6 text-ink"
        >
          <div className="w-full max-w-lg rounded-lg bg-surface p-6 shadow-[var(--shadow-card)]">
            <h1 className="text-[15px] font-semibold text-ink">
              Tina encountered a rendering error
            </h1>
            <p className="mt-2 text-[13px] text-ink-secondary">
              The interface stopped rendering unexpectedly. You can reload the window to recover.
            </p>
            <pre className="mt-3 max-h-40 overflow-auto rounded-md bg-[var(--bg-surface-soft)] p-3 font-mono text-[12px] text-danger whitespace-pre-wrap break-words">
              {this.state.error.message || String(this.state.error)}
            </pre>
            <div className="mt-4 flex justify-end">
              <button
                type="button"
                onClick={this.handleReload}
                className="cursor-pointer rounded-md bg-[var(--action-primary-bg)] px-3.5 py-1.5 text-[12.5px] font-medium text-[var(--action-primary-fg)] hover:opacity-90"
              >
                Reload window
              </button>
            </div>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
