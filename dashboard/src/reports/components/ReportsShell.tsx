import { lazy, Suspense } from 'react';
import type { SessionComparisonAnalysis } from '@lionscope/protocol/reports';
import {
  ConsoleShell,
  SessionHeader,
  ErrorView,
  LoadingView,
  type ReportsPageHeaderContext,
  type ReportsPageHeaderResult,
  type ReportsSessionDetailLoadState,
  type ReportsSessionsLoadState,
} from '../console/index.ts';
import type { ReportsSessionListItem } from '../lib/api.ts';
import type { ReportsThemeMode, ResolvedReportsTheme } from '../lib/theme.ts';
import type { ReportsMenu, ReportsRouteState } from '../lib/urlState.ts';
import { buildCompareHeader } from '../pages/compare/header.tsx';
import { OverviewPage } from './OverviewPage.tsx';
import { buildSessionsHeader } from '../pages/sessions/header.tsx';
import { Button } from '../primitives/index.ts';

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

function resolvePageHeader(route: ReportsRouteState, ctx: ReportsPageHeaderContext): ReportsPageHeaderResult {
  switch (route.menu) {
    case 'overview':
    case 'screens':
      return {
        header: (
          <SessionHeader
            session={ctx.headerSession}
            sessions={ctx.sessions}
            detail={ctx.headerDetail}
            placeholder={ctx.sessionPlaceholder}
            onSelect={ctx.onSelectSession}
          />
        ),
      };
    case 'sessions':
      return buildSessionsHeader(ctx);
    case 'compare':
      return buildCompareHeader(ctx);
  }
}

function notFoundGuidance(menu: ReportsMenu, missingSessionId: string, hasSessions: boolean): string {
  if (!hasSessions) {
    return `Recorded session "${missingSessionId}" is not in the local store, and no recordings are available yet.`;
  }
  switch (menu) {
    case 'sessions':
      return `Recorded session "${missingSessionId}" is not in the local store. Pick another recording from the sessions list below or open the latest session.`;
    case 'compare':
      return `Recorded session "${missingSessionId}" is not in the local store. Pick another recording in Before or After below, or open the latest session.`;
    case 'overview':
    case 'screens':
      return `Recorded session "${missingSessionId}" is not in the local store. Pick another recording from the Session selector above or open the latest session.`;
  }
}

export interface ReportsShellProps {
  route: ReportsRouteState;
  onSelectMenu: (menu: ReportsMenu) => void;
  onSelectSession: (sessionId: string) => void;
  onClearSession?: () => void;
  embedded?: boolean;
  themeMode: ReportsThemeMode;
  resolvedTheme: ResolvedReportsTheme;
  onCycleTheme: () => void;
  sessionsState: ReportsSessionsLoadState;
  activeSession: ReportsSessionListItem | null;
  /** The session described in the single-session header on Overview and Screens. */
  headerSession?: ReportsSessionListItem | null;
  missingSessionId?: string | null;
  sessionDetailState: ReportsSessionDetailLoadState;
  previousComparable?: ReportsSessionListItem | null;
  overviewComparison?: SessionComparisonAnalysis | null;
  onRetryLoad: () => void;
  onRetryDetail: () => void;
  onRefreshOverview: () => void;
  onOpenScreen: (screenKey: string | null, sessionId?: string) => void;
  onDetails?: (screen: string, details: boolean) => void;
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
  embedded,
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
  onDetails,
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

  const recorder = sessionsState.data?.recorder ?? null;
  const headerSlot = resolvePageHeader(route, {
    route,
    sessions: sessionList,
    sessionsStatus: sessionsState.status,
    sessionsState,
    activeSession,
    headerSession,
    headerDetail,
    previousComparable,
    missingSessionId,
    sessionPlaceholder,
    recorder,
    onSelectMenu,
    onSelectSession,
    onOpenCompare,
    onChangeComparePair,
    onSessionsChanged,
  });

  return (
    <ConsoleShell
      embedded={embedded}
      menu={route.menu}
      header={headerSlot.header}
      onSelectMenu={onSelectMenu}
      themeMode={themeMode}
      resolvedTheme={resolvedTheme}
      onCycleTheme={onCycleTheme}
      recorder={recorder}
      showRecorderOff={!headerSlot.placesRecorderOff}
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
              {notFoundGuidance(route.menu, missingSessionId, sessionList.length > 0)}
            </p>
          </div>
        )}

        {route.menu === 'overview' && missingSessionId === null && (
          <OverviewPage
            route={route}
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

        {route.menu === 'screens' && missingSessionId === null && (
          <Suspense fallback={<LoadingView label="Loading screens…" />}>
            <ScreensPage
              screenKey={route.screen}
              details={route.details}
              onDetails={onDetails}
              resolvedTheme={resolvedTheme}
              sessionsState={sessionsState}
              activeSession={activeSession}
              detailState={sessionDetailState}
              onRetryDetail={onRetryDetail}
              onSelectScreen={onSelectScreen}
            />
          </Suspense>
        )}

        {route.menu === 'sessions' && (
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
        )}

        {route.menu === 'compare' && (
          <Suspense fallback={<LoadingView label="Loading the comparison…" />}>
            <ComparePage
              route={route}
              sessionsState={sessionsState}
              onChangePair={onChangeComparePair}
              onOpenSessions={() => onSelectMenu('sessions')}
              onOpenScreen={(screenKey, sessionId) => onOpenScreen(screenKey, sessionId)}
            />
          </Suspense>
        )}
      </div>
    </ConsoleShell>
  );
}
