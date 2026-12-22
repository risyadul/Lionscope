import { Component, type ErrorInfo, type ReactNode } from 'react';
import './reportsErrorBoundary.css';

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
      <div className="r-crash">
        <div className="r-crash-card" role="alert">
          <p className="r-crash-kicker">Lionscope Reports</p>
          <h1 className="r-crash-title">Something went wrong while rendering Reports</h1>
          <p className="r-mono r-crash-message">{error.message || String(error)}</p>
          <p className="r-crash-note">Recorded session files on disk are unaffected. Try again or reload.</p>
          <div className="r-crash-actions">
            <button type="button" className="r-ctl r-ctl--primary" onClick={() => window.location.reload()}>
              Reload
            </button>
            <button type="button" className="r-ctl" onClick={this.retry}>
              Try again
            </button>
          </div>
        </div>
      </div>
    );
  }
}
