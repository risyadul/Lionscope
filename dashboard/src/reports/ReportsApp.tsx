import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import { compareRecordedSessions } from '@lionscope/protocol/reports';
import { ReportsErrorBoundary } from './components/ReportsErrorBoundary.tsx';
import { ReportsShell } from './components/ReportsShell.tsx';
import {
  fetchReportsSession,
  fetchReportsSessions,
  toRecordedSessionV1,
  type ReportsSessionDetailResponse,
  type ReportsSessionListItem,
  type ReportsSessionListResponse,
} from './lib/api.ts';
import { defaultAfterFor } from './lib/compareModel.ts';
import {
  findPreviousComparableSession,
  listingWithoutSession,
  neighbourAfterDelete,
  reconcileCompareSession,
  routeAfterDelete,
  routeForSelectedSession,
} from './lib/sessionMeta.ts';
import { useReportsTheme } from './lib/theme.ts';
import { useReportsUrlState, type ReportsMenu } from './lib/urlState.ts';
import { ReportsCspProvider, TooltipProvider } from './primitives/index.ts';

interface SessionsLoadState {
  status: 'loading' | 'ready' | 'error';
  data: ReportsSessionListResponse | null;
  error: string | null;
}

export interface SessionDetailLoadState {
  status: 'idle' | 'loading' | 'ready' | 'error';
  sessionId: string | null;
  data: ReportsSessionDetailResponse | null;
  error: string | null;
}

/** Self-contained mount for the Reports component fixtures. Production uses EmbeddedReports. */
export function ReportsApp() {
  const theme = useReportsTheme();
  return (
    <ReportsCspProvider>
      <TooltipProvider>
        <ReportPages theme={theme} />
      </TooltipProvider>
    </ReportsCspProvider>
  );
}
type Props = { theme: ReturnType<typeof useReportsTheme>; embedded?: boolean };
export const EmbeddedReports = memo(function EmbeddedReports({ theme }: Props) {
  return (
    <ReportsErrorBoundary>
      <ReportPages theme={theme} embedded />
    </ReportsErrorBoundary>
  );
});
function ReportPages({ theme, embedded }: Props) {
  const { route, updateRoute } = useReportsUrlState();
  const { mode: themeMode, resolved: resolvedTheme, cycleTheme } = theme;
  const [reloadCount, setReloadCount] = useState(0);
  const [detailReloadCount, setDetailReloadCount] = useState(0);
  const [sessionsState, setSessionsState] = useState<SessionsLoadState>({
    status: 'loading',
    data: null,
    error: null,
  });
  const [detailResult, setDetailResult] = useState<{
    key: string;
    status: 'ready' | 'error';
    data: ReportsSessionDetailResponse | null;
    error: string | null;
  } | null>(null);
  const [prevDetailState, setPrevDetailState] = useState<{
    sessionId: string;
    data: ReportsSessionDetailResponse;
  } | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    fetchReportsSessions(controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) {
          setSessionsState({ status: 'ready', data, error: null });
        }
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          const message = error instanceof Error ? error.message : 'Failed to load sessions';
          setSessionsState({ status: 'error', data: null, error: message });
        }
      });
    return () => controller.abort();
  }, [reloadCount]);

  const sessions = useMemo(() => sessionsState.data?.sessions ?? [], [sessionsState.data]);
  const matchedSession: ReportsSessionListItem | null =
    route.session !== null ? (sessions.find((item) => item.id === route.session) ?? null) : null;
  const missingSessionId =
    sessionsState.status === 'ready' && route.session !== null && matchedSession === null
      ? route.session
      : null;
  const activeSession: ReportsSessionListItem | null =
    sessionsState.status === 'ready'
      ? route.session === null
        ? (sessions[0] ?? null)
        : matchedSession
      : null;

  useEffect(() => {
    if (sessionsState.status === 'ready' && route.session === null && sessions.length > 0) {
      // On Compare the header describes the "after" session (or the picked "before" when no newer
      // comparable non-imported "after" fits), so a shared compare link anchors `session` honestly.
      let compareSession: string | null = null;
      if (route.menu === 'compare') {
        if (route.after !== null && sessions.some((item) => item.id === route.after)) {
          compareSession = route.after;
        } else if (route.after === null && route.before !== null) {
          const beforeItem = sessions.find((item) => item.id === route.before);
          if (beforeItem) {
            compareSession = defaultAfterFor(beforeItem, sessions)?.id ?? beforeItem.id;
          }
        }
      }
      updateRoute({ session: compareSession ?? sessions[0]!.id }, { replace: true });
    }
  }, [sessionsState.status, route.session, route.menu, route.before, route.after, sessions, updateRoute]);

  const readySessions = sessionsState.status === 'ready' ? sessions : null;
  const compareSessionFix = reconcileCompareSession(route, readySessions);
  useEffect(() => {
    if (compareSessionFix !== null) updateRoute({ session: compareSessionFix }, { replace: true });
  }, [compareSessionFix, updateRoute]);
  const headerSession = activeSession;

  const activeSessionId = activeSession?.id ?? null;
  const detailKey = activeSessionId ? `${activeSessionId}:${detailReloadCount}` : null;

  useEffect(() => {
    if (!activeSessionId || !detailKey) return;
    const controller = new AbortController();
    fetchReportsSession(activeSessionId, controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) {
          setDetailResult({ key: detailKey, status: 'ready', data, error: null });
        }
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          const message = error instanceof Error ? error.message : 'Failed to load session';
          setDetailResult({ key: detailKey, status: 'error', data: null, error: message });
        }
      });
    return () => controller.abort();
  }, [activeSessionId, detailKey]);

  const sessionDetailState = useMemo<SessionDetailLoadState>(() => {
    if (!activeSessionId || !detailKey) {
      return { status: 'idle', sessionId: null, data: null, error: null };
    }
    if (detailResult && detailResult.key === detailKey) {
      return {
        status: detailResult.status,
        sessionId: activeSessionId,
        data: detailResult.data,
        error: detailResult.error,
      };
    }
    return { status: 'loading', sessionId: activeSessionId, data: null, error: null };
  }, [activeSessionId, detailKey, detailResult]);

  const previousComparable = useMemo(
    () => (activeSession ? findPreviousComparableSession(activeSession, sessions) : null),
    [activeSession, sessions],
  );
  const previousComparableId = previousComparable?.id ?? null;

  useEffect(() => {
    if (
      route.menu !== 'overview' ||
      !activeSessionId ||
      !previousComparableId ||
      sessionDetailState.status !== 'ready' ||
      sessionDetailState.sessionId !== activeSessionId
    ) {
      return;
    }
    const controller = new AbortController();
    fetchReportsSession(previousComparableId, controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) {
          setPrevDetailState({ sessionId: previousComparableId, data });
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setPrevDetailState(null);
        }
      });
    return () => controller.abort();
  }, [
    route.menu,
    activeSessionId,
    previousComparableId,
    sessionDetailState.status,
    sessionDetailState.sessionId,
  ]);

  const overviewComparison = useMemo(() => {
    if (
      sessionDetailState.status !== 'ready' ||
      !sessionDetailState.data ||
      sessionDetailState.sessionId !== activeSessionId ||
      !previousComparableId ||
      !prevDetailState ||
      prevDetailState.sessionId !== previousComparableId
    ) {
      return null;
    }
    return compareRecordedSessions(
      toRecordedSessionV1(prevDetailState.data.session),
      toRecordedSessionV1(sessionDetailState.data.session),
    );
  }, [activeSessionId, previousComparableId, prevDetailState, sessionDetailState]);

  const handleSelectMenu = useCallback(
    (menu: ReportsMenu) => {
      updateRoute({ menu, details: false });
    },
    [updateRoute],
  );

  const handleSelectSession = useCallback(
    (sessionId: string) => {
      updateRoute((prev) => routeForSelectedSession(prev, sessionId));
    },
    [updateRoute],
  );

  const handleClearSession = useCallback(() => {
    updateRoute({ session: null });
  }, [updateRoute]);

  const handleOpenScreen = useCallback(
    (screenKey: string | null, sessionId?: string) => {
      updateRoute((prev) => ({
        ...prev,
        menu: 'screens',
        screen: screenKey,
        session: sessionId ?? prev.session,
      }));
    },
    [updateRoute],
  );

  const handleSelectScreen = useCallback(
    (screenKey: string) => {
      updateRoute({ screen: screenKey });
    },
    [updateRoute],
  );

  const handleOpenCompare = useCallback(
    (beforeId: string, afterId: string) => {
      updateRoute({ menu: 'compare', screen: null, before: beforeId, after: afterId });
    },
    [updateRoute],
  );

  const handleOpenOverview = useCallback(
    (sessionId: string) => {
      updateRoute({ menu: 'overview', session: sessionId, screen: null });
    },
    [updateRoute],
  );

  const handleChangeComparePair = useCallback(
    (beforeId: string | null, afterId: string | null) => {
      updateRoute((prev) => ({
        ...prev,
        before: beforeId,
        after: afterId,
        session: afterId ?? beforeId ?? prev.session,
      }));
    },
    [updateRoute],
  );

  const handleSessionDeleted = useCallback(
    (sessionId: string) => {
      const nextId = neighbourAfterDelete(sessions, sessionId);
      setSessionsState((prev) =>
        prev.data ? { ...prev, data: listingWithoutSession(prev.data, sessionId) } : prev,
      );
      updateRoute((prev) => routeAfterDelete(prev, sessionId, nextId));
      setReloadCount((count) => count + 1);
      setDetailReloadCount((count) => count + 1);
    },
    [sessions, updateRoute],
  );

  const handleRetryLoad = useCallback(() => {
    setSessionsState((prev) => ({ ...prev, status: 'loading', error: null }));
    setReloadCount((count) => count + 1);
  }, []);

  const handleRetryDetail = useCallback(() => {
    setDetailReloadCount((count) => count + 1);
  }, []);

  const handleRefreshOverview = useCallback(() => {
    setReloadCount((count) => count + 1);
    setDetailReloadCount((count) => count + 1);
  }, []);

  return (
    <ReportsShell
      embedded={embedded}
      route={route}
      onSelectMenu={handleSelectMenu}
      onSelectSession={handleSelectSession}
      onClearSession={handleClearSession}
      themeMode={themeMode}
      resolvedTheme={resolvedTheme}
      onCycleTheme={cycleTheme}
      sessionsState={sessionsState}
      activeSession={activeSession}
      headerSession={headerSession}
      missingSessionId={missingSessionId}
      sessionDetailState={sessionDetailState}
      previousComparable={previousComparable}
      overviewComparison={overviewComparison}
      onRetryLoad={handleRetryLoad}
      onRetryDetail={handleRetryDetail}
      onRefreshOverview={handleRefreshOverview}
      onOpenScreen={handleOpenScreen}
      onSelectScreen={handleSelectScreen}
      onDetails={(screen, details) => updateRoute({ screen, details })}
      onOpenCompare={handleOpenCompare}
      onSessionsChanged={handleRefreshOverview}
      onSessionDeleted={handleSessionDeleted}
      onOpenOverview={handleOpenOverview}
      onChangeComparePair={handleChangeComparePair}
    />
  );
}
