import { Component, type ErrorInfo, type ReactNode } from 'react';

interface Props {
  children: ReactNode;
}

interface State {
  error: Error | null;
}

/** Contains unexpected render crashes inside the standalone Reports entry. */
export class ReportsErrorBoundary extends Component<Props, State> {
  override state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('Lionscope Reports crashed', error, info.componentStack);
  }

  private readonly retry = () => this.setState({ error: null });

  override render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div className="flex min-h-dvh items-center justify-center bg-canvas p-4 text-ink">
        <div
          className="flex w-full max-w-lg flex-col gap-2 rounded-xl border border-slow bg-panel p-4 shadow-sm"
          role="alert"
        >
          <p className="m-0 text-xs font-semibold uppercase tracking-wider text-slow-text">
            Lionscope Reports
          </p>
          <h1 className="m-0 text-lg font-semibold text-ink-strong">
            Something went wrong while rendering Reports
          </h1>
          <p className="m-0 break-words rounded-sm border border-divider bg-raised p-2 font-mono text-sm text-ink">
            {error.message || String(error)}
          </p>
          <p className="m-0 text-sm text-ink-muted">
            Recorded session files on disk are unaffected. Try again or reload.
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            <button
              type="button"
              className="touch-target inline-flex cursor-pointer items-center justify-center rounded-md bg-link px-3 py-1.5 text-sm font-medium text-link-ink"
              onClick={() => window.location.reload()}
            >
              Reload
            </button>
            <button
              type="button"
              className="touch-target inline-flex cursor-pointer items-center justify-center rounded-md border border-control-line bg-raised px-3 py-1.5 text-sm font-medium text-ink"
              onClick={this.retry}
            >
              Try again
            </button>
          </div>
        </div>
      </div>
    );
  }
}
