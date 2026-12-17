import { lazy, Suspense } from 'react';
import type { SessionComparisonAnalysis } from '@lionscope/protocol/reports';
import { ConsoleShell, ErrorView, LoadingView, SessionHeader } from '../console/index.ts';
import type {
  ReportsSessionDetailResponse,
  ReportsSessionListItem,
  ReportsSessionListResponse,
} from '../lib/api.ts';
import type { ReportsThemeMode, ResolvedReportsTheme } from '../lib/theme.ts';
import type { ReportsMenu, ReportsRouteState } from '../lib/urlState.ts';
import { Button } from '../primitives/index.ts';
import type { TimeRangePreset } from '../ui/index.ts';
import { OverviewPage } from './OverviewPage.tsx';
import './reportsShell.css';

// Non-Overview views load on first navigation so the initial Reports entry keeps code-splitting.
const ScreensPage = lazy(() =>
  import('./ScreensPage.tsx').then((module) => ({ default: module.ScreensPage })),
);
const SessionsPage = lazy(() =>
  import('./SessionsPage.tsx').then((module) => ({ default: module.SessionsPage })),
);
const ComparePage = lazy(() =>
  import('./ComparePage.tsx').then((module) => ({ default: module.ComparePage })),
);

export interface ReportsShellProps {
  route: ReportsRouteState;
  onSelectMenu: (menu: ReportsMenu) => void;
  onSelectSession: (sessionId: string) => void;
  onClearSession?: () => void;
  timeRange?: TimeRangePreset;
  themeMode: ReportsThemeMode;
  resolvedTheme: ResolvedReportsTheme;
  onCycleTheme: () => void;
  sessionsState: {
    status: 'loading' | 'ready' | 'error';
    data: ReportsSessionListResponse | null;
    error: string | null;
  };
  activeSession: ReportsSessionListItem | null;
  /** The session described in the single-session header on Overview and Screens. */
  headerSession?: ReportsSessionListItem | null;
  missingSessionId?: string | null;
  sessionDetailState: {
    status: 'idle' | 'loading' | 'ready' | 'error';
    sessionId: string | null;
    data: ReportsSessionDetailResponse | null;
    error: string | null;
  };
  previousComparable?: ReportsSessionListItem | null;
  overviewComparison?: SessionComparisonAnalysis | null;
  onRetryLoad: () => void;
  onRetryDetail: () => void;
  onRefreshOverview: () => void;
  onOpenScreen: (screenKey: string | null) => void;
  onSelectScreen: (screenKey: string) => void;
  onOpenCompare: (beforeId: string, afterId: string) => void;
  onSessionsChanged: () => void;
  onSessionDeleted: (sessionId: string) => void;
  onOpenOverview: (sessionId: string) => void;
  onChangeComparePair: (beforeId: string | null, afterId: string | null) => void;
}

/** Standalone shell for `/reports`: delegates chrome to `ConsoleShell` and mounts one page view. */
export function ReportsShell({
  route,
  onSelectMenu,
  onSelectSession,
  onClearSession,
  timeRange = 'whole',
  themeMode,
  resolvedTheme,
  onCycleTheme,
  sessionsState,
  activeSession,
  headerSession: headerSessionProp,
  missingSessionId = null,
  sessionDetailState,
  previousComparable = null,
  overviewComparison = null,
  onRetryLoad,
  onRetryDetail,
  onRefreshOverview,
  onOpenScreen,
  onSelectScreen,
  onOpenCompare,
  onSessionsChanged,
  onSessionDeleted,
  onOpenOverview,
  onChangeComparePair,
}: ReportsShellProps) {
  const sessionList = sessionsState.data?.sessions ?? [];
  const headerSession = headerSessionProp === undefined ? activeSession : headerSessionProp;
  const headerDetail =
    headerSession &&
    sessionDetailState.status === 'ready' &&
    sessionDetailState.sessionId === headerSession.id
      ? sessionDetailState.data
      : null;

  const sessionPlaceholder =
    sessionsState.status === 'loading'
      ? 'Loading…'
      : sessionsState.status === 'error'
        ? 'Unavailable'
        : missingSessionId !== null && sessionList.length > 0
          ? 'Session not found — pick another'
          : 'No recordings yet';

  // Sessions and Compare own their own selectors and export controls (prototype change #10).
  const showSessionHeader = route.menu === 'overview' || route.menu === 'screens';
  const header = showSessionHeader ? (
    <SessionHeader
      session={headerSession}
      sessions={sessionList}
      detail={headerDetail}
      placeholder={sessionPlaceholder}
      onSelect={onSelectSession}
    />
  ) : null;

  return (
    <ConsoleShell
      menu={route.menu}
      header={header}
      onSelectMenu={onSelectMenu}
      themeMode={themeMode}
      resolvedTheme={resolvedTheme}
      onCycleTheme={onCycleTheme}
      recorder={sessionsState.data?.recorder ?? null}
    >
      <div className="flex flex-col gap-4">
        {sessionsState.status === 'error' && (
          <ErrorView
            title="Could not load recorded sessions"
            message={sessionsState.error ?? 'Failed to reach /api/reports/sessions.'}
            onRetry={onRetryLoad}
          />
        )}

        {missingSessionId !== null && (
          <div className="rounded-[8px] bg-panel p-4 text-sm ring-1 ring-divider">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-baseline gap-2">
                <h2 className="text-base font-semibold text-ink-strong">Session not found</h2>
                <span className="font-mono text-xs text-ink-muted">{missingSessionId}</span>
              </div>
              {sessionList.length > 0 ? (
                <Button
                  type="button"
                  onClick={() => onSelectSession(sessionList[0]!.id)}
                  className="touch-target"
                >
                  Open latest session
                </Button>
              ) : onClearSession ? (
                <Button type="button" variant="outline" onClick={onClearSession} className="touch-target">
                  Clear selection
                </Button>
              ) : null}
            </div>
            <p className="mt-2 break-words text-ink" role="status">
              {sessionList.length > 0
                ? `Recorded session "${missingSessionId}" is not in the local store. Pick another recording from the Session selector above or open the latest session.`
                : `Recorded session "${missingSessionId}" is not in the local store, and no recordings are available yet.`}
            </p>
          </div>
        )}

        {route.menu === 'overview' && (
          <section className="r-view" aria-labelledby="r-h-overview">
            <h1 id="r-h-overview" className="sr-only">
              Session overview
            </h1>
            {missingSessionId === null && (
              <OverviewPage
                route={route}
                timeRange={timeRange}
                resolvedTheme={resolvedTheme}
                sessionsState={sessionsState}
                activeSession={activeSession}
                detailState={sessionDetailState}
                previousComparable={previousComparable}
                comparison={overviewComparison}
                onRetryDetail={onRetryDetail}
                onRefresh={onRefreshOverview}
                onOpenScreen={onOpenScreen}
                onOpenCompare={onOpenCompare}
              />
            )}
          </section>
        )}

        {route.menu === 'screens' && (
          <section className="r-view" aria-labelledby="r-h-screens">
            {missingSessionId === null && (
              <Suspense fallback={<LoadingView label="Loading screens…" />}>
                <ScreensPage
                  screenKey={route.screen}
                  resolvedTheme={resolvedTheme}
                  sessionsState={sessionsState}
                  activeSession={activeSession}
                  detailState={sessionDetailState}
                  onRetryDetail={onRetryDetail}
                  onSelectScreen={onSelectScreen}
                />
              </Suspense>
            )}
          </section>
        )}

        {route.menu === 'sessions' && (
          <section className="r-view" aria-labelledby="r-h-sessions">
            <Suspense fallback={<LoadingView label="Loading sessions…" />}>
              <SessionsPage
                sessionsState={sessionsState}
                activeSession={activeSession}
                detailState={sessionDetailState}
                onSelectSession={onSelectSession}
                onSessionsChanged={onSessionsChanged}
                onSessionDeleted={onSessionDeleted}
                onRetryDetail={onRetryDetail}
                onOpenOverview={onOpenOverview}
                onOpenScreen={(screenKey) => onOpenScreen(screenKey)}
                onOpenCompare={onOpenCompare}
              />
            </Suspense>
          </section>
        )}

        {route.menu === 'compare' && (
          <section className="r-view" aria-labelledby="r-h-compare">
            <Suspense fallback={<LoadingView label="Loading the comparison…" />}>
              <ComparePage
                route={route}
                sessionsState={sessionsState}
                onChangePair={onChangeComparePair}
                onOpenSessions={() => onSelectMenu('sessions')}
              />
            </Suspense>
          </section>
        )}
      </div>
    </ConsoleShell>
  );
}
