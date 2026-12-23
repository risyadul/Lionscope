import { useMemo, useState } from 'react';
import { Search } from 'lucide-react';
import type { SessionReportAnalysis } from '@lionscope/protocol/reports';
import { EmptyView, ErrorView, LoadingView } from '../console/index.ts';
import type {
  ReportsSessionDetailResponse,
  ReportsSessionListItem,
  ReportsSessionListResponse,
} from '../lib/api.ts';
import { buildScreensTableRows, filterScreensTableRows, resolveSelectedScreen } from '../lib/screensModel.ts';
import type { ResolvedReportsTheme } from '../lib/theme.ts';
import { Input } from '../primitives/index.ts';
import { ScreenDetail } from './ScreenDetail.tsx';
import { ScreensTable } from './ScreensTable.tsx';

export interface ScreensPageProps {
  screenKey: string | null;
  details?: boolean;
  onDetails?: (screen: string, details: boolean) => void;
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
  onRetryDetail: () => void;
  onSelectScreen: (screenKey: string) => void;
}

/** Reports Screens page: searchable/sortable screen table above the selected-screen detail panel. */
export function ScreensPage({
  screenKey,
  details,
  onDetails,
  resolvedTheme,
  sessionsState,
  activeSession,
  detailState,
  onRetryDetail,
  onSelectScreen,
}: ScreensPageProps) {
  if (sessionsState.status === 'loading') {
    return <LoadingView label="Loading screens…" />;
  }
  if (sessionsState.status === 'ready' && (sessionsState.data?.sessions.length ?? 0) === 0) {
    return (
      <EmptyView
        title="No recorded sessions yet"
        description="Start profiling an app in Live Profiler to record a session. Screens appear here once a visit closes."
      />
    );
  }
  if (!activeSession) return null;

  if (detailState.status === 'loading' || detailState.status === 'idle') {
    return <LoadingView label={`Loading screens for ${activeSession.title}…`} />;
  }

  const analysis = detailState.status === 'ready' ? (detailState.data?.analysis ?? null) : null;
  if (detailState.status === 'error' || !analysis) {
    return (
      <ErrorView
        title="Could not load screens"
        message={detailState.error ?? `Failed to load session "${activeSession.id}".`}
        onRetry={onRetryDetail}
      />
    );
  }

  if (analysis.screens.length === 0) {
    return (
      <div className="space-y-4">
        <h1 id="r-h-screens" className="text-lg font-semibold text-ink-strong">
          Screens
        </h1>
        <div className="rounded-[12px] bg-panel p-4 text-sm ring-1 ring-divider">
          <h2 className="text-base font-semibold text-ink-strong">No screen visits recorded</h2>
          <p className="mt-1 text-ink">
            This session has no closed screen visits yet. Screens appear once the app embeds the Lionscope SDK
            and a visit ends.
          </p>
        </div>
      </div>
    );
  }

  return (
    <ScreensLoadedView
      key={analysis.sessionId}
      analysis={analysis}
      screenKey={screenKey}
      details={details}
      onDetails={onDetails}
      resolvedTheme={resolvedTheme}
      onSelectScreen={onSelectScreen}
    />
  );
}

function ScreensLoadedView({
  analysis,
  screenKey,
  details,
  onDetails,
  resolvedTheme,
  onSelectScreen,
}: {
  analysis: SessionReportAnalysis;
  screenKey: string | null;
  details?: boolean;
  onDetails?: (screen: string, details: boolean) => void;
  resolvedTheme: ResolvedReportsTheme;
  onSelectScreen: (screenKey: string) => void;
}) {
  const [query, setQuery] = useState('');
  const allRows = useMemo(() => buildScreensTableRows(analysis), [analysis]);
  const filteredRows = useMemo(() => filterScreensTableRows(allRows, query), [allRows, query]);
  const scaleMs = useMemo(() => Math.max(1_600, ...allRows.map((row) => row.slowestMs ?? 0)), [allRows]);
  const { screen, missingKey } = resolveSelectedScreen(analysis, screenKey);
  const trimmedQuery = query.trim();
  const showDetails = Boolean(details && screen && !missingKey);

  return (
    <div className="grid min-w-0 grid-cols-1 gap-3">
      <div hidden={showDetails} className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2">
          <h1 id="r-h-screens" className="text-lg font-semibold text-ink-strong">
            Screens
          </h1>
          <div className="relative w-full sm:w-56">
            <Search
              className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-ink-muted"
              aria-hidden="true"
            />
            <Input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Find a screen"
              aria-label="Find a screen"
              className="pl-8 sm:text-sm"
            />
          </div>
        </div>

        {filteredRows.length > 0 ? (
          <ScreensTable
            rows={filteredRows}
            scaleMs={scaleMs}
            selectedKey={screen?.screenKey ?? ''}
            onSelect={onSelectScreen}
          />
        ) : (
          <p className="text-sm [overflow-wrap:anywhere] text-ink" role="status">
            No screen is called “{trimmedQuery}”.{' '}
            <button type="button" onClick={() => setQuery('')} className="link touch-target">
              Show all screens
            </button>
          </p>
        )}

        {missingKey !== null && (
          <p
            role="status"
            className="rounded-[4px] border border-divider bg-panel px-3 py-2 text-xs text-ink"
          >
            This session has no screen{' '}
            <span className="font-mono break-all text-ink-strong">{missingKey}</span>. Showing the slowest
            screen instead.
          </p>
        )}
      </div>
      {screen && (
        <ScreenDetail
          row={allRows.find((row) => row.screenKey === screen.screenKey)}
          scaleMs={scaleMs}
          key={`${analysis.sessionId}:${screen.screenKey}`}
          sessionId={analysis.sessionId}
          analysis={analysis}
          screen={screen}
          detailsOpen={showDetails}
          setDetailsOpen={(open) => onDetails?.(screen.screenKey, open)}
          resolvedTheme={resolvedTheme}
        />
      )}
    </div>
  );
}
