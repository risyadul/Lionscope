import type { SessionComparisonAnalysis } from '@lionscope/protocol/reports';
import { EmptyView, ErrorView, LoadingView } from '../console/index.ts';
import type {
  ReportsSessionDetailResponse,
  ReportsSessionListItem,
  ReportsSessionListResponse,
} from '../lib/api.ts';
import type { ResolvedReportsTheme } from '../lib/theme.ts';
import { serializeReportsUrlState, type ReportsRouteState } from '../lib/urlState.ts';
import { Findings } from '../pages/overview/Findings.tsx';
import { ScreenRanking } from '../pages/overview/ScreenRanking.tsx';
import { SlowestScreen } from '../pages/overview/SlowestScreen.tsx';
import { VisitsPanel } from '../pages/overview/VisitsPanel.tsx';
import { Button } from '../primitives/index.ts';

export interface OverviewPageProps {
  route: ReportsRouteState;
  resolvedTheme: ResolvedReportsTheme;
  sessionsState: {
    status: 'loading' | 'ready' | 'error';
    data: ReportsSessionListResponse | null;
    error: string | null;
  };
  activeSession: ReportsSessionListItem | null;
  detailState: {
    status: 'idle' | 'loading' | 'ready' | 'error';
    sessionId: string | null;
    data: ReportsSessionDetailResponse | null;
    error: string | null;
  };
  previousComparable: ReportsSessionListItem | null;
  comparison: SessionComparisonAnalysis | null;
  onRetryDetail: () => void;
  onRefresh: () => void;
  onOpenScreen: (screenKey: string | null) => void;
  onOpenCompare: (beforeId: string, afterId: string) => void;
}

/** Reports Overview page rendering R12 analysis output inside the R11 Console shell (ADR 0006). */
export function OverviewPage({
  route,
  resolvedTheme,
  sessionsState,
  activeSession,
  detailState,
  previousComparable,
  comparison,
  onRetryDetail,
  onRefresh,
  onOpenScreen,
  onOpenCompare,
}: OverviewPageProps) {
  const buildRouteHref = (patch: Partial<ReportsRouteState>) => {
    const pathname = typeof window !== 'undefined' ? window.location.pathname : '/reports';
    const search = typeof window !== 'undefined' ? window.location.search : '';
    return `${pathname}${serializeReportsUrlState({ ...route, ...patch }, search)}`;
  };

  const buildScreenHref = (screenKey: string | null) =>
    buildRouteHref({ menu: 'screens', screen: screenKey });

  const buildCompareHref = (beforeId: string, afterId: string) =>
    buildRouteHref({ menu: 'compare', screen: null, before: beforeId, after: afterId });

  if (sessionsState.status === 'loading') {
    return <LoadingView />;
  }

  if (sessionsState.status === 'ready' && (sessionsState.data?.sessions.length ?? 0) === 0) {
    return <EmptyView />;
  }

  if (!activeSession) {
    return null;
  }

  if (detailState.status === 'loading' || detailState.status === 'idle') {
    return <LoadingView />;
  }

  if (detailState.status === 'error' || !detailState.data) {
    return (
      <ErrorView
        title="Could not load session overview"
        message={detailState.error ?? `Failed to load session "${activeSession.id}".`}
        onRetry={onRetryDetail}
      />
    );
  }

  const detail = detailState.data;
  const analysis = detail.analysis;
  const isRecording = detail.active || detail.session.header.status === 'recording';
  const isInterrupted = !isRecording && detail.session.header.status === 'interrupted';
  const hasTruncations = analysis.truncations.length > 0 || detail.droppedTrailingLine;

  return (
    <div className="space-y-4">
      {isRecording && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-2 rounded-[4px] bg-raised px-3.5 py-2 text-xs text-ink"
        >
          <p className="min-w-0 flex-1 break-words">
            <strong className="font-semibold text-ink-strong">Recording in progress.</strong> Numbers below
            reflect visits, startups, and 10-second buckets flushed so far; ongoing screens update once they
            settle.
          </p>
          <Button type="button" variant="outline" size="sm" onClick={onRefresh}>
            Refresh
          </Button>
        </div>
      )}

      {(isInterrupted || hasTruncations) && (
        <div role="status" className="rounded-[4px] bg-raised px-3.5 py-2 text-xs break-words text-ink-muted">
          {isInterrupted ? 'This recording was interrupted before ending cleanly. ' : ''}
          {hasTruncations
            ? 'Capture bounds or an incomplete trailing line truncated part of this recording.'
            : 'Showing the records safely written before interruption.'}
        </div>
      )}

      <SlowestScreen
        analysis={analysis}
        activeSession={activeSession}
        previousComparable={previousComparable}
        comparison={comparison}
        buildScreenHref={(screenKey) => buildScreenHref(screenKey)}
        buildCompareHref={buildCompareHref}
        onOpenScreen={(screenKey) => onOpenScreen(screenKey)}
        onOpenCompare={onOpenCompare}
      />

      <div className="report-panel">
        <VisitsPanel
          key={analysis.sessionId}
          analysis={analysis}
          resolvedTheme={resolvedTheme}
          buildScreenHref={(screenKey) => buildScreenHref(screenKey)}
          onOpenScreen={(screenKey) => onOpenScreen(screenKey)}
        />
        <div className="grid divide-divider border-t border-divider lg:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)] lg:divide-x">
          <ScreenRanking
            screens={analysis.screens}
            buildScreenHref={(screenKey) => buildScreenHref(screenKey)}
            onOpenScreen={(screenKey) => onOpenScreen(screenKey)}
          />
          <Findings
            analysis={analysis}
            startups={detail.session.startups}
            buildScreenHref={(screenKey) => buildScreenHref(screenKey)}
            onOpenScreen={(screenKey) => onOpenScreen(screenKey)}
          />
        </div>
      </div>
    </div>
  );
}
